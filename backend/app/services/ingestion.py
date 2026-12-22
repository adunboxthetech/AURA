from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import math
import weakref
from dataclasses import dataclass, replace
from pathlib import PurePosixPath
from time import perf_counter
from typing import Protocol
from uuid import UUID

from fastapi import BackgroundTasks, UploadFile

from app.core.config import Settings
from app.core.errors import AppError
from app.core.performance import QueryStats, current_stats
from app.db.models import DocType, SourceStatus
from app.documents.chunker import chunk_extracted_pages
from app.documents.ocr import OcrEngine
from app.documents.pdf_extractor import (
    OCR_PAGE_LIMIT_RECOVERY_MESSAGE,
    EmbeddedPass,
    ExtractedPage,
    InvalidPdfError,
    OcrPageLimitExceededError,
    PdfPageLimitExceededError,
    extract_pdf_pages,
    inspect_pdf_text,
    preflight_pdf_bytes,
    run_in_pymupdf_thread,
)
from app.embeddings.indexer import EmbeddingChunkIndexer
from app.embeddings.protocol import EmbeddingProviderError
from app.repositories.protocols import ChunkRecord, Phase1Store, SourceAbortedError, SourceRecord
from app.services.transfers import VerifiedUpload
from app.storage.budget import reserve_pdf_read
from app.storage.protocol import ObjectStorage

logger = logging.getLogger("aura.ingestion")

_STREAM_CHUNK_BYTES = 64 * 1024
_ALLOWED_PDF_MIME_TYPES = frozenset({"", "application/pdf", "application/x-pdf", "application/octet-stream"})


@dataclass
class _Upload:
    data: bytes | None
    inspection: EmbeddedPass | None = None


class ChunkIndexer(Protocol):
    """Indexes persisted chunks before ingestion marks a source ready."""

    async def index_chunks(
        self,
        source: SourceRecord,
        chunks: list[ChunkRecord],
        *,
        expected_status: SourceStatus = SourceStatus.INDEXING,
    ) -> None: ...


def _sanitize_upload_filename(raw_name: str | None) -> str:
    if not raw_name:
        return ""
    # Strip any Windows or POSIX directory components safely
    normalized = raw_name.replace("\\", "/")
    return PurePosixPath(normalized).name.strip()


class IngestionService:
    """Coordinates upload validation, quotas, dedup, PyMuPDF/OCR extraction, and deletion."""

    def __init__(
        self,
        *,
        store: Phase1Store,
        object_storage: ObjectStorage,
        settings: Settings,
        ocr_engine: OcrEngine,
        ocr_semaphore: asyncio.Semaphore,
        chunk_indexer: ChunkIndexer,
    ) -> None:
        self._store = store
        self._object_storage = object_storage
        self._settings = settings
        self._ocr_engine = ocr_engine
        self._ocr_semaphore = ocr_semaphore
        self._chunk_indexer = chunk_indexer
        # The queued task owns the bytes. If discarded, its slot becomes reusable.
        self._handoff: weakref.ReferenceType[_Upload] | None = None

        self._jobs: dict[tuple[str, UUID], set[asyncio.Event]] = {}

    def _pulse_jobs(self, owner: str, workspace: UUID) -> None:
        key = (owner, workspace)
        events = self._jobs.get(key)
        if not events:
            return
        for event in list(events):
            event.set()

    async def wait_for_change(self, owner: str, workspace: UUID):
        # Wake all listeners on the first local completion or progressive flush.
        # Remote workers and restarts fall through to an authoritative DB read.
        key = (owner, workspace)
        if key not in self._jobs:
            return
        event = asyncio.Event()
        self._jobs[key].add(event)
        try:
            await asyncio.wait_for(event.wait(), timeout=1.25)
        except TimeoutError:
            return
        finally:
            active = self._jobs.get(key)
            if active is not None:
                active.discard(event)

    async def _tracked_job(self, source: SourceRecord, upload: _Upload | None = None):
        key = (source.owner_id, source.workspace_id)
        event = asyncio.Event()
        active = self._jobs.setdefault(key, set())
        active.add(event)
        try:
            await self.process_source_ingestion(source.id, expected_attempt=source.ingestion_attempt, upload=upload)
        finally:
            event.set()
            active.discard(event)
            if not active:
                self._jobs.pop(key, None)

    async def upload_source(
        self,
        *,
        workspace_id: UUID,
        owner_id: str,
        upload_file: UploadFile,
        doc_type: DocType,
        background_tasks: BackgroundTasks,
    ) -> SourceRecord:
        workspace = await self._store.get_workspace(workspace_id, owner_id, allow_demo=True)
        if workspace is None:
            raise AppError(
                status_code=404,
                code="WORKSPACE_NOT_FOUND",
                message="Workspace was not found.",
            )
        if workspace.is_demo:
            raise AppError(
                status_code=403,
                code="DEMO_READ_ONLY",
                message="Demo workspace is read-only; uploads are forbidden.",
            )

        safe_filename = _sanitize_upload_filename(upload_file.filename)
        if not safe_filename or not safe_filename.lower().endswith(".pdf"):
            raise AppError(
                status_code=422,
                code="INVALID_FILE_TYPE",
                message="Only PDF files (.pdf) are supported.",
            )

        mime_type = (upload_file.content_type or "").split(";", 1)[0].strip().lower()
        if mime_type not in _ALLOWED_PDF_MIME_TYPES:
            raise AppError(
                status_code=422,
                code="INVALID_FILE_TYPE",
                message="Uploaded file content type must be application/pdf.",
            )

        direct_key = None
        if isinstance(upload_file, VerifiedUpload):
            pdf_bytes = upload_file.data
            total_bytes = len(pdf_bytes)
            sha256 = upload_file.digest
            direct_key = upload_file.direct_key
            await upload_file.close()
            if total_bytes > self._settings.max_upload_mb * 1024**2:
                raise AppError(status_code=413,code="FILE_TOO_LARGE",message="PDF is too large.")
        else:
            # Stream into a bounded in-memory buffer while hashing incrementally (no local disk writes)
            max_upload_bytes = self._settings.max_upload_mb * 1024 * 1024
            hasher = hashlib.sha256()
            buffer = io.BytesIO()
            total_bytes = 0

            try:
                while True:
                    chunk = await upload_file.read(_STREAM_CHUNK_BYTES)
                    if not chunk:
                        break
                    total_bytes += len(chunk)
                    if total_bytes > max_upload_bytes:
                        raise AppError(
                            status_code=413,
                            code="FILE_TOO_LARGE",
                            message=f"Uploaded PDF exceeds the {self._settings.max_upload_mb} MB limit.",
                        )
                    hasher.update(chunk)
                    buffer.write(chunk)
            finally:
                await upload_file.close()

            if total_bytes == 0:
                raise AppError(
                    status_code=422,
                    code="INVALID_FILE_TYPE",
                    message="Uploaded PDF file is empty.",
                )

            pdf_bytes = buffer.getvalue()
            sha256 = hasher.hexdigest()

        try:
            page_count = await run_in_pymupdf_thread(
                preflight_pdf_bytes,
                pdf_bytes,
                max_pages=self._settings.max_pdf_pages,
            )
            # A shorter file cannot breach the OCR cap. For longer files, reject
            # before creating a source and reuse this pass in the bounded handoff.
            inspection = None
            if page_count > self._settings.max_ocr_pages:
                inspection = await inspect_pdf_text(pdf_bytes, self._settings)
        except OcrPageLimitExceededError as exc:
            raise AppError(
                status_code=413, code="OCR_PAGE_LIMIT_EXCEEDED",
                message=OCR_PAGE_LIMIT_RECOVERY_MESSAGE,
            ) from exc
        except InvalidPdfError as exc:
            raise AppError(
                status_code=422,
                code="INVALID_PDF",
                message=str(exc),
            ) from exc
        except PdfPageLimitExceededError as exc:
            raise AppError(
                status_code=413,
                code="PDF_PAGE_LIMIT_EXCEEDED",
                message=(
                    f"PDF has {exc.page_count} pages, exceeding the "
                    f"{exc.max_pages}-page maximum."
                ),
            ) from exc

        # Enforce per-user logical source & storage quotas across ALL owned workspaces
        quota, db_usage = await self._store.upload_preflight(owner_id)
        if quota.active_sources >= self._settings.max_user_sources:
            raise AppError(
                status_code=422,
                code="USER_SOURCE_QUOTA_EXCEEDED",
                message=(
                    f"Account limit of {self._settings.max_user_sources} active sources reached."
                ),
            )
        max_user_storage_bytes = self._settings.max_user_storage_mb * 1024 * 1024
        if quota.logical_storage_bytes + total_bytes > max_user_storage_bytes:
            raise AppError(
                status_code=422,
                code="USER_STORAGE_QUOTA_EXCEEDED",
                message=(
                    f"Upload exceeds the {self._settings.max_user_storage_mb} MB "
                    "per-user logical storage quota."
                ),
            )

        # Enforce global DB circuit breaker
        max_global_db_bytes = self._settings.max_global_db_usage_mb * 1024 * 1024
        if db_usage >= max_global_db_bytes:
            raise AppError(
                status_code=503,
                code="GLOBAL_DB_LIMIT_REACHED",
                message="Database capacity threshold reached. Please try again later.",
                retryable=True,
            )

        object_key = direct_key or f"objects/{sha256[:2]}/{sha256}.pdf"
        acquired = await self._store.acquire_or_create_stored_object(
            sha256=sha256,
            size_bytes=total_bytes,
            object_key=object_key,
        )

        if not acquired.already_existed:
            max_global_object_bytes = (
                self._settings.max_global_object_storage_mb * 1024 * 1024
            )
            if await self._store.get_global_object_storage_bytes() > max_global_object_bytes:
                await self._store.rollback_failed_upload(acquired.stored_object.id)
                raise AppError(
                    status_code=503,
                    code="GLOBAL_STORAGE_LIMIT_REACHED",
                    message="Object storage capacity threshold reached. Please try again later.",
                    retryable=True,
                )

            put_succeeded = False
            try:
                if direct_key is None:
                    await self._object_storage.put_object(
                        object_key,
                        pdf_bytes,
                        content_type="application/pdf",
                    )
                put_succeeded = True
                source = await self._store.mark_stored_object_ready_and_create_source(
                    stored_object_id=acquired.stored_object.id,
                    workspace_id=workspace_id,
                    owner_id=owner_id,
                    filename=safe_filename,
                    doc_type=doc_type,
                )
            except Exception:
                if put_succeeded:
                    try:
                        await self._object_storage.delete_object(object_key)
                    except Exception:
                        logger.exception(
                            "Failed compensating remote delete for object %s", acquired.stored_object.id
                        )
                await self._store.rollback_failed_upload(acquired.stored_object.id)
                raise
        else:
            try:
                source = await self._store.create_source_for_existing_object(
                    stored_object_id=acquired.stored_object.id,
                    workspace_id=workspace_id,
                    owner_id=owner_id,
                    filename=safe_filename,
                    doc_type=doc_type,
                )
            except Exception:
                del_res = await self._store.release_unused_object_ref(
                    acquired.stored_object.id
                )
                if del_res is not None and del_res.should_delete_remote:
                    try:
                        await self._object_storage.delete_object(del_res.object_key)
                        await self._store.delete_stored_object_row(del_res.stored_object_id)
                    except Exception:
                        logger.exception(
                            "Failed compensating ref release for object %s",
                            del_res.stored_object_id,
                        )
                raise

        # Note: FastAPI BackgroundTasks are in-process and not a durable job queue.
        # Reliability is provided by idempotent chunk writes, heartbeat updates,
        # the stale-job watchdog, and startup reconciliation.
        upload = None
        if self._handoff is None or self._handoff() is None:
            upload = _Upload(pdf_bytes, inspection)
            self._handoff = weakref.ref(upload)
        background_tasks.add_task(
            self._tracked_job, source, upload,
        )
        return source

    async def process_source_ingestion(
        self, source_id: UUID, *, expected_attempt: int, upload: _Upload | None = None,
    ) -> None:
        stats = QueryStats()
        token = current_stats.set(stats)
        started = perf_counter()
        try:
            await self._process_source_ingestion(source_id, expected_attempt, upload)
        except SourceAbortedError:
            return
        finally:
            if upload is not None:
                upload.data = None
                if self._handoff is not None and self._handoff() is upload:
                    self._handoff = None
            current_stats.reset(token)
            logger.info("job_ms=%.1f sql_count=%d sql_ms=%.1f",
                        (perf_counter() - started) * 1000, stats.count, stats.seconds * 1000)

    async def _process_source_ingestion(
        self, source_id: UUID, expected_attempt: int, upload: _Upload | None,
    ) -> None:
        stage = SourceStatus.PARSING
        source = await self._store.update_source_progress(
            source_id,
            expected_attempt=expected_attempt,
            expected_status=SourceStatus.PENDING,
            status=stage,
            clear_error=True,
            retryable=False,
        )
        scope = (source_id, source.workspace_id, source.owner_id)

        try:
            if upload is not None and upload.data is not None:
                pdf_bytes = upload.data
                upload.data = None
            else:
                await reserve_pdf_read(self._store, self._settings, source.size_bytes)
                stream = await self._object_storage.get_object_range(source.object_key)
                buf = bytearray()
                async for chunk in stream.body:
                    buf.extend(chunk)
                pdf_bytes = bytes(buf)
                del buf

            last_page = last_ocr = 0
            known_total: int | None = None
            last_flush = perf_counter()
            heartbeat_interval = self._settings.ingestion_stale_timeout_seconds / 3
            indexed_pages = 0
            progressive_batches = 0
            # Each batch is followed by a progress callback. Publish the indexed
            # count in that heartbeat before waking waiters, avoiding a second write.
            publish_pending = False

            async def _on_page_done(
                processed: int, total: int, embedded: int, ocr: int
            ) -> None:
                nonlocal last_page, last_ocr, known_total, last_flush, publish_pending
                if (
                    known_total is not None
                    and not publish_pending
                    and processed not in (1, total)
                    and ocr == last_ocr
                    and processed - last_page < 50
                    and perf_counter() - last_flush < 1
                ):
                    return
                summary: dict[str, object] = {"embedded_pages": embedded, "ocr_pages": ocr}
                if progressive_batches > 0:
                    summary["indexed_pages"] = indexed_pages
                    summary["progressive"] = True
                    summary["indexed_pages_verified"] = True
                await self._store.update_source_progress(
                    source_id,
                    expected_attempt=expected_attempt,
                    expected_status=SourceStatus.PARSING,
                    total_pages=total,
                    processed_pages=processed,
                    extraction_summary=summary,
                )
                last_page, last_ocr, known_total, last_flush = processed, ocr, total, perf_counter()

                if publish_pending:
                    self._pulse_jobs(source.owner_id, source.workspace_id)
                    publish_pending = False

            async def _on_pages_ready(batch: list[ExtractedPage]) -> None:
                nonlocal indexed_pages, progressive_batches, publish_pending, last_flush
                if known_total is None or perf_counter() - last_flush >= heartbeat_interval:
                    # Preserve liveness before chunking or inline vector work without
                    # publishing indexed_pages until the batch is persisted and embedded.
                    await self._store.update_source_progress(
                        source_id,
                        expected_attempt=expected_attempt,
                        expected_status=stage,
                    )
                    last_flush = perf_counter()
                batch_drafts = await asyncio.to_thread(chunk_extracted_pages, batch)
                if batch_drafts:
                    can_inline = isinstance(
                        self._chunk_indexer, EmbeddingChunkIndexer
                    ) and self._chunk_indexer.can_inline(len(batch_drafts))
                    if can_inline:
                        vectors = await self._chunk_indexer.local_vectors(
                            [c.text for c in batch_drafts]
                        )
                        batch_drafts = [
                            replace(c, embedding=v)
                            for c, v in zip(batch_drafts, vectors, strict=True)
                        ]
                    if progressive_batches == 0:
                        written_chunks = await self._store.replace_source_chunks(
                            *scope,
                            chunks=batch_drafts,
                            expected_attempt=expected_attempt,
                            expected_status=stage,
                        )
                    else:
                        written_chunks = await self._store.append_source_chunks(
                            *scope,
                            chunks=batch_drafts,
                            expected_attempt=expected_attempt,
                            expected_status=stage,
                        )
                    if not can_inline:
                        await self._chunk_indexer.index_chunks(
                            source, written_chunks, expected_status=stage
                        )
                    indexed_pages += sum(bool(page.text.strip()) for page in batch)
                    progressive_batches += 1
                    publish_pending = True

            parsing = perf_counter()
            extracted = await extract_pdf_pages(
                pdf_bytes,
                settings=self._settings,
                ocr_engine=self._ocr_engine,
                ocr_semaphore=self._ocr_semaphore,
                inspection=upload.inspection if upload else None,
                on_page_done=_on_page_done,
                on_pages_ready=_on_pages_ready,
            )
            del pdf_bytes
            if upload is not None:
                upload.inspection = None
                self._handoff = None
            parsed = perf_counter()
            logger.info("parse_ms=%.1f pages=%d ocr=%d", (parsed - parsing) * 1000,
                        extracted.total_pages, extracted.ocr_pages)
            if extracted.ocr_pages and not indexed_pages:
                raise AppError(
                    status_code=422, code="NO_READABLE_TEXT",
                    message="No readable text was found. Try a clearer scan or a different page range.",
                )
            if progressive_batches > 0:
                split = embedded = written = parsed
                fused = True
                indexing_source = await self._store.update_source_progress(
                    source_id,
                    expected_attempt=expected_attempt,
                    expected_status=stage,
                    status=SourceStatus.INDEXING,
                    total_pages=extracted.total_pages,
                    processed_pages=extracted.total_pages,
                    extraction_summary={
                        "embedded_pages": extracted.embedded_pages,
                        "ocr_pages": extracted.ocr_pages,
                        "indexed_pages": indexed_pages,
                        "progressive": True,
                        "indexed_pages_verified": True,
                    },
                )
                stage = SourceStatus.INDEXING
                indexing = perf_counter()
            else:
                drafts = await asyncio.to_thread(chunk_extracted_pages, extracted.pages)
                split = perf_counter()
                fused = isinstance(self._chunk_indexer, EmbeddingChunkIndexer) and self._chunk_indexer.can_inline(len(drafts))
                if fused:
                    vectors = await self._chunk_indexer.local_vectors([c.text for c in drafts])
                    drafts = [replace(c, embedding=v) for c,v in zip(drafts, vectors, strict=True)]
                embedded = perf_counter()
                chunks = await self._store.replace_source_chunks(
                    *scope,
                    chunks=drafts,
                    expected_attempt=expected_attempt,
                    expected_status=stage,
                )
                written = perf_counter()
                indexing_source = await self._store.update_source_progress(
                    source_id,
                    expected_attempt=expected_attempt,
                    expected_status=stage,
                    status=SourceStatus.INDEXING,
                    total_pages=extracted.total_pages,
                    processed_pages=extracted.total_pages,
                    extraction_summary={
                        "embedded_pages": extracted.embedded_pages,
                        "ocr_pages": extracted.ocr_pages,
                        "indexed_pages": extracted.total_pages,
                        "progressive": False,
                        "indexed_pages_verified": False,
                    },
                )
                stage = SourceStatus.INDEXING
                indexing = perf_counter()
                if not fused:
                    await self._chunk_indexer.index_chunks(indexing_source, chunks)
            logger.info("index_ms=%.1f", (perf_counter() - indexing) * 1000)
            if await self._store.count_unembedded_chunks(*scope):
                raise EmbeddingProviderError("Some chunks are missing valid embeddings.")
            await self._store.update_source_progress(
                source_id,
                expected_attempt=expected_attempt,
                expected_status=stage,
                status=SourceStatus.READY,
                extraction_summary={
                    "embedded_pages": extracted.embedded_pages,
                    "ocr_pages": extracted.ocr_pages,
                    "indexed_pages": indexed_pages if progressive_batches else extracted.total_pages,
                    "progressive": progressive_batches > 0,
                    "indexed_pages_verified": progressive_batches > 0,
                    "timings_ms": {
                        "parse": round((parsed-parsing)*1000,1),
                        "chunk": round((split-parsed)*1000,1),
                        "embed": round((embedded-split)*1000,1),
                        "write": round((written-embedded)*1000,1),
                        "index": round((perf_counter()-indexing)*1000,1),
                    },
                },
                clear_error=True,
                retryable=False,
                touch_heartbeat=False,
            )
            return
        except SourceAbortedError:
            raise
        except AppError as exc:
            code = exc.code
            message = exc.message
            retryable = exc.retryable
        except EmbeddingProviderError as exc:
            code = "EMBEDDING_PROVIDER_FAILED"
            message = "Document indexing failed while generating embeddings."
            if exc.status_code == 429:
                message = "Indexing is rate limited. Your PDF is saved. Retry later."
                if exc.retry_after_seconds:
                    minutes = max(1, math.ceil(exc.retry_after_seconds / 60))
                    message = (
                        f"Your PDF is saved. Indexing is rate limited. "
                        f"Retry in about {minutes} minute{'s' if minutes != 1 else ''}."
                    )
            logger.warning("embedding_failure status=%s retryable=%s",
                           exc.status_code, exc.retryable)
            retryable = exc.retryable
        except (InvalidPdfError, PdfPageLimitExceededError, OcrPageLimitExceededError) as exc:
            await self._store.delete_source_chunks(
                *scope, expected_attempt=expected_attempt, expected_status=stage
            )
            if isinstance(exc, OcrPageLimitExceededError):
                code = "OCR_PAGE_LIMIT_EXCEEDED"
                message = OCR_PAGE_LIMIT_RECOVERY_MESSAGE
            else:
                code = (
                    "PDF_PAGE_LIMIT_EXCEEDED"
                    if isinstance(exc, PdfPageLimitExceededError)
                    else "INVALID_PDF"
                )
                message = str(exc)
            retryable = False
        except Exception as exc:  # noqa: BLE001 - record failure without exposing SQL parameters
            await self._store.update_source_progress(
                source_id,
                expected_attempt=expected_attempt,
                expected_status=stage,
                status=SourceStatus.FAILED,
                error_code="INGESTION_FAILED",
                error_message="Document processing failed due to a temporary error. Please retry.",
                retryable=True,
                touch_heartbeat=False,
            )
            # SQL exceptions may contain entire passages and bind parameters.
            logger.error("Ingestion failed source_id=%s stage=%s exception=%s",
                         source_id, stage.value, type(exc).__name__)
            return

        await self._store.update_source_progress(
            source_id,
            expected_attempt=expected_attempt,
            expected_status=stage,
            status=SourceStatus.FAILED,
            error_code=code,
            error_message=message,
            retryable=retryable,
            touch_heartbeat=False,
        )

    async def retry_source(
        self,
        *,
        workspace_id: UUID,
        source_id: UUID,
        owner_id: str,
        background_tasks: BackgroundTasks,
    ) -> SourceRecord:
        workspace = await self._store.get_workspace(
            workspace_id, owner_id, allow_demo=True
        )
        if workspace is None:
            raise AppError(
                status_code=404,
                code="WORKSPACE_NOT_FOUND",
                message="Workspace was not found.",
            )
        if workspace.is_demo:
            raise AppError(
                status_code=403,
                code="DEMO_READ_ONLY",
                message="Demo workspace is read-only.",
            )
        source = await self._store.reset_source_for_retry(
            workspace_id, source_id, owner_id
        )
        if source is None:
            raise AppError(
                status_code=404,
                code="SOURCE_NOT_FOUND",
                message="Source was not found.",
            )
        background_tasks.add_task(
            self._tracked_job, source
        )
        return source

    async def request_delete_source(
        self,
        *,
        workspace_id: UUID,
        source_id: UUID,
        owner_id: str,
        background_tasks: BackgroundTasks,
    ) -> SourceRecord:
        workspace = await self._store.get_workspace(
            workspace_id, owner_id, allow_demo=True
        )
        if workspace is None:
            raise AppError(
                status_code=404,
                code="WORKSPACE_NOT_FOUND",
                message="Workspace was not found.",
            )
        if workspace.is_demo:
            raise AppError(
                status_code=403,
                code="DEMO_READ_ONLY",
                message="Demo workspace is read-only.",
            )
        source = await self._store.mark_source_deleting(
            workspace_id, source_id, owner_id
        )
        if source is None:
            raise AppError(
                status_code=404,
                code="SOURCE_NOT_FOUND",
                message="Source was not found.",
            )
        background_tasks.add_task(self.finalize_source_deletion_task, source.id)
        return source

    async def finalize_source_deletion_task(self, source_id: UUID) -> None:
        result = await self._store.finalize_source_deletion(source_id)
        if result is not None and result.should_delete_remote:
            await self._object_storage.delete_object(result.object_key)
            await self._store.delete_stored_object_row(result.stored_object_id)

    async def delete_workspace(self, *, workspace_id: UUID, owner_id: str) -> None:
        workspace = await self._store.get_workspace(
            workspace_id, owner_id, allow_demo=True
        )
        if workspace is None:
            raise AppError(
                status_code=404,
                code="WORKSPACE_NOT_FOUND",
                message="Workspace was not found.",
            )
        if workspace.is_demo:
            raise AppError(
                status_code=403,
                code="DEMO_READ_ONLY",
                message="Demo workspace deletion is forbidden.",
            )
        deletions = await self._store.delete_workspace(workspace_id, owner_id)
        if deletions is None:
            raise AppError(
                status_code=404,
                code="WORKSPACE_NOT_FOUND",
                message="Workspace was not found.",
            )
        for result in deletions:
            if result.should_delete_remote:
                await self._object_storage.delete_object(result.object_key)
                await self._store.delete_stored_object_row(result.stored_object_id)

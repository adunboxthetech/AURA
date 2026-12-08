from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol
from uuid import UUID

from app.core.errors import AppError
from app.db.models import ChunkContentType, DocType, ExtractionMethod, SourceStatus

REINDEX_REQUIRED_CODE = "EMBEDDING_REINDEX_REQUIRED"
REINDEX_REQUIRED_MESSAGE = "This source was indexed before embeddings were enabled. Please retry."
DEMO_REINDEX_REQUIRED_MESSAGE = "This demo source needs embeddings from the configured provider."


class SourceAbortedError(Exception):
    """A worker lost its ingestion attempt or the source was deleted."""


@dataclass(frozen=True)
class WorkspaceRecord:
    id: UUID
    owner_id: str
    name: str
    is_demo: bool
    source_count: int
    storage_used_bytes: int
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True)
class StoredObjectRecord:
    id: UUID
    sha256: str
    object_key: str
    size_bytes: int
    ref_count: int
    state: str
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True)
class SourceRecord:
    id: UUID
    workspace_id: UUID
    owner_id: str
    stored_object_id: UUID
    filename: str
    doc_type: DocType
    status: SourceStatus
    ingestion_attempt: int
    total_pages: int | None
    processed_pages: int
    size_bytes: int
    object_key: str
    sha256: str
    extraction_summary: dict[str, Any]
    error_code: str | None
    error_message: str | None
    retryable: bool
    created_at: datetime
    updated_at: datetime
    heartbeat_at: datetime


@dataclass(frozen=True)
class ChunkCreate:
    ordinal: int
    text: str
    section_heading: str | None
    content_type: ChunkContentType
    page_start: int
    page_end: int
    page_segments_json: list[dict[str, Any]]
    extraction_method: ExtractionMethod
    content_sha256: str
    embedding: list[float] | None = None


@dataclass(frozen=True)
class ChunkRecord:
    id: UUID
    workspace_id: UUID
    source_id: UUID
    owner_id: str
    ordinal: int
    text: str
    section_heading: str | None
    content_type: ChunkContentType
    page_start: int
    page_end: int
    page_segments_json: list[dict[str, Any]]
    extraction_method: ExtractionMethod
    content_sha256: str
    created_at: datetime
    embedding: list[float] | None = None


@dataclass(frozen=True)
class ChunkCandidate:
    chunk_id: UUID
    source_id: UUID
    source_name: str
    workspace_id: UUID
    owner_id: str
    ordinal: int
    text: str
    section_heading: str | None
    content_type: ChunkContentType
    page_start: int
    page_end: int
    page_segments_json: list[dict[str, Any]]
    extraction_method: ExtractionMethod
    rank: int
    raw_score: float


def filter_ready_source_selection(
    sources: Sequence[tuple[UUID, SourceStatus]], selected_source_ids: Sequence[UUID] | None
) -> list[UUID]:
    statuses = dict(sources)
    selected = dict.fromkeys(selected_source_ids) if selected_source_ids else statuses
    if not selected.keys() <= statuses.keys():
        raise AppError(
            status_code=422,
            code="INVALID_SOURCE_SELECTION",
            message="One or more selected sources are invalid.",
        )
    return [source_id for source_id in selected if statuses[source_id] == SourceStatus.READY]


@dataclass(frozen=True)
class UserQuotaSnapshot:
    active_sources: int
    logical_storage_bytes: int


@dataclass(frozen=True)
class AcquiredObjectResult:
    stored_object: StoredObjectRecord
    already_existed: bool


@dataclass(frozen=True)
class DeletionResult:
    stored_object_id: UUID
    object_key: str
    should_delete_remote: bool


@dataclass(frozen=True)
class DemoSeedSourceSpec:
    source_id: UUID
    filename: str
    doc_type: DocType
    sha256: str
    object_key: str
    size_bytes: int
    total_pages: int
    extraction_summary: dict[str, Any]
    chunks: list[ChunkCreate]


class Phase1Store(Protocol):
    """Owner-scoped repository contract for Phase 1 workspaces, sources, objects, and chunks."""

    # Workspaces
    async def list_owned_workspaces(self, owner_id: str) -> list[WorkspaceRecord]: ...

    async def get_workspace(
        self,
        workspace_id: UUID,
        owner_id: str | None,
        *,
        allow_demo: bool = True,
    ) -> WorkspaceRecord | None: ...

    async def create_workspace(self, owner_id: str, name: str) -> WorkspaceRecord: ...

    async def rename_workspace(
        self, workspace_id: UUID, owner_id: str, name: str
    ) -> WorkspaceRecord | None: ...

    async def delete_workspace(
        self, workspace_id: UUID, owner_id: str
    ) -> list[DeletionResult] | None: ...

    # Quotas & circuit breakers
    async def get_user_quota_usage(self, owner_id: str) -> UserQuotaSnapshot: ...

    async def get_global_object_storage_bytes(self) -> int: ...

    async def get_global_db_usage_bytes(self) -> int: ...

    # Deduplicated stored objects & sources
    async def acquire_or_create_stored_object(
        self,
        *,
        sha256: str,
        size_bytes: int,
        object_key: str,
    ) -> AcquiredObjectResult: ...

    async def mark_stored_object_ready_and_create_source(
        self,
        *,
        stored_object_id: UUID,
        workspace_id: UUID,
        owner_id: str,
        filename: str,
        doc_type: DocType,
    ) -> SourceRecord: ...

    async def create_source_for_existing_object(
        self,
        *,
        stored_object_id: UUID,
        workspace_id: UUID,
        owner_id: str,
        filename: str,
        doc_type: DocType,
    ) -> SourceRecord: ...

    async def rollback_failed_upload(self, stored_object_id: UUID) -> None: ...

    async def release_unused_object_ref(
        self, stored_object_id: UUID
    ) -> DeletionResult | None: ...

    async def delete_stored_object_row(self, stored_object_id: UUID) -> None: ...

    async def get_stored_object(self, stored_object_id: UUID) -> StoredObjectRecord | None: ...

    async def list_sources(
        self,
        workspace_id: UUID,
        owner_id: str | None,
        *,
        allow_demo: bool = True,
    ) -> list[SourceRecord]: ...

    async def get_source(
        self,
        workspace_id: UUID,
        source_id: UUID,
        owner_id: str | None,
        *,
        allow_demo: bool = True,
    ) -> SourceRecord | None: ...

    async def get_source_by_id(self, source_id: UUID) -> SourceRecord | None: ...

    async def update_source_progress(
        self,
        source_id: UUID,
        *,
        expected_attempt: int,
        status: SourceStatus | None = None,
        expected_status: SourceStatus | None = None,
        total_pages: int | None = None,
        processed_pages: int | None = None,
        extraction_summary: dict[str, Any] | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
        clear_error: bool = False,
        retryable: bool | None = None,
        touch_heartbeat: bool = True,
        start_new_attempt: bool = False,
    ) -> SourceRecord: ...

    async def reset_source_for_retry(
        self,
        workspace_id: UUID,
        source_id: UUID,
        owner_id: str,
    ) -> SourceRecord | None: ...

    async def replace_source_chunks(
        self,
        source_id: UUID,
        workspace_id: UUID,
        owner_id: str,
        chunks: list[ChunkCreate],
        *,
        expected_attempt: int,
        expected_status: SourceStatus | None = None,
    ) -> list[ChunkRecord]: ...

    async def delete_source_chunks(
        self, source_id: UUID, workspace_id: UUID, owner_id: str, *,
        expected_attempt: int, expected_status: SourceStatus,
    ) -> None: ...

    async def list_source_chunks(
        self,
        workspace_id: UUID,
        source_id: UUID,
        owner_id: str | None,
        *,
        allow_demo: bool = True,
    ) -> list[ChunkRecord]: ...

    async def list_chunks_for_indexing(
        self, source_id: UUID, workspace_id: UUID, owner_id: str
    ) -> list[ChunkRecord]: ...

    async def update_chunk_embeddings(
        self, source_id: UUID, workspace_id: UUID, owner_id: str,
        embeddings: list[tuple[UUID, list[float]]], *, expected_attempt: int,
    ) -> int: ...

    async def count_unembedded_chunks(
        self, source_id: UUID, workspace_id: UUID, owner_id: str
    ) -> int: ...

    async def resolve_ready_source_ids(
        self,
        workspace_id: UUID,
        owner_id: str | None,
        selected_source_ids: Sequence[UUID] | None,
        *,
        allow_demo: bool = True,
    ) -> list[UUID]: ...

    async def search_dense_chunks(
        self,
        workspace_id: UUID,
        owner_id: str | None,
        query_embedding: list[float],
        *,
        source_ids: Sequence[UUID],
        limit: int,
        allow_demo: bool = True,
    ) -> list[ChunkCandidate]: ...

    async def search_lexical_chunks(
        self,
        workspace_id: UUID,
        owner_id: str | None,
        query_text: str,
        *,
        source_ids: Sequence[UUID],
        limit: int,
        allow_demo: bool = True,
    ) -> list[ChunkCandidate]: ...

    async def mark_source_deleting(
        self,
        workspace_id: UUID,
        source_id: UUID,
        owner_id: str,
    ) -> SourceRecord | None: ...

    async def finalize_source_deletion(self, source_id: UUID) -> DeletionResult | None: ...

    async def reconcile_stale_sources(
        self,
        stale_before: datetime,
    ) -> list[SourceRecord]: ...

    async def reconcile_interrupted_on_startup(
        self,
    ) -> tuple[list[SourceRecord], list[UUID]]: ...

    async def list_deleting_source_ids(self) -> list[UUID]: ...

    async def reconcile_orphaned_stored_objects(self) -> list[DeletionResult]: ...

    async def seed_demo_workspace(
        self,
        *,
        workspace_id: UUID,
        workspace_name: str,
        sources: list[DemoSeedSourceSpec],
    ) -> WorkspaceRecord: ...

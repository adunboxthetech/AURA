"""One-use, owner-scoped handoff from private storage to normal ingestion."""

import asyncio
import hashlib
import io
import logging
import zlib
from datetime import UTC, datetime
from uuid import uuid4

from fastapi import UploadFile
from sqlalchemy import text
from starlette.datastructures import Headers

from app.core.errors import AppError
from app.storage.budget import reserve_pdf_read

log = logging.getLogger(__name__)
MATCH = text("""
    SELECT o.object_key FROM stored_objects o JOIN source_documents s ON s.stored_object_id=o.id
    WHERE o.sha256=:digest AND o.size_bytes=:size AND o.state='ready'
    AND s.status='ready' AND s.owner_id=:owner LIMIT 1
""")


class VerifiedUpload(UploadFile):
    """Only receive() constructs these, never FastAPI multipart parsing."""

    def __init__(self, data: bytes, filename: str, digest: str, direct_key: str | None):
        super().__init__(
            io.BytesIO(data),
            filename=filename,
            headers=Headers({"content-type": "application/pdf"}),
        )
        self.data = data
        self.digest = digest
        self.direct_key = direct_key


MAX_UPLOAD_PARTS = 40
UPLOAD_URL_TTL_SECONDS = 900


def invalid():
    return AppError(status_code=409, code="INVALID_UPLOAD", message="Please restart the upload.")


def part_layout(ticket, length, count):
    width = (length + count - 1) // count
    return [(f"incoming/{ticket}/{i}", min(width, length - i * width)) for i in range(count)]


def unpack(data, size):
    # Never materialize an unbounded expansion, even for malformed gzip.
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    try:
        result = decoder.decompress(data, size + 1)
    except zlib.error as exc:
        raise invalid() from exc
    if len(result) != size or not decoder.eof or decoder.unused_data:
        raise invalid()
    return result


async def prepare(state, workspace, owner, size, digest, wire_size=None, parts=1):
    cfg = state.settings
    store = state.phase1_store
    if not cfg.direct_upload_enabled or not hasattr(state.object_storage, "sign_upload"):
        return None
    if size > cfg.max_upload_mb * 1024**2:
        raise AppError(status_code=413, code="FILE_TOO_LARGE", message="PDF is too large.")
    if not await store.get_workspace(workspace, owner, allow_demo=False):
        raise invalid()
    quota, _ = await store.upload_preflight(owner)
    wire_size = size if wire_size is None else wire_size
    if (
        not 0 < wire_size <= size
        or not 1 <= parts <= MAX_UPLOAD_PARTS
        or (parts > 1 and wire_size < parts * 512 * 1024)
    ):
        raise invalid()
    alternate = wire_size != size or parts > 1
    ticket = uuid4()
    direct_key = f"objects/direct/{ticket}.pdf"
    args = {"owner": owner, "w": workspace, "id": ticket, "size": size, "digest": digest}
    async with state.db_engine.begin() as conn:
        await conn.execute(text("SELECT pg_advisory_xact_lock(713455)"))
        reuse = bool(await conn.scalar(MATCH, args))
        if reuse:
            alternate, wire_size, parts = False, size, 1
        now = datetime.now(UTC)
        used = await conn.scalar(
            text("SELECT reserved_bytes FROM pdf_transfer_usage WHERE month_utc=:month"),
            {"month": now.year * 100 + now.month},
        )
        if (used or 0) + wire_size > cfg.max_monthly_pdf_transfer_mb * 1024**2:
            # The standard multipart route can ingest directly from memory.
            return None
        count, pending, total = (
            await conn.execute(
                text("""
            SELECT count(*) FILTER(WHERE owner_id=:owner AND NOT claimed),
            coalesce(sum(size_bytes) FILTER(WHERE owner_id=:owner AND NOT claimed),0),
            coalesce(sum(size_bytes) FILTER(WHERE NOT reuse AND NOT EXISTS (SELECT 1 FROM stored_objects o WHERE o.object_key=direct_key)),0)
              + (SELECT coalesce(sum(size_bytes),0) FROM stored_objects)
            FROM upload_tickets
        """),
                args,
            )
        ).one()
        if (
            quota.active_sources + count >= cfg.max_user_sources
            or quota.logical_storage_bytes + pending + size > cfg.max_user_storage_mb * 1024**2
            or (
                not reuse
                and total + size + (wire_size if alternate else 0)
                > cfg.max_global_object_storage_mb * 1024**2
            )
        ):
            raise AppError(status_code=422, code="UPLOAD_QUOTA", message="Upload limit reached.")
        await conn.execute(
            text("""
            INSERT INTO upload_tickets(id,workspace_id,owner_id,size_bytes,digest,reuse,direct_key,wire_size,parts,expires)
            VALUES (:id,:w,:owner,:size,:digest,:reuse,:key,:wire,:parts,now()+interval '30 minutes')
        """),
            {
                **args,
                "reuse": reuse,
                "key": None if reuse or alternate else direct_key,
                "wire": wire_size if alternate else None,
                "parts": parts,
            },
        )
    if alternate:
        return {
            "ticket": ticket,
            "url": None,
            "expires_in_seconds": UPLOAD_URL_TTL_SECONDS,
            "urls": [
                state.object_storage.sign_upload(k, n)
                for k, n in part_layout(ticket, wire_size, parts)
            ],
        }
    return {
        "ticket": ticket,
        "expires_in_seconds": UPLOAD_URL_TTL_SECONDS,
        "url": None if reuse else state.object_storage.sign_upload(direct_key, size),
    }


async def renew(state, workspace, owner, ticket):
    """Extend an unclaimed upload ticket (max 2h total lifetime) and issue fresh PUT URLs."""
    if not state.settings.direct_upload_enabled or not hasattr(state.object_storage, "sign_upload"):
        raise invalid()
    if not await state.phase1_store.get_workspace(workspace, owner, allow_demo=False):
        raise invalid()
    async with state.db_engine.begin() as conn:
        row = (
            await conn.execute(
                text("""
                UPDATE upload_tickets
                SET expires = LEAST(now() + interval '30 minutes', created_at + interval '2 hours')
                WHERE id=:id AND owner_id=:owner AND workspace_id=:w
                AND NOT claimed AND expires>now()
                AND created_at + interval '2 hours' > now()
                RETURNING size_bytes, reuse, direct_key, wire_size, parts
                """),
                {"id": ticket, "owner": owner, "w": workspace},
            )
        ).first()
    if not row or row.reuse:
        raise invalid()
    wire = row.wire_size or row.size_bytes
    if row.wire_size:
        return {
            "ticket": ticket,
            "url": None,
            "expires_in_seconds": UPLOAD_URL_TTL_SECONDS,
            "urls": [
                state.object_storage.sign_upload(k, n)
                for k, n in part_layout(ticket, wire, row.parts)
            ],
        }
    return {
        "ticket": ticket,
        "expires_in_seconds": UPLOAD_URL_TTL_SECONDS,
        "url": state.object_storage.sign_upload(row.direct_key, row.size_bytes),
    }


async def receive(state, workspace, owner, ticket, filename):
    if not state.settings.direct_upload_enabled:
        raise invalid()
    async with state.db_engine.begin() as conn:
        row = (
            await conn.execute(
                text("""
            UPDATE upload_tickets SET claimed=true
            WHERE id=:id AND owner_id=:owner AND workspace_id=:w
            AND NOT claimed AND expires>now()
            RETURNING size_bytes,digest,reuse,direct_key,wire_size,parts
        """),
                {"id": ticket, "owner": owner, "w": workspace},
            )
        ).first()
        if not row:
            raise invalid()
        key = (
            await conn.scalar(MATCH, {"owner": owner, "size": row.size_bytes, "digest": row.digest})
            if row.reuse
            else row.direct_key or f"incoming/{ticket}"
        )
    if not key or not await state.phase1_store.get_workspace(workspace, owner, allow_demo=False):
        raise invalid()
    wire = row.wire_size or row.size_bytes
    await reserve_pdf_read(state.phase1_store, state.settings, wire)

    async def read_one(path, length):
        stream = await state.object_storage.get_object_range(path)
        buf = io.BytesIO()
        async for block in stream.body:
            if buf.tell() + len(block) > length:
                raise invalid()
            buf.write(block)
        if buf.tell() != length:
            raise invalid()
        return buf.getvalue()

    if row.wire_size:
        sem = asyncio.Semaphore(4)

        async def read_bounded(path, length):
            async with sem:
                return await read_one(path, length)

        pieces = await asyncio.gather(
            *(read_bounded(k, n) for k, n in part_layout(ticket, wire, row.parts))
        )
        data = b"".join(pieces)
        del pieces
        if wire != row.size_bytes:
            data = await asyncio.to_thread(unpack, data, row.size_bytes)
    else:
        data = await read_one(key, wire)
    if hashlib.sha256(data).hexdigest() != row.digest:
        raise invalid()
    return VerifiedUpload(data, filename, row.digest, row.direct_key)


async def sweep_once(engine, storage):
    # Serialize cleanup with object acquisition. Never delete an adopted object,
    # including one still between acquisition and source commit.
    async with engine.begin() as conn:
        rows = (
            await conn.execute(
                text("""
            SELECT id, reuse, direct_key, wire_size, parts FROM upload_tickets
            WHERE expires<now()-interval '2 minutes' ORDER BY expires
            LIMIT 100 FOR UPDATE SKIP LOCKED
        """)
            )
        ).all()
        disposable = []
        for ticket, reuse, key, wire, parts in rows:
            if (
                key
                and await conn.scalar(
                    text("SELECT 1 FROM stored_objects WHERE object_key=:key"), {"key": key}
                )
                or reuse
            ):
                await conn.execute(text("DELETE FROM upload_tickets WHERE id=:id"), {"id": ticket})
            else:
                # Fence late finish calls before releasing the lock for remote I/O.
                await conn.execute(
                    text("UPDATE upload_tickets SET claimed=true WHERE id=:id"), {"id": ticket}
                )
                keys = (
                    [k for k, _ in part_layout(ticket, wire, parts)]
                    if wire
                    else [key or f"incoming/{ticket}"]
                )
                disposable.append((ticket, keys))
    for ticket, keys in disposable:
        for key in keys:
            await storage.delete_object(key)
        async with engine.begin() as conn:
            await conn.execute(text("DELETE FROM upload_tickets WHERE id=:id"), {"id": ticket})


async def sweep_uploads(engine, storage):
    while True:
        try:
            await sweep_once(engine, storage)
        except Exception as exc:  # noqa: BLE001 - cleanup retries on the next cycle
            log.warning("Upload cleanup delayed (%s)", type(exc).__name__)
        await asyncio.sleep(60)

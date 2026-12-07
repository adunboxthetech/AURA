from __future__ import annotations

import asyncio
import hashlib
from collections.abc import AsyncIterator
from typing import BinaryIO

from app.core.errors import AppError
from app.storage.protocol import ObjectRangeStream, StoredObjectMetadata

_STREAM_CHUNK_BYTES = 64 * 1024


class InMemoryObjectStorage:
    """In-memory ObjectStorage implementation for OFFLINE_DEMO_MODE and offline tests."""

    def __init__(self) -> None:
        self._objects: dict[str, tuple[bytes, str, str]] = {}
        self._lock = asyncio.Lock()
        self.put_calls: int = 0
        self.delete_calls: int = 0

    async def put_object(
        self,
        key: str,
        data: bytes | BinaryIO,
        *,
        content_type: str = "application/pdf",
    ) -> StoredObjectMetadata:
        if isinstance(data, (bytes, bytearray)):
            raw = bytes(data)
        else:
            raw = data.read()
        etag = hashlib.sha256(raw).hexdigest()
        async with self._lock:
            self._objects[key] = (raw, content_type, etag)
            self.put_calls += 1
        return StoredObjectMetadata(
            size_bytes=len(raw),
            etag=etag,
            content_type=content_type,
        )

    async def head_object(self, key: str) -> StoredObjectMetadata | None:
        async with self._lock:
            entry = self._objects.get(key)
        if entry is None:
            return None
        raw, content_type, etag = entry
        return StoredObjectMetadata(
            size_bytes=len(raw),
            etag=etag,
            content_type=content_type,
        )

    async def get_object_range(
        self,
        key: str,
        *,
        start: int | None = None,
        end: int | None = None,
    ) -> ObjectRangeStream:
        async with self._lock:
            entry = self._objects.get(key)
        if entry is None:
            raise AppError(
                status_code=404,
                code="SOURCE_FILE_NOT_FOUND",
                message="Stored document file was not found.",
            )
        raw, content_type, etag = entry
        total = len(raw)

        if start is None and end is None:
            sliced = raw
            content_range: str | None = None
        else:
            if start is None and end is not None:
                # Suffix byte range: last `end` bytes
                s = max(0, total - end)
                e = total - 1
            else:
                s = 0 if start is None else max(0, start)
                e = total - 1 if end is None else min(end, total - 1)
            sliced = raw[s : e + 1]
            content_range = f"bytes {s}-{e}/{total}"

        async def _iter_chunks() -> AsyncIterator[bytes]:
            for offset in range(0, len(sliced), _STREAM_CHUNK_BYTES):
                yield sliced[offset : offset + _STREAM_CHUNK_BYTES]

        return ObjectRangeStream(
            body=_iter_chunks(),
            content_length=len(sliced),
            total_size=total,
            content_range=content_range,
            etag=etag,
            content_type=content_type,
        )

    async def delete_object(self, key: str) -> None:
        async with self._lock:
            self._objects.pop(key, None)
            self.delete_calls += 1

    async def has_object(self, key: str) -> bool:
        async with self._lock:
            return key in self._objects

    async def object_count(self) -> int:
        async with self._lock:
            return len(self._objects)

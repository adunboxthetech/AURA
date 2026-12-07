from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import BinaryIO, Protocol


@dataclass(frozen=True)
class StoredObjectMetadata:
    size_bytes: int
    etag: str | None = None
    content_type: str = "application/pdf"


@dataclass(frozen=True)
class ObjectRangeStream:
    body: AsyncIterator[bytes]
    content_length: int
    total_size: int
    content_range: str | None
    etag: str | None
    content_type: str = "application/pdf"


class ObjectStorage(Protocol):
    """Private object storage protocol (zero local disk persistence, no public URLs)."""

    async def put_object(
        self,
        key: str,
        data: bytes | BinaryIO,
        *,
        content_type: str = "application/pdf",
    ) -> StoredObjectMetadata: ...

    async def head_object(self, key: str) -> StoredObjectMetadata | None: ...

    async def get_object_range(
        self,
        key: str,
        *,
        start: int | None = None,
        end: int | None = None,
    ) -> ObjectRangeStream: ...

    async def delete_object(self, key: str) -> None: ...

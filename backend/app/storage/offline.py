from __future__ import annotations

from typing import BinaryIO

from app.core.errors import AppError
from app.storage.protocol import ObjectRangeStream, StoredObjectMetadata


class OfflineNoopStorageAdapter:
    """Zero-credential storage adapter active when OFFLINE_DEMO_MODE=true."""

    async def put_object(
        self,
        key: str,
        data: bytes | BinaryIO,
        *,
        content_type: str = "application/pdf",
    ) -> StoredObjectMetadata:
        raise AppError(
            status_code=503,
            code="OFFLINE_DEMO_MODE",
            message="Object storage writes are disabled in OFFLINE_DEMO_MODE.",
            retryable=False,
        )

    async def head_object(self, key: str) -> StoredObjectMetadata | None:
        return None

    async def get_object_range(
        self,
        key: str,
        *,
        start: int | None = None,
        end: int | None = None,
    ) -> ObjectRangeStream:
        raise AppError(
            status_code=404,
            code="SOURCE_FILE_NOT_FOUND",
            message="No live object storage is attached in OFFLINE_DEMO_MODE.",
            retryable=False,
        )

    async def delete_object(self, key: str) -> None:
        return None

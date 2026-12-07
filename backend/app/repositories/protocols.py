from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol
from uuid import UUID

from app.db.models import ChunkContentType, DocType, ExtractionMethod, SourceStatus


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
        status: SourceStatus | None = None,
        total_pages: int | None = None,
        processed_pages: int | None = None,
        extraction_summary: dict[str, Any] | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
        clear_error: bool = False,
        retryable: bool | None = None,
        touch_heartbeat: bool = True,
    ) -> SourceRecord | None: ...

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
    ) -> list[ChunkRecord]: ...

    async def delete_source_chunks(self, source_id: UUID) -> None: ...

    async def list_source_chunks(
        self,
        workspace_id: UUID,
        source_id: UUID,
        owner_id: str | None,
        *,
        allow_demo: bool = True,
    ) -> list[ChunkRecord]: ...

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

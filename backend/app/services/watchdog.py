from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime, timedelta

from app.core.config import Settings
from app.repositories.protocols import Phase1Store
from app.storage.protocol import ObjectStorage

logger = logging.getLogger("aura.watchdog")


async def _finish_deleting_sources(
    store: Phase1Store,
    object_storage: ObjectStorage,
    source_ids: list,
) -> int:
    completed = 0
    for source_id in source_ids:
        try:
            res = await store.finalize_source_deletion(source_id)
            if res is not None and res.should_delete_remote:
                await object_storage.delete_object(res.object_key)
                await store.delete_stored_object_row(res.stored_object_id)
            completed += 1
        except Exception:
            logger.exception("Failed finalizing deletion for source_id=%s", source_id)
    return completed


async def run_watchdog_once(
    store: Phase1Store,
    settings: Settings,
    object_storage: ObjectStorage,
    *,
    now: datetime | None = None,
) -> tuple[int, int]:
    """Reconcile stalled parsing/indexing jobs (by heartbeat age) and finish deleting rows."""
    reference_now = now or datetime.now(UTC)
    stale_before = reference_now - timedelta(
        seconds=settings.ingestion_stale_timeout_seconds
    )
    stalled = await store.reconcile_stale_sources(stale_before)
    deleting_ids = await store.list_deleting_source_ids()
    cleaned = await _finish_deleting_sources(store, object_storage, deleting_ids)
    return len(stalled), cleaned


async def _finish_orphaned_objects(
    store: Phase1Store,
    object_storage: ObjectStorage,
) -> int:
    orphaned = await store.reconcile_orphaned_stored_objects()
    cleaned = 0
    for res in orphaned:
        try:
            if res.should_delete_remote:
                await object_storage.delete_object(res.object_key)
                await store.delete_stored_object_row(res.stored_object_id)
            cleaned += 1
        except Exception:
            logger.exception(
                "Failed cleaning orphaned stored_object_id=%s", res.stored_object_id
            )
    return cleaned


async def run_startup_reconciliation(
    store: Phase1Store,
    object_storage: ObjectStorage,
) -> tuple[int, int]:
    """Mark interrupted BackgroundTasks as retryable failed and clean deleting/orphaned state."""
    interrupted, deleting_ids = await store.reconcile_interrupted_on_startup()
    cleaned = await _finish_deleting_sources(store, object_storage, deleting_ids)
    orphans_cleaned = await _finish_orphaned_objects(store, object_storage)
    return len(interrupted), cleaned + orphans_cleaned


async def watchdog_loop(
    store: Phase1Store,
    settings: Settings,
    object_storage: ObjectStorage,
    *,
    interval_seconds: float = 30.0,
) -> None:
    """Periodic background watchdog loop for in-process ingestion jobs."""
    while True:
        try:
            await asyncio.sleep(interval_seconds)
            await run_watchdog_once(store, settings, object_storage)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Error in ingestion watchdog loop")

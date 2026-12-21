"""A lease covers one batch. No database connection is held during inference."""

import asyncio
import logging
from uuid import uuid4

from sqlalchemy import text

from app.embeddings.protocol import EmbeddingProviderError, l2_normalize

log = logging.getLogger(__name__)


class Enrichment:
    def __init__(self, engine, provider):
        self.engine = engine
        self.provider = provider

    async def query(self, workspace, owner, ids, query):
        if not owner or not ids:
            return None
        try:
            async with self.engine.connect() as conn:
                count = await conn.scalar(
                    text("""
                    SELECT count(*) FROM enrichment_jobs j JOIN source_documents s
                    ON s.id=j.source_id AND s.ingestion_attempt=j.attempt
                    WHERE j.complete AND s.workspace_id=:w AND s.owner_id=:o
                    AND s.status='ready' AND s.id=ANY(CAST(:ids AS uuid[]))
                """),
                    {"w": workspace, "o": owner, "ids": list(ids)},
                )
            if count == len(ids):
                vectors = await asyncio.wait_for(
                    self.provider.embed_texts([query], task_type="query"), timeout=1.5
                )
                if len(vectors) == 1:
                    return l2_normalize(vectors[0], expected_dimensions=768)
        except Exception as exc:  # noqa: BLE001 - isolate optional background work
            log.warning("Using primary index (%s)", type(exc).__name__)
        return None

    async def batch(self):
        lease = uuid4()
        async with self.engine.begin() as conn:
            source = await conn.scalar(
                text("""
                UPDATE enrichment_jobs SET lease=:lease, due=now()+interval '90 seconds'
                WHERE source_id=(
                    SELECT j.source_id FROM enrichment_jobs j JOIN source_documents s
                    ON s.id=j.source_id AND s.ingestion_attempt=j.attempt
                    WHERE s.status='ready' AND NOT j.complete AND j.due<=now()
                    ORDER BY j.due LIMIT 1 FOR UPDATE OF j SKIP LOCKED
                ) RETURNING source_id
            """),
                {"lease": lease},
            )
            if not source:
                return False
            rows = (
                await conn.execute(
                    text("""
                SELECT id,text FROM chunks WHERE source_id=:s AND gemini_embedding IS NULL
                ORDER BY ordinal LIMIT 16
            """),
                    {"s": source},
                )
            ).all()
        key = {"s": source, "lease": lease}
        try:
            texts = list(dict.fromkeys(row.text for row in rows))
            vectors = await self.provider.embed_texts(texts) if texts else []
            by_text = {
                t: str(l2_normalize(v, expected_dimensions=768))
                for t, v in zip(texts, vectors, strict=True)
            }
        except Exception as exc:  # noqa: BLE001 - isolate optional background work
            delay = 60
            if isinstance(exc, EmbeddingProviderError):
                delay = max(delay, int(exc.retry_after_seconds or 0) + 1)
            log.warning("Enrichment batch deferred (%s)", type(exc).__name__)
            async with self.engine.begin() as conn:
                await conn.execute(
                    text("""
                    UPDATE enrichment_jobs SET failures=failures+1, lease=NULL,
                    due=CASE WHEN failures<7 THEN now()+make_interval(secs =>
                        greatest(:delay,least(3600,60*power(2,failures)))) END
                    WHERE source_id=:s AND lease=:lease
                """),
                    {**key, "delay": delay},
                )
            return True
        async with self.engine.begin() as conn:
            if not await conn.scalar(
                text("""
                SELECT 1 FROM enrichment_jobs j JOIN source_documents s ON s.id=j.source_id
                WHERE j.source_id=:s AND j.lease=:lease AND s.status='ready'
                AND s.ingestion_attempt=j.attempt FOR UPDATE OF j
            """),
                key,
            ):
                return True
            if rows:
                await conn.execute(
                    text("""
                    UPDATE chunks SET gemini_embedding=CAST(:v AS vector)
                    WHERE id=:id AND source_id=:s
                """),
                    [{"id": r.id, "s": source, "v": by_text[r.text]} for r in rows],
                )
            await conn.execute(
                text("""
                UPDATE enrichment_jobs SET lease=NULL, failures=0, due=now(),
                complete=NOT EXISTS(SELECT 1 FROM chunks WHERE source_id=:s
                                    AND gemini_embedding IS NULL)
                WHERE source_id=:s AND lease=:lease
            """),
                key,
            )
        return True

    async def run(self):
        while True:
            try:
                busy = await self.batch()
            except Exception as exc:  # noqa: BLE001 - isolate optional background work
                log.warning("Enrichment postponed (%s)", type(exc).__name__)
                busy = True
            await asyncio.sleep(12 if busy else 4)

"""Aggregate database timing without recording queries, parameters or document content."""
from contextvars import ContextVar
from dataclasses import dataclass
from time import perf_counter

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncEngine


@dataclass
class QueryStats:
    count: int = 0
    seconds: float = 0.0


current_stats: ContextVar[QueryStats | None] = ContextVar("query_stats", default=None)


def observe_queries(engine: AsyncEngine) -> None:
    @event.listens_for(engine.sync_engine, "before_cursor_execute")
    def start(conn, cursor, statement, parameters, context, many):
        context.aura_start = perf_counter()

    @event.listens_for(engine.sync_engine, "after_cursor_execute")
    def finish(conn, cursor, statement, parameters, context, many):
        stats = current_stats.get()
        if stats is not None:
            stats.count += 1
            stats.seconds += perf_counter() - context.aura_start

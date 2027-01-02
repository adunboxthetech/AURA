from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from dataclasses import dataclass
from functools import partial
from html import unescape
from typing import Literal
from uuid import UUID, uuid4

from app.core.config import Settings
from app.core.errors import AppError
from app.db.models import SourceStatus
from app.embeddings.protocol import EmbeddingProviderError
from app.providers.offline_provider import offline_question_terms
from app.providers.protocol import (
    LLMProviderError,
    ProviderPreference,
    WebSearchProvider,
    WebSearchSnippet,
)
from app.providers.router import FailoverLLMRouter, close_stream
from app.providers.web_search import safe_search_query
from app.repositories.protocols import Phase1Store, conversation_not_found
from app.retrieval.rrf import FusedChunk
from app.retrieval.service import HybridRetrievalService, RetrievalResult
from app.services.citations import (
    citation_numbers,
    normalize_pdf_citations,
    quoted_pdf_source,
    resolve_answer_citations,
)
from app.services.context_budget import (
    MAX_CONTEXT_TOKENS,
    MAX_HISTORY_TURNS,
    build_grounded_messages,
)
from app.services.decision import DecisionReview, confident, normalize_references
from app.services.query_rewriter import rewrite_followup_question

DEFAULT_ABSTENTION_THRESHOLD = 0.015
_ABSTENTION = "The selected sources do not contain enough evidence to answer this."
SearchMode = Literal["auto", "local", "web"]
logger = logging.getLogger("aura.qa")


@dataclass(frozen=True)
class PreparedQuestion:
    workspace_id: UUID
    owner_id: str | None
    is_demo: bool
    question: str
    conversation_id: UUID | None
    selected_source_ids: tuple[UUID, ...]
    search_mode: SearchMode
    preferred_provider: ProviderPreference
    partial_status_message: str | None = None


def _sse(request_id: str, event: str, **data: object) -> str:
    payload = json.dumps({"request_id": request_id, **data}, ensure_ascii=False)
    return f"event: {event}\ndata: {payload}\n\n"


class QAService:
    def __init__(
        self,
        *,
        store: Phase1Store,
        retrieval_service: HybridRetrievalService,
        settings: Settings,
        llm_router: FailoverLLMRouter,
        review: DecisionReview | None = None,
        web_search_provider: WebSearchProvider | None = None,
    ) -> None:
        self._review = None if settings.offline_demo_mode else review
        self._store = store
        self._retrieval = retrieval_service
        self._settings = settings
        self._llm = llm_router
        self._web = None if settings.offline_demo_mode else web_search_provider

    async def prepare_question(
        self,
        *,
        workspace_id: UUID,
        owner_id: str | None,
        question: str,
        conversation_id: UUID | None = None,
        selected_source_ids: Sequence[UUID] = (),
        search_mode: SearchMode = "auto",
        preferred_provider: ProviderPreference = "default",
    ) -> PreparedQuestion:
        if owner_id is None and workspace_id != UUID(self._settings.demo_workspace_id):
            raise AppError(
                status_code=401,
                code="AUTH_REQUIRED",
                message="Authentication bearer token is required.",
            )
        question = question.strip()
        if not question or "\x00" in question:
            raise AppError(
                status_code=422, code="VALIDATION_ERROR", message="Enter a valid question."
            )
        workspace = await self._store.get_workspace(workspace_id, owner_id, allow_demo=True)
        if workspace is None:
            raise AppError(
                status_code=404, code="WORKSPACE_NOT_FOUND", message="Workspace was not found."
            )
        if workspace.is_demo:
            if conversation_id is not None:
                raise AppError(
                    status_code=422,
                    code="DEMO_NON_PERSISTENT_CHAT",
                    message="Demo conversations are not persisted.",
                )
            if preferred_provider != "default":
                raise AppError(
                    status_code=403,
                    code="DEMO_READ_ONLY",
                    message="The demo uses the default answer provider.",
                )
        elif conversation_id is not None and (
            await self._store.get_conversation(workspace_id, conversation_id, workspace.owner_id)
            is None
        ):
            raise conversation_not_found()

        if self._settings.offline_demo_mode:
            if search_mode == "web":
                raise AppError(status_code=403, code="DEMO_WEB_SEARCH_FORBIDDEN",
                               message="Web search is unavailable offline.")
            search_mode = "local"

        resolved = []
        if search_mode != "web" or selected_source_ids:
            resolved = await self._store.resolve_ready_source_ids(
                workspace_id,
                owner_id,
                selected_source_ids,
                allow_demo=workspace.is_demo,
                include_partial=not workspace.is_demo,
            )
        partial_message: str | None = None
        if search_mode != "web" and not workspace.is_demo and resolved:
            sources = await self._store.list_sources(
                workspace_id, owner_id, allow_demo=False
            )
            partial_sources = [
                src
                for src in sources
                if src.id in set(resolved)
                and src.status in (SourceStatus.PARSING, SourceStatus.INDEXING)
            ]
            if partial_sources:
                if len(partial_sources) == 1:
                    src = partial_sources[0]
                    idx = int((src.extraction_summary or {}).get("indexed_pages", 0))
                    tot = src.total_pages
                    partial_message = (
                        f"Searching {idx} of {tot} indexed pages while OCR continues…"
                        if tot
                        else f"Searching {idx} indexed pages while OCR continues…"
                    )
                else:
                    partial_message = (
                        f"Searching available indexed pages across {len(partial_sources)} "
                        "sources still processing…"
                    )
        return PreparedQuestion(
            workspace_id,
            owner_id,
            workspace.is_demo,
            question,
            conversation_id,
            tuple(selected_source_ids),
            search_mode,
            preferred_provider,
            partial_message,
        )

    def _evidence(self, question: str, chunks: Sequence[FusedChunk], enriched=False) -> list[FusedChunk]:
        threshold = self._settings.abstention_threshold
        if threshold is None:
            threshold = DEFAULT_ABSTENTION_THRESHOLD
        # RRF measures rank, so even an unrelated nearest neighbour scores 1/61.
        ranked = [chunk for chunk in chunks if chunk.rrf_score >= threshold]
        if self._settings.offline_demo_mode:
            # Feature hashing and OR-style lexical matching can admit boilerplate words.
            terms = offline_question_terms(question)
            return [
                chunk
                for chunk in ranked
                if terms and len(terms & offline_question_terms(chunk.text)) >= min(2, len(terms))
            ]
        minimum = 0.55
        if self._settings.evidence_mode in {"calibrated", "selective", "decision"}:
            if enriched:
                minimum = 0.70
            elif self._settings.embedding_provider == "hosted_static":
                minimum = 0.45
            elif self._settings.embedding_model.removeprefix("models/") == "gemini-embedding-2":
                minimum = 0.70
        return [
            chunk
            for chunk in ranked
            if chunk.lexical_rank is not None or (chunk.dense_similarity or 0.0) >= minimum
        ]

    async def _search_web(self, prepared: PreparedQuestion) -> list[WebSearchSnippet]:
        if not self._web or prepared.search_mode == "local":
            return []
        # Never derive search input from history, rewrites or document excerpts.
        query = safe_search_query(prepared.question)
        if not query:
            return []
        try:
            return await self._web.search(question=query)
        except (LLMProviderError, TimeoutError):
            return []

    async def _search_pdfs(self, prepared: PreparedQuestion, question: str) -> RetrievalResult:
        if prepared.search_mode != "web":
            try:
                return await self._retrieval.retrieve(
                    workspace_id=prepared.workspace_id,
                    owner_id=prepared.owner_id,
                    query=question,
                    selected_source_ids=prepared.selected_source_ids,
                    allow_demo=prepared.is_demo,
                    include_partial=not prepared.is_demo,
                )
            except (EmbeddingProviderError, TimeoutError):
                if prepared.search_mode == "local":
                    raise
        return RetrievalResult(chunks=[], retrieval_trace=[], selected_source_ids=[])

    async def stream_answer(
        self,
        prepared: PreparedQuestion,
        *,
        request_id: str,
        is_disconnected: Callable[[], Awaitable[bool]],
    ) -> AsyncIterator[str]:
        event = partial(_sse, request_id)
        workspace_id = prepared.workspace_id
        owner_id = prepared.owner_id
        conversation_id = prepared.conversation_id
        original_question = prepared.question
        history_limit = min(self._settings.max_history_turns, MAX_HISTORY_TURNS)

        try:
            if await is_disconnected():
                return
            history = []
            if prepared.search_mode != "web" and owner_id is not None and conversation_id is not None:
                history = await self._store.get_recent_history(
                    workspace_id, conversation_id, owner_id, max_turns=history_limit
                )
            rewritten_question = original_question
            if history:
                yield event(
                    "status", stage="rewriting", message="Resolving the follow-up question."
                )
                if await is_disconnected():
                    return
                rewritten_question = await rewrite_followup_question(
                    question=original_question,
                    history=history,
                    llm_router=self._llm,
                    offline_demo_mode=self._settings.offline_demo_mode,
                    max_history_turns=history_limit,
                    max_context_tokens=min(self._settings.max_context_tokens, MAX_CONTEXT_TOKENS),
                )

            allow_general = prepared.search_mode != "local"
            searching_web = self._web is not None and allow_general
            yield event(
                "status", stage="retrieving",
                message=prepared.partial_status_message or (
                    "Looking for web sources." if searching_web else
                    "Preparing your question." if prepared.search_mode == "web" else
                    "Searching the selected sources."
                ),
            )
            if await is_disconnected():
                return
            web, result = await asyncio.gather(
                self._search_web(prepared), self._search_pdfs(prepared, rewritten_question)
            )
            if await is_disconnected():
                return
            trace = [item.model_dump(mode="json") for item in result.retrieval_trace]
            fallback = False
            fast = (result.enriched or self._settings.evidence_mode == "selective") and confident(
                result.chunks, "google" if result.enriched else self._settings.embedding_provider
            )
            evidence = self._evidence(rewritten_question, result.chunks[:self._settings.retrieval_top_k], result.enriched)
            if self._review and result.chunks and not (fast and evidence):
                yield event("status", stage="retrieving", message="Checking source relevance.")
                try:
                    evidence = await self._review.select(rewritten_question, result.chunks)
                except LLMProviderError:
                    if not evidence and not allow_general:
                        raise
                    fallback = bool(evidence or web)
            # Share one prompt, one budget and one reference namespace. Give the
            # strongest PDF space before additional search results can crowd it out.
            excerpts: list[str] = []
            budget = min(self._settings.max_context_tokens, MAX_CONTEXT_TOKENS)
            prompts, included = build_grounded_messages(
                question=rewritten_question, allow_general=allow_general,
                chunks=[*web[:1], *evidence[:1], *web[1:], *evidence[1:]],
                excerpts=excerpts, max_context_tokens=budget,
            )
            if allow_general and not included and (evidence or web):
                prompts, included = build_grounded_messages(
                    question=rewritten_question, chunks=[], allow_general=True,
                    max_context_tokens=budget,
                )
            abstained = not included and not allow_general
            citations, links = [], []
            if abstained:
                grounding_mode = "abstained"
                answer = _ABSTENTION
                yield event(
                    "abstained",
                    abstained=True,
                    reason="insufficient_evidence",
                    message=answer,
                )
            else:
                review = self._review if included else None
                fallback = fallback and bool(included)
                if review:
                    first = included[0]
                    label = f"p. {first.page_start}" if isinstance(first, FusedChunk) else "Web"
                    snippet = " ".join(unescape(excerpts[0]).split())[:150]
                    yield event("status", stage="retrieving",
                                message=f"Source preview · {label} · {snippet}")
                rejected = False
                if not fallback:
                    if not review:
                        yield event("status", stage="generating", message=(
                            "Writing with sources." if included else
                            "No verified sources available. Using general knowledge."
                        ))
                    for attempt in range(2):
                        if await is_disconnected():
                            return
                        if attempt:
                            # Never feed a rejected draft back into the prompt. Rebudget
                            # the smaller request and verify against exactly what it saw.
                            yield event("status", stage="generating", message="Checking a shorter answer.")
                            retry_excerpts: list[str] = []
                            prompts, retry_chunks = build_grounded_messages(
                                question=rewritten_question, chunks=included[:3],
                                max_context_tokens=budget, allow_general=allow_general,
                                excerpts=retry_excerpts, concise_retry=True,
                            )
                            if not retry_chunks:
                                fallback = True
                                break
                            included, excerpts = retry_chunks, retry_excerpts
                        output = []
                        try:
                            async with asyncio.timeout(8 if attempt else None):
                                stream = self._llm.stream(prompts, preferred_provider=prepared.preferred_provider)
                                async with close_stream(stream):
                                    async for delta in normalize_pdf_citations(stream):
                                        if await is_disconnected():
                                            return
                                        output.append(delta)
                                        if not review:
                                            yield event("token", text=delta)
                                answer = "".join(output)
                                if not review:
                                    break
                                answer = normalize_references(answer)
                                if (
                                    allow_general
                                    and answer.lstrip().startswith("General knowledge (unverified)")
                                    and not citation_numbers(answer)
                                    and "://" not in answer
                                ):
                                    # This branch makes no source claim for the reviewer to verify.
                                    included = []
                                    yield event("token", text=answer)
                                    break
                                if not attempt:
                                    yield event("status", stage="generating", message="Verifying citations.")
                                if await is_disconnected():
                                    return
                                supported = await review.supports(rewritten_question, answer, excerpts)
                        except (LLMProviderError, TimeoutError):
                            if not review and (output or not included):
                                raise
                            fallback = True
                            break
                        if supported:
                            if await is_disconnected():
                                return
                            yield event("token", text=answer)
                            break
                        rejected = True
                    else:
                        fallback = True
                if fallback:
                    # No unchecked generated text. Fence untrusted source text and retain
                    # only the displayed source for citation resolution.
                    source_index = next(
                        (i for i, item in enumerate(included) if isinstance(item, FusedChunk)), 0
                    )
                    source = included[source_index]
                    excerpt = unescape(excerpts[source_index])
                    if isinstance(source, FusedChunk):
                        source, snippet = quoted_pdf_source(source, rewritten_question, excerpt)
                    else:
                        snippet = excerpt[:650]
                    snippet = snippet.replace("`", "ˋ")
                    reason = (
                        "I couldn't verify a generated answer." if rejected
                        else "Answer generation or review is temporarily unavailable."
                    )
                    kind = "web" if isinstance(source, WebSearchSnippet) else "PDF source"
                    answer = (
                        f"{reason} Here is a {kind} excerpt [1]."
                        f"\n\n```text\n{snippet}\n```"
                    )
                    included = [source]
                    if await is_disconnected():
                        return
                    yield event("token", text=answer)
                citations, links = resolve_answer_citations(answer, included)
                if not citations and not links and not allow_general:
                    raise LLMProviderError(
                        "CITATION_VALIDATION_FAILED",
                        message="The answer could not be verified against the selected PDFs.",
                        retryable=True,
                    )
                grounding_mode = (
                    "mixed" if citations and links else "web" if links else
                    "sources" if citations else "general"
                )

            if await is_disconnected():
                return
            yield event("citations", items=citations)
            if links:
                yield event("web_citations", grounding_mode=grounding_mode, items=links)
            if trace:
                yield event("retrieval_trace", items=trace)

            user_message_id = assistant_message_id = None
            if not prepared.is_demo and owner_id is not None:
                yield event("status", stage="saving", message="Saving the conversation.")
                if await is_disconnected():
                    return
                new_title = original_question[:60] if conversation_id is None else None
                conversation_id = conversation_id or uuid4()
                user_message, assistant_message = await self._store.append_qa_turn(
                    workspace_id,
                    conversation_id,
                    owner_id,
                    user_content=original_question,
                    assistant_content=answer,
                    citations_json=citations,
                    retrieval_trace_json=trace,
                    abstained=abstained,
                    original_question=original_question,
                    rewritten_question=rewritten_question,
                    new_conversation_title=new_title,
                    grounding_mode=grounding_mode,
                    web_citations_json=links,
                )
                user_message_id = str(user_message.id)
                assistant_message_id = str(assistant_message.id)
            yield event(
                "done",
                conversation_id=str(conversation_id) if conversation_id else None,
                user_message_id=user_message_id,
                assistant_message_id=assistant_message_id,
                abstained=abstained,
                grounding_mode=grounding_mode,
            )
        except LLMProviderError as exc:
            if not await is_disconnected():
                if exc.code == "WEB_SEARCH_NO_RESULTS":
                    message = "The web search returned no usable sources."
                elif exc.message:
                    message = exc.message
                else:
                    message = "The answer service is temporarily unavailable. Please retry later."
                yield event(
                    "error",
                    code=exc.code,
                    retryable=exc.retryable,
                    message=message,
                )
        except EmbeddingProviderError as exc:
            if not await is_disconnected():
                yield event(
                    "error",
                    code="PROVIDER_UNAVAILABLE",
                    retryable=exc.retryable,
                    message="The source search service is temporarily unavailable. Please retry later.",
                )
        except AppError as exc:
            if not await is_disconnected():
                yield event("error", code=exc.code, retryable=exc.retryable, message=str(exc))
        except Exception as exc:  # noqa: BLE001 - terminal SSE error boundary
            # Provider errors and SQL exceptions may contain request payloads.
            logger.error("Q&A failed request_id=%s error_type=%s", request_id, type(exc).__name__)
            if not await is_disconnected():
                yield event(
                    "error",
                    code="INTERNAL_SERVER_ERROR",
                    retryable=True,
                    message="An unexpected error occurred.",
                )

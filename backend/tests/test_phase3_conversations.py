from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import UTC, datetime
from uuid import UUID, uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.exc import IntegrityError

from app.core.config import DEMO_WORKSPACE_ID
from app.core.errors import AppError
from app.db.models import MessageRole
from app.repositories.postgres import PostgresPhase1Store
from app.repositories.protocols import format_message_cursor
from tests.test_phase1_workspaces_auth import _make_auth_app, _token
from tests.test_phase2_postgres_integration import postgres_connection  # noqa: F401


async def test_conversation_crud_and_message_cursor() -> None:
    app, key, issuer, audience = _make_auth_app()
    app.state.settings.rate_limit_user_per_minute = 40
    store = app.state.phase1_store
    workspace = await store.create_workspace("alice", "Operating Systems")
    headers = {"Authorization": f"Bearer {_token(key, issuer, audience, 'alice')}"}
    path = f"/api/workspaces/{workspace.id}/conversations"
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver", headers=headers
    ) as client:
        assert (await client.get(path)).json() == {"items": []}
        created = await client.post(path, json={"title": "  FIFO discussion  "})
        assert created.status_code == 201
        conversation = created.json()
        assert conversation["title"] == "FIFO discussion"
        assert "owner_id" not in conversation
        assert (await client.get(f"{path}/{conversation['id']}")).json() == conversation
        other = (await client.post(path, json={"title": " "})).json()
        assert other["title"] == "New conversation"
        assert (await client.post(path, json={"title": "x" * 121})).status_code == 422

        conversation_id = UUID(conversation["id"])
        await asyncio.gather(
            *(
                store.append_qa_turn(
                    workspace.id,
                    conversation_id,
                    "alice",
                    user_content=f"Question {index}",
                    assistant_content=f"Answer {index}",
                    citations_json=[],
                    retrieval_trace_json=[],
                    abstained=False,
                    original_question=f"Question {index}",
                    rewritten_question=f"Query {index}",
                )
                for index in range(4)
            )
        )
        listed = (await client.get(path)).json()["items"]
        assert [row["id"] for row in listed] == [conversation["id"], other["id"]]
        endpoint = f"{path}/{conversation_id}/messages"
        all_messages = (await client.get(endpoint)).json()["items"]
        assert len(all_messages) == 8
        assert len({row["created_at"] for row in all_messages}) == 8
        assert [row["role"] for row in all_messages] == ["user", "assistant"] * 4
        for user, assistant in zip(all_messages[::2], all_messages[1::2], strict=True):
            assert user["content"][-1] == assistant["content"][-1]
            assert user["original_question"] == user["content"]
            assert user["rewritten_question"].startswith("Query ")
        cursor = None
        paged_ids = []
        while True:
            params = {"limit": 1}
            if cursor:
                params["before"] = cursor
            page = (await client.get(endpoint, params=params)).json()
            paged_ids.extend(row["id"] for row in page["items"])
            cursor = page["next_before"]
            if cursor is None:
                break
        assert paged_ids == [row["id"] for row in reversed(all_messages)]
        assert (await client.get(endpoint, params={"limit": 0})).status_code == 422
        assert (await client.get(endpoint, params={"limit": 101})).status_code == 422
        assert (
            await client.get(endpoint, params={"before": "2026-12-09T12:00:00"})
        ).status_code == 422
        user, assistant = all_messages[:2]
        protected = await client.delete(f"{endpoint}/{assistant['id']}")
        assert (protected.status_code, protected.json()["error"]["code"]) == (
            403,
            "ASSISTANT_MESSAGE_PROTECTED",
        )
        assert (await client.delete(f"{endpoint}/{user['id']}")).status_code == 204
        assert (await client.delete(f"{endpoint}/{user['id']}")).status_code == 404
        assert (await client.delete(f"{path}/{conversation_id}")).status_code == 204
        assert (await client.get(endpoint)).json()["error"]["code"] == "CONVERSATION_NOT_FOUND"
        assert conversation_id not in store._messages


async def test_recent_history_counts_strict_turn_boundaries_after_user_deletion() -> None:
    app, _, _, _ = _make_auth_app()
    store = app.state.phase1_store
    workspace = await store.create_workspace("alice", "Operating Systems")
    conversation = await store.create_conversation(workspace.id, "alice", "Turns")

    turns = []
    for idx in range(1, 5):
        u, a = await store.append_qa_turn(
            workspace.id,
            conversation.id,
            "alice",
            user_content=f"U{idx}",
            assistant_content=f"A{idx}",
            citations_json=[],
            retrieval_trace_json=[],
            abstained=False,
            original_question=f"U{idx}",
            rewritten_question=f"U{idx}",
        )
        turns.append((u, a))

    # Delete Turn 4's user message; last 3 turns must still be turns 2, 3, and 4 (never Turn 1's A1).
    await store.delete_user_message(workspace.id, conversation.id, turns[3][0].id, "alice")
    recent = await store.get_recent_history(workspace.id, conversation.id, "alice", max_turns=3)
    assert [msg.content for msg in recent] == ["U2", "A2", "U3", "A3", "A4"]


async def test_tie_safe_compound_cursor_pagination_with_identical_timestamps() -> None:
    app, key, issuer, audience = _make_auth_app()
    store = app.state.phase1_store
    workspace = await store.create_workspace("alice", "Ties")
    conversation = await store.create_conversation(workspace.id, "alice", "Same Timestamp")
    u, a = await store.append_qa_turn(
        workspace.id,
        conversation.id,
        "alice",
        user_content="Same-ts user",
        assistant_content="Same-ts assistant",
        citations_json=[],
        retrieval_trace_json=[],
        abstained=False,
        original_question="Same-ts user",
        rewritten_question="Same-ts user",
    )
    shared_ts = datetime(2026, 12, 9, 12, 0, 0, tzinfo=UTC)
    store._messages[conversation.id] = [
        replace(u, created_at=shared_ts),
        replace(a, created_at=shared_ts),
    ]

    headers = {"Authorization": f"Bearer {_token(key, issuer, audience, 'alice')}"}
    endpoint = f"/api/workspaces/{workspace.id}/conversations/{conversation.id}/messages"
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver", headers=headers
    ) as client:
        page1 = (await client.get(endpoint, params={"limit": 1})).json()
        assert len(page1["items"]) == 1
        assert page1["next_before"] is not None
        assert "|" in page1["next_before"]

        page2 = (
            await client.get(endpoint, params={"limit": 1, "before": page1["next_before"]})
        ).json()
        assert len(page2["items"]) == 1
        assert page2["next_before"] is None
        seen_ids = {page1["items"][0]["id"], page2["items"][0]["id"]}
        assert seen_ids == {str(u.id), str(a.id)}

        # Plain ISO-8601 UTC datetime cursor remains accepted for backward compatibility.
        older = (
            await client.get(
                endpoint, params={"limit": 10, "before": "2026-12-09T12:00:01+00:00"}
            )
        ).json()
        assert len(older["items"]) == 2
        assert (
            await client.get(endpoint, params={"before": "not-a-cursor|not-a-uuid"})
        ).status_code == 422


async def test_owner_scope_and_demo_protection() -> None:
    app, key, issuer, audience = _make_auth_app()
    store = app.state.phase1_store
    alice = await store.create_workspace("alice", "Private")
    bob = await store.create_workspace("bob", "Own")
    conversation = await store.create_conversation(alice.id, "alice", None)
    user_message, _ = await store.append_qa_turn(
        alice.id,
        conversation.id,
        "alice",
        user_content="Private",
        assistant_content="Also private",
        citations_json=[],
        retrieval_trace_json=[],
        abstained=False,
        original_question="Private",
        rewritten_question="Private",
    )
    headers = {"Authorization": f"Bearer {_token(key, issuer, audience, 'bob')}"}
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver", headers=headers
    ) as client:
        assert (await client.get(f"/api/workspaces/{alice.id}/conversations")).status_code == 404
        root = f"/api/workspaces/{bob.id}/conversations/{conversation.id}"
        for method, suffix in (
            ("GET", ""),
            ("DELETE", ""),
            ("GET", "/messages"),
            ("DELETE", f"/messages/{user_message.id}"),
        ):
            assert (await client.request(method, root + suffix)).status_code == 404
        demo = f"/api/workspaces/{DEMO_WORKSPACE_ID}/conversations"
        for method in ("GET", "POST"):
            response = await client.request(method, demo, json={} if method == "POST" else None)
            assert (response.status_code, response.json()["error"]["code"]) == (
                403,
                "DEMO_READ_ONLY",
            )
        response = await client.get(demo, headers={"Authorization": ""})
        assert response.status_code == 401
    await store.delete_workspace(alice.id, "alice")
    assert await store.get_conversation(alice.id, conversation.id, "alice") is None
    assert conversation.id not in store._messages


async def test_postgres_atomic_turn_pagination_and_scope(postgres_connection) -> None:  # noqa: F811
    _, sessions = postgres_connection
    store = PostgresPhase1Store(sessions)
    workspace = await store.create_workspace("phase3-alice", "Atomic turns")
    conversation_id = uuid4()
    owner = workspace.owner_id
    turn = {
        "user_content": "Original",
        "assistant_content": "Answer",
        "citations_json": [{"page_start": 2}],
        "retrieval_trace_json": [{"rrf_score": 0.03}],
        "abstained": False,
        "original_question": "Original",
        "rewritten_question": "Rewritten",
        "new_conversation_title": "  Trimmed  ",
    }
    with pytest.raises(IntegrityError):
        await store.append_qa_turn(
            workspace.id,
            conversation_id,
            owner,
            **{
                **turn,
                "assistant_content": None,
            },
        )
    assert await store.get_conversation(workspace.id, conversation_id, owner) is None
    user, assistant = await store.append_qa_turn(workspace.id, conversation_id, owner, **turn)
    assert user.rewritten_question == "Rewritten"
    assert assistant.role == MessageRole.ASSISTANT
    assert assistant.citations_json == turn["citations_json"]
    rows = await store.list_conversations(workspace.id, owner)
    assert [(row.title, row.updated_at) for row in rows] == [("Trimmed", assistant.created_at)]
    page = await store.list_messages(workspace.id, conversation_id, owner, limit=1)
    assert page.items == [assistant]
    assert page.next_before == format_message_cursor(assistant.created_at, assistant.id)
    tail = await store.list_messages(
        workspace.id, conversation_id, owner, limit=1, before=page.next_before
    )
    assert tail.items == [user] and tail.next_before is None
    assert await store.get_conversation(workspace.id, conversation_id, "another") is None
    assert not await store.delete_conversation(workspace.id, conversation_id, "another")
    with pytest.raises(AppError, match="retained"):
        await store.delete_user_message(workspace.id, conversation_id, assistant.id, owner)
    await store.delete_user_message(workspace.id, conversation_id, user.id, owner)
    assert (await store.get_recent_history(workspace.id, conversation_id, owner, max_turns=3)) == [
        assistant
    ]
    assert await store.delete_conversation(workspace.id, conversation_id, owner)
    with pytest.raises(AppError, match="Conversation was not found"):
        await store.list_messages(workspace.id, conversation_id, owner)

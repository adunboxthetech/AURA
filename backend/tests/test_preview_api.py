from __future__ import annotations

import json
import time
from uuid import UUID, uuid4

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient

from app.core.auth import NeonAuthVerifier
from app.core.config import DEMO_WORKSPACE_ID, RESERVED_DEMO_OWNER_ID, Settings
from app.db.models import DocType
from app.repositories.memory import InMemoryPhase1Store
from app.repositories.protocols import DemoSeedSourceSpec
from preview_api.app import PreviewConfig, create_preview_app, load_preview_config

ISSUER = "https://aura-auth-picker-preview.vercel.app"
AUDIENCE = "https://aura-auth-picker-preview.vercel.app"
KID = "preview-ed25519-test-kid"


class _StaticJWKSProvider:
    def __init__(self, jwk: dict) -> None:
        self._jwks = {"keys": [jwk]}

    async def get_jwks(self, *, force_refresh: bool = False) -> dict:
        return self._jwks


def _make_ed25519_signer():
    private_key = Ed25519PrivateKey.generate()
    public_jwk = json.loads(jwt.algorithms.OKPAlgorithm.to_jwk(private_key.public_key()))
    public_jwk["kid"] = KID
    public_jwk["alg"] = "EdDSA"
    public_jwk["use"] = "sig"

    def sign(
        sub: str,
        *,
        email: str | None = None,
        iss: str = ISSUER,
        aud: str = AUDIENCE,
        exp_offset: int = 300,
    ) -> str:
        payload: dict = {"sub": sub, "iss": iss, "aud": aud, "exp": int(time.time()) + exp_offset}
        if email is not None:
            payload["email"] = email
        return jwt.encode(payload, private_key, algorithm="EdDSA", headers={"kid": KID})

    return public_jwk, sign


def _build_client():
    jwk, sign = _make_ed25519_signer()
    store = InMemoryPhase1Store()
    cfg = PreviewConfig(
        database_url="postgresql://preview:unused@127.0.0.1:5432/preview",
        auth_origin=ISSUER,
        jwt_issuer=ISSUER,
        jwt_audience=AUDIENCE,
        jwks_url=f"{ISSUER}/api/auth/jwks",
        allowed_origins=(ISSUER,),
    )
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        offline_demo_mode=True,
        app_env="test",
        frontend_origins=ISSUER,
        neon_auth_issuer=ISSUER,
        neon_auth_audience=AUDIENCE,
        neon_auth_jwks_url=f"{ISSUER}/api/auth/jwks",
    )
    verifier = NeonAuthVerifier(settings, key_provider=_StaticJWKSProvider(jwk))
    app = create_preview_app(config=cfg, store=store, auth_verifier=verifier)
    return TestClient(app), store, sign


def test_load_preview_config_fails_closed_without_db_or_origin():
    assert load_preview_config({}) is None
    assert (
        load_preview_config(
            {
                "DATABASE_URL": "postgresql://prod:secret@prod.example.com/db",
                "BETTER_AUTH_URL": ISSUER,
            }
        )
        is None
    )
    assert (
        load_preview_config(
            {
                "AUTH_DATABASE_URL": "postgresql://u:p@ep-test.neon.tech/neondb",
                "BETTER_AUTH_URL": "http://insecure.example.com",
            }
        )
        is None
    )
    assert (
        load_preview_config(
            {
                "AUTH_DATABASE_URL": "postgresql://u:p@ep-test.neon.tech/neondb",
                "BETTER_AUTH_URL": ISSUER,
                "AUTH_TRUSTED_ORIGINS": "https://*.vercel.app",
            }
        )
        is None
    )


def test_load_preview_config_accepts_scoped_env():
    cfg = load_preview_config(
        {
            "AUTH_DATABASE_URL": "postgresql://u:p@ep-test-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
            "BETTER_AUTH_URL": ISSUER,
        }
    )
    assert cfg is not None
    assert cfg.jwt_issuer == ISSUER
    assert cfg.jwt_audience == AUDIENCE
    assert cfg.jwks_url == f"{ISSUER}/api/auth/jwks"


def test_unconfigured_preview_app_fails_closed_with_503():
    app = create_preview_app(env={})
    client = TestClient(app)

    health = client.get("/preview-api/health")
    assert health.status_code == 200
    assert health.json()["mode"] == "auth_preview"

    demo = client.get("/preview-api/demo/session")
    assert demo.status_code == 503
    assert demo.json()["error"]["code"] == "PREVIEW_NOT_CONFIGURED"

    auth = client.get("/preview-api/auth/session")
    assert auth.status_code == 503
    assert auth.headers.get("cache-control") == "no-store"


def test_preview_rewrite_middleware_and_traversal_block():
    client, _store, sign = _build_client()
    token = sign("owner-a", email="a@aura.test")

    rewritten = client.get(
        "/api/preview_api?__aura_preview_path=auth/session",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert rewritten.status_code == 200
    assert rewritten.json()["user"]["id"] == "owner-a"
    assert rewritten.json()["web_search_available"] is False

    traversal = client.get("/api/preview_api?__aura_preview_path=../secrets")
    assert traversal.status_code == 400
    assert traversal.json()["error"]["code"] == "INVALID_REQUEST"


def test_jwt_validation_rejects_missing_wrong_iss_aud_expired_and_demo_subject():
    client, _store, sign = _build_client()

    assert client.get("/preview-api/auth/session").status_code == 401
    assert (
        client.get(
            "/preview-api/auth/session",
            headers={"Authorization": f"Bearer {sign('owner-a', iss='https://other.vercel.app')}"},
        ).status_code
        == 401
    )
    assert (
        client.get(
            "/preview-api/auth/session",
            headers={"Authorization": f"Bearer {sign('owner-a', aud='https://other.vercel.app')}"},
        ).status_code
        == 401
    )
    assert (
        client.get(
            "/preview-api/auth/session",
            headers={"Authorization": f"Bearer {sign('owner-a', exp_offset=-10)}"},
        ).status_code
        == 401
    )
    demo_resp = client.get(
        "/preview-api/auth/session",
        headers={"Authorization": f"Bearer {sign(RESERVED_DEMO_OWNER_ID)}"},
    )
    assert demo_resp.status_code == 401
    assert demo_resp.json()["error"]["code"] == "INVALID_AUTH_SUBJECT"


@pytest.mark.asyncio
async def test_workspace_crud_cross_owner_isolation_and_demo_read_only():
    client, store, sign = _build_client()
    await store.seed_demo_workspace(
        workspace_id=UUID(DEMO_WORKSPACE_ID),
        workspace_name="Demo Preview",
        sources=[],
    )
    token_a = sign("owner-a", email="a@aura.test")
    token_b = sign("owner-b", email="b@aura.test")
    hdr_a = {"Authorization": f"Bearer {token_a}"}
    hdr_b = {"Authorization": f"Bearer {token_b}"}

    # Demo session & read-only enforcement
    demo = client.get("/preview-api/demo/session")
    assert demo.status_code == 200
    assert demo.json()["workspace"]["id"] == DEMO_WORKSPACE_ID
    assert client.get(f"/preview-api/workspaces/{DEMO_WORKSPACE_ID}").status_code == 200
    assert client.get(f"/preview-api/workspaces/{DEMO_WORKSPACE_ID}/sources").json() == {"items": []}
    assert (
        client.patch(
            f"/preview-api/workspaces/{DEMO_WORKSPACE_ID}",
            json={"name": "Nope"},
            headers=hdr_a,
        ).status_code
        == 403
    )
    assert (
        client.delete(f"/preview-api/workspaces/{DEMO_WORKSPACE_ID}", headers=hdr_a).status_code
        == 403
    )

    # Owner A creates a workspace
    created = client.post("/preview-api/workspaces", json={"name": "Algorithms"}, headers=hdr_a)
    assert created.status_code == 201
    ws_id = created.json()["id"]

    # Owner A sees it; Owner B does not and gets 404 on every op (unauth GET returns 404 to avoid existence disclosure)
    assert [w["id"] for w in client.get("/preview-api/workspaces", headers=hdr_a).json()["items"]] == [ws_id]
    assert client.get("/preview-api/workspaces", headers=hdr_b).json()["items"] == []
    assert client.get(f"/preview-api/workspaces/{ws_id}").status_code == 404
    assert client.get(f"/preview-api/workspaces/{ws_id}", headers=hdr_b).status_code == 404
    assert (
        client.patch(f"/preview-api/workspaces/{ws_id}", json={"name": "Hijack"}, headers=hdr_b).status_code
        == 404
    )
    assert client.delete(f"/preview-api/workspaces/{ws_id}", headers=hdr_b).status_code == 404

    # Disabled features return 501 honestly for owner, 401 unauth, 404 cross-owner
    assert client.post(f"/preview-api/workspaces/{ws_id}/sources").status_code == 401
    assert client.post(f"/preview-api/workspaces/{ws_id}/sources", headers=hdr_b).status_code == 404
    assert client.post(f"/preview-api/workspaces/{ws_id}/sources", headers=hdr_a).status_code == 501
    assert client.post(f"/preview-api/workspaces/{ws_id}/questions", headers=hdr_a).status_code == 501
    assert client.post(f"/preview-api/workspaces/{ws_id}/curriculum-audit", headers=hdr_a).status_code == 501
    assert client.post(f"/preview-api/workspaces/{ws_id}/conversations", headers=hdr_a).status_code == 501

    # Owner A renames & deletes
    renamed = client.patch(
        f"/preview-api/workspaces/{ws_id}", json={"name": "Algorithms II"}, headers=hdr_a
    )
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "Algorithms II"
    assert client.delete(f"/preview-api/workspaces/{ws_id}", headers=hdr_a).status_code == 204
    assert client.get(f"/preview-api/workspaces/{ws_id}", headers=hdr_a).status_code == 404


@pytest.mark.asyncio
async def test_preview_demo_workspace_reports_zero_counts_even_with_nonzero_db_record():
    client, store, sign = _build_client()
    await store.seed_demo_workspace(
        workspace_id=UUID(DEMO_WORKSPACE_ID),
        workspace_name="Demo Preview",
        sources=[
            DemoSeedSourceSpec(
                source_id=uuid4(),
                filename="stale_demo.pdf",
                doc_type=DocType.NOTES,
                sha256="a" * 64,
                object_key="demo/stale_demo.pdf",
                size_bytes=4096,
                total_pages=3,
                extraction_summary={"embedded_pages": 3, "ocr_pages": 0},
                chunks=[],
            )
        ],
    )
    raw_demo = await store.get_workspace(UUID(DEMO_WORKSPACE_ID), None, allow_demo=True)
    assert raw_demo is not None
    assert raw_demo.source_count == 1
    assert raw_demo.storage_used_bytes == 4096

    demo_resp = client.get(f"/preview-api/workspaces/{DEMO_WORKSPACE_ID}")
    assert demo_resp.status_code == 200
    demo_json = demo_resp.json()
    assert set(demo_json.keys()) == {
        "id",
        "name",
        "is_demo",
        "source_count",
        "storage_used_bytes",
        "created_at",
        "updated_at",
    }
    assert demo_json["is_demo"] is True
    assert demo_json["source_count"] == 0
    assert demo_json["storage_used_bytes"] == 0
    assert client.get(f"/preview-api/workspaces/{DEMO_WORKSPACE_ID}/sources").json() == {"items": []}

    # Underlying store record must remain untouched (no DB writes).
    raw_demo_after = await store.get_workspace(UUID(DEMO_WORKSPACE_ID), None, allow_demo=True)
    assert raw_demo_after is not None
    assert raw_demo_after.source_count == 1
    assert raw_demo_after.storage_used_bytes == 4096

    # Personal (non-demo) workspace metadata continues to reflect real DB counts and bytes.
    token_a = sign("owner-a", email="a@aura.test")
    hdr_a = {"Authorization": f"Bearer {token_a}"}
    personal = await store.create_workspace("owner-a", "Personal Space")
    acquired = await store.acquire_or_create_stored_object(
        sha256="b" * 64,
        size_bytes=2048,
        object_key="personal/notes.pdf",
    )
    await store.mark_stored_object_ready_and_create_source(
        stored_object_id=acquired.stored_object.id,
        workspace_id=personal.id,
        owner_id="owner-a",
        filename="notes.pdf",
        doc_type=DocType.NOTES,
    )
    personal_get = client.get(f"/preview-api/workspaces/{personal.id}", headers=hdr_a)
    assert personal_get.status_code == 200
    assert personal_get.json()["is_demo"] is False
    assert personal_get.json()["source_count"] == 1
    assert personal_get.json()["storage_used_bytes"] == 2048

    personal_list = client.get("/preview-api/workspaces", headers=hdr_a)
    assert personal_list.status_code == 200
    assert personal_list.json()["items"][0]["source_count"] == 1
    assert personal_list.json()["items"][0]["storage_used_bytes"] == 2048
    # Guardrail for deleting personal workspace with stored objects stays active.
    assert client.delete(f"/preview-api/workspaces/{personal.id}", headers=hdr_a).status_code == 501

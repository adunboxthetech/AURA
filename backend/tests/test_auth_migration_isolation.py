"""End-to-end reproducible auth migration & isolation test.

Verifies migrated Better Auth EdDSA JWTs (minted by genuine Better Auth 1.7.31
from the repo's actual `buildBetterAuthOptions`) against real FastAPI,
PostgresPhase1Store, NeonAuthVerifier, and Alembic head schema on a fresh
disposable loopback Homebrew PostgreSQL 18 + pgvector cluster.

Single safe reproducible command (from backend/):
    AURA_RUN_LOCAL_AUTH_MIGRATION_E2E=1 .venv/bin/pytest tests/test_auth_migration_isolation.py -s

Guarantees:
- Never touches production, Neon, user databases, or pre-existing local clusters.
- Never uses real user data or credentials; all fixtures are synthetic (.invalid).
- Strips PG* driver override env vars and rejects URL query overrides & ambiguous DB names.
- Keeps temporary cluster data, password file, reports, and E2E bundle owner-only
  (0700 dir / 0600 files) and stops + removes everything in `finally`.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, unquote, urlsplit
from uuid import UUID

import asyncpg
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ed25519
from httpx import ASGITransport, AsyncClient
from jwt.algorithms import OKPAlgorithm
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.auth import NeonAuthVerifier
from app.core.config import DEMO_WORKSPACE_ID, RESERVED_DEMO_OWNER_ID, Settings
from app.db.session import normalize_asyncpg_url
from app.main import create_app
from app.repositories.postgres import PostgresPhase1Store

_STRICT_DISPOSABLE_DB_RE = re.compile(
    r"^aura_(?:auth|app)(?:_cli)?_(?:rehearsal|disposable)(?:_[0-9a-f]{6,32})?$"
)
_PG_ENV_OVERRIDES = (
    "PGHOST",
    "PGHOSTADDR",
    "PGPORT",
    "PGDATABASE",
    "PGUSER",
    "PGPASSWORD",
    "PGPASSFILE",
    "PGSERVICE",
    "PGSERVICEFILE",
    "PGOPTIONS",
    "PGSSLMODE",
    "PGSSLCERT",
    "PGSSLKEY",
    "PGSSLROOTCERT",
    "PGSSLCRL",
    "PGSSLNEGOTIATION",
    "PGREPLICATION",
    "PGCLIENTENCODING",
    "PGTARGETSESSIONATTRS",
    "PGSYSCONFDIR",
    "PGREALM",
    "PGLOCALEDIR",
    "PGLOADBALANCEHOSTS",
)
_PRIVATE_JWK_FIELDS = frozenset({"d", "p", "q", "dp", "dq", "qi", "k", "oth"})
_REPO_ROOT = Path(__file__).resolve().parents[2]
_BACKEND_DIR = _REPO_ROOT / "backend"
_FRONTEND_DIR = _REPO_ROOT / "frontend"


class StaticJWKSProvider:
    def __init__(self, jwks: dict[str, Any]) -> None:
        self._jwks = jwks

    async def get_jwks(self, *, force_refresh: bool = False) -> dict[str, Any]:
        return self._jwks


def _clean_subprocess_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = dict(os.environ)
    for key in _PG_ENV_OVERRIDES:
        env.pop(key, None)
    for key in ("SOURCE_DATABASE_URL", "TARGET_AUTH_DATABASE_URL", "APP_DATABASE_URL", "DATABASE_URL"):
        env.pop(key, None)
    if extra:
        env.update(extra)
    return env


def _assert_no_pg_env_overrides(env: dict[str, str] | None = None) -> None:
    target_env = os.environ if env is None else env
    offending = [k for k in _PG_ENV_OVERRIDES if target_env.get(k)]
    assert not offending, f"Refusing PG* driver env override(s): {', '.join(offending)}"


def _assert_disposable_local(url: str, *, env: dict[str, str] | None = None) -> tuple[str, int, str]:
    _assert_no_pg_env_overrides(env)
    assert url and not re.search(r"[\s\x00-\x1f\x7f\\]", url), "Malformed DB URL"
    assert not url.startswith("/"), "Unix socket path forbidden"
    scheme_match = re.match(r"^(postgres(?:ql)?)://([^/?#]*)", url, flags=re.IGNORECASE)
    assert scheme_match is not None, "URL must use postgres:// or postgresql:// scheme"
    raw_authority = scheme_match.group(2)
    raw_host_port = raw_authority.rsplit("@", 1)[-1]
    assert raw_host_port and not re.search(r"[,;%]", raw_host_port), "Ambiguous URL authority"

    if raw_host_port.startswith("["):
        close_idx = raw_host_port.find("]")
        assert close_idx > 0, "Malformed IPv6 literal"
        raw_host = raw_host_port[1:close_idx]
        rest = raw_host_port[close_idx + 1 :]
        raw_port = rest[1:] if rest.startswith(":") else ""
        assert rest == "" or rest.startswith(":"), "Malformed IPv6 port"
    else:
        if ":" in raw_host_port:
            raw_host, raw_port = raw_host_port.rsplit(":", 1)
        else:
            raw_host, raw_port = raw_host_port, ""

    assert raw_host.lower() in {"127.0.0.1", "localhost", "::1"}, (
        f"Refusing non-canonical loopback host: {raw_host}"
    )
    if raw_port:
        assert raw_port.isdigit() and 1 <= int(raw_port) <= 65535, "Invalid port"

    parts = urlsplit(url)
    assert not parts.fragment, "URL fragments are forbidden"
    assert parts.path.startswith("/") and not parts.path.startswith("//"), "Invalid DB path"
    assert "%2f" not in parts.path.lower(), "Encoded slash in DB path forbidden"
    db_name = unquote(parts.path[1:])
    assert "/" not in db_name and ".." not in db_name, "Invalid DB name"
    assert _STRICT_DISPOSABLE_DB_RE.match(db_name), (
        f"Refusing ambiguous or non-disposable database name: {db_name}"
    )

    seen_params: set[str] = set()
    for key, value in parse_qsl(parts.query, keep_blank_values=True):
        lower_key = key.lower()
        assert lower_key not in seen_params, f"Duplicate URL query param: {lower_key}"
        seen_params.add(lower_key)
        assert lower_key == "sslmode" and value.lower() == "disable", (
            f"Forbidden URL query param on disposable local target: {lower_key}"
        )

    return raw_host.lower(), int(raw_port) if raw_port else 5432, db_name


def _assert_public_jwks(jwks: dict[str, Any]) -> None:
    keys = jwks.get("keys")
    assert isinstance(keys, list) and len(keys) == 1
    key = keys[0]
    assert isinstance(key, dict)
    assert not (_PRIVATE_JWK_FIELDS & set(key.keys())), "JWKS leaked private key material"
    assert key.get("alg") == "EdDSA"
    assert key.get("crv") == "Ed25519"
    assert key.get("kty") == "OKP"


def _find_pg18_bin_dir() -> Path:
    candidates = [
        Path("/opt/homebrew/opt/postgresql@18/bin"),
        Path("/usr/local/opt/postgresql@18/bin"),
    ]
    for cand in candidates:
        if (cand / "initdb").is_file() and (cand / "pg_ctl").is_file():
            return cand
    which_initdb = shutil.which("initdb")
    if which_initdb:
        return Path(which_initdb).resolve().parent
    raise RuntimeError("Homebrew postgresql@18 binaries not found (initdb/pg_ctl).")


def _pick_free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _run_tsx_cli(args: list[str], *, env_extra: dict[str, str]) -> subprocess.CompletedProcess[str]:
    tsx_bin = _FRONTEND_DIR / "node_modules" / ".bin" / "tsx"
    assert tsx_bin.is_file(), f"Missing local tsx binary at {tsx_bin}"
    return subprocess.run(
        [str(tsx_bin), "scripts/migrateUsersFromNeonAuth.ts", *args],
        cwd=str(_FRONTEND_DIR),
        env=_clean_subprocess_env(env_extra),
        text=True,
        capture_output=True,
        check=False,
        timeout=90,
    )


def _sign_jwt(
    private_key: Any,
    *,
    kid: str,
    sub: str,
    iss: str,
    aud: str,
) -> str:
    now = int(time.time())
    payload: dict[str, Any] = {
        "sub": sub,
        "iss": iss,
        "aud": aud,
        "iat": now,
        "exp": now + 300,
    }
    return jwt.encode(payload, private_key, algorithm="EdDSA", headers={"kid": kid})


def _make_app(
    *,
    store: PostgresPhase1Store,
    issuer: str,
    audience: str,
    jwks: dict[str, Any],
):
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        app_env="test",
        offline_demo_mode=True,
        neon_auth_issuer=issuer,
        neon_auth_audience=audience,
        neon_auth_jwks_url=f"{issuer}/api/auth/jwks",
    )
    verifier = NeonAuthVerifier(settings=settings, key_provider=StaticJWKSProvider(jwks))
    return create_app(
        settings=settings,
        phase1_store=store,
        auth_verifier=verifier,
    )


def test_disposable_local_guard_rejects_overrides_and_ambiguous_names() -> None:
    clean = {}
    assert _assert_disposable_local(
        "postgresql://postgres@127.0.0.1:55432/aura_auth_rehearsal_0123abcd", env=clean
    ) == ("127.0.0.1", 55432, "aura_auth_rehearsal_0123abcd")
    assert _assert_disposable_local(
        "postgresql://postgres@127.0.0.1:55432/aura_app_rehearsal_deadbeef?sslmode=disable",
        env=clean,
    ) == ("127.0.0.1", 55432, "aura_app_rehearsal_deadbeef")

    for bad_url in (
        "postgresql://postgres@ep-prod.neon.tech/aura_auth_rehearsal",
        "postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?host=evil.example",
        "postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?dbname=neondb",
        "postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?options=-csearch_path=neon_auth",
        "postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?service=prod",
        "postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?sslrootcert=/etc/passwd",
        "postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?sslmode=require",
        "postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal#frag",
        "postgresql://postgres@127.0.0.1,evil.example:5432/aura_auth_rehearsal",
        "postgresql://postgres@0x7f000001:5432/aura_auth_rehearsal",
        "postgresql://postgres@2130706433:5432/aura_auth_rehearsal",
        "postgresql://postgres@127.1:5432/aura_auth_rehearsal",
        "postgresql://postgres@0.0.0.0:5432/aura_auth_rehearsal",
        "/var/run/postgresql aura_auth_rehearsal",
        "postgresql://postgres@127.0.0.1:5432/test_prod",
        "postgresql://postgres@127.0.0.1:5432/prod_test",
        "postgresql://postgres@127.0.0.1:5432/neondb_test",
        "postgresql://postgres@127.0.0.1:5432/production_rehearsal",
        "postgresql://postgres@127.0.0.1:5432/contest_db",
        "postgresql://postgres@127.0.0.1:5432/latest_db",
        "postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal_prod",
        "postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal_UPPER",
    ):
        with pytest.raises(AssertionError):
            _assert_disposable_local(bad_url, env=clean)

    for pg_key in ("PGHOST", "PGDATABASE", "PGOPTIONS", "PGSERVICE", "PGPASSWORD", "PGSSLMODE"):
        with pytest.raises(AssertionError):
            _assert_disposable_local(
                "postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal",
                env={pg_key: "override"},
            )


async def test_end_to_end_auth_migration_isolation() -> None:
    if os.environ.get("AURA_RUN_LOCAL_AUTH_MIGRATION_E2E") != "1":
        pytest.skip(
            "Run reproducible disposable PG18 E2E with: "
            "AURA_RUN_LOCAL_AUTH_MIGRATION_E2E=1 .venv/bin/pytest "
            "tests/test_auth_migration_isolation.py -s"
        )

    pg_bin = _find_pg18_bin_dir()
    pg_config = pg_bin / "pg_config"
    sharedir = Path(
        subprocess.check_output([str(pg_config), "--sharedir"], text=True).strip()
    )
    assert (sharedir / "extension" / "vector.control").is_file(), (
        f"pgvector extension not found in {sharedir / 'extension'}"
    )

    tmp_dir = Path(tempfile.mkdtemp(prefix="aura-auth-e2e-"))
    os.chmod(tmp_dir, 0o700)
    extra_sock_dir: Path | None = None
    pgdata = tmp_dir / "pgdata"
    pglog = tmp_dir / "postgres.log"
    pwfile = tmp_dir / "pg_init_pw"
    bundle_path = tmp_dir / "e2e_bundle.json"
    rehearsal_report_path = tmp_dir / "rehearsal_report.json"
    audit_report_path = tmp_dir / "audit_report.json"
    dry_run_report_path = tmp_dir / "dry_run_report.json"
    pg_started = False
    auth_engine = None
    app_engine = None

    try:
        sock_dir = tmp_dir / "s"
        if len(str(sock_dir)) >= 85:
            extra_sock_dir = Path(tempfile.mkdtemp(prefix="aura-pgs-", dir="/tmp"))
            os.chmod(extra_sock_dir, 0o700)
            sock_dir = extra_sock_dir
        else:
            sock_dir.mkdir(mode=0o700)

        # Initialize ephemeral loopback-only PG18 cluster with scram-sha-256.
        ephemeral_pg_password = secrets.token_hex(24)
        pw_fd = os.open(str(pwfile), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(pw_fd, ephemeral_pg_password.encode("utf-8"))
        finally:
            os.close(pw_fd)

        init_res = subprocess.run(
            [
                str(pg_bin / "initdb"),
                "-D",
                str(pgdata),
                "--username=postgres",
                "--auth=scram-sha-256",
                "--auth-local=scram-sha-256",
                "--auth-host=scram-sha-256",
                f"--pwfile={pwfile}",
                "--no-locale",
                "--encoding=UTF8",
            ],
            env=_clean_subprocess_env(),
            text=True,
            capture_output=True,
            check=False,
            timeout=60,
        )
        assert init_res.returncode == 0, f"initdb failed: {init_res.stderr}"
        pwfile.unlink(missing_ok=True)

        port = _pick_free_loopback_port()
        log_fd = os.open(str(pglog), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(log_fd)

        start_res = subprocess.run(
            [
                str(pg_bin / "pg_ctl"),
                "-D",
                str(pgdata),
                "-l",
                str(pglog),
                "-o",
                f"-h 127.0.0.1 -p {port} -k {sock_dir}",
                "-w",
                "start",
            ],
            env=_clean_subprocess_env(),
            text=True,
            capture_output=True,
            check=False,
            timeout=60,
        )
        assert start_res.returncode == 0, f"pg_ctl start failed: {start_res.stderr}"
        pg_started = True

        run_hex = secrets.token_hex(4)
        auth_db_name = f"aura_auth_rehearsal_{run_hex}"
        app_db_name = f"aura_app_rehearsal_{run_hex}"

        admin_conn = await asyncpg.connect(
            host="127.0.0.1",
            port=port,
            user="postgres",
            password=ephemeral_pg_password,
            database="postgres",
        )
        try:
            await admin_conn.execute(f'CREATE DATABASE "{auth_db_name}"')
            await admin_conn.execute(f'CREATE DATABASE "{app_db_name}"')
        finally:
            await admin_conn.close()

        auth_db_url = f"postgresql://postgres:{ephemeral_pg_password}@127.0.0.1:{port}/{auth_db_name}"
        app_db_url = f"postgresql://postgres:{ephemeral_pg_password}@127.0.0.1:{port}/{app_db_name}"
        _assert_disposable_local(auth_db_url, env={})
        _assert_disposable_local(app_db_url, env={})

        # 1. Run real Alembic upgrade head on fresh disposable app DB (with pgvector).
        alembic_res = subprocess.run(
            [sys.executable, "-m", "alembic", "upgrade", "head"],
            cwd=str(_BACKEND_DIR),
            env=_clean_subprocess_env({"DATABASE_URL": app_db_url}),
            text=True,
            capture_output=True,
            check=False,
            timeout=60,
        )
        assert alembic_res.returncode == 0, f"alembic upgrade head failed: {alembic_res.stderr}"

        # 2. Run genuine repository migration CLI synthetic rehearsal + Better Auth 1.7.31.
        rehearse_res = _run_tsx_cli(
            [
                "--mode",
                "rehearse",
                "--synthetic",
                "--confirm-disposable-local",
                "--report-path",
                str(rehearsal_report_path),
                "--emit-private-e2e-bundle",
                str(bundle_path),
            ],
            env_extra={"TARGET_AUTH_DATABASE_URL": auth_db_url},
        )
        assert rehearse_res.returncode == 0, (
            f"synthetic rehearsal failed (rc={rehearse_res.returncode})\n"
            f"stderr: {rehearse_res.stderr}\n"
            f"stdout: {rehearse_res.stdout}"
        )
        assert bundle_path.is_file()
        assert rehearsal_report_path.is_file()
        assert stat.S_IMODE(bundle_path.stat().st_mode) == 0o600
        assert stat.S_IMODE(rehearsal_report_path.stat().st_mode) == 0o600

        bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
        assert bundle["synthetic"] is True
        assert bundle["auth_database_url"] == auth_db_url
        _assert_disposable_local(bundle["auth_database_url"], env={})
        _assert_public_jwks(bundle["self_hosted_jwks"])

        owner_a: str = bundle["owner_a_id"]
        owner_b: str = bundle["owner_b_id"]
        owner_unverified: str = bundle["owner_unverified_id"]
        google_id_a: str = bundle["owner_a_google_account_id"]
        google_id_b: str = bundle["owner_b_google_account_id"]
        source_schema: str = bundle["source_schema"]
        self_hosted_issuer: str = bundle["self_hosted_issuer"]
        self_hosted_audience: str = bundle["self_hosted_audience"]
        self_hosted_jwks: dict[str, Any] = bundle["self_hosted_jwks"]
        owner_a_self_hosted_jwt: str = bundle["owner_a_jwt"]
        owner_b_self_hosted_jwt: str = bundle["owner_b_jwt"]

        rehearsal_report = json.loads(rehearsal_report_path.read_text(encoding="utf-8"))
        assert rehearsal_report["sourceSchema"]["userColumnTypes"]["id"] == "uuid"
        assert rehearsal_report["sourceSchema"]["userColumnTypes"]["role"] == "text"
        assert rehearsal_report["sourceSchema"]["userColumnTypes"]["banned"] == "boolean"
        assert rehearsal_report["sourceSchema"]["userColumnTypes"]["banReason"] == "text"
        assert (
            rehearsal_report["sourceSchema"]["userColumnTypes"]["banExpires"]
            == "timestamp with time zone"
        )
        assert rehearsal_report["sourceSchema"]["accountColumnTypes"]["id"] == "uuid"
        assert rehearsal_report["sourceSchema"]["accountColumnTypes"]["userId"] == "uuid"
        assert rehearsal_report["sourceSchema"]["accountColumnTypes"]["accountId"] == "text"
        assert rehearsal_report["rehearsalChecks"]["firstImport"]["usersInserted"] == 3
        assert rehearsal_report["rehearsalChecks"]["firstImport"]["accountsInserted"] == 5
        assert rehearsal_report["rehearsalChecks"]["replayImport"]["usersInserted"] == 0
        assert rehearsal_report["rehearsalChecks"]["replayImport"]["usersUnchanged"] == 3
        assert rehearsal_report["rehearsalChecks"]["replayImport"]["accountsInserted"] == 0
        assert rehearsal_report["rehearsalChecks"]["replayImport"]["accountsUnchanged"] == 5
        assert rehearsal_report["rehearsalChecks"]["ownerABetterAuth"]["signInStatus"] == 200
        assert rehearsal_report["rehearsalChecks"]["ownerBBetterAuth"]["signInStatus"] == 200
        assert rehearsal_report["rehearsalChecks"]["betterAuthSignInWrongPasswordStatus"] == 401
        assert rehearsal_report["rehearsalChecks"]["betterAuthSignInUnverifiedStatus"] == 403
        assert "rateLimit" in rehearsal_report["rehearsalChecks"]["betterAuthTablesCreated"]

        # 3. Verify auth DB rows, Google provider IDs, token stripping, and rateLimit table directly.
        auth_clean_url, auth_connect_args = normalize_asyncpg_url(auth_db_url)
        auth_engine = create_async_engine(auth_clean_url, connect_args=auth_connect_args)
        async with auth_engine.connect() as conn:
            users_rows = (
                await conn.execute(
                    text('SELECT "id", "emailVerified", "email" FROM public."user" ORDER BY "id"')
                )
            ).mappings().all()
            assert len(users_rows) == 3
            user_map = {r["id"]: r for r in users_rows}
            assert user_map[owner_a]["emailVerified"] is True
            assert user_map[owner_b]["emailVerified"] is True
            assert user_map[owner_unverified]["emailVerified"] is False
            assert all(r["email"] == r["email"].lower() for r in users_rows)

            google_rows = (
                await conn.execute(
                    text(
                        """
                        SELECT "userId", "accountId", "password", "accessToken", "refreshToken", "idToken"
                        FROM public."account"
                        WHERE "providerId" = 'google'
                        ORDER BY "accountId"
                        """
                    )
                )
            ).mappings().all()
            assert len(google_rows) == 2
            google_by_user = {r["userId"]: r for r in google_rows}
            assert google_by_user[owner_a]["accountId"] == google_id_a
            assert google_by_user[owner_b]["accountId"] == google_id_b
            for row in google_rows:
                assert row["password"] is None
                assert row["accessToken"] is None
                assert row["refreshToken"] is None
                assert row["idToken"] is None

            rl_exists = (
                await conn.execute(
                    text(
                        """
                        SELECT EXISTS (
                          SELECT 1 FROM information_schema.tables
                          WHERE table_schema = 'public' AND table_name = 'rateLimit'
                        )
                        """
                    )
                )
            ).scalar_one()
            assert rl_exists is True

            jwks_count = (
                await conn.execute(text('SELECT count(*) FROM public."jwks"'))
            ).scalar_one()
            assert jwks_count == 1

        # 4. Seed app DB (migrated to Alembic head) and compare pre-cutover vs genuine Better Auth post-cutover.
        managed_priv = ed25519.Ed25519PrivateKey.generate()
        managed_jwk = json.loads(OKPAlgorithm.to_jwk(managed_priv.public_key()))
        managed_jwk["kid"] = "managed-baseline-key-1"
        managed_jwk["use"] = "sig"
        managed_issuer = "https://managed-baseline.rehearsal.invalid"
        managed_audience = "aura-managed-baseline"

        app_clean_url, app_connect_args = normalize_asyncpg_url(app_db_url)
        app_engine = create_async_engine(app_clean_url, connect_args=app_connect_args)
        async with app_engine.begin() as conn:
            demo_ws_id = UUID(DEMO_WORKSPACE_ID)
            await conn.execute(
                text(
                    """
                    INSERT INTO workspaces (id, owner_id, name, is_demo)
                    VALUES (:id, :owner, 'Demo Workspace (Rehearsal)', true)
                    ON CONFLICT (id) DO NOTHING
                    """
                ),
                {"id": demo_ws_id, "owner": RESERVED_DEMO_OWNER_ID},
            )

            shared_obj_id = UUID("aaaaaaaa-0000-4000-8000-000000000001")
            await conn.execute(
                text(
                    """
                    INSERT INTO stored_objects (id, sha256, object_key, size_bytes, ref_count, state)
                    VALUES (:id, repeat('f', 64), 'rehearsal/shared.pdf', 1024, 3, 'ready')
                    """
                ),
                {"id": shared_obj_id},
            )

            ws_a1 = UUID("aaaaaaaa-1111-4000-8000-000000000001")
            ws_a2 = UUID("aaaaaaaa-1111-4000-8000-000000000002")
            ws_b1 = UUID("bbbbbbbb-2222-4000-8000-000000000001")
            await conn.execute(
                text(
                    """
                    INSERT INTO workspaces (id, owner_id, name, is_demo) VALUES
                      (:ws_a1, :owner_a, 'Alice OS Notes', false),
                      (:ws_a2, :owner_a, 'Alice DBMS Lab', false),
                      (:ws_b1, :owner_b, 'Bob Networks', false)
                    """
                ),
                {
                    "ws_a1": ws_a1,
                    "ws_a2": ws_a2,
                    "ws_b1": ws_b1,
                    "owner_a": owner_a,
                    "owner_b": owner_b,
                },
            )

            src_a_syl = UUID("aaaaaaaa-1111-4000-8000-000000000101")
            src_a_notes = UUID("aaaaaaaa-1111-4000-8000-000000000102")
            src_b_notes = UUID("bbbbbbbb-2222-4000-8000-000000000101")
            await conn.execute(
                text(
                    """
                    INSERT INTO source_documents (
                      id, workspace_id, owner_id, stored_object_id, filename, doc_type,
                      status, total_pages, processed_pages, extraction_summary
                    ) VALUES
                      (:src_a_syl, :ws_a1, :owner_a, :obj, 'os-syllabus.pdf', 'syllabus', 'ready', 4, 4, CAST(:sum_syl AS jsonb)),
                      (:src_a_notes, :ws_a1, :owner_a, :obj, 'os-notes.pdf', 'notes', 'ready', 8, 8, CAST(:sum_notes_a AS jsonb)),
                      (:src_b_notes, :ws_b1, :owner_b, :obj, 'cn-notes.pdf', 'notes', 'ready', 6, 6, CAST(:sum_notes_b AS jsonb))
                    """
                ),
                {
                    "src_a_syl": src_a_syl,
                    "src_a_notes": src_a_notes,
                    "src_b_notes": src_b_notes,
                    "ws_a1": ws_a1,
                    "ws_b1": ws_b1,
                    "owner_a": owner_a,
                    "owner_b": owner_b,
                    "obj": shared_obj_id,
                    "sum_syl": json.dumps({"embedded_pages": 4, "ocr_pages": 0, "indexed_pages": 4}),
                    "sum_notes_a": json.dumps({"embedded_pages": 8, "ocr_pages": 0, "indexed_pages": 8}),
                    "sum_notes_b": json.dumps({"embedded_pages": 6, "ocr_pages": 0, "indexed_pages": 6}),
                },
            )

            await conn.execute(
                text(
                    """
                    INSERT INTO chunks (
                      id, workspace_id, source_id, owner_id, ordinal, text,
                      page_start, page_end, page_segments_json, extraction_method,
                      embedding, content_sha256
                    ) VALUES
                      (:ca, :ws_a1, :sa, :owner_a, 0, 'Process scheduling and deadlocks in operating systems.', 1, 1, CAST(:seg_a AS jsonb), 'embedded', array_fill(0.01::float8, ARRAY[768])::vector, repeat('a', 64)),
                      (:cb, :ws_b1, :sb, :owner_b, 0, 'TCP congestion control and sliding window protocols.', 1, 1, CAST(:seg_b AS jsonb), 'embedded', array_fill(0.02::float8, ARRAY[768])::vector, repeat('b', 64))
                    """
                ),
                {
                    "ca": UUID("aaaaaaaa-1111-4000-8000-000000000201"),
                    "cb": UUID("bbbbbbbb-2222-4000-8000-000000000201"),
                    "ws_a1": ws_a1,
                    "ws_b1": ws_b1,
                    "sa": src_a_notes,
                    "sb": src_b_notes,
                    "owner_a": owner_a,
                    "owner_b": owner_b,
                    "seg_a": json.dumps([{"page_number": 1, "text": "Process scheduling", "extraction_method": "embedded"}]),
                    "seg_b": json.dumps([{"page_number": 1, "text": "TCP congestion control", "extraction_method": "embedded"}]),
                },
            )

            conv_a = UUID("aaaaaaaa-1111-4000-8000-000000000301")
            conv_b = UUID("bbbbbbbb-2222-4000-8000-000000000301")
            await conn.execute(
                text(
                    """
                    INSERT INTO conversations (id, workspace_id, owner_id, title) VALUES
                      (:ca, :ws_a1, :owner_a, 'Midterm OS Prep'),
                      (:cb, :ws_b1, :owner_b, 'Networks Viva')
                    """
                ),
                {"ca": conv_a, "cb": conv_b, "ws_a1": ws_a1, "ws_b1": ws_b1, "owner_a": owner_a, "owner_b": owner_b},
            )
            await conn.execute(
                text(
                    """
                    INSERT INTO messages (id, conversation_id, workspace_id, owner_id, role, content, citations_json, grounding_mode) VALUES
                      (:mua, :ca, :ws_a1, :owner_a, 'user', 'Explain deadlocks', '[]'::jsonb, 'sources'),
                      (:maa, :ca, :ws_a1, :owner_a, 'assistant', 'A deadlock occurs when processes wait cyclically.', '[]'::jsonb, 'sources'),
                      (:mub, :cb, :ws_b1, :owner_b, 'user', 'Explain slow start', '[]'::jsonb, 'sources')
                    """
                ),
                {
                    "mua": UUID("aaaaaaaa-1111-4000-8000-000000000401"),
                    "maa": UUID("aaaaaaaa-1111-4000-8000-000000000402"),
                    "mub": UUID("bbbbbbbb-2222-4000-8000-000000000401"),
                    "ca": conv_a,
                    "cb": conv_b,
                    "ws_a1": ws_a1,
                    "ws_b1": ws_b1,
                    "owner_a": owner_a,
                    "owner_b": owner_b,
                },
            )

            audit_a = UUID("aaaaaaaa-1111-4000-8000-000000000501")
            await conn.execute(
                text(
                    """
                    INSERT INTO curriculum_audits (
                      id, workspace_id, owner_id, syllabus_source_id, comparison_source_ids,
                      algorithm_version, status, result_json
                    ) VALUES (
                      :aid, :ws_a1, :owner_a, :syl, ARRAY[:notes]::uuid[],
                      'v1-rehearsal', 'ready', CAST(:res AS jsonb)
                    )
                    """
                ),
                {
                    "aid": audit_a,
                    "ws_a1": ws_a1,
                    "owner_a": owner_a,
                    "syl": src_a_syl,
                    "notes": src_a_notes,
                    "res": json.dumps({"topics": [{"module": "Module 1", "topic": "Deadlocks", "status": "covered", "coverage_score": 0.9, "citations": []}]}),
                },
            )

        sessions = async_sessionmaker(app_engine, expire_on_commit=False, autoflush=False)
        store = PostgresPhase1Store(sessions)

        managed_app = _make_app(
            store=store,
            issuer=managed_issuer,
            audience=managed_audience,
            jwks={"keys": [managed_jwk]},
        )
        # Post-migration side uses GENUINE Better Auth issuer/audience/JWKS + JWTs.
        self_hosted_app = _make_app(
            store=store,
            issuer=self_hosted_issuer,
            audience=self_hosted_audience,
            jwks=self_hosted_jwks,
        )

        tok_a_managed = _sign_jwt(
            managed_priv,
            kid="managed-baseline-key-1",
            sub=owner_a,
            iss=managed_issuer,
            aud=managed_audience,
        )
        tok_b_managed = _sign_jwt(
            managed_priv,
            kid="managed-baseline-key-1",
            sub=owner_b,
            iss=managed_issuer,
            aud=managed_audience,
        )

        async def snapshot_user_view(app, token: str, ws_id: UUID, conv_id: UUID):
            headers = {"Authorization": f"Bearer {token}"}
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
                sess = await client.get("/api/auth/session", headers=headers)
                assert sess.status_code == 200
                ws = await client.get("/api/workspaces", headers=headers)
                assert ws.status_code == 200
                srcs = await client.get(f"/api/workspaces/{ws_id}/sources", headers=headers)
                assert srcs.status_code == 200
                convs = await client.get(f"/api/workspaces/{ws_id}/conversations", headers=headers)
                assert convs.status_code == 200
                msgs = await client.get(
                    f"/api/workspaces/{ws_id}/conversations/{conv_id}/messages",
                    headers=headers,
                )
                assert msgs.status_code == 200
                audits = await client.get(f"/api/workspaces/{ws_id}/curriculum-audits", headers=headers)
                assert audits.status_code == 200
                return {
                    "sub": sess.json()["user"]["id"],
                    "workspace_ids": sorted(item["id"] for item in ws.json()["items"]),
                    "source_ids": sorted(item["id"] for item in srcs.json()["items"]),
                    "conversation_ids": sorted(item["id"] for item in convs.json()["items"]),
                    "message_ids": sorted(item["id"] for item in msgs.json()["items"]),
                    "audit_ids": sorted(item["id"] for item in audits.json()["items"]),
                }

        before_a = await snapshot_user_view(managed_app, tok_a_managed, ws_a1, conv_a)
        after_a = await snapshot_user_view(self_hosted_app, owner_a_self_hosted_jwt, ws_a1, conv_a)
        assert before_a == after_a
        assert after_a["sub"] == owner_a
        assert after_a["workspace_ids"] == sorted([str(ws_a1), str(ws_a2)])
        assert after_a["source_ids"] == sorted([str(src_a_syl), str(src_a_notes)])
        assert after_a["conversation_ids"] == [str(conv_a)]
        assert len(after_a["message_ids"]) == 2
        assert after_a["audit_ids"] == [str(audit_a)]

        before_b = await snapshot_user_view(managed_app, tok_b_managed, ws_b1, conv_b)
        after_b = await snapshot_user_view(self_hosted_app, owner_b_self_hosted_jwt, ws_b1, conv_b)
        assert before_b == after_b
        assert after_b["sub"] == owner_b
        assert after_b["workspace_ids"] == [str(ws_b1)]
        assert after_b["source_ids"] == [str(src_b_notes)]
        assert after_b["conversation_ids"] == [str(conv_b)]
        assert len(after_b["message_ids"]) == 1
        assert after_b["audit_ids"] == []

        # 5. Cross-account isolation & issuer/audience/subject guards on self-hosted FastAPI.
        async with AsyncClient(transport=ASGITransport(app=self_hosted_app), base_url="http://test") as client:
            hdr_a = {"Authorization": f"Bearer {owner_a_self_hosted_jwt}"}
            hdr_b = {"Authorization": f"Bearer {owner_b_self_hosted_jwt}"}

            assert (await client.get(f"/api/workspaces/{ws_b1}", headers=hdr_a)).status_code == 404
            assert (await client.get(f"/api/workspaces/{ws_b1}/sources", headers=hdr_a)).status_code == 404
            assert (await client.get(f"/api/workspaces/{ws_b1}/conversations/{conv_b}/messages", headers=hdr_a)).status_code == 404
            assert (await client.get(f"/api/workspaces/{ws_b1}/curriculum-audits", headers=hdr_a)).status_code == 404
            assert (await client.get(f"/api/workspaces/{ws_a1}", headers=hdr_b)).status_code == 404
            assert (await client.get(f"/api/workspaces/{ws_a1}/curriculum-audit/{audit_a}", headers=hdr_b)).status_code == 404
            assert (await client.get(f"/api/workspaces/{DEMO_WORKSPACE_ID}")).status_code == 200
            assert (await client.patch(f"/api/workspaces/{DEMO_WORKSPACE_ID}", headers=hdr_a, json={"name": "Nope"})).status_code == 403
            assert (await client.get("/api/auth/session", headers={"Authorization": f"Bearer {tok_a_managed}"})).status_code == 401

        # Wrong audience rejected on separate verifier pointing to genuine self-hosted JWKS.
        wrong_aud_app = _make_app(
            store=store,
            issuer=self_hosted_issuer,
            audience="https://wrong-audience.rehearsal.invalid",
            jwks=self_hosted_jwks,
        )
        async with AsyncClient(transport=ASGITransport(app=wrong_aud_app), base_url="http://test") as wc:
            assert (
                await wc.get(
                    "/api/auth/session",
                    headers={"Authorization": f"Bearer {owner_a_self_hosted_jwt}"},
                )
            ).status_code == 401

        # Reserved __demo__ subject rejected even if validly signed.
        demo_sub_priv = ed25519.Ed25519PrivateKey.generate()
        demo_sub_jwk = json.loads(OKPAlgorithm.to_jwk(demo_sub_priv.public_key()))
        demo_sub_jwk["kid"] = "demo-sub-key"
        demo_sub_jwk["use"] = "sig"
        demo_sub_app = _make_app(
            store=store,
            issuer=self_hosted_issuer,
            audience=self_hosted_audience,
            jwks={"keys": [demo_sub_jwk]},
        )
        demo_sub_tok = _sign_jwt(
            demo_sub_priv,
            kid="demo-sub-key",
            sub=RESERVED_DEMO_OWNER_ID,
            iss=self_hosted_issuer,
            aud=self_hosted_audience,
        )
        async with AsyncClient(transport=ASGITransport(app=demo_sub_app), base_url="http://test") as dc:
            res = await dc.get("/api/auth/session", headers={"Authorization": f"Bearer {demo_sub_tok}"})
            assert res.status_code == 401
            assert res.json()["error"]["code"] == "INVALID_AUTH_SUBJECT"

        # 6. CLI read-only audit + dry-run against migrated auth DB + Alembic app DB.
        audit_res = _run_tsx_cli(
            [
                "--mode",
                "audit",
                "--source-schema",
                source_schema,
                "--report-path",
                str(audit_report_path),
            ],
            env_extra={
                "SOURCE_DATABASE_URL": auth_db_url,
                "TARGET_AUTH_DATABASE_URL": auth_db_url,
                "APP_DATABASE_URL": app_db_url,
            },
        )
        assert audit_res.returncode == 0, f"audit failed: {audit_res.stderr}"
        audit_report = json.loads(audit_report_path.read_text(encoding="utf-8"))
        assert audit_report["summary"]["blockingErrorCount"] == 0
        assert audit_report["appOwnerAudit"]["ownerIdColumnTypes"]["workspaces"] == "text"
        assert audit_report["appOwnerAudit"]["demoWorkspaceCount"] == 1
        assert audit_report["appOwnerAudit"]["nonDemoOwnerCount"] == 2
        assert audit_report["appOwnerAudit"]["orphanOwnerCount"] == 0
        assert audit_report["appOwnerAudit"]["storedObjectRefCountMismatches"] == 0

        dry_res = _run_tsx_cli(
            [
                "--mode",
                "dry-run",
                "--source-schema",
                source_schema,
                "--report-path",
                str(dry_run_report_path),
            ],
            env_extra={
                "SOURCE_DATABASE_URL": auth_db_url,
                "TARGET_AUTH_DATABASE_URL": auth_db_url,
                "APP_DATABASE_URL": app_db_url,
            },
        )
        assert dry_res.returncode == 0, f"dry-run failed: {dry_res.stderr}"
        dry_report = json.loads(dry_run_report_path.read_text(encoding="utf-8"))
        assert dry_report["dryRunDiff"]["usersToInsert"] == 0
        assert dry_report["dryRunDiff"]["usersUnchanged"] == 3
        assert dry_report["dryRunDiff"]["accountsToInsert"] == 0
        assert dry_report["dryRunDiff"]["accountsUnchanged"] == 5
        assert dry_report["dryRunDiff"]["conflicts"] == []

        # 7. CLI fail-closed & non-fresh DB refusal checks against live disposable cluster.
        fail_cases = [
            (["--mode", "import"], {"TARGET_AUTH_DATABASE_URL": auth_db_url}, "PRODUCTION_IMPORT_DISABLED"),
            (["--mode", "rehearse"], {"SOURCE_DATABASE_URL": auth_db_url, "TARGET_AUTH_DATABASE_URL": auth_db_url}, "NON_SYNTHETIC_REHEARSE_FORBIDDEN"),
            (["--mode", "rehearse", "--synthetic", "--confirm-disposable-local"], {"TARGET_AUTH_DATABASE_URL": auth_db_url}, "TARGET_DB_NOT_FRESH"),
            (["--mode", "rehearse", "--synthetic", "--confirm-disposable-local"], {"TARGET_AUTH_DATABASE_URL": f"{auth_db_url}?host=evil.example"}, "FORBIDDEN_URL_QUERY_PARAM"),
            (["--mode", "rehearse", "--synthetic", "--confirm-disposable-local"], {"TARGET_AUTH_DATABASE_URL": auth_db_url, "PGHOST": "evil.example"}, "PG_ENV_OVERRIDE_FORBIDDEN"),
            (["--mode", "rehearse", "--synthetic", "--confirm-disposable-local", "--target-schema", "neon_auth"], {"TARGET_AUTH_DATABASE_URL": auth_db_url}, "FORBIDDEN_TARGET_SCHEMA"),
            (["--mode", "rehearse", "--synthetic", "--confirm-disposable-local"], {"TARGET_AUTH_DATABASE_URL": f"postgresql://postgres:{ephemeral_pg_password}@127.0.0.1:{port}/neondb_test"}, "NON_DISPOSABLE_DB_NAME"),
        ]
        for args, env_extra, expected_code in fail_cases:
            proc = _run_tsx_cli(args, env_extra=env_extra)
            assert proc.returncode != 0, f"Expected failure for {args}"
            assert expected_code in proc.stderr, (
                f"Expected {expected_code} for {args}, got: {proc.stderr}"
            )

        # Print sanitized summary ONLY (zero URLs, emails, JWTs, credentials, or raw IDs).
        print(
            json.dumps(
                {
                    "status": "PASS",
                    "owner_a_before_after_match": before_a == after_a,
                    "owner_b_before_after_match": before_b == after_b,
                    "owner_a_counts": {k: len(v) for k, v in after_a.items() if isinstance(v, list)},
                    "owner_b_counts": {k: len(v) for k, v in after_b.items() if isinstance(v, list)},
                    "google_provider_ids_preserved": True,
                    "genuine_better_auth_both_users": True,
                    "ratelimit_table_created": True,
                    "fail_closed_checks_passed": len(fail_cases),
                }
            )
        )
    finally:
        if auth_engine is not None:
            await auth_engine.dispose()
        if app_engine is not None:
            await app_engine.dispose()
        if pg_started:
            stop_res = subprocess.run(
                [str(pg_bin / "pg_ctl"), "-D", str(pgdata), "-m", "fast", "-w", "stop"],
                env=_clean_subprocess_env(),
                text=True,
                capture_output=True,
                check=False,
                timeout=30,
            )
            if stop_res.returncode != 0:
                subprocess.run(
                    [str(pg_bin / "pg_ctl"), "-D", str(pgdata), "-m", "immediate", "-w", "stop"],
                    env=_clean_subprocess_env(),
                    text=True,
                    capture_output=True,
                    check=False,
                    timeout=30,
                )
        shutil.rmtree(tmp_dir, ignore_errors=True)
        if extra_sock_dir is not None:
            shutil.rmtree(extra_sock_dir, ignore_errors=True)

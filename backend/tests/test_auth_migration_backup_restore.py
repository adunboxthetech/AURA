"""Repeatable disposable local PostgreSQL 18 + pgvector backup/restore rehearsal.

Validates custom-format ``pg_dump`` + SHA-256 verification + ``pg_restore`` into
fresh isolated databases across all three AURA migration planes:
1. Ohio synthetic managed identities (``neon_auth`` UUID/camelCase schema,
   including credential+Google, Google-only, unverified, session/verification/jwks).
2. Self-hosted Better Auth 1.7.31 identities (migrated Ohio users verbatim plus
   new post-cutover self-hosted users created via real ``POST /api/auth/sign-up/email``,
   active sessions, HMAC OTP verification marker, ``rateLimit``, and encrypted ``EdDSA`` JWKS).
3. Singapore application database migrated to Alembic head (``20261221_0009``)
   with ``pgvector`` 768-dim embeddings (``embedding`` + ``gemini_embedding``),
   generated ``search_tsv``, GIN/HNSW indexes, composite FKs, demo workspace &
   pre-seeded audit, ``pdf_transfer_usage``, ``enrichment_jobs``, ``upload_tickets``,
   and rows owned by migrated Ohio UUIDs and a new self-hosted native text ID.

Single safe reproducible command (from backend/):
    AURA_RUN_LOCAL_AUTH_MIGRATION_BACKUP_RESTORE=1 .venv/bin/pytest \
        tests/test_auth_migration_backup_restore.py -s

Guarantees:
- Strictly synthetic local-only rehearsal (.invalid emails, dummy tokens, no live DBs).
- Same loopback TCP, strict disposable DB naming, URL-override, and PG* env guards
  as ``tests/test_auth_migration_isolation.py``.
- Backup artifacts live strictly inside a 0700 temp directory (0600 files), never
  in git, and the entire cluster + temp dir are stopped and deleted in ``finally``.
- Zero passwords, secrets, hashes, tokens, cookies, JWTs, DB URLs, emails, or raw
  user IDs are passed on argv or emitted to stdout/stderr/reports.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
from collections.abc import Iterable
from pathlib import Path
from typing import Any
from uuid import UUID

import asyncpg
import pytest
from cryptography.hazmat.primitives.asymmetric import ed25519
from httpx import ASGITransport, AsyncClient
from jwt.algorithms import OKPAlgorithm
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import DEMO_WORKSPACE_ID, RESERVED_DEMO_OWNER_ID
from app.db.session import normalize_asyncpg_url
from app.repositories.postgres import PostgresPhase1Store
from tests.test_auth_migration_isolation import (
    _BACKEND_DIR,
    _FRONTEND_DIR,
    _assert_disposable_local,
    _assert_public_jwks,
    _clean_subprocess_env,
    _find_pg18_bin_dir,
    _make_app,
    _pick_free_loopback_port,
    _run_tsx_cli,
    _sign_jwt,
)

_SHA256_MANIFEST_RE = re.compile(r"^([0-9a-f]{64})  ([A-Za-z0-9._-]+)\n$")
_EXPECTED_ALEMBIC_HEAD = "20261221_0009"
_EXPECTED_APP_TABLES = frozenset(
    {
        "alembic_version",
        "workspaces",
        "stored_objects",
        "source_documents",
        "chunks",
        "conversations",
        "messages",
        "curriculum_audits",
        "pdf_transfer_usage",
        "enrichment_jobs",
        "upload_tickets",
    }
)
_EXPECTED_BETTER_AUTH_TABLES = frozenset(
    {"user", "account", "session", "verification", "jwks", "rateLimit"}
)
_EXPECTED_OHIO_TABLES = frozenset({"user", "account", "session", "verification", "jwks"})


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(65536):
            digest.update(chunk)
    return digest.hexdigest()


def _write_private_file(path: Path, content: str, *, exclusive: bool = True) -> None:
    flags = os.O_WRONLY | os.O_CREAT | (os.O_EXCL if exclusive else os.O_TRUNC)
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(str(path), flags, 0o600)
    try:
        os.write(fd, content.encode("utf-8"))
    finally:
        os.close(fd)


def _write_sha256_manifest(dump_path: Path) -> tuple[Path, str]:
    assert dump_path.is_file() and not dump_path.is_symlink()
    digest = _sha256_file(dump_path)
    manifest_path = dump_path.with_suffix(dump_path.suffix + ".sha256")
    _write_private_file(manifest_path, f"{digest}  {dump_path.name}\n")
    return manifest_path, digest


def _verify_sha256_manifest(dump_path: Path, manifest_path: Path) -> str:
    if not manifest_path.is_file() or manifest_path.is_symlink():
        raise ValueError("SHA-256 manifest missing or is a symlink.")
    if not dump_path.is_file() or dump_path.is_symlink():
        raise ValueError("Backup archive missing or is a symlink.")
    raw = manifest_path.read_text(encoding="utf-8")
    match = _SHA256_MANIFEST_RE.match(raw)
    if match is None:
        raise ValueError("SHA-256 manifest format is invalid.")
    expected_hex, manifest_name = match.group(1), match.group(2)
    if "/" in manifest_name or ".." in manifest_name or manifest_name != dump_path.name:
        raise ValueError("SHA-256 manifest filename does not match archive basename.")
    actual_hex = _sha256_file(dump_path)
    if actual_hex != expected_hex:
        raise ValueError("SHA-256 checksum mismatch for backup archive.")
    return actual_hex


def _build_pgpass_content(host: str, port: int, database: str, user: str, password: str) -> str:
    if host not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError(f"Refusing non-loopback pgpass host: {host}")
    if not (1 <= port <= 65535):
        raise ValueError(f"Invalid pgpass port: {port}")
    for field_name, value in (("database", database), ("user", user), ("password", password)):
        if not value or any(ch in value for ch in ("\n", "\r", "\x00")):
            raise ValueError(f"Invalid pgpass field: {field_name}")
    escaped_pw = password.replace("\\", "\\\\").replace(":", "\\:")
    escaped_db = database.replace("\\", "\\\\").replace(":", "\\:")
    escaped_user = user.replace("\\", "\\\\").replace(":", "\\:")
    return f"{host}:{port}:{escaped_db}:{escaped_user}:{escaped_pw}\n"


def _assert_no_forbidden_substrings(
    text_blob: str,
    forbidden: Iterable[str],
    *,
    label: str,
) -> None:
    leaked = [item for item in forbidden if item and item in text_blob]
    assert not leaked, f"Sensitive material detected in {label} (count={len(leaked)})."
    assert "postgresql://" not in text_blob.lower(), f"Connection URL leaked in {label}."
    assert "postgres://" not in text_blob.lower(), f"Connection URL leaked in {label}."
    assert "@rehearsal.invalid" not in text_blob.lower(), f"Synthetic email leaked in {label}."


def _pg_tool_env(pgpass_path: Path) -> dict[str, str]:
    # Strip all PG* env vars except the scoped 0600 PGPASSFILE and PGSSLMODE=disable.
    return _clean_subprocess_env(
        {
            "PGPASSFILE": str(pgpass_path),
            "PGSSLMODE": "disable",
        }
    )


def _dump_custom_archive(
    *,
    pg_bin: Path,
    pgpass_path: Path,
    port: int,
    db_url: str,
    dump_path: Path,
) -> tuple[Path, str]:
    host, url_port, db_name = _assert_disposable_local(db_url, env={})
    assert host == "127.0.0.1" and url_port == port
    assert not dump_path.exists()
    res = subprocess.run(
        [
            str(pg_bin / "pg_dump"),
            "--format=custom",
            "--no-owner",
            "--no-acl",
            f"--host={host}",
            f"--port={port}",
            "--username=postgres",
            f"--dbname={db_name}",
            f"--file={dump_path}",
        ],
        env=_pg_tool_env(pgpass_path),
        text=True,
        capture_output=True,
        check=False,
        timeout=60,
        umask=0o077,
    )
    assert res.returncode == 0, f"pg_dump failed for {db_name}: {res.stderr}"
    os.chmod(dump_path, 0o600)
    assert dump_path.is_file() and dump_path.stat().st_size > 0
    assert stat.S_IMODE(dump_path.stat().st_mode) == 0o600

    # Confirm custom archive TOC parses cleanly before recording checksum.
    toc_res = subprocess.run(
        [str(pg_bin / "pg_restore"), "--list", str(dump_path)],
        env=_clean_subprocess_env(),
        text=True,
        capture_output=True,
        check=False,
        timeout=30,
    )
    assert toc_res.returncode == 0, f"pg_restore --list failed: {toc_res.stderr}"
    assert "TABLE" in toc_res.stdout

    return _write_sha256_manifest(dump_path)


def _restore_custom_archive(
    *,
    pg_bin: Path,
    pgpass_path: Path,
    port: int,
    target_db_url: str,
    dump_path: Path,
    manifest_path: Path,
) -> str:
    verified_sha = _verify_sha256_manifest(dump_path, manifest_path)
    host, url_port, db_name = _assert_disposable_local(target_db_url, env={})
    assert host == "127.0.0.1" and url_port == port
    res = subprocess.run(
        [
            str(pg_bin / "pg_restore"),
            "--exit-on-error",
            "--single-transaction",
            "--no-owner",
            "--no-acl",
            f"--host={host}",
            f"--port={port}",
            "--username=postgres",
            f"--dbname={db_name}",
            str(dump_path),
        ],
        env=_pg_tool_env(pgpass_path),
        text=True,
        capture_output=True,
        check=False,
        timeout=60,
    )
    assert res.returncode == 0, f"pg_restore failed for {db_name}: {res.stderr}"
    return verified_sha


async def _capture_schema_snapshot(conn: asyncpg.Connection) -> dict[str, Any]:
    async with conn.transaction(readonly=True):
        extensions = [
            tuple(r)
            for r in await conn.fetch(
                """
                SELECT e.extname, n.nspname, e.extversion
                FROM pg_extension e
                JOIN pg_namespace n ON n.oid = e.extnamespace
                ORDER BY e.extname
                """
            )
        ]
        schemas = [
            tuple(r)
            for r in await conn.fetch(
                """
                SELECT n.nspname, obj_description(n.oid, 'pg_namespace')
                FROM pg_namespace n
                WHERE n.nspname NOT LIKE 'pg_%'
                  AND n.nspname <> 'information_schema'
                ORDER BY n.nspname
                """
            )
        ]
        enums = [
            (r["nspname"], r["typname"], list(r["labels"]))
            for r in await conn.fetch(
                """
                SELECT
                  n.nspname,
                  t.typname,
                  array_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
                FROM pg_type t
                JOIN pg_namespace n ON n.oid = t.typnamespace
                JOIN pg_enum e ON e.enumtypid = t.oid
                WHERE n.nspname NOT LIKE 'pg_%'
                  AND n.nspname <> 'information_schema'
                GROUP BY n.nspname, t.typname
                ORDER BY n.nspname, t.typname
                """
            )
        ]
        tables = [
            tuple(r)
            for r in await conn.fetch(
                """
                SELECT n.nspname, c.relname, obj_description(c.oid, 'pg_class')
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind = 'r'
                  AND n.nspname NOT LIKE 'pg_%'
                  AND n.nspname <> 'information_schema'
                ORDER BY n.nspname, c.relname
                """
            )
        ]
        columns = [
            tuple(r)
            for r in await conn.fetch(
                """
                SELECT
                  n.nspname,
                  c.relname,
                  a.attnum,
                  a.attname,
                  format_type(a.atttypid, a.atttypmod) AS formatted_type,
                  a.attnotnull,
                  pg_get_expr(ad.adbin, ad.adrelid) AS default_or_generated_expr,
                  a.attgenerated::text,
                  a.attidentity::text,
                  col_description(a.attrelid, a.attnum)
                FROM pg_attribute a
                JOIN pg_class c ON c.oid = a.attrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
                WHERE c.relkind = 'r'
                  AND a.attnum > 0
                  AND NOT a.attisdropped
                  AND n.nspname NOT LIKE 'pg_%'
                  AND n.nspname <> 'information_schema'
                ORDER BY n.nspname, c.relname, a.attnum
                """
            )
        ]
        constraints = [
            tuple(r)
            for r in await conn.fetch(
                """
                SELECT
                  n.nspname,
                  c.relname,
                  con.conname,
                  con.contype::text,
                  con.convalidated,
                  con.condeferrable,
                  con.condeferred,
                  pg_get_constraintdef(con.oid, true) AS condef
                FROM pg_constraint con
                JOIN pg_class c ON c.oid = con.conrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname NOT LIKE 'pg_%'
                  AND n.nspname <> 'information_schema'
                ORDER BY n.nspname, c.relname, con.conname
                """
            )
        ]
        indexes = [
            tuple(r)
            for r in await conn.fetch(
                """
                SELECT schemaname, tablename, indexname, indexdef
                FROM pg_indexes
                WHERE schemaname NOT LIKE 'pg_%'
                  AND schemaname <> 'information_schema'
                ORDER BY schemaname, tablename, indexname
                """
            )
        ]
        sequences = [
            tuple(r)
            for r in await conn.fetch(
                """
                SELECT
                  schemaname, sequencename, data_type::text, start_value,
                  min_value, max_value, increment_by, cycle, last_value
                FROM pg_sequences
                WHERE schemaname NOT LIKE 'pg_%'
                  AND schemaname <> 'information_schema'
                ORDER BY schemaname, sequencename
                """
            )
        ]
        triggers = [
            tuple(r)
            for r in await conn.fetch(
                """
                SELECT n.nspname, c.relname, t.tgname, pg_get_triggerdef(t.oid, true)
                FROM pg_trigger t
                JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE NOT t.tgisinternal
                  AND n.nspname NOT LIKE 'pg_%'
                  AND n.nspname <> 'information_schema'
                ORDER BY n.nspname, c.relname, t.tgname
                """
            )
        ]
    return {
        "extensions": extensions,
        "schemas": schemas,
        "enums": enums,
        "tables": tables,
        "columns": columns,
        "constraints": constraints,
        "indexes": indexes,
        "sequences": sequences,
        "triggers": triggers,
    }


async def _capture_data_snapshot(conn: asyncpg.Connection) -> dict[str, dict[str, Any]]:
    snapshot: dict[str, dict[str, Any]] = {}
    async with conn.transaction(readonly=True):
        await conn.execute("SET LOCAL TimeZone = 'UTC'")
        tables = await conn.fetch(
            """
            SELECT n.nspname, c.relname
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind = 'r'
              AND n.nspname NOT LIKE 'pg_%'
              AND n.nspname <> 'information_schema'
            ORDER BY n.nspname, c.relname
            """
        )
        for tbl in tables:
            schema_name = str(tbl["nspname"])
            table_name = str(tbl["relname"])
            cols = [
                str(r["attname"])
                for r in await conn.fetch(
                    """
                    SELECT a.attname
                    FROM pg_attribute a
                    JOIN pg_class c ON c.oid = a.attrelid
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = $1
                      AND c.relname = $2
                      AND a.attnum > 0
                      AND NOT a.attisdropped
                    ORDER BY a.attnum
                    """,
                    schema_name,
                    table_name,
                )
            ]
            select_exprs = ", ".join(f"{_quote_ident(col)}::text" for col in cols)
            qualified = f"{_quote_ident(schema_name)}.{_quote_ident(table_name)}"
            rows = [
                tuple(None if val is None else str(val) for val in r)
                for r in await conn.fetch(f"SELECT {select_exprs} FROM {qualified}")
            ]
            rows.sort(key=lambda row: tuple((0, "") if v is None else (1, v) for v in row))
            snapshot[f"{schema_name}.{table_name}"] = {
                "columns": cols,
                "row_count": len(rows),
                "rows": rows,
            }
    return snapshot


async def _compare_databases(
    source_url: str,
    restored_url: str,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    _assert_disposable_local(source_url, env={})
    _assert_disposable_local(restored_url, env={})
    src_conn = await asyncpg.connect(source_url)
    dst_conn = await asyncpg.connect(restored_url)
    try:
        src_schema = await _capture_schema_snapshot(src_conn)
        dst_schema = await _capture_schema_snapshot(dst_conn)
        assert src_schema == dst_schema, (
            "Schema mismatch between source and restored DB: "
            f"diff_keys={[k for k in src_schema if src_schema[k] != dst_schema[k]]}"
        )
        src_data = await _capture_data_snapshot(src_conn)
        dst_data = await _capture_data_snapshot(dst_conn)
        assert src_data == dst_data, (
            "Data mismatch between source and restored DB: "
            f"diff_tables={[k for k in set(src_data) | set(dst_data) if src_data.get(k) != dst_data.get(k)]}"
        )
        return src_schema, src_data
    finally:
        await src_conn.close()
        await dst_conn.close()


_TSX_BETTER_AUTH_HELPER = r"""
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const input = JSON.parse(readFileSync(0, 'utf8'));
const frontendDir = process.cwd();
const req = createRequire(resolve(frontendDir, 'package.json'));
const baPkgDir = resolve(frontendDir, 'node_modules/better-auth');
const baPkg = JSON.parse(readFileSync(resolve(baPkgDir, 'package.json'), 'utf8'));
function baEntry(subpath) {
  const entry = baPkg.exports?.[subpath];
  const target = typeof entry === 'string' ? entry : entry?.default;
  if (!target) throw new Error(`MISSING_BETTER_AUTH_EXPORT:${subpath}`);
  return pathToFileURL(resolve(baPkgDir, target)).href;
}

const { betterAuth } = await import(baEntry('.'));
const { hashPassword } = await import(baEntry('./crypto'));
const { getMigrations } = await import(baEntry('./db/migration'));
const { Pool } = req('pg');
const { buildBetterAuthOptions } = await import(
  pathToFileURL(resolve(frontendDir, 'api/_auth.ts')).href
);
const { loadSelfHostedAuthConfig } = await import(
  pathToFileURL(resolve(frontendDir, 'api/_authConfig.ts')).href
);
const {
  assertDisposableLocalTarget,
  assertJwksHasNoPrivateKeys,
  buildStrictLocalPoolConfig,
  verifyConnectedDisposableLocalTarget,
} = await import(
  pathToFileURL(resolve(frontendDir, 'scripts/authMigrationCore.ts')).href
);

async function signIn(auth, origin, email, password, clientIp) {
  const res = await auth.handler(
    new Request(`${origin}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        'x-forwarded-for': clientIp,
      },
      body: JSON.stringify({ email, password }),
    }),
  );
  const body = await res.json().catch(() => null);
  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const cookieHeader = setCookies.map((c) => c.split(';')[0]).join('; ');
  let getSessionStatus = null;
  let jwt = '';
  let sessionUserId = null;
  if (cookieHeader) {
    const gs = await auth.handler(
      new Request(`${origin}/api/auth/get-session`, {
        method: 'GET',
        headers: {
          cookie: cookieHeader,
          origin,
          'x-forwarded-for': clientIp,
        },
      }),
    );
    getSessionStatus = gs.status;
    jwt = gs.headers.get('set-auth-jwt') ?? '';
    const gsBody = await gs.json().catch(() => null);
    sessionUserId = gsBody?.user?.id ?? null;
  }
  return {
    signInStatus: res.status,
    userId: body?.user?.id ?? null,
    cookieHeader,
    getSessionStatus,
    sessionUserId,
    jwt,
  };
}

async function getSessionWithCookie(auth, origin, cookieHeader, clientIp) {
  const gs = await auth.handler(
    new Request(`${origin}/api/auth/get-session`, {
      method: 'GET',
      headers: {
        cookie: cookieHeader,
        origin,
        'x-forwarded-for': clientIp,
      },
    }),
  );
  const body = await gs.json().catch(() => null);
  return {
    status: gs.status,
    userId: body?.user?.id ?? null,
    jwt: gs.headers.get('set-auth-jwt') ?? '',
  };
}

if (input.action === 'hash_password') {
  const hash = await hashPassword(input.password);
  console.log(JSON.stringify({ hash }));
  process.exit(0);
}

const targetInfo = assertDisposableLocalTarget(input.authDbUrl, {
  confirmDisposableLocal: true,
  targetSchema: 'public',
});
const poolConfig = buildStrictLocalPoolConfig(input.authDbUrl, {
  confirmDisposableLocal: true,
  targetSchema: 'public',
});
const pool = new Pool(poolConfig);

try {
  const verifyClient = await pool.connect();
  try {
    await verifyConnectedDisposableLocalTarget(verifyClient, targetInfo, {
      targetSchema: 'public',
      requireTargetSchemaExists: true,
      requireFreshClusterDb: input.action === 'seed_self_hosted',
    });
  } finally {
    verifyClient.release();
  }

  const cfgLoaded = loadSelfHostedAuthConfig({
    BETTER_AUTH_SECRET: input.secret,
    BETTER_AUTH_URL: input.origin,
    AUTH_DATABASE_URL: input.authDbUrl,
    GOOGLE_CLIENT_ID: 'synthetic-client-id.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'synthetic-client-secret-not-real',
    AUTH_ENABLE_EMAIL_PASSWORD: 'true',
    AUTH_JWT_ISSUER: input.origin,
    AUTH_JWT_AUDIENCE: input.origin,
  });
  if (!cfgLoaded.ok) {
    throw new Error(`AUTH_CONFIG_ERROR:${cfgLoaded.code}`);
  }
  const auth = betterAuth(buildBetterAuthOptions(cfgLoaded.config, pool));

  if (input.action === 'seed_self_hosted') {
    const mig = await getMigrations(auth.options);
    if (mig.toBeCreated.length > 0 || mig.toBeAdded.length > 0) {
      await mig.runMigrations();
    }

    const now = new Date('2026-12-26T00:00:00.000Z');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO public."user" ("id","name","email","emailVerified","image","createdAt","updatedAt") VALUES
           ($1, 'Alice Ohio', $4, true, NULL, $7, $7),
           ($2, 'Bob Ohio GoogleOnly', $5, true, NULL, $7, $7),
           ($3, 'Charlie Unverified', $6, false, NULL, $7, $7)`,
        [
          input.ownerAId,
          input.ownerBId,
          input.userCId,
          input.ownerAEmail.toLowerCase(),
          input.ownerBEmail.toLowerCase(),
          input.userCEmail.toLowerCase(),
          now,
        ],
      );
      await c.query(
        `INSERT INTO public."account" (
           "id","accountId","providerId","userId",
           "accessToken","refreshToken","idToken","accessTokenExpiresAt","refreshTokenExpiresAt",
           "scope","password","createdAt","updatedAt"
         ) VALUES
           ('aaaa1111-1111-4111-8111-111111111101', $1, 'credential', $1, NULL, NULL, NULL, NULL, NULL, NULL, $4, $6, $6),
           ('aaaa1111-1111-4111-8111-111111111102', $5, 'google', $1, NULL, NULL, NULL, NULL, NULL, 'openid email profile', NULL, $6, $6),
           ('bbbb2222-2222-4222-8222-222222222202', $7, 'google', $2, NULL, NULL, NULL, NULL, NULL, 'openid email profile', NULL, $6, $6),
           ('cccc3333-3333-4333-8333-333333333301', $3, 'credential', $3, NULL, NULL, NULL, NULL, NULL, NULL, $4, $6, $6)`,
        [
          input.ownerAId,
          input.ownerBId,
          input.userCId,
          input.passwordHash,
          input.googleIdA,
          now,
          input.googleIdB,
        ],
      );
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }

    // Create NEW self-hosted identities via genuine Better Auth sign-up endpoint.
    const signUpNewRes = await auth.handler(
      new Request(`${input.origin}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: input.origin,
          'x-forwarded-for': '192.0.2.30',
        },
        body: JSON.stringify({
          name: 'New SelfHosted Owner',
          email: input.ownerNEmail,
          password: input.password,
        }),
      }),
    );
    const signUpNewBody = await signUpNewRes.json().catch(() => null);
    const ownerNId = signUpNewBody?.user?.id ?? null;
    if (signUpNewRes.status !== 200 || !ownerNId) {
      throw new Error(`SIGN_UP_OWNER_N_FAILED:${signUpNewRes.status}`);
    }

    const signUpU2Res = await auth.handler(
      new Request(`${input.origin}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: input.origin,
          'x-forwarded-for': '192.0.2.31',
        },
        body: JSON.stringify({
          name: 'New Unverified User',
          email: input.userU2Email,
          password: input.password,
        }),
      }),
    );
    const signUpU2Body = await signUpU2Res.json().catch(() => null);
    const userU2Id = signUpU2Body?.user?.id ?? null;
    if (signUpU2Res.status !== 200 || !userU2Id) {
      throw new Error(`SIGN_UP_USER_U2_FAILED:${signUpU2Res.status}`);
    }

    // Confirm unverified new self-hosted user is blocked before simulated verification.
    const ownerNPreVerify = await signIn(
      auth,
      input.origin,
      input.ownerNEmail,
      input.password,
      '192.0.2.32',
    );
    if (ownerNPreVerify.signInStatus !== 403) {
      throw new Error(`EXPECTED_403_UNVERIFIED_NEW_USER:${ownerNPreVerify.signInStatus}`);
    }

    // Simulate completed OTP verification for Owner N; leave User U2 unverified.
    await pool.query('UPDATE public."user" SET "emailVerified" = true WHERE "id" = $1', [ownerNId]);

    // Insert non-secret verification marker row so verification table is populated and compared.
    await pool.query(
      `INSERT INTO public."verification" ("id","identifier","value","expiresAt","createdAt","updatedAt")
       VALUES ('eeeeeeee-0000-4000-8000-000000000001', $1, 'synthetic-hmac-otp-marker', $2, $3, $3)`,
      [
        `email-verification-otp-${input.userU2Email.toLowerCase()}`,
        new Date('2026-12-27T00:00:00.000Z'),
        now,
      ],
    );

    const ownerA = await signIn(auth, input.origin, input.ownerAEmail.toLowerCase(), input.password, '192.0.2.33');
    const ownerN = await signIn(auth, input.origin, input.ownerNEmail.toLowerCase(), input.password, '192.0.2.34');
    const wrongPwd = await signIn(auth, input.origin, input.ownerAEmail.toLowerCase(), 'wrong-synth-pass', '192.0.2.35');
    const userCBlocked = await signIn(auth, input.origin, input.userCEmail.toLowerCase(), input.password, '192.0.2.36');
    const userU2Blocked = await signIn(auth, input.origin, input.userU2Email.toLowerCase(), input.password, '192.0.2.37');

    const jwksRes = await auth.handler(
      new Request(`${input.origin}/api/auth/jwks`, {
        method: 'GET',
        headers: { origin: input.origin },
      }),
    );
    const jwks = await jwksRes.json();
    assertJwksHasNoPrivateKeys(jwks);

    console.log(
      JSON.stringify({
        ownerNId,
        userU2Id,
        ownerA,
        ownerN,
        wrongPwdStatus: wrongPwd.signInStatus,
        userCStatus: userCBlocked.signInStatus,
        userU2Status: userU2Blocked.signInStatus,
        jwksStatus: jwksRes.status,
        jwks,
      }),
    );
  } else if (input.action === 'verify_restored_self_hosted') {
    const jwksRes = await auth.handler(
      new Request(`${input.origin}/api/auth/jwks`, {
        method: 'GET',
        headers: { origin: input.origin },
      }),
    );
    const jwks = await jwksRes.json();
    assertJwksHasNoPrivateKeys(jwks);

    const resumedA = await getSessionWithCookie(auth, input.origin, input.cookieA, '192.0.2.40');
    const resumedN = await getSessionWithCookie(auth, input.origin, input.cookieN, '192.0.2.41');
    const freshA = await signIn(auth, input.origin, input.ownerAEmail.toLowerCase(), input.password, '192.0.2.42');
    const freshN = await signIn(auth, input.origin, input.ownerNEmail.toLowerCase(), input.password, '192.0.2.43');
    const wrongPwd = await signIn(auth, input.origin, input.ownerAEmail.toLowerCase(), 'wrong-synth-pass', '192.0.2.44');
    const userCBlocked = await signIn(auth, input.origin, input.userCEmail.toLowerCase(), input.password, '192.0.2.45');
    const userU2Blocked = await signIn(auth, input.origin, input.userU2Email.toLowerCase(), input.password, '192.0.2.46');

    console.log(
      JSON.stringify({
        jwksStatus: jwksRes.status,
        jwks,
        resumedA,
        resumedN,
        freshA,
        freshN,
        wrongPwdStatus: wrongPwd.signInStatus,
        userCStatus: userCBlocked.signInStatus,
        userU2Status: userU2Blocked.signInStatus,
      }),
    );
  } else {
    throw new Error(`UNKNOWN_ACTION:${input.action}`);
  }
} finally {
  await pool.end().catch(() => {});
}
"""


def _run_tsx_helper(helper_path: Path, payload: dict[str, Any]) -> dict[str, Any]:
    tsx_bin = _FRONTEND_DIR / "node_modules" / ".bin" / "tsx"
    assert tsx_bin.is_file(), f"Missing local tsx binary at {tsx_bin}"
    res = subprocess.run(
        [str(tsx_bin), str(helper_path)],
        cwd=str(_FRONTEND_DIR),
        env=_clean_subprocess_env(),
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=False,
        timeout=90,
    )
    assert res.returncode == 0, (
        f"tsx helper action={payload.get('action')} failed (rc={res.returncode}): "
        f"{res.stderr.strip()[:400]}"
    )
    lines = [ln for ln in res.stdout.splitlines() if ln.strip()]
    assert lines, "tsx helper returned empty stdout"
    return json.loads(lines[-1])


def test_backup_restore_guards_and_sha256_manifest(tmp_path: Path) -> None:
    os.chmod(tmp_path, 0o700)
    dump_path = tmp_path / "ohio_synthetic.dump"
    dump_path.write_bytes(b"PGDMP-synthetic-backup-bytes")
    os.chmod(dump_path, 0o600)

    manifest_path, expected_sha = _write_sha256_manifest(dump_path)
    assert stat.S_IMODE(manifest_path.stat().st_mode) == 0o600
    assert manifest_path.read_text(encoding="utf-8") == f"{expected_sha}  {dump_path.name}\n"
    assert _verify_sha256_manifest(dump_path, manifest_path) == expected_sha

    # Flip one byte in a copy -> verification must fail before restore.
    tampered = tmp_path / "tampered.dump"
    raw = bytearray(dump_path.read_bytes())
    raw[-1] ^= 0xFF
    tampered.write_bytes(bytes(raw))
    tampered_manifest = tmp_path / "tampered.dump.sha256"
    _write_private_file(tampered_manifest, f"{expected_sha}  {tampered.name}\n")
    with pytest.raises(ValueError, match="checksum mismatch"):
        _verify_sha256_manifest(tampered, tampered_manifest)

    # Missing manifest fails closed.
    with pytest.raises(ValueError, match="missing"):
        _verify_sha256_manifest(dump_path, tmp_path / "does_not_exist.sha256")

    # Malformed manifest / path traversal / mismatched filename fail closed.
    bad_manifest = tmp_path / "bad.sha256"
    for bad_content in (
        "not-a-sha256\n",
        f"{expected_sha}  ../escape.dump\n",
        f"{expected_sha}  other.dump\n",
    ):
        _write_private_file(bad_manifest, bad_content, exclusive=False)
        with pytest.raises(ValueError):
            _verify_sha256_manifest(dump_path, bad_manifest)

    # pgpass guard checks.
    assert _build_pgpass_content("127.0.0.1", 55432, "aura_app_rehearsal", "postgres", "a:b\\c") == (
        "127.0.0.1:55432:aura_app_rehearsal:postgres:a\\:b\\\\c\n"
    )
    with pytest.raises(ValueError, match="non-loopback"):
        _build_pgpass_content("ep-prod.neon.tech", 5432, "neondb", "postgres", "pw")
    with pytest.raises(ValueError, match="Invalid pgpass field"):
        _build_pgpass_content("127.0.0.1", 5432, "aura_app_rehearsal", "postgres", "bad\npw")

    # Secret-leak checker catches sensitive tokens, URLs, and synthetic emails.
    _assert_no_forbidden_substrings('{"status":"PASS"}', ["secret-val"], label="clean")
    for leaked in (
        '{"pw":"secret-val"}',
        '{"u":"postgresql://postgres:pw@127.0.0.1:5432/db"}',
        '{"e":"alice@rehearsal.invalid"}',
    ):
        with pytest.raises(AssertionError):
            _assert_no_forbidden_substrings(leaked, ["secret-val"], label="leak-test")

    # Disposable DB naming & override guards remain enforced before dump/restore.
    with pytest.raises(AssertionError):
        _assert_disposable_local("postgresql://postgres@127.0.0.1:5432/neondb_prod", env={})
    with pytest.raises(AssertionError):
        _assert_disposable_local(
            "postgresql://postgres@127.0.0.1:5432/aura_auth_disposable?host=evil.example",
            env={},
        )
    with pytest.raises(AssertionError):
        _assert_disposable_local(
            "postgresql://postgres@127.0.0.1:5432/aura_auth_disposable",
            env={"PGHOST": "evil.example"},
        )


async def test_end_to_end_backup_restore_rehearsal() -> None:
    if os.environ.get("AURA_RUN_LOCAL_AUTH_MIGRATION_BACKUP_RESTORE") != "1":
        pytest.skip(
            "Run disposable PG18 backup/restore rehearsal with: "
            "AURA_RUN_LOCAL_AUTH_MIGRATION_BACKUP_RESTORE=1 .venv/bin/pytest "
            "tests/test_auth_migration_backup_restore.py -s"
        )

    pg_bin = _find_pg18_bin_dir()
    pg_config = pg_bin / "pg_config"
    sharedir = Path(subprocess.check_output([str(pg_config), "--sharedir"], text=True).strip())
    assert (sharedir / "extension" / "vector.control").is_file(), (
        f"pgvector extension not found in {sharedir / 'extension'}"
    )
    assert (pg_bin / "pg_dump").is_file()
    assert (pg_bin / "pg_restore").is_file()

    tmp_dir = Path(tempfile.mkdtemp(prefix="aura-br-"))
    os.chmod(tmp_dir, 0o700)
    backup_dir = tmp_dir / "backups"
    backup_dir.mkdir(mode=0o700)
    extra_sock_dir: Path | None = None
    pgdata = tmp_dir / "pgdata"
    pglog = tmp_dir / "postgres.log"
    pwfile = tmp_dir / "pg_init_pw"
    pgpass_path = tmp_dir / "pgpass"
    helper_path = tmp_dir / "better_auth_helper.mts"
    ohio_audit_report_path = tmp_dir / "ohio_audit.json"
    cross_dry_run_report_path = tmp_dir / "cross_dry_run.json"

    pg_started = False
    src_app_engine = None
    dst_app_engine = None

    try:
        sock_dir = tmp_dir / "s"
        if len(str(sock_dir)) >= 85:
            extra_sock_dir = Path(tempfile.mkdtemp(prefix="aura-brs-", dir="/tmp"))
            os.chmod(extra_sock_dir, 0o700)
            sock_dir = extra_sock_dir
        else:
            sock_dir.mkdir(mode=0o700)

        ephemeral_pg_password = secrets.token_hex(24)
        ephemeral_auth_secret = secrets.token_hex(32)
        ephemeral_user_password = f"SynthBR-{secrets.token_hex(10)}!"
        local_origin = "http://127.0.0.1:3101"

        _write_private_file(pwfile, ephemeral_pg_password)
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
        _write_private_file(pglog, "")
        _write_private_file(
            pgpass_path,
            _build_pgpass_content("127.0.0.1", port, "*", "postgres", ephemeral_pg_password),
        )
        _write_private_file(helper_path, _TSX_BETTER_AUTH_HELPER)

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
        db_names = {
            "ohio_src": f"aura_auth_disposable_{run_hex}01",
            "ohio_dst": f"aura_auth_disposable_{run_hex}02",
            "self_src": f"aura_auth_disposable_{run_hex}03",
            "self_dst": f"aura_auth_disposable_{run_hex}04",
            "app_src": f"aura_app_rehearsal_{run_hex}05",
            "app_dst": f"aura_app_disposable_{run_hex}06",
        }
        admin_conn = await asyncpg.connect(
            host="127.0.0.1",
            port=port,
            user="postgres",
            password=ephemeral_pg_password,
            database="postgres",
        )
        try:
            for name in db_names.values():
                await admin_conn.execute(f'CREATE DATABASE "{name}"')
        finally:
            await admin_conn.close()

        urls = {
            key: f"postgresql://postgres:{ephemeral_pg_password}@127.0.0.1:{port}/{name}"
            for key, name in db_names.items()
        }
        for url in urls.values():
            _assert_disposable_local(url, env={})

        # Synthetic identity constants (all RFC 2606 .invalid domains).
        owner_a_id = "11111111-1111-4111-8111-111111111101"
        owner_b_id = "22222222-2222-4222-8222-222222222202"
        user_c_id = "33333333-3333-4333-8333-333333333303"
        owner_a_email = "Alice.Ohio@rehearsal.invalid"
        owner_b_email = "bob.ohio@rehearsal.invalid"
        user_c_email = "unverified.ohio@rehearsal.invalid"
        owner_n_email = "new.owner@rehearsal.invalid"
        user_u2_email = "new.unverified@rehearsal.invalid"
        google_id_a = "google-sub-ohio-1001"
        google_id_b = "google-sub-ohio-1002"
        dummy_tokens = (
            "tok-ohio-a",
            "ref-ohio-a",
            "id-ohio-a",
            "tok-ohio-b",
            "ref-ohio-b",
            "id-ohio-b",
            "opaque-ohio-session-token",
            "opaque-ohio-verification-token",
            "synthetic-hmac-otp-marker",
            "synthetic-encrypted-placeholder",
        )

        # Generate real Better Auth 1.7.31 scrypt hash via repo's installed package.
        password_hash = str(
            _run_tsx_helper(
                helper_path,
                {"action": "hash_password", "password": ephemeral_user_password},
            )["hash"]
        )
        assert re.match(r"^[0-9a-f]{32}:[0-9a-f]{128}$", password_hash)

        # ------------------------------------------------------------------
        # Plane 1: Seed Ohio synthetic managed identities (neon_auth schema)
        # ------------------------------------------------------------------
        ohio_conn = await asyncpg.connect(urls["ohio_src"])
        try:
            async with ohio_conn.transaction():
                await ohio_conn.execute(
                    """
                    CREATE SCHEMA neon_auth;
                    CREATE TABLE neon_auth."user" (
                      "id" uuid PRIMARY KEY,
                      "name" text NOT NULL,
                      "email" text NOT NULL,
                      "emailVerified" boolean NOT NULL,
                      "image" text,
                      "createdAt" timestamptz NOT NULL,
                      "updatedAt" timestamptz NOT NULL,
                      "role" text NOT NULL DEFAULT 'user',
                      "banned" boolean NOT NULL DEFAULT false,
                      "banReason" text,
                      "banExpires" timestamptz
                    );
                    CREATE TABLE neon_auth."account" (
                      "id" uuid PRIMARY KEY,
                      "accountId" text NOT NULL,
                      "providerId" text NOT NULL,
                      "userId" uuid NOT NULL REFERENCES neon_auth."user"("id"),
                      "accessToken" text,
                      "refreshToken" text,
                      "idToken" text,
                      "accessTokenExpiresAt" timestamptz,
                      "refreshTokenExpiresAt" timestamptz,
                      "scope" text,
                      "password" text,
                      "createdAt" timestamptz NOT NULL,
                      "updatedAt" timestamptz NOT NULL
                    );
                    CREATE TABLE neon_auth."session" (
                      "id" uuid PRIMARY KEY,
                      "token" text NOT NULL,
                      "userId" uuid NOT NULL REFERENCES neon_auth."user"("id"),
                      "expiresAt" timestamptz NOT NULL
                    );
                    CREATE TABLE neon_auth."verification" (
                      "id" uuid PRIMARY KEY,
                      "identifier" text NOT NULL,
                      "value" text NOT NULL,
                      "expiresAt" timestamptz NOT NULL
                    );
                    CREATE TABLE neon_auth."jwks" (
                      "id" uuid PRIMARY KEY,
                      "publicKey" text NOT NULL,
                      "privateKey" text NOT NULL,
                      "createdAt" timestamptz NOT NULL
                    );
                    """
                )
                await ohio_conn.execute(
                    """
                    INSERT INTO neon_auth."user" (
                      "id","name","email","emailVerified","image","createdAt","updatedAt",
                      "role","banned","banReason","banExpires"
                    ) VALUES
                      ($1::uuid, 'Alice Ohio', $4, true, NULL, '2026-12-26T00:00:00Z'::timestamptz, '2026-12-26T00:00:00Z'::timestamptz, 'user', false, NULL, NULL),
                      ($2::uuid, 'Bob Ohio GoogleOnly', $5, true, NULL, '2026-12-26T00:00:00Z'::timestamptz, '2026-12-26T00:00:00Z'::timestamptz, 'user', false, NULL, NULL),
                      ($3::uuid, 'Charlie Unverified', $6, false, NULL, '2026-12-26T00:00:00Z'::timestamptz, '2026-12-26T00:00:00Z'::timestamptz, 'user', false, NULL, NULL)
                    """,
                    owner_a_id,
                    owner_b_id,
                    user_c_id,
                    owner_a_email,
                    owner_b_email,
                    user_c_email,
                )
                await ohio_conn.execute(
                    """
                    INSERT INTO neon_auth."account" (
                      "id","accountId","providerId","userId",
                      "accessToken","refreshToken","idToken","accessTokenExpiresAt","refreshTokenExpiresAt",
                      "scope","password","createdAt","updatedAt"
                    ) VALUES
                      ('aaaa1111-1111-4111-8111-111111111101'::uuid, $1::text, 'credential', $1::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $4, '2026-12-26T00:00:00Z'::timestamptz, '2026-12-26T00:00:00Z'::timestamptz),
                      ('aaaa1111-1111-4111-8111-111111111102'::uuid, $5::text, 'google', $1::uuid, 'tok-ohio-a', 'ref-ohio-a', 'id-ohio-a', '2026-12-26T01:00:00Z'::timestamptz, '2027-01-26T00:00:00Z'::timestamptz, 'openid email profile', NULL, '2026-12-26T00:00:00Z'::timestamptz, '2026-12-26T00:00:00Z'::timestamptz),
                      ('bbbb2222-2222-4222-8222-222222222202'::uuid, $6::text, 'google', $2::uuid, 'tok-ohio-b', 'ref-ohio-b', 'id-ohio-b', '2026-12-26T01:00:00Z'::timestamptz, '2027-01-26T00:00:00Z'::timestamptz, 'openid email profile', NULL, '2026-12-26T00:00:00Z'::timestamptz, '2026-12-26T00:00:00Z'::timestamptz),
                      ('cccc3333-3333-4333-8333-333333333301'::uuid, $3::text, 'credential', $3::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $4, '2026-12-26T00:00:00Z'::timestamptz, '2026-12-26T00:00:00Z'::timestamptz)
                    """,
                    owner_a_id,
                    owner_b_id,
                    user_c_id,
                    password_hash,
                    google_id_a,
                    google_id_b,
                )
                await ohio_conn.execute(
                    """
                    INSERT INTO neon_auth."session" ("id","token","userId","expiresAt")
                    VALUES ('dddd1111-1111-4111-8111-111111111101'::uuid, 'opaque-ohio-session-token', $1::uuid, '2027-01-01T00:00:00Z'::timestamptz)
                    """,
                    owner_a_id,
                )
                await ohio_conn.execute(
                    """
                    INSERT INTO neon_auth."verification" ("id","identifier","value","expiresAt")
                    VALUES ('eeee1111-1111-4111-8111-111111111101'::uuid, $1, 'opaque-ohio-verification-token', '2027-01-01T00:00:00Z'::timestamptz)
                    """,
                    user_c_email,
                )
                await ohio_conn.execute(
                    """
                    INSERT INTO neon_auth."jwks" ("id","publicKey","privateKey","createdAt")
                    VALUES ('ffff1111-1111-4111-8111-111111111101'::uuid, '{"kty":"OKP","crv":"Ed25519","x":"synthetic-placeholder"}', 'synthetic-encrypted-placeholder', '2026-12-26T00:00:00Z'::timestamptz)
                    """
                )
        finally:
            await ohio_conn.close()

        # ------------------------------------------------------------------
        # Plane 2: Seed self-hosted Better Auth 1.7.31 DB (migrated + NEW)
        # ------------------------------------------------------------------
        self_before = _run_tsx_helper(
            helper_path,
            {
                "action": "seed_self_hosted",
                "authDbUrl": urls["self_src"],
                "secret": ephemeral_auth_secret,
                "origin": local_origin,
                "password": ephemeral_user_password,
                "passwordHash": password_hash,
                "ownerAId": owner_a_id,
                "ownerBId": owner_b_id,
                "userCId": user_c_id,
                "ownerAEmail": owner_a_email,
                "ownerBEmail": owner_b_email,
                "userCEmail": user_c_email,
                "ownerNEmail": owner_n_email,
                "userU2Email": user_u2_email,
                "googleIdA": google_id_a,
                "googleIdB": google_id_b,
            },
        )
        owner_n_id: str = self_before["ownerNId"]
        user_u2_id: str = self_before["userU2Id"]
        assert owner_n_id and owner_n_id not in {owner_a_id, owner_b_id, user_c_id, RESERVED_DEMO_OWNER_ID}
        assert user_u2_id and user_u2_id not in {owner_a_id, owner_b_id, user_c_id, owner_n_id}
        assert self_before["ownerA"]["signInStatus"] == 200
        assert self_before["ownerA"]["getSessionStatus"] == 200
        assert self_before["ownerA"]["sessionUserId"] == owner_a_id
        assert self_before["ownerN"]["signInStatus"] == 200
        assert self_before["ownerN"]["getSessionStatus"] == 200
        assert self_before["ownerN"]["sessionUserId"] == owner_n_id
        assert self_before["wrongPwdStatus"] == 401
        assert self_before["userCStatus"] == 403
        assert self_before["userU2Status"] == 403
        assert self_before["jwksStatus"] == 200
        jwks_before: dict[str, Any] = self_before["jwks"]
        _assert_public_jwks(jwks_before)
        jwt_a_before: str = self_before["ownerA"]["jwt"]
        jwt_n_before: str = self_before["ownerN"]["jwt"]
        cookie_a_before: str = self_before["ownerA"]["cookieHeader"]
        cookie_n_before: str = self_before["ownerN"]["cookieHeader"]
        assert jwt_a_before and jwt_n_before and cookie_a_before and cookie_n_before

        # ------------------------------------------------------------------
        # Plane 3: Seed Singapore app DB migrated to Alembic head 20261221_0009
        # ------------------------------------------------------------------
        alembic_up = subprocess.run(
            [sys.executable, "-m", "alembic", "upgrade", "head"],
            cwd=str(_BACKEND_DIR),
            env=_clean_subprocess_env({"DATABASE_URL": urls["app_src"]}),
            text=True,
            capture_output=True,
            check=False,
            timeout=60,
        )
        assert alembic_up.returncode == 0, f"alembic upgrade head failed: {alembic_up.stderr}"

        demo_ws_id = UUID(DEMO_WORKSPACE_ID)
        ws_a1 = UUID("aaaaaaaa-1111-4000-8000-000000000001")
        ws_a2 = UUID("aaaaaaaa-1111-4000-8000-000000000002")
        ws_b1 = UUID("bbbbbbbb-2222-4000-8000-000000000001")
        ws_n1 = UUID("44444444-4444-4000-8000-000000000001")
        obj_shared = UUID("aaaaaaaa-0000-4000-8000-000000000001")
        obj_unique = UUID("aaaaaaaa-0000-4000-8000-000000000002")
        src_demo = UUID("00000000-9999-4000-8000-000000000101")
        src_a_syl = UUID("aaaaaaaa-1111-4000-8000-000000000101")
        src_a_notes = UUID("aaaaaaaa-1111-4000-8000-000000000102")
        src_b_notes = UUID("bbbbbbbb-2222-4000-8000-000000000101")
        src_n_notes = UUID("44444444-4444-4000-8000-000000000101")
        chunk_demo = UUID("00000000-9999-4000-8000-000000000201")
        chunk_a = UUID("aaaaaaaa-1111-4000-8000-000000000201")
        chunk_b = UUID("bbbbbbbb-2222-4000-8000-000000000201")
        chunk_n = UUID("44444444-4444-4000-8000-000000000201")
        conv_a = UUID("aaaaaaaa-1111-4000-8000-000000000301")
        conv_b = UUID("bbbbbbbb-2222-4000-8000-000000000301")
        conv_n = UUID("44444444-4444-4000-8000-000000000301")
        audit_demo = UUID("00000000-9999-4000-8000-000000000501")
        audit_a = UUID("aaaaaaaa-1111-4000-8000-000000000501")
        audit_n = UUID("44444444-4444-4000-8000-000000000501")
        ticket_a = UUID("aaaaaaaa-1111-4000-8000-000000000601")

        app_conn = await asyncpg.connect(urls["app_src"])
        try:
            async with app_conn.transaction():
                await app_conn.execute(
                    """
                    INSERT INTO pdf_transfer_usage (month_utc, reserved_bytes)
                    VALUES (202612, 1048576)
                    """
                )
                await app_conn.execute(
                    """
                    INSERT INTO stored_objects (id, sha256, object_key, size_bytes, ref_count, state)
                    VALUES
                      ($1, repeat('f', 64), 'rehearsal/shared.pdf', 2048, 4, 'ready'),
                      ($2, repeat('e', 64), 'rehearsal/alice-syllabus.pdf', 4096, 1, 'ready')
                    """,
                    obj_shared,
                    obj_unique,
                )
                await app_conn.execute(
                    """
                    INSERT INTO workspaces (id, owner_id, name, is_demo) VALUES
                      ($1, $2, 'Demo Workspace (Synthetic)', true),
                      ($3, $4, 'Alice OS Notes', false),
                      ($5, $4, 'Alice DBMS Lab', false),
                      ($6, $7, 'Bob Networks', false),
                      ($8, $9, 'New Owner Algorithms', false)
                    """,
                    demo_ws_id,
                    RESERVED_DEMO_OWNER_ID,
                    ws_a1,
                    owner_a_id,
                    ws_a2,
                    ws_b1,
                    owner_b_id,
                    ws_n1,
                    owner_n_id,
                )
                await app_conn.execute(
                    """
                    INSERT INTO source_documents (
                      id, workspace_id, owner_id, stored_object_id, filename, doc_type,
                      status, ingestion_attempt, total_pages, processed_pages, extraction_summary
                    ) VALUES
                      ($1, $6, $10, $14, 'demo-guide.pdf', 'syllabus', 'ready', 1, 2, 2, $16::jsonb),
                      ($2, $7, $11, $15, 'os-syllabus.pdf', 'syllabus', 'ready', 1, 4, 4, $17::jsonb),
                      ($3, $7, $11, $14, 'os-notes.pdf', 'notes', 'ready', 2, 8, 8, $18::jsonb),
                      ($4, $8, $12, $14, 'cn-notes.pdf', 'notes', 'ready', 1, 6, 6, $19::jsonb),
                      ($5, $9, $13, $14, 'algo-syllabus.pdf', 'syllabus', 'ready', 1, 5, 5, $20::jsonb)
                    """,
                    src_demo,
                    src_a_syl,
                    src_a_notes,
                    src_b_notes,
                    src_n_notes,
                    demo_ws_id,
                    ws_a1,
                    ws_b1,
                    ws_n1,
                    RESERVED_DEMO_OWNER_ID,
                    owner_a_id,
                    owner_b_id,
                    owner_n_id,
                    obj_shared,
                    obj_unique,
                    json.dumps({"embedded_pages": 2, "ocr_pages": 0, "indexed_pages": 2}),
                    json.dumps({"embedded_pages": 4, "ocr_pages": 0, "indexed_pages": 4}),
                    json.dumps({"embedded_pages": 6, "ocr_pages": 2, "indexed_pages": 8, "progressive": True, "indexed_pages_verified": True}),
                    json.dumps({"embedded_pages": 6, "ocr_pages": 0, "indexed_pages": 6}),
                    json.dumps({"embedded_pages": 5, "ocr_pages": 0, "indexed_pages": 5}),
                )
                await app_conn.execute(
                    """
                    INSERT INTO chunks (
                      id, workspace_id, source_id, owner_id, ordinal, text,
                      section_heading, content_type, page_start, page_end,
                      page_segments_json, extraction_method, embedding, gemini_embedding, content_sha256
                    ) VALUES
                      ($1, $5, $9, $13, 0, 'Demo overview of coursework retrieval.', 'Overview', 'text', 1, 1, $17::jsonb, 'embedded', array_fill(0.05::float8, ARRAY[768])::vector, NULL, repeat('0', 64)),
                      ($2, $6, $10, $14, 0, 'Coffman deadlock mutual exclusion and circular wait conditions.', 'Deadlocks', 'mixed', 2, 3, $18::jsonb, 'ocr', array_fill(0.01::float8, ARRAY[768])::vector, array_fill(0.03::float8, ARRAY[768])::vector, repeat('a', 64)),
                      ($3, $7, $11, $15, 0, 'TCP slow start congestion window protocol dynamics.', 'Congestion Control', 'text', 1, 1, $19::jsonb, 'embedded', array_fill(0.02::float8, ARRAY[768])::vector, NULL, repeat('b', 64)),
                      ($4, $8, $12, $16, 0, 'Dijkstra shortest path greedy priority queue analysis.', 'Shortest Paths', 'formula', 1, 2, $20::jsonb, 'embedded', array_fill(0.04::float8, ARRAY[768])::vector, NULL, repeat('c', 64))
                    """,
                    chunk_demo,
                    chunk_a,
                    chunk_b,
                    chunk_n,
                    demo_ws_id,
                    ws_a1,
                    ws_b1,
                    ws_n1,
                    src_demo,
                    src_a_notes,
                    src_b_notes,
                    src_n_notes,
                    RESERVED_DEMO_OWNER_ID,
                    owner_a_id,
                    owner_b_id,
                    owner_n_id,
                    json.dumps([{"page_number": 1, "text": "Demo overview", "extraction_method": "embedded"}]),
                    json.dumps([{"page_number": 2, "text": "Coffman deadlock", "extraction_method": "ocr"}]),
                    json.dumps([{"page_number": 1, "text": "TCP slow start", "extraction_method": "embedded"}]),
                    json.dumps([{"page_number": 1, "text": "Dijkstra shortest path", "extraction_method": "embedded"}]),
                )
                await app_conn.execute(
                    """
                    INSERT INTO conversations (id, workspace_id, owner_id, title) VALUES
                      ($1, $4, $7, 'Midterm OS Prep'),
                      ($2, $5, $8, 'Networks Viva'),
                      ($3, $6, $9, 'Algorithms Review')
                    """,
                    conv_a,
                    conv_b,
                    conv_n,
                    ws_a1,
                    ws_b1,
                    ws_n1,
                    owner_a_id,
                    owner_b_id,
                    owner_n_id,
                )
                await app_conn.execute(
                    """
                    INSERT INTO messages (
                      id, conversation_id, workspace_id, owner_id, role, content,
                      citations_json, retrieval_trace_json, abstained, grounding_mode,
                      web_citations_json, original_question, rewritten_question
                    ) VALUES
                      ('aaaaaaaa-1111-4000-8000-000000000401'::uuid, $1, $4, $7, 'user', 'Explain Coffman deadlock conditions.', '[]'::jsonb, '[]'::jsonb, false, 'sources', '[]'::jsonb, NULL, NULL),
                      ('aaaaaaaa-1111-4000-8000-000000000402'::uuid, $1, $4, $7, 'assistant', 'Deadlocks require mutual exclusion and circular wait.', $10::jsonb, $11::jsonb, false, 'sources', '[]'::jsonb, 'Explain deadlocks', 'Coffman deadlock conditions'),
                      ('bbbbbbbb-2222-4000-8000-000000000401'::uuid, $2, $5, $8, 'user', 'Explain TCP slow start.', '[]'::jsonb, '[]'::jsonb, false, 'sources', '[]'::jsonb, NULL, NULL),
                      ('44444444-4444-4000-8000-000000000401'::uuid, $3, $6, $9, 'user', 'Is quantum annealing covered?', '[]'::jsonb, '[]'::jsonb, false, 'sources', '[]'::jsonb, NULL, NULL),
                      ('44444444-4444-4000-8000-000000000402'::uuid, $3, $6, $9, 'assistant', 'Insufficient evidence in selected sources.', '[]'::jsonb, '[]'::jsonb, true, 'abstained', '[]'::jsonb, 'Is quantum annealing covered?', 'quantum annealing')
                    """,
                    conv_a,
                    conv_b,
                    conv_n,
                    ws_a1,
                    ws_b1,
                    ws_n1,
                    owner_a_id,
                    owner_b_id,
                    owner_n_id,
                    json.dumps(
                        [
                            {
                                "chunk_id": str(chunk_a),
                                "source_id": str(src_a_notes),
                                "source_name": "os-notes.pdf",
                                "page_start": 2,
                                "page_end": 3,
                                "excerpt": "Coffman deadlock mutual exclusion",
                                "extraction_method": "ocr",
                            }
                        ]
                    ),
                    json.dumps(
                        [
                            {
                                "chunk_id": str(chunk_a),
                                "source_name": "os-notes.pdf",
                                "page_start": 2,
                                "dense_rank": 1,
                                "lexical_rank": 1,
                                "rrf_score": 0.0327,
                                "extraction_method": "ocr",
                            }
                        ]
                    ),
                )
                await app_conn.execute(
                    """
                    INSERT INTO curriculum_audits (
                      id, workspace_id, owner_id, syllabus_source_id, comparison_source_ids,
                      algorithm_version, status, result_json
                    ) VALUES
                      ($1, $4, $7, $10, ARRAY[]::uuid[], 'v1-demo', 'ready', $13::jsonb),
                      ($2, $5, $8, $11, ARRAY[$14]::uuid[], 'v1-rehearsal', 'ready', $15::jsonb),
                      ($3, $6, $9, $12, ARRAY[]::uuid[], 'v1-rehearsal', 'processing', '{}'::jsonb)
                    """,
                    audit_demo,
                    audit_a,
                    audit_n,
                    demo_ws_id,
                    ws_a1,
                    ws_n1,
                    RESERVED_DEMO_OWNER_ID,
                    owner_a_id,
                    owner_n_id,
                    src_demo,
                    src_a_syl,
                    src_n_notes,
                    json.dumps({"topics": [{"module": "Intro", "topic": "Setup", "status": "missing", "coverage_score": 0.0, "citations": []}]}),
                    src_a_notes,
                    json.dumps({"topics": [{"module": "Module 1", "topic": "Deadlocks", "status": "covered", "coverage_score": 0.92, "citations": []}]}),
                )
                await app_conn.execute(
                    """
                    INSERT INTO enrichment_jobs (source_id, attempt, lease, due, failures, complete)
                    VALUES ($1, 2, 'aaaaaaaa-1111-4000-8000-000000000701'::uuid, '2026-12-26T02:00:00Z'::timestamptz, 1, false)
                    """,
                    src_a_notes,
                )
                await app_conn.execute(
                    """
                    INSERT INTO upload_tickets (
                      id, workspace_id, owner_id, size_bytes, digest, reuse, claimed,
                      direct_key, wire_size, parts, created_at, expires
                    ) VALUES (
                      $1, $2, $3, 524288, repeat('d', 64), false, false,
                      'uploads/rehearsal/ticket-a.pdf', 262144, 4,
                      '2026-12-26T00:00:00Z'::timestamptz, '2026-12-26T00:30:00Z'::timestamptz
                    )
                    """,
                    ticket_a,
                    ws_a1,
                    owner_a_id,
                )
        finally:
            await app_conn.close()

        # Capture pre-backup FastAPI ownership snapshots against source app DB.
        src_clean_url, src_connect_args = normalize_asyncpg_url(urls["app_src"])
        src_app_engine = create_async_engine(src_clean_url, connect_args=src_connect_args)
        src_store = PostgresPhase1Store(
            async_sessionmaker(src_app_engine, expire_on_commit=False, autoflush=False)
        )
        src_fastapi = _make_app(
            store=src_store,
            issuer=local_origin,
            audience=local_origin,
            jwks=jwks_before,
        )

        async def snapshot_user_view(app, token: str, ws_id: UUID, conv_id: UUID) -> dict[str, Any]:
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

        before_a = await snapshot_user_view(src_fastapi, jwt_a_before, ws_a1, conv_a)
        before_n = await snapshot_user_view(src_fastapi, jwt_n_before, ws_n1, conv_n)
        async with AsyncClient(transport=ASGITransport(app=src_fastapi), base_url="http://test") as client:
            demo_audits_before_res = await client.get(
                f"/api/workspaces/{DEMO_WORKSPACE_ID}/curriculum-audits"
            )
            assert demo_audits_before_res.status_code == 200
            demo_audits_before = sorted(item["id"] for item in demo_audits_before_res.json()["items"])
            assert str(audit_demo) in demo_audits_before

        # ------------------------------------------------------------------
        # Step A: pg_dump --format=custom + SHA-256 manifests for all 3 DBs
        # ------------------------------------------------------------------
        dumps: dict[str, tuple[Path, Path, str]] = {}
        for label, src_key in (("ohio", "ohio_src"), ("self_hosted", "self_src"), ("app", "app_src")):
            dump_path = backup_dir / f"{label}.dump"
            manifest_path, digest = _dump_custom_archive(
                pg_bin=pg_bin,
                pgpass_path=pgpass_path,
                port=port,
                db_url=urls[src_key],
                dump_path=dump_path,
            )
            dumps[label] = (dump_path, manifest_path, digest)

        # Verify corrupted archive copy is rejected before pg_restore runs.
        corrupt_copy = backup_dir / "ohio_corrupt.dump"
        corrupt_bytes = bytearray(dumps["ohio"][0].read_bytes())
        corrupt_bytes[len(corrupt_bytes) // 2] ^= 0x01
        corrupt_copy.write_bytes(bytes(corrupt_bytes))
        os.chmod(corrupt_copy, 0o600)
        corrupt_manifest = backup_dir / "ohio_corrupt.dump.sha256"
        _write_private_file(corrupt_manifest, f"{dumps['ohio'][2]}  {corrupt_copy.name}\n")
        with pytest.raises(ValueError, match="checksum mismatch"):
            _restore_custom_archive(
                pg_bin=pg_bin,
                pgpass_path=pgpass_path,
                port=port,
                target_db_url=urls["ohio_dst"],
                dump_path=corrupt_copy,
                manifest_path=corrupt_manifest,
            )
        corrupt_copy.unlink(missing_ok=True)
        corrupt_manifest.unlink(missing_ok=True)

        # ------------------------------------------------------------------
        # Step B: Verify SHA-256 and pg_restore all 3 into fresh empty DBs
        # ------------------------------------------------------------------
        verified_shas = {
            "ohio": _restore_custom_archive(
                pg_bin=pg_bin,
                pgpass_path=pgpass_path,
                port=port,
                target_db_url=urls["ohio_dst"],
                dump_path=dumps["ohio"][0],
                manifest_path=dumps["ohio"][1],
            ),
            "self_hosted": _restore_custom_archive(
                pg_bin=pg_bin,
                pgpass_path=pgpass_path,
                port=port,
                target_db_url=urls["self_dst"],
                dump_path=dumps["self_hosted"][0],
                manifest_path=dumps["self_hosted"][1],
            ),
            "app": _restore_custom_archive(
                pg_bin=pg_bin,
                pgpass_path=pgpass_path,
                port=port,
                target_db_url=urls["app_dst"],
                dump_path=dumps["app"][0],
                manifest_path=dumps["app"][1],
            ),
        }
        assert verified_shas == {k: v[2] for k, v in dumps.items()}

        # ------------------------------------------------------------------
        # Step C: Complete schema + complete row-for-row data equality checks
        # ------------------------------------------------------------------
        ohio_schema, ohio_data = await _compare_databases(urls["ohio_src"], urls["ohio_dst"])
        assert {t.split(".")[1] for t in ohio_data if t.startswith("neon_auth.")} == _EXPECTED_OHIO_TABLES
        assert all(ohio_data[f"neon_auth.{t}"]["row_count"] >= 1 for t in _EXPECTED_OHIO_TABLES)
        assert ohio_data['neon_auth.user']["row_count"] == 3
        assert ohio_data['neon_auth.account']["row_count"] == 4

        self_schema, self_data = await _compare_databases(urls["self_src"], urls["self_dst"])
        assert {t.split(".")[1] for t in self_data if t.startswith("public.")} == _EXPECTED_BETTER_AUTH_TABLES
        assert all(self_data[f"public.{t}"]["row_count"] >= 1 for t in _EXPECTED_BETTER_AUTH_TABLES)
        assert self_data["public.user"]["row_count"] == 5
        assert self_data["public.account"]["row_count"] == 6
        assert self_data["public.jwks"]["row_count"] == 1

        app_schema, app_data = await _compare_databases(urls["app_src"], urls["app_dst"])
        assert {t.split(".")[1] for t in app_data if t.startswith("public.")} == _EXPECTED_APP_TABLES
        assert all(app_data[f"public.{t}"]["row_count"] >= 1 for t in _EXPECTED_APP_TABLES)
        ext_names = {row[0] for row in app_schema["extensions"]}
        assert {"pgcrypto", "vector"}.issubset(ext_names)
        index_names = {row[2] for row in app_schema["indexes"]}
        assert {
            "ix_chunks_search_tsv",
            "ix_chunks_embedding_hnsw",
            "enrichment_due",
            "ix_ticket_direct_key",
        }.issubset(index_names)
        assert app_data["public.alembic_version"]["rows"] == [(_EXPECTED_ALEMBIC_HEAD,)]

        # Run `alembic current` against the restored Singapore app DB.
        alembic_cur = subprocess.run(
            [sys.executable, "-m", "alembic", "current"],
            cwd=str(_BACKEND_DIR),
            env=_clean_subprocess_env({"DATABASE_URL": urls["app_dst"]}),
            text=True,
            capture_output=True,
            check=False,
            timeout=60,
        )
        assert alembic_cur.returncode == 0, f"alembic current failed: {alembic_cur.stderr}"
        assert f"{_EXPECTED_ALEMBIC_HEAD} (head)" in alembic_cur.stdout

        # Verify pgvector cosine similarity and tsvector lexical search on restored app DB.
        dst_app_check = await asyncpg.connect(urls["app_dst"])
        try:
            vec_hit = await dst_app_check.fetchrow(
                """
                SELECT id, owner_id, (embedding <=> array_fill(0.01::float8, ARRAY[768])::vector) AS dist
                FROM chunks
                WHERE workspace_id = $1 AND owner_id = $2
                ORDER BY embedding <=> array_fill(0.01::float8, ARRAY[768])::vector
                LIMIT 1
                """,
                ws_a1,
                owner_a_id,
            )
            assert vec_hit is not None and vec_hit["id"] == chunk_a and vec_hit["dist"] == 0.0

            lex_hit = await dst_app_check.fetchrow(
                """
                SELECT id, owner_id
                FROM chunks
                WHERE workspace_id = $1 AND owner_id = $2
                  AND search_tsv @@ plainto_tsquery('english', 'Coffman deadlock')
                LIMIT 1
                """,
                ws_a1,
                owner_a_id,
            )
            assert lex_hit is not None and lex_hit["id"] == chunk_a
        finally:
            await dst_app_check.close()

        # ------------------------------------------------------------------
        # Step D: Prove restored Better Auth sign-in, session resume & JWKS
        # ------------------------------------------------------------------
        self_after = _run_tsx_helper(
            helper_path,
            {
                "action": "verify_restored_self_hosted",
                "authDbUrl": urls["self_dst"],
                "secret": ephemeral_auth_secret,
                "origin": local_origin,
                "password": ephemeral_user_password,
                "ownerAEmail": owner_a_email,
                "userCEmail": user_c_email,
                "ownerNEmail": owner_n_email,
                "userU2Email": user_u2_email,
                "cookieA": cookie_a_before,
                "cookieN": cookie_n_before,
            },
        )
        assert self_after["jwksStatus"] == 200
        _assert_public_jwks(self_after["jwks"])
        # Exact same public JWKS proves encrypted jwks.privateKey decrypted cleanly after restore.
        assert self_after["jwks"] == jwks_before
        # Pre-backup session cookies still authenticate on restored DB.
        assert self_after["resumedA"]["status"] == 200
        assert self_after["resumedA"]["userId"] == owner_a_id
        assert self_after["resumedN"]["status"] == 200
        assert self_after["resumedN"]["userId"] == owner_n_id
        # Fresh sign-ins on restored DB succeed for migrated Owner A AND new Owner N.
        assert self_after["freshA"]["signInStatus"] == 200
        assert self_after["freshA"]["userId"] == owner_a_id
        assert self_after["freshA"]["getSessionStatus"] == 200
        assert self_after["freshA"]["sessionUserId"] == owner_a_id
        assert self_after["freshN"]["signInStatus"] == 200
        assert self_after["freshN"]["userId"] == owner_n_id
        assert self_after["freshN"]["getSessionStatus"] == 200
        assert self_after["freshN"]["sessionUserId"] == owner_n_id
        # Negative sign-in controls still hold on restored DB.
        assert self_after["wrongPwdStatus"] == 401
        assert self_after["userCStatus"] == 403
        assert self_after["userU2Status"] == 403

        jwt_a_after: str = self_after["freshA"]["jwt"]
        jwt_n_after: str = self_after["freshN"]["jwt"]
        assert jwt_a_after and jwt_n_after

        # Verify restored Google-only Owner B account row & token stripping.
        dst_self_conn = await asyncpg.connect(urls["self_dst"])
        try:
            google_rows = await dst_self_conn.fetch(
                """
                SELECT "userId", "accountId", "password", "accessToken", "refreshToken", "idToken"
                FROM public."account"
                WHERE "providerId" = 'google'
                ORDER BY "accountId"
                """
            )
            assert len(google_rows) == 2
            g_map = {r["userId"]: r for r in google_rows}
            assert g_map[owner_a_id]["accountId"] == google_id_a
            assert g_map[owner_b_id]["accountId"] == google_id_b
            for row in google_rows:
                assert row["password"] is None
                assert row["accessToken"] is None
                assert row["refreshToken"] is None
                assert row["idToken"] is None
        finally:
            await dst_self_conn.close()

        # ------------------------------------------------------------------
        # Step E: Prove restored ownership & isolation through real FastAPI
        # ------------------------------------------------------------------
        dst_clean_url, dst_connect_args = normalize_asyncpg_url(urls["app_dst"])
        dst_app_engine = create_async_engine(dst_clean_url, connect_args=dst_connect_args)
        dst_store = PostgresPhase1Store(
            async_sessionmaker(dst_app_engine, expire_on_commit=False, autoflush=False)
        )
        dst_fastapi = _make_app(
            store=dst_store,
            issuer=local_origin,
            audience=local_origin,
            jwks=self_after["jwks"],
        )

        after_a = await snapshot_user_view(dst_fastapi, jwt_a_after, ws_a1, conv_a)
        after_n = await snapshot_user_view(dst_fastapi, jwt_n_after, ws_n1, conv_n)
        assert before_a == after_a
        assert before_n == after_n
        assert after_a["workspace_ids"] == sorted([str(ws_a1), str(ws_a2)])
        assert after_a["source_ids"] == sorted([str(src_a_syl), str(src_a_notes)])
        assert after_a["audit_ids"] == [str(audit_a)]
        assert after_n["workspace_ids"] == [str(ws_n1)]
        assert after_n["source_ids"] == [str(src_n_notes)]
        assert after_n["audit_ids"] == [str(audit_n)]

        async with AsyncClient(transport=ASGITransport(app=dst_fastapi), base_url="http://test") as client:
            hdr_a = {"Authorization": f"Bearer {jwt_a_after}"}
            hdr_n = {"Authorization": f"Bearer {jwt_n_after}"}
            # Cross-owner isolation (A vs B vs N) returns 404.
            assert (await client.get(f"/api/workspaces/{ws_b1}", headers=hdr_a)).status_code == 404
            assert (await client.get(f"/api/workspaces/{ws_n1}", headers=hdr_a)).status_code == 404
            assert (await client.get(f"/api/workspaces/{ws_a1}", headers=hdr_n)).status_code == 404
            assert (await client.get(f"/api/workspaces/{ws_b1}", headers=hdr_n)).status_code == 404
            assert (await client.get(f"/api/workspaces/{ws_a1}/curriculum-audit/{audit_a}", headers=hdr_n)).status_code == 404
            assert (await client.get(f"/api/workspaces/{ws_b1}/conversations/{conv_b}/messages", headers=hdr_n)).status_code == 404
            # Demo read-only access + mutation block.
            assert (await client.get(f"/api/workspaces/{DEMO_WORKSPACE_ID}")).status_code == 200
            demo_audits = await client.get(f"/api/workspaces/{DEMO_WORKSPACE_ID}/curriculum-audits")
            assert demo_audits.status_code == 200
            demo_audits_after = sorted(item["id"] for item in demo_audits.json()["items"])
            assert demo_audits_after == demo_audits_before
            assert str(audit_demo) in demo_audits_after
            assert (
                await client.patch(
                    f"/api/workspaces/{DEMO_WORKSPACE_ID}",
                    headers=hdr_a,
                    json={"name": "Blocked"},
                )
            ).status_code == 403

        # Wrong audience and reserved __demo__ subject rejected against restored JWKS.
        wrong_aud_app = _make_app(
            store=dst_store,
            issuer=local_origin,
            audience="https://wrong-aud.rehearsal.invalid",
            jwks=self_after["jwks"],
        )
        async with AsyncClient(transport=ASGITransport(app=wrong_aud_app), base_url="http://test") as wc:
            assert (
                await wc.get("/api/auth/session", headers={"Authorization": f"Bearer {jwt_a_after}"})
            ).status_code == 401

        demo_sub_priv = ed25519.Ed25519PrivateKey.generate()
        demo_sub_jwk = json.loads(OKPAlgorithm.to_jwk(demo_sub_priv.public_key()))
        demo_sub_jwk["kid"] = "demo-sub-br"
        demo_sub_jwk["use"] = "sig"
        demo_sub_app = _make_app(
            store=dst_store,
            issuer=local_origin,
            audience=local_origin,
            jwks={"keys": [demo_sub_jwk]},
        )
        demo_sub_tok = _sign_jwt(
            demo_sub_priv,
            kid="demo-sub-br",
            sub=RESERVED_DEMO_OWNER_ID,
            iss=local_origin,
            aud=local_origin,
        )
        async with AsyncClient(transport=ASGITransport(app=demo_sub_app), base_url="http://test") as dc:
            res = await dc.get("/api/auth/session", headers={"Authorization": f"Bearer {demo_sub_tok}"})
            assert res.status_code == 401
            assert res.json()["error"]["code"] == "INVALID_AUTH_SUBJECT"

        # ------------------------------------------------------------------
        # Step F: Repository CLI read-only audit & dry-run on restored DBs
        # ------------------------------------------------------------------
        ohio_audit = _run_tsx_cli(
            [
                "--mode",
                "audit",
                "--source-schema",
                "neon_auth",
                "--report-path",
                str(ohio_audit_report_path),
            ],
            env_extra={"SOURCE_DATABASE_URL": urls["ohio_dst"]},
        )
        assert ohio_audit.returncode == 0, f"restored Ohio audit failed: {ohio_audit.stderr}"
        ohio_report = json.loads(ohio_audit_report_path.read_text(encoding="utf-8"))
        assert ohio_report["summary"]["blockingErrorCount"] == 0
        assert ohio_report["summary"]["sourceUserCount"] == 3
        assert ohio_report["summary"]["sourceAccountCount"] == 4
        assert ohio_report["summary"]["unverifiedUserCount"] == 1
        assert ohio_report["summary"]["oauthTokensStrippedCount"] == 2
        assert ohio_report["summary"]["providerCounts"] == {"credential": 2, "google": 2}

        cross_dry = _run_tsx_cli(
            [
                "--mode",
                "dry-run",
                "--source-schema",
                "neon_auth",
                "--report-path",
                str(cross_dry_run_report_path),
            ],
            env_extra={
                "SOURCE_DATABASE_URL": urls["ohio_dst"],
                "TARGET_AUTH_DATABASE_URL": urls["self_dst"],
                "APP_DATABASE_URL": urls["app_dst"],
            },
        )
        # Expected rc=1 strictly because Owner N is a NEW post-cutover self-hosted identity
        # absent from Ohio neon_auth (ORPHAN_APP_OWNER drift check works on restored DBs).
        assert cross_dry.returncode == 1, f"expected post-cutover Owner N drift flag, got rc={cross_dry.returncode}"
        cross_report = json.loads(cross_dry_run_report_path.read_text(encoding="utf-8"))
        owner_n_fp = hashlib.sha256(owner_n_id.encode("utf-8")).hexdigest()[:12]
        assert cross_report["dryRunDiff"]["usersToInsert"] == 0
        assert cross_report["dryRunDiff"]["usersUnchanged"] == 3
        assert cross_report["dryRunDiff"]["accountsToInsert"] == 0
        assert cross_report["dryRunDiff"]["accountsUnchanged"] == 4
        assert cross_report["dryRunDiff"]["conflicts"] == []
        assert cross_report["appOwnerAudit"]["demoWorkspaceCount"] == 1
        assert cross_report["appOwnerAudit"]["invalidDemoWorkspaceCount"] == 0
        assert cross_report["appOwnerAudit"]["nonDemoReservedSubjectCount"] == 0
        assert cross_report["appOwnerAudit"]["nonDemoOwnerCount"] == 3
        assert cross_report["appOwnerAudit"]["orphanOwnerCount"] == 1
        assert cross_report["appOwnerAudit"]["orphanOwnerFingerprints"] == [owner_n_fp]
        assert cross_report["appOwnerAudit"]["storedObjectRefCountMismatches"] == 0
        assert all(
            col_type == "text"
            for col_type in cross_report["appOwnerAudit"]["ownerIdColumnTypes"].values()
        )
        assert [e["code"] for e in cross_report["blockingErrors"]] == ["ORPHAN_APP_OWNER"]

        # ------------------------------------------------------------------
        # Step G: Sanitized summary & anti-leak check across reports & stdout
        # ------------------------------------------------------------------
        forbidden_values = [
            ephemeral_pg_password,
            ephemeral_auth_secret,
            ephemeral_user_password,
            password_hash,
            *urls.values(),
            *dummy_tokens,
            owner_a_id,
            owner_b_id,
            user_c_id,
            owner_n_id,
            user_u2_id,
            owner_a_email,
            owner_b_email,
            user_c_email,
            owner_n_email,
            user_u2_email,
            google_id_a,
            google_id_b,
            jwt_a_before,
            jwt_n_before,
            jwt_a_after,
            jwt_n_after,
            cookie_a_before,
            cookie_n_before,
        ]
        _assert_no_forbidden_substrings(
            ohio_audit_report_path.read_text(encoding="utf-8"),
            forbidden_values,
            label="ohio_audit_report",
        )
        _assert_no_forbidden_substrings(
            cross_dry_run_report_path.read_text(encoding="utf-8"),
            forbidden_values,
            label="cross_dry_run_report",
        )
        _assert_no_forbidden_substrings(
            ohio_audit.stdout + ohio_audit.stderr + cross_dry.stdout + cross_dry.stderr,
            forbidden_values,
            label="cli_output",
        )
        for label, (dump_path, manifest_path, _) in dumps.items():
            _assert_no_forbidden_substrings(
                manifest_path.read_text(encoding="utf-8"),
                forbidden_values,
                label=f"{label}_manifest",
            )
            assert stat.S_IMODE(dump_path.stat().st_mode) == 0o600
            assert stat.S_IMODE(manifest_path.stat().st_mode) == 0o600

        summary = {
            "status": "PASS",
            "alembic_head_restored": _EXPECTED_ALEMBIC_HEAD,
            "sha256_verified": {k: f"{v[:12]}..." for k, v in verified_shas.items()},
            "tampered_archive_rejected": True,
            "schema_equal": {"ohio": True, "self_hosted": True, "app": True},
            "table_counts": {
                "ohio": len(ohio_data),
                "self_hosted": len(self_data),
                "app": len(app_data),
            },
            "row_counts": {
                "ohio": {k: v["row_count"] for k, v in sorted(ohio_data.items())},
                "self_hosted": {k: v["row_count"] for k, v in sorted(self_data.items())},
                "app": {k: v["row_count"] for k, v in sorted(app_data.items())},
            },
            "restored_extensions": sorted(ext_names),
            "restored_vector_and_lexical_hits": True,
            "restored_jwks_exact_match": True,
            "restored_session_resume_passed": ["owner_a", "owner_n"],
            "restored_fresh_signin_passed": ["owner_a", "owner_n"],
            "restored_google_only_owner_b_row_verified": True,
            "restored_negative_auth_checks": {
                "wrong_password": 401,
                "unverified_migrated": 403,
                "unverified_new_self_hosted": 403,
                "wrong_audience": 401,
                "demo_subject": 401,
                "demo_patch": 403,
            },
            "post_cutover_owner_n_detected_by_ohio_diff": True,
        }
        summary_json = json.dumps(summary)
        _assert_no_forbidden_substrings(summary_json, forbidden_values, label="summary_stdout")
        print(summary_json)
    finally:
        if src_app_engine is not None:
            await src_app_engine.dispose()
        if dst_app_engine is not None:
            await dst_app_engine.dispose()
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

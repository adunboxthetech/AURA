#!/usr/bin/env python3
"""Stage a commit-pinned, isolated deployment directory for aura-auth-picker-preview.

Reads tracked regular files strictly from a reviewed git commit (never from the
working tree), combines the frontend, same-origin Better Auth handlers, static
Google popup callback, Singapore/security/cache headers, and isolated Python
`/preview-api` backend into an ephemeral `0700` directory outside the repo, and
audits the staged tree before returning.

Does not deploy, pull environment variables, read `.env` files, touch secrets,
commit, or make network calls.
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

ALLOWED_PROJECT_ID = "prj_7tAYL0ypI8cPxZXrLtE9b0MERpWH"
ALLOWED_TEAM_ID = "team_gtbSooXjNBdTdJiJZg9LXwlX"
ALLOWED_PROJECT_NAME = "aura-auth-picker-preview"
# Vercel's Other preset may otherwise serve only public/ (the OAuth callback).
# Check the remote build environment without pulling any values locally.
PREVIEW_BUILD = "node check-preview.mjs && npm run build"
BUILD_GUARD = """const env = process.env;
const origin = "https://aura-auth-picker-preview.vercel.app";
if (env.VITE_AUTH_MODE !== "self_hosted" || env.VITE_GOOGLE_SIGN_IN !== "true"
    || env.VITE_OFFLINE_DEMO_MODE !== "false"
    || !["/api/auth", origin + "/api/auth"].includes(env.VITE_NEON_AUTH_URL)
    || env.VITE_API_BASE_URL !== origin + "/preview-api"
    || ![origin, origin + "/"].includes(env.BETTER_AUTH_URL)) {
  throw Error("Check isolated preview auth and API settings before deploying");
}
"""

REQUIRED_REGIONS = ("sin1",)
EXPECTED_REWRITES: tuple[tuple[str, str], ...] = (
    ("/api/auth/:path*", "/api/auth?__aura_auth_path=:path*"),
    ("/preview-api/:path*", "/api/preview_api?__aura_preview_path=:path*"),
    ("/preview-api", "/api/preview_api?__aura_preview_path="),
)
REQUIRED_HEADER_SOURCES = (
    "/assets/:path*",
    "/google-auth-callback.html",
    "/google-auth-callback.js",
    "/(.*)",
)
REQUIRED_SECURITY_HEADERS = (
    "X-Content-Type-Options",
    "Referrer-Policy",
    "Content-Security-Policy",
    "Permissions-Policy",
)

FRONTEND_ROOT_FILES = (
    "index.html",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "vite.config.ts",
)
REQUIRED_PUBLIC_FILES = (
    "public/google-auth-callback.html",
    "public/google-auth-callback.js",
)
REQUIRED_SRC_FILES = (
    "src/main.tsx",
    "src/App.tsx",
)
REQUIRED_AUTH_API_FILES = (
    "api/auth.ts",
    "api/_auth.ts",
    "api/_authConfig.ts",
    "api/_authEmail.ts",
    "api/_emailGuard.ts",
    "api/_accountDeletion.ts",
    "api/tsconfig.json",
)
ALLOWED_BACKEND_PREFIXES = (
    "app/__init__.py",
    "app/core/",
    "app/db/",
    "app/repositories/",
)
FORBIDDEN_DIR_NAMES = frozenset(
    {
        "node_modules",
        "dist",
        "build",
        "__pycache__",
        ".pytest_cache",
        ".ruff_cache",
        ".git",
        "scripts",
        "alembic",
        "tests",
        "benchmarks",
    }
)
FORBIDDEN_EXACT_FILENAMES = frozenset(
    {
        ".env",
        ".npmrc",
        ".pypirc",
        ".netrc",
        ".DS_Store",
        "id_rsa",
        "id_rsa.pub",
        "id_ed25519",
        "id_ed25519.pub",
        "Dockerfile",
    }
)
FORBIDDEN_SUFFIXES = frozenset(
    {
        ".pem",
        ".key",
        ".p12",
        ".pfx",
        ".jks",
        ".pyc",
        ".pyo",
        ".map",
    }
)
TEST_FILE_RE = re.compile(r"\.(?:test|spec)\.[a-z0-9]+$", re.IGNORECASE)
HEX_SHA_RE = re.compile(r"^[0-9a-f]{7,40}$")
FORBIDDEN_PROD_HOSTS = (
    "studywithaura.vercel.app",
    "aura-coursework.vercel.app",
    "azurecontainerapps.io",
)
FORBIDDEN_LOCAL_FALLBACK_URLS = (
    "http://127.0.0.1:8000",
    "http://localhost:8000",
    "https://127.0.0.1",
    "https://localhost",
)
TEXT_SCAN_SUFFIXES = frozenset(
    {".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".json", ".html", ".css", ".txt"}
)
SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("private-key-block", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("google-oauth-secret", re.compile(r"\bGOCSPX-[A-Za-z0-9_-]{12,}")),
    ("google-api-key", re.compile(r"\bAIza[0-9A-Za-z_-]{20,}")),
    ("groq-api-key", re.compile(r"\bgsk_[A-Za-z0-9]{16,}")),
    ("brevo-api-key", re.compile(r"\bxkeysib-[A-Za-z0-9-]{16,}")),
    ("tavily-api-key", re.compile(r"\btvly-[A-Za-z0-9_-]{16,}")),
    ("postgres-credential-url", re.compile(r"postgres(?:ql)?://[^\s'\"`]+@[^\s'\"`]+")),
)


class StagingError(RuntimeError):
    """Raised when staging preconditions or tree validation fail closed."""


@dataclass(frozen=True)
class TreeEntry:
    mode: str
    obj_type: str
    oid: str
    path: str


@dataclass(frozen=True)
class StagingSummary:
    staging_dir: str
    commit_sha: str
    project_id: str
    team_id: str
    project_name: str
    regions: list[str]
    functions: list[str]
    backend_modules: list[str]
    file_count: int
    sha256_tree: str
    sha256_vercel_json: str
    sha256_requirements_txt: str
    sha256_package_lock: str
    deploy_command: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "staging_dir": self.staging_dir,
            "commit_sha": self.commit_sha,
            "project_id": self.project_id,
            "team_id": self.team_id,
            "project_name": self.project_name,
            "regions": self.regions,
            "functions": self.functions,
            "backend_modules": self.backend_modules,
            "file_count": self.file_count,
            "sha256": {
                "tree": self.sha256_tree,
                "vercel_json": self.sha256_vercel_json,
                "requirements_txt": self.sha256_requirements_txt,
                "package_lock": self.sha256_package_lock,
            },
            "deploy_command": self.deploy_command,
        }


def _run_git(repo_root: Path, *args: str) -> bytes:
    proc = subprocess.run(
        ["git", "-C", str(repo_root), *args],
        check=False,
        capture_output=True,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise StagingError(f"git {' '.join(args[:3])} failed: {err or 'unknown error'}")
    return proc.stdout


def _resolve_repo_root(repo_root: Path) -> Path:
    out = _run_git(repo_root, "rev-parse", "--show-toplevel").decode("utf-8").strip()
    if not out:
        raise StagingError("Could not resolve git repository root.")
    return Path(out).resolve(strict=True)


def _resolve_commit(repo_root: Path, ref: str, expect_sha: str | None) -> str:
    cleaned_ref = ref.strip()
    if not cleaned_ref:
        raise StagingError("Commit ref must not be empty.")
    sha = (
        _run_git(
            repo_root,
            "rev-parse",
            "--verify",
            "--end-of-options",
            f"{cleaned_ref}^{{commit}}",
        )
        .decode("utf-8")
        .strip()
    )
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise StagingError("Resolved commit is not a valid 40-character SHA.")
    if expect_sha is not None:
        cleaned_expect = expect_sha.strip().lower()
        if not HEX_SHA_RE.fullmatch(cleaned_expect):
            raise StagingError("--expect-sha must be 7-40 lowercase hex characters.")
        if len(cleaned_expect) == 40:
            if sha != cleaned_expect:
                raise StagingError(
                    f"Resolved commit {sha} does not match expected {cleaned_expect}."
                )
        elif not sha.startswith(cleaned_expect):
            raise StagingError(
                f"Resolved commit {sha} does not match expected prefix {cleaned_expect}."
            )
    return sha


def _read_tree(repo_root: Path, commit_sha: str) -> dict[str, TreeEntry]:
    raw = _run_git(repo_root, "ls-tree", "-r", "-z", commit_sha)
    entries: dict[str, TreeEntry] = {}
    for record in raw.split(b"\0"):
        if not record:
            continue
        meta_bytes, path_bytes = record.split(b"\t", 1)
        mode, obj_type, oid = meta_bytes.decode("ascii").split(" ")
        rel_path = path_bytes.decode("utf-8")
        entries[rel_path] = TreeEntry(mode=mode, obj_type=obj_type, oid=oid, path=rel_path)
    return entries


def _read_blob(repo_root: Path, tree: dict[str, TreeEntry], rel_path: str) -> bytes:
    entry = tree.get(rel_path)
    if entry is None:
        raise StagingError(f"Missing required path in commit: {rel_path}")
    if entry.mode == "120000":
        raise StagingError(f"Refusing symlink in commit: {rel_path}")
    if entry.mode == "160000":
        raise StagingError(f"Refusing submodule/gitlink in commit: {rel_path}")
    if entry.obj_type != "blob" or entry.mode not in {"100644", "100755"}:
        raise StagingError(f"Refusing non-regular git entry {entry.mode} at {rel_path}")
    return _run_git(repo_root, "cat-file", "blob", entry.oid)


def _is_forbidden_filename(name: str) -> bool:
    if name in FORBIDDEN_EXACT_FILENAMES or name.startswith(".env."):
        return True
    if TEST_FILE_RE.search(name):
        return True
    lower = name.lower()
    return any(lower.endswith(suffix) for suffix in FORBIDDEN_SUFFIXES)


def _is_excluded_frontend_asset(rel_inside_frontend: str) -> bool:
    parts = Path(rel_inside_frontend).parts
    if any(part in FORBIDDEN_DIR_NAMES for part in parts[:-1]):
        return True
    return parts[-1] == ".DS_Store" or bool(TEST_FILE_RE.search(parts[-1]))


def _validate_target_ids(project_id: str, team_id: str) -> None:
    if project_id != ALLOWED_PROJECT_ID:
        raise StagingError(
            f"Refusing project id {project_id!r}; only {ALLOWED_PROJECT_ID} is allowed."
        )
    if team_id != ALLOWED_TEAM_ID:
        raise StagingError(
            f"Refusing team id {team_id!r}; only {ALLOWED_TEAM_ID} is allowed."
        )


def _build_vercel_config(
    frontend_vercel_bytes: bytes,
    preview_vercel_bytes: bytes,
) -> dict[str, Any]:
    frontend_cfg = json.loads(frontend_vercel_bytes.decode("utf-8"))
    preview_cfg = json.loads(preview_vercel_bytes.decode("utf-8"))

    if not isinstance(frontend_cfg, dict) or not isinstance(preview_cfg, dict):
        raise StagingError("vercel.json files must be JSON objects.")

    regions = frontend_cfg.get("regions")
    if (
        not isinstance(regions, list)
        or not regions
        or not all(isinstance(r, str) and r.strip() for r in regions)
        or tuple(regions) != REQUIRED_REGIONS
    ):
        raise StagingError("frontend/vercel.json must pin required Singapore region 'sin1'.")

    frontend_rewrites = frontend_cfg.get("rewrites")
    if not isinstance(frontend_rewrites, list):
        raise StagingError("frontend/vercel.json must define rewrites.")
    expected_auth_rewrite = EXPECTED_REWRITES[0]
    for item in frontend_rewrites:
        if not isinstance(item, dict):
            raise StagingError("frontend/vercel.json rewrite entry must be an object.")
        pair = (item.get("source"), item.get("destination"))
        if pair != expected_auth_rewrite:
            raise StagingError(
                f"Unexpected rewrite in frontend/vercel.json: {pair[0]!r} -> {pair[1]!r}"
            )

    preview_rewrites = preview_cfg.get("rewrites")
    if not isinstance(preview_rewrites, list):
        raise StagingError("backend/preview_api/vercel.json must define rewrites.")
    seen_rewrites: list[tuple[str, str]] = []
    for item in preview_rewrites:
        if not isinstance(item, dict):
            raise StagingError("backend/preview_api/vercel.json rewrite entry must be an object.")
        src = item.get("source")
        dst = item.get("destination")
        if not isinstance(src, str) or not isinstance(dst, str):
            raise StagingError("Rewrite source and destination must be strings.")
        pair = (src, dst)
        if pair not in EXPECTED_REWRITES:
            raise StagingError(
                f"Unexpected rewrite in backend/preview_api/vercel.json: {src!r} -> {dst!r}"
            )
        seen_rewrites.append(pair)
    if tuple(seen_rewrites) != EXPECTED_REWRITES:
        raise StagingError("Expected the three preview rewrites in order.")

    headers = frontend_cfg.get("headers")
    if not isinstance(headers, list):
        raise StagingError("frontend/vercel.json must define headers.")
    _validate_headers(headers)

    merged: dict[str, Any] = {
        "buildCommand": PREVIEW_BUILD,
        "outputDirectory": "dist",
        "regions": list(regions),
        "rewrites": [{"source": s, "destination": d} for s, d in seen_rewrites],
        "headers": headers,
    }
    encoded = json.dumps(merged, indent=2)
    for forbidden in (*FORBIDDEN_PROD_HOSTS, "127.0.0.1", "localhost"):
        if forbidden in encoded.lower():
            raise StagingError(f"Staged vercel.json contains forbidden host {forbidden!r}.")
    return merged


def _validate_headers(headers: list[Any]) -> None:
    by_source: dict[str, dict[str, str]] = {}
    for rule in headers:
        if not isinstance(rule, dict) or not isinstance(rule.get("source"), str):
            raise StagingError("Invalid header rule in vercel.json.")
        entries = rule.get("headers")
        if not isinstance(entries, list):
            raise StagingError("Header rule must include a headers list.")
        hdr_map: dict[str, str] = {}
        for item in entries:
            if (
                not isinstance(item, dict)
                or not isinstance(item.get("key"), str)
                or not isinstance(item.get("value"), str)
            ):
                raise StagingError("Header entry must have string key and value.")
            hdr_map[item["key"]] = item["value"]
        by_source[rule["source"]] = hdr_map

    for src in REQUIRED_HEADER_SOURCES:
        if src not in by_source:
            raise StagingError(f"Missing required header rule for {src!r}.")
    if "immutable" not in by_source["/assets/:path*"].get("Cache-Control", ""):
        raise StagingError("/assets/:path* header must remain immutable.")
    for cb_path in ("/google-auth-callback.html", "/google-auth-callback.js"):
        if by_source[cb_path].get("Cache-Control") != "no-store":
            raise StagingError(f"{cb_path} must set Cache-Control: no-store.")
    global_headers = by_source["/(.*)"]
    for hdr_name in REQUIRED_SECURITY_HEADERS:
        if not global_headers.get(hdr_name, "").strip():
            raise StagingError(f"Missing required security header {hdr_name!r} on /(.*).")


def _validate_entrypoint_contracts(auth_ts: bytes, preview_py: bytes) -> None:
    auth_text = auth_ts.decode("utf-8")
    if "const REWRITE_PATH_PARAM = '__aura_auth_path';" not in auth_text:
        raise StagingError("frontend/api/auth.ts missing expected __aura_auth_path contract.")

    preview_text = preview_py.decode("utf-8")
    tree = ast.parse(preview_text, filename="backend/preview_api/app.py")

    required_tokens = (
        'PREVIEW_PREFIX = "/preview-api"',
        'REWRITE_PATH_PARAM = "__aura_preview_path"',
        '_HERE / "_aura_backend"',
        "app = create_preview_app()",
        "_env_file=None",
        "offline_demo_mode=True",
    )
    for token in required_tokens:
        if token not in preview_text:
            raise StagingError(f"backend/preview_api/app.py missing expected marker: {token}")

    # Verify preview_api.app.py never reads DATABASE_URL at runtime (ignore docstrings).
    docstring_ids: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if (
                node.body
                and isinstance(node.body[0], ast.Expr)
                and isinstance(node.body[0].value, ast.Constant)
                and isinstance(node.body[0].value.value, str)
            ):
                docstring_ids.add(id(node.body[0].value))
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Constant)
            and isinstance(node.value, str)
            and id(node) not in docstring_ids
            and node.value == "DATABASE_URL"
        ):
            raise StagingError("backend/preview_api/app.py must never reference DATABASE_URL.")


def _resolve_backend_import_closure(
    repo_root: Path,
    tree: dict[str, TreeEntry],
) -> list[str]:
    """Trace all `app.*` modules imported transitively by `backend/preview_api/app.py`."""
    entry_path = "backend/preview_api/app.py"
    seen: set[str] = set()
    selected: set[str] = set()
    queue: list[str] = [entry_path]

    def _add_candidate(backend_rel: str) -> None:
        if backend_rel in selected or f"backend/{backend_rel}" not in tree:
            return
        if not any(
            backend_rel == prefix or (prefix.endswith("/") and backend_rel.startswith(prefix))
            for prefix in ALLOWED_BACKEND_PREFIXES
        ):
            raise StagingError(
                f"preview_api imports forbidden production backend module: backend/{backend_rel}"
            )
        selected.add(backend_rel)
        queue.append(f"backend/{backend_rel}")
        cur = Path(backend_rel).parent
        while str(cur) not in {".", ""}:
            init_rel = (cur / "__init__.py").as_posix()
            if f"backend/{init_rel}" in tree and init_rel not in selected:
                selected.add(init_rel)
                queue.append(f"backend/{init_rel}")
            cur = cur.parent

    while queue:
        repo_rel = queue.pop()
        if repo_rel in seen:
            continue
        seen.add(repo_rel)
        source = _read_blob(repo_root, tree, repo_rel).decode("utf-8")
        mod_ast = ast.parse(source, filename=repo_rel)
        cur_backend_rel = Path(repo_rel).relative_to("backend")

        for node in ast.walk(mod_ast):
            targets: list[str] = []
            if isinstance(node, ast.Import):
                targets = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                if node.level > 0:
                    base = cur_backend_rel.parent
                    for _ in range(node.level - 1):
                        base = base.parent
                    if base.parts and base.parts[0] == "app":
                        mod_parts = tuple(node.module.split(".")) if node.module else ()
                        base_mod = base.joinpath(*mod_parts)
                        rel_candidates = [base_mod]
                        for alias in node.names:
                            if alias.name != "*":
                                rel_candidates.append(base_mod / alias.name)
                        for cand in rel_candidates:
                            for p in (
                                cand.with_suffix(".py").as_posix(),
                                (cand / "__init__.py").as_posix(),
                            ):
                                _add_candidate(p)
                    continue
                if node.module:
                    targets.append(node.module)
                    for alias in node.names:
                        if alias.name != "*":
                            targets.append(f"{node.module}.{alias.name}")

            for mod in targets:
                if mod == "app" or mod.startswith("app."):
                    rel = Path(*mod.split("."))
                    _add_candidate(rel.with_suffix(".py").as_posix())
                    _add_candidate((rel / "__init__.py").as_posix())

    return sorted(selected)


def _write_file_no_follow(dest: Path, data: bytes, mode: int = 0o644) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.parent.is_symlink():
        raise StagingError(f"Refusing to write inside symlink directory: {dest.parent}")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(dest, flags, mode)
    try:
        view = memoryview(data)
        written = 0
        while written < len(view):
            written += os.write(fd, view[written:])
    finally:
        os.close(fd)


def _prepare_output_dir(repo_root: Path, output_dir: Path | None) -> Path:
    if output_dir is None:
        return Path(tempfile.mkdtemp(prefix="aura-auth-preview-"))

    raw = output_dir.expanduser()
    if not raw.name or raw.name in {".", ".."}:
        raise StagingError("Invalid --output-dir path.")
    if os.path.lexists(raw):
        raise StagingError(f"Output directory already exists: {raw}")
    parent_resolved = raw.parent.resolve(strict=True)
    if not parent_resolved.is_dir():
        raise StagingError(f"Output parent is not a directory: {raw.parent}")
    target = parent_resolved / raw.name
    if target.is_relative_to(repo_root):
        raise StagingError("Staging directory must be outside the git repository.")
    os.mkdir(target, mode=0o700)
    return target


def _scan_text_safety(rel_path: str, data: bytes) -> None:
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return
    lower = text.lower()
    for host in FORBIDDEN_PROD_HOSTS:
        if host in lower:
            raise StagingError(f"Forbidden production host {host!r} found in {rel_path}")
    for local_url in FORBIDDEN_LOCAL_FALLBACK_URLS:
        if local_url in lower:
            raise StagingError(f"Forbidden local fallback URL {local_url!r} found in {rel_path}")
    for label, pattern in SECRET_PATTERNS:
        if pattern.search(text):
            raise StagingError(f"Potential secret ({label}) found in {rel_path}")


def validate_staging_dir(staging_dir: Path) -> dict[str, Any]:
    """Audit a staged preview directory for isolation, hygiene, and routing integrity."""
    if not staging_dir.exists() or staging_dir.is_symlink() or not staging_dir.is_dir():
        raise StagingError(f"Staging directory is missing or invalid: {staging_dir}")

    all_files: list[Path] = []
    for root, dirnames, filenames in os.walk(staging_dir, topdown=True, followlinks=False):
        root_path = Path(root)
        rel_root = root_path.relative_to(staging_dir)

        for dname in dirnames:
            dpath = root_path / dname
            if dpath.is_symlink():
                raise StagingError(f"Symlink directory found: {dpath.relative_to(staging_dir)}")
            if dname in FORBIDDEN_DIR_NAMES:
                raise StagingError(f"Forbidden directory found: {dpath.relative_to(staging_dir)}")
            if rel_root == Path(".") and dname in {"backend", "frontend", "docs"}:
                raise StagingError(f"Unexpected monorepo directory staged: {dname}")

        for fname in filenames:
            fpath = root_path / fname
            rel_path = fpath.relative_to(staging_dir).as_posix()
            st = os.lstat(fpath)
            if stat.S_ISLNK(st.st_mode):
                raise StagingError(f"Symlink file found: {rel_path}")
            if not stat.S_ISREG(st.st_mode):
                raise StagingError(f"Non-regular file found: {rel_path}")
            if _is_forbidden_filename(fname):
                raise StagingError(f"Forbidden file found: {rel_path}")
            if rel_root == Path(".vercel") and fname != "project.json":
                raise StagingError(f"Unexpected file in .vercel/: {rel_path}")
            all_files.append(fpath)

    rel_set = {p.relative_to(staging_dir).as_posix() for p in all_files}
    required = {
        ".vercel/project.json",
        "vercel.json",
        "requirements.txt",
        *FRONTEND_ROOT_FILES,
        *REQUIRED_PUBLIC_FILES,
        *REQUIRED_SRC_FILES,
        *REQUIRED_AUTH_API_FILES,
        "api/preview_api.py",
        "api/_aura_backend/app/__init__.py",
    }
    missing = sorted(required - rel_set)
    if missing:
        raise StagingError(f"Staging directory missing required files: {missing}")

    # Verify `.vercel/project.json` binds strictly to aura-auth-picker-preview.
    project_cfg = json.loads((staging_dir / ".vercel/project.json").read_text("utf-8"))
    if project_cfg != {
        "projectId": ALLOWED_PROJECT_ID,
        "orgId": ALLOWED_TEAM_ID,
        "projectName": ALLOWED_PROJECT_NAME,
    }:
        raise StagingError(".vercel/project.json does not match exact allowed preview project/team.")

    if (staging_dir / "check-preview.mjs").read_text("utf-8") != BUILD_GUARD:
        raise StagingError("Unexpected preview environment check.")
    # Verify merged vercel.json has no redirects, exact regions/rewrites, and all header rules.
    vercel_text = (staging_dir / "vercel.json").read_text("utf-8")
    vercel_cfg = json.loads(vercel_text)
    if "redirects" in vercel_cfg:
        raise StagingError("Staged vercel.json must not contain redirects.")
    if vercel_cfg.get("buildCommand") != PREVIEW_BUILD or vercel_cfg.get("outputDirectory") != "dist":
        raise StagingError("Expected the isolated Vite build and dist output.")
    if vercel_cfg.get("regions") != list(REQUIRED_REGIONS):
        raise StagingError("Staged vercel.json must include region 'sin1'.")
    rewrites = vercel_cfg.get("rewrites")
    if not isinstance(rewrites, list):
        raise StagingError("Staged vercel.json missing rewrites.")
    rewrite_pairs = {(r.get("source"), r.get("destination")) for r in rewrites if isinstance(r, dict)}
    if rewrite_pairs != set(EXPECTED_REWRITES):
        raise StagingError("Staged vercel.json rewrites do not match expected preview routes.")
    _validate_headers(vercel_cfg.get("headers", []))
    for forbidden in (*FORBIDDEN_PROD_HOSTS, "127.0.0.1", "localhost"):
        if forbidden in vercel_text.lower():
            raise StagingError(f"Forbidden host {forbidden!r} in staged vercel.json.")

    # Verify Vercel serverless entrypoints inside api/ (non-underscore files).
    api_top = sorted(p.name for p in (staging_dir / "api").iterdir())
    functions: list[str] = []
    for name in api_top:
        if name.startswith("_") or name == "tsconfig.json":
            continue
        if name not in {"auth.ts", "preview_api.py"}:
            raise StagingError(f"Unexpected public endpoint file in api/: {name}")
        functions.append(f"api/{name}")
    if sorted(functions) != ["api/auth.ts", "api/preview_api.py"]:
        raise StagingError(f"Expected exactly auth.ts and preview_api.py endpoints, got {functions}")

    # Verify isolated backend closure stays inside ALLOWED_BACKEND_PREFIXES.
    backend_modules: list[str] = []
    for rel in sorted(rel_set):
        if rel.startswith("api/_aura_backend/"):
            inner = rel.removeprefix("api/_aura_backend/")
            if not any(
                inner == prefix or (prefix.endswith("/") and inner.startswith(prefix))
                for prefix in ALLOWED_BACKEND_PREFIXES
            ):
                raise StagingError(f"Forbidden backend module staged: {rel}")
            backend_modules.append(inner)

    # Scan staged text files for forbidden URLs/secrets and compute deterministic tree digest.
    tree_hasher = hashlib.sha256()
    for rel in sorted(rel_set):
        fpath = staging_dir / rel
        data = fpath.read_bytes()
        if fpath.suffix.lower() in TEXT_SCAN_SUFFIXES:
            _scan_text_safety(rel, data)
        tree_hasher.update(f"{rel}\0{hashlib.sha256(data).hexdigest()}\n".encode("utf-8"))

    # Verify api/tsconfig.json keeps node @types resolution aligned with staging root.
    api_tsconfig = json.loads((staging_dir / "api/tsconfig.json").read_text("utf-8"))
    type_roots = api_tsconfig.get("compilerOptions", {}).get("typeRoots", [])
    if "../node_modules/@types" not in type_roots:
        raise StagingError("api/tsconfig.json must keep typeRoots including '../node_modules/@types'.")

    return {
        "file_count": len(rel_set),
        "functions": sorted(functions),
        "backend_modules": backend_modules,
        "regions": list(vercel_cfg["regions"]),
        "sha256_tree": tree_hasher.hexdigest(),
        "sha256_vercel_json": hashlib.sha256(vercel_text.encode("utf-8")).hexdigest(),
        "sha256_requirements_txt": hashlib.sha256(
            (staging_dir / "requirements.txt").read_bytes()
        ).hexdigest(),
        "sha256_package_lock": hashlib.sha256(
            (staging_dir / "package-lock.json").read_bytes()
        ).hexdigest(),
    }


def stage_auth_preview(
    *,
    repo_root: Path,
    ref: str = "HEAD",
    expect_sha: str | None = None,
    output_dir: Path | None = None,
    project_id: str = ALLOWED_PROJECT_ID,
    team_id: str = ALLOWED_TEAM_ID,
) -> StagingSummary:
    _validate_target_ids(project_id, team_id)
    resolved_root = _resolve_repo_root(repo_root)
    commit_sha = _resolve_commit(resolved_root, ref, expect_sha)
    tree = _read_tree(resolved_root, commit_sha)

    frontend_vercel_bytes = _read_blob(resolved_root, tree, "frontend/vercel.json")
    preview_vercel_bytes = _read_blob(resolved_root, tree, "backend/preview_api/vercel.json")
    merged_vercel = _build_vercel_config(frontend_vercel_bytes, preview_vercel_bytes)

    auth_ts = _read_blob(resolved_root, tree, "frontend/api/auth.ts")
    preview_py = _read_blob(resolved_root, tree, "backend/preview_api/app.py")
    _validate_entrypoint_contracts(auth_ts, preview_py)

    backend_modules = _resolve_backend_import_closure(resolved_root, tree)
    requirements_bytes = _read_blob(resolved_root, tree, "backend/preview_api/requirements.txt")

    staging_dir = _prepare_output_dir(resolved_root, output_dir)
    try:
        project_json = (
            json.dumps(
                {
                    "projectId": project_id,
                    "orgId": team_id,
                    "projectName": ALLOWED_PROJECT_NAME,
                },
                indent=2,
            )
            + "\n"
        )
        _write_file_no_follow(staging_dir / ".vercel/project.json", project_json.encode("utf-8"), 0o600)
        _write_file_no_follow(staging_dir / "check-preview.mjs", BUILD_GUARD.encode("utf-8"))
        _write_file_no_follow(
            staging_dir / "vercel.json",
            (json.dumps(merged_vercel, indent=2) + "\n").encode("utf-8"),
        )

        # Root frontend config and lockfile.
        for fname in FRONTEND_ROOT_FILES:
            _write_file_no_follow(
                staging_dir / fname,
                _read_blob(resolved_root, tree, f"frontend/{fname}"),
            )

        # Frontend public/ and src/ (excluding tests, dotfiles, and build/cache dirs).
        for rel_path in sorted(tree):
            if rel_path.startswith(("frontend/public/", "frontend/src/")):
                inner = rel_path.removeprefix("frontend/")
                if _is_excluded_frontend_asset(inner):
                    continue
                if _is_forbidden_filename(Path(inner).name):
                    raise StagingError(f"Refusing forbidden frontend file in commit: {rel_path}")
                _write_file_no_follow(
                    staging_dir / inner,
                    _read_blob(resolved_root, tree, rel_path),
                )

        # All self-hosted auth API handlers and api/tsconfig.json.
        for rel_path in sorted(tree):
            if not rel_path.startswith("frontend/api/"):
                continue
            inner = rel_path.removeprefix("frontend/")
            name = Path(inner).name
            if inner == "api/tsconfig.json" or (
                name.endswith(".ts") and not TEST_FILE_RE.search(name)
            ):
                if inner == "api/preview_api.py":
                    raise StagingError("Collision detected for api/preview_api.py.")
                _write_file_no_follow(
                    staging_dir / inner,
                    _read_blob(resolved_root, tree, rel_path),
                )
            elif name == ".DS_Store" or TEST_FILE_RE.search(name):
                continue
            else:
                raise StagingError(f"Unexpected file in frontend/api/: {rel_path}")

        # Isolated Python preview API and its traced backend closure.
        _write_file_no_follow(staging_dir / "api/preview_api.py", preview_py)
        _write_file_no_follow(staging_dir / "requirements.txt", requirements_bytes)
        for backend_rel in backend_modules:
            _write_file_no_follow(
                staging_dir / "api/_aura_backend" / backend_rel,
                _read_blob(resolved_root, tree, f"backend/{backend_rel}"),
            )

        audit = validate_staging_dir(staging_dir)
    except Exception:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise

    deploy_cmd = (
        f"cd {shlex.quote(str(staging_dir))} && vercel project inspect --non-interactive "
        f"&& vercel deploy --prod --scope {team_id} --meta auraSourceSha={commit_sha}"
    )
    return StagingSummary(
        staging_dir=str(staging_dir),
        commit_sha=commit_sha,
        project_id=project_id,
        team_id=team_id,
        project_name=ALLOWED_PROJECT_NAME,
        regions=audit["regions"],
        functions=audit["functions"],
        backend_modules=audit["backend_modules"],
        file_count=audit["file_count"],
        sha256_tree=audit["sha256_tree"],
        sha256_vercel_json=audit["sha256_vercel_json"],
        sha256_requirements_txt=audit["sha256_requirements_txt"],
        sha256_package_lock=audit["sha256_package_lock"],
        deploy_command=deploy_cmd,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Create an ephemeral, commit-pinned Vercel staging directory for "
            f"{ALLOWED_PROJECT_NAME} ({ALLOWED_PROJECT_ID})."
        )
    )
    parser.add_argument(
        "--repo",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Path to the AURA git repository (default: repo containing this script).",
    )
    parser.add_argument(
        "--ref",
        default="HEAD",
        help="Reviewed git commit SHA or ref to stage (default: HEAD).",
    )
    parser.add_argument(
        "--expect-sha",
        default=None,
        help="Optional 7-40 char hex SHA (or prefix) the resolved commit must match.",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=None,
        help="Optional non-existent path outside the repo (default: fresh temp dir).",
    )
    parser.add_argument(
        "--project-id",
        default=ALLOWED_PROJECT_ID,
        help=f"Must match {ALLOWED_PROJECT_ID}.",
    )
    parser.add_argument(
        "--team-id",
        default=ALLOWED_TEAM_ID,
        help=f"Must match {ALLOWED_TEAM_ID}.",
    )
    args = parser.parse_args(argv)

    try:
        summary = stage_auth_preview(
            repo_root=args.repo,
            ref=args.ref,
            expect_sha=args.expect_sha,
            output_dir=args.output_dir,
            project_id=args.project_id,
            team_id=args.team_id,
        )
    except StagingError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(summary.to_dict(), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

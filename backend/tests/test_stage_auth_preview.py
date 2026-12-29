from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts" / "stage_auth_preview.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("stage_auth_preview", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["stage_auth_preview"] = module
    spec.loader.exec_module(module)
    return module


def _git(repo: Path, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.invalid",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.invalid",
    }
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        capture_output=True,
        text=True,
        env=env,
    )
    return proc.stdout.strip()


def _create_synthetic_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-b", "main")

    files = {
        "frontend/vercel.json": json.dumps(
            {
                "regions": ["sin1"],
                "redirects": [
                    {
                        "source": "/",
                        "has": [{"type": "host", "value": "aura-coursework.vercel.app"}],
                        "destination": "https://studywithaura.vercel.app/",
                        "permanent": True,
                    }
                ],
                "rewrites": [
                    {
                        "source": "/api/auth/:path*",
                        "destination": "/api/auth?__aura_auth_path=:path*",
                    }
                ],
                "headers": [
                    {
                        "source": "/assets/:path*",
                        "headers": [
                            {"key": "Cache-Control", "value": "public, max-age=31536000, immutable"}
                        ],
                    },
                    {
                        "source": "/google-auth-callback.html",
                        "headers": [{"key": "Cache-Control", "value": "no-store"}],
                    },
                    {
                        "source": "/google-auth-callback.js",
                        "headers": [{"key": "Cache-Control", "value": "no-store"}],
                    },
                    {
                        "source": "/(.*)",
                        "headers": [
                            {"key": "X-Content-Type-Options", "value": "nosniff"},
                            {"key": "Referrer-Policy", "value": "no-referrer"},
                            {
                                "key": "Content-Security-Policy",
                                "value": "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
                            },
                            {
                                "key": "Permissions-Policy",
                                "value": "camera=(), microphone=(), geolocation=()",
                            },
                        ],
                    },
                ],
            }
        ),
        "frontend/index.html": "<!doctype html><html></html>\n",
        "frontend/package.json": json.dumps({"name": "aura-frontend", "private": True}),
        "frontend/package-lock.json": json.dumps({"name": "aura-frontend", "lockfileVersion": 3}),
        "frontend/tsconfig.json": json.dumps({"compilerOptions": {}}),
        "frontend/vite.config.ts": "export default {};\n",
        "frontend/public/google-auth-callback.html": "<!doctype html>\n",
        "frontend/public/google-auth-callback.js": "(function(){})();\n",
        "frontend/src/main.tsx": "export {};\n",
        "frontend/src/App.tsx": "export default function App() { return null; }\n",
        "frontend/src/utils/helper.test.ts": "throw new Error('must not be staged');\n",
        "frontend/api/auth.ts": "const REWRITE_PATH_PARAM = '__aura_auth_path';\nexport default function handler() {}\n",
        "frontend/api/_auth.ts": "export {};\n",
        "frontend/api/_authConfig.ts": "export {};\n",
        "frontend/api/_authEmail.ts": "export {};\n",
        "frontend/api/_emailGuard.ts": "export {};\n",
        "frontend/api/_accountDeletion.ts": "export {};\n",
        "frontend/api/tsconfig.json": json.dumps(
            {"compilerOptions": {"typeRoots": ["../node_modules/@types"]}}
        ),
        "backend/preview_api/vercel.json": json.dumps(
            {
                "rewrites": [
                    {
                        "source": "/api/auth/:path*",
                        "destination": "/api/auth?__aura_auth_path=:path*",
                    },
                    {
                        "source": "/preview-api/:path*",
                        "destination": "/api/preview_api?__aura_preview_path=:path*",
                    },
                    {
                        "source": "/preview-api",
                        "destination": "/api/preview_api?__aura_preview_path=",
                    },
                ]
            }
        ),
        "backend/preview_api/requirements.txt": "fastapi>=0.115.0,<1.0.0\n",
        "backend/preview_api/app.py": (
            'PREVIEW_PREFIX = "/preview-api"\n'
            'REWRITE_PATH_PARAM = "__aura_preview_path"\n'
            'BUNDLE = "_aura_backend"\n'
            "from pathlib import Path\n"
            '_HERE = Path(__file__).resolve().parent\n'
            '_CAND = _HERE / "_aura_backend"\n'
            "from app.core.config import VALUE\n"
            "def create_preview_app():\n"
            "    return dict(_env_file=None, offline_demo_mode=True, value=VALUE)\n"
            "app = create_preview_app()\n"
        ),
        "backend/app/__init__.py": 'APP_VERSION = "0.1.0"\n',
        "backend/app/core/__init__.py": "",
        "backend/app/core/config.py": "VALUE = 1\n",
        "backend/app/services/__init__.py": "",
        "backend/app/services/ingestion.py": "FORBIDDEN = True\n",
    }
    for rel, content in files.items():
        path = repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "initial synthetic repo")
    return repo


def test_stage_real_commit_isolated_and_importable(tmp_path: Path):
    if not (REPO_ROOT / ".git").exists():
        pytest.skip("Staging requires a Git checkout")
    target_commit = _git(REPO_ROOT, "rev-parse", "HEAD").strip()
    mod = _load_module()
    out_dir = tmp_path / "preview-stage"
    summary = mod.stage_auth_preview(
        repo_root=REPO_ROOT,
        ref="HEAD",
        expect_sha=target_commit,
        output_dir=out_dir,
    )

    assert summary.commit_sha == target_commit
    assert f"auraSourceSha={target_commit}" in summary.deploy_command
    assert summary.project_id == "prj_7tAYL0ypI8cPxZXrLtE9b0MERpWH"
    assert summary.team_id == "team_gtbSooXjNBdTdJiJZg9LXwlX"
    assert summary.regions == ["sin1"]
    assert summary.functions == ["api/auth.ts", "api/preview_api.py"]
    assert "app/core/auth.py" in summary.backend_modules
    assert "app/repositories/postgres.py" in summary.backend_modules
    assert not any(m.startswith(("app/api/", "app/services/", "app/documents/")) for m in summary.backend_modules)

    assert (out_dir / ".vercel/project.json").is_file()
    assert json.loads((out_dir / ".vercel/project.json").read_text("utf-8")) == {
        "projectId": "prj_7tAYL0ypI8cPxZXrLtE9b0MERpWH",
        "orgId": "team_gtbSooXjNBdTdJiJZg9LXwlX",
        "projectName": "aura-auth-picker-preview",
    }
    vercel_cfg = json.loads((out_dir / "vercel.json").read_text("utf-8"))
    assert "redirects" not in vercel_cfg
    assert vercel_cfg["outputDirectory"] == "dist"
    assert vercel_cfg["buildCommand"] == mod.PREVIEW_BUILD
    assert vercel_cfg["regions"] == ["sin1"]
    assert len(vercel_cfg["rewrites"]) == 3
    assert len(vercel_cfg["headers"]) == 4

    assert not (out_dir / "src/utils/selfHostedAuth.test.ts").exists()
    assert not (out_dir / "dist").exists()
    assert not (out_dir / "node_modules").exists()
    assert not (out_dir / "scripts").exists()
    assert not (out_dir / ".env.local").exists()
    assert (out_dir / "public/google-auth-callback.html").is_file()
    assert (out_dir / "public/google-auth-callback.js").is_file()
    assert (out_dir / "requirements.txt").is_file()

    # Load staged api/preview_api.py in isolation without repo backend/ on sys.path.
    probe = (
        "import importlib.util, os, sys; "
        "from fastapi.testclient import TestClient; "
        f"p = {str(out_dir / 'api/preview_api.py')!r}; "
        "spec = importlib.util.spec_from_file_location('preview_api_staged', p); "
        "m = importlib.util.module_from_spec(spec); "
        "sys.modules['preview_api_staged'] = m; "
        "spec.loader.exec_module(m); "
        "c = TestClient(m.app); "
        "assert c.get('/preview-api/health').status_code == 200; "
        "assert c.get('/preview-api/auth/session').status_code == 503; "
        "assert c.get('/api/preview_api?__aura_preview_path=../secrets').status_code == 400; "
        f"assert {str(out_dir.resolve())!r} in str(sys.modules['app'].__file__); "
        f"assert all({str(out_dir.resolve())!r} in str(getattr(mod, '__file__', '')) "
        "for name, mod in sys.modules.items() if name.startswith('app.')); "
        "print('isolated-ok')"
    )
    env = {
        "PATH": os.environ.get("PATH", ""),
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    proc = subprocess.run(
        [sys.executable, "-c", probe],
        cwd=str(out_dir),
        env=env,
        check=False,
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, f"isolated probe failed: {proc.stderr}"
    assert proc.stdout.strip() == "isolated-ok"
    # Verify probe left no bytecode behind.
    mod.validate_staging_dir(out_dir)


def test_ignores_dirty_working_tree_env_and_validates_target_ids(tmp_path: Path):
    mod = _load_module()
    repo = _create_synthetic_repo(tmp_path)
    (repo / "frontend/.env.local").write_text("SECRET=must-never-leak\n", encoding="utf-8")
    (repo / "frontend/src/untracked.ts").write_text("export const x = 1;\n", encoding="utf-8")

    out_dir = tmp_path / "staged"
    summary = mod.stage_auth_preview(repo_root=repo, ref="HEAD", output_dir=out_dir)
    assert summary.file_count > 0
    assert not (out_dir / ".env.local").exists()
    assert not (out_dir / "src/untracked.ts").exists()
    assert not (out_dir / "src/utils/helper.test.ts").exists()

    with pytest.raises(mod.StagingError, match="project id"):
        mod.stage_auth_preview(
            repo_root=repo,
            ref="HEAD",
            output_dir=tmp_path / "bad-proj",
            project_id="prj_other",
        )
    with pytest.raises(mod.StagingError, match="team id"):
        mod.stage_auth_preview(
            repo_root=repo,
            ref="HEAD",
            output_dir=tmp_path / "bad-team",
            team_id="team_other",
        )
    with pytest.raises(mod.StagingError, match="outside the git repository"):
        mod.stage_auth_preview(repo_root=repo, ref="HEAD", output_dir=repo / "inside-stage")
    with pytest.raises(mod.StagingError, match="already exists"):
        mod.stage_auth_preview(repo_root=repo, ref="HEAD", output_dir=out_dir)
    with pytest.raises(mod.StagingError, match="does not match expected"):
        mod.stage_auth_preview(
            repo_root=repo,
            ref="HEAD",
            expect_sha="0" * 40,
            output_dir=tmp_path / "bad-sha",
        )


@pytest.mark.skipif(not shutil.which("node"), reason="Preview build runs in Node")
def test_preview_build_rejects_offline_and_external_services(tmp_path: Path):
    mod = _load_module()
    origin = "https://aura-auth-picker-preview.vercel.app"
    env = {
        "PATH": os.environ["PATH"],
        "VITE_AUTH_MODE": "self_hosted",
        "VITE_GOOGLE_SIGN_IN": "true",
        "VITE_OFFLINE_DEMO_MODE": "false",
        "VITE_NEON_AUTH_URL": "/api/auth",
        "VITE_API_BASE_URL": origin + "/preview-api",
        "BETTER_AUTH_URL": origin,
    }
    script = tmp_path / "check-preview.mjs"
    script.write_text(mod.BUILD_GUARD, encoding="utf-8")
    for key in [None, *[k for k in env if k != "PATH"]]:
        overrides = {key: "https://other.example/api"} if key else {}
        if key == "VITE_OFFLINE_DEMO_MODE":
            overrides[key] = "true"
        outcome = subprocess.run(["node", str(script)], env=env | overrides, capture_output=True)
        assert (outcome.returncode == 0) == (key is None), key


def test_rejects_symlinks_and_production_backend_imports(tmp_path: Path):
    mod = _load_module()
    repo = _create_synthetic_repo(tmp_path)

    # Inject symlink in frontend/src/.
    link_path = repo / "frontend/src/leak"
    os.symlink("/etc/hosts", link_path)
    _git(repo, "add", "frontend/src/leak")
    _git(repo, "commit", "-m", "add symlink")
    with pytest.raises(mod.StagingError, match="symlink"):
        mod.stage_auth_preview(repo_root=repo, ref="HEAD", output_dir=tmp_path / "sym-out")

    # Reset and inject forbidden production backend import.
    _git(repo, "reset", "--hard", "HEAD~1")
    app_py = repo / "backend/preview_api/app.py"
    app_py.write_text(
        app_py.read_text("utf-8") + "\nfrom app.services.ingestion import FORBIDDEN\n",
        encoding="utf-8",
    )
    _git(repo, "add", "backend/preview_api/app.py")
    _git(repo, "commit", "-m", "couple preview api to services")
    with pytest.raises(mod.StagingError, match="forbidden production backend module"):
        mod.stage_auth_preview(repo_root=repo, ref="HEAD", output_dir=tmp_path / "prod-out")


def test_rejects_forbidden_rewrites_and_tampered_staging(tmp_path: Path):
    mod = _load_module()
    repo = _create_synthetic_repo(tmp_path)
    good_out = tmp_path / "good"
    mod.stage_auth_preview(repo_root=repo, ref="HEAD", output_dir=good_out)

    # Tamper checks on validate_staging_dir.
    (good_out / ".env").write_text("TOKEN=1\n", encoding="utf-8")
    with pytest.raises(mod.StagingError, match="Forbidden file"):
        mod.validate_staging_dir(good_out)
    (good_out / ".env").unlink()

    (good_out / "api/extra.ts").write_text("export default () => {};\n", encoding="utf-8")
    with pytest.raises(mod.StagingError, match="Unexpected public endpoint"):
        mod.validate_staging_dir(good_out)
    (good_out / "api/extra.ts").unlink()

    (good_out / "vercel.json").write_text(
        json.dumps(
            {
                **json.loads((good_out / "vercel.json").read_text("utf-8")),
                "redirects": [{"source": "/", "destination": "https://studywithaura.vercel.app/"}],
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(mod.StagingError, match="redirects"):
        mod.validate_staging_dir(good_out)

    # Commit with forbidden proxy rewrite must fail closed.
    preview_vj = repo / "backend/preview_api/vercel.json"
    cfg = json.loads(preview_vj.read_text("utf-8"))
    cfg["rewrites"].append(
        {"source": "/api/:path*", "destination": "https://studywithaura.vercel.app/api/:path*"}
    )
    preview_vj.write_text(json.dumps(cfg), encoding="utf-8")
    _git(repo, "add", "backend/preview_api/vercel.json")
    _git(repo, "commit", "-m", "bad rewrite")
    with pytest.raises(mod.StagingError, match="Unexpected rewrite"):
        mod.stage_auth_preview(repo_root=repo, ref="HEAD", output_dir=tmp_path / "bad-rewrite")

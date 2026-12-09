from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.core.config import Settings


def test_offline_demo_mode_boots_without_cloud_credentials() -> None:
    settings = Settings(_env_file=None, offline_demo_mode=True)  # type: ignore[call-arg]
    assert settings.offline_demo_mode is True
    assert "http://localhost:3000" in settings.frontend_origins_list
    assert settings.cors_expose_headers_list == [
        "Accept-Ranges",
        "Content-Range",
        "Content-Length",
        "ETag",
        "Retry-After",
    ]
    assert settings.max_upload_mb == 40
    assert settings.max_pdf_pages == 500
    assert settings.max_ocr_pages == 40
    assert settings.max_user_storage_mb == 100
    assert settings.max_user_sources == 10
    assert settings.max_global_object_storage_mb == 4500
    assert settings.max_global_db_usage_mb == 850
    assert settings.embedding_dimensions == 768
    assert settings.abstention_threshold is None


def test_live_mode_rejects_missing_or_placeholder_credentials() -> None:
    with pytest.raises(ValidationError) as exc_info:
        Settings(
            _env_file=None,  # type: ignore[call-arg]
            offline_demo_mode=False,
            database_url="postgresql+asyncpg://USER:PASSWORD@HOST/DBNAME?sslmode=require",
            neon_auth_issuer="https://your-neon-auth-issuer",
            neon_auth_audience="your-api-audience",
            neon_auth_jwks_url="https://your-neon-auth-jwks-url",
            object_storage_endpoint="https://your-neon-s3-endpoint",
            object_storage_access_key_id="replace-me",
            object_storage_secret_access_key="replace-me",
        )
    msg = str(exc_info.value)
    assert "DATABASE_URL" in msg
    assert "NEON_AUTH_JWKS_URL" in msg
    assert "OBJECT_STORAGE_SECRET_ACCESS_KEY" in msg


def test_abstention_threshold_parses_placeholder_and_float() -> None:
    placeholder = Settings(
        _env_file=None,  # type: ignore[call-arg]
        offline_demo_mode=True,
        abstention_threshold="configure-after-evaluation",  # type: ignore[arg-type]
    )
    assert placeholder.abstention_threshold is None

    numeric = Settings(
        _env_file=None,  # type: ignore[call-arg]
        offline_demo_mode=True,
        abstention_threshold="0.018",  # type: ignore[arg-type]
    )
    assert numeric.abstention_threshold == pytest.approx(0.018)


def test_ocr_limit_cannot_exceed_pdf_page_limit() -> None:
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,  # type: ignore[call-arg]
            offline_demo_mode=True,
            max_pdf_pages=20,
            max_ocr_pages=40,
        )


def test_secret_fields_are_redacted_in_repr() -> None:
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        offline_demo_mode=True,
        groq_api_key="gsk_super_secret_value",
        gemini_api_key="gem_super_secret_value",
    )
    dumped = repr(settings)
    assert "gsk_super_secret_value" not in dumped
    assert "gem_super_secret_value" not in dumped


def test_gemini_web_search_provider_is_rejected() -> None:
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,  # type: ignore[call-arg]
            offline_demo_mode=True,
            web_search_provider="gemini",  # type: ignore[arg-type]
        )

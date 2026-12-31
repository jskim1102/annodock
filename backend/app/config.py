"""Validated runtime configuration loaded from the project environment."""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Any

from pydantic import AnyHttpUrl, Field, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict


PROJECT_ENV_FILE = Path(__file__).resolve().parents[2] / ".env"
BACKEND_ROOT = Path(__file__).resolve().parents[1]


def _comma_separated(value: Any) -> tuple[str, ...]:
    if isinstance(value, str):
        return tuple(item.strip() for item in value.split(",") if item.strip())
    if isinstance(value, (list, tuple, set, frozenset)):
        return tuple(str(item).strip() for item in value if str(item).strip())
    raise ValueError("expected a comma-separated string")


class Settings(BaseSettings):
    """Fail-closed settings shared by HTTP and background worker code."""

    model_config = SettingsConfigDict(
        env_file=PROJECT_ENV_FILE,
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    database_url: str = Field(min_length=1)
    auth_base_url: AnyHttpUrl
    # Read-only directory lookups (emails, signup dates) for the admin
    # dashboard; the auth-service module itself stays untouched.
    auth_database_url: str | None = Field(default=None)
    storage_dir: Path
    # Blank disables NAS imports. The source is always read-only.
    market_source_root: str = ""
    market_nas_root: str = ""
    market_source_aliases: dict[str, str] = Field(default_factory=dict)
    # The separately served market API shares storage and the DB with the app.
    market_import_worker_only: bool = False
    cors_origins: Annotated[tuple[str, ...], NoDecode]
    max_zip_bytes: int = Field(gt=0)
    max_extracted_bytes: int = Field(gt=0)
    max_file_count: int = Field(gt=0)
    max_compression_ratio: float = Field(gt=0)
    disk_headroom_factor: float = Field(gt=0)
    allowed_image_exts: Annotated[tuple[str, ...], NoDecode]
    quota_bytes_per_user: int = Field(default=10 * 1024**3, gt=0)
    quota_bytes_per_team: int = Field(default=10 * 1024**3, gt=0)
    team_create_limit: int = Field(default=2, ge=0)
    run_artifact_keep_count: int = Field(default=10, ge=0)
    run_artifact_keep_days: int = Field(default=30, ge=0)
    upload_gc_ttl_hours: int = Field(default=72, gt=0)
    upload_gc_resolution_ttl_days: int = Field(default=7, gt=0)
    ingest_batch_size: int = Field(default=2_000, ge=1, le=10_000)
    dataset_max_images: int = Field(default=5_000, ge=1, le=100_000)

    @field_validator("market_source_aliases")
    @classmethod
    def validate_market_source_aliases(cls, aliases: dict[str, str]) -> dict[str, str]:
        if len(aliases) != len(set(aliases.values())):
            raise ValueError("Each legacy market source must identify a single NAS folder")
        for path, source in aliases.items():
            parts = [*path.split("/"), source]
            if "/" in source or len(source) > 255 or any(
                not part or part.startswith(".") or "\\" in part or "\x00" in part for part in parts
            ):
                raise ValueError("Expected a relative NAS folder path and a legacy source folder name")
        return aliases

    @field_validator("auth_database_url", mode="after")
    @classmethod
    def docker_auth_database_url(cls, value: str | None) -> str | None:
        """.env keeps the host address; a docker container reaches the shared pg by its network name."""
        if value and os.getenv("ANNODOCK_RUNTIME") == "docker":
            port = os.getenv("HARNESS_PG_PORT", "5435")
            for host in ("127.0.0.1", "localhost"):
                value = value.replace(f"@{host}:{port}/", "@harness-shared-postgres:5432/")
            return value
        return value

    @field_validator("storage_dir", mode="after")
    @classmethod
    def resolve_storage_dir(cls, value: Path) -> Path:
        """Make STORAGE_DIR independent from the caller's working directory."""
        expanded = value.expanduser()
        if not expanded.is_absolute():
            expanded = BACKEND_ROOT / expanded
        return expanded.resolve()

    @field_validator("cors_origins", mode="before")
    @classmethod
    def parse_cors_origins(cls, value: Any) -> tuple[str, ...]:
        origins = _comma_separated(value)
        if not origins:
            raise ValueError("CORS_ORIGINS must contain at least one origin")
        return origins

    @field_validator("allowed_image_exts", mode="before")
    @classmethod
    def parse_allowed_image_exts(cls, value: Any) -> tuple[str, ...]:
        extensions = tuple(
            extension.removeprefix(".").lower()
            for extension in _comma_separated(value)
        )
        if not extensions:
            raise ValueError("ALLOWED_IMAGE_EXTS must not be empty")
        if len(extensions) != len(set(extensions)):
            raise ValueError("ALLOWED_IMAGE_EXTS must not contain duplicates")
        return extensions


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()

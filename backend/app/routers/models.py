"""Trusted preset model discovery endpoint."""

from __future__ import annotations
from typing import Literal

from fastapi import APIRouter

from app.inference.models_dir import list_all_models


router = APIRouter(prefix="/api/models", tags=["models"])


@router.get("")
async def list_models(label_type: Literal["bbox", "polygon"] = "bbox") -> list[dict[str, str | float | None]]:
    return list_all_models(label_type)

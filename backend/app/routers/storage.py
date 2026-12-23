"""Authenticated storage quota summary."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.deps import CurrentWorkspaceDep
from app.services.quota import get_referenced_bytes, quota_status


router = APIRouter(prefix="/api/storage", tags=["storage"])


class StorageQuotaResponse(BaseModel):
    used_bytes: int
    workspace_used_bytes: int
    referenced_bytes: int
    limit_bytes: int | None
    team_limit_bytes: int | None


@router.get("", response_model=StorageQuotaResponse)
async def storage_quota(
    request: Request,
    response: Response,
    current_workspace: CurrentWorkspaceDep,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> StorageQuotaResponse:
    status = await quota_status(
        session,
        current_workspace.id,
        settings=request.app.state.settings,
        required_bytes=0,
    )
    response.headers["Cache-Control"] = "private, no-store"
    limit = None if status.is_market else status.limit_bytes
    return StorageQuotaResponse(
        used_bytes=status.used_bytes,
        workspace_used_bytes=status.used_bytes,
        referenced_bytes=await get_referenced_bytes(session, current_workspace.id),
        limit_bytes=limit,
        team_limit_bytes=limit if current_workspace.kind == "team" else None,
    )

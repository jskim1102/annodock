"""Workspace and member management using the path's workspace scope."""

from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.deps import (
    CurrentUserDep,
    PathOwnerWorkspaceDep,
    PathMemberWorkspaceDep,
    ensure_personal_workspace,
    workspace_role,
)
from app.models import Workspace, WorkspaceMember, WorkspaceStorage
from app.services import quota
from app.services.admin import load_member_identities
from app.services.invites import create_workspace_invite, rotate_workspace_invites
from app.services.workspaces import (
    create_team_workspace,
    delete_team_workspace,
    remove_workspace_member,
    team_workspace,
    transfer_workspace_owner,
)

router = APIRouter(prefix="/api/workspaces", tags=["workspaces"])
Session = Annotated[AsyncSession, Depends(get_session)]


class WorkspaceName(BaseModel):
    name: str = Field(min_length=1, max_length=255)

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        name = value.strip()
        if not name:
            raise ValueError("워크스페이스 이름을 입력해 주세요.")
        return name


class WorkspaceCreate(WorkspaceName):
    model_config = ConfigDict(extra="forbid")


class WorkspaceRow(BaseModel):
    id: int
    kind: str
    name: str
    role: str
    team_limit_bytes: int | None = None
    is_market: Literal[True] | None = None


class WorkspaceList(BaseModel):
    items: list[WorkspaceRow]


class OwnerTransfer(BaseModel):
    user_id: int = Field(gt=0, le=2**31 - 1, strict=True)


class MemberRow(BaseModel):
    user_id: int
    role: str
    email: str | None
    username: str | None
    joined_at: datetime


class MemberList(BaseModel):
    items: list[MemberRow]


def _workspace_row(
    workspace: Workspace, role: str, team_limit_bytes: int | None = None, is_market: bool = False,
) -> WorkspaceRow:
    return WorkspaceRow(
        id=workspace.id, kind=workspace.kind, name=workspace.name, role=workspace_role(role),
        team_limit_bytes=team_limit_bytes if workspace.kind == "team" and not is_market else None,
        is_market=True if is_market else None,
    )


@router.get("", response_model=WorkspaceList, response_model_exclude_none=True)
async def list_workspaces(request: Request, current_user: CurrentUserDep, session: Session) -> WorkspaceList:
    await ensure_personal_workspace(session, current_user.id)
    await session.commit()
    rows = (await session.execute(
        select(Workspace, WorkspaceMember.role, WorkspaceStorage.quota_limit_bytes,
               Workspace.id.in_(quota.market_storage_ids()))
        .join(WorkspaceMember, WorkspaceMember.workspace_id == Workspace.id)
        .outerjoin(WorkspaceStorage, WorkspaceStorage.workspace_id == Workspace.id)
        .where(WorkspaceMember.user_id == current_user.id)
        .order_by(Workspace.kind == "team", Workspace.id)
    )).all()
    default_limit = request.app.state.settings.quota_bytes_per_team
    return WorkspaceList(items=[
        _workspace_row(workspace, role, limit or default_limit, is_market)
        for workspace, role, limit, is_market in rows
    ])


@router.post("", status_code=201, response_model=WorkspaceRow, response_model_exclude_none=True)
async def create_workspace(
    body: WorkspaceCreate, request: Request, current_user: CurrentUserDep, session: Session,
) -> WorkspaceRow:
    workspace = await create_team_workspace(
        session, user_id=current_user.id, name=body.name,
        limit=request.app.state.settings.team_create_limit,
    )
    await create_workspace_invite(
        session, workspace_id=workspace.id, user_id=current_user.id, storage_dir=request.app.state.settings.storage_dir,
    )
    await session.commit()
    return _workspace_row(workspace, "owner", request.app.state.settings.quota_bytes_per_team)


@router.patch("/{workspace_id}", response_model=WorkspaceRow, response_model_exclude_none=True)
async def rename_workspace(
    workspace_id: int, body: WorkspaceName,
    current_workspace: PathOwnerWorkspaceDep, session: Session,
) -> WorkspaceRow:
    workspace = await team_workspace(session, current_workspace.id)
    workspace.name = body.name
    await session.commit()
    return _workspace_row(workspace, current_workspace.role)


@router.delete("/{workspace_id}", status_code=204)
async def delete_workspace(
    workspace_id: int, current_workspace: PathOwnerWorkspaceDep, session: Session,
) -> Response:
    await delete_team_workspace(session, current_workspace.id)
    await session.commit()
    return Response(status_code=204)


@router.post("/{workspace_id}/owner", response_model=WorkspaceRow, response_model_exclude_none=True)
async def transfer_owner(
    workspace_id: int, body: OwnerTransfer, current_workspace: PathOwnerWorkspaceDep,
    current_user: CurrentUserDep, session: Session,
) -> WorkspaceRow:
    await transfer_workspace_owner(
        session, workspace_id=current_workspace.id,
        actor_id=current_user.id, user_id=body.user_id,
    )
    workspace = await team_workspace(session, current_workspace.id)
    await session.commit()
    return _workspace_row(workspace, "owner" if current_user.id == body.user_id else "editor")


@router.get("/{workspace_id}/members", response_model=MemberList)
async def list_members(
    workspace_id: int, request: Request,
    current_workspace: PathMemberWorkspaceDep, session: Session,
) -> MemberList:
    members = (await session.scalars(
        select(WorkspaceMember).where(
            WorkspaceMember.workspace_id == current_workspace.id,
        ).order_by(WorkspaceMember.created_at, WorkspaceMember.user_id)
    )).all()
    try:
        identities = await load_member_identities(
            request.app.state.settings.auth_database_url, [member.user_id for member in members],
        )
    except RuntimeError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error
    items = []
    for member in members:
        email, username = identities.get(member.user_id, (None, None))
        items.append(MemberRow(
            user_id=member.user_id, role=workspace_role(member.role), joined_at=member.created_at,
            email=email, username=username,
        ))
    return MemberList(items=items)


@router.delete("/{workspace_id}/members/me", status_code=204)
async def leave_workspace(
    workspace_id: int, current_workspace: PathMemberWorkspaceDep,
    current_user: CurrentUserDep, session: Session,
) -> Response:
    await remove_workspace_member(
        session, workspace_id=current_workspace.id, user_id=current_user.id, leaving=True,
    )
    await session.commit()
    return Response(status_code=204)


@router.delete("/{workspace_id}/members/{user_id}", status_code=204)
async def delete_member(
    workspace_id: int, user_id: int, request: Request,
    current_workspace: PathOwnerWorkspaceDep, current_user: CurrentUserDep, session: Session,
) -> Response:
    await remove_workspace_member(session, workspace_id=current_workspace.id, user_id=user_id)
    await rotate_workspace_invites(
        session, workspace_id=current_workspace.id, user_id=current_user.id,
        storage_dir=request.app.state.settings.storage_dir,
    )
    await session.commit()
    return Response(status_code=204)

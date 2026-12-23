"""Hashed invitation links and membership changes in one transaction."""

import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
import os
from pathlib import Path
import secrets
from tempfile import NamedTemporaryFile

from cryptography.fernet import Fernet, InvalidToken
from fastapi import HTTPException
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Workspace, WorkspaceInvite, WorkspaceMember
from app.services.workspaces import team_workspace


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _invite_cipher(storage_dir: Path, *, create: bool = False) -> Fernet:
    key = storage_dir / ".invite-key"
    if create and not key.exists():
        storage_dir.mkdir(parents=True, exist_ok=True)
        # Publish a complete 0600 key without overwriting another process's first key.
        with NamedTemporaryFile(dir=storage_dir) as tmp:
            tmp.write(Fernet.generate_key())
            tmp.flush()
            os.fsync(tmp.fileno())
            try:
                os.link(tmp.name, key)
            except FileExistsError:
                pass
    return Fernet(key.read_bytes())


def invite_urls(storage_dir: Path, invites: list[WorkspaceInvite]) -> dict[int, str]:
    if not any(invite.encrypted_token for invite in invites):
        return {}
    try:
        cipher = _invite_cipher(storage_dir)
    except FileNotFoundError:
        return {}
    urls = {}
    for invite in invites:
        if not invite.encrypted_token:
            continue
        try:
            token = cipher.decrypt(invite.encrypted_token).decode()
        except InvalidToken:
            continue
        if _token_hash(token) == invite.token_hash:
            urls[invite.id] = f"/invites/{token}"
    return urls


def _available_to_new_member(invite: WorkspaceInvite) -> None:
    if invite.expires_at is not None and invite.expires_at <= datetime.now(timezone.utc):
        raise HTTPException(status_code=410, detail={"code": "invite_expired"})
    if invite.max_uses is not None and invite.uses >= invite.max_uses:
        raise HTTPException(status_code=410, detail={"code": "invite_exhausted"})


async def create_workspace_invite(
    session: AsyncSession, *, workspace_id: int, user_id: int, storage_dir: Path,
    expires_in_days: int | None = None, max_uses: int | None = None,
) -> tuple[WorkspaceInvite, str]:
    await team_workspace(session, workspace_id)
    cipher = await asyncio.to_thread(_invite_cipher, storage_dir, create=True)
    token = secrets.token_urlsafe(32)
    invite = WorkspaceInvite(
        workspace_id=workspace_id, role="editor", token_hash=_token_hash(token),
        encrypted_token=cipher.encrypt(token.encode()),
        created_by=user_id,
        expires_at=datetime.now(timezone.utc) + timedelta(days=expires_in_days) if expires_in_days is not None else None,
        max_uses=max_uses, uses=0,
    )
    session.add(invite)
    await session.flush()
    return invite, token


# Existing admin links issued by the owner grant ordinary team membership.
_JOINABLE_INVITE_ROLES = ("editor", "admin")


async def active_workspace_invites(
    session: AsyncSession, workspace_id: int,
) -> list[WorkspaceInvite]:
    await team_workspace(session, workspace_id)
    return list((await session.scalars(
        select(WorkspaceInvite).where(
            WorkspaceInvite.workspace_id == workspace_id,
            WorkspaceInvite.role.in_(_JOINABLE_INVITE_ROLES),
            WorkspaceInvite.created_by.in_(select(WorkspaceMember.user_id).where(
                WorkspaceMember.workspace_id == workspace_id,
                WorkspaceMember.role == "owner",
            )),
            WorkspaceInvite.revoked_at.is_(None),
            or_(WorkspaceInvite.expires_at.is_(None), WorkspaceInvite.expires_at > datetime.now(timezone.utc)),
            or_(WorkspaceInvite.max_uses.is_(None),
                WorkspaceInvite.uses < WorkspaceInvite.max_uses),
        ).order_by(WorkspaceInvite.created_at.desc(), WorkspaceInvite.id.desc())
    )).all())


async def rotate_workspace_invites(
    session: AsyncSession, *, workspace_id: int, user_id: int, storage_dir: Path,
) -> None:
    """Retire every usable link and reissue the default one if it was on.

    A removed member may still hold any of them. The caller holds the team lock.
    """
    invites = await active_workspace_invites(session, workspace_id)
    for invite in invites:
        invite.revoked_at = datetime.now(timezone.utc)
    if any(invite.expires_at is None and invite.max_uses is None for invite in invites):
        await create_workspace_invite(
            session, workspace_id=workspace_id, user_id=user_id, storage_dir=storage_dir,
        )


async def revoke_workspace_invite(
    session: AsyncSession, *, workspace_id: int, invite_id: int,
) -> None:
    await team_workspace(session, workspace_id)
    if not 0 < invite_id <= 2**31 - 1:
        raise HTTPException(status_code=404, detail="초대 링크를 찾을 수 없습니다.")
    invite = await session.scalar(
        select(WorkspaceInvite).where(
            WorkspaceInvite.id == invite_id,
            WorkspaceInvite.workspace_id == workspace_id,
            WorkspaceInvite.revoked_at.is_(None),
        ).with_for_update()
    )
    if invite is None:
        raise HTTPException(status_code=404, detail="초대 링크를 찾을 수 없습니다.")
    invite.revoked_at = datetime.now(timezone.utc)


async def _invite_context(
    session: AsyncSession, token: str, *, lock: bool,
) -> tuple[WorkspaceInvite, Workspace]:
    token_hash = _token_hash(token)
    workspace_id = await session.scalar(
        select(WorkspaceInvite.workspace_id).where(WorkspaceInvite.token_hash == token_hash)
    )
    if workspace_id is None:
        raise HTTPException(status_code=404, detail="초대 링크를 찾을 수 없습니다.")
    workspace_query = select(Workspace).where(Workspace.id == workspace_id)
    if lock:
        # Revoke and team deletion already lock the workspace before its
        # invitation rows. Acceptance takes the same order to avoid deadlocks.
        workspace_query = workspace_query.with_for_update()
    workspace = await session.scalar(workspace_query)
    if workspace is None or workspace.kind != "team":
        raise HTTPException(status_code=404, detail="초대 링크를 찾을 수 없습니다.")
    invite_query = select(WorkspaceInvite).where(
        WorkspaceInvite.token_hash == token_hash,
        WorkspaceInvite.workspace_id == workspace_id,
    )
    if lock:
        invite_query = invite_query.with_for_update()
    invite = await session.scalar(invite_query)
    if invite is None:
        raise HTTPException(status_code=404, detail="초대 링크를 찾을 수 없습니다.")
    creator_role = await session.scalar(select(WorkspaceMember.role).where(
        WorkspaceMember.workspace_id == workspace_id,
        WorkspaceMember.user_id == invite.created_by,
    ))
    # Check eligibility before the already-member shortcut, so a removed
    # creator cannot recover their previous role through their own link.
    if creator_role != "owner" or invite.role not in _JOINABLE_INVITE_ROLES:
        raise HTTPException(status_code=410, detail={"code": "invite_revoked"})
    if invite.revoked_at is not None:
        raise HTTPException(status_code=404, detail="초대 링크를 찾을 수 없습니다.")
    return invite, workspace


async def preview_workspace_invite(
    session: AsyncSession, *, token: str, user_id: int,
) -> tuple[WorkspaceInvite, Workspace, WorkspaceMember | None]:
    invite, workspace = await _invite_context(session, token, lock=False)
    member = await session.get(WorkspaceMember, (workspace.id, user_id))
    if member is None:
        _available_to_new_member(invite)
    return invite, workspace, member


async def accept_workspace_invite(
    session: AsyncSession, *, token: str, user_id: int,
) -> tuple[int, str, bool]:
    invite, workspace = await _invite_context(session, token, lock=True)
    member = await session.get(WorkspaceMember, (workspace.id, user_id))
    if member is not None:
        # A successful last-use acceptance must be safely retryable. Existing
        # members retain their current role even when this link grants another.
        return workspace.id, member.role, True
    _available_to_new_member(invite)
    session.add(WorkspaceMember(
        workspace_id=workspace.id, user_id=user_id, role="editor",
    ))
    invite.uses += 1
    await session.flush()
    return workspace.id, "editor", False

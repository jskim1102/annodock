"""Admin dashboard queries and account administration (F26).

Account identity (email, signup time) lives in the auth-service database.
This module keeps two concerns apart: admin membership is a row in this
project's ``admin_users`` table, while directory rows are fetched from the
auth database over a dedicated engine. That engine runs SELECTs, with one
deliberate exception: ``delete_auth_account`` removes an account (and its
dependent auth rows) when an admin deletes a user.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import func, select, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine

from app.models import AdminUser, Workspace, WorkspaceMember, WorkspaceStorage


@dataclass(frozen=True, slots=True)
class WorkspaceUsageRow:
    id: int
    kind: str
    name: str
    user_id: int
    role: str
    bytes_used: int
    quota_limit_bytes: int | None


async def load_workspace_usage(session: AsyncSession) -> list[WorkspaceUsageRow]:
    """Read memberships without creating storage for unused workspaces."""
    rows = await session.execute(select(
        Workspace.id, Workspace.kind, Workspace.name,
        WorkspaceMember.user_id, WorkspaceMember.role,
        func.coalesce(WorkspaceStorage.bytes_used, 0),
        WorkspaceStorage.quota_limit_bytes,
    ).join(WorkspaceMember, WorkspaceMember.workspace_id == Workspace.id)
     .outerjoin(WorkspaceStorage, WorkspaceStorage.workspace_id == Workspace.id)
     .order_by(Workspace.id, WorkspaceMember.user_id))
    return [WorkspaceUsageRow(*row) for row in rows]


async def load_workspace_totals(session: AsyncSession, default_limit_bytes: int):
    """One row per workspace, including empty and directory-orphan workspaces."""
    used = func.coalesce(WorkspaceStorage.bytes_used, 0)
    rows = await session.execute(
        select(
            Workspace.id, Workspace.kind, Workspace.name,
            used.label("bytes_used"),
            func.coalesce(WorkspaceStorage.quota_limit_bytes, default_limit_bytes).label("limit_bytes"),
            WorkspaceStorage.quota_limit_bytes.is_not(None).label("quota_override"),
            func.max(WorkspaceMember.user_id).filter(WorkspaceMember.role == "owner").label("owner_user_id"),
            func.count(WorkspaceMember.user_id).label("member_count"),
        )
        .outerjoin(WorkspaceMember, WorkspaceMember.workspace_id == Workspace.id)
        .outerjoin(WorkspaceStorage, WorkspaceStorage.workspace_id == Workspace.id)
        .group_by(Workspace.id, WorkspaceStorage.bytes_used, WorkspaceStorage.quota_limit_bytes)
        .order_by(used.desc(), Workspace.id)
    )
    return rows.mappings().all()


@dataclass(frozen=True, slots=True)
class AuthDirectoryUser:
    """One auth-service account as shown on the dashboard."""

    id: int
    email: str | None
    username: str | None
    created_at: datetime
    login_methods: tuple[str, ...]


def _login_methods(has_password: bool, providers: list[str] | None) -> tuple[str, ...]:
    """Collapse identity rows into display labels; 'local' means password."""

    methods: list[str] = []
    if has_password or (providers and "local" in providers):
        methods.append("이메일")
    for provider in sorted(set(providers or [])):
        if provider != "local":
            methods.append(provider)
    return tuple(methods)


_auth_engine: AsyncEngine | None = None
_auth_engine_url: str | None = None


async def is_admin(session: AsyncSession, user_id: int) -> bool:
    """Return whether the requesting user holds an admin grant."""

    grant = await session.scalar(
        select(AdminUser.user_id).where(AdminUser.user_id == user_id)
    )
    return grant is not None


def _engine_for(auth_database_url: str) -> AsyncEngine:
    global _auth_engine, _auth_engine_url
    if _auth_engine is None or _auth_engine_url != auth_database_url:
        stale = _auth_engine
        _auth_engine = create_async_engine(
            auth_database_url, pool_pre_ping=True, pool_size=2
        )
        _auth_engine_url = auth_database_url
        if stale is not None:
            # Old pool is disposed asynchronously; nothing awaits it because
            # the swap happens mid-request — dispose_auth_engine() at app
            # shutdown covers the final instance.
            import asyncio

            asyncio.get_running_loop().create_task(stale.dispose())
    return _auth_engine


async def dispose_auth_engine() -> None:
    """Release the lazily-created auth-directory pool (app lifespan exit)."""

    global _auth_engine, _auth_engine_url
    if _auth_engine is not None:
        await _auth_engine.dispose()
        _auth_engine = None
        _auth_engine_url = None


async def load_auth_directory(
    auth_database_url: str | None,
) -> list[AuthDirectoryUser]:
    """Fetch every account from the auth database, newest first.

    Raises RuntimeError when the directory is not configured — the router
    turns that into a 503 so a wiring gap never reads as "no users".
    """

    if not auth_database_url:
        raise RuntimeError("AUTH_DATABASE_URL is not configured")
    engine = _engine_for(auth_database_url)
    try:
        return await _query_directory(engine)
    except (SQLAlchemyError, OSError) as error:
        # A real outage (host down, bad credentials) must surface as the
        # documented 503, not an opaque 500 via the DBAPIError handler.
        raise RuntimeError(f"auth directory unavailable: {error}") from error


async def auth_directory_summary(
    auth_database_url: str | None, *, count_users: bool,
) -> int | None:
    """Keep the directory availability gate on workspace reads and writes."""
    if not auth_database_url:
        raise RuntimeError("AUTH_DATABASE_URL is not configured")
    sql = (
        "SELECT count(*) FROM users" if count_users else
        "SELECT u.id, ai.provider FROM users u LEFT JOIN auth_identities ai ON ai.user_id = u.id LIMIT 0"
    )
    try:
        async with _engine_for(auth_database_url).connect() as connection:
            return await connection.scalar(text(sql))
    except (SQLAlchemyError, OSError) as error:
        raise RuntimeError(f"auth directory unavailable: {error}") from error


async def load_member_identities(
    auth_database_url: str | None, user_ids: list[int],
) -> dict[int, tuple[str | None, str | None]]:
    if not user_ids:
        return {}
    if not auth_database_url:
        raise RuntimeError("AUTH_DATABASE_URL is not configured")
    try:
        async with _engine_for(auth_database_url).connect() as connection:
            rows = await connection.execute(
                text("SELECT id, email, username FROM users WHERE id = ANY(:ids)"),
                {"ids": user_ids},
            )
            return {user_id: (email, username) for user_id, email, username in rows}
    except (SQLAlchemyError, OSError) as error:
        raise RuntimeError(f"auth directory unavailable: {error}") from error


async def delete_auth_account(
    auth_database_url: str | None,
    user_id: int,
) -> None:
    """Delete one auth-service account and its dependent rows.

    The auth schema has no ON DELETE CASCADE, so child tables go first.
    Raises RuntimeError on outage/misconfiguration, mirroring
    ``load_auth_directory``.
    """

    if not auth_database_url:
        raise RuntimeError("AUTH_DATABASE_URL is not configured")
    engine = _engine_for(auth_database_url)
    try:
        async with engine.begin() as connection:
            for child in (
                "refresh_tokens",
                "password_resets",
                "oauth_codes",
                "auth_identities",
                # Email signups leave a row here even after verification.
                "email_verifications",
            ):
                await connection.execute(
                    text(f"DELETE FROM {child} WHERE user_id = :user_id"),
                    {"user_id": user_id},
                )
            await connection.execute(
                text("DELETE FROM users WHERE id = :user_id"),
                {"user_id": user_id},
            )
    except (SQLAlchemyError, OSError) as error:
        raise RuntimeError(
            f"auth account deletion failed: {error}"
        ) from error


async def _query_directory(engine: AsyncEngine) -> list[AuthDirectoryUser]:
    async with engine.connect() as connection:
        rows = await connection.execute(
            text(
                "SELECT u.id, u.email, u.username, u.created_at,"
                " (u.password_hash IS NOT NULL) AS has_password,"
                " array_remove(array_agg(DISTINCT ai.provider), NULL)"
                " AS providers"
                " FROM users u"
                " LEFT JOIN auth_identities ai ON ai.user_id = u.id"
                " GROUP BY u.id"
                " ORDER BY u.created_at DESC, u.id DESC"
            )
        )
        return [
            AuthDirectoryUser(
                id=row.id,
                email=row.email,
                username=row.username,
                created_at=row.created_at,
                login_methods=_login_methods(
                    bool(row.has_password), list(row.providers or [])
                ),
            )
            for row in rows
        ]

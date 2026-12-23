from __future__ import annotations

import asyncio

import httpx
import pytest
from fastapi import HTTPException

from app.deps import ensure_personal_workspace
from app.models import WorkspaceStorage
from app.services.quota import (
    charge_storage, decrease_bytes_used, increase_bytes_used, quota_status, set_quota_limit,
)
from app.services.workspaces import create_team_workspace


pytestmark = pytest.mark.asyncio

QUOTA_LIMIT_BYTES = 5 * 1024**3
NEW_OWNER_ID = 61_001
ACCOUNTED_OWNER_ID = 61_002
ACCOUNTED_BYTES = 1_234_567


def _set_quota_limit(app) -> None:
    app.state.settings = app.state.settings.model_copy(
        update={"quota_bytes_per_user": QUOTA_LIMIT_BYTES}
    )


async def test_storage_quota_requires_authentication(app) -> None:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://test",
    ) as unauthenticated_client:
        response = await unauthenticated_client.get("/api/storage")

    assert response.status_code == 401


async def test_storage_quota_returns_zero_for_a_new_user(
    app,
    client: httpx.AsyncClient,
    auth_headers,
) -> None:
    _set_quota_limit(app)

    response = await client.get(
        "/api/storage",
        headers=auth_headers(NEW_OWNER_ID),
    )

    assert response.status_code == 200
    assert response.json() == {
        "used_bytes": 0,
        "workspace_used_bytes": 0,
        "referenced_bytes": 0,
        "limit_bytes": QUOTA_LIMIT_BYTES,
        "team_limit_bytes": None,
    }


async def test_storage_quota_reflects_the_persisted_counter(
    app,
    client: httpx.AsyncClient,
    auth_headers,
) -> None:
    _set_quota_limit(app)
    async with app.state.session_factory() as session:
        workspace = await ensure_personal_workspace(session, ACCOUNTED_OWNER_ID)
        used_bytes = await increase_bytes_used(
            session,
            workspace.id,
            ACCOUNTED_BYTES,
        )
        await session.commit()
    assert used_bytes == ACCOUNTED_BYTES

    response = await client.get(
        "/api/storage",
        headers=auth_headers(ACCOUNTED_OWNER_ID),
    )

    assert response.status_code == 200
    assert response.json() == {
        "used_bytes": ACCOUNTED_BYTES,
        "workspace_used_bytes": ACCOUNTED_BYTES,
        "referenced_bytes": 0,
        "limit_bytes": QUOTA_LIMIT_BYTES,
        "team_limit_bytes": None,
    }


async def test_storage_quota_returns_the_users_persisted_override(
    app,
    client: httpx.AsyncClient,
    auth_headers,
) -> None:
    _set_quota_limit(app)
    override = 12 * 1024**3
    async with app.state.session_factory() as session:
        workspace = await ensure_personal_workspace(session, ACCOUNTED_OWNER_ID)
        await set_quota_limit(session, workspace.id, override)
        await session.commit()

    response = await client.get(
        "/api/storage",
        headers=auth_headers(ACCOUNTED_OWNER_ID),
    )

    assert response.status_code == 200
    assert response.json() == {
        "used_bytes": 0,
        "workspace_used_bytes": 0,
        "referenced_bytes": 0,
        "limit_bytes": override,
        "team_limit_bytes": None,
    }


async def test_personal_and_two_teams_have_independent_balances(app, client, auth_headers):
    owner = 61_005
    gib = 1024**3
    async with app.state.session_factory() as session:
        personal = await ensure_personal_workspace(session, owner)
        a = await create_team_workspace(session, user_id=owner, name="test-team-a", limit=2)
        b = await create_team_workspace(session, user_id=owner, name="test-team-b", limit=2)
        await set_quota_limit(session, personal.id, 300 * gib)
        await charge_storage(session, personal.id, 300 * gib, settings=app.state.settings)
        await charge_storage(session, a.id, 10 * gib, settings=app.state.settings)
        await session.commit()
    for workspace, used, limit in [(personal, 300, 300), (a, 10, 10), (b, 0, 10)]:
        response = await client.get("/api/storage", headers={
            **auth_headers(owner), "X-Workspace-Id": str(workspace.id),
        })
        assert response.status_code == 200
        data = response.json()
        assert data["used_bytes"] == data["workspace_used_bytes"] == used * gib
        assert data["limit_bytes"] == limit * gib


async def test_concurrent_writes_serialize_at_team_limit(app):
    settings = app.state.settings.model_copy(update={"quota_bytes_per_team": 100})
    async with app.state.session_factory() as session:
        team = await create_team_workspace(session, user_id=61_006, name="test-team-limit", limit=2)
        await session.commit()

    async def spend():
        async with app.state.session_factory() as session:
            try:
                await charge_storage(session, team.id, 60, settings=settings)
                await session.commit()
                return 200
            except HTTPException as exc:
                return exc.status_code

    assert sorted(await asyncio.gather(spend(), spend())) == [200, 413]
    async with app.state.session_factory() as session:
        status = await quota_status(session, team.id, settings=settings, required_bytes=40)
        assert status.used_bytes == 60 and status.remaining_bytes == 40 and status.allowed


async def test_counter_adjustments_use_latest_database_value_and_preserve_quota(app):
    async with app.state.session_factory() as first:
        workspace = await ensure_personal_workspace(first, 61_004)
        await set_quota_limit(first, workspace.id, QUOTA_LIMIT_BYTES)
        await first.commit()
        cached = await first.get(WorkspaceStorage, workspace.id)
        assert cached.bytes_used == 0
        async with app.state.session_factory() as second:
            await increase_bytes_used(second, workspace.id, 100)
            await second.commit()
        assert await decrease_bytes_used(first, workspace.id, 30) == 70
        assert cached.bytes_used == 70
        assert await increase_bytes_used(first, workspace.id, 5) == 75
        assert await decrease_bytes_used(first, workspace.id, 100) == 0
        assert cached.quota_limit_bytes == QUOTA_LIMIT_BYTES
        await first.commit()

"""Personal training with projects that now belong to a team."""

import asyncio
from types import SimpleNamespace

import pytest
import pytest_asyncio
from sqlalchemy import select

from app.models import Dataset, Image, MediaObject, RunImage, TrainingRun, WorkspaceMember, WorkspaceStorage
from app.services import training
from app.worker import train_worker
from tests.test_training import _body, _dataset, _host_ready


pytestmark = pytest.mark.asyncio
GIB = 1024**3


@pytest_asyncio.fixture
async def moved(client, app, monkeypatch):
    _host_ready(monkeypatch)
    monkeypatch.setattr(training, "_weight_is_available", lambda _: True)
    team = await client.post("/api/workspaces", json={"name": "test-team"})
    assert team.status_code == 201, team.text
    team_id = team.json()["id"]
    assert team.json()["team_limit_bytes"] == 10 * GIB
    dataset_id = await _dataset(client, app)
    async with app.state.session_factory() as session:
        session.add(WorkspaceMember(workspace_id=team_id, user_id=2, role="editor"))
        project_id = (await session.get(Dataset, dataset_id)).project_id
        await session.merge(WorkspaceStorage(workspace_id=1, bytes_used=270 * GIB, quota_limit_bytes=300 * GIB))
        for media in await session.scalars(select(MediaObject).where(MediaObject.created_by_dataset_id == dataset_id)):
            media.original_bytes = GIB
        await session.commit()
    result = await client.post(f"/api/projects/{project_id}/transfer", json={"target_workspace_id": team_id})
    assert result.status_code == 200, result.text
    assert result.json()["moved_bytes"] == 10 * GIB
    return dataset_id, project_id, team_id


@pytest.mark.parametrize("team_first", [True, False])
async def test_linked_and_local_datasets_train_together_in_personal_workspace(client, app, moved, team_first):
    linked, project, team = moved
    local = await _dataset(client, app)
    for workspace_id, used, limit in [(1, 260, 300), (team, 10, 10)]:
        quota = (await client.get("/api/storage", headers={"X-Workspace-Id": str(workspace_id)})).json()
        assert quota["used_bytes"] == used * GIB and quota["limit_bytes"] == limit * GIB
    first, other = (linked, local) if team_first else (local, linked)
    url = f"/api/datasets/{first}"
    params = {"extra_dataset_ids": [other]}
    inputs = await client.get(f"{url}/training-inputs", params=params)
    assert inputs.status_code == 200, inputs.text
    rows = inputs.json()["datasets"]
    assert [row["id"] for row in rows] == [first, other]
    assert {row["id"]: row["workspace_id"] for row in rows} == {linked: team, local: 1}
    assert [p["classes"][0]["image_count"] for p in inputs.json()["projects"]] == [10, 10]
    selection = {"catalog_versions": inputs.json()["catalog_versions"]}
    recommendation = await client.post(
        f"{url}/training-recommendation", params={**params, "weights": "yolo26n.pt"}, json=selection,
    )
    assert recommendation.status_code == 200, recommendation.text
    assert recommendation.json()["total_images"] == 20
    assert recommendation.json()["total_instances"] == 40
    response = await client.post(f"{url}/train", json=_body(**params, **selection))
    assert response.status_code == 201, response.text
    run_id = response.json()["run_id"]
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        assert run.workspace_id == 1
        assert run.project_datasets[str(project)] == [linked]
        sources = await session.scalars(select(Image.dataset_id).join(RunImage).where(RunImage.run_id == run_id))
        assert sorted(sources) == sorted([local] * 10 + [linked] * 10)
    summary = (await client.get(f"/api/runs?dataset_id={first}")).json()["items"][0]
    assert summary["id"] == run_id
    assert summary["origin_workspace"] == {"kind": "personal", "name": "개인"}
    team_headers = {"X-Workspace-Id": str(team)}
    assert (await client.get(f"/api/runs/{run_id}", headers=team_headers)).status_code == 404
    assert (await client.delete(f"/api/datasets/{linked}", headers=team_headers)).status_code == 409
    blocked = await client.delete(f"/api/projects/{project}?confirm=true", headers=team_headers)
    assert blocked.status_code == 409
    assert "test-training-" not in blocked.text


async def test_team_membership_alone_cannot_mix_unlinked_projects(client, app, auth_headers, moved):
    linked, _, team = moved
    local = await _dataset(client, app)
    headers = {"X-Workspace-Id": str(team)}
    unrelated = await _dataset(client, app, headers=headers)
    assert (await client.get(f"/api/datasets/{linked}/training-inputs", headers=auth_headers(2))).status_code == 404
    for first, other, scope in [(local, unrelated, {}), (linked, local, headers)]:
        url = f"/api/datasets/{first}"
        params = {"extra_dataset_ids": [other]}
        assert (await client.get(f"{url}/training-inputs", params=params, headers=scope)).status_code == 404
        assert (await client.post(f"{url}/train", json=_body(**params), headers=scope)).status_code == 404


async def test_team_role_rechecked_after_preparation(client, app, moved, monkeypatch):
    linked, _, team = moved
    lock_workspace = training.lock_actor_workspace
    locked = []

    async def demote_before_lock(session, workspace_id, actor_id, role):
        locked.append(workspace_id)
        if workspace_id == team:
            demote = await client.post(f"/api/workspaces/{team}/owner", json={"user_id": 2})
            assert demote.status_code == 200
        return await lock_workspace(session, workspace_id, actor_id, role)

    monkeypatch.setattr(training, "lock_actor_workspace", demote_before_lock)
    url = f"/api/datasets/{linked}"
    assert (await client.post(f"{url}/train", json=_body())).status_code == 403
    assert locked == [1, team]
    assert (await client.get(f"{url}/training-inputs")).status_code == 404
    assert (await client.get(f"{url}/training-recommendation?weights=yolo26n.pt")).status_code == 404
    assert (await client.post(f"{url}/train", json=_body())).status_code == 404
    assert not list((app.state.settings.storage_dir / "training-runs").iterdir())


async def test_personal_results_use_archives_only_for_team_images(client, app, moved):
    linked, _, team = moved
    storage = app.state.settings.storage_dir
    async with app.state.session_factory() as session:
        for thumb in await session.scalars(select(Image.thumb_path).where(Image.dataset_id == linked)):
            (storage / thumb).write_bytes(b"thumbnail")
    response = await client.post(f"/api/datasets/{linked}/train", json=_body())
    assert response.status_code == 201, response.text
    run_id = response.json()["run_id"]
    out_dir = storage / "training-runs" / str(run_id)
    weights = out_dir / "workdir" / "train" / "weights"
    weights.mkdir(parents=True)
    trainer = SimpleNamespace(best=weights / "best.pt", last=weights / "last.pt", csv=weights.parent / "results.csv")
    for path in (trainer.best, trainer.last, trainer.csv):
        path.write_bytes(b"result")
    dsn = app.state.settings.database_url.replace("+asyncpg", "", 1)
    assert await asyncio.to_thread(train_worker.complete_run, run_id, 1, dsn, out_dir, trainer, storage_dir=storage)
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        assert run.artifact_bytes > 0
        assert (await session.get(WorkspaceStorage, 1)).bytes_used == 260 * GIB + run.artifact_bytes
        assert (await session.get(WorkspaceStorage, team)).bytes_used == 10 * GIB
    assert (await client.post(f"/api/workspaces/{team}/owner", json={"user_id": 2})).status_code == 200
    assert (await client.delete(f"/api/workspaces/{team}/members/me")).status_code == 204
    url = f"/api/runs/{run_id}/inference-images"
    item = (await client.get(url)).json()["items"][0]["id"]
    thumb_url = f"{url}/{item}/thumb"
    assert (await client.get(thumb_url)).content == b"thumbnail"
    archive = out_dir / "artifacts" / "inference-images"
    archive.rename(out_dir / "saved-archive")
    assert (await client.get(thumb_url)).status_code == 404
    assert (await client.post(f"{url}/{item}")).status_code == 410

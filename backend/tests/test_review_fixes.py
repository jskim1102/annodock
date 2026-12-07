"""Edge cases of the one-dataset upload and of what a finished run leaves on disk."""
import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.models import Dataset, TrainingRun, UploadJob
from app.services import dataset_merge, training
from app.services.upload_drafts import sweep_upload_drafts
from app.worker import train_worker
from tests.test_training import _body, _host_ready, _same_project_datasets
from tests.test_upload_drafts import COMMIT, draft, process, project

pytestmark = pytest.mark.asyncio


async def _drafts(client, app, tmp_path):
    project_id = (await project(client))["id"]
    ids = [await draft(client, project_id) for _ in range(2)]
    for dataset_id in ids:
        await process(app, tmp_path, dataset_id, count=2)
    return ids


async def _run_job(app, job_id):
    await dataset_merge.run_dataset_merge_job(app.state.settings, app.state.session_factory, job_id)
    async with app.state.session_factory() as session:
        return (await session.get(UploadJob, job_id)).state


async def test_dataset_name_may_equal_a_bundle_name(client, app, tmp_path):
    ids = await _drafts(client, app, tmp_path)
    async with app.state.session_factory() as session:
        name = (await session.get(Dataset, ids[0])).name
    response = await client.post(COMMIT, json={"dataset_ids": ids, "name": name})
    assert response.status_code == 200, response.text
    assert await _run_job(app, response.json()["job_id"]) == "done"
    async with app.state.session_factory() as session:
        rows = list(await session.scalars(select(Dataset).where(Dataset.name.startswith(name))))
    assert [(row.name, row.is_placeholder, row.image_count) for row in rows] == [(name, False, 4)]


async def test_sweep_keeps_a_queued_reservation(client, app, tmp_path):
    ids = await _drafts(client, app, tmp_path)
    response = await client.post(COMMIT, json={"dataset_ids": ids, "name": f"test-one-{uuid4().hex}"})
    assert response.status_code == 200, response.text
    reserved = response.json()
    await sweep_upload_drafts(
        app.state.session_factory, storage_dir=app.state.settings.storage_dir,
        now=datetime.now(timezone.utc) + timedelta(days=2),
    )
    kept = [*ids, reserved["datasets"][0]["id"]]
    async with app.state.session_factory() as session:
        assert len(list(await session.scalars(select(Dataset.id).where(Dataset.id.in_(kept))))) == 3
    assert await _run_job(app, reserved["job_id"]) == "done"


async def test_spawn_failure_removes_the_training_copy(client, app, monkeypatch):
    _host_ready(monkeypatch)

    def no_worker(*_args, **_kwargs):
        raise OSError("test-no-worker")

    monkeypatch.setattr(training, "spawn_worker", no_worker)
    first, other = await _same_project_datasets(client, app)
    response = await client.post(f"/api/datasets/{first}/train", json=_body(batch=2, extra_dataset_ids=[other]))
    assert response.status_code == 500, response.text
    async with app.state.session_factory() as session:
        run = await session.scalar(select(TrainingRun).where(TrainingRun.dataset_id == first))
    assert (run.state, run.artifact_bytes) == ("failed", 0)
    assert not (app.state.settings.storage_dir / "training-runs" / str(run.id) / "workdir").exists()


async def test_db_failure_while_completing_keeps_no_viewer_images(client, app, monkeypatch):
    _host_ready(monkeypatch)
    first, other = await _same_project_datasets(client, app)
    response = await client.post(f"/api/datasets/{first}/train", json=_body(batch=2, extra_dataset_ids=[other]))
    assert response.status_code == 201, response.text
    storage = app.state.settings.storage_dir
    out_dir = storage / "training-runs" / str(response.json()["run_id"])
    weights = out_dir / "workdir" / "train" / "weights"
    weights.mkdir(parents=True)
    for path in (weights / "best.pt", weights / "last.pt", weights.parent / "results.csv"):
        path.write_bytes(b"trained")
    trainer = SimpleNamespace(best=weights / "best.pt", last=weights / "last.pt", csv=weights.parent / "results.csv")
    with pytest.raises(Exception):
        await asyncio.to_thread(
            train_worker.complete_run, response.json()["run_id"], 1,
            "postgresql://nobody:x@127.0.0.1:1/none", out_dir, trainer, storage_dir=storage,
        )
    assert (out_dir / "workdir").is_dir()
    assert not (out_dir / "artifacts" / "inference-images").exists()

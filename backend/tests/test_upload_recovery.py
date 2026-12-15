from __future__ import annotations

import asyncio
from uuid import uuid4

import httpx
import pytest

from app.models import UploadJob
from app.services import jobs as jobs_service


pytestmark = pytest.mark.asyncio


async def test_startup_requeues_interrupted_and_queued_upload_jobs(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dataset = await client.post(
        "/api/datasets",
        json={"name": f"test-upload-recovery-{uuid4().hex}"},
    )
    assert dataset.status_code == 201
    dataset_id = dataset.json()["id"]
    async with app.state.session_factory() as session:
        interrupted = UploadJob(
            dataset_id=dataset_id,
            kind="folder",
            state="running",
            phase="deriving",
            total=10,
            processed=6,
            failed=0,
            ingest_cursor=4,
            upload_ids=[101],
        )
        queued = UploadJob(
            dataset_id=dataset_id,
            kind="folder",
            state="queued",
            phase="uploading",
            total=0,
            processed=0,
            failed=0,
            upload_ids=[102],
        )
        done = UploadJob(
            dataset_id=dataset_id,
            kind="folder",
            state="done",
            phase="done",
            total=1,
            processed=1,
            failed=0,
            ingest_cursor=1,
            upload_ids=[103],
        )
        session.add_all([interrupted, queued, done])
        await session.commit()
        interrupted_id = interrupted.id
        queued_id = queued.id
        done_id = done.id

    dispatched: list[tuple[int, list[int]]] = []
    monkeypatch.setattr(
        jobs_service,
        "enqueue_upload_batch_job",
        lambda _app, job_id, upload_ids: dispatched.append(
            (job_id, upload_ids)
        ),
    )

    recovered = await jobs_service.recover_upload_jobs(app)

    assert recovered == [interrupted_id, queued_id]
    assert dispatched == [
        (interrupted_id, [101]),
        (queued_id, [102]),
    ]
    async with app.state.session_factory() as session:
        interrupted_row = await session.get(UploadJob, interrupted_id)
        queued_row = await session.get(UploadJob, queued_id)
        done_row = await session.get(UploadJob, done_id)
        assert interrupted_row is not None and interrupted_row.state == "queued"
        assert interrupted_row.ingest_cursor == 4
        assert queued_row is not None and queued_row.state == "queued"
        assert done_row is not None and done_row.state == "done"


async def test_merge_and_upload_share_slots_and_waiting_jobs_can_be_canceled(app, monkeypatch):
    from app.services import dataset_merge, ingest

    started = asyncio.Event()
    finish = asyncio.Event()
    calls = []

    async def observe(_settings, _factory, job_id, *args):
        calls.append(job_id)
        started.set()
        await finish.wait()

    monkeypatch.setattr(app.state, "dataset_job_slots", asyncio.Semaphore(1))
    monkeypatch.setattr(ingest, "run_upload_batch_job", observe)
    monkeypatch.setattr(dataset_merge, "run_dataset_merge_job", observe)
    jobs_service.enqueue_upload_batch_job(app, 1, [101])
    await asyncio.wait_for(started.wait(), timeout=2)
    jobs_service.enqueue_dataset_merge_job(app, 2)
    jobs_service.enqueue_dataset_merge_job(app, 2)
    jobs_service.enqueue_upload_batch_job(app, 3, [103])
    tasks = list(app.state.job_tasks)
    try:
        await asyncio.sleep(0)
        assert len(tasks) == 3 and calls == [1]
        waiting = next(task for task in tasks if task.get_name() == "dataset-ingest-3")
        waiting.cancel("upload-discard")
    finally:
        finish.set()
        await asyncio.gather(*tasks, return_exceptions=True)
    assert calls == [1, 2]


@pytest.mark.parametrize("resume", [False, True])
async def test_class_choice_during_worker_teardown_is_not_lost(app, monkeypatch, resume):
    from app.services import ingest

    paused = asyncio.Event()
    finish = asyncio.Event()
    calls = []

    async def observe(_settings, _factory, job_id, upload_ids):
        calls.append((job_id, upload_ids))
        if len(calls) == 1:
            paused.set()
            await finish.wait()

    monkeypatch.setattr(ingest, "run_upload_batch_job", observe)
    jobs_service.enqueue_upload_batch_job(app, 10, [101])
    tasks = list(app.state.job_tasks)
    try:
        await asyncio.wait_for(paused.wait(), timeout=2)
        for _ in range(2):
            jobs_service.enqueue_upload_batch_job(app, 10, [101], resume=resume)
        assert len(app.state.job_tasks) == 1
        assert calls == [(10, [101])]
    finally:
        finish.set()
        await asyncio.wait_for(asyncio.gather(*tasks), timeout=2)
    assert calls == [(10, [101])] * (2 if resume else 1)
    assert "dataset-ingest-10" not in app.state.dataset_jobs


@pytest.mark.parametrize("state", ["done", "failed", "awaiting_class_resolution"])
async def test_late_upload_status_cannot_reopen_or_fail_an_inactive_job(client, app, state):
    from sqlalchemy import select

    from app.models import Dataset, ImportIssue

    created = await client.post("/api/datasets", json={"name": f"test-late-worker-{uuid4().hex}"})
    assert created.status_code == 201
    dataset_id = created.json()["id"]
    factory = app.state.session_factory
    async with factory() as session:
        job = UploadJob(dataset_id=dataset_id, state=state, phase=state, kind="folder", processed=3)
        session.add(job)
        dataset_status = (await session.get(Dataset, dataset_id)).status
        await session.commit()
        job_id = job.id

    assert not await jobs_service.claim_upload_job(factory, job_id)
    with pytest.raises(jobs_service.UploadJobChanged):
        await jobs_service.transition_job(factory, job_id, "deriving", processed=1)
    await jobs_service.fail_job(factory, job_id, "late worker failure")
    async with factory() as session:
        job = await session.get(UploadJob, job_id)
        assert (job.state, job.phase, job.processed, job.failed) == (state, state, 3, 0)
        assert (await session.get(Dataset, dataset_id)).status == dataset_status
        assert await session.scalar(select(ImportIssue.id).where(ImportIssue.job_id == job_id)) is None

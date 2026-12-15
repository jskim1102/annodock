"""Persistent upload-job state and in-process task dispatch."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable

from fastapi import FastAPI
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.db import is_retryable_lock_error
from app.models import Dataset, ImportIssue, UploadJob


PhaseObserver = Callable[[str], None]
LOCK_RETRY_EXHAUSTED = "lock_retry_exhausted"


class UploadJobChanged(LookupError):
    """The caller no longer owns this job's state or checkpoint."""


async def transition_job(
    session_factory: async_sessionmaker[AsyncSession],
    job_id: int,
    phase: str,
    *,
    state: str | None = None,
    total: int | None = None,
    processed: int | None = None,
    failed: int | None = None,
    image_total: int | None = None,
    image_processed: int | None = None,
    observer: PhaseObserver | None = None,
) -> None:
    # A delayed progress update must not reopen a completed or expired job.
    # An explicit direct ingest can restart a failed checkpoint from provided inputs.
    allowed = ["queued", "running"]
    if state == "running" and phase == "uploading":
        allowed.append("failed")
    changes = {
        key: value for key, value in (
            ("phase", phase), ("state", state), ("total", total), ("processed", processed),
            ("failed", failed), ("image_total", image_total), ("image_processed", image_processed),
        ) if value is not None
    }
    async with session_factory() as session:
        changed = await session.scalar(
            update(UploadJob).where(UploadJob.id == job_id, UploadJob.state.in_(allowed))
            .values(**changes).returning(UploadJob.id)
        )
        if changed is None:
            raise UploadJobChanged(f"upload job {job_id} is no longer active")
        await session.commit()
    if observer is not None:
        observer(phase)


async def fail_job(
    session_factory: async_sessionmaker[AsyncSession],
    job_id: int,
    detail: str,
    *,
    path: str = "",
    lock_retries_exhausted: bool = False,
) -> None:
    active = (UploadJob.id == job_id, UploadJob.state.in_(("queued", "running")))
    async with session_factory() as session:
        dataset = await session.scalar(
            select(Dataset).join(UploadJob, UploadJob.dataset_id == Dataset.id)
            .where(*active)
        )
        if dataset is None:
            return
        if dataset.upload_group_id is None:
            scope = Dataset.id == dataset.id
        else:
            scope = (
                (Dataset.workspace_id == dataset.workspace_id)
                & (Dataset.upload_group_id == dataset.upload_group_id)
            )
        # Parent first, then check the latest job state while updating it.
        # Roll back the tentative dataset update if another worker finished.
        await session.execute(
            update(Dataset).where(scope, Dataset.status != "ready").values(status="failed")
            .execution_options(synchronize_session=False)
        )
        failure = update(UploadJob).where(*active).values(state="failed", failed=UploadJob.failed + 1)
        if lock_retries_exhausted:
            failure = failure.values(phase=LOCK_RETRY_EXHAUSTED)
        changed = await session.scalar(failure.returning(UploadJob.id))
        if changed is None:
            return
        session.add(
            ImportIssue(
                job_id=job_id,
                kind="rejected_file",
                path=path,
                detail=detail[:2000],
            )
        )
        await session.commit()


async def requeue_upload_after_lock_failure(
    session_factory: async_sessionmaker[AsyncSession], job_id: int, detail: str,
) -> None:
    """Persist a bounded retry budget so a process restart cannot reset it."""
    async with session_factory() as session:
        job = await session.scalar(select(UploadJob).where(UploadJob.id == job_id).with_for_update())
        if job is None or job.state not in {"queued", "running"}:
            return
        retries = await session.scalar(select(func.count(ImportIssue.id)).where(
            ImportIssue.job_id == job_id, ImportIssue.kind == "upload_lock_retry",
        ))
        if (retries or 0) < 3:
            job.state = "queued"
            job.phase = "queued"
            session.add(ImportIssue(job_id=job_id, kind="upload_lock_retry", path="",
                detail=f"잠금 오류로 업로드를 다시 처리합니다 ({(retries or 0) + 1}/3): {detail}"[:2000]))
            await session.commit()
            return
    await fail_job(
        session_factory, job_id, f"잠금 오류 재시도 3회 초과. 업로드 파일을 임시 보관합니다. {detail}",
        lock_retries_exhausted=True,
    )


async def claim_upload_job(
    session_factory: async_sessionmaker[AsyncSession],
    job_id: int,
) -> bool:
    """Claim one queued job so duplicate in-process dispatch is harmless."""

    async with session_factory() as session:
        claimed = await session.scalar(
            update(UploadJob).where(UploadJob.id == job_id, UploadJob.state == "queued")
            .values(state="running", phase="assembling").returning(UploadJob.id)
        )
        if claimed is None:
            return False
        await session.commit()
        return True


def _enqueue_dataset_job(
    application: FastAPI, name: str, dispatch: Callable[[], Awaitable[None]],
    *, resume: bool = False,
) -> None:
    tasks = application.state.job_tasks
    scheduled: dict[str, tuple[asyncio.Task[None], asyncio.Event]] = application.state.dataset_jobs
    existing = scheduled.get(name)
    if existing and not existing[0].done():
        # A class choice may already have committed "queued" while the worker
        # that published the question is still closing its session.
        if resume:
            existing[1].set()
        return

    rerun = asyncio.Event()

    async def run() -> None:
        # Claim only after admission. A waiting job stays queued and can still
        # be discarded by name or recovered if the server stops.
        while True:
            async with application.state.dataset_job_slots:
                rerun.clear()
                await dispatch()
            if not rerun.is_set():
                return

    def finished(task: asyncio.Task[None]) -> None:
        tasks.discard(task)
        entry = scheduled.get(name)
        if entry and entry[0] is task:
            del scheduled[name]

    task = asyncio.create_task(run(), name=name)
    scheduled[name] = (task, rerun)
    tasks.add(task)
    task.add_done_callback(finished)


def enqueue_upload_job(
    application: FastAPI,
    job_id: int,
    upload_id: int,
) -> None:
    enqueue_upload_batch_job(application, job_id, [upload_id])


def enqueue_upload_batch_job(
    application: FastAPI,
    job_id: int,
    upload_ids: list[int],
    *,
    resume: bool = False,
) -> None:
    from app.services.ingest import run_upload_batch_job

    async def dispatch() -> None:
        # Keep the retry chain in the existing tracked task: duplicate enqueue
        # remains harmless and shutdown cancels the entire chain together.
        while True:
            try:
                await run_upload_batch_job(
                    application.state.settings, application.state.session_factory, job_id, upload_ids,
                )
                return
            except Exception as error:
                if not is_retryable_lock_error(error):
                    raise
                async with application.state.session_factory() as session:
                    state = await session.scalar(select(UploadJob.state).where(UploadJob.id == job_id))
                if state != "queued":
                    return

    _enqueue_dataset_job(application, f"dataset-ingest-{job_id}", dispatch, resume=resume)


def enqueue_dataset_merge_job(application: FastAPI, job_id: int) -> None:
    from app.services.dataset_merge import run_dataset_merge_job

    async def dispatch() -> None:
        await run_dataset_merge_job(
            application.state.settings, application.state.session_factory, job_id,
        )

    _enqueue_dataset_job(application, f"dataset-merge-{job_id}", dispatch)


async def recover_upload_jobs(application: FastAPI) -> list[int]:
    """Requeue durable upload work left queued or running by a restart."""

    async with application.state.session_factory() as session:
        jobs = list(
            (
                await session.scalars(
                    select(UploadJob)
                    .where(UploadJob.state.in_(("queued", "running")))
                    .order_by(UploadJob.id)
                    .with_for_update()
                )
            ).all()
        )
        recoverable_uploads: list[tuple[int, list[int]]] = []
        recoverable_merges: list[int] = []
        for job in jobs:
            if job.kind == "dataset_merge":
                job.state = "queued"
                job.phase = "queued"
                recoverable_merges.append(job.id)
                continue
            upload_ids = list(job.upload_ids or [])
            if not upload_ids:
                continue
            job.state = "queued"
            recoverable_uploads.append((job.id, upload_ids))
        await session.commit()

    for job_id, upload_ids in recoverable_uploads:
        enqueue_upload_batch_job(application, job_id, upload_ids)
    for job_id in recoverable_merges:
        enqueue_dataset_merge_job(application, job_id)
    return [
        *[job_id for job_id, _upload_ids in recoverable_uploads],
        *recoverable_merges,
    ]

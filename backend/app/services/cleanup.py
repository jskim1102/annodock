"""Staged cleanup for persisted training-run directories."""

from __future__ import annotations

import asyncio
import os
import shutil
import stat
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

from sqlalchemy import cast, func, select, update
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.orm import load_only

from app.db import set_local_lock_timeout
from app.models import Dataset, MarketListing, RunImage, TrainingRun, UploadBatch, UploadJob, UploadSession
from app.services.jobs import LOCK_RETRY_EXHAUSTED
from app.services.quota import decrease_bytes_used, run_accounted_bytes
from app.services.uploads import upload_ids_match
from app.services.storage import (
    StagedDeletion,
    StorageBoundaryError,
    StoragePaths,
    finalize_staged_deletions,
    commit_deletions,
    stage_deletions_async,
    stage_dataset_deletion,
    storage_root,
)


TERMINAL_RUN_STATES = frozenset({"done", "failed", "canceled"})
ACTIVE_UPLOAD_JOB_STATES = frozenset(
    {"queued", "running", "awaiting_class_resolution"}
)
PENDING_DELETION_MIN_AGE_SECONDS = 60.0


@dataclass(frozen=True)
class RetentionResult:
    removed_runs: int = 0
    removed_bytes: int = 0
    finalized_pending: int = 0


@dataclass(frozen=True)
class UploadGcResult:
    reclaimed_directories: int = 0
    orphan_directories: int = 0
    expired_sessions: int = 0
    failed_jobs: int = 0


def _upload_root(root: Path) -> Path:
    uploads = storage_root(root) / "uploads"
    if uploads.exists() and (uploads.is_symlink() or not uploads.is_dir()):
        raise StorageBoundaryError("uploads must be a real directory")
    uploads.mkdir(parents=True, exist_ok=True)
    return uploads


def _latest_tree_mtime(path: Path, *, stop_at: float | None = None) -> float:
    """Find the newest lstat mtime, stopping early when freshness is proven."""
    latest = path.lstat().st_mtime
    if stop_at is not None and latest >= stop_at:
        return latest
    for directory, names, files in os.walk(path, followlinks=False):
        root = Path(directory)
        for name in (*names, *files):
            candidate = root / name
            try:
                latest = max(latest, candidate.lstat().st_mtime)
                if stop_at is not None and latest >= stop_at:
                    return latest
            except FileNotFoundError:
                continue
    return latest


def _upload_directories(root: Path) -> list[tuple[int, Path, float]]:
    directories = []
    for path in root.iterdir():
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(info.st_mode):
            continue
        try:
            upload_id = int(path.name)
        except ValueError:
            upload_id = -1
        directories.append((upload_id, path, info.st_mtime))
    return directories


async def _upload_snapshot(session_factory, ids: list[int]):
    """Index the newest job once per upload, without loading plans or chunk lists."""
    if not ids:
        return {}, {}
    async with session_factory() as session:
        uploads = {u.id: u for u in await session.execute(
            select(UploadSession.id, UploadSession.dataset_id, UploadSession.state,
                   UploadSession.upload_batch_id, Dataset.is_placeholder, Dataset.created_by,
                   UploadBatch.state.label("batch_state"))
            .join(Dataset, Dataset.id == UploadSession.dataset_id)
            .outerjoin(UploadBatch, UploadBatch.id == UploadSession.upload_batch_id)
            .where(upload_ids_match(ids))
        )}
        if not uploads:
            return {}, {}
        jobs = await session.execute(
            select(UploadJob.id, UploadJob.dataset_id, UploadJob.state, UploadJob.phase,
                   UploadJob.updated_at, UploadJob.upload_ids)
            .where(UploadJob.dataset_id.in_(
                select(UploadSession.dataset_id).where(upload_ids_match(ids))
            ))
            .order_by(UploadJob.id.desc())
        )
    by_upload = {}
    for job in jobs:
        for member in job.upload_ids or ():
            if isinstance(member, int) and (upload := uploads.get(member)) is not None:
                if upload.dataset_id == job.dataset_id:
                    by_upload.setdefault(member, job)
    return uploads, by_upload


def _preserve_lock_failure(job, cutoff: float) -> bool:
    # Give the operator a full upload TTL from the failure, even if the last
    # chunk arrived long before lock retries were exhausted.
    return (job is not None and job.state == "failed" and job.phase == LOCK_RETRY_EXHAUSTED
            and job.updated_at.timestamp() >= cutoff)


def _group_ids(upload_id: int, job) -> list[int]:
    if job is None:
        return [upload_id]
    return sorted({item for item in job.upload_ids or () if isinstance(item, int) and item > 0})


def _reclaimable_upload_paths(root: Path, ids: list[int], cutoff: float | None) -> list[Path]:
    """One worker call per group. A recent file protects the entire group."""
    paths = []
    for upload_id in ids:
        path = root / str(upload_id)
        try:
            if not stat.S_ISDIR(path.lstat().st_mode):
                continue
            if cutoff is not None and _latest_tree_mtime(path, stop_at=cutoff) >= cutoff:
                return []
        except FileNotFoundError:
            continue
        paths.append(path)
    return paths


async def _stage_upload_paths(
    storage_dir: Path,
    paths: list[Path],
    session: AsyncSession | None = None,
) -> list[StagedDeletion | None]:
    return await stage_deletions_async(storage_dir, paths, session)


async def _fail_processing_dataset(
    session_factory: async_sessionmaker[AsyncSession],
    dataset_id: int,
) -> None:
    """Project upload failure without extending the upload-lock transaction."""
    async with session_factory() as session:
        await set_local_lock_timeout(session)
        active_job_exists = (
            select(UploadJob.id)
            .where(
                UploadJob.dataset_id == dataset_id,
                UploadJob.state.in_(ACTIVE_UPLOAD_JOB_STATES),
            )
            .exists()
        )
        await session.execute(
            update(Dataset)
            .where(
                Dataset.id == dataset_id,
                Dataset.status == "processing",
                ~active_job_exists,
            )
            .values(status="failed")
        )
        await session.commit()


async def sweep_upload_storage(
    session_factory: async_sessionmaker[AsyncSession],
    *,
    storage_dir: Path,
    ttl_hours: int = 24,
    resolution_ttl_days: int = 7,
    now: datetime | None = None,
) -> UploadGcResult:
    """Reclaim orphaned, terminal, or inactive upload directories."""
    if ttl_hours <= 0 or resolution_ttl_days <= 0:
        raise ValueError("upload GC TTL values must be positive")
    observed_at = now or datetime.now(timezone.utc)
    upload_root = await asyncio.to_thread(_upload_root, storage_dir)
    directories = await asyncio.to_thread(_upload_directories, upload_root)
    mtimes = {uid: mtime for uid, _, mtime in directories if 0 < uid <= 2**31 - 1}
    snapshots, jobs = await _upload_snapshot(session_factory, list(mtimes))
    # During transfer no job exists yet. A manifest is still one unit of
    # retention, even when its earliest files haven't changed in days.
    manifests: dict[object, list[int]] = {}
    for row in snapshots.values():
        if row.batch_state == "open" and row.state == "open":
            manifests.setdefault(row.upload_batch_id, []).append(row.id)
    processed_ids: set[int] = set()
    reclaimed = orphaned = expired = failed_jobs = 0
    cutoff = (observed_at - timedelta(hours=ttl_hours)).timestamp()
    resolution_cutoff = (observed_at - timedelta(days=resolution_ttl_days)).timestamp()

    for upload_id, directory, _ in directories:
        if upload_id in processed_ids:
            continue
        upload = snapshots.get(upload_id)
        if upload is None:
            # The upload endpoints commit session rows before creating directories.
            staged = await _stage_upload_paths(storage_dir, [directory])
            await asyncio.to_thread(finalize_staged_deletions, staged)
            reclaimed += int(staged[0] is not None)
            orphaned += int(staged[0] is not None)
            continue

        snapshot_job = jobs.get(upload_id)
        open_batch = (upload.upload_batch_id if snapshot_job is None and upload.state == "open"
                      and upload.batch_state == "open" else None)
        if open_batch is not None:
            # The draft sweep checks all parts, sessions, batch timestamps and
            # disk activity under the project lock, then removes them together.
            if upload.is_placeholder and upload.created_by is not None:
                continue
            group_ids = sorted(manifests[open_batch])
        else:
            group_ids = _group_ids(upload_id, snapshot_job)
        processed_ids.update(group_ids)
        if upload.upload_batch_id is not None and snapshot_job and snapshot_job.state in {"queued", "running"}:
            continue
        if _preserve_lock_failure(snapshot_job, cutoff):
            continue
        terminal_guess = (snapshot_job.state in {"done", "failed"} if snapshot_job
                          else upload.state == "aborted")
        if not terminal_guess:
            deadline = (resolution_cutoff if snapshot_job and snapshot_job.state == "awaiting_class_resolution"
                        else cutoff)
            # Fresh groups need neither a tree walk nor a lock. The snapshot
            # connection has already been returned before any filesystem work.
            if any(mtimes.get(uid, 0) >= deadline for uid in group_ids):
                continue
            if not await asyncio.to_thread(_reclaimable_upload_paths, upload_root, group_ids, deadline):
                continue

        dataset_id_to_fail: int | None = None
        async with session_factory() as session:
            await set_local_lock_timeout(session)
            if open_batch is not None:
                batch = await session.scalar(select(UploadBatch).where(
                    UploadBatch.id == open_batch, UploadBatch.state == "open",
                ).with_for_update())
                if batch is None:
                    continue
                members = list(await session.scalars(select(UploadSession.id).where(
                    UploadSession.upload_batch_id == open_batch, UploadSession.state == "open",
                ).order_by(UploadSession.id)))
                if members != group_ids:
                    continue
            uploads = list(
                (
                    await session.scalars(
                        select(UploadSession)
                        .options(load_only(UploadSession.id, UploadSession.dataset_id,
                                           UploadSession.state, UploadSession.upload_batch_id))
                        .where(upload_ids_match(group_ids))
                        .order_by(UploadSession.id)
                        .with_for_update()
                    )
                ).all()
            )
            locked_ids = [item.id for item in uploads]
            locked_upload = next(
                (item for item in uploads if item.id == upload_id),
                None,
            )
            if (
                locked_ids != group_ids
                or locked_upload is None
                or locked_upload.dataset_id != upload.dataset_id
                or any(
                    item.dataset_id != locked_upload.dataset_id
                    for item in uploads
                )
            ):
                await session.rollback()
                continue

            # Recheck membership under the session locks. Only the newest
            # matching job can change here, never lock unrelated ingests.
            job = await session.scalar(
                select(UploadJob)
                .options(load_only(UploadJob.id, UploadJob.dataset_id, UploadJob.state,
                                   UploadJob.phase, UploadJob.updated_at, UploadJob.upload_ids, UploadJob.failed))
                .where(
                    UploadJob.dataset_id == locked_upload.dataset_id,
                    cast(UploadJob.upload_ids, JSONB).contains([upload_id]),
                )
                .order_by(UploadJob.id.desc()).limit(1).with_for_update()
            )
            if ((job.id if job else None) != (snapshot_job.id if snapshot_job else None)
                    or (open_batch is None and _group_ids(upload_id, job) != group_ids)
                    or (open_batch is not None and any(u.state != "open" for u in uploads))):
                continue
            if locked_upload.upload_batch_id is not None and job and job.state in {"queued", "running"}:
                continue
            if _preserve_lock_failure(job, cutoff):
                continue
            terminal = (job.state in {"done", "failed"} if job else locked_upload.state == "aborted")
            deadline = resolution_cutoff if job and job.state == "awaiting_class_resolution" else cutoff
            existing_paths = await asyncio.to_thread(
                _reclaimable_upload_paths, upload_root, group_ids, None if terminal else deadline,
            )
            if not existing_paths:
                continue

            # Already terminal inputs need no DB change or recovery journal.
            staged = await _stage_upload_paths(storage_dir, existing_paths, None if terminal else session)
            async with commit_deletions(session, staged):
                if not terminal:
                    expired_upload_count = len(uploads)
                    for item in uploads:
                        item.state = "aborted"
                    batch_ids = {
                        item.upload_batch_id
                        for item in uploads
                        if item.upload_batch_id is not None
                    }
                    if batch_ids:
                        # Expired file sessions make their open manifest
                        # unusable. Commit both state changes together.
                        await session.execute(
                            update(UploadBatch)
                            .where(
                                UploadBatch.id.in_(batch_ids),
                                UploadBatch.state == "open",
                            )
                            .values(state="aborted")
                        )
                    if job is not None and job.state not in {"done", "failed"}:
                        job.state = "failed"
                        job.phase = "failed"
                        job.failed += expired_upload_count
                        # The conditional dataset update checks active siblings
                        # after the upload transaction releases its locks.
                        dataset_id_to_fail = job.dataset_id
                        failed_jobs += 1
                    expired += expired_upload_count

        if dataset_id_to_fail is not None:
            await _fail_processing_dataset(
                session_factory,
                dataset_id_to_fail,
            )
        reclaimed += sum(item is not None for item in staged)

    return UploadGcResult(
        reclaimed_directories=reclaimed,
        orphan_directories=orphaned,
        expired_sessions=expired,
        failed_jobs=failed_jobs,
    )


def _contained_run_root(
    root: Path,
    out_dir: str | Path,
) -> Path:
    paths = StoragePaths(root)
    run_root = paths.contained(out_dir)
    if run_root.parent != paths.root / "training-runs":
        raise StorageBoundaryError(
            "training run path is outside STORAGE_DIR/training-runs"
        )
    return run_root


def contained_training_run_path(
    root: Path,
    out_dir: str | Path,
) -> Path:
    """Return one validated direct training-run path for coordinated cleanup."""

    return _contained_run_root(root, out_dir)


def _stage_run_subdirectory(
    root: Path,
    out_dir: str | Path,
    name: str,
) -> StagedDeletion | None:
    """Quarantine one direct run child after validating the storage boundary."""
    resolved_root = storage_root(root)
    run_root = _contained_run_root(resolved_root, out_dir)
    return stage_dataset_deletion(resolved_root, run_root / name)


def stage_run_workdir(
    root: Path,
    out_dir: str | Path,
) -> StagedDeletion | None:
    return _stage_run_subdirectory(root, out_dir, "workdir")


async def _stage_run_subdirectory_async(
    root: Path,
    out_dir: str | Path,
    name: str,
    session: AsyncSession,
) -> StagedDeletion | None:
    """Cancellation-safe async quarantine for one validated run child."""

    run_root = await asyncio.to_thread(_contained_run_root, root, out_dir)
    return (await stage_deletions_async(root, [run_root / name], session))[0]


async def stage_run_workdir_async(
    root: Path,
    out_dir: str | Path,
    session: AsyncSession,
) -> StagedDeletion | None:
    return await _stage_run_subdirectory_async(root, out_dir, "workdir", session)


async def stage_run_artifacts_async(
    root: Path,
    out_dir: str | Path,
    session: AsyncSession,
) -> StagedDeletion | None:
    return await _stage_run_subdirectory_async(root, out_dir, "artifacts", session)


async def stage_training_run_deletion_async(
    root: Path,
    out_dir: str | Path,
    session: AsyncSession,
) -> StagedDeletion | None:
    """Cancellation-safe quarantine of one direct training-run directory."""

    run_root = await asyncio.to_thread(_contained_run_root, root, out_dir)
    return (await stage_deletions_async(root, [run_root], session))[0]


def finalize_pending_deletions(root: Path) -> RetentionResult:
    """Finish aged quarantine scopes without racing active requests."""

    pending_root = storage_root(root) / ".delete-pending"
    if not pending_root.exists():
        return RetentionResult()
    if pending_root.is_symlink() or not pending_root.is_dir():
        raise StorageBoundaryError(".delete-pending must be a real directory")

    finalized = 0
    observed_at = time.time()
    for candidate in tuple(pending_root.iterdir()):
        # Older UUID scopes have no transaction or original paths to recover safely.
        legacy_scope = len(candidate.name) == 32 and all(c in "0123456789abcdef" for c in candidate.name)
        if candidate.name.startswith(("tx-", "held-")) or legacy_scope:
            continue
        if candidate.parent != pending_root:
            continue
        try:
            age_seconds = observed_at - candidate.lstat().st_mtime
        except FileNotFoundError:
            continue
        if age_seconds < PENDING_DELETION_MIN_AGE_SECONDS:
            continue
        if candidate.is_symlink() or candidate.is_file():
            candidate.unlink(missing_ok=True)
        elif candidate.is_dir():
            shutil.rmtree(candidate)
        else:
            continue
        finalized += 1
    return RetentionResult(finalized_pending=finalized)


async def mark_artifacts_deleted(
    session: AsyncSession, run: TrainingRun, observed_at: datetime,
) -> None:
    run.artifacts_deleted_at = observed_at
    run.artifact_bytes = 0
    if (run.training_args or {}).get("_market_trial") and run.dataset_id is None:
        # Preserve split counts for the metrics page, without retaining upload paths.
        await session.execute(update(RunImage).where(RunImage.run_id == run.id).values(
            filename="expired", rel_path="expired", stem="expired",
        ))


async def retain_run_artifacts(
    session_factory: async_sessionmaker[AsyncSession],
    *,
    storage_dir: Path,
    keep_count: int,
    keep_days: int,
    now: datetime | None = None,
) -> RetentionResult:
    """Delete terminal artifacts beyond either per-workspace retention limit."""

    if keep_count < 0 or keep_days < 0:
        raise ValueError("retention limits must be non-negative")
    observed_at = now or datetime.now(timezone.utc)
    unpinned = ~select(MarketListing.id).where(
        MarketListing.test_run_id == TrainingRun.id, MarketListing.status == "published",
    ).exists()
    ranked = (
        select(
            TrainingRun.id, TrainingRun.finished_at,
            TrainingRun.training_args["_market_trial"].as_integer().label("trial"),
            func.row_number().over(
                partition_by=(TrainingRun.workspace_id,
                              TrainingRun.training_args["_market_trial"].as_integer().is_not(None)),
                order_by=(func.coalesce(TrainingRun.finished_at, TrainingRun.created_at).desc(),
                          TrainingRun.id.desc()),
            ).label("position"),
        )
        .where(unpinned, TrainingRun.state.in_(TERMINAL_RUN_STATES), TrainingRun.artifacts_deleted_at.is_(None))
        .subquery()
    )
    async with session_factory() as session:
        candidate_ids = (await session.scalars(
            select(ranked.c.id).where(
                (ranked.c.position > keep_count)
                | (ranked.c.trial.is_not(None) & (ranked.c.finished_at < observed_at - timedelta(hours=24)))
                | (ranked.c.finished_at < observed_at - timedelta(days=keep_days))
            )
        )).all()

    removed_runs = 0
    removed_bytes = 0
    for run_id in candidate_ids:
        async with session_factory() as session:
            run = await session.scalar(
                select(TrainingRun)
                .where(
                    TrainingRun.id == run_id, unpinned,
                    TrainingRun.state.in_(TERMINAL_RUN_STATES),
                    TrainingRun.artifacts_deleted_at.is_(None),
                )
                .with_for_update()
            )
            if run is None:
                continue
            artifact_bytes = await run_accounted_bytes(storage_dir, run)
            staged = await stage_run_artifacts_async(storage_dir, run.out_dir, session)
            async with commit_deletions(session, [staged]):
                await mark_artifacts_deleted(session, run, observed_at)
                if artifact_bytes:
                    await decrease_bytes_used(session, run.workspace_id, artifact_bytes)
        removed_runs += 1
        removed_bytes += artifact_bytes

    return RetentionResult(
        removed_runs=removed_runs,
        removed_bytes=removed_bytes,
    )

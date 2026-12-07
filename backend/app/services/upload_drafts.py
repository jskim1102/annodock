"""Publish or reclaim an uploader's complete group of staged datasets."""

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import and_, delete, func, or_, select, tuple_, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.db import set_local_lock_timeout
from app.models import Annotation, Dataset, DatasetClass, Image, Project, ProjectClass, UploadBatch, UploadJob, UploadSession
from app.services.cleanup import _latest_tree_mtime
from app.services.dataset_deletion import delete_locked_datasets


MAX_MERGE_SOURCES = 200


def _upload_parts(workspace_id: int, user_id: int, ids: list[int], *, include_visible: bool = False):
    ids = [dataset_id for dataset_id in ids if 0 < dataset_id <= 2**31 - 1]
    allowed = Dataset.created_by == user_id
    if include_visible:
        allowed = or_(allowed, Dataset.is_placeholder.is_(False))
    scope = (Dataset.workspace_id == workspace_id, allowed)
    # A visible part can only bring other visible parts into the request.
    group_key = (Dataset.upload_group_id, Dataset.is_placeholder)
    groups = select(*group_key).where(*scope, Dataset.id.in_(ids)).correlate(None)
    return select(Dataset).where(*scope, or_(Dataset.id.in_(ids), tuple_(*group_key).in_(groups)))


async def _lock_parts(session: AsyncSession, parts):
    # Ingest, class edits, commit and discard all lock the parent first.
    await set_local_lock_timeout(session)
    await session.execute(select(Project.id).where(
        Project.id.in_(parts.with_only_columns(Dataset.project_id)),
    ).order_by(Project.id).with_for_update())
    return list(await session.scalars(parts.order_by(Dataset.id).with_for_update()))


def _class_in_datasets(dataset_filter):
    return select(DatasetClass.class_id).join(Dataset).where(
        Dataset.project_id == ProjectClass.project_id,
        DatasetClass.class_id == ProjectClass.class_id,
        dataset_filter,
    ).exists()


async def _sync_published_classes(session: AsyncSession, drafts: list[Dataset]) -> None:
    by_id = {part.id: part for part in drafts}
    changes = await session.execute(select(Dataset.id, ProjectClass.class_id, ProjectClass.name, DatasetClass)
        .select_from(Dataset).join(ProjectClass, ProjectClass.project_id == Dataset.project_id)
        .outerjoin(DatasetClass, and_(DatasetClass.dataset_id == Dataset.id, DatasetClass.class_id == ProjectClass.class_id))
        .where(Dataset.id.in_(by_id), ProjectClass.upload_dataset_id.is_(None),
               DatasetClass.name.is_distinct_from(ProjectClass.name)))
    for dataset_id, class_id, name, existing in changes:
        if existing is None:
            session.add(DatasetClass(dataset_id=dataset_id, class_id=class_id, name=name))
            by_id[dataset_id].class_count += 1
        else:
            existing.name = name


async def commit_uploads(session: AsyncSession, workspace_id: int, user_id: int, ids: list[int], *, for_merge: bool = False):
    parts = await _lock_parts(session, _upload_parts(workspace_id, user_id, ids, include_visible=True))
    if not set(ids).issubset(part.id for part in parts):
        raise HTTPException(404, "데이터셋을 찾을 수 없습니다.")
    if for_merge and len(parts) > MAX_MERGE_SOURCES:
        raise HTTPException(409, detail={
            "code": "too_many_merge_sources",
            "message": f"분할 후 데이터셋이 {len(parts)}개입니다. 한 번에 {MAX_MERGE_SOURCES}개까지 병합할 수 있습니다.",
        })
    drafts = [part for part in parts if part.is_placeholder]
    if drafts:
        draft_ids = [part.id for part in drafts]
        active = await session.scalar(select(UploadJob.id).where(
            UploadJob.dataset_id.in_(draft_ids),
            UploadJob.state.in_(("queued", "running", "awaiting_class_resolution")),
        ).limit(1))
        if active is not None or any(part.status != "ready" for part in drafts):
            raise HTTPException(409, "업로드 처리가 끝나지 않았습니다.")
        for part in drafts:
            part.is_placeholder = False
        await session.execute(update(ProjectClass).where(
            ProjectClass.upload_dataset_id.is_not(None),
            _class_in_datasets(Dataset.id.in_(draft_ids)),
        ).values(upload_dataset_id=None))
        await _sync_published_classes(session, drafts)
        await session.execute(update(Project).where(
            Project.id.in_({part.project_id for part in drafts}),
        ).values(updated_at=func.now()))
    await session.commit()
    # Preserve selection order when the client uses the result as merge sources.
    groups = {part.id: part.upload_group_id or part.id for part in parts}
    group_order = {}
    for key in ids:
        group_order.setdefault(groups[key], len(group_order))
    return sorted(parts, key=lambda part: (group_order[groups[part.id]], part.upload_part_index or 0))


async def _delete_drafts(session: AsyncSession, storage_dir: Path, drafts: list[Dataset]):
    ids = [part.id for part in drafts]
    # The FK clears the marker on every surviving class when its origin is deleted.
    await session.execute(delete(ProjectClass).where(
        ProjectClass.upload_dataset_id.in_(ids),
        ~_class_in_datasets(Dataset.id.not_in(ids)),
        ~select(Annotation.id).join(Image).join(Dataset).where(
            Dataset.project_id == ProjectClass.project_id, Dataset.id.not_in(ids),
            Annotation.class_id == ProjectClass.class_id,
        ).exists(),
    ))
    await delete_locked_datasets(session, storage_dir, drafts)


async def discard_uploads(
    session: AsyncSession, storage_dir: Path, workspace_id: int, user_id: int,
    ids: list[int], tasks: set[asyncio.Task],
) -> None:
    parts = _upload_parts(workspace_id, user_id, ids).where(Dataset.is_placeholder.is_(True))
    job_scope = UploadJob.dataset_id.in_(parts.with_only_columns(Dataset.id))
    active = UploadJob.state.in_(("queued", "running"))
    jobs = (await session.execute(select(UploadJob.id, UploadJob.state).where(job_scope))).all()
    names = {f"dataset-ingest-{job.id}": job.id for job in jobs}
    local = {task for task in tasks if task.get_name() in names and not task.done()}
    local_ids = {names[task.get_name()] for task in local}
    if any(job.id not in local_ids and job.state in ("queued", "running") for job in jobs):
        raise HTTPException(409, "업로드 처리를 중단할 수 없습니다.")
    for task in local:
        task.cancel("upload-discard")
    if local:
        stopped, pending = await asyncio.wait(local, timeout=5)
        # A stopped worker must remain eligible for GC if deletion subsequently fails.
        await session.execute(update(UploadJob).where(
            job_scope, active, UploadJob.id.in_([names[task.get_name()] for task in stopped]),
        ).values(state="failed", phase="failed"))
        await session.commit()
        if pending:
            raise HTTPException(409, "업로드 처리를 중단할 수 없습니다.")
    drafts = await _lock_parts(session, parts)
    if drafts:
        if await session.scalar(select(UploadJob.id).where(job_scope, active).limit(1)) is not None:
            raise HTTPException(409, "업로드 처리를 중단할 수 없습니다.")
        await _delete_drafts(session, storage_dir, drafts)


async def _expired(
    session: AsyncSession, storage_dir: Path, drafts: list[Dataset], now: datetime,
    upload_ttl: timedelta, resolution_ttl: timedelta,
) -> bool:
    ids = [part.id for part in drafts]
    jobs = (await session.execute(select(UploadJob.state, UploadJob.updated_at).where(
        UploadJob.dataset_id.in_(ids),
    ).with_for_update())).all()
    if any(job.state in ("queued", "running") for job in jobs):
        return False
    ttl = resolution_ttl if any(job.state == "awaiting_class_resolution" for job in jobs) else upload_ttl
    cutoff = now - ttl
    if any(part.created_at >= cutoff for part in drafts) or any(job.updated_at >= cutoff for job in jobs):
        return False
    batches = await session.scalars(select(UploadBatch.updated_at).where(
        UploadBatch.dataset_id.in_(ids),
    ).with_for_update())
    if any(updated_at >= cutoff for updated_at in batches):
        return False
    sessions = (await session.execute(select(UploadSession.id, UploadSession.created_at).where(
        UploadSession.dataset_id.in_(ids),
    ).order_by(UploadSession.id).with_for_update())).all()
    if any(item.created_at >= cutoff for item in sessions):
        return False

    def files_expired() -> bool:
        paths = (storage_dir / "uploads" / str(item.id) for item in sessions)
        return all(_latest_tree_mtime(path) < cutoff.timestamp()
                   for path in paths if not path.is_symlink() and path.is_dir())

    return await asyncio.to_thread(files_expired)


async def sweep_upload_drafts(
    session_factory: async_sessionmaker[AsyncSession], *, storage_dir: Path,
    ttl_hours: int = 24, resolution_ttl_days: int = 7, now: datetime | None = None,
) -> None:
    observed = now or datetime.now(timezone.utc)
    ttl = timedelta(hours=ttl_hours)
    resolution_ttl = timedelta(days=resolution_ttl_days)
    async with session_factory() as session:
        roots = (await session.execute(select(Dataset.id, Dataset.workspace_id, Dataset.created_by).where(
            Dataset.created_by.is_not(None), Dataset.is_placeholder.is_(True),
            or_(Dataset.upload_part_index.is_(None), Dataset.upload_part_index == 1),
            Dataset.created_at < observed - min(ttl, resolution_ttl),
            ~Dataset.upload_jobs.any(UploadJob.state.in_(("queued", "running"))),
        ))).all()
    for dataset_id, workspace_id, user_id in roots:
        async with session_factory() as session:
            parts = _upload_parts(workspace_id, user_id, [dataset_id]).where(Dataset.is_placeholder.is_(True))
            drafts = await _lock_parts(session, parts)
            if drafts and await _expired(session, storage_dir, drafts, observed, ttl, resolution_ttl):
                await _delete_drafts(session, storage_dir, drafts)

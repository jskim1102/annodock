"""Publish or reclaim an uploader's complete group of staged datasets."""

import asyncio
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import and_, delete, func, or_, select, tuple_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.db import set_local_lock_timeout
from app.models import (
    Annotation, Dataset, DatasetClass, DatasetMergeSource, Image, Project, ProjectClass, UploadBatch, UploadJob,
    UploadSession,
)
from app.services.cleanup import _latest_tree_mtime
from app.services.dataset_deletion import delete_locked_datasets
from app.services.storage import create_dataset_storage, storage_relative_path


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


async def add_classes_to_project_datasets(
    session: AsyncSession, project_id: int, classes: dict[int, str], *, skip: list[int],
) -> None:
    """Make newly published project classes available in every visible dataset.

    모든 클래스는 프로젝트의 것이다 (2026-12-07 사용자) — 업로드로 새로 등록된 클래스도 "클래스 수정" 에서 더한 것처럼
    프로젝트의 다른 데이터셋에 보여야 한다. 그 번호를 이미 가진 데이터셋은 건드리지 않는다.
    The caller holds the project lock; ``skip`` lists datasets it already updated.
    """

    if not classes:
        return
    dataset_ids = list(await session.scalars(select(Dataset.id).where(
        Dataset.project_id == project_id, Dataset.is_placeholder.is_(False), Dataset.id.not_in(skip),
    ).order_by(Dataset.id).with_for_update()))
    if not dataset_ids:
        return
    present = {tuple(row) for row in await session.execute(
        select(DatasetClass.dataset_id, DatasetClass.class_id).where(
            DatasetClass.dataset_id.in_(dataset_ids), DatasetClass.class_id.in_(classes),
        )
    )}
    session.add_all([
        DatasetClass(dataset_id=dataset_id, class_id=class_id, name=name)
        for dataset_id in dataset_ids for class_id, name in classes.items()
        if (dataset_id, class_id) not in present
    ])
    await session.flush()
    await session.execute(update(Dataset).where(Dataset.id.in_(dataset_ids)).values(class_count=(
        select(func.count()).select_from(DatasetClass)
        .where(DatasetClass.dataset_id == Dataset.id).scalar_subquery()
    )).execution_options(synchronize_session=False))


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


def _selection_order(parts: list[Dataset], ids: list[int]) -> list[Dataset]:
    groups = {part.id: part.upload_group_id or part.id for part in parts}
    group_order = {}
    for key in ids:
        group_order.setdefault(groups[key], len(group_order))
    return sorted(parts, key=lambda part: (group_order[groups[part.id]], part.upload_part_index or 0))


async def has_upload_labels(session: AsyncSession, drafts: list[Dataset]) -> bool:
    if any(part.annotation_count for part in drafts):
        return True
    # Background images can have a matching label file with no objects.
    return bool(await session.scalar(select(Image.id).where(
        Image.dataset_id.in_([part.id for part in drafts]), Image.has_label_source.is_(True),
    ).limit(1)))


async def _require_processed(session: AsyncSession, drafts: list[Dataset], *, confirm_labeling: bool) -> None:
    active = await session.scalar(select(UploadJob.id).where(
        UploadJob.dataset_id.in_([part.id for part in drafts]),
        UploadJob.state.in_(("queued", "running", "awaiting_class_resolution")),
    ).limit(1))
    if active is not None or any(part.status != "ready" for part in drafts):
        raise HTTPException(409, "업로드 처리가 끝나지 않았습니다.")
    if confirm_labeling and not await has_upload_labels(session, drafts):
        raise HTTPException(422, "이미지와 라벨을 함께 올린 경우에만 완료를 선택할 수 있습니다.")


async def commit_uploads(
    session: AsyncSession, workspace_id: int, user_id: int, ids: list[int],
    *, commit: bool = True, require_drafts: bool = False, confirm_labeling: bool = False,
):
    scope = _upload_parts(workspace_id, user_id, ids, include_visible=not require_drafts)
    if require_drafts:
        # A draft published separately during file preparation is no longer
        # eligible for deletion by the background merge.
        scope = scope.where(Dataset.is_placeholder.is_(True))
    parts = await _lock_parts(session, scope)
    if not set(ids).issubset(part.id for part in parts):
        raise HTTPException(404, "데이터셋을 찾을 수 없습니다.")
    drafts = [part for part in parts if part.is_placeholder]
    if drafts:
        draft_ids = [part.id for part in drafts]
        await _require_processed(session, drafts, confirm_labeling=confirm_labeling)
        confirmed_at = datetime.now(timezone.utc) if confirm_labeling else None
        for part in drafts:
            part.labeling_confirmed_at = confirmed_at
            part.is_placeholder = False
        published = (await session.execute(
            update(ProjectClass).where(
                ProjectClass.upload_dataset_id.is_not(None),
                _class_in_datasets(Dataset.id.in_(draft_ids)),
            ).values(upload_dataset_id=None)
            .returning(ProjectClass.project_id, ProjectClass.class_id, ProjectClass.name)
        )).all()
        await _sync_published_classes(session, drafts)
        by_project: dict[int, dict[int, str]] = {}
        for project_id, class_id, name in published:
            by_project.setdefault(project_id, {})[class_id] = name
        for project_id, classes in by_project.items():
            await add_classes_to_project_datasets(session, project_id, classes, skip=draft_ids)
        await session.execute(update(Project).where(
            Project.id.in_({part.project_id for part in drafts}),
        ).values(updated_at=func.now()))
    if commit:
        await session.commit()
    # Preserve selection order when the client uses the result as merge sources.
    return _selection_order(parts, ids)


def _merge_targets(source_ids: list[int]):
    """Hidden datasets reserved to absorb these upload drafts."""
    return select(Dataset).where(
        Dataset.is_placeholder.is_(True),
        Dataset.id.in_(select(DatasetMergeSource.merged_dataset_id).where(
            DatasetMergeSource.source_dataset_id.in_(source_ids),
        )),
    ).order_by(Dataset.id).with_for_update()


async def reserve_upload_merge(
    session: AsyncSession, storage_dir: Path, workspace_id: int, user_id: int, ids: list[int], name: str,
    *, confirm_labeling: bool = False,
) -> tuple[Dataset, UploadJob]:
    """Reserve the single dataset that one multi-bundle upload becomes.

    Nothing is published here: the merge job publishes the drafts, fills the
    target and deletes the drafts in one transaction.
    """

    parts = await _lock_parts(session, _upload_parts(workspace_id, user_id, ids).where(
        Dataset.is_placeholder.is_(True), Dataset.is_merged.is_(False),
    ))
    if not set(ids).issubset(part.id for part in parts):
        raise HTTPException(404, "데이터셋을 찾을 수 없습니다.")
    if len(parts) < 2:
        raise HTTPException(422, "합칠 업로드가 2개 이상이어야 합니다.")
    if len(parts) > MAX_MERGE_SOURCES:
        raise HTTPException(409, detail={
            "code": "too_many_merge_sources",
            "message": f"올릴 항목이 {len(parts)}개입니다. 한 번에 올릴 수 있는 항목은 {MAX_MERGE_SOURCES}개까지입니다.",
        })
    await _require_processed(session, parts, confirm_labeling=confirm_labeling)
    part_ids = [part.id for part in parts]
    targets = list(await session.scalars(_merge_targets(part_ids).where(
        Dataset.workspace_id == workspace_id, Dataset.created_by == user_id,
    )))
    target = targets[0] if targets else None
    if target is not None:
        job = await session.scalar(select(UploadJob).where(
            UploadJob.dataset_id == target.id, UploadJob.state.in_(("queued", "running")),
        ).order_by(UploadJob.id.desc()).limit(1))
        if job is not None:
            return target, job
    created: Path | None = None
    try:
        # Draft names are bundle names the user never sees: one must not block the chosen name.
        for part in parts:
            if part.name == name and part is not target:
                part.name = f"{name[:200]}-{part.id}"
        await session.flush()
        if target is None:
            target = Dataset(
                workspace_id=workspace_id, project_id=parts[0].project_id, name=name, status="pending",
                storage_path="", is_merged=True, merge_purpose="merge", is_placeholder=True, created_by=user_id,
            )
            session.add(target)
            await session.flush()
            created = create_dataset_storage(storage_dir, target.id)
            # Never left empty: deleting a dataset resolves this path.
            target.storage_path = storage_relative_path(storage_dir, created)
        else:
            target.name = name
            target.status = "pending"
        # The target stays hidden until the merge succeeds. A new attempt can change the choice.
        target.labeling_confirmed_at = datetime.now(timezone.utc) if confirm_labeling else None
        await session.execute(delete(DatasetMergeSource).where(or_(
            DatasetMergeSource.merged_dataset_id.in_([item.id for item in targets]),
            DatasetMergeSource.source_dataset_id.in_(part_ids),
        )))
        session.add_all([
            DatasetMergeSource(merged_dataset_id=target.id, source_dataset_id=part.id, position=position)
            for position, part in enumerate(_selection_order(parts, ids))
        ])
        image_total = sum(part.image_count for part in parts)
        job = UploadJob(
            dataset_id=target.id, kind="dataset_merge", state="queued", phase="queued", total=image_total,
            processed=0, image_total=image_total, image_processed=0, upload_ids=[],
        )
        session.add(job)
        await session.commit()
    except IntegrityError:
        await session.rollback()
        if created is not None:
            shutil.rmtree(created, ignore_errors=True)
        raise
    await session.refresh(target)
    await session.refresh(job)
    return target, job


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
    # A reserved merge target must not keep holding its name once its drafts are gone.
    targets = list(await session.scalars(_merge_targets(ids)))
    await delete_locked_datasets(session, storage_dir, [*drafts, *targets])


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
    # A reserved merge ("업로드 완료" pressed) keeps its drafts until the merge job ends.
    if await session.scalar(select(UploadJob.id).where(
        UploadJob.dataset_id.in_(select(DatasetMergeSource.merged_dataset_id).where(
            DatasetMergeSource.source_dataset_id.in_(ids),
        )),
        UploadJob.state.in_(("queued", "running")),
    ).limit(1)) is not None:
        return False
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
        return all(_latest_tree_mtime(path, stop_at=cutoff.timestamp()) < cutoff.timestamp()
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

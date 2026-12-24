"""Publish a reviewed job as two independent datasets in one transaction."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import Row, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.class_colors import class_color
from app.config import Settings
from app.db import set_local_lock_timeout
from app.deps import CurrentWorkspace, lock_actor_workspace
from app.models import (
    Annotation, AutoLabelFrame, AutoLabelJob, Dataset, DatasetClass, Image, MediaObject,
    Project, ProjectClass, UploadJob,
)
from app.services.auto_label_names import english_name
from app.services.dataset_merge import (
    MERGE_BATCH_SIZE, DatasetMergeConflict, _MergeFiles, _stage_batch, copy_source_images,
)
from app.services.labels import yolo_line
from app.services.quota import charge_storage
from app.services.split import training_source_key
from app.services.storage import (
    FileCommit, StorageBoundaryError, create_dataset_storage, finish_file_write,
    merge_staging_directory, storage_relative_path,
)
from app.services.auto_label_weights import weight_info
from app.services.upload_drafts import add_classes_to_project_datasets


_CHANGED = "원본이나 검수 내용이 변경되었습니다. 새로고침 후 다시 시도해 주세요."
_NAME_TAKEN = "같은 이름의 결과 데이터셋이 있습니다. 이름을 변경한 뒤 다시 시도해 주세요."
_GROUPS = ("pass", "fail")


def _check_review(source: Dataset | None, job: AutoLabelJob | None, version: int) -> None:
    if source is None or job is None:
        raise HTTPException(404, detail="오토 라벨링 검수를 찾을 수 없습니다.")
    if (source.status != "ready" or job.status != "ready" or job.version != version
            or job.total <= 0 or source.image_count != job.total or job.processed != job.total):
        raise HTTPException(409, detail=_CHANGED)
    if job.reviewed != job.total:
        raise HTTPException(409, detail="모든 이미지를 검수한 뒤 완료해 주세요.")
    if len(source.name) > 250:
        raise HTTPException(409, detail="결과 이름을 만들려면 원본 이름을 250자 이내로 줄여 주세요.")


async def _catalog_plan(
    session: AsyncSession, project_id: int, job: AutoLabelJob, *, publishing: bool,
) -> tuple[dict[int, int], list[ProjectClass], list[ProjectClass]]:
    query = select(ProjectClass).where(
        ProjectClass.project_id == project_id,
    ).order_by(ProjectClass.class_id)
    rows = list(await session.scalars(query.with_for_update() if publishing else query))
    existing = [row for row in rows if row.upload_dataset_id is None]
    # Pending uploads reserve IDs, but only publication needs to check name conflicts.
    by_name = {row.name: row for row in (rows if publishing else existing)}
    aliases = {}
    for row in by_name.values():
        key = english_name(row.name)
        aliases[key] = row if key not in aliases else None
    next_id = rows[-1].class_id + 1 if rows else 0
    added = []
    class_remap = {}
    custom = weight_info(job.model or "") is not None
    for selected in job.selected_classes:
        model_id, name = selected["class_id"], selected["name"]
        match = by_name.get(name)
        if match is None and not custom:
            match = aliases.get(name)
        # Some imported YOLO datasets use '0' for person.
        if match is None and not custom and name == "person" and model_id == 0:
            match = by_name.get("0")
        if match is None:
            match = ProjectClass(project_id=project_id, class_id=next_id, name=name, color=class_color(next_id))
            by_name[name] = match
            added.append(match)
            next_id += 1
        elif match.upload_dataset_id is not None:
            raise HTTPException(409, detail="클래스 업로드가 진행 중입니다. 완료 후 다시 시도해 주세요.")
        class_remap[model_id] = match.class_id
    return class_remap, existing, added


async def review_catalog(session: AsyncSession, project_id: int, job: AutoLabelJob) -> dict:
    remap, existing, added = await _catalog_plan(session, project_id, job, publishing=False)
    model_names = {remap[item["class_id"]]: item["name"] for item in job.selected_classes}
    classes = []
    for row in existing + added:
        item = dict(class_id=row.class_id, name=row.name, color=row.color)
        if row.class_id in model_names:
            item["model_name"] = model_names[row.class_id]
        classes.append(item)
    return {"project_classes": [row.name for row in existing], "review_classes": classes}


async def _catalog(
    session: AsyncSession, project_id: int, job: AutoLabelJob,
) -> tuple[dict[int, int], dict[int, str]]:
    remap, existing, added = await _catalog_plan(session, project_id, job, publishing=True)
    session.add_all(added)
    await add_classes_to_project_datasets(session, project_id, {row.class_id: row.name for row in added}, skip=[])
    return remap, {row.class_id: row.name for row in existing + added}


def _frames(job_id: int, source_id: int, workspace_id: int):
    return select(
        AutoLabelFrame.position, AutoLabelFrame.decision, AutoLabelFrame.threshold,
        Image.id, Image.dataset_id, Image.filename, Image.media_object_id,
        Image.file_path, Image.thumb_path, Image.display_path, Image.original_bytes,
        Image.thumb_bytes, Image.display_bytes, MediaObject.workspace_id.label("media_workspace"),
    ).select_from(AutoLabelFrame).join(Image, Image.id == AutoLabelFrame.image_id).join(
        MediaObject, MediaObject.id == Image.media_object_id,
    ).where(
        AutoLabelFrame.job_id == job_id, Image.dataset_id == source_id,
        MediaObject.workspace_id == workspace_id, AutoLabelFrame.boxes.is_not(None),
    ).order_by(AutoLabelFrame.position).limit(MERGE_BATCH_SIZE)


async def _stage(
    session: AsyncSession, root: Path, files: dict[str, _MergeFiles],
    workspace_id: int, source_id: int, job_id: int, total: int,
) -> None:
    """Link immutable bundles without holding a connection or blocking concurrent reviews."""
    for group in files.values():
        (group.staging / "files").mkdir(parents=True)
    query = _frames(job_id, source_id, workspace_id)
    cursor = -1
    while True:
        async with AsyncSession(session.bind) as reader:
            rows = list(await reader.execute(query.where(AutoLabelFrame.position > cursor)))
        if not rows:
            break
        if any(row.decision not in files or row.threshold is None for row in rows):
            raise HTTPException(409, detail="모든 이미지를 검수한 뒤 완료해 주세요.")
        for decision, group in files.items():
            subset = [row for row in rows if row.decision == decision]
            if subset:
                group.media.update(await finish_file_write(asyncio.to_thread(
                    _stage_batch, root, group.staging / "files", workspace_id, subset,
                )))
        cursor = rows[-1].position
    if (sum(len(group.media) for group in files.values()) != total
            or not files["pass"].media.keys().isdisjoint(files["fail"].media)):
        raise HTTPException(409, detail=_CHANGED)


def _accepted_boxes(
    row: Row, class_remap: dict[int, int], review_ids: dict[str, int] | None = None,
) -> list[Annotation]:
    annotations = []
    # Legacy single-class frames have no per-box class ID.
    default_id = next(iter(class_remap)) if len(class_remap) == 1 else None
    boxes = row.boxes if review_ids is None else row.review_boxes
    for box in boxes:
        if "confidence" in box and box["confidence"] < row.threshold:
            continue
        if review_ids is None:
            class_id = class_remap.get(box.get("class_id", default_id))
            if class_id is None:
                raise HTTPException(409, detail=_CHANGED)
        else:
            class_id = review_ids.get(box["name"])
            if class_id is None:
                raise HTTPException(409, detail=f'{row.position + 1}번째 이미지의 {box["name"]} 클래스가 변경됐습니다. '
                                    '검수를 다시 열고 박스의 클래스를 선택해 주세요.')
        coords = (box["cx"], box["cy"], box["w"], box["h"])
        annotations.append(Annotation(
            class_id=class_id, cx=coords[0], cy=coords[1], w=coords[2], h=coords[3],
            serialized_bytes=len(yolo_line(class_id, coords).encode()),
        ))
    return annotations


async def _copy_frames(
    session: AsyncSession, source: Dataset, job: AutoLabelJob, targets: dict[str, Dataset],
    files: dict[str, _MergeFiles], user_id: int, class_remap: dict[int, int], catalog: dict[int, str],
) -> int:
    source_keys = {source.id: training_source_key(source.id, source.upload_group_id)}
    review_ids = {name: class_id for class_id, name in catalog.items()}
    review_ids.update({item["name"]: class_remap[item["class_id"]] for item in job.selected_classes})
    query = _frames(job.id, source.id, source.workspace_id).add_columns(
        AutoLabelFrame.boxes, AutoLabelFrame.review_boxes,
        Image.rel_path, Image.stem, Image.split, Image.width, Image.height,
        Image.training_source_key, Image.training_group_key,
        Image.has_label_source, Image.label_status, Image.is_modified,
    )
    cursor, required = -1, 0
    now = datetime.now(timezone.utc)
    while rows := list(await session.execute(query.where(AutoLabelFrame.position > cursor))):
        for decision, target in targets.items():
            subset = [row for row in rows if row.decision == decision]
            if not subset:
                continue
            group = files[decision]
            # The source's (split, stem) is unique. Use merge's media identity checks
            # and accounting but never import the original annotations or assignments.
            copied = copy_source_images(
                group, target_dataset_id=target.id, workspace_id=source.workspace_id,
                relative_directory=Path(target.storage_path) / group.directory_name,
                images=subset, annotations_by_image={}, source_keys=source_keys,
                offsets={}, class_remap={}, occupied_keys=set(), reserved_keys=set(),
            )
            for image, row in zip(copied.images, subset, strict=True):
                image.training_source_key = row.training_source_key or source_keys[source.id]
                image.filename, image.rel_path = row.filename, row.rel_path
                image.is_modified = False
                edited = row.review_boxes is not None
                if edited and decision == "pass":
                    raise HTTPException(409, detail=_CHANGED)
                image.has_label_source = decision == "pass" or edited
                image.label_status = "labeled" if image.has_label_source else "unlabeled"
                if image.has_label_source:
                    image.labeled_by, image.labeled_at = user_id, now
                    image.annotations = _accepted_boxes(row, class_remap, review_ids if edited else None)
                    image.box_count = len(image.annotations)
                    target.annotation_count += image.box_count
            session.add_all(copied.images)
            target.image_count += len(copied.images)
            required += copied.accounted_bytes
        await session.flush()
        cursor = rows[-1].position
    if sum(target.image_count for target in targets.values()) != job.total:
        raise HTTPException(409, detail=_CHANGED)
    return required


async def complete_auto_label(
    session: AsyncSession, settings: Settings, *, workspace: CurrentWorkspace,
    user_id: int, job_id: int, version: int,
) -> tuple[Dataset, Dataset]:
    pair = (await session.execute(select(Dataset, AutoLabelJob).join(
        AutoLabelJob, AutoLabelJob.dataset_id == Dataset.id,
    ).where(
        AutoLabelJob.id == job_id, Dataset.workspace_id == workspace.id,
        Dataset.is_placeholder.is_(False),
    ))).one_or_none()
    if pair is None:
        raise HTTPException(404, detail="오토 라벨링 검수를 찾을 수 없습니다.")
    source, job = pair
    _check_review(source, job, version)
    project_id, source_id, source_name, total = source.project_id, source.id, source.name, job.total
    names = {group: f"{source_name}_{group}" for group in _GROUPS}
    if await session.scalar(select(Dataset.id).where(
        Dataset.workspace_id == workspace.id, Dataset.name.in_(list(names.values())),
    ).limit(1)):
        raise HTTPException(409, detail=_NAME_TAKEN)
    await session.rollback()

    async with merge_staging_directory(settings.storage_dir) as staging:
        files = {group: _MergeFiles(staging / "files" / group, {}) for group in _GROUPS}
        publication = FileCommit()
        directories: dict[str, Path] = {}
        try:
            await _stage(session, settings.storage_dir, files, workspace.id, source_id, job_id, total)
            await set_local_lock_timeout(session)
            await lock_actor_workspace(session, workspace.id, user_id, "editor")
            project = await session.scalar(select(Project).where(
                Project.id == project_id, Project.workspace_id == workspace.id,
            ).with_for_update())
            if project is None or project.label_type != "bbox" or project.archived_at is not None:
                raise HTTPException(409, detail=_CHANGED)
            source = await session.scalar(select(Dataset).where(
                Dataset.id == source_id, Dataset.workspace_id == workspace.id,
                Dataset.project_id == project.id, Dataset.is_placeholder.is_(False),
            ).with_for_update())
            job = await session.scalar(select(AutoLabelJob).where(
                AutoLabelJob.id == job_id, AutoLabelJob.dataset_id == source_id,
            ).with_for_update())
            _check_review(source, job, version)
            if job.total != total or source.name != source_name or await session.scalar(
                select(func.count()).select_from(Image).where(Image.dataset_id == source.id)
            ) != total:
                raise HTTPException(409, detail=_CHANGED)
            if await session.scalar(select(UploadJob.id).where(
                UploadJob.dataset_id == source.id,
                UploadJob.state.in_(("queued", "running", "awaiting_class_resolution")),
            ).limit(1)):
                raise HTTPException(409, detail="업로드 완료 후 다시 시도해 주세요.")

            class_remap, catalog = await _catalog(session, project.id, job)
            targets = {group: Dataset(
                project_id=project.id, workspace_id=workspace.id, created_by=user_id,
                name=names[group], status="ready", storage_path="", class_count=len(catalog),
            ) for group in _GROUPS}
            session.add_all(targets.values())
            try:
                # The workspace-wide unique constraint also covers other projects
                # concurrently creating an output with the same name.
                await session.flush()
            except IntegrityError as error:
                raise HTTPException(409, detail=_NAME_TAKEN) from error
            for group, target in targets.items():
                directories[group] = create_dataset_storage(settings.storage_dir, target.id)
                target.storage_path = storage_relative_path(settings.storage_dir, directories[group])
                session.add_all([DatasetClass(dataset_id=target.id, class_id=key, name=name)
                                 for key, name in catalog.items()])

            required = await _copy_frames(session, source, job, targets, files, user_id, class_remap, catalog)
            await charge_storage(session, workspace.id, required, settings=settings)
            project.updated_at = func.now()
            await session.delete(job)
            await session.flush()
            for group, path in directories.items():
                files[group].publish(path)
            await publication.commit(session)
            return targets["pass"], targets["fail"]
        except BaseException as error:
            if publication.restore_on_error:
                # Return entire unpublished datasets for cleanup outside the DB locks.
                for group, path in directories.items():
                    try:
                        path.rename(files[group].staging / "uncommitted")
                    except OSError as cleanup_error:
                        error.add_note(f"Result cleanup failed: {cleanup_error}")
            await session.rollback()
            if isinstance(error, (DatasetMergeConflict, StorageBoundaryError, FileNotFoundError)):
                raise HTTPException(409, detail=_CHANGED) from error
            raise

"""Create an independent dataset snapshot from multiple source datasets."""

from __future__ import annotations

import asyncio
import hashlib
import os
import shutil
from contextlib import asynccontextmanager
from collections import defaultdict
from dataclasses import dataclass
from itertools import chain, islice
from pathlib import Path
from typing import Any, Literal

from sqlalchemy import Row, delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.class_colors import class_color
from app.services.labels import yolo_line
from app.config import Settings
from app.db import set_local_lock_timeout
from app.services.assignments import lock_actor_workspace
from app.models import (
    Annotation,
    Dataset,
    DatasetClass,
    DatasetMergeSource,
    Image,
    MediaObject,
    Project,
    ProjectClass,
    RunImage,
    TrainingRun,
    UploadJob,
    UploadSession,
)
from app.services.image_names import (
    PairKey,
    SuffixOffsets,
    available_pair_key,
    replace_filename_stem,
)
from app.services.quota import (
    apply_dataset_storage_release,
    decrease_bytes_used,
    increase_bytes_used,
    plan_dataset_storage_release,
)
from app.services.storage import (
    FileCommit,
    StoragePaths,
    contained_storage_path,
    create_dataset_storage,
    dataset_storage_path,
    finalize_staged_deletions,
    finish_file_write,
    merge_staging_directory,
    restore_staged_deletions,
    stage_deletions_async,
    storage_relative_path,
)
from app.services.uploads import existing_upload_directories
from app.services.split import (
    training_group_key as build_training_group_key,
    training_source_key as build_training_source_key,
)


# Cloudflare closes proxied requests that do not produce a response within
# roughly two minutes. Keep only predictably small snapshots inline; larger
# work is persisted as a job and polled through /api/jobs/{id}.
DATASET_MERGE_INLINE_WORK_LIMIT = 10_000
MERGE_BATCH_SIZE = 256
MergePurpose = Literal["merge", "train"]


class DatasetMergeConflict(ValueError):
    def __init__(self, detail: str | dict[str, Any]) -> None:
        super().__init__(detail if isinstance(detail, str) else detail["code"])
        self.detail = detail


class DatasetMergeNotFound(LookupError):
    pass


@dataclass(frozen=True)
class DatasetMergeResult:
    dataset: Dataset
    sources: list[Dataset]
    reused: bool = False
    job: UploadJob | None = None


@dataclass(frozen=True)
class _CopiedImages:
    images: list[Image]
    annotation_count: int
    accounted_bytes: int


@dataclass
class _MergeTotals:
    image_count: int = 0
    annotation_count: int = 0
    accounted_bytes: int = 0


def _promote_merge_purpose(
    dataset: Dataset,
    requested_purpose: MergePurpose,
) -> bool:
    """Apply a purpose without ever downgrading a training-purpose snapshot."""

    if dataset.merge_purpose == "train":
        return False
    if dataset.merge_purpose is None or requested_purpose == "train":
        dataset.merge_purpose = requested_purpose
        return True
    return False


def _link_or_copy(source: Path, target: Path) -> None:
    if not source.is_file():
        raise FileNotFoundError(f"병합할 이미지 파일이 없습니다: {source.name}")
    if target.exists():
        raise FileExistsError(f"병합 대상 파일이 이미 있습니다: {target.name}")
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(source, target)
    except OSError:
        try:
            shutil.copy2(source, target)
        except Exception:
            target.unlink(missing_ok=True)
            raise


def _link_bundle_or_copy(pairs: list[tuple[Path, Path]]) -> bool:
    """Hardlink an immutable media bundle atomically, or copy all of it.

    Returning ``True`` means every target is another directory entry for the
    same physical bundle.  A single failed link rolls the bundle back before
    copying so quota accounting never mistakes a partial copy for shared data.
    """

    for source, target in pairs:
        if not source.is_file():
            raise FileNotFoundError(
                f"병합할 이미지 파일이 없습니다: {source.name}"
            )
        if target.exists():
            raise FileExistsError(
                f"병합 대상 파일이 이미 있습니다: {target.name}"
            )
        target.parent.mkdir(parents=True, exist_ok=True)

    linked_targets: list[Path] = []
    try:
        for source, target in pairs:
            os.link(source, target)
            linked_targets.append(target)
        return True
    except OSError:
        for target in reversed(linked_targets):
            target.unlink(missing_ok=True)

    try:
        for source, target in pairs:
            shutil.copy2(source, target)
    except Exception:
        for _source, target in reversed(pairs):
            target.unlink(missing_ok=True)
        raise
    return False


def _safe_filename(value: str) -> str:
    filename = Path(value).name
    if (
        not filename
        or filename in {".", ".."}
        or filename != value
        or "\x00" in filename
    ):
        raise DatasetMergeConflict("병합할 이미지의 파일명이 올바르지 않습니다.")
    return filename


MEDIA_CHANGED = "파일 준비 중 병합 원본이 변경되었습니다. 새로고침 후 다시 시도하세요."


@dataclass(frozen=True, slots=True)
class _PreparedMedia:
    identity: bytes
    hardlinked: bool
    original_bytes: int
    thumb_bytes: int
    display_bytes: int


@dataclass(frozen=True)
class _MergeFiles:
    staging: Path
    media: dict[int, _PreparedMedia]

    @property
    def directory_name(self) -> str:
        return self.staging.name.removeprefix(".")

    def publish(self, target: Path) -> Path:
        destination = target / self.directory_name
        if destination.exists():
            raise DatasetMergeConflict("병합 파일 경로가 이미 존재합니다.")
        (self.staging / "files").rename(destination)
        return destination


def _media_identity(row: Row) -> bytes:
    # Retain a fixed-size key per file instead of all source path strings.
    # Label edits are intentionally absent: we read them in the final transaction.
    values = (
        row.dataset_id, row.media_object_id, row.media_workspace, row.filename,
        row.file_path, row.thumb_path, row.display_path,
    )
    return hashlib.sha256(repr(values).encode()).digest()


def _stage_batch(
    root: Path, directory: Path, workspace_id: int, rows: list[Row],
) -> dict[int, _PreparedMedia]:
    paths = StoragePaths(root)
    result = {}
    for row in rows:
        suffix = Path(_safe_filename(row.filename)).suffix
        original = paths.contained(row.file_path)
        thumb = paths.contained(row.thumb_path)
        pairs = [
            (original, directory / "original" / f"{row.id}{suffix}"),
            (thumb, directory / "thumbs" / f"{row.id}.jpg"),
        ]
        display_bytes = 0
        if row.display_path is not None:
            display = paths.contained(row.display_path)
            pairs.append((display, directory / "display" / f"{row.id}.jpg"))
            display_bytes = row.display_bytes or display.stat().st_size
        if row.media_workspace == workspace_id:
            linked = _link_bundle_or_copy(pairs)
        else:
            linked = False
            for source, target in pairs:
                _link_or_copy(source, target)
        result[row.id] = _PreparedMedia(
            _media_identity(row), linked, row.original_bytes or original.stat().st_size,
            row.thumb_bytes or thumb.stat().st_size, display_bytes,
        )
    return result


@asynccontextmanager
async def _stage_merge_files(
    settings: Settings, session: AsyncSession, dataset_ids: list[int], workspace_id: int,
    *, draft_owner: int | None = None,
):
    """Copy immutable media without holding a transaction across filesystem work."""
    async with merge_staging_directory(settings.storage_dir) as staging:
        files = _MergeFiles(staging, {})
        directory = staging / "files"
        directory.mkdir()
        statement = (
            select(
                Image.id, Image.dataset_id, Image.filename, Image.media_object_id,
                Image.file_path, Image.thumb_path, Image.display_path,
                Image.original_bytes, Image.thumb_bytes, Image.display_bytes,
                MediaObject.workspace_id.label("media_workspace"),
            )
            .select_from(Image)
            .join(Dataset, Dataset.id == Image.dataset_id)
            .outerjoin(MediaObject, MediaObject.id == Image.media_object_id)
            .where(Image.dataset_id.in_(dataset_ids), Dataset.workspace_id == workspace_id)
            .order_by(Image.id).limit(MERGE_BATCH_SIZE)
        )
        if draft_owner is None:
            statement = statement.where(Dataset.is_placeholder.is_(False))
        else:
            statement = statement.where(
                Dataset.is_placeholder.is_(True), Dataset.created_by == draft_owner,
            )
        cursor = None
        while True:
            page = statement if cursor is None else statement.where(Image.id > cursor)
            async with AsyncSession(session.bind) as reader:
                rows = list(await reader.execute(page))
            if not rows:
                break
            try:
                batch = await finish_file_write(asyncio.to_thread(
                    _stage_batch, settings.storage_dir, directory, workspace_id, rows,
                ))
            except FileNotFoundError as error:
                raise DatasetMergeConflict(MEDIA_CHANGED) from error
            files.media.update(batch)
            if len(rows) < MERGE_BATCH_SIZE:
                break
            cursor = rows[-1].id
        try:
            yield files
        except BaseException as error:
            # Release publication locks before reclaiming a potentially large tree.
            if session.in_transaction():
                try:
                    await session.rollback()
                except Exception as rollback_error:
                    error.add_note(f"merge rollback failed: {type(rollback_error).__name__}")
            raise


def copy_source_images(
    files: _MergeFiles,
    *,
    target_dataset_id: int,
    workspace_id: int,
    relative_directory: Path,
    images: list[Row],
    annotations_by_image: dict[int, list[Row]],
    source_keys: dict[int, str],
    offsets: SuffixOffsets,
    class_remap: dict[tuple[int, int], int],
    occupied_keys: set[PairKey],
    reserved_keys: set[PairKey],
) -> _CopiedImages:
    copied_images: list[Image] = []
    annotation_count = 0
    accounted_bytes = 0

    for source_image in images:
        image_source_key = source_keys[source_image.dataset_id]
        annotations = []
        for annotation in annotations_by_image.get(source_image.id, ()):
            target_class_id = class_remap[
                (source_image.dataset_id, annotation.class_id)
            ]
            annotations.append(
                Annotation(
                    class_id=target_class_id,
                    cx=annotation.cx,
                    cy=annotation.cy,
                    w=annotation.w,
                    h=annotation.h,
                    points=list(annotation.points) if annotation.points is not None else None,
                    serialized_bytes=(
                        len(yolo_line(target_class_id, annotation.points).encode())
                        if annotation.points is not None else annotation.serialized_bytes
                    ),
                )
            )

        filename = _safe_filename(source_image.filename)
        key = (source_image.split, source_image.stem)
        storage_key = key
        if key in occupied_keys:
            storage_key = available_pair_key(
                key,
                occupied_keys,
                Path(filename).suffix,
                offsets=offsets,
                reserved=reserved_keys,
            )
        occupied_keys.add(storage_key)
        stem = storage_key[1]
        merged_filename = replace_filename_stem(filename, stem)
        split_directory = (
            source_image.split
            if source_image.split in {"train", "val", "test"}
            else "unsplit"
        )
        prepared = files.media.get(source_image.id)
        if prepared is None or prepared.identity != _media_identity(source_image):
            raise DatasetMergeConflict(MEDIA_CHANGED)
        original_bytes = prepared.original_bytes
        thumb_bytes = prepared.thumb_bytes
        display_bytes = prepared.display_bytes
        # Physical paths use immutable source IDs. The visible filename and
        # split still follow the collision rules of the locked target.
        original_target = relative_directory / "original" / f"{source_image.id}{Path(filename).suffix}"
        thumb_target = relative_directory / "thumbs" / f"{source_image.id}.jpg"
        display_target = relative_directory / "display" / f"{source_image.id}.jpg"
        if prepared.hardlinked:
            media = {"media_object_id": source_image.media_object_id}
        else:
            accounted_bytes += original_bytes + display_bytes + thumb_bytes
            media = {"media_object": MediaObject(
                workspace_id=workspace_id,
                created_by_dataset_id=target_dataset_id,
                original_bytes=original_bytes,
                display_bytes=display_bytes,
                thumb_bytes=thumb_bytes,
            )}

        annotation_count += len(annotations)
        copied_images.append(
            Image(
                dataset_id=target_dataset_id,
                **media,
                stem=stem,
                filename=merged_filename,
                rel_path=f"images/{split_directory}/{merged_filename}",
                training_source_key=image_source_key,
                training_group_key=(
                    source_image.training_group_key
                    or build_training_group_key(
                        image_source_key,
                        filename=source_image.filename,
                        rel_path=source_image.rel_path,
                        media_object_id=source_image.media_object_id,
                    )
                ),
                split=source_image.split,
                width=source_image.width,
                height=source_image.height,
                file_path=original_target.as_posix(),
                display_path=(
                    display_target.as_posix()
                    if source_image.display_path is not None
                    else None
                ),
                thumb_path=thumb_target.as_posix(),
                original_bytes=original_bytes,
                display_bytes=display_bytes,
                thumb_bytes=thumb_bytes,
                box_count=len(annotations),
                has_label_source=source_image.has_label_source,
                # A snapshot imports label content (including an explicit
                # empty completion), not the source team's active work.
                label_status="labeled" if (
                    source_image.label_status == "labeled"
                    or source_image.has_label_source or annotations
                ) else "unlabeled",
                is_modified=source_image.is_modified,
                annotations=annotations,
            )
        )

    return _CopiedImages(
        images=copied_images,
        annotation_count=annotation_count,
        accounted_bytes=accounted_bytes,
    )


async def _merge_classes(
    session: AsyncSession, project: Project, dataset_ids: list[int],
) -> tuple[list[ProjectClass], dict[tuple[int, int], int]]:
    project_id = project.id
    source_class_name = {
        (dataset_id, class_id): name
        for dataset_id, class_id, name in await session.execute(
            select(DatasetClass.dataset_id, DatasetClass.class_id, DatasetClass.name)
            .where(DatasetClass.dataset_id.in_(dataset_ids))
        )
    }
    # Legacy annotations may refer to IDs missing from the source catalog.
    used = await session.execute(
        select(Image.dataset_id, Annotation.class_id)
        .join(Annotation, Annotation.image_id == Image.id)
        .where(Image.dataset_id.in_(dataset_ids))
        .distinct()
    )
    for dataset_id, class_id in used:
        source_class_name.setdefault((dataset_id, class_id), f"class_{class_id}")

    project_class_rows = list(
        (
            await session.scalars(
                select(ProjectClass)
                .where(ProjectClass.project_id == project_id, ProjectClass.upload_dataset_id.is_(None))
                .order_by(ProjectClass.class_id)
                .with_for_update()
            )
        ).all()
    )
    project_class_id_by_name = {
        row.name: row.class_id for row in project_class_rows
    }
    missing_names = sorted(
        set(source_class_name.values()) - set(project_class_id_by_name)
    )
    next_class_id = max(
        (row.class_id for row in project_class_rows),
        default=-1,
    ) + 1
    for class_name in missing_names:
        project_class = ProjectClass(
            project_id=project_id,
            class_id=next_class_id,
            name=class_name,
            color=class_color(next_class_id),
        )
        session.add(project_class)
        project_class_rows.append(project_class)
        project_class_id_by_name[class_name] = next_class_id
        next_class_id += 1
    if missing_names:
        project.updated_at = func.now()

    class_remap = {
        key: project_class_id_by_name[class_name]
        for key, class_name in source_class_name.items()
    }

    return project_class_rows, class_remap


async def _copy_in_batches(
    session: AsyncSession,
    settings: Settings,
    *,
    target_dataset_id: int,
    workspace_id: int,
    target_storage: Path,
    sources: list[Dataset],
    class_remap: dict[tuple[int, int], int],
    occupied_keys: set[PairKey],
    files: _MergeFiles,
) -> _MergeTotals:
    # Reserve original names across all batches before assigning any suffix.
    # Only IDs and names are kept for the entire merge, in caller source order.
    source_keys = {
        source.id: build_training_source_key(source.id, source.upload_group_id)
        for source in sources
    }
    reserved_keys: set[PairKey] = set()
    offsets: SuffixOffsets = {}
    ids_by_source: dict[int, list[int]] = defaultdict(list)
    keys = await session.stream(
        select(Image.dataset_id, Image.id, Image.split, Image.stem)
        .where(Image.dataset_id.in_(list(source_keys)))
        .order_by(Image.dataset_id, Image.id)
        .execution_options(yield_per=1000)
    )
    async for dataset_id, image_id, split, stem in keys:
        ids_by_source[dataset_id].append(image_id)
        reserved_keys.add((split, stem))

    if sum(map(len, ids_by_source.values())) != len(files.media):
        raise DatasetMergeConflict(MEDIA_CHANGED)
    relative_directory = Path(storage_relative_path(settings.storage_dir, target_storage)) / files.directory_name
    totals = _MergeTotals()
    ordered_ids = chain.from_iterable(ids_by_source[source.id] for source in sources)
    while ids := list(islice(ordered_ids, MERGE_BATCH_SIZE)):
        rows = await session.execute(
            select(
                Image.id, Image.dataset_id, Image.filename, Image.rel_path, Image.stem,
                Image.split, Image.width, Image.height, Image.training_group_key,
                Image.file_path, Image.thumb_path, Image.display_path, Image.original_bytes,
                Image.thumb_bytes, Image.display_bytes, Image.has_label_source,
                Image.label_status, Image.is_modified, Image.media_object_id,
                MediaObject.workspace_id.label("media_workspace"),
            )
            .select_from(Image)
            .outerjoin(MediaObject, MediaObject.id == Image.media_object_id)
            .where(Image.id.in_(ids))
        )
        by_id = {row.id: row for row in rows}
        annotations_by_image: dict[int, list[Row]] = defaultdict(list)
        for annotation in await session.execute(
            select(
                Annotation.image_id, Annotation.class_id, Annotation.cx, Annotation.cy,
                Annotation.w, Annotation.h, Annotation.points, Annotation.serialized_bytes,
            )
            .where(Annotation.image_id.in_(ids))
            .order_by(Annotation.image_id, Annotation.id)
        ):
            annotations_by_image[annotation.image_id].append(annotation)
        copied = await finish_file_write(asyncio.to_thread(
            copy_source_images,
            files,
            target_dataset_id=target_dataset_id,
            workspace_id=workspace_id,
            relative_directory=relative_directory,
            images=[by_id[image_id] for image_id in ids],
            annotations_by_image=annotations_by_image,
            source_keys=source_keys,
            offsets=offsets,
            class_remap=class_remap,
            occupied_keys=occupied_keys,
            reserved_keys=reserved_keys,
        ))
        session.add_all(copied.images)
        # Flush releases pending ORM objects without committing a partial merge.
        await session.flush()
        totals.image_count += len(copied.images)
        totals.annotation_count += copied.annotation_count
        totals.accounted_bytes += copied.accounted_bytes
        del copied
    return totals


async def merge_datasets(
    settings: Settings,
    session: AsyncSession,
    *,
    name: str,
    dataset_ids: list[int],
    workspace_id: int,
    purpose: MergePurpose = "merge",
    actor_id: int | None = None,
) -> DatasetMergeResult:
    # Resolve reuse, conflicts and background reservations without copying.
    # An inline merge repeats the same checks after releasing all locks.
    await set_local_lock_timeout(session)
    result = await _merge_locked(
        settings, session, name=name, dataset_ids=dataset_ids,
        workspace_id=workspace_id, purpose=purpose, files=None,
    )
    if result is not None:
        return result
    await session.rollback()
    async with _stage_merge_files(settings, session, dataset_ids, workspace_id) as files:
        await set_local_lock_timeout(session)
        if actor_id is not None:
            await lock_actor_workspace(session, workspace_id, actor_id, "admin")
        result = await _merge_locked(
            settings, session, name=name, dataset_ids=dataset_ids,
            workspace_id=workspace_id, purpose=purpose, files=files,
        )
        assert result is not None
        return result


async def _merge_locked(
    settings: Settings,
    session: AsyncSession,
    *,
    name: str,
    dataset_ids: list[int],
    workspace_id: int,
    purpose: MergePurpose,
    files: _MergeFiles | None,
    target_dataset_id: int | None = None,
    merge_job_id: int | None = None,
    absorb_sources: bool = False,
) -> DatasetMergeResult | None:
    """Return None only when a new inline merge needs its media prepared."""
    # Parent first: ingestion and catalog triggers can touch sibling datasets.
    references = (await session.execute(select(Dataset.id, Dataset.project_id).where(
        Dataset.id.in_(dataset_ids), Dataset.workspace_id == workspace_id,
        Dataset.is_placeholder.is_(False),
    ))).all()
    if len(references) != len(set(dataset_ids)):
        raise DatasetMergeNotFound("선택한 데이터셋을 찾을 수 없습니다.")
    project_ids = {row.project_id for row in references}
    # Invalid cross-project input still follows the existing validation order.
    # Lock its parents first as well, without locking datasets in reverse order.
    for project_id in sorted(project_ids):
        project = await session.scalar(select(Project).where(
            Project.id == project_id, Project.workspace_id == workspace_id,
        ).with_for_update())
        if project is None:
            raise DatasetMergeNotFound("프로젝트를 찾을 수 없습니다.")

    source_rows = (
        await session.scalars(
            select(Dataset)
            .where(
                Dataset.id.in_(dataset_ids),
                Dataset.workspace_id == workspace_id,
                Dataset.project_id.in_(project_ids),
                Dataset.is_placeholder.is_(False),
            )
            .order_by(Dataset.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).all()
    source_by_id = {dataset.id: dataset for dataset in source_rows}
    if len(source_by_id) != len(dataset_ids):
        raise DatasetMergeNotFound("선택한 데이터셋을 찾을 수 없습니다.")
    sources = [source_by_id[dataset_id] for dataset_id in dataset_ids]
    if any(dataset.status != "ready" for dataset in sources):
        raise DatasetMergeConflict("사용 가능한 데이터셋만 합칠 수 있습니다.")
    if any(dataset.is_merged for dataset in sources):
        raise DatasetMergeConflict("병합 데이터셋은 다시 합칠 수 없습니다.")
    if len(project_ids) != 1:
        raise DatasetMergeConflict("같은 프로젝트의 데이터셋만 합칠 수 있습니다.")
    reserved_target: Dataset | None = None
    overlapping_merge_ids = list(
        (
            await session.scalars(
                select(DatasetMergeSource.merged_dataset_id)
                .where(
                    DatasetMergeSource.source_dataset_id.in_(dataset_ids)
                )
                .distinct()
                .order_by(DatasetMergeSource.merged_dataset_id)
            )
        ).all()
    )
    if overlapping_merge_ids:
        existing_merges = {
            dataset.id: dataset
            for dataset in (
                await session.scalars(
                    select(Dataset)
                    .where(
                        Dataset.id.in_(overlapping_merge_ids),
                        Dataset.workspace_id == workspace_id,
                        Dataset.project_id == project_id,
                        Dataset.is_placeholder.is_(False),
                    )
                    .order_by(Dataset.id)
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            ).all()
        }
        membership_rows = (
            await session.execute(
                select(
                    DatasetMergeSource.merged_dataset_id,
                    DatasetMergeSource.source_dataset_id,
                )
                .where(
                    DatasetMergeSource.merged_dataset_id.in_(
                        overlapping_merge_ids
                    )
                )
                .order_by(
                    DatasetMergeSource.merged_dataset_id,
                    DatasetMergeSource.position,
                )
            )
        ).all()
        source_ids_by_merge: dict[int, list[int]] = defaultdict(list)
        for merged_dataset_id, source_dataset_id in membership_rows:
            source_ids_by_merge[merged_dataset_id].append(source_dataset_id)

        requested_source_ids = set(dataset_ids)
        for merged_dataset_id in overlapping_merge_ids:
            existing = existing_merges.get(merged_dataset_id)
            existing_source_ids = source_ids_by_merge[merged_dataset_id]
            if (
                existing is not None
                and set(existing_source_ids) == requested_source_ids
            ):
                if existing.id == target_dataset_id:
                    purpose_changed = _promote_merge_purpose(existing, purpose)
                    if existing.status == "ready":
                        if purpose_changed:
                            await session.commit()
                            await session.refresh(existing)
                        return DatasetMergeResult(
                            dataset=existing,
                            sources=[
                                source_by_id[source_id]
                                for source_id in existing_source_ids
                            ],
                            reused=True,
                        )
                    if existing.status != "pending":
                        raise DatasetMergeConflict(
                            "실패한 병합 작업은 삭제한 뒤 다시 시도해 주세요."
                        )
                    reserved_target = existing
                    break
                active_merge_job = await session.scalar(
                    select(UploadJob)
                    .where(
                        UploadJob.dataset_id == existing.id,
                        UploadJob.state.in_(
                            (
                                "queued",
                                "running",
                                "awaiting_class_resolution",
                            )
                        ),
                    )
                    .order_by(UploadJob.id.desc())
                    .limit(1)
                )
                if existing.status != "ready" and not (
                    existing.status == "pending" and active_merge_job is not None
                ):
                    raise DatasetMergeConflict(
                        "실패한 병합 작업은 삭제한 뒤 다시 시도해 주세요."
                    )
                purpose_changed = _promote_merge_purpose(existing, purpose)
                if purpose_changed:
                    await session.commit()
                    await session.refresh(existing)
                return DatasetMergeResult(
                    dataset=existing,
                    sources=[
                        source_by_id[source_id]
                        for source_id in existing_source_ids
                    ],
                    reused=True,
                    job=active_merge_job,
                )

        if reserved_target is None:
            conflict_id = next(
                (
                    merged_dataset_id
                    for merged_dataset_id in overlapping_merge_ids
                    if merged_dataset_id in existing_merges
                ),
                None,
            )
            if conflict_id is not None:
                existing = existing_merges[conflict_id]
                raise DatasetMergeConflict(
                    {
                        "code": "dataset_merge_source_overlap",
                        "merged_dataset": {
                            "id": existing.id,
                            "name": existing.name,
                            "source_dataset_ids": source_ids_by_merge[
                                conflict_id
                            ],
                        },
                    }
                )
            raise DatasetMergeConflict(
                "이미 다른 병합 데이터셋에 포함된 원본은 다시 합칠 수 없습니다."
            )

    if target_dataset_id is not None and reserved_target is None:
        raise DatasetMergeNotFound("병합 작업을 찾을 수 없습니다.")

    merged_membership = await session.scalar(
        select(DatasetMergeSource.merged_dataset_id)
        .where(
            DatasetMergeSource.merged_dataset_id.in_(dataset_ids)
        )
        .limit(1)
    )
    if merged_membership is not None:
        raise DatasetMergeConflict(
            "이미 다른 병합 데이터셋에 포함된 원본은 다시 합칠 수 없습니다."
        )
    active_job = await session.scalar(
        select(UploadJob.id)
        .where(
            UploadJob.dataset_id.in_(dataset_ids),
            UploadJob.state.in_(
                ("queued", "running", "awaiting_class_resolution")
            ),
        )
        .limit(1)
    )
    if active_job is not None:
        raise DatasetMergeConflict("업로드 처리 중인 데이터셋은 합칠 수 없습니다.")

    image_total = sum(dataset.image_count for dataset in sources)
    work_total = image_total + sum(
        dataset.annotation_count for dataset in sources
    )
    if (
        target_dataset_id is None
        and work_total > DATASET_MERGE_INLINE_WORK_LIMIT
    ):
        dataset = Dataset(
            workspace_id=workspace_id,
            project_id=project_id,
            name=name,
            status="pending",
            storage_path="",
            is_merged=True,
            merge_purpose=purpose,
        )
        session.add(dataset)
        await session.flush()
        session.add_all(
            [
                DatasetMergeSource(
                    merged_dataset_id=dataset.id,
                    source_dataset_id=source.id,
                    position=position,
                )
                for position, source in enumerate(sources)
            ]
        )
        job = UploadJob(
            dataset_id=dataset.id,
            kind="dataset_merge",
            state="queued",
            phase="queued",
            total=image_total,
            processed=0,
            image_total=image_total,
            image_processed=0,
            upload_ids=[],
        )
        session.add(job)
        await session.commit()
        await session.refresh(dataset)
        await session.refresh(job)
        return DatasetMergeResult(
            dataset=dataset,
            sources=sources,
            job=job,
        )

    if files is None:
        return None

    project_class_rows, class_remap = await _merge_classes(session, project, dataset_ids)
    dataset = reserved_target
    if dataset is None:
        dataset = Dataset(
            workspace_id=workspace_id,
            project_id=sources[0].project_id,
            name=name,
            status="pending",
            storage_path="",
            is_merged=True,
            merge_purpose=purpose,
        )
        session.add(dataset)
    else:
        dataset.status = "processing"
        dataset.storage_path = ""
    storage_path: Path | None = None
    publication = FileCommit()
    staged_deletions: list = []
    try:
        await session.flush()
        if reserved_target is not None:
            stale_storage = dataset_storage_path(
                settings.storage_dir,
                dataset.id,
            )
            if stale_storage.is_dir():
                # Remove an interrupted reservation with one rename. The
                # staging context reclaims its tree after the transaction.
                stale_storage.rename(files.staging / "stale")
        storage_path = create_dataset_storage(settings.storage_dir, dataset.id)
        dataset.storage_path = storage_relative_path(
            settings.storage_dir,
            storage_path,
        )
        copied = await _copy_in_batches(
            session, settings,
            target_dataset_id=dataset.id,
            workspace_id=workspace_id,
            target_storage=storage_path,
            sources=sources,
            class_remap=class_remap,
            occupied_keys=set(),
            files=files,
        )

        session.add_all(
            [
                DatasetClass(
                    dataset_id=dataset.id,
                    class_id=project_class.class_id,
                    name=project_class.name,
                )
                for project_class in project_class_rows
            ]
        )
        if reserved_target is None:
            session.add_all(
                [
                    DatasetMergeSource(
                        merged_dataset_id=dataset.id,
                        source_dataset_id=source.id,
                        position=position,
                    )
                    for position, source in enumerate(sources)
                ]
            )
        dataset.image_count = copied.image_count
        dataset.annotation_count = copied.annotation_count
        dataset.class_count = len(project_class_rows)
        dataset.status = "ready" if copied.image_count else "failed"
        quota_delta = copied.accounted_bytes
        if absorb_sources:
            if not copied.image_count:
                raise DatasetMergeConflict("병합할 이미지가 없습니다.")
            # Flush first: the release plan must see the surviving copies, or
            # hardlinked media shared with the sources would be released whole.
            await session.flush()
            release_plan = await plan_dataset_storage_release(session, dataset_ids)
            upload_ids = (await session.scalars(
                select(UploadSession.id).where(UploadSession.dataset_id.in_(dataset_ids))
                .order_by(UploadSession.id).with_for_update()
            )).all()
            remaining_uploads = await asyncio.to_thread(
                existing_upload_directories, settings.storage_dir, upload_ids,
            )
            staged_deletions = await stage_deletions_async(settings.storage_dir, [
                *(source.storage_path for source in sources), *remaining_uploads,
            ], session)
            await session.execute(delete(DatasetMergeSource).where(
                DatasetMergeSource.merged_dataset_id == dataset.id,
            ))
            for source in sources:
                await session.delete(source)
            await session.flush()
            await apply_dataset_storage_release(session, release_plan)
            dataset.is_merged = False
            dataset.merge_purpose = None
            project.updated_at = func.now()
            quota_delta -= release_plan.released_bytes
            sources = []
        if quota_delta >= 0:
            await increase_bytes_used(session, workspace_id, quota_delta)
        else:
            await decrease_bytes_used(session, workspace_id, -quota_delta)
        if merge_job_id is not None and copied.image_count:
            # A crash after publication must not replay an absorbed merge:
            # its source rows and membership disappear in this transaction.
            finished = await session.scalar(
                update(UploadJob).where(
                    UploadJob.id == merge_job_id, UploadJob.dataset_id == dataset.id,
                    UploadJob.kind == "dataset_merge", UploadJob.state == "running",
                ).values(
                    state="done", phase="done", processed=copied.image_count, total=copied.image_count,
                    image_processed=copied.image_count, image_total=copied.image_count,
                ).returning(UploadJob.id)
            )
            if finished is None:
                raise DatasetMergeConflict("병합 작업 상태가 변경되었습니다.")
        await session.flush()
        files.publish(storage_path)
        await publication.commit(session, staged_deletions)
    except BaseException as error:
        if not publication.restore_on_error:
            raise
        if not restore_staged_deletions(reversed(staged_deletions)):
            error.add_note("one or more absorbed dataset paths could not be restored")
        # Detach this attempt while the reservation is still locked. A retry
        # may reuse the same dataset directory immediately after rollback.
        if storage_path is not None and storage_path.is_dir():
            storage_path.rename(files.staging / "uncommitted")
        await session.rollback()
        raise
    await asyncio.to_thread(finalize_staged_deletions, staged_deletions)
    await session.refresh(dataset)
    return DatasetMergeResult(dataset=dataset, sources=sources)


async def run_dataset_merge_job(
    settings: Settings,
    session_factory: async_sessionmaker[AsyncSession],
    job_id: int,
) -> None:
    """Finish one persisted merge reservation outside the HTTP request."""

    from app.services.jobs import claim_upload_job, fail_job, transition_job

    try:
        if not await claim_upload_job(session_factory, job_id):
            return
        async with session_factory() as lookup_session:
            job = await lookup_session.get(UploadJob, job_id)
            if job is None or job.kind != "dataset_merge":
                raise LookupError("dataset merge job does not exist")
            target = await lookup_session.get(Dataset, job.dataset_id)
            if target is None:
                raise LookupError("dataset merge target does not exist")
            # Recover the commit-to-status gap left by older workers. Absorbed
            # uploads no longer have source links once the target is visible.
            if target.status == "ready" and target.image_count and not target.is_placeholder:
                job.state = job.phase = "done"
                job.processed = job.total = job.image_processed = job.image_total = target.image_count
                await lookup_session.commit()
                return
            dataset_ids = list(
                (
                    await lookup_session.scalars(
                        select(DatasetMergeSource.source_dataset_id)
                        .where(
                            DatasetMergeSource.merged_dataset_id == target.id
                        )
                        .order_by(DatasetMergeSource.position)
                    )
                ).all()
            )
            if len(dataset_ids) < 2:
                raise LookupError("dataset merge sources do not exist")
            target_dataset_id = target.id
            workspace_id = target.workspace_id
            name = target.name
            # A hidden target is a multi-bundle upload: its drafts are absorbed.
            absorb = target.is_placeholder
            user_id = target.created_by
            purpose: MergePurpose = target.merge_purpose or "merge"

        await transition_job(
            session_factory,
            job_id,
            "merging",
            state="running",
        )
        async with session_factory() as merge_session, _stage_merge_files(
            settings, merge_session, dataset_ids, workspace_id,
            draft_owner=user_id if absorb else None,
        ) as files:
            # Draft publication, class synchronization, absorption and quota
            # updates remain in one transaction after the files are ready.
            if absorb:
                from app.services.upload_drafts import commit_uploads  # circular import

                # The drafts and the target are published only inside this
                # transaction: on failure everything stays an unpublished draft.
                await commit_uploads(
                    merge_session, workspace_id, user_id, dataset_ids,
                    commit=False, require_drafts=True,
                )
                published = await merge_session.scalar(
                    update(Dataset).where(
                        Dataset.id == target_dataset_id,
                        Dataset.workspace_id == workspace_id,
                        Dataset.created_by == user_id,
                        Dataset.is_placeholder.is_(True),
                        Dataset.status == "pending",
                    ).values(is_placeholder=False).returning(Dataset.id)
                )
                if published is None:
                    raise DatasetMergeConflict(MEDIA_CHANGED)
            result = await _merge_locked(
                settings,
                merge_session,
                name=name,
                dataset_ids=dataset_ids,
                workspace_id=workspace_id,
                purpose=purpose,
                target_dataset_id=target_dataset_id,
                merge_job_id=job_id,
                absorb_sources=absorb,
                files=files,
            )
            assert result is not None
        if result.dataset.status != "ready":
            raise DatasetMergeConflict("병합할 이미지가 없습니다.")
    except asyncio.CancelledError:
        # A running job is intentionally left durable. Startup recovery resets
        # it to queued and removes any uncommitted filesystem leftovers.
        raise
    except Exception as error:
        await fail_job(session_factory, job_id, str(error))


async def extend_merged_dataset(
    settings: Settings,
    session: AsyncSession,
    *,
    merged_dataset_id: int,
    dataset_ids: list[int],
    workspace_id: int,
    purpose: MergePurpose = "merge",
    actor_id: int | None = None,
) -> DatasetMergeResult:
    # This request owns its transaction. Release the workspace lookup before
    # validating the merge graph in a disposable preflight session.
    if session.in_transaction():
        await session.rollback()
    async with AsyncSession(session.bind) as preflight:
        await set_local_lock_timeout(preflight)
        await _extend_locked(
            settings, preflight, merged_dataset_id=merged_dataset_id,
            dataset_ids=dataset_ids, workspace_id=workspace_id, purpose=purpose, files=None,
        )
    async with _stage_merge_files(settings, session, dataset_ids, workspace_id) as files:
        await set_local_lock_timeout(session)
        if actor_id is not None:
            await lock_actor_workspace(session, workspace_id, actor_id, "admin")
        result = await _extend_locked(
            settings, session, merged_dataset_id=merged_dataset_id,
            dataset_ids=dataset_ids, workspace_id=workspace_id, purpose=purpose, files=files,
        )
        assert result is not None
        return result


async def _extend_locked(
    settings: Settings,
    session: AsyncSession,
    *,
    merged_dataset_id: int,
    dataset_ids: list[int],
    workspace_id: int,
    purpose: MergePurpose,
    files: _MergeFiles | None,
) -> DatasetMergeResult | None:
    requested_ids = [merged_dataset_id, *dataset_ids]
    # Parent first: ingestion and catalog triggers can touch sibling datasets.
    references = (await session.execute(select(Dataset.id, Dataset.project_id).where(
        Dataset.id.in_(requested_ids), Dataset.workspace_id == workspace_id,
        Dataset.is_placeholder.is_(False),
    ))).all()
    if len(references) != len(set(requested_ids)):
        raise DatasetMergeNotFound("선택한 데이터셋을 찾을 수 없습니다.")
    project_ids = {row.project_id for row in references}
    # Invalid cross-project input still follows the existing validation order.
    # Lock its parents first as well, without locking datasets in reverse order.
    for project_id in sorted(project_ids):
        project = await session.scalar(select(Project).where(
            Project.id == project_id, Project.workspace_id == workspace_id,
        ).with_for_update())
        if project is None:
            raise DatasetMergeNotFound("프로젝트를 찾을 수 없습니다.")

    dataset_rows = (
        await session.scalars(
            select(Dataset)
            .where(
                Dataset.id.in_(requested_ids),
                Dataset.workspace_id == workspace_id,
                Dataset.project_id.in_(project_ids),
                Dataset.is_placeholder.is_(False),
            )
            .order_by(Dataset.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).all()
    dataset_by_id = {dataset.id: dataset for dataset in dataset_rows}
    if len(dataset_by_id) != len(set(requested_ids)):
        raise DatasetMergeNotFound("선택한 데이터셋을 찾을 수 없습니다.")
    target = dataset_by_id[merged_dataset_id]
    sources = [dataset_by_id[dataset_id] for dataset_id in dataset_ids]
    if merged_dataset_id in dataset_ids:
        raise DatasetMergeConflict("대상 병합 데이터셋은 추가 원본이 될 수 없습니다.")
    if not target.is_merged:
        raise DatasetMergeConflict("병합 데이터셋만 확장할 수 있습니다.")
    if target.status != "ready" or any(source.status != "ready" for source in sources):
        raise DatasetMergeConflict("사용 가능한 데이터셋만 합칠 수 있습니다.")
    if any(source.project_id != target.project_id for source in sources):
        raise DatasetMergeConflict("같은 프로젝트의 데이터셋만 합칠 수 있습니다.")

    target_memberships = list(
        (
            await session.execute(
                select(
                    DatasetMergeSource.source_dataset_id,
                    DatasetMergeSource.position,
                )
                .where(DatasetMergeSource.merged_dataset_id == target.id)
                .order_by(DatasetMergeSource.position)
                .with_for_update()
            )
        ).all()
    )
    if not target_memberships:
        raise DatasetMergeConflict(
            "원본 정보가 없는 병합 데이터셋은 확장할 수 없습니다."
        )

    losing_merges = [source for source in sources if source.is_merged]
    losing_ids = [dataset.id for dataset in losing_merges]
    losing_memberships = list(
        (
            await session.execute(
                select(
                    DatasetMergeSource.merged_dataset_id,
                    DatasetMergeSource.source_dataset_id,
                    DatasetMergeSource.position,
                )
                .where(DatasetMergeSource.merged_dataset_id.in_(losing_ids))
                .order_by(
                    DatasetMergeSource.merged_dataset_id,
                    DatasetMergeSource.position,
                )
                .with_for_update()
            )
        ).all()
    ) if losing_ids else []
    memberships_by_merge: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for losing_id, source_id, position in losing_memberships:
        memberships_by_merge[losing_id].append((source_id, position))
    if any(not memberships_by_merge[dataset.id] for dataset in losing_merges):
        raise DatasetMergeConflict(
            "원본 정보가 없는 병합 데이터셋은 통합할 수 없습니다."
        )

    linked_source_rows = (
        await session.execute(
            select(
                DatasetMergeSource.source_dataset_id,
                DatasetMergeSource.merged_dataset_id,
            ).where(
                DatasetMergeSource.source_dataset_id.in_(
                    [source.id for source in sources]
                )
            )
        )
    ).all()
    if linked_source_rows:
        linked_id, linked_merge_id = linked_source_rows[0]
        if linked_merge_id == target.id:
            raise DatasetMergeConflict(
                "이미 대상 병합 데이터셋에 포함된 원본입니다."
            )
        raise DatasetMergeConflict(
            "다른 병합 데이터셋에 포함된 원본은 해당 병합 데이터셋을 선택해 통합하세요."
        )

    leaf_source_ids = [
        source_id for source_id, _position in target_memberships
    ]
    for source in sources:
        if source.is_merged:
            leaf_source_ids.extend(
                source_id for source_id, _position in memberships_by_merge[source.id]
            )
        else:
            leaf_source_ids.append(source.id)
    leaf_rows = (
        await session.scalars(
            select(Dataset)
            .where(
                Dataset.id.in_(leaf_source_ids),
                Dataset.workspace_id == workspace_id,
                Dataset.project_id == target.project_id,
                Dataset.is_placeholder.is_(False),
            )
        )
    ).all()
    leaf_by_id = {dataset.id: dataset for dataset in leaf_rows}
    if len(leaf_by_id) != len(set(leaf_source_ids)):
        raise DatasetMergeNotFound("병합 원본 데이터셋을 찾을 수 없습니다.")
    result_sources = [leaf_by_id[dataset_id] for dataset_id in leaf_source_ids]

    active_dataset_ids = list({target.id, *dataset_ids, *leaf_source_ids})
    active_job = await session.scalar(
        select(UploadJob.id)
        .where(
            UploadJob.dataset_id.in_(active_dataset_ids),
            UploadJob.state.in_(
                ("queued", "running", "awaiting_class_resolution")
            ),
        )
        .limit(1)
    )
    if active_job is not None:
        raise DatasetMergeConflict("업로드 처리 중인 데이터셋은 합칠 수 없습니다.")
    active_run = await session.scalar(
        select(TrainingRun.id)
        .where(
            or_(
                TrainingRun.dataset_id.in_(losing_ids),
                select(RunImage.id).join(Image, Image.id == RunImage.image_id).where(
                    RunImage.run_id == TrainingRun.id, Image.dataset_id.in_(losing_ids),
                ).exists(),
            ),
            TrainingRun.workspace_id == workspace_id,
            TrainingRun.state.in_(("running", "canceling")),
        )
        .limit(1)
    ) if losing_ids else None
    if active_run is not None:
        raise DatasetMergeConflict(
            "진행 중인 학습이 참조하는 병합 데이터셋은 통합할 수 없습니다."
        )

    if files is None:
        return None

    project_class_rows, class_remap = await _merge_classes(session, project, dataset_ids)
    existing_keys = set(
        (
            await session.execute(
                select(Image.split, Image.stem).where(
                    Image.dataset_id == target.id
                )
            )
        ).all()
    )
    target_storage = contained_storage_path(
        settings.storage_dir,
        target.storage_path,
    )
    if not target_storage.is_dir():
        raise DatasetMergeConflict("대상 병합 데이터셋의 저장소가 없습니다.")

    publication = FileCommit()
    published_files: Path | None = None
    staged_deletions = []
    try:
        copied = await _copy_in_batches(
            session, settings,
            target_dataset_id=target.id,
            workspace_id=workspace_id,
            target_storage=target_storage,
            sources=sources,
            class_remap=class_remap,
            occupied_keys=existing_keys,
            files=files,
        )

        target_class_ids = set(
            (
                await session.scalars(
                    select(DatasetClass.class_id).where(
                        DatasetClass.dataset_id == target.id
                    )
                )
            ).all()
        )
        session.add_all(
            [
                DatasetClass(
                    dataset_id=target.id,
                    class_id=project_class.class_id,
                    name=project_class.name,
                )
                for project_class in project_class_rows
                if project_class.class_id not in target_class_ids
            ]
        )

        next_position = max(
            (position for _source_id, position in target_memberships),
            default=-1,
        ) + 1
        for source in sources:
            if source.is_merged:
                for source_id, _position in memberships_by_merge[source.id]:
                    await session.execute(
                        update(DatasetMergeSource)
                        .where(
                            DatasetMergeSource.merged_dataset_id == source.id,
                            DatasetMergeSource.source_dataset_id == source_id,
                        )
                        .values(
                            merged_dataset_id=target.id,
                            position=next_position,
                        )
                    )
                    next_position += 1
            else:
                session.add(
                    DatasetMergeSource(
                        merged_dataset_id=target.id,
                        source_dataset_id=source.id,
                        position=next_position,
                    )
                )
                next_position += 1

        await session.flush()
        release_plan = await plan_dataset_storage_release(
            session,
            losing_ids,
        )

        staged_deletions = await stage_deletions_async(
            settings.storage_dir,
            [losing_merge.storage_path for losing_merge in losing_merges], session,
        )
        for losing_merge in losing_merges:
            await session.delete(losing_merge)
        await session.flush()
        await apply_dataset_storage_release(session, release_plan)

        target.image_count += copied.image_count
        target.annotation_count += copied.annotation_count
        target.class_count = len(project_class_rows)
        _promote_merge_purpose(target, purpose)
        project.updated_at = func.now()
        quota_delta = copied.accounted_bytes - release_plan.released_bytes
        if quota_delta > 0:
            await increase_bytes_used(session, workspace_id, quota_delta)
        elif quota_delta < 0:
            await decrease_bytes_used(session, workspace_id, -quota_delta)
        await session.flush()
        published_files = files.publish(target_storage)
        await publication.commit(session, staged_deletions)
    except BaseException as error:
        if not publication.restore_on_error:
            raise
        try:
            restored = restore_staged_deletions(reversed(staged_deletions))
            if not restored:
                error.add_note("one or more merged dataset paths could not be restored")
        except BaseException as restore_error:
            error.add_note(
                "merged dataset restore also failed: "
                f"{type(restore_error).__name__}"
            )
        try:
            if published_files is not None:
                published_files.rename(files.staging / "files")
        except BaseException as cleanup_error:
            error.add_note(
                "merged dataset copied-file cleanup also failed: "
                f"{type(cleanup_error).__name__}"
            )
        try:
            await session.rollback()
        except BaseException as rollback_error:
            error.add_note(
                "merged dataset rollback also failed: "
                f"{type(rollback_error).__name__}"
            )
        raise

    await asyncio.to_thread(finalize_staged_deletions, staged_deletions)
    await session.refresh(target)
    return DatasetMergeResult(dataset=target, sources=result_sources)

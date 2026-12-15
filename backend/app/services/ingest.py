"""Checkpointed dataset ingestion from normalized collected files."""

from __future__ import annotations

import asyncio
import os
import shutil
import tempfile
import time
from bisect import bisect_right
from collections import defaultdict
from collections.abc import Callable, Iterator
from dataclasses import dataclass, replace
from itertools import islice
from pathlib import Path, PurePosixPath
from uuid import uuid4

from sqlalchemy import and_, case, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.class_colors import class_color
from app.config import Settings
from app.db import is_retryable_lock_error, set_local_lock_timeout
from app.models import (
    Annotation,
    Dataset,
    DatasetClass,
    Image,
    ImportIssue,
    MediaObject,
    Project,
    ProjectClass,
    UploadJob,
    UploadSession,
)
from app.services.adapter_coco import CocoAdapterResult, adapt_coco
from app.services.adapter_labelme import LabelMeAdapterResult, adapt_labelme
from app.services.adapter_voc import VocAdapterResult, adapt_voc
from app.services.collect import (
    CollectedFile,
    SourceFile,
    collect_sources,
    collect_zip,
)
from app.services.class_resolution import (
    POLYGON_KEY,
    ClassResolutionNameConflict,
    PolygonSample,
    build_class_resolution_plan,
    carried_resolutions,
    polygon_action,
    polygon_fingerprint,
    polygon_sample_objects,
    project_renames_for_resolutions,
    validate_class_resolutions,
)
from app.services.derive import (
    ImageDecodeError,
    PreparedImage,
    prepare_image,
    write_preview,
)
from app.services.dataset_partition import (
    balanced_image_partition_sizes,
    dataset_partition_name,
)
from app.services.format_detect import (
    detect_formats,
    find_voc_annotation_documents,
)
from app.services.jobs import (
    UploadJobChanged, claim_upload_job, fail_job, requeue_upload_after_lock_failure, transition_job,
)
from app.services.image_names import (
    PairKey,
    SuffixOffsets,
    available_pair_key,
    replace_filename_stem,
)
from app.services.labels import (
    IssueData,
    ParsedBox,
    class_catalog_issue,
    classes_for_ids,
    load_classes_with_source,
    ParsedLabel,
    parse_yolo_batch,
    yolo_line,
)
from app.services.preparation import run_preparation
from app.services.quota import increase_bytes_used
from app.services.storage import (
    FileCommit,
    StoragePaths,
    contained_storage_path,
    create_dataset_storage,
    finish_file_write as _finish_file_write,
    storage_relative_path,
    storage_root,
)
from app.services.split import (
    training_group_key as build_training_group_key,
    training_source_key as build_training_source_key,
)
from app.services.upload_drafts import add_classes_to_project_datasets
from app.services.uploads import (
    UploadSource,
    assemble_uploads,
    assembled_upload_path,
    polygon_sample_path,
    upload_directory,
    upload_ids_match,
)
from app.services.validate import RejectedFile, validate_image_file
from app.services.zipsafe import ZipIssue, ZipLimits, ZipSafetyError


BeforeCommit = Callable[[], None]
FORMAT_PRIORITY = ("yolo", "coco", "voc", "labelme")
IMAGE_PREPARE_CONCURRENCY = 4
PROGRESS_PUBLISH_INTERVAL_SECONDS = 0.5
POLYGON_SAMPLE_LIMIT = 3


class ClassResolutionRequired(RuntimeError):
    """Signal that ingestion paused before any dataset content was written."""

    def __init__(self, job_id: int) -> None:
        super().__init__(f"upload job {job_id} requires class resolution")
        self.job_id = job_id


@dataclass(frozen=True)
class IngestImageWork:
    key: PairKey
    source: CollectedFile
    storage_item: CollectedFile
    storage_stem: str
    boxes: tuple[ParsedBox, ...]
    issues: tuple[IssueData, ...]
    has_label_source: bool


@dataclass(frozen=True)
class PreparedIngestImage:
    work: IngestImageWork
    prepared: PreparedImage | None
    issues: tuple[IssueData, ...]


def _stem(item: CollectedFile) -> str:
    return Path(item.rel_path).stem


def _issue(kind: str, path: str, detail: str) -> IssueData:
    return IssueData(kind=kind, path=path, detail=detail)


def _ignored_detail(item: CollectedFile) -> str:
    suffix = Path(item.rel_path).suffix.lower()
    if item.kind == "zip" or suffix == ".zip":
        return "ZIP 안에 중첩된 ZIP 파일은 풀지 않았습니다."
    if suffix == ".json":
        return "COCO/JSON 파일에서 라벨 정보를 찾지 못했습니다."
    if suffix == ".xml":
        return "VOC/XML 파일에서 라벨 정보를 찾지 못했습니다."
    return "이미지, YOLO 라벨 또는 지원하는 클래스 정보 파일이 아니어서 제외했습니다."


def _pair_key(item: CollectedFile) -> PairKey:
    return (item.split, _stem(item))


def _replace_item_stem(
    item: CollectedFile,
    stem: str,
) -> CollectedFile:
    return replace(
        item,
        rel_path=replace_filename_stem(item.rel_path, stem),
    )


def _index_pairable_items(
    items: list[CollectedFile],
    *,
    consumed_documents: set[str] | None = None,
) -> tuple[
    dict[PairKey, CollectedFile],
    dict[PairKey, CollectedFile],
    list[IssueData],
]:
    image_candidates: dict[PairKey, list[CollectedFile]] = defaultdict(list)
    label_candidates: dict[PairKey, list[CollectedFile]] = defaultdict(list)
    issues: list[IssueData] = []
    consumed = consumed_documents or set()
    for item in sorted(items, key=lambda candidate: candidate.rel_path):
        if item.kind in {"other", "zip"} and item.rel_path not in consumed:
            issues.append(
                _issue(
                    "ignored_file",
                    item.rel_path,
                    _ignored_detail(item),
                )
            )
        if item.kind not in {"image", "label"}:
            continue
        key = _pair_key(item)
        target = image_candidates if item.kind == "image" else label_candidates
        target[key].append(item)

    image_by_key: dict[PairKey, CollectedFile] = {}
    label_by_key: dict[PairKey, CollectedFile] = {}
    occupied_keys = set(image_candidates) | set(label_candidates)
    offsets: SuffixOffsets = {}
    ordered_keys = [
        *image_candidates,
        *(key for key in label_candidates if key not in image_candidates),
    ]

    for key in ordered_keys:
        images = image_candidates.get(key, [])
        labels = label_candidates.get(key, [])
        assigned_image_keys: list[PairKey] = []
        for index, image in enumerate(images):
            assigned_key = key
            if index > 0:
                assigned_key = available_pair_key(
                    key,
                    occupied_keys,
                    Path(image.rel_path).suffix,
                    offsets=offsets,
                )
                occupied_keys.add(assigned_key)
            image_by_key[assigned_key] = image
            assigned_image_keys.append(assigned_key)

        if assigned_image_keys:
            for index, label in enumerate(labels[: len(assigned_image_keys)]):
                label_by_key[assigned_image_keys[index]] = label
            extra_labels = labels[len(assigned_image_keys) :]
        else:
            if labels:
                label_by_key[key] = labels[0]
            extra_labels = labels[1:]

        for label in extra_labels:
            kept = labels[0]
            split, stem = key
            issues.append(
                _issue(
                    "ignored_file",
                    label.rel_path,
                    (
                        f"분할 {split or 'null'}에서 파일명 {stem}의 YOLO 라벨이 중복됩니다. "
                        f"경로 이름순으로 첫 번째인 {kept.rel_path} 파일을 사용했습니다."
                    ),
                )
            )
    return image_by_key, label_by_key, issues


def _adapter_images(
    result: CocoAdapterResult | VocAdapterResult | LabelMeAdapterResult | None,
) -> dict[str, tuple]:
    if result is None:
        return {}
    return {
        image.rel_path: image.boxes
        for image in result.ir.images
    }


def _merge_class_catalogs(
    catalogs: dict[str, dict[int, str]],
    used_formats: set[str],
    source_paths: dict[str, str],
) -> tuple[
    dict[int, str],
    dict[str, dict[int, int]],
    dict[int, str],
]:
    classes: dict[int, str] = {}
    class_id_by_name: dict[str, int] = {}
    remaps: dict[str, dict[int, int]] = {}
    class_sources: dict[int, str] = {}

    for annotation_format in FORMAT_PRIORITY:
        if annotation_format not in used_formats:
            continue
        remap: dict[int, int] = {}
        for source_id, name in sorted(catalogs[annotation_format].items()):
            class_id = class_id_by_name.get(name)
            if class_id is None:
                if source_id not in classes:
                    class_id = source_id
                else:
                    class_id = 0
                    while class_id in classes:
                        class_id += 1
                classes[class_id] = name
                class_id_by_name[name] = class_id
                class_sources[class_id] = source_paths[annotation_format]
            remap[source_id] = class_id
        remaps[annotation_format] = remap
    return classes, remaps, class_sources


def _remap_boxes(
    boxes: list[ParsedBox] | tuple,
    remap: dict[int, int],
) -> list[ParsedBox]:
    return [
        ParsedBox(
            class_id=remap[box.class_id],
            cx=box.cx,
            cy=box.cy,
            w=box.w,
            h=box.h,
            points=box.points,
        )
        for box in boxes
    ]


async def _polygon_sample(
    settings: Settings,
    upload_ids: list[int],
    candidates: list[tuple[CollectedFile, tuple]],
) -> PolygonSample | None:
    """Describe one uploaded image's polygons for the conversion question.

    The preview image is best effort: an unreadable image moves on to the next
    candidate, and without any preview the outlines are still returned.
    """

    if not candidates:
        return None
    for image, objects in candidates if upload_ids else ():
        extension = PurePosixPath(image.rel_path).suffix.removeprefix(".").lower()
        try:
            await _finish_file_write(
                write_preview(
                    image.abs_path,
                    extension,
                    polygon_sample_path(settings, upload_ids[0]),
                )
            )
        except (ImageDecodeError, OSError):
            continue
        return {
            "image_path": image.rel_path,
            "objects": polygon_sample_objects(objects),
            "has_image": True,
        }
    image, objects = candidates[0]
    return {
        "image_path": image.rel_path,
        "objects": polygon_sample_objects(objects),
        "has_image": False,
    }


def _validate_source(
    item: CollectedFile, allowed_extensions: tuple[str, ...], upload_root: Path,
) -> bool:
    validate_image_file(item.abs_path, item.rel_path, allowed_extensions)
    return upload_root in item.abs_path.resolve().parents


def _build_chunk_images(
    prepared_results: list[PreparedIngestImage],
    *,
    storage_dir: Path,
    active_final_chunk: Path,
    dataset_id: int,
    workspace_id: int,
    image_source_key: str,
    source_rel_paths: dict[str, str],
) -> tuple[list[Image], int, int]:
    """Prepare transient rows before taking the checkpoint locks."""
    paths = StoragePaths(storage_dir)
    images: list[Image] = []
    chunk_annotation_count = 0
    chunk_bytes = 0
    for result in prepared_results:
        prepared = result.prepared
        if prepared is None:
            continue
        file_path = active_final_chunk / prepared.file_relative
        display_path = (
            active_final_chunk / prepared.display_relative
            if prepared.display_relative is not None
            else None
        )
        thumb_path = active_final_chunk / prepared.thumb_relative
        work = result.work
        # Market inputs use unique storage stems, retaining the NAS
        # identity atomically with each image checkpoint for retries.
        original_rel_path = source_rel_paths.get(
            work.source.rel_path, work.storage_item.rel_path,
        )
        image_filename = Path(original_rel_path).name
        image = Image(
            dataset_id=dataset_id,
            media_object=MediaObject(
                workspace_id=workspace_id,
                created_by_dataset_id=dataset_id,
                original_bytes=prepared.original_bytes,
                display_bytes=prepared.display_bytes,
                thumb_bytes=prepared.thumb_bytes,
            ),
            stem=work.storage_stem,
            filename=image_filename,
            rel_path=original_rel_path,
            training_source_key=image_source_key,
            training_group_key=build_training_group_key(
                image_source_key,
                filename=image_filename,
                rel_path=original_rel_path,
            ),
            split=work.storage_item.split,
            width=prepared.width,
            height=prepared.height,
            file_path=paths.relative(file_path),
            display_path=(
                paths.relative(display_path)
                if display_path is not None
                else None
            ),
            thumb_path=paths.relative(thumb_path),
            original_bytes=prepared.original_bytes,
            display_bytes=prepared.display_bytes,
            thumb_bytes=prepared.thumb_bytes,
            box_count=len(work.boxes),
            has_label_source=work.has_label_source,
            label_status="labeled" if work.has_label_source or work.boxes else "unlabeled",
            is_modified=False,
        )
        image.annotations = [
            Annotation(
                class_id=box.class_id,
                cx=box.cx,
                cy=box.cy,
                w=box.w,
                h=box.h,
                points=list(box.points) if box.points is not None else None,
                serialized_bytes=len(yolo_line(box.class_id, box.points or (box.cx, box.cy, box.w, box.h)).encode()),
            )
            for box in work.boxes
        ]
        images.append(image)
        chunk_annotation_count += len(work.boxes)
        chunk_bytes += (
            prepared.original_bytes
            + prepared.display_bytes
            + prepared.thumb_bytes
        )
    return images, chunk_annotation_count, chunk_bytes


YOLO_PARSE_BATCH_SIZE = 256


async def _parse_yolo_files(
    labels: dict[PairKey, CollectedFile],
    known_ids: frozenset[int] | None,
    label_type: str,
    convert_polygons: bool,
) -> dict[PairKey, ParsedLabel]:
    # Keep small imports free of process startup and serialization costs.
    run = run_preparation if len(labels) >= YOLO_PARSE_BATCH_SIZE else asyncio.to_thread
    parsed: dict[PairKey, ParsedLabel] = {}
    entries = iter(labels.items())
    while batch := list(islice(entries, YOLO_PARSE_BATCH_SIZE)):
        files = [(item.abs_path, item.rel_path) for _, item in batch]
        results = await run(parse_yolo_batch, files, known_ids, label_type, convert_polygons)
        for (key, _), result in zip(batch, results, strict=True):
            parsed[key] = result
    return parsed


async def _known_yolo_ids(
    session_factory: async_sessionmaker[AsyncSession], job_id: int, uploaded: dict[int, str],
) -> frozenset[int]:
    async with session_factory() as session:
        dataset_classes = select(DatasetClass.class_id).join(
            UploadJob, UploadJob.dataset_id == DatasetClass.dataset_id,
        ).where(UploadJob.id == job_id)
        project_classes = select(ProjectClass.class_id).join(
            Dataset, Dataset.project_id == ProjectClass.project_id,
        ).join(UploadJob, UploadJob.dataset_id == Dataset.id).where(UploadJob.id == job_id)
        catalog = await session.scalars(dataset_classes.union_all(project_classes))
        return frozenset(uploaded).union(catalog)


async def _apply_chunk_counts(
    session: AsyncSession, dataset_id: int, *, images: int, annotations: int,
    classes: int, image_limit: int,
) -> None:
    # Keep KEY SHARE until the bulk inserts are done. A label save can update
    # the counter in the meantime, so apply deltas to the current row in SQL.
    await session.flush()
    stored = await session.scalar(
        update(Dataset)
        .where(Dataset.id == dataset_id, Dataset.image_count + images <= image_limit)
        .values(
            image_count=Dataset.image_count + images,
            annotation_count=Dataset.annotation_count + annotations,
            class_count=Dataset.class_count + classes,
            status=case((Dataset.status == "ready", "ready"), else_="processing"),
        )
        .returning(Dataset.id)
        .execution_options(synchronize_session=False)
    )
    if stored is None:
        raise RuntimeError(
            f"업로드 진행 상태를 저장하는 중에 데이터셋당 이미지 상한인 {image_limit:,}장을 초과했습니다."
        )


class _UploadPlanChanged(RuntimeError):
    """The planning snapshot became stale before publication."""


def _part_state(parts: list[Dataset]) -> tuple:
    # An unrelated box edit changes annotation_count but not the import plan.
    return tuple(sorted(
        (part.id, part.project_id, part.workspace_id, part.storage_path, part.name,
         part.is_placeholder, part.created_by, part.image_count, part.class_catalog_version,
         part.upload_group_id, part.upload_part_index, part.upload_part_count)
        for part in parts
    ))


async def _check_project_catalog(
    session: AsyncSession, project_id: int, expected: dict[int, tuple[str, int | None]],
) -> None:
    current = {
        class_id: (name, owner)
        for class_id, name, owner in await session.execute(
            select(ProjectClass.class_id, ProjectClass.name, ProjectClass.upload_dataset_id)
            .where(ProjectClass.project_id == project_id)
        )
    }
    if current != expected:
        raise _UploadPlanChanged("업로드 준비 중 프로젝트 클래스 구성이 변경되었습니다.")


async def _lock_upload_plan(
    session: AsyncSession, project: Project, parts: list[Dataset], job: UploadJob,
    catalog: dict[int, tuple[str, int | None]],
) -> None:
    """Refresh the read-only plan under the same parent-first order as publication."""
    expected = _part_state(parts)
    job_state = (job.dataset_id, job.ingest_cursor, job.state, job.class_resolution_plan, job.class_resolutions)
    await set_local_lock_timeout(session)
    parent = await session.scalar(select(Project.id).where(
        Project.id == project.id, Project.workspace_id == project.workspace_id,
    ).with_for_update())
    current_parts = list(await session.scalars(
        select(Dataset).where(Dataset.id.in_([part.id for part in parts]))
        .order_by(Dataset.id).with_for_update().execution_options(populate_existing=True)
    ))
    await _check_project_catalog(session, project.id, catalog)
    current = await session.scalar(
        select(UploadJob).where(UploadJob.id == job.id)
        .with_for_update().execution_options(populate_existing=True)
    )
    if current is None or current.state != "running" or job_state != (
        current.dataset_id, current.ingest_cursor, current.state,
        current.class_resolution_plan, current.class_resolutions,
    ):
        raise UploadJobChanged("다른 작업이 업로드 진행 상태를 변경했습니다.")
    if parent is None or _part_state(current_parts) != expected:
        raise _UploadPlanChanged("업로드 준비 중 데이터셋 또는 클래스 구성이 변경되었습니다.")


async def ingest_collected(
    settings: Settings,
    session_factory: async_sessionmaker[AsyncSession],
    job_id: int,
    items: list[CollectedFile],
    *,
    phase_observer: Callable[[str], None] | None = None,
    initial_phases: tuple[str, ...] = ("uploading",),
    initial_issues: list[IssueData] | None = None,
    before_commit: BeforeCommit | None = None,
    require_class_resolution: bool = False,
    source_rel_paths: dict[str, str] | None = None,
) -> None:
    for attempt in range(3):
        try:
            await _ingest_attempt(
                settings, session_factory, job_id, items,
                phase_observer=phase_observer, initial_phases=initial_phases,
                initial_issues=initial_issues, before_commit=before_commit,
                require_class_resolution=require_class_resolution, source_rel_paths=source_rel_paths,
            )
            return
        except _UploadPlanChanged as error:
            # Rebuild from the durable cursor, never from uncommitted files.
            if attempt == 2:
                await fail_job(session_factory, job_id, str(error))
                raise


async def _ingest_attempt(
    settings: Settings,
    session_factory: async_sessionmaker[AsyncSession],
    job_id: int,
    items: list[CollectedFile],
    *,
    phase_observer: Callable[[str], None] | None = None,
    initial_phases: tuple[str, ...] = ("uploading",),
    initial_issues: list[IssueData] | None = None,
    before_commit: BeforeCommit | None = None,
    require_class_resolution: bool = False,
    source_rel_paths: dict[str, str] | None = None,
) -> None:
    async with session_factory() as checkpoint_session:
        durable_cursor = await checkpoint_session.scalar(
            select(UploadJob.ingest_cursor).where(UploadJob.id == job_id)
        )
        # Project label type is immutable; adapters need it before decoding.
        project_label_type = await checkpoint_session.scalar(
            select(Project.label_type)
            .join(Dataset, Dataset.project_id == Project.id)
            .join(UploadJob, UploadJob.dataset_id == Dataset.id)
            .where(UploadJob.id == job_id)
        )
        # 박스 프로젝트에 올라온 다각형을 박스로 바꿀지는 사용자가 정한다 (2026-12-07 사용자).
        # 답을 받기 전에는 바꾸는 것으로 읽어 계획을 세우고, "변환 안 함" 을 받은 뒤에는 그 라벨을 제외하고 읽는다.
        polygon_decision = None
        if require_class_resolution and project_label_type == "bbox":
            stored_decision = (
                await checkpoint_session.execute(
                    select(
                        UploadJob.class_resolution_plan,
                        UploadJob.class_resolutions,
                    ).where(UploadJob.id == job_id)
                )
            ).one_or_none()
            if stored_decision is not None:
                polygon_decision = polygon_action(*stored_decision)
    convert_polygons = polygon_decision != "skip"
    if durable_cursor is None:
        raise LookupError(f"업로드 작업을 찾을 수 없습니다 (ID {job_id}).")
    for index, phase in enumerate(initial_phases):
        await transition_job(
            session_factory,
            job_id,
            phase,
            state="running" if index == 0 else None,
            total=len(items) if index == 0 else None,
            processed=(0 if index == 0 and durable_cursor == 0 else None),
            failed=(0 if index == 0 and durable_cursor == 0 else None),
            observer=phase_observer,
        )
    await transition_job(
        session_factory,
        job_id,
        "collecting",
        observer=phase_observer,
    )

    issues: list[IssueData] = list(initial_issues or [])
    try:
        detection = await detect_formats(items)
        coco_paths = {
            path
            for path, annotation_format in detection.by_path.items()
            if annotation_format == "coco"
        }
        voc_paths = {
            path
            for path, annotation_format in detection.by_path.items()
            if annotation_format == "voc"
        }
        if voc_paths:
            voc_paths.update(await find_voc_annotation_documents(items))
        labelme_paths = {
            path for path, annotation_format in detection.by_path.items()
            if annotation_format == "labelme"
        }
        coco_result = (
            await adapt_coco(
                items,
                coco_paths=coco_paths,
                label_type=project_label_type,
                convert_polygons=convert_polygons,
            )
            if coco_paths
            else None
        )
        voc_result = (
            await adapt_voc(items, voc_paths=voc_paths)
            if voc_paths
            else None
        )
        labelme_result = (
            await adapt_labelme(
                items,
                labelme_paths=labelme_paths,
                label_type=project_label_type,
                convert_polygons=convert_polygons,
            )
            if labelme_paths else None
        )
    except Exception as error:
        if not is_retryable_lock_error(error):
            await fail_job(session_factory, job_id, str(error))
        raise

    adapters = {"coco": coco_result, "voc": voc_result, "labelme": labelme_result}
    consumed_documents = coco_paths | voc_paths | labelme_paths
    image_by_key, label_by_key, pairing_issues = await asyncio.to_thread(
        _index_pairable_items, items,
        consumed_documents=consumed_documents,
    )
    issues.extend(pairing_issues)
    if coco_result is not None:
        issues.extend(coco_result.issues)
    if voc_result is not None:
        issues.extend(voc_result.issues)
    if labelme_result is not None:
        issues.extend(labelme_result.issues)

    await transition_job(
        session_factory,
        job_id,
        "parsing",
        observer=phase_observer,
    )
    loaded_classes = await asyncio.to_thread(load_classes_with_source, items)
    uploaded_yolo_classes = loaded_classes.classes
    parsed_labels: dict[PairKey, list] = {}
    empty_yolo_label_keys: set[PairKey] = set()
    rejected_yolo_label_keys: set[PairKey] = set()
    polygon_counts: dict[str, int] = {}
    yolo_polygon_samples: dict[PairKey, tuple] = {}
    seen_class_ids: set[int] = set()
    active_staging: Path | None = None
    stale_chunk: Path | None = None
    partition_commit = FileCommit()
    uncommitted_partition_paths: list[Path] = []

    try:
        # Class membership is sufficient for parsing. Recheck against the
        # planning snapshot before applying name and conflict rules.
        constraint = (
            await _known_yolo_ids(session_factory, job_id, uploaded_yolo_classes)
            if label_by_key and uploaded_yolo_classes else None
        )
        yolo_results = await _parse_yolo_files(
            label_by_key, constraint, project_label_type, convert_polygons,
        )
        async with session_factory() as session:
            await session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
            job = await session.scalar(
                select(UploadJob).where(UploadJob.id == job_id)
            )
            if job is None:
                raise LookupError(f"업로드 작업을 찾을 수 없습니다 (ID {job_id}).")
            dataset = await session.scalar(
                select(Dataset).where(Dataset.id == job.dataset_id)
            )
            if dataset is None:
                raise LookupError(f"데이터셋을 찾을 수 없습니다 (ID {job.dataset_id}).")
            project = await session.scalar(
                select(Project)
                .where(Project.id == dataset.project_id)
            )
            if project is None:
                raise LookupError(
                    f"프로젝트를 찾을 수 없습니다 (ID {dataset.project_id})."
                )

            parts_query = select(Dataset).where(
                Dataset.project_id == project.id,
                Dataset.workspace_id == dataset.workspace_id,
            )
            if dataset.upload_group_id is None:
                parts_query = parts_query.where(Dataset.id == dataset.id)
            else:
                parts_query = parts_query.where(Dataset.upload_group_id == dataset.upload_group_id)
            upload_parts = list((await session.scalars(
                parts_query.order_by(Dataset.id)
                .execution_options(populate_existing=True)
            )).all())
            dataset = next((part for part in upload_parts if part.id == job.dataset_id), None)
            if dataset is None:
                raise LookupError("업로드 대상 데이터셋이 이동하거나 삭제되었습니다.")
            draft_id = dataset.id if dataset.is_placeholder and dataset.created_by is not None else None
            upload_parts.sort(key=lambda part: part.upload_part_index or 0)

            if dataset.upload_group_id is not None:
                expected_indexes = list(range(1, len(upload_parts) + 1))
                if (
                    not upload_parts
                    or dataset.upload_part_index != 1
                    or [part.upload_part_index for part in upload_parts]
                    != expected_indexes
                    or any(
                        part.upload_part_count != len(upload_parts)
                        for part in upload_parts
                    )
                ):
                    raise RuntimeError("업로드 대상 데이터셋의 분할 정보가 올바르지 않습니다.")

            def batch_paths(
                parts: list[Dataset],
            ) -> tuple[dict[int, Path], dict[int, Path], dict[int, str]]:
                parents: dict[int, Path] = {}
                final_batches: dict[int, Path] = {}
                prefixes: dict[int, str] = {}
                for part in parts:
                    part_path = contained_storage_path(
                        settings.storage_dir,
                        part.storage_path,
                    )
                    parent = part_path / "batches"
                    final = parent / str(job_id)
                    parents[part.id] = parent
                    final_batches[part.id] = final
                    prefixes[part.id] = (
                        storage_relative_path(settings.storage_dir, final)
                        + "/%"
                    )
                return parents, final_batches, prefixes

            batch_parents, final_batches, final_batch_prefixes = (
                batch_paths(upload_parts)
            )
            existing_rows = (
                (
                    await session.execute(
                        select(Image.split, Image.stem).where(
                            or_(
                                *(
                                    and_(
                                        Image.dataset_id == part.id,
                                        ~Image.file_path.like(
                                            final_batch_prefixes[part.id]
                                        ),
                                    )
                                    for part in upload_parts
                                )
                            )
                        )
                    )
                )
                .tuples()
                .all()
            )
            existing_image_count = len(existing_rows)
            existing_keys = set(existing_rows)
            del existing_rows
            occupied_keys = existing_keys.union(image_by_key)
            dataset_class_rows = (
                await session.scalars(
                    select(DatasetClass).where(
                        DatasetClass.dataset_id == dataset.id
                    )
                )
            ).all()
            dataset_classes = {
                row.class_id: row.name for row in dataset_class_rows
            }
            project_class_rows = (
                await session.scalars(
                    select(ProjectClass)
                    .where(ProjectClass.project_id == project.id)
                )
            ).all()
            persisted_issues = (await session.execute(
                select(ImportIssue.kind, ImportIssue.path, ImportIssue.detail)
                .where(ImportIssue.job_id == job_id)
            )).all()
            # expire_on_commit=False keeps the snapshot usable with no
            # connection checked out during pairing, conversion or previews.
            await session.commit()
            persisted_issue_keys = {tuple(issue) for issue in persisted_issues}
            rejected_count = sum(
                issue.kind in {"broken_image", "rejected_file"} for issue in persisted_issues
            )
            del persisted_issues
            planned_catalog = {
                row.class_id: (row.name, row.upload_dataset_id) for row in project_class_rows
            }
            project_classes = {
                row.class_id: row.name for row in project_class_rows
            }
            # Project names are authoritative when a legacy dataset catalog
            # disagrees, while dataset-only rows are retained and promoted.
            existing_classes = {
                **dataset_classes,
                **project_classes,
            }
            if constraint is not None:
                snapshot_ids = frozenset(uploaded_yolo_classes).union(existing_classes)
                if snapshot_ids != constraint:
                    # A concurrent catalog edit can change both validation and
                    # polygon conversion. Re-evaluate against the snapshot.
                    yolo_results.clear()
                    yolo_results = await _parse_yolo_files(
                        label_by_key, snapshot_ids, project.label_type, convert_polygons,
                    )
            for key, label in label_by_key.items():
                parsed = yolo_results.pop(key)
                parsed_labels[key] = parsed.boxes
                issues.extend(parsed.issues)
                if parsed.polygons:
                    polygon_counts[label.rel_path] = len(parsed.polygons)
                    if len(yolo_polygon_samples) < POLYGON_SAMPLE_LIMIT:
                        yolo_polygon_samples[key] = tuple(
                            (points,) for points in parsed.polygons
                        )
                if any(issue.kind == "label_type_mismatch" for issue in parsed.issues):
                    rejected_yolo_label_keys.add(key)
                if not parsed.boxes and not parsed.issues:
                    empty_yolo_label_keys.add(key)
                seen_class_ids.update(box.class_id for box in parsed.boxes)

            for key, label in label_by_key.items():
                if key not in image_by_key and key not in existing_keys:
                    issues.append(
                        _issue(
                            "label_without_image",
                            label.rel_path,
                            "같은 분할에서 이름이 일치하는 이미지를 찾지 못했습니다.",
                        )
                    )

            voc_boxes = _adapter_images(voc_result)
            adapter_boxes = {name: _adapter_images(adapter) for name, adapter in adapters.items()}
            # VOC still represents only boxes. COCO/LabelMe enforce type in
            # their adapters before returning candidate images.
            rejected_adapter_sources: set[str] = set()
            if project.label_type == "polygon":
                for adapter, boxes_by_image in ((voc_result, voc_boxes),):
                    if adapter is not None:
                        rejected_adapter_sources.update(
                            adapter.source_by_image[path]
                            for path, boxes in boxes_by_image.items() if boxes
                        )
                for source_path in sorted(rejected_adapter_sources):
                    issues.append(_issue("label_type_mismatch", source_path,
                                         "polygon 프로젝트에 bbox 라벨이 있어 라벨 파일 전체를 제외했습니다."))
            selected_sources: dict[PairKey, str] = {}
            selected_raw_boxes: dict[
                PairKey,
                tuple[str, list[ParsedBox] | tuple],
            ] = {}
            used_formats: set[str] = set()
            displaced: dict[tuple[str, str, str], list[int]] = defaultdict(
                lambda: [0, 0]
            )
            for key, image_item in image_by_key.items():
                candidates: list[tuple[str, list[ParsedBox] | tuple]] = []
                if key in label_by_key and key not in rejected_yolo_label_keys:
                    candidates.append(("yolo", parsed_labels.get(key, [])))
                for annotation_format in FORMAT_PRIORITY[1:]:
                    adapter = adapters[annotation_format]
                    if (adapter is not None and image_item.rel_path in adapter.source_by_image
                            and adapter.source_by_image[image_item.rel_path] not in rejected_adapter_sources):
                        candidates.append((annotation_format, adapter_boxes[annotation_format].get(image_item.rel_path, ())))
                if not candidates:
                    continue
                winner, winner_boxes = candidates[0]
                selected_sources[key] = winner
                selected_raw_boxes[key] = (winner, winner_boxes)
                used_formats.add(winner)
                for loser, loser_boxes in candidates[1:]:
                    adapter = adapters[loser]
                    assert adapter is not None
                    source_path = adapter.source_by_image[image_item.rel_path]
                    counts = displaced[(source_path, winner, loser)]
                    counts[0] += 1
                    counts[1] += len(loser_boxes)

            for (
                source_path,
                winner,
                loser,
            ), counts in sorted(displaced.items()):
                issues.append(
                    _issue(
                        "ignored_file",
                        source_path,
                        (
                            f"이미지 {counts[0]}장에는 {winner.upper()} 라벨을 우선 적용했습니다. "
                            f"{loser.upper()} 라벨 {counts[1]}개는 제외했습니다."
                        ),
                    )
                )

            catalog_formats = set(used_formats)
            if label_by_key:
                catalog_formats.add("yolo")
            catalogs = {
                "yolo": (
                    uploaded_yolo_classes
                    if uploaded_yolo_classes
                    else classes_for_ids(seen_class_ids)
                ),
                "coco": (
                    {
                        item.class_id: item.name
                        for item in coco_result.ir.classes
                    }
                    if coco_result is not None
                    else {}
                ),
                "voc": (
                    {
                        item.class_id: item.name
                        for item in voc_result.ir.classes
                    }
                    if voc_result is not None
                    else {}
                ),
                "labelme": ({item.class_id: item.name for item in labelme_result.ir.classes}
                            if labelme_result is not None else {}),
            }
            source_paths = {
                "yolo": (
                    loaded_classes.source.rel_path
                    if loaded_classes.source is not None
                    else min(
                        (item.rel_path for item in label_by_key.values()),
                        default="YOLO labels",
                    )
                ),
                "coco": (
                    coco_result.documents[0]
                    if coco_result is not None and coco_result.documents
                    else "COCO annotations"
                ),
                "voc": (
                    voc_result.documents[0]
                    if voc_result is not None and voc_result.documents
                    else "VOC annotations"
                ),
                "labelme": (labelme_result.documents[0]
                            if labelme_result is not None and labelme_result.documents else "LabelMe annotations"),
            }
            uploaded_classes, class_remaps, class_sources = (
                _merge_class_catalogs(
                    catalogs,
                    catalog_formats,
                    source_paths,
                )
            )
            selected_boxes = {
                key: _remap_boxes(boxes, class_remaps[annotation_format])
                for key, (annotation_format, boxes)
                in selected_raw_boxes.items()
            }
            resolution_actions: dict[str, str] = {}
            resolved_conflict_ids: set[int] = set()
            project_renames: dict[int, str] = {}
            if require_class_resolution:
                for adapter in (labelme_result, coco_result):
                    if adapter is not None:
                        polygon_counts.update(adapter.polygon_counts)
                stored_plan = job.class_resolution_plan
                stored_resolutions = job.class_resolutions
                stored_polygon = (
                    stored_plan.get(POLYGON_KEY)
                    if isinstance(stored_plan, dict)
                    else None
                )
                # A stored decision only counts for the polygon labels it was made for.
                polygon_decided = (
                    polygon_decision
                    if isinstance(stored_polygon, dict)
                    and stored_polygon.get("fingerprint")
                    == polygon_fingerprint(polygon_counts)
                    else None
                )
                resolution_plan = build_class_resolution_plan(
                    dataset_id=dataset.id,
                    project_id=project.id,
                    project_classes=project_classes,
                    uploaded_classes=uploaded_classes,
                    class_sources=class_sources,
                    polygon_counts=polygon_counts,
                    polygon_decided=polygon_decided,
                )
                polygon_plan = resolution_plan.get(POLYGON_KEY)
                if resolution_plan["conflicts"] or polygon_plan is not None:
                    answers = None
                    if isinstance(stored_plan, dict) and stored_resolutions is not None:
                        if stored_plan.get("revision") == resolution_plan["revision"]:
                            answers = stored_resolutions
                        elif polygon_plan is not None:
                            # The plan the user answered was built before the
                            # polygon decision; match its answers by content.
                            answers = carried_resolutions(
                                resolution_plan,
                                stored_plan,
                                stored_resolutions,
                            )
                    should_pause = answers is None
                    if not should_pause:
                        try:
                            resolution_actions = validate_class_resolutions(
                                resolution_plan,
                                answers,
                            )
                            project_renames = (
                                project_renames_for_resolutions(
                                    resolution_plan,
                                    resolution_actions,
                                    project_classes,
                                )
                            )
                        except (
                            ValueError,
                            ClassResolutionNameConflict,
                        ):
                            should_pause = True
                    else:
                        project_renames = {}

                    if should_pause:
                        if polygon_plan is not None and "decided" not in polygon_plan:
                            image_items = {
                                item.rel_path: item
                                for item in image_by_key.values()
                            }
                            candidates = [
                                (image_by_key[key], objects)
                                for key, objects in yolo_polygon_samples.items()
                                if key in image_by_key
                            ]
                            for adapter in (labelme_result, coco_result):
                                if adapter is not None:
                                    candidates.extend(
                                        (image_items[path], objects)
                                        for path, objects in adapter.polygon_samples.items()
                                        if path in image_items
                                    )
                            sample = await _polygon_sample(
                                settings,
                                list(job.upload_ids),
                                candidates,
                            )
                            if sample is not None:
                                polygon_plan["sample"] = sample
                        await _lock_upload_plan(session, project, upload_parts, job, planned_catalog)
                        job.state = "awaiting_class_resolution"
                        job.phase = "awaiting_class_resolution"
                        job.class_resolution_plan = resolution_plan
                        job.class_resolutions = None
                        await session.commit()
                        raise ClassResolutionRequired(job_id)

                    project_class_by_id = {
                        row.class_id: row for row in project_class_rows
                    }
                    for class_id, name in project_renames.items():
                        if class_id not in project_class_by_id:
                            raise RuntimeError(
                                f"프로젝트에서 클래스 ID {class_id}를 찾을 수 없습니다."
                            )
                        project_classes[class_id] = name
                        if class_id in dataset_classes:
                            dataset_classes[class_id] = name
                    resolved_conflict_ids = {
                        conflict["class_id"]
                        for conflict in resolution_plan["conflicts"]
                    }

            existing_classes = {
                **dataset_classes,
                **project_classes,
            }
            existing_id_by_name = {
                name: class_id
                for class_id, name in existing_classes.items()
            }
            uploaded_class_count = len(uploaded_classes)
            existing_class_count = len(existing_classes)
            for class_id, uploaded_name in uploaded_classes.items():
                if (
                    existing_classes
                    and uploaded_name not in existing_id_by_name
                    and class_id not in resolved_conflict_ids
                ):
                    issues.append(class_catalog_issue(
                        class_sources[class_id], class_id, uploaded_name, existing_classes.get(class_id),
                        uploaded_class_count, existing_class_count,
                    ))

            uploaded_id_remap = {
                class_id: existing_id_by_name.get(name, class_id)
                for class_id, name in uploaded_classes.items()
            }
            if any(
                source_id != target_id
                for source_id, target_id in uploaded_id_remap.items()
            ):
                selected_boxes = {
                    key: _remap_boxes(boxes, uploaded_id_remap)
                    for key, boxes in selected_boxes.items()
                }
                uploaded_classes = {
                    uploaded_id_remap[class_id]: name
                    for class_id, name in uploaded_classes.items()
                }

            classes_to_register = {
                **uploaded_classes,
                **existing_classes,
            }
            # All reservations participate in conflict resolution. Only classes
            # used by this upload belong in its resulting dataset catalog.
            reserved_ids = {row.class_id for row in project_class_rows if row.upload_dataset_id is not None}
            for class_id in reserved_ids - uploaded_classes.keys() - dataset_classes.keys():
                del classes_to_register[class_id]
            new_dataset_classes = {
                class_id: name
                for class_id, name in classes_to_register.items()
                if class_id not in dataset_classes
            }
            existing_project_names = set(project_classes.values())
            new_project_classes = {
                class_id: name
                for class_id, name in classes_to_register.items()
                if class_id not in project_classes
                and name not in existing_project_names
            }

            offsets: SuffixOffsets = {}
            work_items: list[IngestImageWork] = []
            for key, image_item in image_by_key.items():
                split, _assigned_stem = key
                original_stem = _stem(image_item)
                storage_key = key
                if key in existing_keys:
                    storage_key = available_pair_key(
                        key,
                        occupied_keys,
                        Path(image_item.rel_path).suffix,
                        offsets=offsets,
                    )
                    occupied_keys.add(storage_key)
                storage_stem = storage_key[1]
                storage_item = (
                    image_item
                    if storage_stem == original_stem
                    else _replace_item_stem(image_item, storage_stem)
                )
                image_issues: list[IssueData] = []
                if storage_stem != original_stem:
                    image_issues.append(
                        _issue(
                            "duplicate_skipped",
                            image_item.rel_path,
                            (
                                f"분할 {split or 'null'}에 이름이 {original_stem}인 이미지가 있어 "
                                f"새 경로에 저장했습니다: {storage_item.rel_path}"
                            ),
                        )
                    )
                if key not in selected_sources:
                    image_issues.append(
                        _issue(
                            "image_without_label",
                            image_item.rel_path,
                            "이미지에 맞는 라벨 파일을 찾지 못했습니다.",
                        )
                    )
                elif (
                    selected_sources[key] == "yolo"
                    and key in empty_yolo_label_keys
                ):
                    image_issues.append(
                        _issue(
                            "empty_label",
                            label_by_key[key].rel_path,
                            "이미지에 맞는 라벨 파일에 주석이 없습니다.",
                        )
                    )
                work_items.append(
                    IngestImageWork(
                        key=key,
                        source=image_item,
                        storage_item=storage_item,
                        storage_stem=storage_stem,
                        boxes=tuple(selected_boxes.get(key, [])),
                        issues=tuple(image_issues),
                        has_label_source=key in selected_sources,
                    )
                )

            await _lock_upload_plan(session, project, upload_parts, job, planned_catalog)
            resume_cursor = int(job.ingest_cursor)
            if resume_cursor > len(work_items):
                raise RuntimeError(
                    f"업로드 작업 {job_id}의 저장된 진행 위치가 전체 이미지 수를 초과합니다."
                )

            if dataset.upload_group_id is not None:
                if resume_cursor == 0 and any(
                    part.image_count > 0 for part in upload_parts
                ):
                    raise RuntimeError(
                        "자동 분할된 데이터셋에는 새 업로드를 추가할 수 없습니다."
                    )
                part_count = len(upload_parts)
                if len(work_items) < part_count:
                    raise RuntimeError(
                        "업로드할 이미지 수가 분할된 데이터셋 수보다 적습니다."
                    )
                base_size, larger_part_count = divmod(
                    len(work_items),
                    part_count,
                )
                partition_sizes = tuple(
                    base_size + (index < larger_part_count)
                    for index in range(part_count)
                )
                if max(partition_sizes) > settings.dataset_max_images:
                    raise RuntimeError(
                        f"기존 분할 계획에 데이터셋당 상한인 {settings.dataset_max_images:,}장을 넘는 부분이 있습니다."
                    )
            else:
                partition_sizes = balanced_image_partition_sizes(
                    len(work_items),
                    settings.dataset_max_images,
                )
                if len(partition_sizes) > 1:
                    if (
                        resume_cursor != 0
                        or dataset.image_count != 0
                        or existing_image_count != 0
                    ):
                        raise RuntimeError(
                            "업로드 중에는 기존 데이터셋을 다시 분할할 수 없습니다."
                        )

                    base_name = dataset.name
                    part_names = [
                        dataset_partition_name(base_name, index)
                        for index in range(1, len(partition_sizes) + 1)
                    ]
                    conflicting_name = await session.scalar(
                        select(Dataset.name)
                        .where(
                            Dataset.workspace_id == dataset.workspace_id,
                            Dataset.id != dataset.id,
                            Dataset.name.in_(part_names),
                        )
                        .limit(1)
                    )
                    if conflicting_name is not None:
                        raise RuntimeError(
                            f"자동 분할에 사용할 데이터셋 이름이 이미 있습니다: {conflicting_name}"
                        )

                    upload_group_id = uuid4()
                    part_count = len(partition_sizes)
                    dataset.name = part_names[0]
                    dataset.upload_group_id = upload_group_id
                    dataset.upload_part_index = 1
                    dataset.upload_part_count = part_count
                    sibling_parts = [
                        Dataset(
                            workspace_id=dataset.workspace_id,
                            project_id=dataset.project_id,
                            name=part_names[index - 1],
                            status="pending",
                            storage_path="",
                            image_count=0,
                            annotation_count=0,
                            class_count=len(classes_to_register),
                            is_placeholder=True,
                            created_by=dataset.created_by,
                            upload_group_id=upload_group_id,
                            upload_part_index=index,
                            upload_part_count=part_count,
                            created_at=dataset.created_at,
                        )
                        for index in range(2, part_count + 1)
                    ]
                    session.add_all(sibling_parts)
                    await session.flush()
                    for part in sibling_parts:
                        path = create_dataset_storage(
                            settings.storage_dir,
                            part.id,
                        )
                        uncommitted_partition_paths.append(path)
                        part.storage_path = storage_relative_path(
                            settings.storage_dir,
                            path,
                        )
                        session.add_all(
                            DatasetClass(
                                dataset_id=part.id,
                                class_id=class_id,
                                name=name,
                            )
                            for class_id, name in classes_to_register.items()
                        )
                    upload_parts = [dataset, *sibling_parts]
                    (
                        batch_parents,
                        final_batches,
                        final_batch_prefixes,
                    ) = batch_paths(upload_parts)
                elif existing_image_count + len(work_items) > (
                    settings.dataset_max_images
                ):
                    raise RuntimeError(
                        f"이 업로드를 추가하면 데이터셋당 이미지 상한인 {settings.dataset_max_images:,}장을 초과합니다."
                    )

            for directory in final_batches.values():
                directory.mkdir(parents=True, exist_ok=True)

            partition_boundaries: list[int] = []
            boundary = 0
            for partition_size in partition_sizes:
                boundary += partition_size
                partition_boundaries.append(boundary)

            # Global issues were committed with the first image checkpoint, possibly in an older format.
            pending_global_issues = [] if resume_cursor else list(issues)
            base_processed = len(items) - len(work_items)
            managed_upload_root = storage_root(settings.storage_dir) / "uploads"

            # Release planning locks before CPU work. Class-resolution renames
            # are applied with the first durable image checkpoint below.
            # Record uses of another draft's classes before its owner can discard them.
            for class_id in reserved_ids.intersection(new_dataset_classes):
                session.add(DatasetClass(dataset_id=dataset.id, class_id=class_id,
                                         name=new_dataset_classes.pop(class_id)))
                dataset.class_count += 1
            if uncommitted_partition_paths:
                await partition_commit.commit(session)
            else:
                await session.commit()
            uncommitted_partition_paths.clear()

            await transition_job(
                session_factory,
                job_id,
                "storing",
                total=len(items),
                processed=base_processed + resume_cursor,
                failed=rejected_count,
                image_total=len(work_items),
                image_processed=resume_cursor,
                observer=phase_observer,
            )
            await transition_job(
                session_factory,
                job_id,
                "deriving",
                observer=phase_observer,
            )

            def rejection_issues(
                work: IngestImageWork,
                error: RejectedFile | ImageDecodeError,
            ) -> tuple[IssueData, ...]:
                rejected = [
                    _issue(
                        "broken_image",
                        work.source.rel_path,
                        str(error),
                    )
                ]
                label = label_by_key.get(work.key)
                if label is not None:
                    rejected.append(
                        _issue(
                            "label_without_image",
                            label.rel_path,
                            "연결된 이미지를 가져올 수 없어 라벨을 제외했습니다.",
                        )
                    )
                    return tuple(rejected)
                selected_format = selected_sources.get(work.key)
                source_path: str | None = None
                adapter = adapters.get(selected_format)
                if adapter is not None:
                    source_path = adapter.source_by_image[work.source.rel_path]
                if source_path is not None and selected_format is not None:
                    rejected.append(
                        _issue(
                            "label_without_image",
                            source_path,
                            (
                                f"{work.source.rel_path} 이미지를 가져올 수 없어 "
                                f"{selected_format.upper()} 라벨을 제외했습니다."
                            ),
                        )
                    )
                return tuple(rejected)

            async def prepare_chunk(
                chunk_items: list[IngestImageWork],
                staging_root: Path,
                chunk_start: int,
            ) -> list[PreparedIngestImage]:
                queue: asyncio.Queue[tuple[int, IngestImageWork]] = (
                    asyncio.Queue()
                )
                for index, work in enumerate(chunk_items):
                    queue.put_nowait((index, work))
                results: list[PreparedIngestImage | None] = [
                    None
                ] * len(chunk_items)
                progress_lock = asyncio.Lock()
                completed = 0
                chunk_rejections = 0
                last_progress_publish = 0.0

                stopping = False

                async def worker() -> None:
                    nonlocal completed, chunk_rejections, last_progress_publish
                    while not stopping:
                        try:
                            index, work = queue.get_nowait()
                        except asyncio.QueueEmpty:
                            return
                        try:
                            link_original = await asyncio.to_thread(
                                _validate_source, work.storage_item,
                                settings.allowed_image_exts, managed_upload_root,
                            )
                            prepared = await prepare_image(
                                work.storage_item.abs_path,
                                staging_root,
                                work.storage_item.rel_path,
                                link_original=link_original,
                            )
                            result = PreparedIngestImage(
                                work=work,
                                prepared=prepared,
                                issues=work.issues,
                            )
                        except (RejectedFile, ImageDecodeError) as error:
                            result = PreparedIngestImage(
                                work=work,
                                prepared=None,
                                issues=rejection_issues(work, error),
                            )
                        results[index] = result
                        async with progress_lock:
                            completed += 1
                            if result.prepared is None:
                                chunk_rejections += 1
                            image_index = chunk_start + completed
                            now = time.monotonic()
                            if (
                                last_progress_publish == 0.0
                                or now - last_progress_publish
                                >= PROGRESS_PUBLISH_INTERVAL_SECONDS
                                or image_index == len(work_items)
                            ):
                                last_progress_publish = now
                                await transition_job(
                                    session_factory,
                                    job_id,
                                    "deriving",
                                    total=len(items),
                                    processed=base_processed + image_index,
                                    failed=(
                                        rejected_count + chunk_rejections
                                    ),
                                    image_total=len(work_items),
                                    image_processed=image_index,
                                )

                workers = [
                    asyncio.create_task(worker())
                    for _ in range(min(IMAGE_PREPARE_CONCURRENCY, len(chunk_items)))
                ]
                try:
                    await asyncio.gather(*workers)
                except BaseException:
                    # A failed progress write or decoder must not leave sibling
                    # threads publishing into a directory being rolled back.
                    stopping = True
                    await asyncio.gather(*workers, return_exceptions=True)
                    raise
                if any(result is None for result in results):
                    raise RuntimeError("이미지 준비가 끝나기 전에 작업이 중단되었습니다.")
                return [result for result in results if result is not None]

            def unseen_issues(
                candidates: list[IssueData],
            ) -> list[IssueData]:
                unseen: list[IssueData] = []
                candidate_keys: set[tuple[str, str, str]] = set()
                for issue in candidates:
                    key = (issue.kind, issue.path, issue.detail)
                    if key in persisted_issue_keys or key in candidate_keys:
                        continue
                    candidate_keys.add(key)
                    unseen.append(issue)
                return unseen

            chunk_start = resume_cursor
            while chunk_start < len(work_items):
                part_position = bisect_right(partition_boundaries, chunk_start)
                target_part = upload_parts[part_position]
                chunk_end = min(
                    chunk_start + settings.ingest_batch_size,
                    partition_boundaries[part_position],
                    len(work_items),
                )
                active_staging = Path(
                    tempfile.mkdtemp(
                        prefix=f".job-{job_id}-{chunk_start:09d}-",
                        dir=batch_parents[target_part.id],
                    )
                )
                active_final_chunk = final_batches[target_part.id] / (
                    f"{chunk_start:09d}-{chunk_end:09d}"
                )
                prepared_results = await _finish_file_write(prepare_chunk(
                    work_items[chunk_start:chunk_end],
                    active_staging,
                    chunk_start,
                ))
                planned_workspace = target_part.workspace_id
                planned_group = target_part.upload_group_id
                chunk_images, chunk_annotation_count, chunk_bytes = await asyncio.to_thread(
                    _build_chunk_images,
                    prepared_results,
                    storage_dir=settings.storage_dir,
                    active_final_chunk=active_final_chunk,
                    dataset_id=target_part.id,
                    workspace_id=planned_workspace,
                    image_source_key=build_training_source_key(target_part.id, planned_group),
                    source_rel_paths=source_rel_paths or {},
                )

                await set_local_lock_timeout(session)
                changes_catalog = bool(new_project_classes or new_dataset_classes or project_renames)
                # Image-only batches still protect the parent against deletion
                # and class changes, while other datasets may store in parallel.
                current_project = await session.scalar(
                    select(Project)
                    .where(Project.id == project.id)
                    .with_for_update(read=not changes_catalog, key_share=not changes_catalog)
                    .execution_options(populate_existing=True)
                )
                if changes_catalog:
                    # First-chunk decoding happens after the planning commit.
                    # A parallel import may have claimed one of our class IDs.
                    await _check_project_catalog(session, project.id, planned_catalog)
                if project_renames:
                    await session.execute(select(Dataset.id).where(
                        Dataset.project_id == project.id,
                    ).order_by(Dataset.id).with_for_update())
                current_dataset = await session.scalar(
                    select(Dataset)
                    .where(Dataset.id == target_part.id)
                    .with_for_update(read=not changes_catalog, key_share=not changes_catalog)
                    .execution_options(populate_existing=True)
                )
                current_job = await session.scalar(
                    select(UploadJob)
                    .where(UploadJob.id == job_id)
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
                if (
                    current_dataset is None
                    or current_project is None
                    or current_job is None
                ):
                    raise LookupError("업로드 진행 상태를 저장할 데이터셋을 찾을 수 없습니다.")
                if current_job.state != "running" or current_job.ingest_cursor != chunk_start:
                    raise UploadJobChanged("다른 작업이 업로드 진행 상태를 변경했습니다.")

                if (
                    current_dataset.workspace_id != planned_workspace
                    or current_dataset.upload_group_id != planned_group
                    or current_dataset.project_id != current_project.id
                ):
                    raise RuntimeError("업로드 진행 중 데이터셋 소속이 변경되었습니다.")
                session.add_all(chunk_images)
                chunk_image_count = len(chunk_images)
                del chunk_images
                chunk_issues = unseen_issues(
                    [
                        *pending_global_issues,
                        *(
                            issue
                            for result in prepared_results
                            for issue in result.issues
                        ),
                    ]
                )
                session.add_all(
                    [
                        DatasetClass(
                            dataset_id=current_dataset.id,
                            class_id=class_id,
                            name=name,
                        )
                        for class_id, name in new_dataset_classes.items()
                    ]
                )
                session.add_all(
                    [
                        ProjectClass(
                            project_id=current_project.id,
                            upload_dataset_id=draft_id,
                            class_id=class_id,
                            name=name,
                            color=class_color(class_id),
                        )
                        for class_id, name in new_project_classes.items()
                    ]
                )
                if draft_id is None:
                    # 바로 공개되는 업로드 — 새 클래스를 프로젝트의 다른 데이터셋에도 넣는다 (초안은 업로드 완료 때)
                    await add_classes_to_project_datasets(
                        session, current_project.id, new_project_classes,
                        skip=[part.id for part in upload_parts],
                    )
                for class_id, name in project_renames.items():
                    await session.execute(
                        update(ProjectClass)
                        .where(
                            ProjectClass.project_id == current_project.id,
                            ProjectClass.class_id == class_id,
                        )
                        .values(name=name)
                    )
                    await session.execute(
                        update(DatasetClass)
                        .where(
                            DatasetClass.class_id == class_id,
                            DatasetClass.dataset_id.in_(
                                select(Dataset.id).where(
                                    Dataset.project_id == current_project.id,
                                    Dataset.workspace_id == current_dataset.workspace_id,
                                    or_(
                                        Dataset.is_placeholder.is_(False),
                                        Dataset.id == current_dataset.id,
                                    ),
                                )
                            ),
                        )
                        .values(name=name)
                    )
                session.add_all(
                    [
                        ImportIssue(
                            job_id=job_id,
                            kind=issue.kind,
                            path=issue.path,
                            detail=issue.detail,
                        )
                        for issue in chunk_issues
                    ]
                )
                if (new_project_classes or project_renames) and draft_id is None:
                    current_project.updated_at = func.now()
                current_job.ingest_cursor = chunk_end
                current_job.image_total = len(work_items)
                current_job.image_processed = chunk_end
                current_job.total = len(items)
                current_job.processed = base_processed + chunk_end
                current_job.failed = rejected_count + sum(
                    issue.kind in {"broken_image", "rejected_file"}
                    for issue in chunk_issues
                )
                await _apply_chunk_counts(
                    session, current_dataset.id, images=chunk_image_count,
                    annotations=chunk_annotation_count, classes=len(new_dataset_classes),
                    image_limit=settings.dataset_max_images,
                )
                await increase_bytes_used(
                    session,
                    current_dataset.workspace_id,
                    chunk_bytes,
                )

                await session.flush()
                # Only the holder of the matching job cursor can replace a
                # leftover from an interrupted checkpoint. Detach it quickly,
                # then reclaim it after releasing the database locks.
                if active_final_chunk.exists():
                    stale_chunk = active_staging.with_name(active_staging.name + ".stale")
                    active_final_chunk.rename(stale_chunk)
                publication = FileCommit()
                os.replace(active_staging, active_final_chunk)
                try:
                    if before_commit is not None:
                        before_commit()
                    await publication.commit(session)
                except BaseException:
                    # Undo our own move before releasing the cursor lock. A
                    # later retry may reuse the same final name immediately.
                    if publication.restore_on_error:
                        active_final_chunk.rename(active_staging)
                    raise
                active_staging = None
                if stale_chunk is not None:
                    await _finish_file_write(asyncio.to_thread(shutil.rmtree, stale_chunk, ignore_errors=True))
                    stale_chunk = None
                persisted_issue_keys.update(
                    (issue.kind, issue.path, issue.detail)
                    for issue in chunk_issues
                )
                rejected_count = current_job.failed
                pending_global_issues.clear()
                new_dataset_classes.clear()
                new_project_classes.clear()
                project_renames.clear()
                chunk_start = chunk_end

            await transition_job(
                session_factory,
                job_id,
                "thumbnailing",
                observer=phase_observer,
            )
            upload_part_ids = [part.id for part in upload_parts]
            await set_local_lock_timeout(session)
            current_project = await session.scalar(
                select(Project)
                .where(Project.id == project.id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
            if new_project_classes or new_dataset_classes or project_renames:
                await _check_project_catalog(session, project.id, planned_catalog)
            if project_renames:
                await session.execute(select(Dataset.id).where(
                    Dataset.project_id == project.id,
                ).order_by(Dataset.id).with_for_update())
            current_parts = list(
                (
                    await session.scalars(
                        select(Dataset)
                        .where(Dataset.id.in_(upload_part_ids))
                        .order_by(Dataset.id)
                        .with_for_update()
                        .execution_options(populate_existing=True)
                    )
                ).all()
            )
            current_dataset = next(
                (part for part in current_parts if part.id == dataset.id),
                None,
            )
            current_job = await session.scalar(
                select(UploadJob)
                .where(UploadJob.id == job_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
            if (
                current_dataset is None
                or current_project is None
                or current_job is None
                or len(current_parts) != len(upload_parts)
            ):
                raise LookupError("업로드를 마칠 데이터셋을 찾을 수 없습니다.")
            if current_job.state != "running" or current_job.ingest_cursor != len(work_items):
                raise UploadJobChanged("다른 작업이 업로드 진행 상태를 변경했습니다.")

            final_issues = unseen_issues(pending_global_issues)
            session.add_all(
                [
                    DatasetClass(
                        dataset_id=current_dataset.id,
                        class_id=class_id,
                        name=name,
                    )
                    for class_id, name in new_dataset_classes.items()
                ]
            )
            session.add_all(
                [
                    ProjectClass(
                        project_id=current_project.id,
                        upload_dataset_id=draft_id,
                        class_id=class_id,
                        name=name,
                        color=class_color(class_id),
                    )
                    for class_id, name in new_project_classes.items()
                ]
            )
            if draft_id is None:
                await add_classes_to_project_datasets(
                    session, current_project.id, new_project_classes,
                    skip=[part.id for part in upload_parts],
                )
            for class_id, name in project_renames.items():
                await session.execute(
                    update(ProjectClass)
                    .where(
                        ProjectClass.project_id == current_project.id,
                        ProjectClass.class_id == class_id,
                    )
                    .values(name=name)
                )
                await session.execute(
                    update(DatasetClass)
                    .where(
                        DatasetClass.class_id == class_id,
                        DatasetClass.dataset_id.in_(
                            select(Dataset.id).where(
                                Dataset.project_id == current_project.id,
                                Dataset.workspace_id == current_dataset.workspace_id,
                                or_(
                                    Dataset.is_placeholder.is_(False),
                                    Dataset.id == current_dataset.id,
                                ),
                            )
                        ),
                    )
                    .values(name=name)
                )
            session.add_all(
                [
                    ImportIssue(
                        job_id=job_id,
                        kind=issue.kind,
                        path=issue.path,
                        detail=issue.detail,
                    )
                    for issue in final_issues
                ]
            )
            current_dataset.class_count += len(new_dataset_classes)
            made_dataset_visible = False
            for current_part in current_parts:
                current_part.status = (
                    "ready" if current_part.image_count > 0 else "failed"
                )
                if current_part.status == "ready" and current_part.is_placeholder and current_part.created_by is None:
                    current_part.is_placeholder = False
                    made_dataset_visible = True
            if made_dataset_visible or ((new_project_classes or project_renames) and draft_id is None):
                current_project.updated_at = func.now()
            if reserved_ids and not current_dataset.is_placeholder and current_dataset.status == "ready":
                await session.execute(update(ProjectClass).where(
                    ProjectClass.project_id == project.id,
                    ProjectClass.class_id.in_(reserved_ids.intersection(classes_to_register)),
                ).values(upload_dataset_id=None))
            current_job.state = "done"
            current_job.phase = "done"
            current_job.total = len(items)
            current_job.processed = len(items)
            current_job.failed = rejected_count + sum(
                issue.kind in {"broken_image", "rejected_file"}
                for issue in final_issues
            )
            current_job.ingest_cursor = len(work_items)
            current_job.image_total = len(work_items)
            current_job.image_processed = len(work_items)
            current_job.class_resolution_plan = None
            current_job.class_resolutions = None
            if not work_items and before_commit is not None:
                before_commit()
            await session.commit()
    except ClassResolutionRequired:
        raise
    except (asyncio.CancelledError, Exception) as error:
        if partition_commit.restore_on_error:
            for partition_path in reversed(uncommitted_partition_paths):
                await _finish_file_write(asyncio.to_thread(shutil.rmtree, partition_path, ignore_errors=True))
        for temporary in (active_staging, stale_chunk):
            if temporary is not None:
                await _finish_file_write(asyncio.to_thread(shutil.rmtree, temporary, ignore_errors=True))
        if (isinstance(error, Exception) and not isinstance(error, (_UploadPlanChanged, UploadJobChanged))
                and not is_retryable_lock_error(error)):
            await fail_job(session_factory, job_id, str(error))
        raise

    if phase_observer is not None:
        phase_observer("done")


async def run_upload_job(
    settings: Settings,
    session_factory: async_sessionmaker[AsyncSession],
    job_id: int,
    upload_id: int,
) -> None:
    await run_upload_batch_job(
        settings,
        session_factory,
        job_id,
        [upload_id],
    )


ASSEMBLY_BATCH_SIZE = 64


def _assembly_batches(uploads: list[UploadSource]) -> Iterator[list[UploadSource]]:
    # Single chunks are just renames. Publish progress between large copies
    # so cancellation never waits for a batch of multi-chunk archives.
    batch: list[UploadSource] = []
    for upload in uploads:
        if upload.size > upload.chunk_size:
            if batch:
                yield batch
                batch = []
            yield [upload]
            continue
        batch.append(upload)
        if len(batch) == ASSEMBLY_BATCH_SIZE:
            yield batch
            batch = []
    if batch:
        yield batch


def _collect_uploads(
    settings: Settings, uploads: list[UploadSource],
) -> tuple[list[CollectedFile], list[ZipIssue], bool]:
    groups: list[list[CollectedFile]] = []
    zip_issues: list[ZipIssue] = []
    has_zip = False
    file_sources: list[SourceFile] = []
    for upload in uploads:
        source = assembled_upload_path(settings, upload.id)
        if upload.kind == "zip":
            has_zip = True
            extraction_directory = source.parent / "extracted"
            # A class-resolution pause intentionally retains the upload.
            # Recreate only this generated extraction on resume; the
            # assembled source and chunks remain the immutable input.
            if extraction_directory.exists():
                shutil.rmtree(extraction_directory, ignore_errors=True)
            groups.append(
                collect_zip(
                    source,
                    extraction_directory,
                    settings.allowed_image_exts,
                    ZipLimits(
                        max_extracted_bytes=settings.max_extracted_bytes,
                        max_file_count=settings.max_file_count,
                        max_compression_ratio=settings.max_compression_ratio,
                    ),
                    issues=zip_issues,
                )
            )
        else:
            file_sources.append(
                SourceFile(
                    rel_path=upload.filename,
                    abs_path=source,
                )
            )
    if file_sources:
        groups.append(
            collect_sources(
                file_sources,
                settings.allowed_image_exts,
            )
        )
    items = [item for group in groups for item in group]
    return items, zip_issues, has_zip


def _remove_upload_sources(settings: Settings, upload_ids: list[int]) -> None:
    for upload_id in upload_ids:
        shutil.rmtree(upload_directory(settings, upload_id), ignore_errors=True)


async def run_upload_batch_job(
    settings: Settings,
    session_factory: async_sessionmaker[AsyncSession],
    job_id: int,
    upload_ids: list[int],
) -> None:
    preserve_uploads = False
    try:
        if not await claim_upload_job(session_factory, job_id):
            preserve_uploads = True
            return
        async with session_factory() as session:
            rows = await session.stream(
                select(
                    UploadSession.id, UploadSession.filename, UploadSession.kind,
                    UploadSession.size, UploadSession.chunk_size,
                )
                .where(upload_ids_match(upload_ids))
                .order_by(UploadSession.id)
                .execution_options(yield_per=1000)
            )
            uploads = [UploadSource(*row) async for row in rows]
            if len(uploads) != len(upload_ids):
                raise LookupError("요청한 업로드 세션 중 일부를 찾을 수 없습니다.")

        await transition_job(
            session_factory,
            job_id,
            "assembling",
            state="running",
            total=len(uploads),
            processed=0,
        )
        last_progress_publish = 0.0
        index = 0
        for batch in _assembly_batches(uploads):
            await _finish_file_write(assemble_uploads(settings, batch))
            index += len(batch)
            now = time.monotonic()
            if (
                now - last_progress_publish
                >= PROGRESS_PUBLISH_INTERVAL_SECONDS
                or index == len(uploads)
            ):
                last_progress_publish = now
                await transition_job(
                    session_factory,
                    job_id,
                    "assembling",
                    total=len(uploads),
                    processed=index,
                )

        items, zip_issues, has_zip = await _finish_file_write(
            asyncio.to_thread(_collect_uploads, settings, uploads)
        )
        del uploads
        await ingest_collected(
            settings,
            session_factory,
            job_id,
            items,
            initial_phases=(
                ("extracting",)
                if has_zip
                else ()
            ),
            initial_issues=[
                _issue(issue.kind, issue.path, issue.detail)
                for issue in zip_issues
            ],
            require_class_resolution=True,
        )
    except (ClassResolutionRequired, UploadJobChanged):
        # Leave both the inputs and the status to the current owner.
        preserve_uploads = True
    except asyncio.CancelledError as error:
        preserve_uploads = True
        if error.args == ("upload-discard",):
            await fail_job(session_factory, job_id, "사용자가 업로드를 중단했습니다.")
        raise
    except ZipSafetyError as error:
        try:
            await fail_job(
                session_factory,
                job_id,
                str(error),
                path=error.issue.path,
            )
        except BaseException:
            preserve_uploads = True
            raise
    except Exception as error:
        if is_retryable_lock_error(error):
            preserve_uploads = True
            await requeue_upload_after_lock_failure(session_factory, job_id, str(error))
            raise
        try:
            await fail_job(session_factory, job_id, str(error))
        except BaseException:
            preserve_uploads = True
            raise
    finally:
        if not preserve_uploads:
            await _finish_file_write(
                asyncio.to_thread(_remove_upload_sources, settings, upload_ids)
            )

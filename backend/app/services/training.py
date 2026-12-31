"""Training submission preflight and atomic run creation."""

from __future__ import annotations

import asyncio
import os
import secrets
import shutil
import subprocess
import sys
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Sequence

import torch
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, literal, select, text, update
from sqlalchemy.dialects.postgresql import aggregate_order_by
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import contains_eager
from ultralytics.utils import is_online

from app.config import Settings
from app.services import gpu_policy
from app.db import set_local_lock_timeout
from app.deps import lock_actor_workspace
from app.models import Dataset, DatasetClass, Image, MarketListing, Project, RunImage, TrainingRun, Workspace
from app.training_params import AUTOBATCH_FLOOR
from app.inference.models_dir import is_preset
from app.services.cleanup import stage_run_workdir_async
from app.services.project_transfer import training_project_scope
from app.services.rundir import build_run_directory
from app.services.quota import (
    estimate_training_artifact_bytes,
    increase_bytes_used,
    path_tree_bytes,
    quota_status,
)
from app.services.rundir import collect_run_artifacts
from app.services.storage import (
    contained_storage_path,
    commit_deletions,
    finish_file_write,
    storage_relative_path,
)
from app.services.proc_identity import read_process_identity
from app.services.split import (
    ImageSnapshot,
    SplitResult,
    prepare_splits,
    read_dataset_images,
    resolve_snapshot_paths,
    persist_run_images,
    validate_split_size,
)


if TYPE_CHECKING:
    from app.services.market_training import Trial


ACTIVE_RUN_DETAIL = (
    "이미 학습 중인 작업이 있습니다. 한 번에 하나씩 학습할 수 있습니다. "
    "진행 중인 학습이 끝나거나 취소된 뒤 다시 시도하세요."
)
GPU_DETAIL = (
    "GPU 를 사용할 수 없습니다. "
    "사용 가능한 GPU가 있는 호스트에서 다시 시도하세요."
)
GAPPED_CLASS_DETAIL = (
    "클래스 인덱스에 빈 번호가 있어(예: 0,2) 학습할 수 없습니다. "
    "데이터셋의 클래스 구성을 확인하세요."
)
SMALL_DATASET_DETAIL = (
    "데이터가 너무 적어 이 비율로는 train 또는 valid 가 0장이 됩니다. "
    "분할 비율을 조정하거나 이미지를 더 추가하세요."
)
GROUPED_SPLIT_DETAIL = (
    "연속 프레임을 분리하지 않고는 train과 valid를 모두 만들 수 없습니다. "
    "서로 다른 영상이나 촬영 세션이 두 개 이상 필요합니다."
)
OFFLINE_DETAIL = (
    "preset 가중치를 내려받지 못했습니다. 첫 학습은 인터넷 연결이 필요합니다. "
    "네트워크를 확인하고 다시 시도하세요."
)
CONTAINER_DETAIL = (
    "컨테이너에서는 학습을 시작할 수 없습니다. "
    "dev.sh 호스트 환경에서 실행하세요."
)
DATASET_NOT_FOUND_DETAIL = "데이터셋을 찾을 수 없습니다."
MIXED_LABEL_DETAIL = "박스와 다각형 데이터셋은 함께 학습할 수 없습니다."
MIXED_CLASS_DETAIL = "데이터셋마다 클래스 구성이 달라 함께 학습할 수 없습니다."
WORKER_START_DETAIL = (
    "학습 워커를 시작하지 못했습니다. 학습 기록에서 오류를 확인하세요."
)
WEIGHTS_DIR = Path(__file__).resolve().parents[2] / "weights"
BACKEND_ROOT = Path(__file__).resolve().parents[2]
FREE_VRAM_WARNING_RATIO = 0.8


class TrainingClassSource(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: int = Field(gt=0, strict=True)
    class_id: int = Field(ge=0, strict=True)


class TrainingClass(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=255, pattern=r"^[^\x00]+$")
    sources: list[TrainingClassSource] = Field(min_length=1)


@dataclass(frozen=True)
class TrainingConfig:
    weights: str
    epochs: int
    imgsz: int
    batch: int
    split_mode: str
    ratios: dict[str, float]
    seed: int | None
    exclude_unlabeled_images: bool
    include_unlabeled_images_in_test: bool
    training_args: dict[str, object]
    class_map: list[TrainingClass] | None = None
    catalog_versions: dict[int, int] | None = None


@dataclass(frozen=True)
class StartTrainingResult:
    run_id: int
    warnings: tuple[str, ...]


@dataclass(frozen=True)
class SpawnedWorker:
    pid: int
    pid_started_at: str
    boot_id: str


class TrainingRequestError(Exception):
    def __init__(self, status_code: int, detail: str | dict[str, str]) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def is_container_environment() -> bool:
    return Path("/.dockerenv").exists()


def _vram_warnings() -> list[str]:
    if gpu_policy.managed():
        return []
    try:
        free_bytes, total_bytes = torch.cuda.mem_get_info()
    except (OSError, RuntimeError):
        return []
    if total_bytes <= 0 or free_bytes >= total_bytes * FREE_VRAM_WARNING_RATIO:
        return []
    free_gib = free_bytes / 1024**3
    total_gib = total_bytes / 1024**3
    return [
        "현재 사용 가능한 GPU 메모리가 "
        f"{free_gib:.1f}GiB/{total_gib:.1f}GiB입니다. "
        "다른 GPU 작업을 종료하거나 batch 자동을 사용하세요."
    ]


def _weight_is_available(weights: str) -> bool:
    return (WEIGHTS_DIR / weights).is_file()


def spawn_worker(
    run_id: int,
    workspace_id: int,
    out_dir: str | Path,
    database_url: str,
) -> SpawnedWorker:
    """Start a worker in a new session with a pre-created append-only log."""
    output = Path(out_dir)
    log_path = output / "artifacts" / "log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    argv = [
        sys.executable,
        "-u",
        "-m",
        "app.worker.train_worker",
        "--run-id",
        str(run_id),
        "--workspace-id",
        str(workspace_id),
    ]
    environment = {
        **os.environ,
        "DATABASE_URL": database_url,
        "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True",
    }
    with log_path.open("ab", buffering=0) as log_file:
        process = subprocess.Popen(
            argv,
            cwd=BACKEND_ROOT,
            env=environment,
            start_new_session=True,
            stdout=log_file,
            stderr=subprocess.STDOUT,
        )
    identity = read_process_identity(process.pid)
    if identity is None:
        raise RuntimeError("training worker exited before identity was recorded")
    return SpawnedWorker(
        pid=process.pid,
        pid_started_at=identity.started_at,
        boot_id=identity.boot_id,
    )


async def _mark_spawn_failed(
    session: AsyncSession,
    run_id: int,
    workspace_id: int,
    error: Exception,
    *,
    storage_dir: Path,
) -> bool:
    return await mark_training_failed(
        session,
        run_id,
        f"워커 시작 실패: {error}",
        workspace_id=workspace_id,
        storage_dir=storage_dir,
        no_worker=True,
    )


async def mark_training_failed(
    session: AsyncSession,
    run_id: int,
    reason: str,
    *,
    workspace_id: int | None = None,
    active_states: tuple[str, ...] = ("running",),
    storage_dir: Path | None = None,
    no_worker: bool = False,
) -> bool:
    """Atomically persist the first active-run failure reason."""
    predicates = [
        TrainingRun.id == run_id,
        TrainingRun.state.in_(active_states),
    ]
    if workspace_id is not None:
        predicates.append(TrainingRun.workspace_id == workspace_id)
    run = await session.scalar(
        select(TrainingRun).where(*predicates).with_for_update()
    )
    if run is None:
        await session.rollback()
        return False
    artifact_bytes = 0
    staged = None
    pid_confirmed = (
        run.pid is not None
        and run.pid_started_at is not None
        and run.boot_id is not None
    )
    # no_worker: the worker never started, so nothing else uses the workdir.
    if storage_dir is not None and (pid_confirmed or no_worker):
        out_dir = contained_storage_path(storage_dir, run.out_dir)
        try:
            artifact_bytes = await asyncio.to_thread(
                collect_run_artifacts,
                out_dir,
            )
        except (OSError, ValueError):
            artifact_bytes = await asyncio.to_thread(
                path_tree_bytes,
                out_dir / "artifacts",
            )
        else:
            staged = await stage_run_workdir_async(storage_dir, run.out_dir, session)
    async with commit_deletions(session, [staged]):
        run.state = "failed"
        if run.finished_at is None:
            run.finished_at = datetime.now(timezone.utc)
        if run.error is None:
            run.error = reason
        run.artifact_bytes = artifact_bytes
        await increase_bytes_used(session, run.workspace_id, artifact_bytes)
    return True


SNAPSHOT_CHANGED_DETAIL = "학습 준비 중 데이터셋 구성이 변경되었습니다. 새로고침 후 다시 시도하세요."


def _dataset_state(datasets: Sequence[Dataset]) -> tuple:
    # Box edits after submission belong to the next run. A changed catalog,
    # membership or storage location must not be attached to the old snapshot.
    return tuple(
        (row.id, row.workspace_id, row.project_id, row.project.label_type, row.storage_path, row.image_count,
         row.class_catalog_version, row.is_merged, row.is_extracted, row.upload_group_id)
        for row in datasets
    )


async def training_catalog(
    session: AsyncSession, dataset_projects: dict[int, int],
) -> dict[int, dict[int, str]]:
    # Preserve the selected datasets' catalog, including legacy extracted subsets.
    catalog: dict[int, dict[int, str]] = {pid: {} for pid in dataset_projects.values()}
    rows = await session.execute(
        select(DatasetClass.dataset_id, DatasetClass.class_id, DatasetClass.name)
        .where(DatasetClass.dataset_id.in_(dataset_projects))
        .order_by(DatasetClass.class_id)
    )
    for dataset_id, class_id, name in rows:
        classes = catalog[dataset_projects[dataset_id]]
        if classes.setdefault(class_id, name) != name:
            raise TrainingRequestError(400, MIXED_CLASS_DETAIL)
    return catalog


def check_catalog_versions(datasets: Sequence, versions: dict[int, int] | None) -> None:
    if versions != {row.id: row.class_catalog_version for row in datasets}:
        raise TrainingRequestError(409, {
            "code": "class_catalog_changed",
            "message": "클래스 목록이 바뀌었습니다. 학습 설정을 다시 불러오세요.",
        })


def training_data_version():
    # Annotation edits increment Image.version. Bind the revision to membership and the class catalog too.
    revision = func.concat_ws(literal(":"), Image.dataset_id, Dataset.class_catalog_version,
                              Image.id, Image.media_object_id, Image.version, Image.box_count,
                              Image.has_label_source)
    return func.md5(func.string_agg(revision, aggregate_order_by(literal(","), Image.id)))


def run_classes(
    catalog: dict[int, dict[int, str]],
    project_names: dict[int, str],
    requested: list[TrainingClass] | None,
) -> tuple[list[dict], dict[tuple[int, int], int]]:
    if requested is None:
        groups: dict[str, list[TrainingClassSource]] = {}
        for project_id, classes in catalog.items():
            for class_id, name in classes.items():
                source = TrainingClassSource(project_id=project_id, class_id=class_id)
                groups.setdefault(name, []).append(source)
        requested = [TrainingClass(name=name, sources=sources) for name, sources in groups.items()]
    if not requested:
        raise TrainingRequestError(400, "학습할 클래스를 하나 이상 선택하세요.")
    if len({row.name for row in requested}) != len(requested):
        raise TrainingRequestError(400, "결과 클래스 이름은 중복될 수 없습니다.")

    class_map = []
    remap: dict[tuple[int, int], int] = {}
    for target_id, target in enumerate(requested):
        sources = []
        for source in target.sources:
            pid, cid = source.project_id, source.class_id
            if pid not in catalog or cid not in catalog[pid]:
                raise TrainingRequestError(400, "선택한 데이터셋에 없는 원본 클래스입니다.")
            if (pid, cid) in remap:
                raise TrainingRequestError(400, "원본 클래스는 한 번만 선택할 수 있습니다.")
            remap[pid, cid] = target_id
            sources.append({
                "project_id": pid, "project_name": project_names[pid],
                "class_id": cid, "class_name": catalog[pid][cid],
            })
        class_map.append({"name": target.name, "sources": sources})
    return class_map, remap


def _map_run_labels(
    images: list[ImageSnapshot], catalog: dict[int, dict[int, str]],
    remap: dict[tuple[int, int], int], label_type: str,
) -> None:
    # Splitting and YOLO export must see the same filtered class signatures.
    for index, image in enumerate(images):
        assert image.project_id is not None
        classes = catalog[image.project_id]
        labels = []
        for annotation in image.annotations:
            if annotation.class_id not in classes:
                raise TrainingRequestError(400, GAPPED_CLASS_DETAIL)
            if (annotation.points is not None) != (label_type == "polygon"):
                raise TrainingRequestError(422, "프로젝트 라벨 유형과 저장된 라벨이 다릅니다.")
            target = remap.get((image.project_id, annotation.class_id))
            if target is not None:
                labels.append(annotation if target == annotation.class_id else replace(annotation, class_id=target))
        mapped = tuple(labels)
        if mapped != image.annotations:
            images[index] = replace(image, annotations=mapped)


async def _reserve_training_ids(
    session: AsyncSession, inference_ids: Sequence[int],
) -> tuple[int, dict[int, int]]:
    # PostgreSQL sequence values survive rollback. This lets the final files
    # use their stable names before any run or GPU reservation is visible.
    run_id = await session.scalar(text(
        "SELECT nextval(pg_get_serial_sequence('training_runs', 'id'))"
    ))
    ids = await session.scalars(text(
        "SELECT nextval(pg_get_serial_sequence('run_images', 'id')) "
        "FROM generate_series(1, :count)"
    ), {"count": len(inference_ids)})
    return run_id, dict(zip(inference_ids, ids, strict=True))


async def _check_run_quota(
    session: AsyncSession, settings: Settings, workspace_id: int, required_bytes: int,
) -> None:
    status = await quota_status(
        session, workspace_id, settings=settings,
        required_bytes=required_bytes,
    )
    if not status.allowed:
        raise TrainingRequestError(413, status.detail)


async def start_training(
    session: AsyncSession,
    settings: Settings,
    dataset_id: int,
    workspace_id: int,
    config: TrainingConfig,
    *,
    created_by: int,
    extra_dataset_ids: Sequence[int] = (),
    trial: Trial | None = None,
    publication: int | None = None,
    source_run_id: int | None = None,
) -> StartTrainingResult:
    """Prepare a consistent snapshot, then atomically publish it and claim the GPU.

    ``extra_dataset_ids`` are trained together with ``dataset_id``. No dataset
    row is created for the combination: it only exists as the run's workdir.
    """
    dataset_ids = [dataset_id, *extra_dataset_ids]
    access = training_project_scope(workspace_id, created_by)
    if trial:
        if not trial.uploads:
            dataset_ids.append(trial.seller_id)
        published = select(MarketListing.dataset_id).where(
            MarketListing.id == trial.listing_id, MarketListing.status == "published",
            MarketListing.dataset_id == trial.seller_id,
        )
        access = ((Dataset.id != trial.seller_id) & (Dataset.workspace_id == workspace_id)) | Dataset.id.in_(published)
    scope = (
        select(Dataset)
        .join(Dataset.project)
        .options(contains_eager(Dataset.project))
        .where(
            Dataset.id.in_(dataset_ids),
            Dataset.workspace_id == Project.workspace_id,
            access,
            Dataset.is_placeholder.is_(False),
        )
        .order_by(Dataset.id)
        .execution_options(populate_existing=True)
    )
    datasets = (await session.scalars(scope)).all()
    if len(datasets) != len(set(dataset_ids)):
        raise TrainingRequestError(404, DATASET_NOT_FOUND_DETAIL)
    if trial and (any(row.status != "ready" for row in datasets)
                  or (not trial.uploads and len({row.project_id for row in datasets}) != 2)):
        raise TrainingRequestError(422, "내 프로젝트의 준비된 데이터셋을 선택해 주세요.")
    if config.class_map is not None or config.catalog_versions is not None:
        check_catalog_versions(datasets, config.catalog_versions)
    label_type = datasets[0].project.label_type
    if any(row.project.label_type != label_type for row in datasets):
        raise TrainingRequestError(400, MIXED_LABEL_DETAIL)
    if not is_preset(config.weights, label_type):
        raise TrainingRequestError(422, "프로젝트 라벨 유형에 맞는 학습 모델을 선택하세요.")
    if is_container_environment():
        raise TrainingRequestError(503, CONTAINER_DETAIL)
    weights_path = WEIGHTS_DIR / config.weights
    expected_artifact_bytes = estimate_training_artifact_bytes(
        weight_bytes=(weights_path.stat().st_size if weights_path.is_file() else 0),
        epochs=config.epochs,
    )
    await _check_run_quota(session, settings, workspace_id, expected_artifact_bytes)
    snapshot_state = _dataset_state(datasets)
    workspaces = {workspace_id} if trial else {workspace_id} | {row.workspace_id for row in datasets}
    # End the request's read-only preflight (including workspace resolution).
    await session.rollback()
    if not await asyncio.to_thread(gpu_policy.available):
        raise TrainingRequestError(400, GPU_DETAIL)

    # One consistent view across class and paged image queries. No writer
    # waits on this snapshot, including edits that change the box count.
    await session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
    datasets = (await session.scalars(scope)).all()
    if _dataset_state(datasets) != snapshot_state:
        raise TrainingRequestError(409, SNAPSHOT_CHANGED_DETAIL)

    # Avoid a full dataset read for an already occupied GPU. The partial
    # unique index still arbitrates concurrent submissions at flush time.
    active = await session.scalar(
        select(TrainingRun.id).where(TrainingRun.state.in_(("running", "canceling"))).limit(1)
    )
    if active is not None:
        raise TrainingRequestError(409, ACTIVE_RUN_DETAIL)

    by_id = {row.id: row for row in datasets}
    dataset_projects = {key: by_id[key].project_id for key in dataset_ids}
    project_datasets: dict[str, list[int]] = {}
    for key, project_id in dataset_projects.items():
        project_datasets.setdefault(str(project_id), []).append(key)
    catalog = await training_catalog(session, dataset_projects)
    project_names = {row.project_id: row.project.name for row in datasets}
    if trial:
        seller_project = dataset_projects[trial.seller_id]
        project_datasets.pop(str(seller_project), None)
        if trial.uploads:
            # An in-memory class namespace only. Never persist a synthetic project ID.
            upload_project = max(catalog) + 1
            catalog[upload_project] = trial.classes or {}
            project_names[upload_project] = "임시 업로드"
    # 분리 기능은 2026-12-07 없앰 — 이미 있는 분리 데이터셋은 번호가 비어도 학습한다.
    if len(catalog) == 1 and not any(row.is_extracted for row in datasets):
        classes = next(iter(catalog.values()))
        if list(classes) != list(range(len(classes))):
            raise TrainingRequestError(400, GAPPED_CLASS_DETAIL)
    class_map, remap = run_classes(
        catalog, project_names, config.class_map,
    )
    class_names = {index: row["name"] for index, row in enumerate(class_map)}

    data_version = await session.scalar(
        select(training_data_version()).select_from(Image).join(Dataset, Dataset.id == Image.dataset_id)
        .where(Image.dataset_id.in_(dataset_ids))
    )
    previous = None
    if source_run_id:
        previous = (await session.execute(
            select(RunImage.image_id, RunImage.split).where(RunImage.run_id == source_run_id)
            .order_by(RunImage.id)
        )).all()
    all_images = await read_dataset_images(
        session, dataset_ids,
        dataset_projects=dataset_projects,
        exclude_unlabeled_images=(
            config.exclude_unlabeled_images and not config.include_unlabeled_images_in_test
        ),
    )
    await session.rollback()
    await asyncio.to_thread(resolve_snapshot_paths, settings.storage_dir, all_images)
    if trial:
        if trial.uploads:
            all_images.extend(replace(row, project_id=upload_project) for row in trial.uploads)
        for item in class_map:
            item["sources"] = [src for src in item["sources"] if not trial.uploads and src["project_id"] != seller_project]
    images = all_images
    missing_label_images = []
    if config.include_unlabeled_images_in_test:
        images = []
        for image in all_images:
            if image.is_unlabeled:
                missing_label_images.append(image)
            else:
                images.append(image)
    await asyncio.to_thread(_map_run_labels, images, catalog, remap, label_type)
    if publication and not source_run_id and 2 <= len(images) < 5:
        config = replace(config, ratios={"train": (len(images) - 1) / len(images), "valid": 1 / len(images)})
    try:
        if not trial and not source_run_id:
            validate_split_size(len(images), config.ratios)
    except ValueError as error:
        raise TrainingRequestError(400, SMALL_DATASET_DETAIL) from error
    weights_available = await asyncio.to_thread(_weight_is_available, config.weights)
    if not weights_available and not await asyncio.to_thread(is_online):
        raise TrainingRequestError(400, OFFLINE_DETAIL)

    seed = config.seed if config.seed is not None else secrets.randbits(31)
    try:
        if previous is not None:
            by_image = {image.id: image for image in images}
            groups = {name: [] for name in config.ratios}
            for image_id, split in previous:
                if image_id not in by_image or split not in groups:
                    raise TrainingRequestError(409, SNAPSHOT_CHANGED_DETAIL)
                groups[split].append(by_image[image_id])
            if not groups.get("train") or not groups.get("valid"):
                raise TrainingRequestError(409, SNAPSHOT_CHANGED_DETAIL)
            split_result = SplitResult({key: tuple(rows) for key, rows in groups.items()}, ())
        elif trial:
            from app.services.market_training import trial_splits
            split_result = await trial_splits(images, seller_project, trial.test_percent, seed)
        else:
            split_result = await prepare_splits(
                images, config.ratios, seed=seed, test_only_images=missing_label_images,
            )
    except ValueError as error:
        raise TrainingRequestError(400, GROUPED_SPLIT_DETAIL) from error
    warnings = await asyncio.to_thread(_vram_warnings)
    warnings.extend(split_result.warnings)
    batch = config.batch
    train_count = len(split_result.assignments["train"])
    if not source_run_id and batch == -1 and train_count < AUTOBATCH_FLOOR:
        # AutoBatch caps the result at train_count, below the worker's four-image floor.
        batch = train_count
        warnings.append(f"분할 후 train 이미지가 {train_count}장이라 batch를 {batch}로 설정했습니다.")
    inference_split = "test" if config.split_mode == "3way" else "valid"
    run_id, archive_ids = await _reserve_training_ids(
        session, [image.id for image in split_result.assignments.get(inference_split, ())],
    )
    await session.rollback()

    out_dir = settings.storage_dir.resolve() / "training-runs" / str(run_id)
    relative_dir = storage_relative_path(settings.storage_dir, out_dir)
    # Only remove a directory this submission exclusively created. Once COMMIT
    # starts the outcome can be unknown on disconnect, so leave it intact.
    out_dir.mkdir(parents=True, exist_ok=False)
    committing = False
    try:
        try:
            await finish_file_write(asyncio.to_thread(
                build_run_directory, out_dir, split_result.assignments, class_names,
                # A listing model only runs inference on buyers' images. Do not
                # retain the market validation set with the pinned checkpoint.
                split_mode=config.split_mode, archive_ids=None if publication else archive_ids,
            ))
        except FileNotFoundError as error:
            raise TrainingRequestError(409, SNAPSHOT_CHANGED_DETAIL) from error

        await set_local_lock_timeout(session)
        # Recheck every source team after preparation, in the same lock order as project transfers.
        for source_id in sorted(workspaces):
            await lock_actor_workspace(session, source_id, created_by, "editor" if source_id == workspace_id else "owner")
        datasets = (await session.scalars(scope.with_for_update(
            read=True, key_share=True, of=Dataset,
        ))).all()
        if _dataset_state(datasets) != snapshot_state:
            raise TrainingRequestError(409, SNAPSHOT_CHANGED_DETAIL)
        await _check_run_quota(session, settings, workspace_id, expected_artifact_bytes)
        dataset = next(row for row in datasets if row.id == dataset_id)
        # A later project transfer can change the run's storage workspace.
        kind, name = (await session.execute(
            select(Workspace.kind, Workspace.name).where(Workspace.id == workspace_id)
        )).one()
        if trial:
            if not await session.scalar(published.with_for_update(read=True)):
                raise TrainingRequestError(409, SNAPSHOT_CHANGED_DETAIL)
        if publication:
            listing = await session.scalar(select(MarketListing).where(
                MarketListing.id == publication, MarketListing.dataset_id == dataset_id,
                MarketListing.test_run_id == source_run_id,
                MarketListing.status == "published", MarketListing.test_state == "queued",
            ).with_for_update())
            if not listing:
                raise TrainingRequestError(409, SNAPSHOT_CHANGED_DETAIL)
        run = TrainingRun(
            id=run_id,
            workspace_id=workspace_id,
            created_by=created_by,
            dataset_id=None if trial and trial.uploads else dataset.id,
            dataset_name=("임시 업로드" if trial.uploads else dataset.name) if trial else (
                f"{dataset.name[:240]} 외 {len(datasets) - 1}개"
                if len(datasets) > 1 else dataset.name
            ),
            weights=config.weights,
            epochs=config.epochs,
            imgsz=config.imgsz,
            batch=batch,
            split_mode=config.split_mode,
            ratios=({key: len(rows) / sum(map(len, split_result.assignments.values()))
                     for key, rows in split_result.assignments.items()} if trial else dict(config.ratios)),
            seed=seed,
            # Internal metadata is filtered out by normalize_training_args before API display and YOLO.
            training_args={
                **config.training_args, "_data_version": data_version,
                **({"_market_trial": trial.listing_id} if trial else {}),
                # keep_best_models compares a listing retrain with the run it repeats.
                **({"_source_run": source_run_id} if publication and source_run_id else {}),
                "_origin_workspace": {"kind": kind, "name": name if kind == "team" else "개인"},
            },
            class_map=class_map,
            project_datasets=project_datasets,
            state="running",
            started_at=datetime.now(timezone.utc),
            out_dir=relative_dir,
        )
        session.add(run)
        try:
            await session.flush()
        except IntegrityError as error:
            raise TrainingRequestError(409, ACTIVE_RUN_DETAIL) from error
        if publication:
            if source_run_id:
                listing.pending_run_id = run_id
            else:
                listing.test_run_id = run_id
            listing.test_state = "submitted"
        await persist_run_images(
            session, run_id, split_result.assignments,
            inference_split=inference_split, reserved_ids=archive_ids,
            private_project=seller_project if trial else None,
        )
        if not trial and dataset.workspace_id == workspace_id and dataset.is_merged and len(catalog) == 1:
            classes = catalog[dataset.project_id]
            if list(class_names.values()) == list(classes.values()) and all(
                remap.get((dataset.project_id, cid)) == index for index, cid in enumerate(classes)
            ):
                dataset.merge_purpose = "train"
        await session.flush()
        committing = True
        await session.commit()
    except BaseException:
        try:
            await session.rollback()
        finally:
            if not committing:
                await finish_file_write(asyncio.to_thread(shutil.rmtree, out_dir, ignore_errors=True))
        raise
    try:
        spawned = await asyncio.to_thread(
            spawn_worker,
            run.id,
            workspace_id,
            out_dir,
            settings.database_url,
        )
    except Exception as error:
        changed = await _mark_spawn_failed(
            session,
            run.id,
            workspace_id,
            error,
            storage_dir=settings.storage_dir,
        )
        if changed:
            raise TrainingRequestError(500, WORKER_START_DETAIL) from error
        return StartTrainingResult(run_id=run.id, warnings=tuple(warnings))
    await session.execute(
        update(TrainingRun)
        .where(
            TrainingRun.id == run.id,
            TrainingRun.workspace_id == workspace_id,
            TrainingRun.state == "running",
        )
        .values(
            pid=spawned.pid,
            pid_started_at=spawned.pid_started_at,
            boot_id=spawned.boot_id,
        )
    )
    await session.commit()
    return StartTrainingResult(run_id=run.id, warnings=tuple(warnings))

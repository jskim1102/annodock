"""Training submission preflight and atomic run creation."""

from __future__ import annotations

import asyncio
import os
import secrets
import shutil
import subprocess
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Sequence

import torch
from sqlalchemy import select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from ultralytics.utils import is_online

from app.config import Settings
from app.db import set_local_lock_timeout
from app.services.assignments import lock_actor_workspace
from app.models import Annotation, Dataset, DatasetClass, Image, Project, TrainingRun
from app.inference.models_dir import is_preset
from app.services.cleanup import stage_run_workdir_async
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
    prepare_splits,
    read_dataset_images,
    resolve_snapshot_paths,
    persist_run_images,
    validate_split_size,
)


ACTIVE_RUN_DETAIL = (
    "이미 학습 중인 run 이 있습니다. GPU 가 1장이라 동시 학습은 하나만 됩니다. "
    "진행 중인 학습이 끝나거나 취소된 뒤 다시 시도하세요."
)
GPU_DETAIL = (
    "GPU 를 사용할 수 없습니다. "
    "학습은 GPU(RTX 3090)가 있는 dev.sh 호스트 환경에서만 됩니다."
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
MIXED_PROJECT_DETAIL = "같은 프로젝트의 데이터셋만 함께 학습할 수 있습니다."
MIXED_CLASS_DETAIL = "데이터셋마다 클래스 구성이 달라 함께 학습할 수 없습니다."
WORKER_START_DETAIL = (
    "학습 워커를 시작하지 못했습니다. 학습 기록에서 오류를 확인하세요."
)
WEIGHTS_DIR = Path(__file__).resolve().parents[2] / "weights"
BACKEND_ROOT = Path(__file__).resolve().parents[2]
FREE_VRAM_WARNING_RATIO = 0.8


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
    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def is_container_environment() -> bool:
    return Path("/.dockerenv").exists()


def _vram_warnings() -> list[str]:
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
        (row.id, row.project_id, row.storage_path, row.image_count, row.class_catalog_version,
         row.is_merged, row.is_extracted, row.upload_group_id)
        for row in datasets
    )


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
        session, workspace_id, limit_bytes=settings.quota_bytes_per_user,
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
) -> StartTrainingResult:
    """Prepare a consistent snapshot, then atomically publish it and claim the GPU.

    ``extra_dataset_ids`` are trained together with ``dataset_id``. No dataset
    row is created for the combination: it only exists as the run's workdir.
    """
    dataset_ids = [dataset_id, *extra_dataset_ids]
    scope = (
        select(Dataset)
        .where(
            Dataset.id.in_(dataset_ids),
            Dataset.workspace_id == workspace_id,
            Dataset.is_placeholder.is_(False),
        )
        .order_by(Dataset.id)
        .execution_options(populate_existing=True)
    )
    datasets = (await session.scalars(scope)).all()
    if len(datasets) != len(set(dataset_ids)):
        raise TrainingRequestError(404, DATASET_NOT_FOUND_DETAIL)
    dataset = next(row for row in datasets if row.id == dataset_id)
    if any(row.project_id != dataset.project_id for row in datasets):
        raise TrainingRequestError(400, MIXED_PROJECT_DETAIL)
    label_type = await session.scalar(select(Project.label_type).where(Project.id == dataset.project_id))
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
    project_id = dataset.project_id
    # End the request's read-only preflight (including workspace resolution).
    await session.rollback()
    if not await asyncio.to_thread(torch.cuda.is_available):
        raise TrainingRequestError(400, GPU_DETAIL)

    # One consistent view across class and paged image queries. No writer
    # waits on this snapshot, including edits that change the box count.
    await session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
    datasets = (await session.scalars(scope)).all()
    if len(datasets) != len(set(dataset_ids)) or any(row.project_id != project_id for row in datasets):
        raise TrainingRequestError(409, SNAPSHOT_CHANGED_DETAIL)
    snapshot_state = _dataset_state(datasets)

    # Avoid a full dataset read for an already occupied GPU. The partial
    # unique index still arbitrates concurrent submissions at flush time.
    active = await session.scalar(
        select(TrainingRun.id).where(TrainingRun.state.in_(("running", "canceling"))).limit(1)
    )
    if active is not None:
        raise TrainingRequestError(409, ACTIVE_RUN_DETAIL)

    class_names: dict[int, str] = {}
    for row in (
        await session.scalars(
            select(DatasetClass)
            .where(DatasetClass.dataset_id.in_(dataset_ids))
            .order_by(DatasetClass.class_id)
        )
    ).all():
        # One number meaning two things would train silently wrong labels.
        if class_names.setdefault(row.class_id, row.name) != row.name:
            raise TrainingRequestError(400, MIXED_CLASS_DETAIL)
    used_class_ids = (
        await session.scalars(
            select(Annotation.class_id)
            .join(Image, Image.id == Annotation.image_id)
            .where(Image.dataset_id.in_(dataset_ids))
            .distinct()
        )
    ).all()
    configured_class_ids = list(class_names)
    configured_class_id_set = set(configured_class_ids)
    has_unknown_class_ids = not set(used_class_ids).issubset(
        configured_class_id_set
    )
    has_gapped_catalog = configured_class_ids != list(
        range(len(configured_class_ids))
    )
    # 분리 기능은 2026-12-07 없앰 — 이미 있는 분리 데이터셋은 번호가 비어도 학습한다.
    if has_unknown_class_ids or (
        has_gapped_catalog and not any(row.is_extracted for row in datasets)
    ):
        raise TrainingRequestError(400, GAPPED_CLASS_DETAIL)

    all_images = await read_dataset_images(
        session, dataset_ids,
        exclude_unlabeled_images=(
            config.exclude_unlabeled_images and not config.include_unlabeled_images_in_test
        ),
    )
    await session.rollback()
    await asyncio.to_thread(resolve_snapshot_paths, settings.storage_dir, all_images)
    if any((annotation.points is not None) != (label_type == "polygon")
           for image in all_images for annotation in image.annotations):
        raise TrainingRequestError(422, "프로젝트 라벨 유형과 저장된 라벨이 다릅니다.")
    images = all_images
    missing_label_images = []
    if config.include_unlabeled_images_in_test:
        images = []
        for image in all_images:
            if image.is_unlabeled:
                missing_label_images.append(image)
            else:
                images.append(image)
    try:
        validate_split_size(len(images), config.ratios)
    except ValueError as error:
        raise TrainingRequestError(400, SMALL_DATASET_DETAIL) from error
    weights_available = await asyncio.to_thread(_weight_is_available, config.weights)
    if not weights_available and not await asyncio.to_thread(is_online):
        raise TrainingRequestError(400, OFFLINE_DETAIL)

    seed = config.seed if config.seed is not None else secrets.randbits(31)
    try:
        split_result = await prepare_splits(
            images,
            config.ratios,
            seed=seed,
            test_only_images=missing_label_images,
        )
    except ValueError as error:
        raise TrainingRequestError(400, GROUPED_SPLIT_DETAIL) from error
    warnings = await asyncio.to_thread(_vram_warnings)
    warnings.extend(split_result.warnings)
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
                split_mode=config.split_mode, archive_ids=archive_ids,
            ))
        except FileNotFoundError as error:
            raise TrainingRequestError(409, SNAPSHOT_CHANGED_DETAIL) from error

        await set_local_lock_timeout(session)
        await lock_actor_workspace(session, workspace_id, created_by, "admin")
        datasets = (await session.scalars(scope.with_for_update(
            read=True, key_share=True,
        ))).all()
        if _dataset_state(datasets) != snapshot_state:
            raise TrainingRequestError(409, SNAPSHOT_CHANGED_DETAIL)
        await _check_run_quota(session, settings, workspace_id, expected_artifact_bytes)
        dataset = next(row for row in datasets if row.id == dataset_id)
        run = TrainingRun(
            id=run_id,
            workspace_id=workspace_id,
            created_by=created_by,
            dataset_id=dataset.id,
            dataset_name=(
                f"{dataset.name[:240]} 외 {len(datasets) - 1}개"
                if len(datasets) > 1 else dataset.name
            ),
            weights=config.weights,
            epochs=config.epochs,
            imgsz=config.imgsz,
            batch=config.batch,
            split_mode=config.split_mode,
            ratios=dict(config.ratios),
            seed=seed,
            training_args=dict(config.training_args),
            state="running",
            started_at=datetime.now(timezone.utc),
            out_dir=relative_dir,
        )
        session.add(run)
        try:
            await session.flush()
        except IntegrityError as error:
            raise TrainingRequestError(409, ACTIVE_RUN_DETAIL) from error
        await persist_run_images(
            session, run_id, split_result.assignments,
            inference_split=inference_split, reserved_ids=archive_ids,
        )
        if dataset.is_merged:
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

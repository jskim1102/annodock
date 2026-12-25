"""Training run monitoring, metrics, logs, and artifact downloads."""

from __future__ import annotations

import asyncio
import logging
import os
import secrets
from collections.abc import AsyncIterator
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated, BinaryIO, Literal

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Query,
    Request,
    Response,
)
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.db import get_session
from app.deps import (
    LockedOwnerWorkspaceDep,
    CurrentUserDep,
    CurrentWorkspaceDep,
    EditorWorkspaceDep,
)
from app.inference.models_dir import PRESET_MODELS
from app.models import Dataset, Image, Project, RunImage, RunMetric, TrainingRun
from app.routers.images import THUMB_CACHE_CONTROL
from app.services.cleanup import (
    mark_artifacts_deleted,
    stage_run_artifacts_async,
    stage_training_run_deletion_async,
)
from app.services.inference import render_prediction_batch, render_prediction_file
from app.services.project_transfer import training_project_scope
from app.services.quota import decrease_bytes_used, run_accounted_bytes
from app.services.rundir import INFERENCE_ARCHIVE
from app.services.storage import (
    StorageBoundaryError,
    contained_storage_path,
    commit_deletions,
)
from app.training_params import normalize_training_args


router = APIRouter(prefix="/api/runs", tags=["training-runs"])
logger = logging.getLogger(__name__)
Session = Annotated[AsyncSession, Depends(get_session)]
RunState = Literal[
    "queued",
    "running",
    "canceling",
    "done",
    "failed",
    "canceled",
]
ARTIFACT_NAMES = frozenset({"best.pt", "last.pt", "results.csv"})
LOG_CHUNK_BYTES = 64 * 1024
TERMINAL_SNAPSHOT_BYTES = 1024 * 1024
TERMINAL_STREAM_SECONDS = 25
ACTIVE_ARTIFACT_DELETE_DETAIL = (
    "진행 중인 학습의 산출물은 삭제할 수 없습니다. "
    "학습이 끝나거나 취소된 뒤 다시 시도하세요."
)
ACTIVE_RUN_DELETE_STATES = frozenset({"queued", "running", "canceling"})


class RunWorkspace(BaseModel):
    kind: Literal["personal", "team"]
    name: str


class RunSummary(BaseModel):
    id: int
    run_name: str | None
    origin_workspace: RunWorkspace | None = Field(default=None, exclude_if=lambda value: value is None)
    created_by: int | None = Field(default=None, exclude_if=lambda value: value is None)
    dataset_id: int | None
    dataset_name: str
    class_names: list[str] | None
    weights: str
    state: RunState
    epochs: int
    epoch: int
    started_at: datetime | None
    finished_at: datetime | None
    artifacts_deleted_at: datetime | None
    checkpoints: list[Literal["best.pt", "last.pt"]] | None = Field(default=None, exclude_if=lambda value: value is None)


class RunPage(BaseModel):
    items: list[RunSummary]
    total: int
    # Included only for status-filtered pages so both tabs can display their totals.
    other_total: int | None = None


class RunClassSource(BaseModel):
    project_id: int
    project_name: str
    class_id: int
    class_name: str


class RunClass(BaseModel):
    name: str
    sources: list[RunClassSource]


class RunStatus(RunSummary):
    market_trial: bool = Field(default=False, exclude_if=lambda value: not value)
    split_mode: Literal["2way", "3way"]
    error: str | None
    class_map: list[RunClass] | None


class RunDetail(RunStatus):
    imgsz: int
    batch: int
    ratios: dict[str, float]
    seed: int
    training_args: dict[str, object]
    image_counts: dict[Literal["train", "valid", "test"], int]


class MetricRow(BaseModel):
    epoch: int
    box_loss: float | None
    cls_loss: float | None
    dfl_loss: float | None
    seg_loss: float | None
    mask_map50: float | None
    mask_map5095: float | None
    map50: float | None
    map5095: float | None
    lr: dict[str, float] | None


class InferenceImageRow(BaseModel):
    id: int
    image_id: int | None  # null once the dataset image is deleted
    filename: str


class InferenceBatch(BaseModel):
    ids: list[Annotated[int, Field(gt=0, le=2**31 - 1)]] = Field(min_length=1, max_length=4)
    selected: int | None = None


class InferenceImagePage(BaseModel):
    supports_batch: bool = True
    split: Literal["valid", "test"]
    items: list[InferenceImageRow]
    next_cursor: int | None
    total: int | None


def _latest_epoch():
    # The unique (run_id, epoch) index supports a last-row lookup per visible run.
    last = (select(RunMetric.epoch).where(RunMetric.run_id == TrainingRun.id)
            .order_by(RunMetric.epoch.desc()).limit(1).scalar_subquery())
    return func.coalesce(last, 0).label("epoch")


def _summary(run: TrainingRun, epoch: int, workspace_kind: str) -> RunSummary:
    origin = (run.training_args or {}).get("_origin_workspace")
    # A personal run may now be stored in a team after its project moved.
    team_run = workspace_kind == "team" and (not origin or origin["kind"] == "team")
    return RunSummary(
        id=run.id,
        run_name=(run.training_args or {}).get("_run_name"),
        origin_workspace=origin,
        created_by=run.created_by if team_run else None,
        dataset_id=run.dataset_id,
        dataset_name=run.dataset_name,
        class_names=[row["name"] for row in run.class_map] if run.class_map is not None else None,
        weights=run.weights,
        state=run.state,
        epochs=run.epochs,
        epoch=epoch,
        started_at=run.started_at,
        finished_at=run.finished_at,
        artifacts_deleted_at=run.artifacts_deleted_at,
    )


async def _run_with_epoch(
    session: AsyncSession,
    run_id: int,
    workspace_id: int,
) -> tuple[TrainingRun, int, dict[str, int]]:
    image_counts = (
        select(
            RunImage.run_id,
            func.count().filter(RunImage.split == "train").label("train"),
            func.count().filter(RunImage.split == "valid").label("valid"),
            func.count().filter(RunImage.split == "test").label("test"),
        )
        .where(RunImage.run_id == run_id)
        .group_by(RunImage.run_id)
        .subquery()
    )
    row = (
        await session.execute(
            select(
                TrainingRun,
                _latest_epoch(),
                func.coalesce(image_counts.c.train, 0).label("train_count"),
                func.coalesce(image_counts.c.valid, 0).label("valid_count"),
                func.coalesce(image_counts.c.test, 0).label("test_count"),
            )
            .outerjoin(image_counts, image_counts.c.run_id == TrainingRun.id)
            .where(
                TrainingRun.id == run_id,
                TrainingRun.workspace_id == workspace_id,
            )
        )
    ).one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail="학습 run을 찾을 수 없습니다.")
    run, epoch, train_count, valid_count, test_count = row
    return run, int(epoch), {
        "train": int(train_count),
        "valid": int(valid_count),
        "test": int(test_count),
    }


async def _owned_run_or_404(
    session: AsyncSession,
    run_id: int,
    workspace_id: int,
    *,
    for_update: bool = False,
) -> TrainingRun:
    query = select(TrainingRun).where(
        TrainingRun.id == run_id,
        TrainingRun.workspace_id == workspace_id,
    )
    if for_update:
        query = query.with_for_update()
    run = await session.scalar(query)
    if run is None:
        raise HTTPException(status_code=404, detail="학습 run을 찾을 수 없습니다.")
    return run


async def _training_dataset_or_404(
    session: AsyncSession,
    dataset_id: int,
    workspace_id: int,
    user_id: int,
) -> None:
    exists = await session.scalar(
        select(Dataset.id).join(Dataset.project).where(
            Dataset.id == dataset_id,
            Dataset.workspace_id == Project.workspace_id,
            training_project_scope(workspace_id, user_id),
            Dataset.is_placeholder.is_(False),
        )
    )
    if exists is None:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")


def _open_log(run_dir: Path) -> BinaryIO:
    # Pin the directory and file without following links, including during cleanup.
    directory = os.open(run_dir / "artifacts", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open("log", os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
    finally:
        os.close(directory)
    return os.fdopen(fd, "rb", buffering=0)


def _read_log_tail(run_dir: Path, line_count: int) -> str:
    """Read only enough bytes from the end to return the requested lines."""
    try:
        with _open_log(run_dir) as log_file:
            log_file.seek(0, 2)
            position = log_file.tell()
            chunks: list[bytes] = []
            newline_count = 0
            while position > 0 and newline_count <= line_count:
                chunk_size = min(LOG_CHUNK_BYTES, position)
                position -= chunk_size
                log_file.seek(position)
                chunk = log_file.read(chunk_size)
                chunks.append(chunk)
                newline_count += chunk.count(b"\n")
    except OSError:
        return ""
    text = b"".join(reversed(chunks)).decode("utf-8", errors="replace")
    return "\n".join(text.splitlines()[-line_count:])


def _terminal_snapshot(log: BinaryIO, line_count: int) -> bytes:
    end = log.seek(0, os.SEEK_END)
    start = max(0, end - TERMINAL_SNAPSHOT_BYTES)
    log.seek(start)
    raw = log.read(end - start).replace(b"\r\n", b"\n")
    # Ultralytics redraws the current line with CR + erase-line between batches.
    lines = raw.removesuffix(b"\n").rsplit(b"\n", line_count)[-line_count:]
    visible = b"\n".join(line.rsplit(b"\r", 1)[-1] for line in lines)
    return visible + b"\n" if raw.endswith(b"\n") else visible


async def _terminal_output(run_dir: Path, tail: int, active: bool) -> AsyncIterator[bytes]:
    deadline = asyncio.get_running_loop().time() + TERMINAL_STREAM_SECONDS
    try:
        with await asyncio.to_thread(_open_log, run_dir) as log:
            yield await asyncio.to_thread(_terminal_snapshot, log, tail)
            while active and asyncio.get_running_loop().time() < deadline:
                chunk = await asyncio.to_thread(log.read, LOG_CHUNK_BYTES)
                if chunk:
                    yield chunk
                else:
                    await asyncio.sleep(0.2)
    except OSError:
        return


def _artifact_file_or_404(
    storage_dir: Path,
    run: TrainingRun,
    name: str,
) -> Path:
    try:
        artifacts_dir = contained_storage_path(storage_dir, run.out_dir) / "artifacts"
    except StorageBoundaryError as error:
        raise HTTPException(
            status_code=404,
            detail="산출물을 찾을 수 없습니다.",
        ) from error
    candidate = artifacts_dir / name
    if artifacts_dir.is_symlink() or candidate.is_symlink():
        raise HTTPException(status_code=404, detail="산출물을 찾을 수 없습니다.")
    try:
        resolved_dir = artifacts_dir.resolve(strict=True)
        resolved_candidate = candidate.resolve(strict=True)
    except (OSError, RuntimeError) as error:
        raise HTTPException(
            status_code=404,
            detail="산출물을 찾을 수 없습니다.",
        ) from error
    if (
        resolved_candidate.parent != resolved_dir
        or not resolved_candidate.is_file()
    ):
        raise HTTPException(status_code=404, detail="산출물을 찾을 수 없습니다.")
    return resolved_candidate


def _inference_archive(storage_dir: Path, run: TrainingRun) -> Path | None:
    """The run's own copy of its result-viewer images; older runs have none."""
    try:
        artifacts = contained_storage_path(storage_dir, run.out_dir) / "artifacts"
    except StorageBoundaryError:
        return None
    archive = artifacts / INFERENCE_ARCHIVE
    if artifacts.is_symlink() or archive.is_symlink() or not archive.is_dir():
        return None
    return archive


def _archived_file(archive: Path | None, name: str) -> Path | None:
    if archive is None:
        return None
    candidate = archive / name
    return candidate if candidate.is_file() and not candidate.is_symlink() else None


def _dataset_file(storage_dir: Path, stored_path: str | None) -> Path | None:
    if not stored_path:
        return None
    try:
        path = contained_storage_path(storage_dir, stored_path)
    except StorageBoundaryError:
        return None
    return path if path.is_file() else None


async def _inference_sources(
    session: AsyncSession, run: TrainingRun, ids: list[int], *, thumbnail: bool,
) -> dict[int, str | None]:
    split = _inference_split(run)
    # Linked team images can only be read from the run's archive, never from the live dataset.
    source = Image.thumb_path if thumbnail else func.coalesce(func.nullif(Image.display_path, ""), Image.file_path)
    local_datasets = select(Dataset.id).where(Dataset.workspace_id == run.workspace_id)
    rows = (await session.execute(
        select(RunImage.id, source).select_from(RunImage)
        .outerjoin(Image, (Image.id == RunImage.image_id) & Image.dataset_id.in_(local_datasets))
        .where(RunImage.id.in_(ids), RunImage.run_id == run.id, RunImage.split == split)
    )).all()
    if len(rows) != len(ids):
        raise HTTPException(
            status_code=404,
            detail=f"이 run의 {split} 이미지를 찾을 수 없습니다.",
        )
    by_id = dict(rows)
    return {key: by_id[key] for key in ids}


async def _inference_source(
    session: AsyncSession, run: TrainingRun, run_image_id: int, *, thumbnail: bool,
) -> str | None:
    sources = await _inference_sources(session, run, [run_image_id], thumbnail=thumbnail)
    await session.close()
    return sources[run_image_id]


def _inference_path(
    storage_dir: Path, run: TrainingRun, name: str, fallback: str | None,
) -> Path | None:
    return (_archived_file(_inference_archive(storage_dir, run), name)
            or _dataset_file(storage_dir, fallback))


def _render_inference(
    storage_dir: Path, run: TrainingRun, run_image_id: int, fallback: str | None,
) -> bytes:
    image_path = _inference_path(storage_dir, run, str(run_image_id), fallback)
    if image_path is None:
        raise HTTPException(status_code=410, detail="원본 데이터셋 이미지가 삭제되었습니다.")
    best_path = _artifact_file_or_404(storage_dir, run, "best.pt")
    return render_prediction_file(best_path, image_path, run.imgsz)


def _inference_split(run: TrainingRun) -> Literal["valid", "test"]:
    return "test" if run.split_mode == "3way" else "valid"


def _ensure_run_can_infer(run: TrainingRun) -> None:
    if run.state != "done":
        raise HTTPException(
            status_code=409,
            detail="학습이 완료된 run만 추론할 수 있습니다.",
        )
    if run.artifacts_deleted_at is not None:
        raise HTTPException(status_code=410, detail="산출물이 삭제되었습니다.")


def auto_label_run_filter(user_id: int):
    return (
        TrainingRun.training_args["_market_trial"].as_integer().is_(None)
        & (TrainingRun.created_by == user_id) & (TrainingRun.state == "done")
        & TrainingRun.artifacts_deleted_at.is_(None) & TrainingRun.weights.in_(PRESET_MODELS)
    )


def _checkpoints(root: Path, run: TrainingRun):
    names = []
    for name in ("best.pt", "last.pt"):
        try:
            _artifact_file_or_404(root, run, name)
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
        else:
            names.append(name)
    return names


@router.get("", response_model=RunPage, response_model_exclude_unset=True)
async def list_runs(
    request: Request,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
    current_user: CurrentUserDep,
    dataset_id: int | None = None,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    group: Literal["running", "ended"] | None = None,
    for_auto_label: bool = False,
) -> RunPage:
    workspace_predicate = TrainingRun.workspace_id == current_workspace.id
    if for_auto_label:
        workspace_predicate &= auto_label_run_filter(current_user.id)
    page_query = select(TrainingRun, _latest_epoch()).options(
        load_only(
            TrainingRun.id, TrainingRun.created_by, TrainingRun.dataset_id, TrainingRun.dataset_name,
            TrainingRun.weights, TrainingRun.state, TrainingRun.epochs, TrainingRun.started_at,
            TrainingRun.finished_at, TrainingRun.artifacts_deleted_at, TrainingRun.class_map,
            TrainingRun.training_args, *([TrainingRun.out_dir] if for_auto_label else []),
        )
    ).where(workspace_predicate)
    active = TrainingRun.state.in_(ACTIVE_RUN_DELETE_STATES)
    count_query = select(func.count()).select_from(TrainingRun).where(workspace_predicate)
    if group is not None:
        page_query = page_query.where(active if group == "running" else ~active)
        count_query = count_query.add_columns(func.count().filter(active))
    if dataset_id is not None:
        await _training_dataset_or_404(session, dataset_id, current_workspace.id, current_user.id)
        predicate = TrainingRun.dataset_id == dataset_id
        page_query = page_query.where(predicate)
        count_query = count_query.where(predicate)
    rows = (
        await session.execute(
            page_query.order_by(
                TrainingRun.created_at.desc(),
                TrainingRun.id.desc(),
            )
            .offset(offset)
            .limit(limit)
        )
    ).all()
    items = [_summary(run, int(epoch), current_workspace.kind) for run, epoch in rows]
    if for_auto_label:
        root = request.app.state.settings.storage_dir
        available = await asyncio.to_thread(lambda: [_checkpoints(root, run) for run, _ in rows])
        for item, checkpoints in zip(items, available, strict=True):
            item.checkpoints = checkpoints
    if group is None:
        return RunPage(items=items, total=await session.scalar(count_query) or 0)
    total, running = (await session.execute(count_query)).one()
    matching = running if group == "running" else total - running
    return RunPage(items=items, total=matching, other_total=total - matching)


@router.get("/{run_id}", response_model=RunDetail)
async def get_run(
    run_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> RunDetail:
    run, epoch, image_counts = await _run_with_epoch(
        session,
        run_id,
        current_workspace.id,
    )
    return RunDetail(
        **_summary(run, epoch, current_workspace.kind).model_dump(),
        imgsz=run.imgsz,
        batch=run.batch,
        split_mode=run.split_mode,
        ratios=run.ratios,
        seed=run.seed,
        training_args=normalize_training_args(run.training_args),
        market_trial=bool((run.training_args or {}).get("_market_trial")),
        class_map=run.class_map,
        error=run.error,
        image_counts=image_counts,
    )


@router.get("/{run_id}/status", response_model=RunStatus)
async def get_run_status(
    run_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> RunStatus:
    # Polling does not need split sizes, which require counting all run images.
    row = (await session.execute(
        select(TrainingRun, _latest_epoch()).where(
            TrainingRun.id == run_id,
            TrainingRun.workspace_id == current_workspace.id,
        )
    )).one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail="학습 run을 찾을 수 없습니다.")
    run, epoch = row
    return RunStatus(
        **_summary(run, int(epoch), current_workspace.kind).model_dump(),
        market_trial=bool((run.training_args or {}).get("_market_trial")),
        class_map=run.class_map,
        split_mode=run.split_mode,
        error=run.error,
    )


@router.get("/{run_id}/metrics", response_model=list[MetricRow])
async def get_run_metrics(
    run_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
    from_epoch: Annotated[int | None, Query(ge=0)] = None,
) -> list[MetricRow]:
    await _owned_run_or_404(session, run_id, current_workspace.id)
    query = select(RunMetric).where(RunMetric.run_id == run_id)
    if from_epoch is not None:
        query = query.where(RunMetric.epoch >= from_epoch)
    metrics = (await session.scalars(query.order_by(RunMetric.epoch.asc()))).all()
    return [
        MetricRow(
            epoch=metric.epoch,
            box_loss=metric.box_loss,
            cls_loss=metric.cls_loss,
            dfl_loss=metric.dfl_loss,
            seg_loss=metric.seg_loss,
            mask_map50=metric.mask_map50,
            mask_map5095=metric.mask_map5095,
            map50=metric.map50,
            map5095=metric.map5095,
            lr=metric.lr,
        )
        for metric in metrics
    ]


@router.get("/{run_id}/log", response_class=Response)
async def get_run_log(
    run_id: int,
    request: Request,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
    tail: Annotated[int, Query(ge=1, le=5_000)] = 200,
    terminal: bool = False,
) -> Response:
    run = await _owned_run_or_404(session, run_id, current_workspace.id)
    await session.close()
    headers = {"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"} if terminal else None
    if run.artifacts_deleted_at is not None:
        return Response(content="", media_type="text/plain", headers=headers)
    try:
        run_dir = await asyncio.to_thread(
            contained_storage_path, request.app.state.settings.storage_dir, run.out_dir,
        )
    except (StorageBoundaryError, OSError, RuntimeError):
        return Response(content="", media_type="text/plain", headers=headers)
    if terminal:
        return StreamingResponse(
            _terminal_output(run_dir, tail, run.state in ACTIVE_RUN_DELETE_STATES),
            media_type="text/plain",
            headers=headers,
        )
    content = await asyncio.to_thread(_read_log_tail, run_dir, tail)
    return Response(content=content, media_type="text/plain")


@router.delete("/{run_id}/artifacts", status_code=204)
async def delete_run_artifacts(
    run_id: int,
    request: Request,
    session: Session,
    current_workspace: LockedOwnerWorkspaceDep,
) -> Response:
    run = await _owned_run_or_404(
        session,
        run_id,
        current_workspace.id,
        for_update=True,
    )
    if run.state in {"running", "canceling"}:
        raise HTTPException(
            status_code=409,
            detail=ACTIVE_ARTIFACT_DELETE_DETAIL,
        )
    if run.artifacts_deleted_at is not None:
        return Response(status_code=204)

    artifact_bytes = await run_accounted_bytes(request.app.state.settings.storage_dir, run)
    staged = await stage_run_artifacts_async(request.app.state.settings.storage_dir, run.out_dir, session)
    async with commit_deletions(session, [staged]):
        await mark_artifacts_deleted(session, run, datetime.now(timezone.utc))
        if artifact_bytes:
            await decrease_bytes_used(session, run.workspace_id, artifact_bytes)
    return Response(status_code=204)


@router.delete("/{run_id}", status_code=204)
async def delete_run(
    run_id: int,
    request: Request,
    session: Session,
    current_workspace: LockedOwnerWorkspaceDep,
    confirm: Annotated[bool, Query()] = False,
) -> Response:
    run = await _owned_run_or_404(
        session,
        run_id,
        current_workspace.id,
        for_update=True,
    )
    if run.state in ACTIVE_RUN_DELETE_STATES:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "run-active",
                "message": (
                    "대기 중이거나 진행 중인 학습 run은 삭제할 수 없습니다. "
                    "학습이 끝난 뒤 다시 시도하세요."
                ),
                "run": {"id": run.id, "state": run.state},
            },
        )
    if not confirm:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "run-delete-confirmation-required",
                "requires_confirmation": True,
                "warning": (
                    "run 기록과 산출물이 삭제되며 되돌릴 수 없습니다."
                ),
                "run": {
                    "id": run.id,
                    "dataset_name": run.dataset_name,
                },
            },
        )

    artifact_bytes = await run_accounted_bytes(request.app.state.settings.storage_dir, run)
    workspace_id = run.workspace_id
    staged = await stage_training_run_deletion_async(request.app.state.settings.storage_dir, run.out_dir, session)
    async with commit_deletions(session, [staged]):
        await session.delete(run)
        if artifact_bytes:
            await decrease_bytes_used(session, workspace_id, artifact_bytes)
    return Response(status_code=204)


@router.get("/{run_id}/artifacts/", include_in_schema=False)
async def reject_artifact_directory_download(run_id: int) -> None:
    # Keep the pre-existing download contract: the directory itself is never
    # downloadable, even though DELETE now exists at the slashless path.
    raise HTTPException(status_code=404, detail="산출물을 찾을 수 없습니다.")


@router.get("/{run_id}/inference-images", response_model=InferenceImagePage)
async def list_run_inference_images(
    run_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
    request: Request,
    cursor: Annotated[int | None, Query(ge=1)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 48,
    offset: Annotated[int, Query(ge=0, le=2**31 - 1)] = 0,
) -> InferenceImagePage:
    run = await _owned_run_or_404(session, run_id, current_workspace.id)
    _ensure_run_can_infer(run)
    if cursor is not None and offset:
        raise HTTPException(status_code=422, detail="cursor와 offset은 함께 사용할 수 없습니다.")
    split = _inference_split(run)

    listed = [RunImage.run_id == run_id, RunImage.split == split]
    if await asyncio.to_thread(_inference_archive, request.app.state.settings.storage_dir, run) is None:
        # Older runs read the dataset's files: a deleted image cannot be shown.
        listed.append(RunImage.image_id.is_not(None))
    filters = [*listed, RunImage.id > cursor] if cursor is not None else listed
    rows = (
        await session.execute(
            select(RunImage.id, RunImage.image_id, RunImage.filename)
            .where(*filters)
            .order_by(RunImage.id.asc())
            .offset(offset)
            .limit(limit + 1)
        )
    ).all()
    total = None
    if cursor is None:
        total = await session.scalar(
            select(func.count(RunImage.id)).where(*listed)
        )
    visible_rows = rows[:limit]
    return InferenceImagePage(
        split=split,
        items=[
            InferenceImageRow(
                id=run_image.id,
                image_id=run_image.image_id,
                filename=run_image.filename,
            )
            for run_image in visible_rows
        ],
        next_cursor=(
            visible_rows[-1].id if len(rows) > limit else None
        ),
        total=(total or 0) if cursor is None else None,
    )


@router.get("/{run_id}/inference-images/{run_image_id}/thumb")
async def get_run_inference_thumbnail(
    run_id: int,
    run_image_id: int,
    request: Request,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> FileResponse:
    run = await _owned_run_or_404(session, run_id, current_workspace.id)
    _ensure_run_can_infer(run)
    fallback = await _inference_source(session, run, run_image_id, thumbnail=True)
    path = await asyncio.to_thread(
        _inference_path, request.app.state.settings.storage_dir, run, f"{run_image_id}.thumb", fallback,
    )
    if path is None:
        raise HTTPException(status_code=404, detail="이미지를 찾을 수 없습니다.")
    return FileResponse(
        path,
        media_type="image/jpeg",
        headers={"Cache-Control": THUMB_CACHE_CONTROL},
    )


def _render_batch(
    storage_dir: Path, run: TrainingRun, sources: dict[int, str | None],
    selected: int | None, allow_gpu: bool,
) -> Response:
    paths = {}
    for key, fallback in sources.items():
        path = _inference_path(storage_dir, run, str(key), fallback)
        if path is not None:
            paths[key] = path
    if (selected or next(iter(sources))) not in paths:
        raise HTTPException(status_code=410, detail="원본 데이터셋 이미지가 삭제되었습니다.")
    best = _artifact_file_or_404(storage_dir, run, "best.pt")
    images = render_prediction_batch(best, paths, run.imgsz, selected, allow_gpu)
    return image_parts(images, selected)


def image_parts(images: dict[int, bytes], selected: int | None) -> Response:
    # Native Response.formData() keeps the binary images out of JSON/base64.
    boundary = secrets.token_hex(24)
    parts = []
    for key, data in images.items():
        mime = "image/png" if key == selected else "image/jpeg"
        parts.extend([
            (f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"; filename="{key}"\r\n'
             f'Content-Type: {mime}\r\n\r\n').encode(),
            data, b"\r\n",
        ])
    parts.append(f"--{boundary}--\r\n".encode())
    return Response(
        content=b"".join(parts), media_type=f"multipart/form-data; boundary={boundary}",
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.post("/{run_id}/inference-batch")
async def infer_run_batch(
    run_id: int, batch: InferenceBatch, request: Request,
    session: Session, current_workspace: EditorWorkspaceDep,
) -> Response:
    run = await _owned_run_or_404(session, run_id, current_workspace.id)
    _ensure_run_can_infer(run)
    if len(set(batch.ids)) != len(batch.ids) or (
        batch.selected is not None and batch.selected not in batch.ids
    ):
        raise HTTPException(status_code=422, detail="추론 이미지 선택을 확인해 주세요.")
    sources = await _inference_sources(session, run, batch.ids, thumbnail=False)
    # The accelerator is shared across workspaces.
    training = await session.scalar(
        select(TrainingRun.id).where(TrainingRun.state.in_(ACTIVE_RUN_DELETE_STATES)).limit(1)
    )
    await session.close()
    try:
        return await asyncio.get_running_loop().run_in_executor(
            request.app.state.inference_executor, _render_batch,
            request.app.state.settings.storage_dir, run, sources, batch.selected, training is None,
        )
    except HTTPException:
        raise
    except Exception as error:
        logger.exception("run %s batch inference failed", run_id)
        raise HTTPException(status_code=500, detail="추론 중 오류가 발생했습니다.") from error


@router.post(
    "/{run_id}/inference-images/{run_image_id}",
    response_class=Response,
)
async def infer_run_image(
    run_id: int,
    run_image_id: int,
    request: Request,
    session: Session,
    current_workspace: EditorWorkspaceDep,
) -> Response:
    run = await _owned_run_or_404(session, run_id, current_workspace.id)
    _ensure_run_can_infer(run)
    fallback = await _inference_source(session, run, run_image_id, thumbnail=False)
    try:
        rendered = await asyncio.get_running_loop().run_in_executor(
            request.app.state.inference_executor, _render_inference,
            request.app.state.settings.storage_dir, run, run_image_id, fallback,
        )
    except HTTPException:
        raise
    except Exception as error:
        logger.exception(
            "run %s image %s inference failed",
            run_id,
            run_image_id,
        )
        raise HTTPException(
            status_code=500,
            detail="추론 중 오류가 발생했습니다.",
        ) from error
    return Response(
        content=rendered,
        media_type="image/png",
        headers={
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/{run_id}/artifacts/{name}", response_class=FileResponse)
async def download_run_artifact(
    run_id: int,
    name: str,
    request: Request,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> FileResponse:
    if name not in ARTIFACT_NAMES:
        raise HTTPException(status_code=404, detail="산출물을 찾을 수 없습니다.")
    run = await _owned_run_or_404(session, run_id, current_workspace.id)

    if (run.training_args or {}).get("_market_trial"):
        raise HTTPException(403, "구매 전 테스트의 산출물은 다운로드할 수 없습니다.")
    if run.artifacts_deleted_at is not None:
        raise HTTPException(status_code=410, detail="산출물이 삭제되었습니다.")

    await session.close()
    resolved_candidate = await asyncio.to_thread(
        _artifact_file_or_404,
        request.app.state.settings.storage_dir,
        run,
        name,
    )
    return FileResponse(
        resolved_candidate,
        filename=name,
        media_type="application/octet-stream",
    )

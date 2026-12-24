"""Workspace-scoped WebGPU inference checkpoints and manual review."""

import asyncio
import logging
from functools import lru_cache
from importlib.util import find_spec
from pathlib import Path
from typing import Annotated, Literal

import yaml
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import func, insert, literal, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.deps import EditorWorkspaceDep, CurrentUserDep, LockedOwnerWorkspaceDep, lock_actor_workspace
from app.inference.models_dir import PRESET_MODELS
from app.models import (
    AutoLabelFrame, AutoLabelJob, Dataset, DatasetMergeSource, Image, Project, ProjectClass, TrainingRun, Workspace,
)
from app.routers.runs import _artifact_file_or_404, auto_label_run_filter
from app.services.assignments import image_order
from app.services.auto_label_embeddings import embeddings
from app.services.auto_label_names import resolve_classes
from app.services.auto_label_results import complete_auto_label, review_catalog
from app.services.auto_label_weights import (
    CHUNK_BYTES, MAX_BYTES, cancel_part, part_path, prepare_weights, upload_part, weight_dir, weight_info,
)

Session = Annotated[AsyncSession, Depends(get_session)]
Id = Annotated[int, Field(gt=0, le=2**31 - 1)]
Threshold = Annotated[float, Field(ge=0.1, le=1)]
WeightFormat = Annotated[Literal["pt", "onnx"], Query(alias="format")]
PartId = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
FileSize = Annotated[int, Field(gt=0, le=MAX_BYTES)]
MODEL_DIR = Path(__file__).resolve().parents[2] / "webgpu_models"
MODEL = "yolo26x.onnx"
WORLD = "objects-v1.onnx"
TEXT = "text-v1.pt"
_encoder_lock = asyncio.Lock()
CHANGED = "다른 화면에서 검수 내용이 변경됐습니다. 새로고침해 주세요."


async def require_storage(session: Session, workspace: EditorWorkspaceDep) -> None:
    if not await session.scalar(select(func.to_regclass("auto_label_jobs").is_not(None))):
        raise HTTPException(503, "오토 라벨링 저장소가 준비되지 않았습니다.")


router = APIRouter(prefix="/api/auto-labeling", tags=["auto-labeling"],
                   dependencies=[Depends(require_storage)])


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class JobInput(Input):
    dataset_ids: list[Id] = Field(min_length=1, max_length=200)
    threshold: Threshold


class RunInput(JobInput):
    run_id: Id
    checkpoint: Literal["best.pt", "last.pt"]


class Start(JobInput):
    model: str = MODEL
    class_names: list[Annotated[str, Field(max_length=64)]] | None = Field(default=None, min_length=1, max_length=100)
    model_class_ids: list[Annotated[int, Field(ge=0)]] | None = Field(default=None, min_length=1, max_length=80)

    @model_validator(mode="before")
    @classmethod
    def accept_single_class(cls, data):
        if isinstance(data, dict) and "model_class_id" in data and "model_class_ids" not in data:
            data = data.copy()
            data["model_class_ids"] = [data.pop("model_class_id")]
        return data


class Box(Input):
    cx: float = Field(ge=0, le=1)
    cy: float = Field(ge=0, le=1)
    w: float = Field(gt=0, le=1)
    h: float = Field(gt=0, le=1)

    @model_validator(mode="after")
    def inside_image(self):
        if any(size / 2 > min(center, 1 - center) + 1e-7
               for center, size in ((self.cx, self.w), (self.cy, self.h))):
            raise ValueError("box extends beyond image")
        return self


class Detection(Box):
    class_id: int | None = Field(default=None, ge=0)
    confidence: Threshold


class ReviewBox(Box):
    name: str = Field(min_length=1, max_length=255)
    confidence: Threshold | None = None


class Edit(Input):
    position: int = Field(ge=0)
    boxes: list[ReviewBox] | None = Field(max_length=1000)


class Prediction(Input):
    image_id: Id
    boxes: list[Detection] = Field(max_length=300)


class Batch(Input):
    start: int = Field(ge=0)
    items: list[Prediction] = Field(min_length=1, max_length=8)


class Vote(Input):
    position: int = Field(ge=0)
    decision: Literal["pass", "fail"] | None
    threshold: Threshold | None

    @model_validator(mode="after")
    def require_threshold(self):
        if (self.decision is None) != (self.threshold is None):
            raise ValueError("a decision requires the reviewed threshold")
        return self


class Revision(Input):
    version: int = Field(ge=0)


class Review(Revision):
    cursor: int = Field(ge=0)
    threshold: Threshold
    vote: Vote | None = None
    edit: Edit | None = None


def _models() -> list[str]:
    names = [Path(weight).with_suffix(".onnx").name for weight in PRESET_MODELS]
    return [name for name in [*names, WORLD] if (MODEL_DIR / name).is_file()]


@lru_cache
def _classes() -> list[str]:
    # Read the preset catalog without initializing Torch in the API process.
    config = Path(find_spec("ultralytics").origin).parent / "cfg/datasets/coco.yaml"
    names = yaml.safe_load(config.read_text())["names"]
    return [names[i] for i in range(len(names))]


@router.get("/options")
async def options():
    available = find_spec("onnx") is not None
    return {"models": [MODEL] if MODEL in _models() else [], "classes": _classes(),
            "upload_formats": ["pt", "onnx"] if available else [], "weight_chunk_bytes": CHUNK_BYTES,
            "weight_error": None if available else "서버에 ONNX 변환 패키지가 설치되지 않았습니다. 관리자에게 문의해 주세요."}


@router.get("/models/{name}")
async def model(name: str):
    if name not in _models():
        raise HTTPException(404, "모델을 찾을 수 없습니다.")
    return FileResponse(MODEL_DIR / name, media_type="application/octet-stream",
                        headers={"Cache-Control": "private, max-age=86400",
                                 "Vary": "Authorization, X-Workspace-Id"})


@router.post("", status_code=201)
async def start(body: Start, session: Session, workspace: EditorWorkspaceDep, user: CurrentUserDep):
    if body.model != MODEL:
        raise HTTPException(422, "사용할 수 없는 모델입니다.")
    ids = body.model_class_ids
    classes = _classes()
    if body.class_names is not None and ids is None:
        try:
            selected = resolve_classes(body.class_names, classes)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    elif ids and body.class_names is None:
        if len(set(ids)) != len(ids) or max(ids) >= len(classes):
            raise HTTPException(422, "탐지할 클래스를 중복 없이 선택해 주세요.")
        selected = [{"class_id": i, "name": classes[i]} for i in ids]
    else:
        raise HTTPException(422, "탐지할 객체 이름을 입력해 주세요.")
    available = _models()
    if any("prompt" not in item for item in selected) and MODEL not in available:
        raise HTTPException(422, "사용할 수 없는 모델입니다.")
    if any("prompt" in item for item in selected) and (WORLD not in available or not (MODEL_DIR / TEXT).is_file()):
        raise HTTPException(503, "사용자 지정 객체 탐지를 준비 중입니다. 잠시 후 다시 시도해 주세요.")
    return await _create_jobs(body, session, workspace, user, MODEL, selected)


def _eligible_run(workspace_id: int, user_id: int, run_id: int):
    return select(TrainingRun).where(
        TrainingRun.workspace_id == workspace_id, TrainingRun.id == run_id, auto_label_run_filter(user_id),
    )


@router.post("/weights/run", status_code=201)
async def start_run(body: RunInput, request: Request, session: Session, workspace: EditorWorkspaceDep,
                    user: CurrentUserDep):
    run = await session.scalar(_eligible_run(workspace.id, user.id, body.run_id))
    if run is None:
        raise HTTPException(404, "사용할 수 있는 학습 가중치를 찾을 수 없습니다.")
    artifact = _artifact_file_or_404(request.app.state.settings.storage_dir, run, body.checkpoint)
    source = f"run{run.id}-{artifact.stem}"
    return await _start_weights(body, request, session, workspace, user, source, artifact)


@router.put("/weights/parts/{upload_id}", status_code=204)
async def put_weight_part(upload_id: PartId, size: FileSize, offset: Annotated[int, Query(ge=0, lt=MAX_BYTES)],
                          file_format: WeightFormat, request: Request, session: Session,
                          workspace: EditorWorkspaceDep, user: CurrentUserDep):
    path = part_path(request.app.state.settings.storage_dir, workspace.id, user.id, upload_id, size, file_format)
    await session.commit()
    await upload_part(request, path, offset, size)
    return Response(status_code=204)


@router.delete("/weights/parts/{upload_id}", status_code=204)
async def cancel_weight_part(upload_id: PartId, size: FileSize, file_format: WeightFormat, request: Request,
                             workspace: EditorWorkspaceDep, user: CurrentUserDep):
    path = part_path(request.app.state.settings.storage_dir, workspace.id, user.id, upload_id, size, file_format)
    await run_in_threadpool(cancel_part, path)
    return Response(status_code=204)


@router.post("/weights/upload", status_code=201)
async def start_upload(request: Request, session: Session, workspace: EditorWorkspaceDep, user: CurrentUserDep,
                       dataset_ids: Annotated[list[Id], Query(min_length=1, max_length=200)],
                       threshold: Threshold, file_format: WeightFormat, upload_id: PartId | None = None,
                       size: FileSize | None = None):
    # Stream only the file body. No client-supplied filename is ever used as a path.
    body = JobInput(dataset_ids=dataset_ids, threshold=threshold)
    part = None
    if upload_id is not None or size is not None:
        if not upload_id or not size:
            raise HTTPException(422, "가중치 업로드 정보를 확인해 주세요.")
        root = request.app.state.settings.storage_dir
        part = (part_path(root, workspace.id, user.id, upload_id, size, file_format), size)
    return await _start_weights(body, request, session, workspace, user, file_format, part=part)


async def _start_weights(body, request, session, workspace, user, source, artifact=None, part=None):
    # Reject invalid targets before doing CPU work. Release the read transaction
    # during upload/export, then recheck access and lock the datasets at creation.
    targets = await session.scalar(select(func.count()).select_from(_targets(body, workspace.id).subquery()))
    if targets != len(body.dataset_ids):
        raise HTTPException(404, "박스 프로젝트의 원본 데이터셋을 찾을 수 없습니다.")
    await session.commit()
    path, names = await prepare_weights(request, source, artifact, part)
    try:
        await session.scalar(select(Workspace.id).where(Workspace.id == workspace.id).with_for_update())
        await lock_actor_workspace(session, workspace.id, user.id, "editor")
        if isinstance(body, RunInput) and not await session.scalar(
            _eligible_run(workspace.id, user.id, body.run_id)
        ):
            raise HTTPException(404, "사용할 수 있는 학습 가중치를 찾을 수 없습니다.")
        models = await session.scalars(select(AutoLabelJob.model).join(Dataset).where(
            Dataset.workspace_id == workspace.id, AutoLabelJob.status != "ready",
        ).distinct())
        if sum(weight_info(model) is not None for model in models) >= 8:
            raise HTTPException(409, "대기 중인 가중치가 8개입니다. 기존 추론을 먼저 완료해 주세요.")
        selected = [{"class_id": i, "name": name} for i, name in enumerate(names)]
        return await _create_jobs(body, session, workspace, user, path.name, selected)
    except BaseException:
        path.unlink(missing_ok=True)
        raise


def _targets(body: JobInput, workspace_id: int):
    if len(set(body.dataset_ids)) != len(body.dataset_ids):
        raise HTTPException(422, "같은 데이터셋을 두 번 선택할 수 없습니다.")
    return select(Dataset).join(Project).where(
        Dataset.id.in_(body.dataset_ids), Dataset.workspace_id == workspace_id,
        Dataset.is_placeholder.is_(False), Project.archived_at.is_(None),
        Project.workspace_id == workspace_id, Project.label_type == "bbox",
    )


async def _create_jobs(body: JobInput, session: AsyncSession, workspace, user, model: str, selected: list[dict]):
    query = _targets(body, workspace.id).order_by(Dataset.id).with_for_update(of=Dataset)
    sources = (await session.scalars(query)).all()
    if len(sources) != len(body.dataset_ids):
        raise HTTPException(404, "박스 프로젝트의 원본 데이터셋을 찾을 수 없습니다.")
    if any(row.status != "ready" or row.image_count < 1 or len(row.name) > 250 for row in sources):
        raise HTTPException(409, "이미지가 있고 이름이 250자 이하인 준비된 데이터셋을 선택해 주세요.")
    if await session.scalar(select(DatasetMergeSource.merged_dataset_id).where(
        DatasetMergeSource.merged_dataset_id.in_(body.dataset_ids),
        DatasetMergeSource.source_dataset_id.in_(body.dataset_ids),
    )):
        raise HTTPException(409, "병합 데이터셋과 해당 원본은 함께 선택할 수 없습니다.")
    if await session.scalar(select(AutoLabelJob.id).where(AutoLabelJob.dataset_id.in_(body.dataset_ids))):
        raise HTTPException(409, "이미 오토 라벨링 중인 데이터셋이 있습니다. 검수를 이어서 진행해 주세요.")
    names = [f"{row.name}_{suffix}" for row in sources for suffix in ("pass", "fail")]
    if await session.scalar(select(Dataset.id).where(
        Dataset.workspace_id == workspace.id, Dataset.name.in_(names),
    )):
        raise HTTPException(409, "같은 이름의 결과 데이터셋이 있습니다. 이름을 먼저 변경해 주세요.")

    jobs = {source.id: AutoLabelJob(
        dataset_id=source.id, created_by=user.id, total=source.image_count,
        model=model, model_classes=selected, model_class_id=selected[0]["class_id"],
        class_name=selected[0]["name"], threshold=body.threshold,
    ) for source in sources}
    session.add_all(jobs.values())
    await session.flush()
    for job in jobs.values():
        result = await session.execute(insert(AutoLabelFrame.__table__).from_select(
            ["job_id", "position", "image_id"],
            select(literal(job.id), func.row_number().over(order_by=image_order()) - 1,
                   Image.id).where(Image.dataset_id == job.dataset_id),
        ))
        if result.rowcount != job.total:
            raise HTTPException(409, "원본 이미지 수가 변경됐습니다. 다시 시도해 주세요.")
    await session.commit()
    return {"ids": [jobs[key].id for key in body.dataset_ids]}


def _jobs(workspace_id: int):
    thumb = select(AutoLabelFrame.image_id).where(
        AutoLabelFrame.job_id == AutoLabelJob.id, AutoLabelFrame.position == 0,
    ).scalar_subquery()
    return select(AutoLabelJob, Dataset.name, Dataset.project_id, thumb).join(
        Dataset, Dataset.id == AutoLabelJob.dataset_id,
    ).join(Project, Project.id == Dataset.project_id).where(
        Dataset.workspace_id == workspace_id, Dataset.is_placeholder.is_(False),
        Project.workspace_id == workspace_id,
    )


async def _project_classes(session: AsyncSession, project_id: int) -> list[str]:
    return list(await session.scalars(select(ProjectClass.name).where(
        ProjectClass.project_id == project_id, ProjectClass.upload_dataset_id.is_(None),
    ).order_by(ProjectClass.class_id)))


def _summary(job, name, project_id, thumbnail):
    return dict(id=job.id, dataset_id=job.dataset_id, dataset_name=name, project_id=project_id,
                thumbnail_image_id=thumbnail, status=job.status, model=job.model,
                model_class_id=job.model_class_id, class_name=job.class_name,
                model_classes=job.selected_classes, weight_source=weight_info(job.model),
                threshold=job.threshold, total=job.total, processed=job.processed, reviewed=job.reviewed,
                cursor=job.cursor, version=job.version, updated_at=job.updated_at)


async def _get(session: AsyncSession, workspace_id: int, review_id: int, *, lock=False):
    query = _jobs(workspace_id).where(AutoLabelJob.id == review_id)
    if lock:
        query = query.with_for_update(of=AutoLabelJob)
    row = (await session.execute(query)).one_or_none()
    if row is None:
        raise HTTPException(404, "오토 라벨링 검수를 찾을 수 없습니다.")
    return row


@router.get("")
async def listing(session: Session, workspace: EditorWorkspaceDep):
    rows = await session.execute(_jobs(workspace.id).order_by(AutoLabelJob.updated_at.desc()))
    return {"items": [_summary(*row) for row in rows]}


@router.get("/{review_id}")
async def detail(review_id: Id, session: Session, workspace: EditorWorkspaceDep):
    row = await _get(session, workspace.id, review_id)
    frames = (await session.execute(select(
        AutoLabelFrame.image_id, Image.filename, Image.width, Image.height,
        AutoLabelFrame.decision, AutoLabelFrame.threshold,
    ).join(Image).where(AutoLabelFrame.job_id == review_id, Image.dataset_id == row[0].dataset_id)
        .order_by(AutoLabelFrame.position))).mappings().all()
    if len(frames) != row[0].total:
        raise HTTPException(409, "원본 이미지 구성이 변경됐습니다.")
    return {**_summary(*row), "frames": frames, **await review_catalog(session, row.project_id, row[0])}


@router.get("/{review_id}/weights")
async def download_weight(review_id: Id, request: Request, session: Session, workspace: EditorWorkspaceDep):
    job = (await _get(session, workspace.id, review_id))[0]
    if job.status == "ready" or not weight_info(job.model):
        raise HTTPException(404, "추론 가중치를 찾을 수 없습니다.")
    path = weight_dir(request.app.state.settings.storage_dir) / job.model
    if path.is_symlink() or not path.is_file():
        raise HTTPException(410, "임시 가중치가 없습니다. 작업을 삭제하고 다시 시작해 주세요.")
    return FileResponse(path, media_type="application/octet-stream", headers={"Cache-Control": "private, no-store"})


@router.get("/{review_id}/embeddings")
async def class_embeddings(review_id: Id, session: Session, workspace: EditorWorkspaceDep):
    job = (await _get(session, workspace.id, review_id))[0]
    prompts = tuple(item["prompt"] for item in job.selected_classes if "prompt" in item)
    if not prompts:
        return {"items": []}
    try:
        async with _encoder_lock:
            return {"items": await run_in_threadpool(embeddings, MODEL_DIR / TEXT, prompts)}
    except (OSError, RuntimeError, ValueError, KeyError) as exc:
        logging.getLogger(__name__).exception("Could not encode classes for review %s", review_id)
        raise HTTPException(503, "객체 이름을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.") from exc


@router.post("/{review_id}/detections", status_code=204)
async def save_batch(review_id: Id, body: Batch, session: Session, workspace: EditorWorkspaceDep):
    job = (await _get(session, workspace.id, review_id, lock=True))[0]
    end = body.start + len(body.items)
    if body.start != job.processed or end > job.total:
        raise HTTPException(409, CHANGED)
    frames = (await session.scalars(select(AutoLabelFrame).where(
        AutoLabelFrame.job_id == review_id, AutoLabelFrame.position.between(body.start, end - 1),
    ).order_by(AutoLabelFrame.position))).all()
    if [frame.image_id for frame in frames] != [item.image_id for item in body.items]:
        raise HTTPException(409, CHANGED)
    allowed = {entry["class_id"] for entry in job.selected_classes}
    if len(allowed) == 1:
        allowed.add(None)  # Older clients omitted class IDs for single-class jobs.
    if any(box.class_id not in allowed for item in body.items for box in item.boxes):
        raise HTTPException(422, "선택한 클래스의 탐지 결과만 저장할 수 있습니다.")
    for frame, item in zip(frames, body.items):
        frame.boxes = [box.model_dump(exclude_none=True) for box in item.boxes]
    job.processed = end
    job.status = "ready" if end == job.total else "running"
    await session.commit()
    return Response(status_code=204)


@router.get("/{review_id}/boxes")
async def boxes(review_id: Id, session: Session, workspace: EditorWorkspaceDep,
                start: int = Query(ge=0, le=2**31 - 1)):
    job = (await _get(session, workspace.id, review_id))[0]
    if job.status != "ready":
        raise HTTPException(409, "추론이 끝나지 않았습니다.")
    frames = (await session.execute(select(AutoLabelFrame.boxes, AutoLabelFrame.review_boxes).where(
        AutoLabelFrame.job_id == review_id, AutoLabelFrame.position >= start,
    ).order_by(AutoLabelFrame.position).limit(32))).all()
    return {"items": [row.boxes for row in frames], "edits": [row.review_boxes for row in frames]}


async def _review_boxes(session: AsyncSession, project_id: int, job: AutoLabelJob,
                        frame: AutoLabelFrame, edit: Edit) -> list[dict] | None:
    if edit.boxes is None:
        return None
    model_ids = {entry["name"]: entry["class_id"] for entry in job.selected_classes}
    extra = {box.name for box in edit.boxes} - model_ids.keys()
    if extra and not extra.issubset(await _project_classes(session, project_id)):
        raise HTTPException(422, "탐지할 때 선택한 클래스나 프로젝트에 등록된 클래스를 사용해 주세요.")
    # Each confidence must correspond to one unchanged prediction, including legacy single-class boxes.
    originals = [{"class_id": job.model_class_id} | box for box in frame.boxes]
    for box in edit.boxes:
        if box.confidence is not None:
            original = box.model_dump(exclude={"name"})
            original["class_id"] = model_ids.get(box.name)
            try:
                originals.remove(original)
            except ValueError:
                raise HTTPException(422, "수정한 박스에는 신뢰도를 지정할 수 없습니다.") from None
    return [box.model_dump(exclude_none=True) for box in edit.boxes]


@router.patch("/{review_id}")
async def save_review(review_id: Id, body: Review, session: Session, workspace: EditorWorkspaceDep):
    job, _, project_id, _ = await _get(session, workspace.id, review_id, lock=True)
    if job.version != body.version or job.status != "ready":
        raise HTTPException(409, CHANGED)
    if (body.cursor >= job.total or (body.vote and body.vote.position >= job.total)
            or (body.edit and body.edit.position != job.cursor)):
        raise HTTPException(422, "이미지 위치가 올바르지 않습니다.")
    if edit := body.edit:
        frame = await session.get(AutoLabelFrame, (job.id, edit.position))
        if frame is None or frame.boxes is None:
            raise HTTPException(409, CHANGED)
        frame.review_boxes = await _review_boxes(session, project_id, job, frame, edit)
        if frame.decision is not None:
            frame.decision = frame.threshold = None
            job.reviewed -= 1
    if vote := body.vote:
        frame = await session.get(AutoLabelFrame, (job.id, vote.position))
        if frame is None:
            raise HTTPException(409, CHANGED)
        if vote.decision == "pass" and frame.review_boxes is not None:
            raise HTTPException(422, "PASS로 판정하려면 AI 원본 박스를 복원해 주세요.")
        job.reviewed += int(vote.decision is not None) - int(frame.decision is not None)
        frame.decision, frame.threshold = vote.decision, vote.threshold
    job.cursor, job.threshold = body.cursor, body.threshold
    job.version += 1
    await session.flush()
    await session.refresh(job, ["updated_at"])
    await session.commit()
    return {"version": job.version, "updated_at": job.updated_at}


@router.delete("/{review_id}", status_code=204)
async def discard(review_id: Id, session: Session, workspace: LockedOwnerWorkspaceDep,
                  version: int = Query(ge=0)):
    job = (await _get(session, workspace.id, review_id, lock=True))[0]
    if job.version != version:
        raise HTTPException(409, CHANGED)
    await session.delete(job)
    await session.commit()
    return Response(status_code=204)


@router.post("/{review_id}/complete")
async def complete(review_id: Id, body: Revision, request: Request, session: Session,
                   workspace: EditorWorkspaceDep, user: CurrentUserDep):
    passed, failed = await complete_auto_label(
        session, request.app.state.settings, workspace=workspace, user_id=user.id,
        job_id=review_id, version=body.version,
    )
    return {"pass_id": passed.id, "fail_id": failed.id}

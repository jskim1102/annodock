"""Private buyer inputs for a published listing. Never serve the listing's files."""
import asyncio
import shutil
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.deps import CurrentUserDep, EditorWorkspaceDep
from app.models import Dataset, Image, MarketListing, TrainingRun
from app.routers import runs
from app.services import trial_uploads
from app.services.inference import InferenceImageError
from app.services.market_training import Trial, config_for
from app.services.quota import quota_status
from app.services.storage import StorageBoundaryError, contained_storage_path, finish_file_write
from app.services.training import TrainingRequestError, start_training

router = APIRouter(prefix="/api/market/listings/{listing_id}/trial", tags=["market-trials"])
Session = Annotated[AsyncSession, Depends(get_session)]


async def _listing(listing_id: int, session: Session):
    if not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "공개된 상품을 찾을 수 없습니다.")
    listing = await session.scalar(
        select(MarketListing).join(Dataset, Dataset.id == MarketListing.dataset_id)
        .where(MarketListing.id == listing_id, MarketListing.status == "published",
               Dataset.status == "ready", Dataset.is_placeholder.is_(False))
    )
    if listing is None:
        raise HTTPException(404, "공개된 상품을 찾을 수 없습니다.")
    return listing


Listing = Annotated[MarketListing, Depends(_listing)]


async def _checkpoint(session, listing, root):
    if listing.test_run_id is None:
        state = "failed" if listing.test_state == "submitted" else listing.test_state
        return state or "unprepared", None, None
    run = await session.scalar(
        select(TrainingRun).join(Dataset, Dataset.id == TrainingRun.dataset_id)
        .where(TrainingRun.id == listing.test_run_id, TrainingRun.dataset_id == listing.dataset_id,
               TrainingRun.workspace_id == Dataset.workspace_id)
    )
    if not run or run.artifacts_deleted_at or run.state in ("failed", "canceled", "canceling"):
        return "failed", None, None
    if run.state != "done":
        return "running", None, None
    try:
        path = await asyncio.to_thread(runs._artifact_file_or_404, root, run, "best.pt")
    except HTTPException:
        return "failed", None, None
    return "ready", path, run.imgsz


@router.get("")
async def status(listing: Listing, request: Request, session: Session, workspace: EditorWorkspaceDep):
    state, _, _ = await _checkpoint(session, listing, request.app.state.settings.storage_dir)
    return {"state": state, "title": listing.title, "label_type": listing.label_type}


class FileEntry(BaseModel):
    name: str = Field(min_length=1, max_length=1024)
    size: int = Field(ge=0)


class Upload(BaseModel):
    files: list[FileEntry] = Field(min_length=1)
    images_only: bool = False


@router.post("/uploads")
async def begin(body: Upload, listing: Listing, request: Request, session: Session,
                workspace: EditorWorkspaceDep, user: CurrentUserDep):
    settings = request.app.state.settings
    quota = await quota_status(session, workspace.id, settings=settings, required_bytes=0)
    return await asyncio.to_thread(trial_uploads.begin, settings, workspace.id, user.id,
                                   listing.id, body.files, quota.remaining_bytes, body.images_only)


@router.put("/uploads/{token}")
async def append(token: UUID, listing: Listing, request: Request, session: Session,
                 workspace: EditorWorkspaceDep, user: CurrentUserDep, offset: int = Query(ge=0)):
    settings = request.app.state.settings
    folder = trial_uploads.directory(settings, workspace.id, user.id, listing.id, token)
    await session.close()
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > 4 * 1024**2:
            raise HTTPException(413, "전송 단위가 너무 큽니다.")
        data.extend(chunk)
    await finish_file_write(asyncio.to_thread(trial_uploads.append, folder, offset, data, settings))
    return {"received": offset + len(data)}


@router.delete("/uploads/{token}", status_code=204)
async def discard(token: UUID, listing_id: int, request: Request, workspace: EditorWorkspaceDep, user: CurrentUserDep):
    folder = trial_uploads.directory(request.app.state.settings, workspace.id, user.id, listing_id, token)
    await asyncio.to_thread(shutil.rmtree, folder, ignore_errors=True)
    return Response(status_code=204)


async def _buyer(session, listing, workspace, user, settings, dataset_id, token):
    if (dataset_id is None) == (token is None):
        raise HTTPException(422, "프로젝트 데이터셋 또는 임시 업로드 하나를 선택해 주세요.")
    if token:
        folder = trial_uploads.directory(settings, workspace.id, user.id, listing.id, token)
        return await asyncio.to_thread(trial_uploads.read_items, folder)
    if not 0 < dataset_id <= 2**31 - 1 or not await session.scalar(select(Dataset.id).where(
        Dataset.id == dataset_id, Dataset.workspace_id == workspace.id,
        Dataset.is_placeholder.is_(False), Dataset.status == "ready",
        ~Dataset.id.in_(select(MarketListing.dataset_id)),
    )):
        raise HTTPException(404, "선택한 데이터셋을 찾을 수 없습니다.")
    return None


@router.get("/images")
async def images(listing: Listing, request: Request, session: Session, workspace: EditorWorkspaceDep,
                 user: CurrentUserDep, dataset_id: int | None = None, token: UUID | None = None,
                 offset: int = Query(0, ge=0, le=2**31 - 1), limit: int = Query(16, ge=1, le=100)):
    items = await _buyer(session, listing, workspace, user, request.app.state.settings, dataset_id, token)
    if items is not None:
        photos = [item for item in items if item.kind == "image"]
        total = len(photos)
        rows = [(i, item.rel_path) for i, item in enumerate(photos[offset:offset + limit], offset + 1)]
    else:
        total = await session.scalar(select(func.count()).select_from(Image).where(Image.dataset_id == dataset_id))
        rows = (await session.execute(select(Image.id, Image.filename).where(
            Image.dataset_id == dataset_id).order_by(Image.id).offset(offset).limit(limit))).all()
    return runs.InferenceImagePage(split="test", total=total, next_cursor=None, items=[
        runs.InferenceImageRow(id=key, image_id=None, filename=name) for key, name in rows
    ])


@router.post("/predict")
async def predict(batch: runs.InferenceBatch, listing: Listing, request: Request, session: Session,
                  workspace: EditorWorkspaceDep, user: CurrentUserDep,
                  dataset_id: int | None = None, token: UUID | None = None):
    settings = request.app.state.settings
    _, checkpoint, imgsz = await _checkpoint(session, listing, settings.storage_dir)
    if not checkpoint:
        raise HTTPException(409, "아직 이 상품의 학습 모델이 준비되지 않았습니다.")
    items = await _buyer(session, listing, workspace, user, settings, dataset_id, token)
    if len(set(batch.ids)) != len(batch.ids) or (batch.selected is not None and batch.selected not in batch.ids):
        raise HTTPException(422, "선택한 이미지를 확인해 주세요.")
    if items is not None:
        photos = [item for item in items if item.kind == "image"]
        sources = {key: photos[key - 1].abs_path for key in batch.ids if key <= len(photos)}
    else:
        sources = dict((await session.execute(select(
            Image.id, func.coalesce(func.nullif(Image.display_path, ""), Image.file_path)
        ).where(Image.dataset_id == dataset_id, Image.id.in_(batch.ids)))).all())
    if len(sources) != len(batch.ids):
        raise HTTPException(404, "선택한 이미지가 없습니다.")
    active = await session.scalar(select(TrainingRun.id).where(
        TrainingRun.state.in_(runs.ACTIVE_RUN_DELETE_STATES)).limit(1))
    await session.close()

    def render():
        paths = {key: contained_storage_path(settings.storage_dir, sources[key]) for key in batch.ids}
        results = runs.render_prediction_batch(checkpoint, paths, imgsz, batch.selected, active is None)
        return runs.image_parts(results, batch.selected)

    try:
        return await asyncio.get_running_loop().run_in_executor(request.app.state.inference_executor, render)
    except InferenceImageError as error:
        raise HTTPException(422, "선택한 이미지를 읽을 수 없습니다. 다른 이미지를 선택해 주세요.") from error
    except (FileNotFoundError, StorageBoundaryError) as error:
        raise HTTPException(410, "테스트 파일이 만료되었거나 삭제되었습니다.") from error


class Combined(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: UUID | None = None
    dataset_id: int | None = Field(default=None, gt=0, le=2**31 - 1)
    test_percent: int = Field(default=20, ge=1, le=99)
    epochs: int = Field(default=30, ge=1, le=300)


@router.post("/train", status_code=201)
async def train(body: Combined, listing: Listing, request: Request, session: Session,
                workspace: EditorWorkspaceDep, user: CurrentUserDep):
    settings = request.app.state.settings
    items = await _buyer(session, listing, workspace, user, settings, body.dataset_id, body.token)
    config = config_for(listing.label_type, f"구매 전 테스트 · {listing.title}", epochs=body.epochs, combined=True)
    listing_id, seller_id = listing.id, listing.dataset_id
    uploads, classes = (), None
    if items is not None:
        await session.close()
        uploads, classes = await asyncio.to_thread(trial_uploads.training_inputs, items, listing.label_type)
    try:
        result = await start_training(
            session, settings, body.dataset_id or seller_id, workspace.id, config,
            created_by=user.id, trial=Trial(listing_id, seller_id, body.test_percent, uploads, classes),
        )
    except TrainingRequestError as exc:
        raise HTTPException(exc.status_code, exc.detail) from exc
    if body.token:
        folder = trial_uploads.directory(settings, workspace.id, user.id, listing_id, body.token)
        await asyncio.to_thread(shutil.rmtree, folder, ignore_errors=True)
    return {"run_id": result.run_id, "warnings": result.warnings}

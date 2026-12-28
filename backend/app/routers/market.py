"""Public catalog with a strictly bounded thumbnail-only preview."""
import asyncio
import os
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.deps import EditorWorkspaceDep
from app.models import Annotation, Dataset, DatasetClass, Image, MarketListing, ProjectClass, TrainingRun
from app.services.market_categories import MarketCategories, market_categories
from app.services.market_copy import copy_listing_to_project
from app.services.storage import StorageBoundaryError, contained_storage_path

router = APIRouter(prefix="/api/market", tags=["market"])
Session = Annotated[AsyncSession, Depends(get_session)]
Categories = Annotated[MarketCategories, Depends(market_categories)]


class ListingUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prepare_model: bool = False
    title: str = Field(default="", max_length=255)
    field: str | None = Field(default=None, max_length=255)
    price: int | None = Field(default=None, ge=0, le=2**53 - 1, strict=True)
    description: str = Field(default="", max_length=20000)
    status: Literal["draft", "published"] = "draft"

    @field_validator("title")
    @classmethod
    def strip_title(cls, value):
        return value.strip()


def cover_path(storage_dir: Path, listing_id: int) -> Path:
    """A published listing's card image (16:7), placed by an admin; the card falls back to preview 0 without one."""
    return Path(storage_dir) / "market_covers" / f"{listing_id}.jpg"


def _available_covers(storage_dir: Path, published: set[int]) -> set[int]:
    if not published:
        return set()
    expected = {f"{listing_id}.jpg": listing_id for listing_id in published}
    try:
        with os.scandir(storage_dir / "market_covers") as entries:
            return {expected[entry.name] for entry in entries if entry.name in expected and entry.is_file()}
    except (FileNotFoundError, NotADirectoryError):
        return set()


async def listing_rows(session: AsyncSession, categories: MarketCategories, *, admin=False, listing_id=None,
                       storage_dir: Path | None = None):
    query = (
        select(MarketListing, Dataset.image_count)
        .join_from(MarketListing, Dataset, MarketListing.dataset_id == Dataset.id)
        .where(Dataset.is_placeholder.is_(False)).order_by(MarketListing.id.desc())
    )
    if not admin:
        query = query.where(MarketListing.status == "published")
    if listing_id is not None:
        query = query.where(MarketListing.id == listing_id)
    listings = (await session.execute(query)).all()
    ids = {row.dataset_id for row, _ in listings}
    classes = {}
    if ids:
        for row in await session.execute(
            select(DatasetClass.dataset_id, DatasetClass.name)
            .where(DatasetClass.dataset_id.in_(ids)).order_by(DatasetClass.class_id)
        ):
            classes.setdefault(row.dataset_id, []).append(row.name)
    model_states = {}
    if admin:
        run_ids = [item.test_run_id for item, _ in listings if item.test_run_id]
        if run_ids:
            for run_id, state, deleted in await session.execute(select(
                TrainingRun.id, TrainingRun.state, TrainingRun.artifacts_deleted_at,
            ).where(TrainingRun.id.in_(run_ids))):
                model_states[run_id] = ("failed" if deleted else
                    {"done": "ready", "running": "running", "canceling": "running", "queued": "queued"}.get(state, "failed"))
    covers = set()
    if storage_dir is not None:
        published = {row.id for row, _ in listings if row.status == "published"}
        await session.close()
        covers = await asyncio.to_thread(_available_covers, storage_dir, published)
    result = []
    for row, count in listings:
        source_field = categories.for_source(row.source_folder)
        payload = {"id": row.id, "title": row.title, "field": source_field or row.field, "price": row.price,
                   "label_type": row.label_type, "seller_name": row.seller_name,
                   "description": row.description, "image_count": count,
                   "class_names": classes.get(row.dataset_id, []), "preview_count": min(6, count)}
        if storage_dir is not None:
            payload["has_cover"] = row.id in covers
        if admin:
            current = model_states.get(row.test_run_id)
            payload["has_test_model"] = current == "ready"
            if row.pending_run_id:
                payload["test_state"] = "running"
            elif row.test_state in ("queued", "failed"):
                payload["test_state"] = row.test_state
            else:
                payload["test_state"] = current or ("failed" if row.test_state == "submitted" else "unprepared")
            payload.update(field_from_source=source_field is not None, dataset_id=row.dataset_id, source_folder=row.source_folder, status=row.status,
                           updated_at=row.updated_at.isoformat())
        result.append(payload)
    return result


@router.get("/listings")
async def market_listings(request: Request, session: Session, categories: Categories):
    rows = await listing_rows(session, categories, storage_dir=request.app.state.settings.storage_dir)
    return {"fields": categories.fields, "listings": rows}


@router.get("/listings/{listing_id}/preview/{n}")
async def market_preview(listing_id: int, n: int, request: Request, session: Session):
    if not 0 <= n < 6 or not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    path = await session.scalar(select(Image.thumb_path).join(MarketListing, MarketListing.dataset_id == Image.dataset_id)
        .join(Dataset, Dataset.id == Image.dataset_id)
        .where(MarketListing.id == listing_id, MarketListing.status == "published", Dataset.is_placeholder.is_(False)).order_by(Image.id).offset(n).limit(1))
    return await thumb_response(session, request.app.state.settings, path)


async def thumb_response(session: AsyncSession, settings, path: str | None) -> FileResponse:
    await session.close()
    return await asyncio.to_thread(_thumb_file, settings, path)


def _thumb_file(settings, path: str | None) -> FileResponse:
    if path is None:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    try:
        stored = contained_storage_path(settings.storage_dir, path)
    except (StorageBoundaryError, ValueError):
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.") from None
    if not stored.is_file():
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    return FileResponse(stored, headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


async def _shapes(session: AsyncSession, image_ids: list[int]) -> dict[int, list[dict]]:
    shapes: dict[int, list[dict]] = {image_id: [] for image_id in image_ids}
    for row in await session.scalars(select(Annotation).where(Annotation.image_id.in_(image_ids))
                                     .order_by(Annotation.image_id, Annotation.id)):
        shapes[row.image_id].append({"class_id": row.class_id, "cx": row.cx, "cy": row.cy, "w": row.w, "h": row.h,
                                     "points": row.points})
    return shapes


async def _classes(session: AsyncSession, dataset: Dataset) -> list[dict]:
    rows = (await session.execute(select(ProjectClass.class_id, ProjectClass.name, ProjectClass.color)
        .where(ProjectClass.project_id == dataset.project_id).order_by(ProjectClass.class_id))).all()
    return [{"id": row.class_id, "name": row.name, "color": row.color} for row in rows]


async def preview_labels(session: AsyncSession, dataset: Dataset) -> dict:
    """Labels for the six preview photos, in the same Image.id order as preview/{n}."""
    images = (await session.execute(select(Image.id, Image.width, Image.height)
        .where(Image.dataset_id == dataset.id).order_by(Image.id).limit(6))).all()
    shapes = await _shapes(session, [image.id for image in images])
    return {"classes": await _classes(session, dataset),
            "images": [{"width": image.width, "height": image.height, "shapes": shapes[image.id]} for image in images]}


PREVIEW_PER_FOLDER = 12
# The top folder an image was imported from ("[4]_밀림/x.jpg" → "[4]_밀림"); "" for files at the root.
_FOLDER = case((Image.rel_path.contains("/"), func.split_part(Image.rel_path, "/", 1)), else_="")
Folder = Annotated[str | None, Query(max_length=1024)]


def _folder_preview(dataset: Dataset, folder):
    """The preview set of one folder: its first PREVIEW_PER_FOLDER images by source path."""
    return (select(Image.id, Image.width, Image.height).where(Image.dataset_id == dataset.id, _FOLDER == folder)
            .order_by(Image.rel_path, Image.id).limit(PREVIEW_PER_FOLDER))


async def browse_page(session: AsyncSession, dataset: Dataset, folder: str | None) -> dict:
    """A listing's folder tabs and the labeled preview images of one folder."""
    counts = (await session.execute(select(_FOLDER.label("name"), func.count().label("count"))
        .where(Image.dataset_id == dataset.id).group_by(_FOLDER).order_by(_FOLDER))).all()
    folders = [{"name": row.name, "count": row.count} for row in counts]
    totals = {item["name"]: item["count"] for item in folders}
    if folder is None:
        folder = folders[0]["name"] if folders else ""
    elif folder not in totals:
        raise HTTPException(404, "폴더를 찾을 수 없습니다.")
    images = (await session.execute(_folder_preview(dataset, folder))).all()
    shapes = await _shapes(session, [image.id for image in images])
    return {"folders": folders, "folder": folder, "total": totals.get(folder, 0),
            "classes": await _classes(session, dataset),
            "images": [{"id": image.id, "width": image.width, "height": image.height, "shapes": shapes[image.id]}
                       for image in images]}


async def image_thumb(request: Request, session: AsyncSession, dataset: Dataset, image_id: int,
                      *, preview_only: bool) -> FileResponse:
    if not 0 < image_id <= 2**31 - 1:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    if preview_only:
        # Apply the id filter *outside* the limited folder query. Moving it
        # inside would allow any image in a paid listing to pass the limit.
        folder = (select(_FOLDER).where(Image.id == image_id, Image.dataset_id == dataset.id)
                  .correlate(None).scalar_subquery())
        visible = _folder_preview(dataset, folder).with_only_columns(Image.id, Image.thumb_path).subquery()
        query = select(visible.c.thumb_path).where(visible.c.id == image_id)
    else:
        query = select(Image.thumb_path).where(Image.id == image_id, Image.dataset_id == dataset.id)
    path = await session.scalar(query)
    return await thumb_response(session, request.app.state.settings, path)


async def _published_dataset(session: AsyncSession, listing_id: int) -> Dataset:
    if not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    dataset = await session.scalar(select(Dataset).join(MarketListing, MarketListing.dataset_id == Dataset.id)
        .where(MarketListing.id == listing_id, MarketListing.status == "published", Dataset.is_placeholder.is_(False)))
    if dataset is None:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    return dataset


@router.get("/listings/{listing_id}/browse")
async def market_browse(listing_id: int, session: Session, folder: Folder = None):
    return await browse_page(session, await _published_dataset(session, listing_id), folder)


@router.get("/listings/{listing_id}/cover")
async def market_cover(listing_id: int, request: Request, session: Session):
    await _published_dataset(session, listing_id)
    path = cover_path(request.app.state.settings.storage_dir, listing_id)
    await session.close()
    if not await asyncio.to_thread(path.is_file):
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    return FileResponse(path, headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


@router.get("/listings/{listing_id}/images/{image_id}")
async def market_image(listing_id: int, image_id: int, request: Request, session: Session):
    return await image_thumb(request, session, await _published_dataset(session, listing_id), image_id, preview_only=True)


class ListingImportClass(BaseModel):
    """One class of the listing to bring in, optionally under another name in the project."""
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=255)
    rename: str | None = Field(default=None, max_length=255)

    @field_validator("rename")
    @classmethod
    def strip_rename(cls, value):
        if value is None:
            return None
        value = value.strip()
        if not value or "\x00" in value:
            raise ValueError("class names must not be blank")
        return value


class ListingImport(BaseModel):
    """Where a bought listing goes (an existing project, or a new one made with this name) and what
    the dataset is called there."""
    model_config = ConfigDict(extra="forbid")
    project_id: int | None = Field(default=None, gt=0, le=2**31 - 1, strict=True)
    project_name: str | None = Field(default=None, max_length=255)
    dataset_name: str = Field(max_length=255)
    # Omitted: every class under its own name. Given: only these classes; labels of the others are left behind.
    classes: list[ListingImportClass] | None = Field(default=None, max_length=2000)

    @field_validator("project_name", "dataset_name")
    @classmethod
    def strip_name(cls, value):
        return value.strip() if value is not None else None

    @model_validator(mode="after")
    def one_target(self):
        if (self.project_id is None) == (self.project_name is None):
            raise ValueError("give either project_id or project_name")
        for name in (self.project_name, self.dataset_name):
            if name is not None and (not name or "\x00" in name):
                raise ValueError("names must not be blank")
        chosen = [item.name for item in self.classes or []]
        if len(chosen) != len(set(chosen)):
            raise ValueError("classes must be unique")
        return self


@router.post("/listings/{listing_id}/import", status_code=201)
async def import_listing(listing_id: int, body: ListingImport, request: Request, session: Session,
                         workspace: EditorWorkspaceDep):
    # shortcut: payment is not built yet, so nothing checks a purchase here; add that check with payment.
    if not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "데이터셋을 찾을 수 없습니다.")
    dataset = await copy_listing_to_project(
        request.app.state.settings, session, listing_id=listing_id, workspace=workspace,
        project_id=body.project_id, project_name=body.project_name, dataset_name=body.dataset_name,
        classes=None if body.classes is None else {item.name: item.rename or item.name for item in body.classes})
    return {"project_id": dataset.project_id, "dataset_id": dataset.id, "name": dataset.name,
            "image_count": dataset.image_count}

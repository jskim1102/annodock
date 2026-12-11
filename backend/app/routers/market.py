"""Public catalog with a strictly bounded thumbnail-only preview."""
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.models import Annotation, Dataset, DatasetClass, Image, MarketListing, ProjectClass
from app.services.market_categories import MarketCategories, market_categories
from app.services.storage import StorageBoundaryError, contained_storage_path

router = APIRouter(prefix="/api/market", tags=["market"])
Session = Annotated[AsyncSession, Depends(get_session)]
Categories = Annotated[MarketCategories, Depends(market_categories)]


class ListingUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(default="", max_length=255)
    field: str | None = Field(default=None, max_length=255)
    price: int | None = Field(default=None, ge=0, le=2**53 - 1, strict=True)
    description: str = Field(default="", max_length=20000)
    status: Literal["draft", "published"] = "draft"

    @field_validator("title")
    @classmethod
    def strip_title(cls, value):
        return value.strip()


async def listing_rows(session: AsyncSession, categories: MarketCategories, *, admin=False, listing_id=None):
    query = select(MarketListing).join(Dataset).where(Dataset.is_placeholder.is_(False)).order_by(MarketListing.id.desc())
    if not admin:
        query = query.where(MarketListing.status == "published")
    if listing_id is not None:
        query = query.where(MarketListing.id == listing_id)
    listings = list(await session.scalars(query))
    ids = [row.dataset_id for row in listings]
    counts = dict((await session.execute(select(Image.dataset_id, func.count(Image.id))
        .where(Image.dataset_id.in_(ids)).group_by(Image.dataset_id))).all()) if ids else {}
    classes = {}
    if ids:
        for row in await session.scalars(select(DatasetClass).where(DatasetClass.dataset_id.in_(ids))
                                         .order_by(DatasetClass.class_id)):
            classes.setdefault(row.dataset_id, []).append(row.name)
    result = []
    for row in listings:
        count = counts.get(row.dataset_id, 0)
        source_field = categories.for_source(row.source_folder)
        payload = {"id": row.id, "title": row.title, "field": source_field or row.field, "price": row.price,
                   "label_type": row.label_type, "seller_name": row.seller_name,
                   "description": row.description, "image_count": count,
                   "class_names": classes.get(row.dataset_id, []), "preview_count": min(6, count)}
        if admin:
            payload.update(field_from_source=source_field is not None, dataset_id=row.dataset_id, source_folder=row.source_folder, status=row.status,
                           updated_at=row.updated_at.isoformat())
        result.append(payload)
    return result


@router.get("/listings")
async def market_listings(session: Session, categories: Categories):
    return {"fields": categories.fields, "listings": await listing_rows(session, categories)}


@router.get("/listings/{listing_id}/preview/{n}")
async def market_preview(listing_id: int, n: int, request: Request, session: Session):
    if not 0 <= n < 6 or not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    path = await session.scalar(select(Image.thumb_path).join(MarketListing, MarketListing.dataset_id == Image.dataset_id)
        .join(Dataset, Dataset.id == Image.dataset_id)
        .where(MarketListing.id == listing_id, MarketListing.status == "published", Dataset.is_placeholder.is_(False)).order_by(Image.id).offset(n).limit(1))
    if path is None:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    try:
        stored = contained_storage_path(request.app.state.settings.storage_dir, path)
    except (StorageBoundaryError, ValueError):
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.") from None
    if not stored.is_file():
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    return FileResponse(stored, headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


async def preview_labels(session: AsyncSession, dataset: Dataset) -> dict:
    """Labels for the six preview photos, in the same Image.id order as preview/{n}."""
    images = (await session.execute(select(Image.id, Image.width, Image.height)
        .where(Image.dataset_id == dataset.id).order_by(Image.id).limit(6))).all()
    shapes: dict[int, list[dict]] = {image.id: [] for image in images}
    for row in await session.scalars(select(Annotation).where(Annotation.image_id.in_(list(shapes)))
                                     .order_by(Annotation.image_id, Annotation.id)):
        shapes[row.image_id].append({"class_id": row.class_id, "cx": row.cx, "cy": row.cy, "w": row.w, "h": row.h,
                                     "points": row.points})
    classes = (await session.execute(select(ProjectClass.class_id, ProjectClass.name, ProjectClass.color)
        .where(ProjectClass.project_id == dataset.project_id).order_by(ProjectClass.class_id))).all()
    return {"classes": [{"id": item.class_id, "name": item.name, "color": item.color} for item in classes],
            "images": [{"width": image.width, "height": image.height, "shapes": shapes[image.id]} for image in images]}


@router.get("/listings/{listing_id}/preview-labels")
async def market_preview_labels(listing_id: int, session: Session):
    if not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    dataset = await session.scalar(select(Dataset).join(MarketListing, MarketListing.dataset_id == Dataset.id)
        .where(MarketListing.id == listing_id, MarketListing.status == "published", Dataset.is_placeholder.is_(False)))
    if dataset is None:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    return await preview_labels(session, dataset)

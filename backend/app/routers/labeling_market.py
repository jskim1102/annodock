"""Published labeling catalog; private datasets remain behind workspace ACLs."""
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.models import Dataset, DatasetClass, Image, LabelingListing
from app.routers.market import thumb_response
from app.services.labeling_work import available_image

router = APIRouter(prefix="/api/labeling-market", tags=["labeling-market"])
Session = Annotated[AsyncSession, Depends(get_session)]


class LabelingListingUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(default="", max_length=255)
    description: str = Field(default="", max_length=20000)
    status: Literal["draft", "published"] = "draft"
    price_object: int = Field(default=10, ge=0, le=2**31 - 1, strict=True)
    price_empty: int = Field(default=2, ge=0, le=2**31 - 1, strict=True)

    @field_validator("title")
    @classmethod
    def strip_title(cls, value):
        return value.strip()


async def labeling_listing_rows(session: AsyncSession, *, admin=False, listing_id=None):
    remaining = select(func.count(Image.id)).where(
        Image.dataset_id == Dataset.id, available_image(),
    ).correlate(Dataset).scalar_subquery()
    query = (
        select(LabelingListing, Dataset.image_count, remaining)
        .join_from(LabelingListing, Dataset, LabelingListing.dataset_id == Dataset.id)
        .where(Dataset.is_placeholder.is_(False)).order_by(LabelingListing.id.desc())
    )
    if not admin:
        query = query.where(LabelingListing.status == "published")
    if listing_id is not None:
        query = query.where(LabelingListing.id == listing_id)
    listings = (await session.execute(query)).all()
    classes = {}
    if admin and listings:
        for item in await session.scalars(select(DatasetClass).where(
            DatasetClass.dataset_id.in_([row.dataset_id for row, _, _ in listings]),
        ).order_by(DatasetClass.class_id)):
            classes.setdefault(item.dataset_id, []).append({"class_id": item.class_id, "name": item.name})
    result = []
    for row, count, remaining_count in listings:
        payload = {"id": row.id, "title": row.title, "description": row.description,
                   "label_type": row.label_type, "seller_name": row.seller_name,
                   "price_object": row.price_object, "price_empty": row.price_empty, "remaining": remaining_count,
                   "image_count": count, "preview_count": min(6, count)}
        if admin:
            payload.update(dataset_id=row.dataset_id, source_folder=row.source_folder, status=row.status,
                           classes=classes.get(row.dataset_id, []), updated_at=row.updated_at.isoformat())
        result.append(payload)
    return result


@router.get("/listings")
async def labeling_listings(session: Session):
    return {"listings": await labeling_listing_rows(session)}


@router.get("/listings/{listing_id}/preview/{n}")
async def labeling_preview(listing_id: int, n: int, request: Request, session: Session):
    if not 0 <= n < 6 or not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    path = await session.scalar(select(Image.thumb_path).join(LabelingListing, LabelingListing.dataset_id == Image.dataset_id)
        .join(Dataset, Dataset.id == Image.dataset_id)
        .where(LabelingListing.id == listing_id, LabelingListing.status == "published", Dataset.is_placeholder.is_(False)).order_by(Image.id).offset(n).limit(1))
    return await thumb_response(session, request.app.state.settings, path)

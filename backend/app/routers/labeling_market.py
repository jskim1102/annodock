"""Published labeling catalog; private datasets remain behind workspace ACLs."""
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.deps import CurrentUserDep
from app.models import Dataset, Image, LabelingListing
from app.services.storage import StorageBoundaryError, contained_storage_path

router = APIRouter(prefix="/api/labeling-market", tags=["labeling-market"])
Session = Annotated[AsyncSession, Depends(get_session)]


class LabelingListingUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(default="", max_length=255)
    description: str = Field(default="", max_length=20000)
    status: Literal["draft", "published"] = "draft"

    @field_validator("title")
    @classmethod
    def strip_title(cls, value):
        return value.strip()


async def labeling_listing_rows(session: AsyncSession, *, admin=False, listing_id=None):
    query = select(LabelingListing).join(Dataset).where(Dataset.is_placeholder.is_(False)).order_by(LabelingListing.id.desc())
    if not admin:
        query = query.where(LabelingListing.status == "published")
    if listing_id is not None:
        query = query.where(LabelingListing.id == listing_id)
    rows = list(await session.scalars(query))
    ids = [row.dataset_id for row in rows]
    counts = dict((await session.execute(select(Image.dataset_id, func.count(Image.id))
        .where(Image.dataset_id.in_(ids)).group_by(Image.dataset_id))).all()) if ids else {}
    result = []
    for row in rows:
        count = counts.get(row.dataset_id, 0)
        payload = {"id": row.id, "title": row.title, "description": row.description,
                   "label_type": row.label_type, "seller_name": row.seller_name,
                   "image_count": count, "preview_count": min(6, count)}
        if admin:
            payload.update(dataset_id=row.dataset_id, source_folder=row.source_folder, status=row.status,
                           updated_at=row.updated_at.isoformat())
        result.append(payload)
    return result


@router.get("/listings")
async def labeling_listings(_user: CurrentUserDep, session: Session):
    return {"listings": await labeling_listing_rows(session)}


@router.get("/listings/{listing_id}/preview/{n}")
async def labeling_preview(listing_id: int, n: int, request: Request, _user: CurrentUserDep, session: Session):
    if not 0 <= n < 6 or not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    path = await session.scalar(select(Image.thumb_path).join(LabelingListing, LabelingListing.dataset_id == Image.dataset_id)
        .join(Dataset, Dataset.id == Image.dataset_id)
        .where(LabelingListing.id == listing_id, LabelingListing.status == "published", Dataset.is_placeholder.is_(False)).order_by(Image.id).offset(n).limit(1))
    if path is None:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    try:
        stored = contained_storage_path(request.app.state.settings.storage_dir, path)
    except (StorageBoundaryError, ValueError):
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.") from None
    if not stored.is_file():
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    return FileResponse(stored, headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})

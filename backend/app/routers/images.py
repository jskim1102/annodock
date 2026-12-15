"""Paginated image metadata and storage-bounded image serving."""

from __future__ import annotations

import asyncio
from datetime import datetime
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict
from sqlalchemy import Row, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import InstrumentedAttribute

from app.db import get_session
from app.deps import CurrentWorkspaceDep
from app.models import Dataset, Image
from app.services.assignments import image_order
from app.services.storage import StorageBoundaryError, contained_storage_path


router = APIRouter(prefix="/api", tags=["images"])
Session = Annotated[AsyncSession, Depends(get_session)]

ORIGINAL_MEDIA_TYPES = {
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
}
THUMB_CACHE_CONTROL = "public, max-age=31536000, immutable"


class ImageRow(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    stem: str
    filename: str
    split: str | None
    width: int
    height: int
    box_count: int
    is_modified: bool
    label_status: str
    assignee_id: int | None
    labeled_by: int | None
    labeled_at: datetime | None
    version: int


_IMAGE_COLUMNS = tuple(getattr(Image, field) for field in ImageRow.model_fields)


class ImagePage(BaseModel):
    items: list[ImageRow]
    total: int | None


async def _require_dataset(
    session: AsyncSession,
    dataset_id: int,
    workspace_id: int,
) -> None:
    visible_id = await session.scalar(
        select(Dataset.id).where(
            Dataset.id == dataset_id,
            Dataset.workspace_id == workspace_id,
            Dataset.is_placeholder.is_(False),
        )
    )
    if visible_id is None:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")


async def _image_or_404(
    session: AsyncSession,
    image_id: int,
    workspace_id: int,
    *columns: InstrumentedAttribute,
) -> Row:
    result = await session.execute(
        select(*columns)
        .select_from(Image)
        .join(Dataset, Dataset.id == Image.dataset_id)
        .where(
            Image.id == image_id,
            Dataset.workspace_id == workspace_id,
            Dataset.is_placeholder.is_(False),
        )
    )
    image = result.one_or_none()
    if image is None:
        raise HTTPException(status_code=404, detail="이미지를 찾을 수 없습니다.")
    # Return the connection before filesystem checks and file streaming.
    await session.close()
    return image


def _stored_file_or_404(request: Request, stored_path: str) -> Path:
    try:
        path = contained_storage_path(
            request.app.state.settings.storage_dir,
            stored_path,
        )
    except StorageBoundaryError as error:
        raise HTTPException(
            status_code=404,
            detail="이미지 파일을 찾을 수 없습니다.",
        ) from error
    if not path.is_file():
        raise HTTPException(
            status_code=404,
            detail="이미지 파일을 찾을 수 없습니다.",
        )
    return path


@router.get("/images/{image_id}", response_model=ImageRow)
async def get_image(image_id: int, session: Session, current_workspace: CurrentWorkspaceDep) -> ImageRow:
    row = await _image_or_404(session, image_id, current_workspace.id, *_IMAGE_COLUMNS)
    return ImageRow.model_validate(row._mapping)


@router.get("/datasets/{dataset_id}/images", response_model=ImagePage)
async def list_images(
    dataset_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=200)] = 200,
    split: Annotated[str | None, Query(min_length=1, max_length=64)] = None,
    include_total: Annotated[bool, Query(description="Return null for total when disabled.")] = True,
) -> ImagePage:
    await _require_dataset(session, dataset_id, current_workspace.id)
    filters = [Image.dataset_id == dataset_id]
    if split is not None:
        filters.append(Image.split == split)

    rows = await session.execute(
        select(*_IMAGE_COLUMNS)
        .where(*filters)
        .order_by(*image_order())
        .offset(offset)
        .limit(limit)
    )
    items = [ImageRow.model_validate(row) for row in rows.mappings()]
    total = None
    if include_total:
        if len(items) < limit and (offset == 0 or items):
            total = offset + len(items)
        else:
            total = await session.scalar(select(func.count()).select_from(Image).where(*filters))
    return ImagePage(items=items, total=total)


@router.get("/images/{image_id}/file")
async def get_image_file(
    image_id: int,
    request: Request,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> FileResponse:
    image = await _image_or_404(
        session, image_id, current_workspace.id, Image.display_path, Image.file_path, Image.filename,
    )
    if image.display_path is not None:
        stored_path = image.display_path
        media_type = "image/jpeg"
    else:
        stored_path = image.file_path
        extension = Path(image.filename).suffix.removeprefix(".").lower()
        media_type = ORIGINAL_MEDIA_TYPES.get(
            extension,
            "application/octet-stream",
        )
    path = await asyncio.to_thread(_stored_file_or_404, request, stored_path)
    return FileResponse(path, media_type=media_type)


@router.get("/images/{image_id}/thumb")
async def get_image_thumbnail(
    image_id: int,
    request: Request,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> FileResponse:
    image = await _image_or_404(session, image_id, current_workspace.id, Image.thumb_path)
    path = await asyncio.to_thread(_stored_file_or_404, request, image.thumb_path)
    return FileResponse(
        path,
        media_type="image/jpeg",
        headers={"Cache-Control": THUMB_CACHE_CONTROL},
    )

"""Image annotation reads and transactional auto-save replacement."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.db import get_session
from app.deps import CurrentUserDep, CurrentWorkspaceDep, EditorWorkspaceDep, lock_actor_workspace
from app.models import Annotation, Dataset, DatasetClass, Image, Project
from app.services.annotations_ir import polygon_bounds
from app.services.labels import yolo_line


router = APIRouter(prefix="/api/images", tags=["annotations"])
Session = Annotated[AsyncSession, Depends(get_session)]
Coordinate = Annotated[
    float,
    Field(ge=0.0, le=1.0, allow_inf_nan=False),
]


class BoxInput(BaseModel):
    class_id: int = Field(ge=0)
    cx: Coordinate
    cy: Coordinate
    w: Coordinate
    h: Coordinate
    points: list[Coordinate] | None = None

    @model_validator(mode="before")
    @classmethod
    def derive_polygon_bounds(cls, value):
        if isinstance(value, dict) and value.get("points") is not None:
            raw = value["points"]
            if not isinstance(raw, list):
                raise ValueError("points must be a flat coordinate array")
            try:
                points = [float(number) for number in raw]
            except (TypeError, ValueError) as error:
                raise ValueError("points must contain numbers") from error
            cx, cy, w, h = polygon_bounds(points)
            return {**value, "points": points, "cx": cx, "cy": cy, "w": w, "h": h}
        return value


class BoxRow(BoxInput):
    model_config = ConfigDict(from_attributes=True)

    id: int

    @model_serializer(mode="wrap")
    def serialize_shape(self, handler):
        payload = handler(self)
        if self.points is None:
            payload.pop("points", None)
        return payload


class AnnotationWrite(BaseModel):
    boxes: list[BoxInput]
    expected_version: int | None = Field(default=None, ge=0, strict=True)
    expected_catalog_version: int | None = Field(default=None, ge=0, strict=True)


class AnnotationState(BaseModel):
    version: int
    label_status: str
    assignee_id: int | None
    labeled_by: int | None
    labeled_at: datetime | None
    is_modified: bool


class AnnotationClass(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    class_id: int
    name: str


class AnnotationRead(AnnotationState):
    image_id: int
    width: int
    height: int
    boxes: list[BoxRow]
    classes: list[AnnotationClass]
    catalog_version: int


class AnnotationSaved(AnnotationState):
    image_id: int
    boxes: list[BoxRow]
    classes: list[AnnotationClass]
    catalog_version: int


async def _catalog(session: AsyncSession, dataset_id: int) -> tuple[int, list[AnnotationClass]]:
    # One statement pairs the generation with its names, including an empty
    # catalog. GET must not lock Dataset: project merge uses Dataset NOWAIT.
    rows = (await session.execute(
        select(Dataset.class_catalog_version, DatasetClass.class_id, DatasetClass.name)
        .outerjoin(DatasetClass, DatasetClass.dataset_id == Dataset.id)
        .where(Dataset.id == dataset_id)
        .order_by(DatasetClass.class_id)
    )).all()
    return rows[0].class_catalog_version, [
        AnnotationClass(class_id=row.class_id, name=row.name)
        for row in rows if row.class_id is not None
    ]


async def _image_or_404(
    session: AsyncSession,
    image_id: int,
    workspace_id: int,
) -> Image:
    image = await session.scalar(
        select(Image)
        .options(load_only(
            Image.id, Image.dataset_id, Image.width, Image.height,
            Image.version, Image.label_status, Image.assignee_id,
            Image.labeled_by, Image.labeled_at, Image.is_modified,
        ))
        .join(Dataset, Dataset.id == Image.dataset_id)
        .where(
            Image.id == image_id,
            Dataset.workspace_id == workspace_id,
            Dataset.is_placeholder.is_(False),
        )
        .with_for_update(read=True, of=Image)
    )
    if image is None:
        raise HTTPException(status_code=404, detail="이미지를 찾을 수 없습니다.")
    return image


@router.get("/{image_id}/annotations", response_model=AnnotationRead)
async def get_annotations(
    image_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> AnnotationRead:
    image = await _image_or_404(session, image_id, current_workspace.id)
    rows = (
        await session.scalars(
            select(Annotation)
            .where(Annotation.image_id == image_id)
            .order_by(Annotation.id)
        )
    ).all()
    catalog_version, classes = await _catalog(session, image.dataset_id)
    return AnnotationRead(
        image_id=image.id,
        width=image.width,
        height=image.height,
        boxes=[BoxRow.model_validate(row) for row in rows],
        version=image.version,
        label_status=image.label_status,
        assignee_id=image.assignee_id,
        labeled_by=image.labeled_by,
        labeled_at=image.labeled_at,
        is_modified=image.is_modified,
        # A fresh read after a conflict must pair the catalog with the same
        # image version; a separate classes endpoint can race with a remap.
        classes=classes,
        catalog_version=catalog_version,
    )


def _same_box(row: Annotation, box: BoxInput) -> bool:
    return (row.class_id, row.cx, row.cy, row.w, row.h, row.points) == (
        box.class_id, box.cx, box.cy, box.w, box.h, box.points,
    )


async def _replace_boxes(
    session: AsyncSession, image_id: int, boxes: list[BoxInput],
) -> list[Annotation]:
    """Preserve the ID-ordered slots used by GET while replacing the whole list."""
    if not boxes:
        await session.execute(delete(Annotation).where(Annotation.image_id == image_id))
        return []

    rows = list(await session.scalars(
        select(Annotation).where(Annotation.image_id == image_id).order_by(Annotation.id)
    ))
    if len(rows) > len(boxes):
        # Keep an unchanged suffix in place when a box in the middle was
        # removed. The ordered IDs for an image need not be contiguous.
        start, stop = len(boxes), len(rows)
        while start and _same_box(rows[stop - 1], boxes[start - 1]):
            start -= 1
            stop -= 1
        await session.execute(delete(Annotation).where(
            Annotation.image_id == image_id,
            Annotation.id.between(rows[start].id, rows[stop - 1].id),
        ).execution_options(synchronize_session=False))
        del rows[start:stop]

    for index, box in enumerate(boxes):
        if index == len(rows):
            row = Annotation(image_id=image_id)
            session.add(row)
            rows.append(row)
        else:
            row = rows[index]
            if row.serialized_bytes and _same_box(row, box):
                continue
        row.class_id = box.class_id
        row.cx, row.cy, row.w, row.h = box.cx, box.cy, box.w, box.h
        row.points = box.points
        coordinates = box.points or (box.cx, box.cy, box.w, box.h)
        row.serialized_bytes = len(yolo_line(box.class_id, coordinates).encode())
    return rows


async def lock_annotation_image(
    session: AsyncSession, dataset_id: int, image_id: int,
) -> tuple[Image, str]:
    locked = (await session.execute(
        select(Image, Project.label_type)
        .join(Dataset, Dataset.id == Image.dataset_id)
        .join(Project, Project.id == Dataset.project_id)
        .options(load_only(
            Image.id, Image.version, Image.label_status, Image.assignee_id,
            Image.box_count, Image.is_modified, Image.labeled_by, Image.labeled_at,
        ))
        .where(Image.id == image_id, Image.dataset_id == dataset_id)
        .with_for_update(of=Image)
    )).one_or_none()
    if locked is None:
        raise HTTPException(status_code=404, detail="이미지를 찾을 수 없습니다.")
    return locked[0], locked[1]


def validate_annotation_boxes(
    boxes: list[BoxInput], label_type: str, classes: list[AnnotationClass],
) -> None:
    if any((box.points is not None) != (label_type == "polygon") for box in boxes):
        raise HTTPException(status_code=422, detail={
            "code": "label_type_mismatch",
            "message": "프로젝트 라벨 유형과 다른 도형은 저장할 수 없습니다.",
            "label_type": label_type,
        })

    requested_class_ids = {box.class_id for box in boxes}
    if requested_class_ids:
        known_class_ids = {row.class_id for row in classes}
        unknown_class_ids = requested_class_ids - known_class_ids
        if unknown_class_ids:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "unknown_annotation_class",
                    "message": "데이터셋에 없는 클래스는 저장할 수 없습니다.",
                    "class_ids": sorted(unknown_class_ids),
                },
            )


async def save_annotation_boxes(
    session: AsyncSession, dataset_id: int, image: Image, boxes: list[BoxInput],
) -> list[Annotation]:
    """Caller holds the dataset and image locks and commits the entire operation."""
    old_count = image.box_count
    rows = await _replace_boxes(session, image.id, boxes)
    image.box_count = len(rows)
    image.is_modified = True
    image.version += 1
    await session.flush()
    delta = image.box_count - old_count
    if delta:
        await session.execute(
            update(Dataset)
            .where(Dataset.id == dataset_id)
            .values(annotation_count=Dataset.annotation_count + delta)
            .execution_options(synchronize_session=False)
        )
    return rows


@router.put("/{image_id}/annotations", response_model=AnnotationSaved)
async def replace_annotations(
    image_id: int,
    body: AnnotationWrite,
    session: Session,
    current_workspace: EditorWorkspaceDep,
    current_user: CurrentUserDep,
) -> AnnotationSaved:
    role = await lock_actor_workspace(session, current_workspace.id, current_user.id, "editor")
    # Take the parent lock first, as do merge, deletion and class remapping.
    # KEY SHARE conflicts with their FOR UPDATE, but allows independent image
    # edits and the non-key counter update at the end of a save.
    dataset_id = await session.scalar(
        select(Dataset.id)
        .join(Image, Image.dataset_id == Dataset.id)
        .where(
            Image.id == image_id,
            Dataset.workspace_id == current_workspace.id,
            Dataset.is_placeholder.is_(False),
        )
        .with_for_update(read=True, key_share=True, of=Dataset)
    )
    if dataset_id is None:
        raise HTTPException(status_code=404, detail="이미지를 찾을 수 없습니다.")
    image, label_type = await lock_annotation_image(session, dataset_id, image_id)
    if body.expected_version is None:
        raise HTTPException(status_code=422, detail={"code": "expected_version_required"})
    catalog_version, classes = await _catalog(session, dataset_id)
    conflict_code = None
    if body.expected_version != image.version:
        conflict_code = "version_conflict"
    elif body.expected_catalog_version is None:
        raise HTTPException(status_code=422, detail={"code": "expected_catalog_version_required"})
    elif body.expected_catalog_version != catalog_version:
        conflict_code = "class_catalog_changed"
    if conflict_code:
        current_boxes = (await session.scalars(select(Annotation).where(
            Annotation.image_id == image.id,
        ).order_by(Annotation.id))).all()
        raise HTTPException(status_code=409, detail={
            "code": conflict_code,
            "current": {
                "version": image.version, "label_status": image.label_status,
                "assignee_id": image.assignee_id,
                "boxes": [BoxRow.model_validate(row).model_dump() for row in current_boxes],
                "classes": [row.model_dump() for row in classes],
                "catalog_version": catalog_version,
            },
        })
    if image.label_status == "in_progress" and image.assignee_id != current_user.id and role != "owner":
        raise HTTPException(status_code=409, detail={
            "code": "image_assigned_to_other", "assignee_id": image.assignee_id,
        })
    validate_annotation_boxes(body.boxes, label_type, classes)
    if image.label_status == "unlabeled" and image.assignee_id is None:
        image.label_status = "in_progress"
        image.assignee_id = current_user.id
        image.assigned_at = datetime.now(timezone.utc)
    rows = await save_annotation_boxes(session, dataset_id, image, body.boxes)
    await session.commit()
    return AnnotationSaved(
        image_id=image.id,
        boxes=[BoxRow.model_validate(row) for row in rows],
        is_modified=image.is_modified,
        version=image.version,
        label_status=image.label_status,
        assignee_id=image.assignee_id,
        labeled_by=image.labeled_by,
        labeled_at=image.labeled_at,
        classes=classes,
        catalog_version=catalog_version,
    )

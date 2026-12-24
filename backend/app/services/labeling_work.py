"""Studio leases. Serialize transitions within a listing under its dataset lock."""

from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Annotation, Dataset, Image, LabelingListing, LabelingTask


async def ensure_class_ids_can_change(session: AsyncSession, dataset_ids: set[int]) -> None:
    # Callers hold the dataset locks. Task JSON still refers to the current class IDs.
    if not dataset_ids:
        return
    live = select(LabelingTask.id).join(LabelingListing).where(
        LabelingListing.dataset_id.in_(dataset_ids), LabelingTask.image_id.is_not(None),
        (LabelingTask.status == "pending") | (
            LabelingTask.status.in_(("active", "waiting")) & (LabelingTask.expires_at > func.now())
        ),
    ).limit(1)
    if await session.scalar(live) is not None:
        raise HTTPException(409, "라벨링 스튜디오에서 작업 중이거나 검수를 기다리는 그림이 있어 클래스 번호를 바꿀 수 없어요.")


def available_image(user_id: int | None = None):
    blocked = LabelingTask.status.in_(("pending", "approved")) | (
        LabelingTask.status.in_(("active", "waiting")) & (LabelingTask.expires_at > func.now())
    )
    if user_id is not None:
        blocked |= (LabelingTask.status == "skipped") & (LabelingTask.user_id == user_id)
    return ~select(LabelingTask.id).where(LabelingTask.image_id == Image.id, blocked).exists()


async def lock_listing(session: AsyncSession, listing_id) -> LabelingListing:
    dataset_id = await session.scalar(
        select(Dataset.id).join(LabelingListing)
        .where(LabelingListing.id == listing_id, Dataset.is_placeholder.is_(False))
        .with_for_update(read=True, key_share=True, of=Dataset)
    )
    if dataset_id is None:
        raise HTTPException(404, "항목을 찾을 수 없습니다.")
    listing = await session.scalar(
        select(LabelingListing).where(LabelingListing.id == listing_id, LabelingListing.dataset_id == dataset_id)
        .with_for_update()
    )
    if listing is None:
        raise HTTPException(404, "항목을 찾을 수 없습니다.")
    # A partial unique index cannot depend on now(). Retire old leases before reuse.
    await session.execute(update(LabelingTask).where(
        LabelingTask.listing_id == listing.id, LabelingTask.status.in_(("active", "waiting")),
        LabelingTask.expires_at <= func.now(),
    ).values(status="expired"))
    return listing


async def _image_boxes(session: AsyncSession, image_id: int) -> list[dict]:
    rows = await session.execute(select(
        Annotation.class_id, Annotation.cx, Annotation.cy, Annotation.w, Annotation.h, Annotation.points,
    ).where(Annotation.image_id == image_id).order_by(Annotation.id))
    return [dict(row) for row in rows.mappings()]


async def changed_image_boxes(session: AsyncSession, task: LabelingTask, image: Image) -> list[dict] | None:
    """With the image locked, distinguish a label change (including deletion) from a version bump."""
    if task.image_version == image.version:
        return None
    boxes = await _image_boxes(session, image.id)
    return boxes if boxes != task.base_boxes else None


async def next_task(session: AsyncSession, listing: LabelingListing, user_id: int) -> LabelingTask | None:
    """Keep the current draft, then resume returns before taking a new image."""
    task = await session.scalar(select(LabelingTask).where(
        LabelingTask.listing_id == listing.id, LabelingTask.user_id == user_id,
        LabelingTask.status.in_(("active", "waiting")), LabelingTask.image_id.is_not(None),
    ).order_by((LabelingTask.status == "active").desc(), LabelingTask.reject_reason.is_(None),
               LabelingTask.expires_at, LabelingTask.id).limit(1).with_for_update())
    if task:
        task.status = "active"
        return task
    if listing.status != "published":
        return None
    image = (await session.execute(select(Image.id, Image.version).where(
        Image.dataset_id == listing.dataset_id, available_image(user_id),
    ).order_by(Image.id).limit(1).with_for_update(skip_locked=True))).one_or_none()
    if image is None:
        return None
    boxes = await _image_boxes(session, image.id)
    task = LabelingTask(
        listing_id=listing.id, listing_title=listing.title, user_id=user_id,
        image_id=image.id, image_version=image.version,
        price_object=listing.price_object, price_empty=listing.price_empty, base_boxes=boxes, boxes=boxes,
    )
    session.add(task)
    await session.flush()
    return task


async def return_task(session: AsyncSession, task: LabelingTask, image: Image, reason: str) -> None:
    changed = await changed_image_boxes(session, task, image)
    if changed is not None:
        task.base_boxes = task.boxes = changed
    task.image_version = image.version
    # Submission may already have opened a new picture. Keep its draft and lease.
    current = await session.scalar(select(LabelingTask.id).where(
        LabelingTask.listing_id == task.listing_id, LabelingTask.user_id == task.user_id,
        LabelingTask.status == "active",
    ))
    task.status = "waiting" if current is not None else "active"
    task.reject_reason = reason
    task.version += 1
    task.expires_at = func.now() + timedelta(hours=24)

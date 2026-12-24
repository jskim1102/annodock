"""Login-only studio participation and market administrator review."""

import asyncio
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.class_colors import class_color
from app.db import get_session
from app.deps import CurrentUserDep
from app.models import (
    Dataset, Image, LabelingCredit, LabelingListing, LabelingSubmission, LabelingTask,
    Project, ProjectClass,
)
from app.routers import admin
from app.routers.annotations import (
    BoxInput, _catalog, lock_annotation_image, save_annotation_boxes, validate_annotation_boxes,
)
from app.routers.market import thumb_response
from app.services.labeling_diff import exceeds_limits, has_new_empty_boxes, label_diff
from app.services.labeling_work import changed_image_boxes, lock_listing, next_task, return_task
from app.services.upload_drafts import add_classes_to_project_datasets

router = APIRouter(prefix="/api/labeling-work", tags=["labeling-work"])
review = APIRouter(prefix="/api/admin/labeling-work", tags=["labeling-work"],
                   dependencies=[Depends(admin.require_market_admin)])
Session = Annotated[AsyncSession, Depends(get_session)]
Id = Annotated[int, Path(gt=0, le=2**31 - 1)]


class Version(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=0, strict=True)


class Draft(Version):
    boxes: list[BoxInput]


class Submit(Version):
    confirm_empty: bool = Field(False, strict=True)


class Rejection(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    reason: str = Field(min_length=1, pattern=r"^[^\x00]+$")


class NewClass(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=255, pattern=r"^[^\x00]+$")


async def _compare(session: AsyncSession, request: Request, base: list[dict], boxes: list[dict],
                   user_id: int | None = None):
    await session.close()
    state = request.app.state
    if user_id in state.comparing_users:
        raise HTTPException(409, {"code": "comparing", "message": "이전에 낸 라벨을 비교하고 있어요. 잠시 뒤 다시 시도해 주세요."})
    future = asyncio.get_running_loop().run_in_executor(state.labeling_executor, label_diff, base, boxes)
    if user_id is None:
        return await future
    # Cancelling the HTTP request does not stop a running executor thread.
    state.comparing_users.add(user_id)
    future.add_done_callback(lambda _: state.comparing_users.discard(user_id))
    return await asyncio.shield(future)


async def _details(session: AsyncSession, listing: LabelingListing, task: LabelingTask) -> dict:
    image = (await session.execute(select(Image.width, Image.height).where(
        Image.id == task.image_id, Image.dataset_id == listing.dataset_id,
    ))).one_or_none()
    if image is None:
        raise HTTPException(404, "이미지를 찾을 수 없습니다.")
    _, classes = await _catalog(session, listing.dataset_id)
    return {"image": {"width": image.width, "height": image.height}, "classes": classes,
            "prices": {"object": task.price_object, "empty": task.price_empty}}


async def _payload(session: AsyncSession, listing: LabelingListing, task: LabelingTask | None):
    if task is None:
        return None
    return {
        "task_id": task.id, "listing_id": listing.id, "listing_title": listing.title,
        "label_type": listing.label_type, "boxes": task.boxes, "version": task.version,
        "changed": task.boxes != task.base_boxes, "expires_at": task.expires_at, "reject_reason": task.reject_reason,
        **await _details(session, listing, task),
    }


@router.post("/listings/{listing_id}/start")
async def start(listing_id: Id, user: CurrentUserDep, session: Session):
    listing = await lock_listing(session, listing_id)
    if listing.status != "published":
        raise HTTPException(404, "항목을 찾을 수 없습니다.")
    task = await next_task(session, listing, user.id)
    if task is None:
        raise HTTPException(409, {"code": "none_left"})
    result = await _payload(session, listing, task)
    await session.commit()
    return result


def _active(user_id: int):
    return (
        LabelingTask.user_id == user_id, LabelingTask.status.in_(("active", "waiting")),
        LabelingTask.expires_at > func.now(), LabelingTask.image_id.is_not(None),
    )


@router.get("/tasks/{task_id}")
async def get_task(task_id: Id, user: CurrentUserDep, session: Session):
    row = (await session.execute(select(LabelingListing, LabelingTask).join(LabelingTask).where(
        LabelingTask.id == task_id, *_active(user.id),
    ))).one_or_none()
    if row is None:
        raise HTTPException(404, "작업을 찾을 수 없습니다.")
    return await _payload(session, *row)


def _stored_image():
    return (select(func.coalesce(Image.display_path, Image.file_path))
            .join_from(Image, LabelingTask, LabelingTask.image_id == Image.id)
            .join(LabelingListing, LabelingListing.id == LabelingTask.listing_id)
            .where(Image.dataset_id == LabelingListing.dataset_id))


@router.get("/tasks/{task_id}/image")
async def task_image(task_id: Id, request: Request, user: CurrentUserDep, session: Session):
    path = await session.scalar(_stored_image().where(LabelingTask.id == task_id, *_active(user.id)))
    return await thumb_response(session, request.app.state.settings, path)


def _check_edit(task: LabelingTask | None, version: int, expired: bool = False):
    if task is None or task.listing_id is None or task.image_id is None:
        raise HTTPException(404, "작업을 찾을 수 없습니다.")
    if task.status == "expired" or (expired and task.status in ("active", "waiting")):
        raise HTTPException(410, {"code": "expired"})
    if task.status not in ("active", "waiting"):
        raise HTTPException(404, "작업을 찾을 수 없습니다.")
    if task.version != version:
        raise HTTPException(409, {"code": "version_conflict",
                                  "current": {"version": task.version, "boxes": task.boxes,
                                              "changed": task.boxes != task.base_boxes}})


async def _editable(session: AsyncSession, task_id: int, user_id: int, version: int):
    owned = (LabelingTask.id == task_id, LabelingTask.user_id == user_id)
    listing = await lock_listing(session, select(LabelingTask.listing_id).where(*owned).scalar_subquery())
    task = await session.scalar(select(LabelingTask).where(*owned).with_for_update())
    _check_edit(task, version)
    return listing, task


@router.put("/tasks/{task_id}/draft")
async def draft(task_id: Id, body: Draft, user: CurrentUserDep, session: Session):
    listing, task = await _editable(session, task_id, user.id, body.version)
    _, classes = await _catalog(session, listing.dataset_id)
    validate_annotation_boxes(body.boxes, listing.label_type, classes)
    boxes = [box.model_dump() for box in body.boxes]
    if has_new_empty_boxes(task.base_boxes, boxes):
        raise HTTPException(422, "새로 그리거나 고친 도형의 면적은 0보다 커야 합니다.")
    if exceeds_limits(task.base_boxes, boxes):
        raise HTTPException(422, {"code": "too_many_labels",
                                  "message": "새로 그리거나 고친 도형은 500개까지, 꼭짓점은 모두 합쳐 10,000개까지 저장할 수 있어요."})
    task.boxes = boxes
    task.version += 1
    result = {"version": task.version, "changed": task.boxes != task.base_boxes}
    await session.commit()
    return result


@router.post("/tasks/{task_id}/submit")
async def submit(task_id: Id, body: Submit, request: Request, user: CurrentUserDep, session: Session):
    snapshot = (await session.execute(select(LabelingTask, LabelingTask.expires_at <= func.now()).where(
        LabelingTask.id == task_id, LabelingTask.user_id == user.id,
    ))).one_or_none()
    if snapshot is None:
        raise HTTPException(404, "작업을 찾을 수 없습니다.")
    task, expired = snapshot
    _check_edit(task, body.version, expired)
    diff = await _compare(session, request, task.base_boxes, task.boxes, user.id)
    # A draft, skip or another submission may have won while we compared.
    listing, task = await _editable(session, task_id, user.id, body.version)
    if not body.confirm_empty and all(row["kind"] == "same" for row in diff):
        raise HTTPException(409, {"code": "confirm_empty"})
    count = sum(row["counted"] for row in diff)
    submission = LabelingSubmission(
        task_id=task.id, base_boxes=task.base_boxes, boxes=task.boxes, counted_objects=count,
        credits=count * task.price_object if count else task.price_empty,
    )
    task.status = "pending"
    session.add(submission)
    await session.flush()
    following = await _payload(session, listing, await next_task(session, listing, user.id))
    await session.commit()
    return {"submission_id": submission.id, "next": following}


@router.post("/tasks/{task_id}/skip")
async def skip(task_id: Id, body: Version, user: CurrentUserDep, session: Session):
    listing, task = await _editable(session, task_id, user.id, body.version)
    task.status = "skipped"
    following = await _payload(session, listing, await next_task(session, listing, user.id))
    await session.commit()
    return {"next": following}


def _history():
    return select(
        LabelingSubmission.id.label("submission_id"), LabelingTask.listing_title,
        LabelingSubmission.status, LabelingSubmission.counted_objects, LabelingSubmission.credits,
        LabelingSubmission.reject_reason, LabelingSubmission.submitted_at, LabelingSubmission.reviewed_at,
    ).join_from(LabelingSubmission, LabelingTask)


@router.get("/me")
async def my_work(user: CurrentUserDep, session: Session):
    credits = await session.scalar(select(func.sum(LabelingCredit.credits)).where(LabelingCredit.user_id == user.id))
    active = (await session.execute(select(
        LabelingTask.id.label("task_id"), LabelingTask.listing_id,
        LabelingListing.title.label("listing_title"), LabelingTask.expires_at, LabelingTask.reject_reason,
    ).join(LabelingListing).where(*_active(user.id)).order_by(
        LabelingTask.reject_reason.is_(None), LabelingTask.expires_at,
    ))).mappings().all()
    submissions = (await session.execute(_history().where(LabelingTask.user_id == user.id).order_by(
        LabelingSubmission.submitted_at.desc(), LabelingSubmission.id.desc(),
    ))).mappings().all()
    counts = {"pending": 0, "approved": 0, "rejected": 0}
    for row in submissions:
        counts[row.status] += 1
    return {"credits": credits or 0, "counts": counts, "active": active, "submissions": submissions}


@review.post("/listings/{listing_id}/classes")
async def add_class(listing_id: Id, body: NewClass, session: Session):
    row = (await session.execute(
        select(Project, Dataset.id).join(Dataset).join(LabelingListing)
        .where(LabelingListing.id == listing_id, Dataset.is_placeholder.is_(False))
        .with_for_update(of=Project)
    )).one_or_none()
    if row is None:
        raise HTTPException(404, "항목을 찾을 수 없습니다.")
    project, dataset_id = row
    names = dict((await session.execute(select(ProjectClass.class_id, ProjectClass.name).where(
        ProjectClass.project_id == project.id,
    ))).all())
    _, existing = await _catalog(session, dataset_id)
    names.update((item.class_id, item.name) for item in existing)
    if body.name in names.values():
        raise HTTPException(409, "이미 있는 클래스 이름입니다.")
    class_id = max(names, default=-1) + 1
    session.add(ProjectClass(project_id=project.id, class_id=class_id, name=body.name, color=class_color(class_id)))
    project.updated_at = func.now()
    await add_classes_to_project_datasets(session, project.id, {class_id: body.name}, skip=[])
    _, classes = await _catalog(session, dataset_id)
    await session.commit()
    return {"classes": classes}


async def _directory(request: Request):
    return {user.id: user for user in await admin._auth_query(request, admin.load_auth_directory)}


def _identity(directory, user_id: int):
    account = directory.get(user_id)
    return {"user_id": user_id, "name": (account.username or "") if account else "",
            "email": (account.email or "") if account else ""}


def _reviews():
    return _history().add_columns(LabelingTask.listing_id, LabelingTask.user_id).where(
        LabelingTask.listing_id.is_not(None), LabelingTask.image_id.is_not(None),
    )


def _review_row(row, directory):
    values = dict(row)
    user = _identity(directory, values.pop("user_id"))
    return {**values, "user": user}


@review.get("/submissions")
async def submissions(
    request: Request, session: Session,
    status: Literal["pending", "approved", "rejected"] = "pending",
    listing_id: Annotated[int | None, Query(gt=0, le=2**31 - 1)] = None,
):
    query = _reviews().where(LabelingSubmission.status == status)
    if listing_id is not None:
        query = query.where(LabelingTask.listing_id == listing_id)
    rows = (await session.execute(query.order_by(LabelingSubmission.submitted_at, LabelingSubmission.id))).mappings().all()
    await session.close()
    directory = await _directory(request) if rows else {}
    return {"submissions": [_review_row(row, directory) for row in rows]}


@review.get("/submissions/{submission_id}")
async def review_detail(submission_id: Id, request: Request, session: Session):
    row = (await session.execute(_reviews().where(LabelingSubmission.id == submission_id))).mappings().one_or_none()
    if row is None:
        raise HTTPException(404, "제출을 찾을 수 없습니다.")
    listing, task, base_boxes, boxes = (await session.execute(
        select(LabelingListing, LabelingTask, LabelingSubmission.base_boxes, LabelingSubmission.boxes)
        .join_from(LabelingListing, LabelingTask).join(LabelingSubmission)
        .where(LabelingSubmission.id == submission_id)
    )).one()
    details = await _details(session, listing, task)
    diff = await _compare(session, request, base_boxes, boxes)
    return {**_review_row(row, await _directory(request)), **details, "diff": diff}


@review.get("/submissions/{submission_id}/image")
async def review_image(submission_id: Id, request: Request, session: Session):
    path = await session.scalar(_stored_image().join(
        LabelingSubmission, LabelingSubmission.task_id == LabelingTask.id,
    ).where(LabelingSubmission.id == submission_id))
    return await thumb_response(session, request.app.state.settings, path)


async def _decide(session: AsyncSession, request: Request, submission_id: int, reason: str | None):
    directory = await _directory(request)
    target = LabelingSubmission.id == submission_id
    listing = await lock_listing(session, select(LabelingTask.listing_id).join(LabelingSubmission)
                                 .where(target).scalar_subquery())
    submission, task = (await session.execute(
        select(LabelingSubmission, LabelingTask).join(LabelingTask).where(target).with_for_update()
    )).one()
    if submission.status != "pending" or task.status != "pending":
        raise HTTPException(409, "이미 검수한 제출입니다.")
    image, label_type = await lock_annotation_image(session, listing.dataset_id, task.image_id)
    if reason is not None:
        await return_task(session, task, image, reason)
        submission.status = "rejected"
        submission.reject_reason = reason
    else:
        if await changed_image_boxes(session, task, image) is not None:
            raise HTTPException(409, {
                "code": "image_changed",
                "message": "나눠 준 뒤 데이터셋에서 이 그림의 라벨이 바뀌어 승인할 수 없어요. 반려하면 바뀐 라벨 위에서 다시 그리게 돼요.",
            })
        _, classes = await _catalog(session, listing.dataset_id)
        boxes = [BoxInput.model_validate(box) for box in submission.boxes]
        validate_annotation_boxes(boxes, label_type, classes)
        image.label_status = "labeled"
        image.assignee_id = image.assigned_at = None
        await save_annotation_boxes(session, listing.dataset_id, image, boxes)
        submission.status = task.status = "approved"
        session.add(LabelingCredit(submission_id=submission_id, user_id=task.user_id, credits=submission.credits))
    submission.reviewed_at = func.now()
    row = (await session.execute(_reviews().where(target))).mappings().one()
    await session.commit()
    return _review_row(row, directory)


@review.post("/submissions/{submission_id}/approve")
async def approve(submission_id: Id, request: Request, session: Session):
    return await _decide(session, request, submission_id, None)


@review.post("/submissions/{submission_id}/reject")
async def reject(submission_id: Id, body: Rejection, request: Request, session: Session):
    return await _decide(session, request, submission_id, body.reason)


@review.get("/users")
async def users(request: Request, session: Session):
    rows = (await session.execute(select(
        LabelingCredit.user_id, func.sum(LabelingCredit.credits).label("credits"),
        func.count().label("approved_images"), func.sum(LabelingSubmission.counted_objects).label("approved_objects"),
    ).join(LabelingSubmission).group_by(LabelingCredit.user_id).order_by(LabelingCredit.user_id))).mappings().all()
    await session.close()
    directory = await _directory(request) if rows else {}
    return {"users": [{**row, **_identity(directory, row.user_id)} for row in rows]}

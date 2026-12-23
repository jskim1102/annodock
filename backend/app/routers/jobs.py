"""Upload progress and import-issue query endpoints."""

from __future__ import annotations

import re
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.db import get_session
from app.deps import CurrentUserDep, CurrentWorkspaceDep, EditorWorkspaceDep
from app.models import Dataset, ImportIssue, Project, ProjectClass, UploadJob
from app.services.class_resolution import (
    PLAN_VERSION,
    POLYGON_KEY,
    ClassEntry,
    UploadClassMapping,
    build_class_resolution_plan,
    validate_class_resolutions,
)
from app.services.jobs import enqueue_upload_batch_job
from app.services.labels import class_catalog_issue
from app.services.upload_drafts import has_upload_labels
from app.services.uploads import polygon_sample_path


router = APIRouter(tags=["jobs"])
Session = Annotated[AsyncSession, Depends(get_session)]


class ClassNameConflictResponse(BaseModel):
    key: str
    class_id: int
    source_path: str
    project_name: str
    uploaded_name: str


class PolygonSampleResponse(BaseModel):
    image_path: str
    # objects -> parts -> flat normalized x, y pairs
    objects: list[list[list[float]]]
    has_image: bool


class PolygonConversionResponse(BaseModel):
    """Polygon labels uploaded to a bbox project; the user chooses convert or skip."""

    key: str
    objects: int
    files: int
    decided: Literal["convert", "skip"] | None = None
    sample: PolygonSampleResponse | None = None


class ClassResolutionPlanResponse(BaseModel):
    version: int | None = None
    mappings: list[UploadClassMapping] | None = None
    revision: str
    conflicts: list[ClassNameConflictResponse]
    project_classes: list[ClassEntry] | None = None
    uploaded_classes: list[ClassEntry] | None = None
    polygon_conversion: PolygonConversionResponse | None = None


class JobDatasetResponse(BaseModel):
    id: int
    name: str
    status: Literal["pending", "processing", "ready", "failed"]
    image_count: int
    annotation_count: int
    class_count: int
    part_index: int | None
    part_count: int | None


class JobResponse(BaseModel):
    job_id: int
    state: Literal[
        "queued",
        "running",
        "awaiting_class_resolution",
        "done",
        "failed",
    ]
    total: int
    processed: int
    failed: int
    image_total: int
    image_processed: int
    phase: str
    class_resolution: ClassResolutionPlanResponse | None
    has_label_source: bool | None = None
    datasets: list[JobDatasetResponse]


class ClassResolutionChoice(BaseModel):
    key: str = Field(min_length=1, max_length=255)
    action: Literal["map", "add", "drop", "convert", "skip"]
    project_class_id: int | None = Field(default=None, strict=True, ge=0)


class ClassResolutionRequest(BaseModel):
    revision: str = Field(min_length=64, max_length=64)
    resolutions: list[ClassResolutionChoice] = Field(max_length=10_000)


class JobAccepted(BaseModel):
    job_id: int


class IssueResponse(BaseModel):
    kind: Literal[
        "image_without_label",
        "empty_label",
        "label_without_image",
        "broken_image",
        "broken_label",
        "label_type_mismatch",
        "rejected_file",
        "duplicate_skipped",
        "ignored_file",
        "class_conflict",
        "class_registered",
        "upload_lock_retry",
    ]
    path: str
    detail: str

    @classmethod
    def from_row(cls, row: ImportIssue) -> IssueResponse:
        # Older uploads recorded new classes and ignored names under the same kind.
        if row.kind == "class_conflict":
            legacy = re.fullmatch(
                r"id (\d+): (?:uploaded class '(.*)' registered|existing '(.*)' kept; uploaded class '(.*)' ignored)"
                r"(?:; uploaded class count (\d+) exceeds existing (\d+))?", row.detail, re.DOTALL,
            )
            if legacy:
                class_id, registered, existing, ignored, uploaded_count, existing_count = legacy.groups()
                issue = class_catalog_issue(
                    row.path, int(class_id), ignored if registered is None else registered, existing,
                    int(uploaded_count or 0), int(existing_count or 0),
                )
                return cls(kind=issue.kind, path=issue.path, detail=issue.detail)
        return cls(kind=row.kind, path=row.path, detail=row.detail)


class IssuePage(BaseModel):
    items: list[IssueResponse]
    total: int | None
    next_after_id: int | None = None


def _upload_readable_by(user_id: int):
    return or_(Dataset.is_placeholder.is_(False), Dataset.created_by.is_(None), Dataset.created_by == user_id)


@router.get(
    "/api/jobs/{job_id}",
    response_model=JobResponse,
    response_model_exclude_none=True,
)
async def get_job(
    job_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
    current_user: CurrentUserDep,
) -> JobResponse:
    result = await session.execute(
        select(UploadJob, Dataset)
        .join(Dataset, Dataset.id == UploadJob.dataset_id)
        # The polling response never needs the potentially large upload_ids
        # manifest or previously submitted class resolutions.
        .options(load_only(
            UploadJob.id, UploadJob.state, UploadJob.phase, UploadJob.total,
            UploadJob.processed, UploadJob.failed, UploadJob.image_total,
            UploadJob.image_processed, UploadJob.class_resolution_plan,
        ))
        .where(
            UploadJob.id == job_id,
            Dataset.workspace_id == current_workspace.id,
            _upload_readable_by(current_user.id),
        )
    )
    row = result.one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail="작업을 찾을 수 없습니다.")
    job, dataset = row
    if dataset.upload_group_id is None:
        datasets = [dataset]
    else:
        datasets = list(
            (
                await session.scalars(
                    select(Dataset)
                    .where(
                        Dataset.workspace_id == current_workspace.id,
                        Dataset.upload_group_id == dataset.upload_group_id,
                        _upload_readable_by(current_user.id),
                    )
                    .order_by(Dataset.upload_part_index)
                )
            ).all()
        )
    return JobResponse(
        job_id=job.id,
        state=job.state,
        total=job.total,
        processed=job.processed,
        failed=job.failed,
        image_total=job.image_total,
        image_processed=job.image_processed,
        phase=job.phase,
        has_label_source=await has_upload_labels(session, datasets)
        if job.state == "done" and dataset.is_placeholder else None,
        class_resolution=(
            job.class_resolution_plan
            if job.state == "awaiting_class_resolution"
            else None
        ),
        datasets=[
            JobDatasetResponse(
                id=item.id,
                name=item.name,
                status=item.status,
                image_count=item.image_count,
                annotation_count=item.annotation_count,
                class_count=item.class_count,
                part_index=item.upload_part_index,
                part_count=item.upload_part_count,
            )
            for item in datasets
        ],
    )


@router.get("/api/jobs/{job_id}/polygon-sample")
async def get_polygon_sample(
    job_id: int,
    request: Request,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
    current_user: CurrentUserDep,
) -> FileResponse:
    """Serve the preview image shown with a paused upload's polygon question."""

    job = await session.scalar(
        select(UploadJob)
        .join(Dataset, Dataset.id == UploadJob.dataset_id)
        .where(
            UploadJob.id == job_id,
            Dataset.workspace_id == current_workspace.id,
            _upload_readable_by(current_user.id),
        )
    )
    plan = (
        job.class_resolution_plan
        if job is not None and job.state == "awaiting_class_resolution"
        else None
    )
    polygon = plan.get(POLYGON_KEY) if isinstance(plan, dict) else None
    sample = polygon.get("sample") if isinstance(polygon, dict) else None
    if (
        not isinstance(sample, dict)
        or sample.get("has_image") is not True
        or not job.upload_ids
    ):
        raise HTTPException(status_code=404, detail="미리보기를 찾을 수 없습니다.")
    path = polygon_sample_path(request.app.state.settings, job.upload_ids[0])
    if not path.is_file():
        raise HTTPException(status_code=404, detail="미리보기를 찾을 수 없습니다.")
    return FileResponse(
        path,
        media_type="image/jpeg",
        headers={"Cache-Control": "private, no-store"},
    )


@router.post(
    "/api/jobs/{job_id}/class-resolution",
    status_code=202,
    response_model=JobAccepted,
)
async def resolve_class_conflicts(
    job_id: int,
    body: ClassResolutionRequest,
    request: Request,
    session: Session,
    current_workspace: EditorWorkspaceDep,
) -> JobAccepted:
    job_ref = await session.scalar(
        select(UploadJob)
        .join(Dataset, Dataset.id == UploadJob.dataset_id)
        .where(
            UploadJob.id == job_id,
            Dataset.workspace_id == current_workspace.id,
        )
    )
    if job_ref is None:
        raise HTTPException(status_code=404, detail="작업을 찾을 수 없습니다.")

    # Resolve the parent without a row lock, then follow Project -> Dataset -> Job.
    project_id = await session.scalar(select(Dataset.project_id).where(
        Dataset.id == job_ref.dataset_id, Dataset.workspace_id == current_workspace.id,
    ))
    if project_id is None:
        raise HTTPException(status_code=404, detail="작업을 찾을 수 없습니다.")
    project = await session.scalar(select(Project).where(
        Project.id == project_id, Project.workspace_id == current_workspace.id,
    ).with_for_update())
    if project is None:
        raise HTTPException(status_code=404, detail="프로젝트를 찾을 수 없습니다.")
    dataset = await session.scalar(select(Dataset).where(
        Dataset.id == job_ref.dataset_id, Dataset.project_id == project.id,
        Dataset.workspace_id == current_workspace.id,
    ).with_for_update().execution_options(populate_existing=True))
    if dataset is None:
        raise HTTPException(status_code=404, detail="작업을 찾을 수 없습니다.")
    job = await session.scalar(
        select(UploadJob)
        .where(
            UploadJob.id == job_id,
            UploadJob.dataset_id == dataset.id,
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if job is None:
        raise HTTPException(status_code=404, detail="작업을 찾을 수 없습니다.")
    if (
        job.state != "awaiting_class_resolution"
        or not isinstance(job.class_resolution_plan, dict)
    ):
        raise HTTPException(
            status_code=409,
            detail="클래스 선택을 기다리는 작업이 아닙니다.",
        )

    plan = job.class_resolution_plan
    if body.revision != plan.get("revision"):
        raise HTTPException(
            status_code=409,
            detail="클래스 정보가 변경되었습니다. 다시 확인해 주세요.",
        )
    serialized = [item.model_dump(exclude_none=True) for item in body.resolutions]
    if plan.get("version") != PLAN_VERSION:
        # An empty submission asks the worker to rebuild legacy plans from source.
        if serialized:
            raise HTTPException(status_code=409, detail="클래스 정보를 다시 불러와 주세요.")
    else:
        try:
            validate_class_resolutions(plan, serialized)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

        if plan["mappings"]:
            project_classes = dict((await session.execute(
                select(ProjectClass.class_id, ProjectClass.name)
                .where(ProjectClass.project_id == project.id).with_for_update()
            )).all())
            if project_classes != {row["class_id"]: row["name"] for row in plan["project_classes"]}:
                job.class_resolution_plan = build_class_resolution_plan(
                    dataset_id=dataset.id, project_id=project.id, project_classes=project_classes,
                    uploaded_classes={row["uploaded_class_id"]: row["uploaded_name"] for row in plan["mappings"]},
                    class_sources={row["uploaded_class_id"]: row["source_path"] for row in plan["mappings"]},
                    polygon=plan.get(POLYGON_KEY), reconfirm=True,
                )
                await session.commit()
                raise HTTPException(status_code=409, detail="프로젝트 클래스가 변경되었습니다. 다시 확인해 주세요.")

    upload_ids = list(job.upload_ids)
    if request.app.state.auto_start_jobs and not upload_ids:
        raise HTTPException(
            status_code=409,
            detail="업로드 원본을 찾을 수 없습니다. 다시 업로드해 주세요.",
        )
    job.class_resolutions = serialized or None
    job.state = "queued"
    job.phase = "uploading"
    await session.commit()

    if request.app.state.auto_start_jobs:
        enqueue_upload_batch_job(request.app, job.id, upload_ids, resume=True)
    return JobAccepted(job_id=job.id)


@router.get(
    "/api/datasets/{dataset_id}/issues",
    response_model=IssuePage,
    response_model_exclude_unset=True,
)
async def get_issues(
    dataset_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
    current_user: CurrentUserDep,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=1000)] = 100,
    after_id: Annotated[int | None, Query(ge=0)] = None,
) -> IssuePage:
    dataset_exists = await session.scalar(
        select(Dataset.id).where(
            Dataset.id == dataset_id,
            Dataset.workspace_id == current_workspace.id,
            _upload_readable_by(current_user.id),
        )
    )
    if dataset_exists is None:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
    predicate = UploadJob.dataset_id == dataset_id
    query = (
        select(ImportIssue)
        .join(UploadJob, UploadJob.id == ImportIssue.job_id)
        .where(predicate)
        .order_by(ImportIssue.id)
    )
    # Upload completion reads all pages sequentially. Seek past the last
    # issue and fetch one extra row instead of counting every page again.
    if after_id is not None:
        if offset:
            raise HTTPException(status_code=422, detail="offset과 after_id를 함께 사용할 수 없습니다.")
        rows = (await session.scalars(query.where(ImportIssue.id > after_id).limit(limit + 1))).all()
        return IssuePage(
            items=[IssueResponse.from_row(row) for row in rows[:limit]],
            total=None,
            next_after_id=rows[limit - 1].id if len(rows) > limit else None,
        )
    total = await session.scalar(
        select(func.count(ImportIssue.id))
        .join(UploadJob, UploadJob.id == ImportIssue.job_id)
        .where(predicate)
    )
    rows = (await session.scalars(query.offset(offset).limit(limit))).all()
    return IssuePage(
        items=[IssueResponse.from_row(row) for row in rows],
        total=total or 0,
    )

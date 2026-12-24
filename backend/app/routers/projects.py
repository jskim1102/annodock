"""Workspace-scoped project hierarchy and project-level class catalogs."""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import case, delete, func, select, tuple_, update
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.db import get_session, is_lock_not_available, set_local_lock_timeout
from app.deps import (
    CurrentUserDep, CurrentWorkspaceDep, EditorWorkspaceDep,
    LockedOwnerWorkspaceDep, OwnerWorkspaceDep, find_personal_workspace,
)
from app.models import (
    Annotation,
    Dataset,
    DatasetClass,
    DatasetMergeSource,
    ExportArtifact,
    Image,
    MediaObject,
    Project,
    ProjectClass,
    UploadJob,
    UploadSession,
    Workspace,
)
from app.services.assignments import image_order
from app.services.cleanup import contained_training_run_path
from app.services.dataset_deletion import dataset_deletion_path, ensure_no_auto_labels
from app.services.labeling_work import ensure_class_ids_can_change
from app.services.quota import (
    apply_dataset_storage_release,
    decrease_bytes_used,
    plan_dataset_storage_release,
    run_accounted_bytes,
)
from app.services.project_merge import (
    ProjectMergeClassPlan,
    ProjectMergeClassSource as ProjectMergeClassSourcePlan,
    ProjectMergeConflict,
    ProjectMergeNotFound,
    merge_projects as merge_projects_service,
)
from app.services.project_transfer import lock_project_runs, training_project_scope, transfer_project
from app.services.storage import (
    commit_deletions,
    stage_deletions_async,
)
from app.services.uploads import existing_upload_directories


router = APIRouter(prefix="/api/projects", tags=["projects"])
Session = Annotated[AsyncSession, Depends(get_session)]
DatasetStatus = Literal["pending", "processing", "ready", "failed"]
ACTIVE_JOB_STATES = ("queued", "running", "awaiting_class_resolution")


class ProjectClassCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=255)
    color: str = Field(pattern=r"^#[0-9a-fA-F]{6}$")

    @field_validator("name")
    @classmethod
    def normalize_name(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("name must not be blank")
        if "\x00" in normalized:
            raise ValueError("name must not contain null bytes")
        return normalized

    @field_validator("color")
    @classmethod
    def normalize_color(cls, value: str) -> str:
        return value.upper()


class ProjectCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=255)
    label_type: Literal["bbox", "polygon"] = "bbox"
    classes: list[ProjectClassCreate] = Field(default_factory=list, max_length=200)

    @field_validator("name")
    @classmethod
    def normalize_name(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("name must not be blank")
        if "\x00" in normalized:
            raise ValueError("name must not contain null bytes")
        return normalized

    @model_validator(mode="after")
    def reject_duplicate_classes(self) -> ProjectCreate:
        names = [item.name for item in self.classes]
        if len(names) != len(set(names)):
            raise ValueError("class names must be unique")
        return self


class ProjectName(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=255)

    @field_validator("name")
    @classmethod
    def normalize_name(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("name must not be blank")
        if "\x00" in normalized:
            raise ValueError("name must not contain null bytes")
        return normalized


class ProjectTransferRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_workspace_id: int = Field(gt=0, le=2**31 - 1, strict=True)


class ProjectTransferResult(BaseModel):
    project_id: int
    workspace_id: int
    moved_bytes: int


class ProjectMergeClassSource(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: int = Field(gt=0)
    class_id: int = Field(ge=0)


class ProjectMergeClass(ProjectClassCreate):
    sources: list[ProjectMergeClassSource] = Field(min_length=1, max_length=200)


class ProjectMergeProject(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project_id: int = Field(gt=0)
    expected_updated_at: datetime


class ProjectMergeRequest(ProjectName):
    projects: list[ProjectMergeProject] = Field(min_length=2, max_length=50)
    classes: list[ProjectMergeClass] = Field(default_factory=list, max_length=200)

    @model_validator(mode="after")
    def validate_merge_plan(self) -> ProjectMergeRequest:
        project_ids = [item.project_id for item in self.projects]
        if len(project_ids) != len(set(project_ids)):
            raise ValueError("projects must be unique")
        selected_project_ids = set(project_ids)
        class_names = [item.name for item in self.classes]
        if len(class_names) != len(set(class_names)):
            raise ValueError("class names must be unique")
        source_keys = [
            (source.project_id, source.class_id)
            for item in self.classes
            for source in item.sources
        ]
        if len(source_keys) != len(set(source_keys)):
            raise ValueError("class sources must be unique")
        if any(
            source_project_id not in selected_project_ids
            for source_project_id, _class_id in source_keys
        ):
            raise ValueError("class sources must belong to selected projects")
        return self


class ProjectClassRow(BaseModel):
    class_id: int
    name: str
    color: str


class DatasetCatalogVersion(BaseModel):
    dataset_id: int
    catalog_version: int


class ProjectClassUpdated(ProjectClassRow):
    catalog_versions: list[DatasetCatalogVersion]


class ProjectClassReplacement(ProjectClassCreate):
    # Existing IDs must appear exactly once; null denotes a new catalog entry.
    class_id: int | None = Field(ge=0)


class ProjectClassBulkUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_updated_at: datetime
    classes: list[ProjectClassReplacement] = Field(min_length=1, max_length=200)


class ProjectClassList(BaseModel):
    classes: list[ProjectClassRow]
    catalog_versions: list[DatasetCatalogVersion]


class ActiveJobRow(BaseModel):
    job_id: int
    state: Literal["queued", "running", "awaiting_class_resolution"]
    phase: str
    total: int
    processed: int
    failed: int


class DatasetProgressSummary(BaseModel):
    total: int
    unlabeled: int
    in_progress: int
    labeled: int


class ProjectDatasetSourceRow(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    project_id: int
    name: str
    image_count: int
    labeled_image_count: int
    progress: DatasetProgressSummary
    annotation_count: int
    class_count: int
    storage_bytes: int
    physical_storage_bytes: int
    created_at: datetime
    status: DatasetStatus
    is_merged: bool
    merge_purpose: Literal["merge", "train"] | None
    is_purchased: bool
    labeling_confirmed_at: datetime | None
    active_job: ActiveJobRow | None


class ProjectDatasetRow(ProjectDatasetSourceRow):
    thumbnail_image_id: int | None
    source_datasets: list[ProjectDatasetSourceRow]


class ProjectSummary(BaseModel):
    name: str
    label_type: Literal["bbox", "polygon"]
    classes: list[ProjectClassRow]


class UploadDatasetName(BaseModel):
    name: str


class UploadProjectSummary(ProjectSummary):
    id: int
    updated_at: datetime
    datasets: list[UploadDatasetName]


class TransferredTeam(BaseModel):
    id: int
    name: str


class ProjectRow(BaseModel):
    id: int
    name: str
    label_type: Literal["bbox", "polygon"]
    created_at: datetime
    updated_at: datetime
    archived: bool
    dataset_count: int
    image_count: int
    annotation_count: int
    class_count: int
    classes: list[ProjectClassRow]
    datasets: list[ProjectDatasetRow]
    transferred_team: TransferredTeam | None = Field(default=None, exclude_if=lambda team: team is None)
    can_return_to_personal: bool = Field(default=False, exclude_if=lambda value: not value)


class ProjectPage(BaseModel):
    items: list[ProjectRow]
    total: int


class ProjectClassImageCountRow(ProjectClassRow):
    image_count: int


class ProjectClassImageCountPage(BaseModel):
    items: list[ProjectClassImageCountRow]


class ProjectRenamed(BaseModel):
    id: int
    name: str
    updated_at: datetime


class ProjectClassUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=255)
    color: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")

    expected_catalog_version: int | None = Field(default=None, ge=0, strict=True)
    dataset_id: int | None = Field(default=None, gt=0, strict=True)

    @field_validator("name")
    @classmethod
    def normalize_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not normalized:
            raise ValueError("name must not be blank")
        if "\x00" in normalized:
            raise ValueError("name must not contain null bytes")
        return normalized

    @field_validator("color")
    @classmethod
    def normalize_color(cls, value: str | None) -> str | None:
        return value.upper() if value is not None else None

    @model_validator(mode="after")
    def require_any_field(self) -> ProjectClassUpdate:
        if self.name is None and self.color is None:
            raise ValueError("name 또는 color 중 하나는 필요합니다")
        if self.expected_catalog_version is not None and self.dataset_id is None:
            raise ValueError("expected_catalog_version에는 dataset_id가 필요합니다")
        return self


def _active_job(job: UploadJob | None) -> ActiveJobRow | None:
    if job is None:
        return None
    return ActiveJobRow(
        job_id=job.id,
        state=job.state,
        phase=job.phase,
        total=job.total,
        processed=job.processed,
        failed=job.failed,
    )


async def _project_rows(
    session: AsyncSession,
    workspace_id: int,
    *,
    project_id: int | None = None,
    include_transferred_for: int | None = None,
    return_for: int | None = None,
) -> list[ProjectRow]:
    scope = (training_project_scope(workspace_id, include_transferred_for)
             if include_transferred_for is not None else Project.workspace_id == workspace_id)
    statement = select(Project, Workspace.name).join(Workspace, Workspace.id == Project.workspace_id).where(scope)
    if project_id is not None:
        statement = statement.where(Project.id == project_id)
    projects = (await session.execute(statement.order_by(Project.created_at.desc(), Project.id.desc()))).all()
    if not projects:
        return []

    personal = None
    if return_for is not None and any(project.personal_workspace_id is not None for project, _ in projects):
        personal = await find_personal_workspace(session, return_for)
    project_ids = [project.id for project, _ in projects]
    dataset_scope = tuple_(Dataset.project_id, Dataset.workspace_id).in_(
        [(project.id, project.workspace_id) for project, _ in projects]
    )
    latest_active_job_id = (
        select(func.max(UploadJob.id))
        .where(
            UploadJob.dataset_id == Dataset.id,
            UploadJob.state.in_(ACTIVE_JOB_STATES),
        )
        .correlate(Dataset)
        .scalar_subquery()
    )
    # Avoid loading the upload manifest when only job counters are displayed.
    job_fields = load_only(
        UploadJob.id, UploadJob.state, UploadJob.phase,
        UploadJob.total, UploadJob.processed, UploadJob.failed,
    )
    first_image_id = (
        select(Image.id)
        .where(Image.dataset_id == Dataset.id)
        .order_by(*image_order())
        .limit(1)
        .correlate(Dataset)
        .scalar_subquery()
    )
    source_dataset_ids = select(DatasetMergeSource.source_dataset_id)
    dataset_rows = (
        await session.execute(
            select(
                Dataset, UploadJob,
                case((Dataset.status == "ready", first_image_id)).label("thumbnail_image_id"),
            )
            .options(job_fields)
            .outerjoin(UploadJob, UploadJob.id == latest_active_job_id)
            .where(
                dataset_scope,
                Dataset.is_placeholder.is_(False),
                ~Dataset.id.in_(source_dataset_ids),
            )
            .order_by(
                Dataset.created_at.desc(),
                Dataset.upload_group_id.desc().nulls_last(),
                Dataset.upload_part_index.asc().nulls_last(),
                Dataset.id.desc(),
            )
        )
    ).all()
    visible_dataset_ids = [dataset.id for dataset, _, _ in dataset_rows]
    source_rows = (
        (
            await session.execute(
                select(
                    DatasetMergeSource.merged_dataset_id,
                    Dataset,
                    UploadJob,
                )
                .join(
                    Dataset,
                    Dataset.id == DatasetMergeSource.source_dataset_id,
                )
                .options(job_fields)
                .outerjoin(UploadJob, UploadJob.id == latest_active_job_id)
                .where(
                    DatasetMergeSource.merged_dataset_id.in_(
                        visible_dataset_ids
                    ),
                    dataset_scope,
                    Dataset.is_placeholder.is_(False),
                )
                .order_by(
                    DatasetMergeSource.merged_dataset_id,
                    DatasetMergeSource.position,
                )
            )
        ).all()
        if visible_dataset_ids
        else []
    )
    class_rows = (
        await session.scalars(
            select(ProjectClass)
            .where(ProjectClass.project_id.in_(project_ids), ProjectClass.upload_dataset_id.is_(None))
            .order_by(ProjectClass.project_id, ProjectClass.class_id)
        )
    ).all()
    counted_dataset_ids = visible_dataset_ids + [
        source_dataset.id for _, source_dataset, _ in source_rows
    ]
    # An empty image can be marked complete, and a draft can already have boxes.
    # Keep annotation coverage independent of the assignment workflow.
    image_bytes = Image.original_bytes + Image.display_bytes + Image.thumb_bytes
    image_stats = {}
    if counted_dataset_ids:
        stats = await session.execute(
            select(
                Image.dataset_id,
                func.count().filter(Image.box_count > 0).label("with_boxes"),
                func.count().label("total"),
                func.count().filter(Image.label_status == "unlabeled").label("unlabeled"),
                func.count().filter(Image.label_status == "in_progress").label("in_progress"),
                func.count().filter(Image.label_status == "labeled").label("labeled"),
                func.sum(image_bytes).label("image_bytes"),
                func.sum(image_bytes).filter(Image.media_object_id.is_(None)).label("legacy_bytes"),
            )
            .where(Image.dataset_id.in_(counted_dataset_ids))
            .group_by(Image.dataset_id)
        )
        image_stats = {row.dataset_id: row for row in stats}
    media_storage_bytes: dict[int, int] = (
        dict(
            (
                await session.execute(
                    select(
                        MediaObject.created_by_dataset_id,
                        func.coalesce(
                            func.sum(
                                MediaObject.original_bytes
                                + MediaObject.display_bytes
                                + MediaObject.thumb_bytes
                            ),
                            0,
                        ),
                    )
                    .where(
                        MediaObject.created_by_dataset_id.in_(
                            counted_dataset_ids
                        )
                    )
                    .group_by(MediaObject.created_by_dataset_id)
                )
            ).all()
        )
        if counted_dataset_ids
        else {}
    )
    export_storage_bytes: dict[int, int] = (
        dict(
            (
                await session.execute(
                    select(
                        ExportArtifact.dataset_id,
                        func.coalesce(
                            func.sum(ExportArtifact.archive_bytes),
                            0,
                        ),
                    )
                    .where(
                        ExportArtifact.dataset_id.in_(counted_dataset_ids)
                    )
                    .group_by(ExportArtifact.dataset_id)
                )
            ).all()
        )
        if counted_dataset_ids
        else {}
    )

    def dataset_fields(dataset: Dataset, job: UploadJob | None) -> dict:
        stats = image_stats.get(dataset.id)
        export_bytes = int(export_storage_bytes.get(dataset.id, 0))
        return dict(
            id=dataset.id,
            project_id=dataset.project_id,
            name=dataset.name,
            image_count=dataset.image_count,
            labeled_image_count=stats.with_boxes if stats else 0,
            progress=DatasetProgressSummary(
                total=stats.total if stats else 0,
                unlabeled=stats.unlabeled if stats else 0,
                in_progress=stats.in_progress if stats else 0,
                labeled=stats.labeled if stats else 0,
            ),
            annotation_count=dataset.annotation_count,
            class_count=dataset.class_count,
            storage_bytes=(int(stats.image_bytes) if stats else 0) + export_bytes,
            physical_storage_bytes=(
                (int(stats.legacy_bytes or 0) if stats else 0)
                + int(media_storage_bytes.get(dataset.id, 0))
                + export_bytes
            ),
            created_at=dataset.created_at,
            status=dataset.status,
            is_merged=dataset.is_merged,
            merge_purpose=dataset.merge_purpose,
            is_purchased=dataset.is_purchased,
            labeling_confirmed_at=dataset.labeling_confirmed_at,
            active_job=_active_job(job),
        )

    sources_by_merged_id: dict[int, list[ProjectDatasetSourceRow]] = {}
    for merged_dataset_id, source_dataset, source_job in source_rows:
        sources_by_merged_id.setdefault(merged_dataset_id, []).append(
            ProjectDatasetSourceRow(**dataset_fields(source_dataset, source_job))
        )

    datasets_by_project: dict[int, list[ProjectDatasetRow]] = {}
    for dataset, job, thumbnail_image_id in dataset_rows:
        datasets_by_project.setdefault(dataset.project_id, []).append(
            ProjectDatasetRow(
                **dataset_fields(dataset, job),
                thumbnail_image_id=thumbnail_image_id,
                source_datasets=sources_by_merged_id.get(dataset.id, []),
            )
        )
    classes_by_project: dict[int, list[ProjectClassRow]] = {}
    for item in class_rows:
        classes_by_project.setdefault(item.project_id, []).append(
            ProjectClassRow(
                class_id=item.class_id,
                name=item.name,
                color=item.color,
            )
        )

    rows: list[ProjectRow] = []
    for project, workspace_name in projects:
        datasets = datasets_by_project.get(project.id, [])
        classes = classes_by_project.get(project.id, [])
        rows.append(
            ProjectRow(
                id=project.id,
                name=project.name,
                label_type=project.label_type,
                created_at=project.created_at,
                updated_at=project.updated_at,
                archived=project.archived_at is not None,
                dataset_count=len(datasets),
                image_count=sum(item.image_count for item in datasets),
                annotation_count=sum(
                    item.annotation_count for item in datasets
                ),
                class_count=len(classes),
                classes=classes,
                datasets=datasets,
                transferred_team=TransferredTeam(id=project.workspace_id, name=workspace_name)
                if project.workspace_id != workspace_id else None,
                can_return_to_personal=personal is not None and project.personal_workspace_id == personal.id,
            )
        )
    return rows


async def _owned_project_or_404(
    session: AsyncSession,
    project_id: int,
    workspace_id: int,
    *,
    for_update: bool = False,
    nowait: bool = False,
) -> Project:
    statement = select(Project).where(
        Project.id == project_id,
        Project.workspace_id == workspace_id,
    )
    if for_update:
        statement = statement.with_for_update(nowait=nowait)
    project = await session.scalar(statement)
    if project is None:
        raise HTTPException(status_code=404, detail="프로젝트를 찾을 수 없습니다.")
    return project


@router.post("", status_code=201, response_model=ProjectRow)
async def create_project(
    body: ProjectCreate,
    session: Session,
    current_workspace: EditorWorkspaceDep,
) -> ProjectRow:
    project = Project(workspace_id=current_workspace.id, name=body.name, label_type=body.label_type)
    session.add(project)
    try:
        await session.flush()
        session.add_all(
            [
                ProjectClass(
                    project_id=project.id,
                    class_id=class_id,
                    name=item.name,
                    color=item.color,
                )
                for class_id, item in enumerate(body.classes)
            ]
        )
        await session.commit()
    except IntegrityError as error:
        await session.rollback()
        raise HTTPException(
            status_code=409,
            detail="이미 있는 프로젝트 또는 클래스 이름입니다.",
        ) from error

    rows = await _project_rows(
        session,
        current_workspace.id,
        project_id=project.id,
    )
    return rows[0]


@router.post("/{project_id}/transfer", response_model=ProjectTransferResult)
async def move_project(
    project_id: int,
    body: ProjectTransferRequest,
    request: Request,
    session: Session,
    current_workspace: OwnerWorkspaceDep,
    current_user: CurrentUserDep,
) -> ProjectTransferResult:
    await set_local_lock_timeout(session)
    try:
        result = await transfer_project(
            session, project_id=project_id, source_workspace_id=current_workspace.id,
            target_workspace_id=body.target_workspace_id, user_id=current_user.id,
            settings=request.app.state.settings,
        )
        await session.commit()
    except DBAPIError as error:
        if not is_lock_not_available(error):
            raise
        raise HTTPException(409, "다른 작업이 진행 중입니다. 잠시 후 다시 시도해 주세요.") from error
    return ProjectTransferResult(**result)


@router.post("/merge", status_code=201, response_model=ProjectRow)
async def create_merged_project(
    body: ProjectMergeRequest,
    session: Session,
    current_workspace: LockedOwnerWorkspaceDep,
) -> ProjectRow:
    try:
        result = await merge_projects_service(
            session,
            name=body.name,
            project_revisions={
                item.project_id: item.expected_updated_at
                for item in body.projects
            },
            classes=tuple(
                ProjectMergeClassPlan(
                    name=item.name,
                    color=item.color,
                    sources=tuple(
                        ProjectMergeClassSourcePlan(
                            project_id=source.project_id,
                            class_id=source.class_id,
                        )
                        for source in item.sources
                    ),
                )
                for item in body.classes
            ),
            workspace_id=current_workspace.id,
        )
    except ProjectMergeNotFound as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except ProjectMergeConflict as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    except IntegrityError as error:
        raise HTTPException(
            status_code=409,
            detail="프로젝트가 변경되었거나 이미 있는 프로젝트 이름입니다.",
        ) from error

    rows = await _project_rows(
        session,
        current_workspace.id,
        project_id=result.project_id,
    )
    if not rows:
        raise HTTPException(status_code=500, detail="통합 프로젝트를 불러오지 못했습니다.")
    return rows[0]


@router.get("", response_model=ProjectPage)
async def list_projects(
    session: Session,
    current_workspace: CurrentWorkspaceDep,
    current_user: CurrentUserDep,
    include_transferred: bool = False,
) -> ProjectPage:
    rows = await _project_rows(
        session, current_workspace.id,
        include_transferred_for=current_user.id if include_transferred and current_workspace.kind == "personal" else None,
        return_for=current_user.id if current_workspace.kind == "team" and current_workspace.role == "owner" else None,
    )
    return ProjectPage(items=rows, total=len(rows))


@router.get("/active-jobs")
async def active_project_jobs(
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> dict[int, str]:
    """Check visible job transitions without aggregating the workspace's images."""
    rows = await session.execute(
        select(UploadJob.id, UploadJob.state)
        .join(Dataset, Dataset.id == UploadJob.dataset_id)
        .where(
            Dataset.workspace_id == current_workspace.id,
            Dataset.is_placeholder.is_(False),
            UploadJob.state.in_(ACTIVE_JOB_STATES),
        )
    )
    return dict(rows.all())


@router.get(
    "/{project_id}/class-image-counts",
    response_model=ProjectClassImageCountPage,
)
async def get_project_class_image_counts(
    project_id: int,
    dataset_ids: Annotated[list[int], Query(min_length=1, max_length=200)],
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> ProjectClassImageCountPage:
    await _owned_project_or_404(session, project_id, current_workspace.id)
    selected_dataset_ids = list(dict.fromkeys(dataset_ids))
    selected_count = await session.scalar(
        select(func.count())
        .select_from(Dataset)
        .where(
            Dataset.id.in_(selected_dataset_ids),
            Dataset.project_id == project_id,
            Dataset.workspace_id == current_workspace.id,
            Dataset.status == "ready",
            Dataset.is_placeholder.is_(False),
        )
    )
    if selected_count != len(selected_dataset_ids):
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")

    counts = (
        select(
            Annotation.class_id.label("class_id"),
            func.count(func.distinct(Image.id)).label("image_count"),
        )
        .select_from(Annotation)
        .join(Image, Image.id == Annotation.image_id)
        .where(Image.dataset_id.in_(selected_dataset_ids))
        .group_by(Annotation.class_id)
        .subquery()
    )
    rows = (
        await session.execute(
            select(
                ProjectClass,
                func.coalesce(counts.c.image_count, 0),
            )
            .outerjoin(counts, counts.c.class_id == ProjectClass.class_id)
            .where(ProjectClass.project_id == project_id, ProjectClass.upload_dataset_id.is_(None))
            .order_by(ProjectClass.class_id)
        )
    ).all()
    return ProjectClassImageCountPage(
        items=[
            ProjectClassImageCountRow(
                class_id=project_class.class_id,
                name=project_class.name,
                color=project_class.color,
                image_count=int(image_count),
            )
            for project_class, image_count in rows
        ]
    )


@router.get("/{project_id}/summary", response_model=ProjectSummary)
async def get_project_summary(
    project_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> ProjectSummary:
    project = await _owned_project_or_404(session, project_id, current_workspace.id)
    return ProjectSummary(
        name=project.name, label_type=project.label_type,
        classes=await _summary_classes(session, project.id),
    )


async def _summary_classes(session: AsyncSession, project_id: int) -> list[ProjectClassRow]:
    classes = await session.execute(
        select(ProjectClass.class_id, ProjectClass.name, ProjectClass.color)
        .where(
            ProjectClass.project_id == project_id,
            ProjectClass.upload_dataset_id.is_(None),
        )
        .order_by(ProjectClass.class_id)
    )
    return [ProjectClassRow(**row) for row in classes.mappings()]


@router.get("/{project_id}/upload-summary", response_model=UploadProjectSummary)
async def get_upload_project_summary(
    project_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> UploadProjectSummary:
    project = await _owned_project_or_404(session, project_id, current_workspace.id)
    names = await session.scalars(
        select(Dataset.name).where(
            Dataset.project_id == project.id,
            Dataset.workspace_id == current_workspace.id,
            Dataset.is_placeholder.is_(False),
            ~Dataset.id.in_(select(DatasetMergeSource.source_dataset_id)),
        )
    )
    return UploadProjectSummary(
        id=project.id, name=project.name, label_type=project.label_type, updated_at=project.updated_at,
        classes=await _summary_classes(session, project.id),
        datasets=[UploadDatasetName(name=name) for name in names],
    )


@router.get("/{project_id}", response_model=ProjectRow)
async def get_project(
    project_id: int,
    session: Session,
    current_workspace: CurrentWorkspaceDep,
) -> ProjectRow:
    rows = await _project_rows(
        session,
        current_workspace.id,
        project_id=project_id,
    )
    if not rows:
        raise HTTPException(status_code=404, detail="프로젝트를 찾을 수 없습니다.")
    return rows[0]


@router.patch("/{project_id}", response_model=ProjectRenamed)
async def rename_project(
    project_id: int,
    body: ProjectName,
    session: Session,
    current_workspace: LockedOwnerWorkspaceDep,
) -> ProjectRenamed:
    project = await _owned_project_or_404(
        session,
        project_id,
        current_workspace.id,
        for_update=True,
    )
    updated_at = project.updated_at
    try:
        if project.name != body.name:
            # Return the same version required by the next class edit or merge.
            updated_at = (await session.execute(
                update(Project)
                .where(Project.id == project.id, Project.workspace_id == current_workspace.id)
                .values(name=body.name)
                .returning(Project.updated_at)
            )).scalar_one()
        await session.commit()
    except IntegrityError as error:
        await session.rollback()
        raise HTTPException(
            status_code=409,
            detail="이미 있는 프로젝트 이름입니다.",
        ) from error
    return ProjectRenamed(id=project_id, name=body.name, updated_at=updated_at)


async def _catalog_versions(session: AsyncSession, project_id: int) -> list[DatasetCatalogVersion]:
    rows = (await session.execute(select(Dataset.id, Dataset.class_catalog_version)
        .where(Dataset.project_id == project_id, Dataset.is_placeholder.is_(False)).order_by(Dataset.id))).all()
    return [DatasetCatalogVersion(dataset_id=row.id, catalog_version=row.class_catalog_version) for row in rows]


@router.patch(
    "/{project_id}/classes/{class_id}",
    response_model=ProjectClassUpdated,
)
async def update_project_class(
    project_id: int,
    class_id: int,
    body: ProjectClassUpdate,
    session: Session,
    current_workspace: LockedOwnerWorkspaceDep,
) -> ProjectClassUpdated:
    # 프로젝트 잠금으로 rename 전파와 학습 제출 스냅샷을 직렬화한다
    # (datasets.rename_dataset_class 와 같은 계약).
    try:
        await set_local_lock_timeout(session, timeout_ms=2500)
        project = await _owned_project_or_404(
            session,
            project_id,
            current_workspace.id,
            for_update=True,
        )
        if body.name is not None or body.expected_catalog_version is not None:
            await session.execute(select(Dataset.id).where(
                Dataset.project_id == project_id,
                Dataset.workspace_id == current_workspace.id,
            ).order_by(Dataset.id).with_for_update())
        if body.expected_catalog_version is not None:
            current_version = await session.scalar(select(Dataset.class_catalog_version).where(
                Dataset.id == body.dataset_id, Dataset.project_id == project_id, Dataset.is_placeholder.is_(False),
                Dataset.workspace_id == current_workspace.id,
            ))
            if current_version is None:
                raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
            if body.expected_catalog_version != current_version:
                raise HTTPException(status_code=409, detail={"code": "class_catalog_changed"})
        project_class = await session.get(ProjectClass, (project_id, class_id))
        if project_class is None or project_class.upload_dataset_id is not None:
            raise HTTPException(status_code=404, detail="클래스를 찾을 수 없습니다.")
        try:
            if body.name is not None:
                project_class.name = body.name
                # 프로젝트 안 모든 실데이터셋의 동일 class_id 에 이름 전파
                await session.execute(
                    update(DatasetClass)
                    .where(
                        DatasetClass.class_id == class_id,
                        DatasetClass.dataset_id.in_(
                            select(Dataset.id).where(
                                Dataset.project_id == project_id,
                                Dataset.workspace_id == current_workspace.id,
                                Dataset.is_placeholder.is_(False),
                            )
                        ),
                    )
                    .values(name=body.name)
                )
            if body.color is not None:
                project_class.color = body.color
            project.updated_at = func.now()
            await session.flush()
            catalog_versions = await _catalog_versions(session, project_id)
            await session.commit()
        except IntegrityError as error:
            await session.rollback()
            raise HTTPException(
                status_code=409,
                detail="이미 있는 클래스 이름입니다.",
            ) from error
        return ProjectClassUpdated(
            class_id=class_id,
            name=project_class.name,
            color=project_class.color,
            catalog_versions=catalog_versions,
        )
    except DBAPIError as error:
        await session.rollback()
        if is_lock_not_available(error):
            raise HTTPException(status_code=409, detail="다른 데이터 작업이 진행 중이에요. 잠시 후 다시 시도해 주세요.") from error
        raise


@router.put(
    "/{project_id}/classes",
    response_model=ProjectClassList,
)
async def replace_project_classes(
    project_id: int,
    body: ProjectClassBulkUpdate,
    session: Session,
    current_workspace: LockedOwnerWorkspaceDep,
) -> ProjectClassList:
    """Atomically add/reorder classes and preserve persisted class references."""
    active_job_statement = (
        select(UploadJob.id)
        .join(Dataset, Dataset.id == UploadJob.dataset_id)
        .where(
            Dataset.project_id == project_id,
            Dataset.workspace_id == current_workspace.id,
            UploadJob.state.in_(ACTIVE_JOB_STATES),
        )
        .limit(1)
    )
    # Ingestion can retain project and dataset locks while processing a chunk.
    # Its durable active-job row lets this mutation fail before waiting on it.
    if await session.scalar(active_job_statement) is not None:
        raise HTTPException(
            status_code=409,
            detail="업로드 처리 중에는 클래스 순서를 변경할 수 없습니다.",
        )
    try:
        project = await _owned_project_or_404(
            session,
            project_id,
            current_workspace.id,
            for_update=True,
            nowait=True,
        )
    except DBAPIError as error:
        await session.rollback()
        if is_lock_not_available(error):
            raise HTTPException(
                status_code=409,
                detail=(
                    "다른 데이터 작업이 진행 중입니다. "
                    "작업이 끝난 뒤 다시 시도해주세요."
                ),
            ) from error
        raise
    # Close the race where an upload was queued after the preflight read but
    # before this transaction acquired the project lock.
    if await session.scalar(active_job_statement) is not None:
        raise HTTPException(
            status_code=409,
            detail="업로드 처리 중에는 클래스 순서를 변경할 수 없습니다.",
        )
    if project.updated_at != body.expected_updated_at:
        raise HTTPException(
            status_code=409,
            detail="프로젝트가 변경되었습니다. 새로고침 후 다시 시도해주세요.",
        )
    current_classes = (
        await session.execute(
            select(
                ProjectClass.class_id,
                ProjectClass.name,
                ProjectClass.color,
                ProjectClass.upload_dataset_id,
            )
            .where(ProjectClass.project_id == project_id)
            .order_by(ProjectClass.class_id)
        )
    ).all()
    current_class_ids = [row.class_id for row in current_classes]
    # Preserve unpublished classes and their references through an administrator's reorder.
    reserved = {row.class_id: row.upload_dataset_id for row in current_classes if row.upload_dataset_id is not None}
    classes = [*body.classes, *(
        ProjectClassReplacement(class_id=row.class_id, name=row.name, color=row.color)
        for row in current_classes if row.class_id in reserved
    )]
    requested_class_ids = [row.class_id for row in classes if row.class_id is not None]
    if (
        len(requested_class_ids) != len(current_class_ids)
        or set(requested_class_ids) != set(current_class_ids)
    ):
        raise HTTPException(
            status_code=409,
            detail="클래스 목록이 변경되었습니다. 새로고침 후 다시 시도해주세요.",
        )

    requested_names = [row.name for row in classes]
    if len(requested_names) != len(set(requested_names)):
        raise HTTPException(
            status_code=409,
            detail="이미 있는 클래스 이름입니다.",
        )

    # A dataset row is the shared mutation lock for annotations and training
    # snapshots. Lock every child in a stable order so neither can observe a
    # half-old, half-new catalog while the IDs are remapped.
    try:
        dataset_ids = list(
            await session.scalars(
                select(Dataset.id)
                .where(
                    Dataset.project_id == project_id,
                    Dataset.workspace_id == current_workspace.id,
                )
                .order_by(Dataset.id)
                .with_for_update(nowait=True)
            )
        )
    except DBAPIError as error:
        await session.rollback()
        if is_lock_not_available(error):
            raise HTTPException(
                status_code=409,
                detail=(
                    "다른 데이터 작업이 진행 중입니다. "
                    "작업이 끝난 뒤 다시 시도해주세요."
                ),
            ) from error
        raise

    dataset_classes = (
        (
            await session.execute(
                select(DatasetClass.dataset_id, DatasetClass.class_id, DatasetClass.name)
                .where(DatasetClass.dataset_id.in_(dataset_ids))
                .order_by(DatasetClass.dataset_id, DatasetClass.class_id)
                .with_for_update()
            )
        ).all()
        if dataset_ids
        else []
    )
    current_class_id_set = set(current_class_ids)
    if any(
        row.class_id not in current_class_id_set for row in dataset_classes
    ):
        raise HTTPException(
            status_code=409,
            detail="데이터셋 클래스 정보가 프로젝트와 일치하지 않습니다.",
        )

    unknown_annotation_id = (
        await session.scalar(
            select(Annotation.id)
            .join(Image, Image.id == Annotation.image_id)
            .where(
                Image.dataset_id.in_(dataset_ids),
                Annotation.class_id.not_in(current_class_ids),
            )
            .limit(1)
        )
        if dataset_ids
        else None
    )
    if unknown_annotation_id is not None:
        raise HTTPException(
            status_code=409,
            detail="어노테이션 클래스 정보가 프로젝트와 일치하지 않습니다.",
        )

    class_id_remap = {
        row.class_id: new_class_id
        for new_class_id, row in enumerate(classes)
        if row.class_id is not None
    }
    added_classes = [
        (class_id, row) for class_id, row in enumerate(classes)
        if row.class_id is None
    ]
    project_image_ids = select(Image.id).where(Image.dataset_id.in_(dataset_ids))

    try:
        if any(
            old_class_id != new_class_id
            for old_class_id, new_class_id in class_id_remap.items()
        ):
            await ensure_class_ids_can_change(session, {
                row.dataset_id for row in dataset_classes if class_id_remap[row.class_id] != row.class_id
            })
            # Versions guard the catalog generation even for images without
            # boxes. Match reclaim's stable image lock order for bulk changes.
            await session.execute(select(Image.id).where(
                Image.dataset_id.in_(dataset_ids),
            ).order_by(Image.id).with_for_update(of=Image))
            await session.execute(update(Image).where(
                Image.dataset_id.in_(dataset_ids),
            ).values(version=Image.version + 1).execution_options(synchronize_session=False))
            await session.execute(
                update(Annotation)
                .where(
                    Annotation.image_id.in_(project_image_ids),
                    Annotation.class_id.in_(current_class_ids),
                )
                .values(
                    serialized_bytes=case(
                        (Annotation.points.is_not(None), Annotation.serialized_bytes + case(
                            *((Annotation.class_id == old, len(str(new)) - len(str(old))) for old, new in class_id_remap.items()),
                            else_=0,
                        )),
                        else_=Annotation.serialized_bytes,
                    ),
                    class_id=case(
                        *(
                            (Annotation.class_id == old_class_id, new_class_id)
                            for old_class_id, new_class_id in class_id_remap.items()
                        ),
                        else_=Annotation.class_id,
                    ),
                    updated_at=func.now(),
                )
                .execution_options(synchronize_session=False)
            )
        class_ids_by_dataset: dict[int, set[int]] = {}
        for row in dataset_classes:
            class_ids_by_dataset.setdefault(row.dataset_id, set()).add(row.class_id)
        changed_dataset_ids = {
            row.dataset_id for row in dataset_classes
            if class_id_remap[row.class_id] != row.class_id
            or classes[class_id_remap[row.class_id]].name != row.name
        }
        datasets_by_catalog: dict[frozenset[int], list[int]] = {}
        for dataset_id, class_ids in class_ids_by_dataset.items():
            if dataset_id in changed_dataset_ids:
                datasets_by_catalog.setdefault(frozenset(class_ids), []).append(dataset_id)
        for old_ids, matching_dataset_ids in datasets_by_catalog.items():
            target_ids = {class_id_remap[class_id] for class_id in old_ids}
            # Reuse occupied target keys and move remaining rows only into
            # vacant keys. This avoids immediate-PK collisions for both dense
            # swaps and sparse catalogs without DELETE + INSERT. Each dataset
            # participates in one statement, so its catalog advances once.
            row_targets = {class_id: class_id for class_id in sorted(old_ids & target_ids)}
            row_targets.update(zip(sorted(old_ids - target_ids), sorted(target_ids - old_ids), strict=True))
            await session.execute(
                update(DatasetClass)
                .where(DatasetClass.dataset_id.in_(matching_dataset_ids))
                .values(
                    class_id=case(row_targets, value=DatasetClass.class_id, else_=DatasetClass.class_id),
                    name=case(
                        {old_id: classes[new_id].name for old_id, new_id in row_targets.items()},
                        value=DatasetClass.class_id, else_=DatasetClass.name,
                    ),
                )
                .execution_options(synchronize_session=False)
            )
        await session.execute(
            delete(ProjectClass).where(ProjectClass.project_id == project_id)
        )
        session.add_all(
            [
                ProjectClass(
                    project_id=project_id,
                    class_id=new_class_id,
                    name=row.name,
                    color=row.color,
                    upload_dataset_id=reserved.get(row.class_id),
                )
                for new_class_id, row in enumerate(classes)
            ]
        )
        # Preserve sparse child catalogs, while making every new class available
        # in all datasets, including children that do not yet contain labels.
        session.add_all([
            DatasetClass(dataset_id=dataset_id, class_id=class_id, name=row.name)
            for dataset_id in dataset_ids
            for class_id, row in added_classes
        ])
        project.updated_at = func.now()
        await session.flush()
        if added_classes and dataset_ids:
            await session.execute(
                update(Dataset)
                .where(Dataset.id.in_(dataset_ids))
                .values(class_count=(
                    select(func.count())
                    .select_from(DatasetClass)
                    .where(DatasetClass.dataset_id == Dataset.id)
                    .scalar_subquery()
                ))
                .execution_options(synchronize_session=False)
            )
        catalog_versions = await _catalog_versions(session, project_id)
        await session.commit()
    except IntegrityError as error:
        await session.rollback()
        raise HTTPException(
            status_code=409,
            detail="클래스 순서를 저장하지 못했습니다.",
        ) from error

    return ProjectClassList(
        catalog_versions=catalog_versions,
        classes=[
            ProjectClassRow(
                class_id=new_class_id,
                name=row.name,
                color=row.color,
            )
            for new_class_id, row in enumerate(body.classes)
        ]
    )


@router.delete("/{project_id}", status_code=204)
async def delete_project(
    project_id: int,
    request: Request,
    session: Session,
    current_workspace: LockedOwnerWorkspaceDep,
    confirm: Annotated[bool, Query()] = False,
) -> Response:
    project = await _owned_project_or_404(
        session,
        project_id,
        current_workspace.id,
        for_update=True,
    )
    datasets = list(
        (
            await session.scalars(
                select(Dataset)
                .where(
                    Dataset.project_id == project_id,
                    Dataset.workspace_id == current_workspace.id,
                )
                .order_by(Dataset.id)
                .with_for_update()
            )
        ).all()
    )
    dataset_ids = [dataset.id for dataset in datasets]
    await ensure_no_auto_labels(session, dataset_ids)
    runs, active_runs = await lock_project_runs(session, project, datasets)
    if active_runs:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "project-active-runs",
                "message": (
                    "진행 중이거나 취소 중인 학습이 있어 프로젝트를 "
                    "삭제할 수 없습니다. 학습이 끝난 뒤 다시 시도하세요."
                ),
                "runs": [
                    {
                        "id": run.id,
                        "dataset_id": dataset.id,
                        "dataset_name": run.dataset_name if run.dataset_id == dataset.id else dataset.name,
                        "state": run.state,
                    }
                    for run, dataset in active_runs
                    if run.workspace_id == current_workspace.id
                ],
            },
        )

    visible_datasets = [
        dataset for dataset in datasets if not dataset.is_placeholder
    ]
    if visible_datasets and not confirm:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "project-delete-confirmation-required",
                "requires_confirmation": True,
                "warning": "이 작업은 되돌릴 수 없습니다.",
                "datasets": [
                    {"id": dataset.id, "name": dataset.name}
                    for dataset in visible_datasets
                ],
            },
        )

    if dataset_ids:
        await set_local_lock_timeout(session)
        upload_ids = list(
            (
                await session.scalars(
                    select(UploadSession.id)
                    .where(UploadSession.dataset_id.in_(dataset_ids))
                    .order_by(UploadSession.id)
                    .with_for_update()
                )
            ).all()
        )
    else:
        upload_ids = []

    storage_dir = request.app.state.settings.storage_dir
    release_plan = await plan_dataset_storage_release(session, dataset_ids)
    accounted_bytes = release_plan.released_bytes
    deletion_paths = [path for dataset in datasets if (path := dataset_deletion_path(dataset))]
    deletion_paths.extend(await asyncio.to_thread(existing_upload_directories, storage_dir, upload_ids))
    for run in runs:
        accounted_bytes += await run_accounted_bytes(storage_dir, run)
        deletion_paths.append(
            contained_training_run_path(storage_dir, run.out_dir)
        )

    staged_deletions = await stage_deletions_async(
        storage_dir,
        deletion_paths, session,
    )
    async with commit_deletions(session, staged_deletions):
        for run in runs:
            await session.delete(run)
        await session.flush()
        for dataset in datasets:
            await session.delete(dataset)
        await session.flush()
        await apply_dataset_storage_release(session, release_plan)
        await session.delete(project)
        if accounted_bytes:
            await decrease_bytes_used(
                session,
                current_workspace.id,
                accounted_bytes,
            )
    return Response(status_code=204)

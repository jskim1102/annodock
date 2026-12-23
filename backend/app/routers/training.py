"""Dataset training submission endpoint."""

from __future__ import annotations

import math
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.class_colors import class_color
from app.db import get_session
from app.deps import (
    EditorWorkspaceDep,
    LockedOwnerWorkspaceDep,
    CurrentUserDep,
)
from app.inference.models_dir import is_preset
from app.models import (
    Annotation, Dataset, Image, Project, ProjectClass,
)
from app.services.cancel import (
    ProcessGroupTerminationError,
    TrainingRunNotCancelableError,
    TrainingRunNotFoundError,
    cancel_training_run,
)
from app.services.project_transfer import training_project_scope
from app.services.training import (
    MIXED_LABEL_DETAIL,
    TrainingClass,
    TrainingConfig,
    TrainingRequestError,
    check_catalog_versions,
    run_classes,
    start_training,
    training_catalog,
)
from app.services.training_profile import dataset_profile, training_history
from app.training_params import TRAINING_ARGUMENT_KEYS
from app.training_recommendation import (
    TrainingGoal,
    recommend_training,
    recommend_weights,
)


router = APIRouter(prefix="/api/datasets", tags=["training"])
runs_router = APIRouter(prefix="/api/runs", tags=["training"])
Session = Annotated[AsyncSession, Depends(get_session)]


class TrainRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    run_name: Annotated[
        str, StringConstraints(strip_whitespace=True, max_length=255, pattern=r"^[^\x00-\x1f\x7f]*$")
    ] | None = None
    weights: str
    epochs: int = Field(ge=1)
    imgsz: int = Field(ge=1)
    batch: int
    split_mode: Literal["2way", "3way"] = "2way"
    ratios: dict[str, float] | None = None
    seed: int | None = Field(default=None, ge=-(2**31), le=2**31 - 1)
    exclude_unlabeled_images: bool = False
    include_unlabeled_images_in_test: bool = False
    extra_dataset_ids: list[int] = Field(default_factory=list, max_length=199)
    class_map: list[TrainingClass] | None = Field(default=None, min_length=1)
    catalog_versions: dict[int, int] | None = Field(default=None, max_length=200)
    device: Literal[0] = 0
    optimizer: Literal[
        "Adam",
        "Adamax",
        "AdamW",
        "NAdam",
        "RAdam",
        "RMSProp",
        "SGD",
        "MuSGD",
        "auto",
    ] = "auto"
    lr0: float = Field(default=0.01, gt=0, le=1)
    lrf: float = Field(default=0.01, ge=0, le=1)
    warmup_epochs: float = Field(default=3.0, ge=0)
    cos_lr: bool = True
    patience: int = Field(default=30, ge=0)
    augment: bool = True
    mosaic: float = Field(default=1.0, ge=0, le=1)
    mixup: float = Field(default=0.0, ge=0, le=1)
    copy_paste: Literal[0.0] = 0.0
    close_mosaic: int = Field(default=10, ge=0)
    hsv_h: float = Field(default=0.015, ge=0, le=1)
    hsv_s: float = Field(default=0.7, ge=0, le=1)
    hsv_v: float = Field(default=0.4, ge=0, le=1)
    fliplr: float = Field(default=0.5, ge=0, le=1)
    scale: float = Field(default=0.5, ge=0, le=1)
    translate: float = Field(default=0.1, ge=0, le=1)
    workers: int = Field(default=8, ge=0, le=128)
    cache: Literal["none", "ram", "disk"] = "ram"
    amp: bool = True
    compile: bool = True
    deterministic: bool = False
    save_period: int = 25
    multi_scale: float = Field(default=0.0, ge=0, le=1)

    @field_validator("weights")
    @classmethod
    def validate_weights(cls, value: str) -> str:
        if not is_preset(value):
            raise ValueError("weights must be an allowed preset")
        return value

    @field_validator("extra_dataset_ids")
    @classmethod
    def validate_extra_dataset_ids(cls, value: list[int]) -> list[int]:
        if any(dataset_id <= 0 for dataset_id in value):
            raise ValueError("dataset ids must be positive")
        if len(set(value)) != len(value):
            raise ValueError("dataset ids must be unique")
        return value

    @field_validator("batch")
    @classmethod
    def validate_batch(cls, value: int) -> int:
        if value != -1 and value < 1:
            raise ValueError("batch must be -1 or at least 1")
        return value

    @field_validator("save_period")
    @classmethod
    def validate_save_period(cls, value: int) -> int:
        if value != -1 and value < 1:
            raise ValueError("save_period must be -1 or at least 1")
        return value

    @model_validator(mode="after")
    def validate_ratios(self) -> TrainRequest:
        if self.compile and self.multi_scale > 0:
            raise ValueError("compile and multi_scale cannot be enabled together")
        if self.include_unlabeled_images_in_test and self.split_mode != "3way":
            raise ValueError(
                "include_unlabeled_images_in_test requires 3way split"
            )
        if (
            self.include_unlabeled_images_in_test
            and not self.exclude_unlabeled_images
        ):
            raise ValueError(
                "include_unlabeled_images_in_test requires exclude_unlabeled_images"
            )
        ratios = self.ratios
        if ratios is None:
            ratios = (
                {"train": 0.8, "valid": 0.2}
                if self.split_mode == "2way"
                else {"train": 0.7, "valid": 0.2, "test": 0.1}
            )
        expected = (
            {"train", "valid"}
            if self.split_mode == "2way"
            else {"train", "valid", "test"}
        )
        if set(ratios) != expected:
            raise ValueError("ratio keys must match split_mode")
        if any(not math.isfinite(value) or value < 0 for value in ratios.values()):
            raise ValueError("ratios must be finite non-negative values")
        if not math.isclose(sum(ratios.values()), 1.0, abs_tol=1e-9):
            raise ValueError("ratios must sum to one")
        self.ratios = {
            split: ratios[split]
            for split in ("train", "valid", "test")
            if split in ratios
        }
        return self

    def training_args(self) -> dict[str, object]:
        values = self.model_dump(include=set(TRAINING_ARGUMENT_KEYS))
        if self.run_name:
            values["_run_name"] = self.run_name
        return values


class TrainResponse(BaseModel):
    run_id: int
    warnings: list[str]


class RecommendationSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    class_map: list[TrainingClass] | None = Field(default=None, min_length=1)
    catalog_versions: dict[int, int] = Field(max_length=200)


class TrainingRecommendationResponse(BaseModel):
    goal: TrainingGoal
    cache: Literal["ram", "none"]
    policy_version: str
    total_images: int
    labeled_images: int
    unlabeled_images: int
    train_images: int
    total_instances: int
    instances_per_image: float
    small_object_ratio: float
    epochs: int
    imgsz: int
    batch: int
    optimizer: str
    lr0: float
    warmup_epochs: float
    patience: int
    mosaic: float
    mixup: float
    scale: float
    amp: bool
    close_mosaic: int
    copy_paste: Literal[0.0]
    compile: bool
    effective_max_imgsz: int
    reasons: list[str]
    object_px_p10: float | None
    based_on_run_id: int | None
    effective_optimizer: str | None
    effective_lr0: float | None
    recommended_weights: str
    recommended_weights_reason: str


class CancelResponse(BaseModel):
    run_id: int
    state: Literal["canceled"]


class TrainingDatasetRow(BaseModel):
    id: int
    workspace_id: int
    name: str
    image_count: int


class TrainingInputClass(BaseModel):
    class_id: int
    name: str
    color: str
    image_count: int
    annotation_count: int


class TrainingProject(BaseModel):
    id: int
    name: str
    label_type: Literal["bbox", "polygon"]
    classes: list[TrainingInputClass]


class TrainingInputs(BaseModel):
    project_id: int
    label_type: Literal["bbox", "polygon"]
    catalog_versions: dict[int, int]
    datasets: list[TrainingDatasetRow]
    projects: list[TrainingProject]


async def _training_datasets(
    session: AsyncSession, workspace_id: int, user_id: int, dataset_id: int, extra_dataset_ids: list[int],
):
    ids = list(dict.fromkeys([dataset_id, *extra_dataset_ids]))
    rows = (await session.execute(
        select(Dataset.id, Dataset.workspace_id, Dataset.name, Dataset.project_id, Dataset.image_count,
               Dataset.class_catalog_version, Project.label_type, Project.name.label("project_name"))
        .join(Project, Project.id == Dataset.project_id)
        .where(
            Dataset.id.in_(ids),
            Dataset.workspace_id == Project.workspace_id,
            training_project_scope(workspace_id, user_id),
            Dataset.is_placeholder.is_(False),
        )
    )).all()
    if len(rows) != len(ids):
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
    by_id = {row.id: row for row in rows}
    if any(row.label_type != rows[0].label_type for row in rows):
        raise HTTPException(status_code=400, detail=MIXED_LABEL_DETAIL)
    return [by_id[key] for key in ids]


@router.get("/{dataset_id}/training-inputs", response_model=TrainingInputs)
async def training_inputs(
    dataset_id: int,
    current_workspace: EditorWorkspaceDep,
    current_user: CurrentUserDep,
    session: Session,
    extra_dataset_ids: Annotated[list[int], Query(max_length=199)] = [],
) -> TrainingInputs:
    rows = await _training_datasets(session, current_workspace.id, current_user.id, dataset_id, extra_dataset_ids)
    projects = {row.project_id: row.project_name for row in rows}
    dataset_projects = {row.id: row.project_id for row in rows}
    try:
        catalog = await training_catalog(session, dataset_projects)
    except TrainingRequestError as error:
        raise HTTPException(status_code=error.status_code, detail=error.detail) from error
    counts = await session.execute(
        select(Dataset.project_id, Annotation.class_id, func.count(func.distinct(Image.id)), func.count())
        .select_from(Annotation)
        .join(Image, Image.id == Annotation.image_id)
        .join(Dataset, Dataset.id == Image.dataset_id)
        .where(Dataset.id.in_(dataset_projects))
        .group_by(Dataset.project_id, Annotation.class_id)
    )
    stats = {(pid, cid): (images, labels) for pid, cid, images, labels in counts}
    colors = {
        (pid, cid): color for pid, cid, color in await session.execute(
            select(ProjectClass.project_id, ProjectClass.class_id, ProjectClass.color)
            .where(ProjectClass.project_id.in_(projects), ProjectClass.upload_dataset_id.is_(None))
        )
    }
    inputs = []
    for pid, name in projects.items():
        classes = []
        for cid, class_name in catalog[pid].items():
            images, labels = stats.get((pid, cid), (0, 0))
            classes.append(TrainingInputClass(
                class_id=cid, name=class_name, color=colors.get((pid, cid), class_color(cid)),
                image_count=images, annotation_count=labels,
            ))
        inputs.append(TrainingProject(id=pid, name=name, label_type=rows[0].label_type, classes=classes))
    return TrainingInputs(
        project_id=rows[0].project_id,
        label_type=rows[0].label_type,
        catalog_versions={row.id: row.class_catalog_version for row in rows},
        datasets=[TrainingDatasetRow.model_validate(row, from_attributes=True) for row in rows],
        projects=inputs,
    )


@router.get("/{dataset_id}/training-recommendation")
@router.post("/{dataset_id}/training-recommendation")
async def training_recommendation(
    dataset_id: int,
    current_workspace: EditorWorkspaceDep,
    current_user: CurrentUserDep,
    session: Session,
    weights: str = Query(),
    imgsz: int = Query(default=640, ge=1),
    multi_scale: float = Query(default=0.0, ge=0, le=1),
    train_ratio: float = Query(default=0.7, gt=0, le=1),
    valid_ratio: float | None = Query(default=None, ge=0, le=1),
    test_ratio: float | None = Query(default=None, ge=0, le=1),
    seed: int | None = Query(default=None, ge=-(2**31), le=2**31 - 1),
    goal: TrainingGoal = "balanced",
    selection: RecommendationSelection | None = None,
    exclude_unlabeled_images: bool = Query(default=False),
    include_unlabeled_images_in_test: bool = Query(default=False),
    extra_dataset_ids: Annotated[list[int], Query(max_length=199)] = [],
) -> TrainingRecommendationResponse:
    if not is_preset(weights):
        raise HTTPException(status_code=422, detail="허용된 preset이 아닙니다.")
    dataset_ids = {dataset_id, *extra_dataset_ids}
    datasets = await _training_datasets(session, current_workspace.id, current_user.id, dataset_id, extra_dataset_ids)
    dataset = datasets[0]
    if not is_preset(weights, dataset.label_type):
        raise HTTPException(status_code=422, detail="프로젝트 라벨 유형에 맞는 학습 모델을 선택하세요.")

    ratios = {"train": train_ratio, "valid": valid_ratio if valid_ratio is not None else 1 - train_ratio}
    if test_ratio is not None:
        ratios["test"] = test_ratio
    if not math.isclose(sum(ratios.values()), 1.0, abs_tol=1e-9):
        raise HTTPException(status_code=422, detail="학습·검증·테스트 비율의 합은 100%여야 합니다.")
    try:
        if selection:
            check_catalog_versions(datasets, selection.catalog_versions)
        catalog = await training_catalog(session, {row.id: row.project_id for row in datasets})
        class_map, remap = run_classes(
            catalog, {row.project_id: row.project_name for row in datasets},
            selection.class_map if selection else None,
        )
    except TrainingRequestError as error:
        raise HTTPException(status_code=error.status_code, detail=error.detail) from error

    profile, total_images, labeled_images, version = await dataset_profile(
        session, dataset_ids, remap,
        labeled_only=exclude_unlabeled_images or include_unlabeled_images_in_test,
    )
    history = await training_history(
        session, workspace_id=current_workspace.id, dataset_ids=dataset_ids,
        class_map=class_map, data_version=version, label_type=dataset.label_type,
        image_count=total_images if include_unlabeled_images_in_test else profile.image_count,
        ratios=ratios, seed=seed, multi_scale=multi_scale,
        exclude_unlabeled_images=exclude_unlabeled_images,
        include_unlabeled_images_in_test=include_unlabeled_images_in_test,
    )
    recommended_weights, weights_reason = recommend_weights(
        profile=profile,
        requested_imgsz=imgsz,
        multi_scale=multi_scale,
        train_ratio=train_ratio,
        goal=goal,
        segmentation=dataset.label_type == "polygon",
        history=history,
    )
    if not is_preset(recommended_weights, dataset.label_type):
        recommended_weights, weights_reason = weights, ""
    # The settings are for the model in the request: its own past runs, or the data.
    recommendation = recommend_training(
        profile=profile,
        weights=weights,
        requested_imgsz=imgsz,
        multi_scale=multi_scale,
        train_ratio=train_ratio,
        goal=goal,
        history=history,
    )
    return TrainingRecommendationResponse(
        **{
            **recommendation.__dict__,
            "goal": goal,
            "total_images": total_images,
            "labeled_images": labeled_images,
            "unlabeled_images": total_images - labeled_images,
            "reasons": list(recommendation.reasons),
            "recommended_weights": recommended_weights,
            "recommended_weights_reason": weights_reason,
        }
    )


@router.post("/{dataset_id}/train", status_code=201, response_model=TrainResponse)
async def submit_training(
    dataset_id: int,
    body: TrainRequest,
    request: Request,
    session: Session,
    current_workspace: EditorWorkspaceDep,
    current_user: CurrentUserDep,
) -> TrainResponse:
    assert body.ratios is not None
    if dataset_id in body.extra_dataset_ids:
        raise HTTPException(status_code=422, detail="extra_dataset_ids must not repeat the dataset")
    try:
        result = await start_training(
            session,
            request.app.state.settings,
            dataset_id,
            current_workspace.id,
            TrainingConfig(
                weights=body.weights,
                epochs=body.epochs,
                imgsz=body.imgsz,
                batch=body.batch,
                split_mode=body.split_mode,
                ratios=body.ratios,
                seed=body.seed,
                exclude_unlabeled_images=body.exclude_unlabeled_images,
                include_unlabeled_images_in_test=(
                    body.include_unlabeled_images_in_test
                ),
                training_args=body.training_args(),
                class_map=body.class_map,
                catalog_versions=body.catalog_versions,
            ),
            created_by=current_user.id,
            extra_dataset_ids=body.extra_dataset_ids,
        )
    except TrainingRequestError as error:
        raise HTTPException(
            status_code=error.status_code,
            detail=error.detail,
        ) from error
    return TrainResponse(run_id=result.run_id, warnings=list(result.warnings))


@runs_router.post(
    "/{run_id}/cancel",
    status_code=202,
    response_model=CancelResponse,
)
async def cancel_training(
    run_id: int,
    request: Request,
    current_workspace: LockedOwnerWorkspaceDep,
) -> CancelResponse:
    try:
        result = await cancel_training_run(
            request.app.state.session_factory,
            run_id,
            current_workspace.id,
            storage_dir=request.app.state.settings.storage_dir,
        )
    except TrainingRunNotFoundError as error:
        raise HTTPException(
            status_code=404,
            detail="학습 run을 찾을 수 없습니다.",
        ) from error
    except TrainingRunNotCancelableError as error:
        raise HTTPException(
            status_code=409,
            detail="진행 중인 학습만 취소할 수 있습니다.",
        ) from error
    except ProcessGroupTerminationError as error:
        raise HTTPException(
            status_code=500,
            detail="학습 프로세스 종료를 확인하지 못했습니다.",
        ) from error
    return CancelResponse(run_id=result.run_id, state="canceled")

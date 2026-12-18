"""Delete locked datasets and release their physical storage atomically."""

import asyncio
from collections.abc import Sequence
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import set_local_lock_timeout
from app.models import AutoLabelJob, Dataset, DatasetMergeSource, Image, RunImage, TrainingRun, UploadSession
from app.services.quota import (
    apply_dataset_storage_release,
    decrease_bytes_used,
    plan_dataset_storage_release,
)
from app.services.storage import (
    commit_deletions,
    stage_deletions_async,
)
from app.services.uploads import existing_upload_directories


def dataset_deletion_path(dataset: Dataset) -> str:
    # A merge reservation may have no published path but still own files
    # left by an interrupted worker at its canonical dataset ID.
    if dataset.is_merged and dataset.status in ("pending", "failed") and dataset.storage_path == "":
        return f"datasets/{dataset.id}"
    return dataset.storage_path


async def ensure_no_auto_labels(session: AsyncSession, dataset_ids: Sequence[int]) -> None:
    # Keep existing deletions working while the additive migration is pending.
    if not dataset_ids or not await session.scalar(select(func.to_regclass("auto_label_jobs").is_not(None))):
        return
    if await session.scalar(select(AutoLabelJob.id).where(AutoLabelJob.dataset_id.in_(dataset_ids)).limit(1)):
        raise HTTPException(409, "오토 라벨링 중인 원본이 있습니다. 검수를 완료하거나 임시 작업을 삭제해 주세요.")


async def delete_locked_datasets(
    session: AsyncSession, storage_dir: Path, targets: Sequence[Dataset],
) -> None:
    workspace_id = targets[0].workspace_id
    target_ids = [item.id for item in targets]
    await ensure_no_auto_labels(session, target_ids)
    active_run_id = await session.scalar(
        select(TrainingRun.id)
        .where(
            or_(
                TrainingRun.dataset_id.in_(target_ids),
                # A run of several datasets names only the first one.
                select(RunImage.id).join(Image, Image.id == RunImage.image_id).where(
                    RunImage.run_id == TrainingRun.id, Image.dataset_id.in_(target_ids),
                ).exists(),
            ),
            TrainingRun.workspace_id == workspace_id,
            TrainingRun.state.in_(("running", "canceling")),
        )
        .limit(1)
    )
    if active_run_id is not None:
        raise HTTPException(
            status_code=409,
            detail=(
                "진행 중인 학습이 참조하는 데이터셋은 삭제할 수 없습니다. "
                "학습이 끝나거나 취소된 뒤 다시 시도하세요."
            ),
        )
    await set_local_lock_timeout(session)
    release_plan = await plan_dataset_storage_release(session, target_ids)
    upload_ids = list(
        (
            await session.scalars(
                select(UploadSession.id)
                .where(UploadSession.dataset_id.in_(target_ids))
                .order_by(UploadSession.id)
                .with_for_update()
            )
        ).all()
    )
    deletion_paths: list[str | Path] = [dataset_deletion_path(item) for item in targets]
    deletion_paths.extend(await asyncio.to_thread(existing_upload_directories, storage_dir, upload_ids))
    staged_list = await stage_deletions_async(storage_dir, deletion_paths, session)
    async with commit_deletions(session, staged_list):
        # A snapshot with a deleted source no longer represents its remaining
        # membership. Detach all its sources atomically with the deletion so
        # it cannot be reused as a snapshot of that smaller source set.
        affected_merges = select(DatasetMergeSource.merged_dataset_id).where(
            DatasetMergeSource.source_dataset_id.in_(target_ids)
        )
        await session.execute(
            delete(DatasetMergeSource).where(
                DatasetMergeSource.merged_dataset_id.in_(affected_merges)
            )
        )
        for item in targets:
            await session.delete(item)
        await session.flush()
        await apply_dataset_storage_release(session, release_plan)
        await decrease_bytes_used(
            session,
            workspace_id,
            release_plan.released_bytes,
        )

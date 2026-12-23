"""Independent quotas and byte counters for personal and team workspaces."""

from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from fastapi import HTTPException
from sqlalchemy import Integer, any_, bindparam, delete, func, select
from sqlalchemy.dialects.postgresql import ARRAY, insert as postgresql_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.models import (
    Dataset,
    ExportArtifact,
    Image,
    MarketImportJob,
    MediaObject,
    TrainingRun,
    Workspace,
    WorkspaceStorage,
)
from app.services.storage import StorageBoundaryError, contained_storage_path


MIB = 1024**2
TRAINING_METADATA_BYTES_PER_EPOCH = 64 * 1024
EXPORT_ENTRY_OVERHEAD_BYTES = 256
MARKET_STORAGE_LIMIT = 2**63 - 1


def market_storage_ids():
    """Only the service-managed catalog holds the original market assets."""
    return select(MarketImportJob.workspace_id).join(
        WorkspaceStorage, WorkspaceStorage.workspace_id == MarketImportJob.workspace_id,
    ).where(WorkspaceStorage.quota_limit_bytes == MARKET_STORAGE_LIMIT).correlate(None)


class SyncCursor(Protocol):
    def execute(self, query: str, parameters: tuple[object, ...]) -> object: ...


@dataclass(frozen=True)
class QuotaStatus:
    used_bytes: int
    limit_bytes: int
    required_bytes: int
    workspace_kind: str
    is_market: bool

    @property
    def remaining_bytes(self) -> int:
        return max(0, self.limit_bytes - self.used_bytes)

    @property
    def allowed(self) -> bool:
        return self.required_bytes <= self.remaining_bytes

    @property
    def detail(self) -> str:
        if self.workspace_kind == "team":
            return f"팀 저장 용량 한도를 초과합니다. 필요 용량 {self.required_bytes:,} B입니다."
        return (
            "사용자 저장공간 쿼터를 초과합니다. "
            f"잔여 용량 {self.remaining_bytes:,} B, "
            f"필요 용량 {self.required_bytes:,} B입니다."
        )


@dataclass(frozen=True)
class DatasetStorageReleasePlan:
    """Physical bytes and shared objects released by one dataset deletion."""

    released_bytes: int
    orphan_media_objects: tuple[MediaObject, ...]


def _validated_amount(value: int, *, field: str) -> int:
    amount = int(value)
    if amount < 0:
        raise ValueError(f"{field} must be non-negative")
    return amount


def _validated_limit(value: int) -> int:
    limit = int(value)
    if limit <= 0:
        raise ValueError("limit_bytes must be positive")
    return limit


async def _locked_storage(
    session: AsyncSession,
    workspace_id: int,
) -> WorkspaceStorage:
    await session.execute(
        postgresql_insert(WorkspaceStorage)
        .values(workspace_id=workspace_id, bytes_used=0)
        .on_conflict_do_nothing(index_elements=[WorkspaceStorage.workspace_id])
    )
    storage = await session.scalar(
        select(WorkspaceStorage)
        .where(WorkspaceStorage.workspace_id == workspace_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if storage is None:  # pragma: no cover - protected by the upsert
        raise RuntimeError("workspace storage row could not be created")
    return storage


async def get_bytes_used(session: AsyncSession, workspace_id: int) -> int:
    """Read only the persisted counter; never scan the storage tree."""

    value = await session.scalar(
        select(WorkspaceStorage.bytes_used).where(WorkspaceStorage.workspace_id == workspace_id)
    )
    return int(value or 0)


async def set_quota_limit(
    session: AsyncSession,
    workspace_id: int,
    limit_bytes: int,
) -> int:
    """Persist one workspace's override without overwriting their usage counter."""

    limit = _validated_limit(limit_bytes)
    await session.execute(
        postgresql_insert(WorkspaceStorage)
        .values(
            workspace_id=workspace_id,
            bytes_used=0,
            quota_limit_bytes=limit,
        )
        .on_conflict_do_update(
            index_elements=[WorkspaceStorage.workspace_id],
            set_={
                "quota_limit_bytes": limit,
                "updated_at": func.now(),
            },
        )
    )
    return limit


async def get_referenced_bytes(session: AsyncSession, workspace_id: int) -> int:
    """Return logical bytes referenced by all of one workspace's resources.

    Shared media is intentionally counted once per ``Image`` row here.  This
    value answers how much material the datasets expose, while ``bytes_used``
    remains the physical quota counter.
    """

    image_bytes = await session.scalar(
        select(
            func.coalesce(
                func.sum(
                    Image.original_bytes
                    + Image.display_bytes
                    + Image.thumb_bytes
                ),
                0,
            )
        )
        .join(Dataset, Dataset.id == Image.dataset_id)
        .where(Dataset.workspace_id == workspace_id)
    )
    export_bytes = await session.scalar(
        select(func.coalesce(func.sum(ExportArtifact.archive_bytes), 0))
        .join(Dataset, Dataset.id == ExportArtifact.dataset_id)
        .where(Dataset.workspace_id == workspace_id)
    )
    run_bytes = await session.scalar(
        select(func.coalesce(func.sum(TrainingRun.artifact_bytes), 0)).where(
            TrainingRun.workspace_id == workspace_id,
            TrainingRun.artifacts_deleted_at.is_(None),
            TrainingRun.artifact_bytes.is_not(None),
        )
    )
    return (
        int(image_bytes or 0)
        + int(export_bytes or 0)
        + int(run_bytes or 0)
    )


async def _adjust_bytes_used(
    session: AsyncSession, workspace_id: int, delta: int,
) -> int:
    # Apply the delta to the current database value even when this session
    # has an older WorkspaceStorage instance in its identity map.
    statement = postgresql_insert(WorkspaceStorage).values(
        workspace_id=workspace_id,
        bytes_used=max(0, delta),
    ).on_conflict_do_update(
        index_elements=[WorkspaceStorage.workspace_id],
        set_={
            "bytes_used": func.greatest(0, WorkspaceStorage.bytes_used + delta),
            "updated_at": func.now(),
        },
    ).returning(WorkspaceStorage)
    storage = (await session.scalars(
        statement.execution_options(populate_existing=True)
    )).one()
    return int(storage.bytes_used)


async def increase_bytes_used(
    session: AsyncSession,
    workspace_id: int,
    amount: int,
) -> int:
    amount = _validated_amount(amount, field="amount")
    return await _adjust_bytes_used(session, workspace_id, amount)


async def decrease_bytes_used(
    session: AsyncSession,
    workspace_id: int,
    amount: int,
) -> int:
    """Release accounted bytes, clamping legacy under-counted rows at zero."""

    amount = _validated_amount(amount, field="amount")
    return await _adjust_bytes_used(session, workspace_id, -amount)


async def quota_status(
    session: AsyncSession, workspace_id: int, *, settings: Settings, required_bytes: int,
) -> QuotaStatus:
    row = (await session.execute(
        select(Workspace.kind, WorkspaceStorage.bytes_used, WorkspaceStorage.quota_limit_bytes,
               Workspace.id.in_(market_storage_ids()).label("catalog"))
        .outerjoin(WorkspaceStorage, WorkspaceStorage.workspace_id == Workspace.id)
        .where(Workspace.id == workspace_id)
    )).one_or_none()
    if row is None:
        raise HTTPException(404, detail="워크스페이스를 찾을 수 없습니다.")
    default_limit = settings.quota_bytes_per_team if row.kind == "team" else settings.quota_bytes_per_user
    return QuotaStatus(
        used_bytes=int(row.bytes_used or 0), limit_bytes=_validated_limit(row.quota_limit_bytes or default_limit),
        required_bytes=_validated_amount(required_bytes, field="required_bytes"),
        workspace_kind=row.kind, is_market=row.catalog,
    )


async def charge_storage(
    session: AsyncSession, workspace_id: int, amount: int, *, settings: Settings,
    error_code: str | None = None,
) -> None:
    """Check actual new bytes under the workspace lock before publishing."""
    if not amount:
        return
    storage = await _locked_storage(session, workspace_id)
    status = await quota_status(
        session, workspace_id, required_bytes=amount, settings=settings,
    )
    if not status.allowed:
        if error_code:
            raise HTTPException(413, detail={
                "code": error_code, "message": status.detail, "required_bytes": amount,
                **({"remaining_bytes": status.remaining_bytes} if status.workspace_kind == "personal" else {}),
            })
        raise HTTPException(413, detail=status.detail)
    storage.bytes_used += amount


async def run_accounted_bytes(storage_dir: Path, run: TrainingRun) -> int:
    """Use the persisted physical size, measuring only legacy artifact trees."""
    if run.artifacts_deleted_at is not None:
        return 0
    if run.artifact_bytes is not None:
        return int(run.artifact_bytes)
    try:
        run_root = contained_storage_path(storage_dir, run.out_dir)
    except StorageBoundaryError:
        return 0
    return await asyncio.to_thread(path_tree_bytes, run_root / "artifacts")


async def plan_dataset_storage_release(
    session: AsyncSession,
    dataset_ids: list[int],
) -> DatasetStorageReleasePlan:
    """Lock shared media and calculate physical bytes a delete will release.

    Pre-0011 image rows have no media object and retain their legacy accounting
    behavior.  A shared object is released only when no image outside the
    deletion set references it.  Physical attribution moves to the lowest-id
    surviving dataset when its current creator is deleted.
    """

    target_ids = sorted(set(dataset_ids))
    if not target_ids:
        return DatasetStorageReleasePlan(0, ())

    legacy_image_bytes = await session.scalar(
        select(
            func.coalesce(
                func.sum(
                    Image.original_bytes
                    + Image.display_bytes
                    + Image.thumb_bytes
                ),
                0,
            )
        ).where(
            Image.dataset_id.in_(target_ids),
            Image.media_object_id.is_(None),
        )
    )
    export_bytes = await session.scalar(
        select(func.coalesce(func.sum(ExportArtifact.archive_bytes), 0)).where(
            ExportArtifact.dataset_id.in_(target_ids)
        )
    )
    target_media_ids = (
        select(Image.media_object_id.label("media_object_id"))
        .where(
            Image.dataset_id.in_(target_ids),
            Image.media_object_id.is_not(None),
        )
        .distinct()
        .subquery()
    )
    media_objects = list(
        (
            await session.scalars(
                select(MediaObject)
                .where(
                    MediaObject.id.in_(
                        select(target_media_ids.c.media_object_id)
                    )
                )
                .order_by(MediaObject.id)
                .with_for_update()
            )
        ).all()
    )
    survivor_rows = (
        (
            await session.execute(
                select(
                    Image.media_object_id,
                    func.min(Image.dataset_id),
                )
                .join(
                    target_media_ids,
                    target_media_ids.c.media_object_id
                    == Image.media_object_id,
                )
                .where(
                    Image.dataset_id.not_in(target_ids),
                )
                .group_by(Image.media_object_id)
            )
        ).all()
        if media_objects
        else []
    )
    surviving_dataset_by_object = {
        int(media_object_id): int(dataset_id)
        for media_object_id, dataset_id in survivor_rows
    }
    target_id_set = set(target_ids)
    orphan_media_objects: list[MediaObject] = []
    released_bytes = int(legacy_image_bytes or 0) + int(export_bytes or 0)
    for media_object in media_objects:
        surviving_dataset_id = surviving_dataset_by_object.get(media_object.id)
        if surviving_dataset_id is None:
            released_bytes += (
                int(media_object.original_bytes)
                + int(media_object.display_bytes)
                + int(media_object.thumb_bytes)
            )
            orphan_media_objects.append(media_object)
            continue
        if (
            media_object.created_by_dataset_id is None
            or media_object.created_by_dataset_id in target_id_set
        ):
            media_object.created_by_dataset_id = surviving_dataset_id

    return DatasetStorageReleasePlan(
        released_bytes=released_bytes,
        orphan_media_objects=tuple(orphan_media_objects),
    )


async def apply_dataset_storage_release(
    session: AsyncSession,
    plan: DatasetStorageReleasePlan,
) -> None:
    """Remove object metadata after target image rows have been deleted."""

    orphan_ids = [media_object.id for media_object in plan.orphan_media_objects]
    if not orphan_ids:
        return
    await session.execute(
        delete(MediaObject)
        .where(
            MediaObject.id
            == any_(
                bindparam(
                    "orphan_media_object_ids",
                    value=orphan_ids,
                    type_=ARRAY(Integer),
                )
            )
        )
        .execution_options(synchronize_session=False)
    )


def estimate_training_artifact_bytes(
    *,
    weight_bytes: int,
    epochs: int,
) -> int:
    """Conservatively budget best/last weights plus metric/checkpoint metadata."""

    weight_bytes = _validated_amount(weight_bytes, field="weight_bytes")
    epochs = _validated_amount(epochs, field="epochs")
    return max(
        1,
        (weight_bytes * 2)
        + (max(1, epochs) * TRAINING_METADATA_BYTES_PER_EPOCH)
        + MIB,
    )


def path_tree_bytes(path: Path) -> int:
    """Measure one deletion target without following symbolic links."""

    try:
        if path.is_symlink():
            return 0
        if path.is_file():
            return path.stat().st_size
        if not path.is_dir():
            return 0
    except OSError:
        return 0

    total = 0
    with os.scandir(path) as entries:
        for entry in entries:
            if entry.is_symlink():
                continue
            if entry.is_file(follow_symlinks=False):
                total += entry.stat(follow_symlinks=False).st_size
            elif entry.is_dir(follow_symlinks=False):
                total += path_tree_bytes(Path(entry.path))
    return total


def increase_bytes_used_sync(
    cursor: SyncCursor,
    workspace_id: int,
    amount: int,
) -> None:
    """Worker-side equivalent of the async transactional counter update."""

    amount = _validated_amount(amount, field="amount")
    cursor.execute(
        """
        INSERT INTO workspace_storage (workspace_id, bytes_used)
        VALUES (%s, %s)
        ON CONFLICT (workspace_id) DO UPDATE
        SET bytes_used = workspace_storage.bytes_used + EXCLUDED.bytes_used,
            updated_at = now()
        """,
        (workspace_id, amount),
    )

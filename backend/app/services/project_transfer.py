"""Move project ownership and physical storage accounting in one transaction."""

from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.deps import CurrentWorkspace, check_workspace_role, find_personal_workspace, workspace_role
from app.models import (
    Dataset, DatasetMergeSource, ExportArtifact, Image, LabelingListing, MarketListing,
    MediaObject, Project, RunImage, TrainingRun,
    UploadBatch, UploadJob, UploadSession, Workspace, WorkspaceMember,
)
from app.services.dataset_deletion import ensure_no_auto_labels
from app.services.quota import _locked_storage, quota_status, run_accounted_bytes


def _conflict(code: str, names: list[str] | None = None, **detail: object) -> None:
    raise HTTPException(409, detail={"code": code, "names": names or [], **detail})


def training_project_scope(workspace_id: int, user_id: int):
    """Only the original personal owner can use a link while still owning the team."""
    managed_teams = (
        select(WorkspaceMember.workspace_id)
        .join(Workspace, Workspace.created_by == WorkspaceMember.user_id)
        .where(Workspace.id == workspace_id, Workspace.kind == "personal",
               WorkspaceMember.user_id == user_id, WorkspaceMember.role == "owner")
        .correlate(None)
    )
    return or_(
        Project.workspace_id == workspace_id,
        and_(Project.personal_workspace_id == workspace_id, Project.workspace_id.in_(managed_teams)),
    )


async def lock_project_runs(
    session: AsyncSession, project: Project, datasets: list[Dataset],
) -> tuple[list[TrainingRun], list[tuple[TrainingRun, Dataset]]]:
    """Separate runs owned by the departing project from runs blocking its transfer or deletion."""
    if not datasets:
        return [], []
    dataset_ids = select(Dataset.id).where(Dataset.project_id == project.id)
    # At most one run is active. Check its dataset IDs even if a project merge changed ownership.
    active_states = ("running", "canceling")
    rows = await session.scalars(select(TrainingRun).where(
        or_(and_(TrainingRun.workspace_id == project.workspace_id, TrainingRun.dataset_id.in_(dataset_ids)),
            TrainingRun.state.in_(active_states)),
    ).order_by(TrainingRun.id).with_for_update())
    owned, busy = [], []
    for run in rows:
        if run.state in active_states:
            inputs = {key for ids in (run.project_datasets or {}).values() for key in ids}
            busy.extend((run, row) for row in datasets if row.id == run.dataset_id or row.id in inputs)
        elif len(run.project_datasets or {}) > 1:
            # Keep the snapshot and its storage in the original workspace.
            run.dataset_id = None
        else:
            owned.append(run)
    return owned, busy


async def _reject_active_uploads(session: AsyncSession, project_id: int) -> None:
    active = (await session.execute(select(Dataset.name, Dataset.is_placeholder).where(
        Dataset.project_id == project_id,
        or_(
            and_(Dataset.is_placeholder.is_(True), Dataset.created_by.is_not(None)),
            Dataset.upload_batches.any(UploadBatch.state == "open"),
            Dataset.upload_sessions.any(UploadSession.state.not_in(("complete", "aborted"))),
            Dataset.upload_jobs.any(UploadJob.state.in_(("queued", "running", "awaiting_class_resolution"))),
        ),
    ))).all()
    if active:
        _conflict("transfer_upload_active", sorted(row.name for row in active if not row.is_placeholder))


async def _name_conflicts(
    session: AsyncSession, workspace_id: int, project_name: str, project_id: int,
) -> list[str]:
    names = set((await session.scalars(select(Project.name).where(
        Project.workspace_id == workspace_id, Project.name == project_name,
    ))).all())
    dataset_names = select(Dataset.name).where(Dataset.project_id == project_id).correlate(None)
    names.update((await session.scalars(select(Dataset.name).where(
        Dataset.workspace_id == workspace_id, Dataset.name.in_(dataset_names),
    ))).all())
    return sorted(names)


async def _membership(
    session: AsyncSession, workspace_id: int, user_id: int,
) -> CurrentWorkspace:
    row = (await session.execute(
        select(Workspace.id, Workspace.kind, WorkspaceMember.role)
        .join(WorkspaceMember, WorkspaceMember.workspace_id == Workspace.id)
        .where(Workspace.id == workspace_id, WorkspaceMember.user_id == user_id)
    )).one_or_none()
    if row is None:
        raise HTTPException(404, detail="워크스페이스를 찾을 수 없습니다.")
    workspace = CurrentWorkspace(row.id, row.kind, workspace_role(row.role))
    check_workspace_role(workspace, "owner")
    return workspace


async def transfer_project(
    session: AsyncSession, *, project_id: int, source_workspace_id: int,
    target_workspace_id: int, user_id: int, settings: Settings,
) -> dict[str, int]:
    # Exclude role/member changes and other transfers, but allow FK KEY SHARE
    # checks by creators already holding a project/dataset lock. FOR UPDATE
    # would deadlock with those creators (Workspace -> Project -> Workspace).
    await session.execute(select(Workspace.id).where(
        Workspace.id.in_([source_workspace_id, target_workspace_id]),
    ).order_by(Workspace.id).with_for_update(key_share=True))
    if await session.scalar(select(Project.id).where(
        Project.id == project_id, Project.workspace_id == source_workspace_id,
    )) is None:
        raise HTTPException(404, detail="프로젝트를 찾을 수 없습니다.")
    source = await _membership(session, source_workspace_id, user_id)
    target = await _membership(session, target_workspace_id, user_id)
    if source_workspace_id == target_workspace_id:
        _conflict("transfer_same_workspace")
    # Completion workers acquire upload rows before updating their dataset.
    # Reject durable active work before taking parent locks to avoid inversion.
    await _reject_active_uploads(session, project_id)
    # Every resource is locked before storage accounting. In particular, the
    # two storage rows are always acquired in workspace-ID order, even for
    # simultaneous transfers in opposite directions.
    project = await session.scalar(select(Project).where(
        Project.id == project_id, Project.workspace_id == source_workspace_id,
    ).with_for_update().execution_options(populate_existing=True))
    if project is None:
        raise HTTPException(404, detail="프로젝트를 찾을 수 없습니다.")
    if target.kind != "team":
        personal = await find_personal_workspace(session, user_id)
        if (source.kind != "team" or personal is None
                or target.id != personal.id or project.personal_workspace_id != target.id):
            _conflict("transfer_target_not_team")
    datasets = list((await session.scalars(select(Dataset).where(
        Dataset.project_id == project_id,
    ).order_by(Dataset.id).with_for_update().execution_options(populate_existing=True))).all())
    dataset_ids = select(Dataset.id).where(Dataset.project_id == project_id).correlate(None)
    await _reject_active_uploads(session, project_id)

    if any(row.workspace_id != source_workspace_id for row in datasets):
        _conflict("transfer_shared_media")
    await ensure_no_auto_labels(session, [row.id for row in datasets])
    for listing in (MarketListing, LabelingListing):
        if await session.scalar(select(listing.id).where(listing.dataset_id.in_(dataset_ids)).limit(1)):
            _conflict("transfer_market_source")
    # A snapshot and its linked sources must stay in the same workspace.
    if await session.scalar(select(DatasetMergeSource.source_dataset_id).where(
        DatasetMergeSource.source_dataset_id.in_(dataset_ids) != DatasetMergeSource.merged_dataset_id.in_(dataset_ids),
    ).limit(1)):
        _conflict("transfer_shared_media")

    # Lock terminal rows too: a retry must not reopen an old upload while
    # ownership changes. A manifest without sessions is also an active upload.
    batches = (await session.execute(select(UploadBatch.dataset_id, UploadBatch.state).where(
        UploadBatch.dataset_id.in_(dataset_ids),
    ).order_by(UploadBatch.id).with_for_update())).all()
    uploads = (await session.execute(select(UploadSession.dataset_id, UploadSession.state).where(
        UploadSession.dataset_id.in_(dataset_ids),
    ).order_by(UploadSession.id).with_for_update())).all()
    jobs = (await session.execute(select(UploadJob.dataset_id, UploadJob.state).where(
        UploadJob.dataset_id.in_(dataset_ids),
    ).order_by(UploadJob.id).with_for_update())).all()
    busy_dataset_ids = (
        {row.dataset_id for row in batches if row.state == "open"}
        | {row.dataset_id for row in uploads if row.state not in {"complete", "aborted"}}
        | {row.dataset_id for row in jobs if row.state in {"queued", "running", "awaiting_class_resolution"}}
    )
    if busy_dataset_ids:
        _conflict("transfer_upload_active", [
            row.name for row in datasets if row.id in busy_dataset_ids and not row.is_placeholder
        ])

    # Keep the set of media IDs in PostgreSQL. Shared images can reference
    # one physical bundle many times, including in very large projects.
    referenced_media = select(Image.media_object_id).where(
        Image.dataset_id.in_(dataset_ids),
    ).correlate(None)
    locked_media = select(
        (MediaObject.original_bytes + MediaObject.display_bytes + MediaObject.thumb_bytes).label("size"),
    ).where(MediaObject.id.in_(referenced_media)).order_by(
        MediaObject.id,
    ).with_for_update().subquery()
    media_bytes = await session.scalar(select(func.coalesce(func.sum(locked_media.c.size), 0)))
    shared = (await session.execute(select(Dataset.id, Dataset.name).join(
        Image, Image.dataset_id == Dataset.id,
    ).where(
        Image.media_object_id.in_(referenced_media),
        Dataset.id.not_in(dataset_ids),
    ).distinct().order_by(Dataset.id))).all()
    if shared:
        _conflict("transfer_shared_media", [row.name for row in shared],
                  datasets=[{"id": row.id, "name": row.name} for row in shared])

    # Ingest locks jobs before writing images; deletion locks media before
    # cascading to images. Keep image locks after both resource groups.
    locked_images = select(Image.id).where(
        Image.dataset_id.in_(dataset_ids),
    ).order_by(Image.id).with_for_update(of=Image).subquery()
    await session.scalar(select(func.count()).select_from(locked_images))
    target_members = select(WorkspaceMember.user_id).where(
        WorkspaceMember.workspace_id == target_workspace_id,
    )

    runs, busy_runs = await lock_project_runs(session, project, datasets)
    if busy_runs:
        _conflict("transfer_run_active", [dataset.name for _, dataset in busy_runs])

    # Old snapshots may predate project_datasets. Never transfer a run with foreign images.
    run_ids = [run.id for run in runs]
    if run_ids and await session.scalar(select(RunImage.id).join(Image).where(
        RunImage.run_id.in_(run_ids), Image.dataset_id.not_in(dataset_ids),
    ).limit(1)):
        _conflict("transfer_shared_media")
    retained = select(TrainingRun.id).where(
        TrainingRun.workspace_id == source_workspace_id, TrainingRun.id.not_in(run_ids),
    )
    moved_images = select(Image.id).where(Image.dataset_id.in_(dataset_ids))
    if await session.scalar(select(RunImage.id).where(
        RunImage.image_id.in_(moved_images),
        RunImage.run_id.in_(retained.where(TrainingRun.state.in_(("queued", "running", "canceling")))),
    ).limit(1)):
        _conflict("transfer_run_active")

    project_name = project.name
    conflicting_names = await _name_conflicts(session, target_workspace_id, project_name, project_id)
    if conflicting_names:
        _conflict("transfer_name_conflict", sorted(conflicting_names))

    export_bytes = await session.scalar(select(func.coalesce(func.sum(ExportArtifact.archive_bytes), 0)).where(
        ExportArtifact.dataset_id.in_(dataset_ids),
    ))
    moved_bytes = int(media_bytes or 0) + int(export_bytes or 0)
    for run in runs:
        moved_bytes += await run_accounted_bytes(settings.storage_dir, run)
    storage = {}
    for workspace_id in sorted((source_workspace_id, target_workspace_id)):
        storage[workspace_id] = await _locked_storage(session, workspace_id)
    source_storage, target_storage = storage[source_workspace_id], storage[target_workspace_id]
    quota = await quota_status(session, target_workspace_id, settings=settings, required_bytes=moved_bytes)
    if not quota.allowed:
        raise HTTPException(413, detail={
            "code": "transfer_team_limit_exceeded" if target.kind == "team" else "transfer_quota_exceeded",
            "message": quota.detail, "required_bytes": moved_bytes, "remaining_bytes": quota.remaining_bytes,
        })

    # A transfer must conserve total usage across both workspaces. A stale
    # source counter previously failed the nonnegative constraint on flush.
    if source_storage.bytes_used < moved_bytes:
        _conflict("transfer_storage_mismatch")

    # A mixed-project run keeps its archived artifacts but loses access to the transferred originals.
    await session.execute(update(RunImage).where(
        RunImage.run_id.in_(retained), RunImage.image_id.in_(moved_images),
    ).values(image_id=None).execution_options(synchronize_session=False))
    # Return only assignments that have no member in the destination. Keep
    # annotation/labeled history and bump the version for open stale editors.
    await session.execute(update(Image).where(
        Image.dataset_id.in_(dataset_ids), Image.label_status == "in_progress",
        Image.assignee_id.not_in(target_members),
    ).values(label_status="unlabeled", assignee_id=None, assigned_at=None,
             version=Image.version + 1).execution_options(synchronize_session=False))
    # Keep IDs, paths, class versions and history. No files are copied.
    await session.execute(update(MediaObject).where(
        MediaObject.id.in_(referenced_media),
    ).values(workspace_id=target_workspace_id).execution_options(synchronize_session=False))
    if source.kind == "personal":
        project.personal_workspace_id = source_workspace_id
    elif target.kind == "personal":
        project.personal_workspace_id = None
    project.workspace_id = target_workspace_id
    for row in (*datasets, *runs):
        row.workspace_id = target_workspace_id
    source_storage.bytes_used -= moved_bytes
    target_storage.bytes_used += moved_bytes
    try:
        await session.flush()
    except IntegrityError as error:
        # Concurrent destination creates can win after the name preflight.
        constraint = getattr(error.orig.__cause__, "constraint_name", None)
        if constraint not in {"uq_projects_workspace_name", "uq_datasets_workspace_name"}:
            raise
        await session.rollback()
        _conflict("transfer_name_conflict", await _name_conflicts(
            session, target_workspace_id, project_name, project_id,
        ))
    return {"project_id": project_id, "workspace_id": target_workspace_id, "moved_bytes": moved_bytes}

"""Admin dashboard API (F26) plus admin-only user deletion.

Except for their own access status, non-admin callers get the same 404 a nonexistent route produces (identical
"Not Found" body, and a catch-all absorbs unknown paths/methods so no 405
betrays the router) — the dashboard is not observable from the outside.
"""

from __future__ import annotations

import asyncio
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.exc import IntegrityError

from app.db import get_session, set_local_lock_timeout
from app.deps import (
    CurrentUser,
    CurrentUserDep,
    ensure_personal_workspace,
    find_personal_workspace,
    get_current_user,
)
from app.models import (
    AdminUser,
    Annotation,
    Image,
    ProjectClass,
    LabelingImport,
    LabelingListing,
    MarketImportJob,
    MarketListing,
    UploadJob,
    Dataset,
    Project,
    TrainingRun,
    UploadSession,
    Workspace,
    WorkspaceMember,
    WorkspaceStorage,
)
from app.services.admin import (
    AuthDirectoryUser,
    delete_auth_account,
    is_admin,
    load_auth_directory,
    load_workspace_usage,
)
from app.services.cleanup import contained_training_run_path
from app.services.quota import (
    apply_dataset_storage_release,
    plan_dataset_storage_release,
    set_quota_limit,
)
from app.services.storage import (
    StorageBoundaryError,
    contained_storage_path,
    finalize_staged_deletions,
    restore_staged_deletions,
    stage_deletions_async,
)
from app.services.uploads import upload_directory
from app.services.workspaces import (
    lock_account_team_memberships,
    release_unreferenced_workspace_media,
    remove_workspace_member,
    revoke_created_workspace_invites,
)
from app.services.dataset_deletion import delete_locked_datasets
from app.services.market_import import (
    enqueue_market_import, job_payload, resolve_market_source, source_folders,
)
from app.services.market_preview import open_preview, preview_item
from app.services.market_store import store_cards
from app.routers.market import Categories, ListingUpdate, listing_rows
from app.routers.labeling_market import LabelingListingUpdate, labeling_listing_rows

router = APIRouter(prefix="/api/admin", tags=["admin"])

async def require_admin(
    request: Request,
    current_user: Annotated[CurrentUser, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> CurrentUser:
    if not await is_admin(session, current_user.id):
        raise HTTPException(status_code=404, detail="Not Found")
    return current_user


AdminDep = Annotated[CurrentUser, Depends(require_admin)]


class AdminWorkspaceBase(BaseModel):
    id: int
    kind: str
    name: str
    bytes_used: int
    limit_bytes: int
    quota_override: bool


class AdminUserWorkspaceRow(AdminWorkspaceBase):
    role: str


class AdminWorkspaceRow(AdminWorkspaceBase):
    owner_user_id: int | None
    member_count: int


class AdminWorkspacesResponse(BaseModel):
    workspaces: list[AdminWorkspaceRow]


class AdminUserRow(BaseModel):
    id: int
    email: str | None
    username: str | None
    created_at: str
    login_methods: list[str]
    bytes_used: int
    limit_bytes: int
    workspaces: list[AdminUserWorkspaceRow]


class AdminOverview(BaseModel):
    user_count: int
    storage_total_bytes: int


class AdminUsersResponse(BaseModel):
    users: list[AdminUserRow]


class AdminQuotaUpdate(BaseModel):
    limit_bytes: int = Field(gt=0, le=2**63 - 1, strict=True)


class AdminQuotaUpdateResponse(BaseModel):
    user_id: int
    limit_bytes: int


class AdminWorkspaceQuotaUpdateResponse(BaseModel):
    workspace_id: int
    limit_bytes: int


async def _workspace_rows(
    session: AsyncSession, default_limit_bytes: int,
) -> tuple[dict[int, list[AdminUserWorkspaceRow]], list[AdminWorkspaceRow]]:
    by_user: dict[int, list[AdminUserWorkspaceRow]] = {}
    workspaces: dict[int, AdminWorkspaceRow] = {}
    for row in await load_workspace_usage(session):
        fields = dict(id=row.id, kind=row.kind, name=row.name, bytes_used=row.bytes_used,
                      limit_bytes=row.quota_limit_bytes if row.quota_limit_bytes is not None else default_limit_bytes,
                      quota_override=row.quota_limit_bytes is not None)
        if row.id not in workspaces:
            workspaces[row.id] = AdminWorkspaceRow(**fields, owner_user_id=None, member_count=0)
        if row.user_id is not None:
            workspaces[row.id].member_count += 1
            if row.role == "owner":
                workspaces[row.id].owner_user_id = row.user_id
            by_user.setdefault(row.user_id, []).append(AdminUserWorkspaceRow(**fields, role=row.role))
    return by_user, sorted(workspaces.values(), key=lambda row: (-row.bytes_used, row.id))


def _row(
    user: AuthDirectoryUser,
    memberships: dict[int, list[AdminUserWorkspaceRow]],
    default_limit_bytes: int,
) -> AdminUserRow:
    workspaces = memberships.get(user.id, [])
    personal = next((row for row in workspaces if row.kind == "personal"), None)
    return AdminUserRow(
        id=user.id,
        email=user.email,
        username=user.username,
        created_at=user.created_at.isoformat(),
        login_methods=list(user.login_methods),
        bytes_used=personal.bytes_used if personal is not None else 0,
        limit_bytes=personal.limit_bytes if personal is not None else default_limit_bytes,
        workspaces=workspaces,
    )


async def _directory(request: Request) -> list[AuthDirectoryUser]:
    settings = request.app.state.settings
    try:
        return await load_auth_directory(settings.auth_database_url)
    except RuntimeError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error


@router.get("/access")
async def admin_access(
    current_user: CurrentUserDep,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> dict[str, bool]:
    return {"admin": await is_admin(session, current_user.id)}


@router.get("/overview", response_model=AdminOverview)
async def admin_overview(
    request: Request,
    _admin: AdminDep,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AdminOverview:
    directory = await _directory(request)
    total = await session.scalar(select(func.coalesce(func.sum(WorkspaceStorage.bytes_used), 0)))
    return AdminOverview(
        user_count=len(directory),
        storage_total_bytes=total,
    )


@router.get("/users", response_model=AdminUsersResponse)
async def admin_users(
    request: Request,
    _admin: AdminDep,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AdminUsersResponse:
    directory = await _directory(request)
    memberships, _workspaces = await _workspace_rows(session, request.app.state.settings.quota_bytes_per_user)
    rows = [
        _row(
            user,
            memberships,
            request.app.state.settings.quota_bytes_per_user,
        )
        for user in directory
    ]
    rows.sort(key=lambda item: (-item.bytes_used, item.id))
    return AdminUsersResponse(users=rows)


@router.get("/workspaces", response_model=AdminWorkspacesResponse)
async def admin_workspaces(
    request: Request, _admin: AdminDep,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AdminWorkspacesResponse:
    await _directory(request)
    _memberships, workspaces = await _workspace_rows(session, request.app.state.settings.quota_bytes_per_user)
    return AdminWorkspacesResponse(workspaces=workspaces)


@router.patch("/workspaces/{workspace_id}/quota", response_model=AdminWorkspaceQuotaUpdateResponse)
async def admin_update_workspace_quota(
    workspace_id: int, body: AdminQuotaUpdate, request: Request, _admin: AdminDep,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AdminWorkspaceQuotaUpdateResponse:
    await _directory(request)
    if not 0 < workspace_id <= 2**31 - 1:
        raise HTTPException(status_code=404, detail="Not Found")
    await set_local_lock_timeout(session)
    workspace = await session.scalar(select(Workspace.id).where(
        Workspace.id == workspace_id,
    ).with_for_update())
    if workspace is None:
        raise HTTPException(status_code=404, detail="Not Found")
    limit_bytes = await set_quota_limit(session, workspace_id, body.limit_bytes)
    await session.commit()
    return AdminWorkspaceQuotaUpdateResponse(workspace_id=workspace_id, limit_bytes=limit_bytes)


@router.patch(
    "/users/{user_id}/quota",
    response_model=AdminQuotaUpdateResponse,
)
async def admin_update_user_quota(
    user_id: int,
    body: AdminQuotaUpdate,
    request: Request,
    _admin: AdminDep,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AdminQuotaUpdateResponse:
    directory = await _directory(request)
    if not any(user.id == user_id for user in directory):
        raise HTTPException(status_code=404, detail="Not Found")

    await set_local_lock_timeout(session)
    workspace = await ensure_personal_workspace(session, user_id)
    limit_bytes = await set_quota_limit(
        session,
        workspace.id,
        body.limit_bytes,
    )
    await session.commit()
    return AdminQuotaUpdateResponse(
        user_id=user_id,
        limit_bytes=limit_bytes,
    )


@router.delete("/users/{user_id}", status_code=204)
async def admin_delete_user(
    user_id: int,
    request: Request,
    admin: AdminDep,
    session: Annotated[AsyncSession, Depends(get_session)],
    confirm: Annotated[bool, Query()] = False,
) -> Response:
    if user_id == admin.id:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "admin-self-delete",
                "message": "자기 자신의 계정은 삭제할 수 없습니다.",
            },
        )
    directory = await _directory(request)
    target = next((user for user in directory if user.id == user_id), None)
    if target is None:
        raise HTTPException(status_code=404, detail="Not Found")
    if await is_admin(session, user_id):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "admin-target-admin",
                "message": (
                    "관리자 계정은 삭제할 수 없습니다. "
                    "관리자 권한을 회수한 뒤 다시 시도하세요."
                ),
            },
        )

    team_workspace_ids = await lock_account_team_memberships(session, user_id)

    # Admin URLs continue to name auth users. Resolve their personal scope
    # through membership; a workspace id can also name an unrelated team.
    workspace = await find_personal_workspace(session, user_id)
    workspace_id = workspace.id if workspace is not None else None
    projects = list(
        (
            await session.scalars(
                select(Project)
                .where(Project.workspace_id == workspace_id)
                .order_by(Project.id)
                .with_for_update()
            )
        ).all()
    )
    datasets = list(
        (
            await session.scalars(
                select(Dataset)
                .where(Dataset.workspace_id == workspace_id)
                .order_by(Dataset.id)
                .with_for_update()
            )
        ).all()
    )
    runs = list(
        (
            await session.scalars(
                select(TrainingRun)
                .where(TrainingRun.workspace_id == workspace_id)
                .order_by(TrainingRun.id)
                .with_for_update()
            )
        ).all()
    )
    active_runs = [run for run in runs if run.state in {"running", "canceling"}]
    if active_runs:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "admin-user-active-runs",
                "message": (
                    "진행 중이거나 취소 중인 학습이 있어 사용자를 "
                    "삭제할 수 없습니다. 학습이 끝난 뒤 다시 시도하세요."
                ),
            },
        )

    bytes_used = (
        await session.scalar(
            select(WorkspaceStorage.bytes_used).where(
                WorkspaceStorage.workspace_id == workspace_id
            )
        )
        or 0
    )
    visible_datasets = [
        dataset for dataset in datasets if not dataset.is_placeholder
    ]
    if not confirm:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "admin-user-delete-confirmation-required",
                "requires_confirmation": True,
                "warning": "이 작업은 되돌릴 수 없습니다.",
                "email": target.email,
                "username": target.username,
                "project_count": len(projects),
                "dataset_count": len(visible_datasets),
                "bytes_used": bytes_used,
            },
        )

    dataset_ids = [dataset.id for dataset in datasets]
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
    deletion_paths = [
        dataset.storage_path for dataset in datasets if dataset.storage_path
    ]
    deletion_paths.extend(
        upload_directory(request.app.state.settings, upload_id)
        for upload_id in upload_ids
    )
    deletion_paths.extend(
        contained_training_run_path(storage_dir, run.out_dir) for run in runs
    )

    staged_deletions = await stage_deletions_async(storage_dir, deletion_paths, session)
    try:
        await revoke_created_workspace_invites(session, user_id)
        for team_workspace_id in team_workspace_ids:
            await remove_workspace_member(
                session, workspace_id=team_workspace_id, user_id=user_id,
            )
        for run in runs:
            await session.delete(run)
        await session.flush()
        for dataset in datasets:
            await session.delete(dataset)
        await session.flush()
        await apply_dataset_storage_release(session, release_plan)
        if workspace is not None:
            await release_unreferenced_workspace_media(session, workspace.id)
        for project in projects:
            await session.delete(project)
        await session.execute(
            delete(AdminUser).where(AdminUser.user_id == user_id)
        )
        await session.execute(
            delete(WorkspaceStorage).where(WorkspaceStorage.workspace_id == workspace_id)
        )
        if workspace is not None:
            # Resource FKs are restrictive. Flush their deletions before the
            # personal workspace and its cascading membership rows are removed.
            await session.flush()
            await session.delete(workspace)
        await session.commit()
    except BaseException as error:
        restore_staged_deletions(reversed(staged_deletions))
        try:
            await session.rollback()
        except BaseException as rollback_error:
            error.add_note(
                "admin user delete rollback also failed: "
                f"{type(rollback_error).__name__}"
            )
        raise

    await asyncio.to_thread(finalize_staged_deletions, staged_deletions)

    settings = request.app.state.settings
    try:
        await delete_auth_account(settings.auth_database_url, user_id)
    except RuntimeError as error:
        # The project-side data is already gone; retrying the same delete
        # only removes the remaining login account.
        raise HTTPException(status_code=502, detail=str(error)) from error
    return Response(status_code=204)


async def require_market_admin(
    current_user: Annotated[CurrentUser, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> CurrentUser:
    if not await is_admin(session, current_user.id):
        raise HTTPException(403, "관리자만 사용할 수 있습니다.")
    return current_user


MarketAdminDep = Annotated[CurrentUser, Depends(require_market_admin)]


async def _admin_listing_preview(model, listing_id, n, request, session):
    # Same thumbnail boundary as the public catalogs; admins may also see drafts.
    if not 0 <= n < 6 or not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    path = await session.scalar(select(Image.thumb_path).join(model, model.dataset_id == Image.dataset_id)
        .where(model.id == listing_id).order_by(Image.id).offset(n).limit(1))
    if path is None:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    try:
        stored = contained_storage_path(request.app.state.settings.storage_dir, path)
    except (StorageBoundaryError, ValueError):
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.") from None
    if not stored.is_file():
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    return FileResponse(stored, headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


@router.get("/market/listings/{listing_id}/preview/{n}")
async def admin_market_preview(listing_id: int, n: int, request: Request, _admin: MarketAdminDep,
                               session: Annotated[AsyncSession, Depends(get_session)]):
    return await _admin_listing_preview(MarketListing, listing_id, n, request, session)


@router.get("/market/listings/{listing_id}/preview-labels")
async def admin_market_preview_labels(listing_id: int, _admin: MarketAdminDep,
                                     session: Annotated[AsyncSession, Depends(get_session)]):
    # Labels for the six preview photos, in the same Image.id order as preview/{n}.
    if not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "상품을 찾을 수 없습니다.")
    dataset = await session.scalar(select(Dataset).join(MarketListing, MarketListing.dataset_id == Dataset.id)
        .where(MarketListing.id == listing_id))
    if dataset is None:
        raise HTTPException(404, "상품을 찾을 수 없습니다.")
    images = (await session.execute(select(Image.id, Image.width, Image.height)
        .where(Image.dataset_id == dataset.id).order_by(Image.id).limit(6))).all()
    shapes: dict[int, list[dict]] = {image.id: [] for image in images}
    for row in await session.scalars(select(Annotation).where(Annotation.image_id.in_(list(shapes)))
                                     .order_by(Annotation.image_id, Annotation.id)):
        shapes[row.image_id].append({"class_id": row.class_id, "cx": row.cx, "cy": row.cy, "w": row.w, "h": row.h,
                                     "points": row.points})
    classes = (await session.execute(select(ProjectClass.class_id, ProjectClass.name, ProjectClass.color)
        .where(ProjectClass.project_id == dataset.project_id).order_by(ProjectClass.class_id))).all()
    return {"classes": [{"id": item.class_id, "name": item.name, "color": item.color} for item in classes],
            "images": [{"width": image.width, "height": image.height, "shapes": shapes[image.id]} for image in images]}


@router.get("/labeling-market/listings/{listing_id}/preview/{n}")
async def admin_labeling_preview(listing_id: int, n: int, request: Request, _admin: MarketAdminDep,
                                 session: Annotated[AsyncSession, Depends(get_session)]):
    return await _admin_listing_preview(LabelingListing, listing_id, n, request, session)


@router.get("/market/listings")
async def admin_market_listings(_admin: MarketAdminDep, categories: Categories,
                               session: Annotated[AsyncSession, Depends(get_session)]):
    return {"fields": categories.fields, "listings": await listing_rows(session, categories, admin=True)}


@router.get("/market/store-catalog")
async def admin_store_catalog(request: Request, response: Response, _admin: MarketAdminDep, categories: Categories,
                             session: Annotated[AsyncSession, Depends(get_session)]):
    response.headers["Cache-Control"] = "private, no-store"
    rows = await listing_rows(session, categories, admin=True)
    cards = await asyncio.to_thread(store_cards, request.app.state.settings, rows)
    return {"fields": categories.fields, "listings": cards}


@router.patch("/market/listings/{listing_id}")
async def admin_market_listing_update(listing_id: int, body: ListingUpdate, _admin: MarketAdminDep, categories: Categories,
                                     session: Annotated[AsyncSession, Depends(get_session)]):
    if not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "상품을 찾을 수 없습니다.")
    listing = await session.scalar(select(MarketListing).where(MarketListing.id == listing_id).with_for_update())
    if listing is None:
        raise HTTPException(404, "상품을 찾을 수 없습니다.")
    changes = body.model_dump(exclude_unset=True)
    if "field" in changes:
        source_field = categories.for_source(listing.source_folder)
        if source_field:
            if body.field != source_field and body.field != listing.field:
                raise HTTPException(422, "원본 폴더가 정한 분야입니다.")
            changes.pop("field")
        elif body.field is not None and body.field != listing.field:
            if body.field not in categories.fields or len(body.field) > 32:
                raise HTTPException(422, "NAS 분류 목록에서 분야를 선택해 주세요.")
    for key, value in changes.items():
        setattr(listing, key, value)
    if listing.status == "published" and (not listing.title.strip() or listing.price is None):
        raise HTTPException(422, "제목과 가격을 입력한 뒤 공개해 주세요.")
    await session.commit()
    return (await listing_rows(session, categories, admin=True, listing_id=listing_id))[0]


@router.delete("/market/listings/{listing_id}", status_code=204)
async def admin_market_listing_delete(listing_id: int, request: Request, _admin: MarketAdminDep,
                                     session: Annotated[AsyncSession, Depends(get_session)]):
    if not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "상품을 찾을 수 없습니다.")
    # The listing is deleted with its dataset (ON DELETE CASCADE); the shared helper
    # also removes the stored images and releases the workspace quota.
    dataset = await session.scalar(select(Dataset).join(MarketListing, MarketListing.dataset_id == Dataset.id)
        .where(MarketListing.id == listing_id).with_for_update(of=Dataset))
    if dataset is None:
        raise HTTPException(404, "상품을 찾을 수 없습니다.")
    project_id = dataset.project_id
    await delete_locked_datasets(session, request.app.state.settings.storage_dir, [dataset])
    # Each import creates its own project; an empty one left behind would make the
    # next import of the same folder take a hashed name.
    project = await session.scalar(select(Project).where(Project.id == project_id).with_for_update())
    if project is not None and await session.scalar(select(Dataset.id).where(Dataset.project_id == project_id).limit(1)) is None:
        await session.delete(project)
        await session.commit()
    return Response(status_code=204)


@router.get("/market/source-preview")
def market_source_preview(request: Request, response: Response, _admin: MarketAdminDep, path: str):
    response.headers["Cache-Control"] = "private, no-store"
    return open_preview(request.app.state.settings, path)


@router.get("/market/source-preview/{position}/{part}")
def market_source_preview_item(request: Request, response: Response, _admin: MarketAdminDep, path: str, position: int,
                               part: Literal["labels", "image", "thumb"],
                               snapshot: Annotated[str, Query(pattern=r"^[0-9a-f]{32}\.[0-9a-f]{24}$")]):
    response.headers["Cache-Control"] = "private, no-store"
    return preview_item(request.app.state.settings, path, snapshot, position, part)


@router.get("/market/sources")
async def market_sources(request: Request, _admin: MarketAdminDep,
                         session: Annotated[AsyncSession, Depends(get_session)], path: str | None = None):
    root, folders = await asyncio.to_thread(source_folders, request.app.state.settings, path)
    keys = [name for _, name in folders]
    if not keys:
        return {"root": root, "sources": []}
    jobs = (await session.scalars(select(MarketImportJob).where(
        MarketImportJob.source_folder.in_(keys),
        ~MarketImportJob.id.in_(select(LabelingImport.job_id))).distinct(MarketImportJob.source_folder)
        .order_by(MarketImportJob.source_folder, MarketImportJob.id.desc()))).all()
    latest = {job.source_folder: job_payload(job) for job in jobs}
    labeling_jobs = (await session.execute(select(MarketImportJob, LabelingImport).join(
        LabelingImport, LabelingImport.job_id == MarketImportJob.id).where(MarketImportJob.source_folder.in_(keys)).distinct(MarketImportJob.source_folder)
        .order_by(MarketImportJob.source_folder, MarketImportJob.id.desc()))).all()
    latest_labeling = {job.source_folder: job_payload(job, labeling=detail) for job, detail in labeling_jobs}
    labeling_types = dict((await session.execute(select(LabelingListing.source_folder, LabelingListing.label_type).join(Dataset)
        .where(LabelingListing.source_folder.in_(keys), Dataset.is_placeholder.is_(False)))).all())
    registered = set(await session.scalars(select(MarketListing.source_folder).join(Dataset)
        .where(MarketListing.source_folder.in_(keys), Dataset.is_placeholder.is_(False)).distinct()))
    return {"root": root, "sources": [{"name": name, "path": relative, "registered": name in registered, "last_import": latest.get(name),
                         "last_labeling_import": latest_labeling.get(name),
                         "labeling_label_type": labeling_types.get(name)} for relative, name in folders]}


@router.post("/market/sources/{name:path}/import", status_code=202)
async def market_import_start(name: str, request: Request, admin: MarketAdminDep,
                              session: Annotated[AsyncSession, Depends(get_session)]):
    name, _ = await asyncio.to_thread(resolve_market_source, request.app.state.settings, name)
    job = MarketImportJob(source_folder=name, created_by=admin.id)
    session.add(job)
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        raise HTTPException(409, "이 폴더를 이미 불러오고 있습니다.") from None
    enqueue_market_import(request.app, job.id)
    return job_payload(job)


@router.get("/market/imports/{job_id}")
async def market_import_status(job_id: int, _admin: MarketAdminDep,
                               session: Annotated[AsyncSession, Depends(get_session)]):
    if not 0 < job_id <= 2**31 - 1:
        raise HTTPException(404, "불러오기 작업을 찾을 수 없습니다.")
    job = await session.get(MarketImportJob, job_id)
    if job is None:
        raise HTTPException(404, "불러오기 작업을 찾을 수 없습니다.")
    upload = await session.get(UploadJob, job.upload_job_id) if job.upload_job_id else None
    return job_payload(job, upload, await session.get(LabelingImport, job.id))


class LabelingImportStart(BaseModel):
    model_config = ConfigDict(extra="forbid")
    label_type: Literal["bbox", "polygon"]


@router.post("/market/sources/{name:path}/labeling-import", status_code=202)
async def labeling_import_start(name: str, body: LabelingImportStart, request: Request, admin: MarketAdminDep,
                                session: Annotated[AsyncSession, Depends(get_session)]):
    name, _ = await asyncio.to_thread(resolve_market_source, request.app.state.settings, name)
    job = MarketImportJob(source_folder=name, created_by=admin.id)
    session.add(job)
    try:
        # The existing active-folder index serializes both import kinds. Read
        # the fixed type after acquiring that slot, including a just-finished job.
        await session.flush()
        existing_type = await session.scalar(select(LabelingListing.label_type).where(LabelingListing.source_folder == name))
        if existing_type is not None and existing_type != body.label_type:
            await session.rollback()
            raise HTTPException(409, "이미 등록한 라벨 종류는 바꿀 수 없습니다.")
        detail = LabelingImport(job_id=job.id, label_type=body.label_type)
        session.add(detail)
        await session.commit()
    except IntegrityError:
        await session.rollback()
        raise HTTPException(409, "이 폴더를 이미 불러오고 있습니다.") from None
    enqueue_market_import(request.app, job.id)
    return job_payload(job, labeling=detail)


@router.get("/labeling-market/listings")
async def admin_labeling_listings(request: Request, response: Response, _admin: MarketAdminDep,
                                session: Annotated[AsyncSession, Depends(get_session)], include_nas: bool = False):
    response.headers["Cache-Control"] = "private, no-store"
    rows = await labeling_listing_rows(session, admin=True)
    if include_nas:
        try:
            rows = await asyncio.to_thread(store_cards, request.app.state.settings, rows, labeling=True)
        except HTTPException as error:
            return {"listings": rows, "nas_error": error.detail}
    return {"listings": rows}


@router.patch("/labeling-market/listings/{listing_id}")
async def admin_labeling_listing_update(listing_id: int, body: LabelingListingUpdate, _admin: MarketAdminDep,
                                        session: Annotated[AsyncSession, Depends(get_session)]):
    if not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "항목을 찾을 수 없습니다.")
    listing = await session.scalar(select(LabelingListing).where(LabelingListing.id == listing_id).with_for_update())
    if listing is None:
        raise HTTPException(404, "항목을 찾을 수 없습니다.")
    for key, value in body.model_dump(exclude_unset=True).items():
        setattr(listing, key, value)
    if listing.status == "published" and not listing.title.strip():
        raise HTTPException(422, "제목을 입력한 뒤 공개해 주세요.")
    await session.commit()
    return (await labeling_listing_rows(session, admin=True, listing_id=listing_id))[0]


@router.api_route(
    "/{rest:path}",
    methods=["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"],
    include_in_schema=False,
)
async def admin_catch_all(rest: str, _admin: AdminDep) -> None:
    # Unknown admin paths and mismatched methods behave exactly like any
    # nonexistent route — for admins and non-admins alike.
    raise HTTPException(status_code=404, detail="Not Found")

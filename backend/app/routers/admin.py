"""Admin dashboard API (F26) plus admin-only user deletion.

Except for their own access status, non-admin callers get the same 404 a nonexistent route produces (identical
"Not Found" body, and a catch-all absorbs unknown paths/methods so no 405
betrays the router) — the dashboard is not observable from the outside.
"""

from __future__ import annotations

import asyncio
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.config import Settings
from app.db import get_session, set_local_lock_timeout
from app.deps import (
    CurrentUser,
    CurrentUserDep,
    ensure_personal_workspace,
    find_personal_workspace,
    get_current_user,
    workspace_role,
)
from app.models import (
    AdminUser,
    Image,
    LabelingImport,
    LabelingListing,
    MarketImportJob,
    MarketListing,
    UploadJob,
    Dataset,
    DatasetClass,
    Project,
    TrainingRun,
    UploadSession,
    Workspace,
    WorkspaceStorage,
)
from app.services.admin import (
    AuthDirectoryUser,
    auth_directory_summary,
    delete_auth_account,
    is_admin,
    load_auth_directory,
    load_member_identities,
    load_workspace_totals,
    load_workspace_usage,
)
from app.services.cleanup import contained_training_run_path
from app.services.quota import (
    _locked_storage,
    apply_dataset_storage_release,
    market_storage_ids,
    plan_dataset_storage_release,
    set_quota_limit,
)
from app.services.storage import (
    commit_deletions,
    stage_deletions_async,
)
from app.services.uploads import existing_upload_directories
from app.services.workspaces import (
    lock_account_team_memberships,
    release_unreferenced_workspace_media,
    remove_workspace_member,
    revoke_created_workspace_invites,
)
from app.services.dataset_deletion import dataset_deletion_path, delete_locked_datasets
from app.services.market_import import (
    enqueue_market_import, job_payload, resolve_market_source, source_folders,
)
from app.services.market_preview import open_preview, preview_item
from app.services.market_store import store_cards
from app.routers.market import (
    Categories, Folder, ListingUpdate, browse_page, image_thumb, listing_rows, preview_labels, thumb_response,
)
from app.routers.labeling_market import LabelingListingUpdate, labeling_listing_rows
from app.routers.runs import RunSummary, _latest_epoch, _summary

router = APIRouter(prefix="/api/admin", tags=["admin"])

async def require_admin(
    request: Request,
    current_user: Annotated[CurrentUser, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> CurrentUser:
    if not await is_admin(session, current_user.id):
        raise HTTPException(status_code=404, detail="Not Found")
    await session.rollback()  # Release the grant lookup before auth-service or NAS I/O.
    return current_user


AdminDep = Annotated[CurrentUser, Depends(require_admin)]


class AdminWorkspaceBase(BaseModel):
    id: int
    kind: str
    name: str
    bytes_used: int
    limit_bytes: int | None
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


async def _memberships(
    session: AsyncSession, settings: Settings,
) -> dict[int, list[AdminUserWorkspaceRow]]:
    by_user: dict[int, list[AdminUserWorkspaceRow]] = {}
    for row in await load_workspace_usage(session, settings):
        by_user.setdefault(row.user_id, []).append(AdminUserWorkspaceRow(
            id=row.id, kind=row.kind, name=row.name, bytes_used=row.bytes_used,
            limit_bytes=row.limit_bytes, quota_override=row.quota_override, role=workspace_role(row.role),
        ))
    return by_user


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


async def _auth_query(request: Request, query, *args, **kwargs):
    try:
        return await query(request.app.state.settings.auth_database_url, *args, **kwargs)
    except RuntimeError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error


async def _target_identity(request: Request, user_id: int) -> tuple[str | None, str | None]:
    if not 0 < user_id <= 2**31 - 1:
        raise HTTPException(status_code=404, detail="Not Found")
    identities = await _auth_query(request, load_member_identities, [user_id])
    if user_id not in identities:
        raise HTTPException(status_code=404, detail="Not Found")
    return identities[user_id]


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
    user_count = await _auth_query(request, auth_directory_summary, count_users=True)
    total = await session.scalar(select(func.coalesce(func.sum(WorkspaceStorage.bytes_used), 0)))
    return AdminOverview(
        user_count=user_count,
        storage_total_bytes=total,
    )


@router.get("/users", response_model=AdminUsersResponse)
async def admin_users(
    request: Request,
    _admin: AdminDep,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AdminUsersResponse:
    directory = await _auth_query(request, load_auth_directory)
    memberships = await _memberships(session, request.app.state.settings)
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
    await _auth_query(request, auth_directory_summary, count_users=False)
    workspaces = await load_workspace_totals(session, request.app.state.settings)
    return AdminWorkspacesResponse(workspaces=workspaces)


@router.patch("/workspaces/{workspace_id}/quota", response_model=AdminWorkspaceQuotaUpdateResponse)
async def admin_update_workspace_quota(
    workspace_id: int, body: AdminQuotaUpdate, request: Request, _admin: AdminDep,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AdminWorkspaceQuotaUpdateResponse:
    await _auth_query(request, auth_directory_summary, count_users=False)
    if not 0 < workspace_id <= 2**31 - 1:
        raise HTTPException(status_code=404, detail="Not Found")
    await set_local_lock_timeout(session)
    kind = await session.scalar(select(Workspace.kind).where(
        Workspace.id == workspace_id,
    ).with_for_update())
    if kind is None:
        raise HTTPException(status_code=404, detail="Not Found")
    if kind == "team":
        storage = await _locked_storage(session, workspace_id)
        if await session.scalar(select(Workspace.id).where(
            Workspace.id == workspace_id, Workspace.id.in_(market_storage_ids()),
        )):
            raise HTTPException(status_code=409, detail={
                "code": "market_quota_fixed",
                "message": "마켓 원본 저장소에는 팀 한도를 설정할 수 없습니다.",
            })
        if body.limit_bytes < storage.bytes_used:
            raise HTTPException(status_code=409, detail={
                "code": "team_limit_below_usage",
                "message": "현재 팀 사용량보다 낮은 한도를 설정할 수 없습니다.",
            })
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
    await _target_identity(request, user_id)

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
    email, username = await _target_identity(request, user_id)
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
                "email": email,
                "username": username,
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
    deletion_paths = [path for dataset in datasets if (path := dataset_deletion_path(dataset))]
    deletion_paths.extend(await asyncio.to_thread(existing_upload_directories, storage_dir, upload_ids))
    deletion_paths.extend(
        contained_training_run_path(storage_dir, run.out_dir) for run in runs
    )

    staged_deletions = await stage_deletions_async(storage_dir, deletion_paths, session)
    async with commit_deletions(session, staged_deletions):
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
    await session.rollback()  # Release the grant lookup before auth-service or NAS I/O.
    return current_user


MarketAdminDep = Annotated[CurrentUser, Depends(require_market_admin)]


async def _admin_listing_preview(model, listing_id, n, request, session):
    # Same thumbnail boundary as the public catalogs; admins may also see drafts.
    if not 0 <= n < 6 or not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "미리보기를 찾을 수 없습니다.")
    path = await session.scalar(select(Image.thumb_path).join(model, model.dataset_id == Image.dataset_id)
        .where(model.id == listing_id).order_by(Image.id).offset(n).limit(1))
    return await thumb_response(session, request.app.state.settings, path)


@router.get("/market/listings/{listing_id}/preview/{n}")
async def admin_market_preview(listing_id: int, n: int, request: Request, _admin: MarketAdminDep,
                               session: Annotated[AsyncSession, Depends(get_session)]):
    return await _admin_listing_preview(MarketListing, listing_id, n, request, session)


async def _admin_listing_dataset(session: AsyncSession, listing_id: int) -> Dataset:
    # Any listing, draft included: admins preview before publishing.
    if not 0 < listing_id <= 2**31 - 1:
        raise HTTPException(404, "상품을 찾을 수 없습니다.")
    dataset = await session.scalar(select(Dataset).join(MarketListing, MarketListing.dataset_id == Dataset.id)
        .where(MarketListing.id == listing_id))
    if dataset is None:
        raise HTTPException(404, "상품을 찾을 수 없습니다.")
    return dataset


@router.get("/market/listings/{listing_id}/preview-labels")
async def admin_market_preview_labels(listing_id: int, _admin: MarketAdminDep,
                                     session: Annotated[AsyncSession, Depends(get_session)]):
    return await preview_labels(session, await _admin_listing_dataset(session, listing_id))


@router.get("/market/listings/{listing_id}/browse")
async def admin_market_browse(listing_id: int, _admin: MarketAdminDep,
                              session: Annotated[AsyncSession, Depends(get_session)], folder: Folder = None):
    return await browse_page(session, await _admin_listing_dataset(session, listing_id), folder)


@router.get("/market/listings/{listing_id}/images/{image_id}")
async def admin_market_image(listing_id: int, image_id: int, request: Request, _admin: MarketAdminDep,
                             session: Annotated[AsyncSession, Depends(get_session)]):
    return await image_thumb(request, session, await _admin_listing_dataset(session, listing_id), image_id, preview_only=False)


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
    rows = await listing_rows(session, categories, admin=True, storage_dir=request.app.state.settings.storage_dir)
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
    if changes.pop("prepare_model", False):
        if listing.status != "published" or changes:
            raise HTTPException(422, "공개된 상품을 선택한 뒤 학습을 요청해 주세요.")
        if listing.test_state == "queued" or listing.pending_run_id:
            raise HTTPException(409, "이미 모델 학습 대기열에 추가된 상품입니다.")
        if listing.test_run_id:
            run = await session.get(TrainingRun, listing.test_run_id)
            if run and run.state in ("running", "canceling", "queued"):
                raise HTTPException(409, "이미 모델을 학습 중입니다.")
        listing.test_state = "queued"
    if "field" in changes:
        source_field = categories.for_source(listing.source_folder)
        if source_field:
            if body.field != source_field and body.field != listing.field:
                raise HTTPException(422, "원본 폴더가 정한 분야입니다.")
            changes.pop("field")
        elif body.field is not None and body.field != listing.field:
            if body.field not in categories.fields or len(body.field) > 32:
                raise HTTPException(422, "NAS 분류 목록에서 분야를 선택해 주세요.")
    if listing.status != "published" and changes.get("status") == "published":
        listing.test_state = "queued"
        listing.pending_run_id = None
        listing.test_run_id = None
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
    root, folders, images = await asyncio.to_thread(source_folders, request.app.state.settings, path)
    keys = [name for _, name in folders]
    if not keys:
        return {"root": root, "sources": [], "image_count": images}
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
    return {"root": root, "image_count": images, "sources": [{"name": name, "path": relative, "registered": name in registered, "last_import": latest.get(name),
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
    row = (await session.execute(
        select(MarketImportJob, UploadJob, LabelingImport)
        .select_from(MarketImportJob)
        .outerjoin(UploadJob, UploadJob.id == MarketImportJob.upload_job_id)
        .outerjoin(LabelingImport, LabelingImport.job_id == MarketImportJob.id)
        .options(load_only(UploadJob.image_processed, UploadJob.image_total))
        .where(MarketImportJob.id == job_id)
    )).one_or_none()
    if row is None:
        raise HTTPException(404, "불러오기 작업을 찾을 수 없습니다.")
    return job_payload(*row)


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
        await session.close()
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
    if listing.status == "published" and not await session.scalar(
        select(select(DatasetClass).where(DatasetClass.dataset_id == listing.dataset_id).exists())
    ):
        raise HTTPException(422, "클래스가 없는 항목은 공개할 수 없습니다.")
    await session.commit()
    return (await labeling_listing_rows(session, admin=True, listing_id=listing_id))[0]


class MarketRun(RunSummary):
    listing_id: int
    listing_title: str
    workspace_id: int


# Outside /market/ so the app API, which also serves each run's detail, answers it.
@router.get("/market-runs")
async def admin_market_runs(_admin: MarketAdminDep,
                            session: Annotated[AsyncSession, Depends(get_session)]) -> dict[str, list[MarketRun]]:
    rows = await session.execute(
        select(TrainingRun, _latest_epoch(), MarketListing.id, MarketListing.title)
        .join(MarketListing, MarketListing.dataset_id == TrainingRun.dataset_id)
        .join(Dataset, (Dataset.id == MarketListing.dataset_id) & (Dataset.workspace_id == TrainingRun.workspace_id))
        # shortcut: newest 200 only, retention keeps a workspace's ended runs near ten; page it if that changes
        .order_by(TrainingRun.created_at.desc(), TrainingRun.id.desc()).limit(200)
    )
    return {"items": [
        MarketRun(**_summary(run, int(epoch), "team").model_dump(), listing_id=listing_id, listing_title=title,
                  workspace_id=run.workspace_id)
        for run, epoch, listing_id, title in rows
    ]}


@router.api_route(
    "/{rest:path}",
    methods=["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"],
    include_in_schema=False,
)
async def admin_catch_all(rest: str, _admin: AdminDep) -> None:
    # Unknown admin paths and mismatched methods behave exactly like any
    # nonexistent route — for admins and non-admins alike.
    raise HTTPException(status_code=404, detail="Not Found")

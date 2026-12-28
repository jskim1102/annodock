"""FastAPI application factory for the dataset viewer service."""

from __future__ import annotations

import asyncio
import logging
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy.exc import DBAPIError

from app.auth.jwks import JWKSVerifier
from app.auth.middleware import AuthenticationMiddleware
from app.config import Settings, get_settings
from app.db import create_engine, create_session_factory, is_retryable_lock_error
from app.routers.admin import router as admin_router
from app.services.admin import dispose_auth_engine
from app.routers.annotations import router as annotations_router
from app.routers.assignments import router as assignments_router
from app.routers.auto_labeling import router as auto_labeling_router
from app.routers.bbox_shortcuts import router as bbox_shortcuts_router
from app.routers.datasets import router as datasets_router
from app.routers.images import router as images_router
from app.routers.invites import router as invites_router
from app.routers.jobs import router as jobs_router
from app.routers.models import router as models_router
from app.routers.market import router as market_router
from app.routers.market_trials import router as market_trials_router
from app.services.market_training import tend_listing_models
from app.routers.labeling_market import router as labeling_market_router
from app.routers.labeling_work import review as labeling_review_router, router as labeling_work_router
from app.routers.projects import router as projects_router
from app.routers.runs import router as runs_router
from app.routers.storage import router as storage_router
from app.routers.training import router as training_router
from app.routers.training import runs_router as training_runs_router
from app.routers.uploads import router as uploads_router
from app.routers.workspaces import router as workspaces_router
from app.services.storage import recover_dataset_deletions, recover_merge_staging
from app.services.preparation import shutdown_preparation
from app.services.reaper import _periodic, run_reaper_loop
from app.services.jobs import recover_upload_jobs
from app.services.market_import import recover_market_imports


def _redact_invite_path(record: logging.LogRecord) -> bool:
    # Uvicorn passes the request path as the third access log argument.
    args = record.args
    if isinstance(args, tuple) and len(args) == 5 and str(args[2]).startswith("/api/invites/"):
        record.args = (*args[:2], "/api/invites/[redacted]", *args[3:])
    return True


logging.getLogger("uvicorn.access").addFilter(_redact_invite_path)


def create_app(
    settings: Settings | None = None,
    *,
    auto_start_jobs: bool = True,
    jwks_verifier: JWKSVerifier | None = None,
) -> FastAPI:
    runtime = settings or get_settings()
    verifier = jwks_verifier or JWKSVerifier(str(runtime.auth_base_url))
    owns_verifier = jwks_verifier is None

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        reaper_task = None
        if application.state.auto_start_jobs and runtime.market_import_worker_only:
            await recover_market_imports(application)
        elif application.state.auto_start_jobs:
            await recover_dataset_deletions(runtime.storage_dir, application.state.session_factory)
            await asyncio.to_thread(recover_merge_staging, runtime.storage_dir)
            await recover_upload_jobs(application)
            await recover_market_imports(application)
            application.state.job_tasks.add(asyncio.create_task(
                _periodic(lambda: tend_listing_models(application), 15), name="market-model-queue",
            ))
            reaper_task = asyncio.create_task(
                run_reaper_loop(
                    application.state.session_factory,
                    storage_dir=runtime.storage_dir,
                    keep_count=runtime.run_artifact_keep_count,
                    keep_days=runtime.run_artifact_keep_days,
                    upload_ttl_hours=runtime.upload_gc_ttl_hours,
                    resolution_ttl_days=(
                        runtime.upload_gc_resolution_ttl_days
                    ),
                ),
                name="training-run-reaper",
            )
        application.state.reaper_task = reaper_task
        try:
            yield
        finally:
            job_tasks = list(application.state.job_tasks)
            for task in job_tasks:
                task.cancel()
            if job_tasks:
                await asyncio.gather(*job_tasks, return_exceptions=True)
            if reaper_task is not None:
                reaper_task.cancel()
                with suppress(asyncio.CancelledError):
                    await reaper_task
            if owns_verifier:
                await verifier.aclose()
            await asyncio.to_thread(application.state.inference_executor.shutdown, cancel_futures=True)
            await asyncio.to_thread(application.state.labeling_executor.shutdown, cancel_futures=True)
            await shutdown_preparation()
            await dispose_auth_engine()

    application = FastAPI(title="dataset-viewer", lifespan=lifespan)
    application.state.settings = runtime
    application.state.engine = create_engine(runtime.database_url)
    application.state.session_factory = create_session_factory(
        application.state.engine
    )
    application.state.auto_start_jobs = auto_start_jobs
    application.state.job_tasks = set()
    application.state.dataset_jobs = {}
    # Leave room for interactive queries during a backlog or startup recovery.
    application.state.dataset_job_slots = asyncio.Semaphore(2)
    # Each import holds a PostgreSQL advisory lock connection and needs a
    # second connection for ingest. Wait outside the pool, including recovery.
    application.state.market_import_slots = asyncio.Semaphore(2)
    # The model is serialized already. Queue paths here, before decoding,
    # instead of blocking shared file-I/O threads on the model lock.
    application.state.inference_executor = ThreadPoolExecutor(
        max_workers=1, thread_name_prefix="run-inference",
    )
    application.state.labeling_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="labeling-diff")
    application.state.comparing_users = set()
    application.state.jwks_verifier = verifier

    @application.exception_handler(DBAPIError)
    async def database_error_handler(
        _request: Request,
        error: DBAPIError,
    ) -> JSONResponse:
        if not is_retryable_lock_error(error):
            raise error
        return JSONResponse(
            status_code=503,
            headers={"Retry-After": "1"},
            content={
                "detail": {
                    "code": "database_busy",
                    "message": (
                        "다른 작업이 처리 중입니다. 잠시 후 다시 시도하세요."
                    ),
                    "retryable": True,
                }
            },
        )

    application.add_middleware(
        AuthenticationMiddleware,
        verifier=verifier,
    )
    application.add_middleware(
        CORSMiddleware,
        allow_origins=list(runtime.cors_origins),
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["*"],
    )

    @application.get("/api/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    application.include_router(labeling_review_router)  # Before the admin catch-all.
    application.include_router(labeling_work_router)
    application.include_router(admin_router)
    application.include_router(market_router)
    application.include_router(market_trials_router)
    application.include_router(labeling_market_router)
    application.include_router(workspaces_router)
    application.include_router(invites_router)
    application.include_router(storage_router)
    application.include_router(datasets_router)
    application.include_router(projects_router)
    application.include_router(images_router)
    application.include_router(annotations_router)
    application.include_router(bbox_shortcuts_router)
    application.include_router(assignments_router)
    application.include_router(auto_labeling_router)
    application.include_router(uploads_router)
    application.include_router(jobs_router)
    application.include_router(runs_router)
    application.include_router(training_router)
    application.include_router(training_runs_router)
    application.include_router(models_router)
    return application


app = create_app()

"""Published-listing checkpoints and buyer-only holdouts for market trials."""
from __future__ import annotations

import asyncio
import hashlib
import logging
from dataclasses import dataclass, replace

from sqlalchemy import func, select, text

from app.models import Dataset, MarketListing, RunMetric, TrainingRun, WorkspaceMember
from app.services.cleanup import stage_training_run_deletion_async
from app.services.quota import decrease_bytes_used, run_accounted_bytes
from app.services.split import ImageSnapshot, SplitResult, prepare_splits
from app.services.storage import commit_deletions
from app.services.training import ACTIVE_RUN_DETAIL, GPU_DETAIL, TrainingConfig, TrainingRequestError, start_training

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Trial:
    listing_id: int
    seller_id: int
    test_percent: int
    uploads: tuple[ImageSnapshot, ...] = ()
    classes: dict[int, str] | None = None


def config_for(kind: str, title: str, *, epochs: int = 30, combined: bool = False):
    from app.routers.training import TrainRequest

    body = TrainRequest(
        run_name=" ".join(title.split())[:255], weights="yolo26n-seg.pt" if kind == "polygon" else "yolo26n.pt",
        epochs=epochs, imgsz=640, batch=-1, split_mode="3way" if combined else "2way",
        cache="none", compile=False, exclude_unlabeled_images=True,
    )
    return TrainingConfig(
        weights=body.weights, epochs=body.epochs, imgsz=body.imgsz, batch=body.batch,
        split_mode=body.split_mode, ratios=body.ratios, seed=None,
        exclude_unlabeled_images=True, include_unlabeled_images_in_test=False,
        training_args=body.training_args(),
    )


def _fit_sources(buyer, seller, held):
    # A purchased copy may have a different image ID and filename.
    def digest(path):
        with path.open("rb") as stream:
            return hashlib.file_digest(stream, "sha256").digest()

    sizes = {row.file_path.stat().st_size for row in held}
    hashes = {digest(row.file_path) for row in held}

    def available(row):
        return row.file_path.stat().st_size not in sizes or digest(row.file_path) not in hashes

    # Trainer warnings may include workdir names. Preserve grouping metadata
    # for splitting, but keep the seller's file stems out of the buyer's log.
    own = [row for row in buyer if available(row)]
    store = [replace(row, stem=f"market-{i}") for i, row in enumerate(seller, 1) if available(row)]
    return own, store


async def trial_splits(images, seller_project, percent, seed):
    buyer = [row for row in images if row.project_id != seller_project]
    seller = [row for row in images if row.project_id == seller_project]
    if len(buyer) < 2:
        raise TrainingRequestError(422, "테스트와 학습에 사용할 내 라벨 이미지가 2장 이상 필요합니다.")

    async def partition(rows, fraction):
        # Bound each side independently. 1 - 0.9 is slightly below 0.1,
        # which would trip the split validator for exactly ten images.
        minimum = 1 / len(rows)
        ratio = max(minimum, min(1 - minimum, fraction))
        return await prepare_splits(rows, {"train": max(minimum, 1 - ratio), "valid": ratio}, seed=seed)

    # Reserve the buyer holdout BEFORE constructing either training partition.
    first = await partition(buyer, percent / 100)
    held = first.assignments["valid"]
    own, store = await asyncio.to_thread(_fit_sources, first.assignments["train"], seller, held)
    if not held or not any(r.annotations for r in own) or not any(r.annotations for r in store):
        raise TrainingRequestError(422, "테스트 이미지와 중복되지 않는 라벨 이미지가 양쪽에 필요합니다.")
    train, valid = [], []
    warnings = list(first.warnings)
    for group in (own, store):
        if len(group) == 1:
            train.extend(group)
            continue
        part = await partition(group, 0.2)
        train.extend(part.assignments["train"])
        valid.extend(part.assignments["valid"])
        warnings.extend(part.warnings)
    if not valid:
        raise TrainingRequestError(422, "검증용으로 분리할 라벨 이미지가 부족합니다.")
    return SplitResult({"train": tuple(train), "valid": tuple(valid), "test": held}, tuple(warnings))


async def train_next_listing(app):
    """Claim one pending publication across API workers without blocking normal training."""
    factory = app.state.session_factory
    async with factory() as guard:
        if not await guard.scalar(text("SELECT pg_try_advisory_xact_lock(194281, 2)")):
            return
        row = (await guard.execute(
            select(MarketListing, Dataset.workspace_id, WorkspaceMember.user_id)
            .join(Dataset, Dataset.id == MarketListing.dataset_id)
            .join(WorkspaceMember, (WorkspaceMember.workspace_id == Dataset.workspace_id)
                  & (WorkspaceMember.role == "owner"))
            .where(MarketListing.status == "published", MarketListing.test_state == "queued",
                   Dataset.status == "ready")
            .order_by(MarketListing.updated_at, MarketListing.id).limit(1)
        )).first()
        if not row or await guard.scalar(select(TrainingRun.id).where(
            TrainingRun.state.in_(("running", "canceling"))).limit(1)):
            return
        listing, workspace_id, owner = row
        try:
            if listing.test_run_id:
                source = await guard.get(TrainingRun, listing.test_run_id)
                if not source or source.dataset_id != listing.dataset_id or source.workspace_id != workspace_id:
                    raise TrainingRequestError(409, "상품과 학습 데이터가 일치하지 않습니다.")
                config = TrainingConfig(
                    weights=source.weights, epochs=source.epochs, imgsz=source.imgsz, batch=source.batch,
                    split_mode=source.split_mode, ratios=source.ratios, seed=source.seed,
                    exclude_unlabeled_images=False, include_unlabeled_images_in_test=False,
                    training_args={k: v for k, v in source.training_args.items() if not k.startswith("_")},
                )
            else:
                config = config_for(listing.label_type, f"마켓 모델 · {listing.title}")
            async with factory() as session:
                await start_training(
                    session, app.state.settings, listing.dataset_id, workspace_id,
                    config, source_run_id=listing.test_run_id,
                    created_by=owner, publication=listing.id,
                )
        except Exception as exc:
            if isinstance(exc, TrainingRequestError) and exc.detail in (ACTIVE_RUN_DETAIL, GPU_DETAIL):
                return
            logger.exception("Could not prepare market model %s", listing.id)
            await guard.refresh(listing, with_for_update=True)
            if listing.test_state == "queued":
                listing.test_state = "failed"
                await guard.commit()


def _checkpoint_score(run_id: int):
    # The trainer ranks epochs this way to pick best.pt (box, plus mask for segmentation).
    def part(map50, map5095):
        return 0.1 * func.coalesce(map50, 0) + 0.9 * func.coalesce(map5095, 0)

    return select(func.coalesce(func.max(
        part(RunMetric.map50, RunMetric.map5095) + part(RunMetric.mask_map50, RunMetric.mask_map5095)), 0,
    )).where(RunMetric.run_id == run_id).scalar_subquery()


async def delete_model_run(session, storage_dir, run: TrainingRun) -> None:
    """Remove a run's record and files and release its storage, as deleting it in the run list does."""
    artifact_bytes = await run_accounted_bytes(storage_dir, run)
    workspace_id = run.workspace_id
    staged = await stage_training_run_deletion_async(storage_dir, run.out_dir, session)
    async with commit_deletions(session, [staged]):
        await session.delete(run)
        if artifact_bytes:
            await decrease_bytes_used(session, workspace_id, artifact_bytes)


async def keep_best_models(app):
    """A listing keeps one model: after a retrain, the better checkpoint stays linked and the other run is deleted.

    The two runs share their valid images (start_training reuses the source run's split), so the scores compare.
    """
    factory, storage_dir = app.state.session_factory, app.state.settings.storage_dir
    async with factory() as session:
        finished = (await session.scalars(
            select(MarketListing.id).join(TrainingRun, TrainingRun.id == MarketListing.test_run_id)
            .where(MarketListing.pending_run_id.is_(None), TrainingRun.state == "done",
                   TrainingRun.training_args["_source_run"].as_integer().is_not(None))
        )).all()
    for listing_id in finished:
        async with factory() as session:
            listing = await session.scalar(
                select(MarketListing).where(MarketListing.id == listing_id).with_for_update())
            if listing is None or listing.pending_run_id or not listing.test_run_id:
                continue
            new = await session.get(TrainingRun, listing.test_run_id, with_for_update=True)
            source = (new.training_args or {}).get("_source_run")
            if new.state != "done" or source is None:
                continue
            old = await session.get(TrainingRun, source, with_for_update=True)
            # The comparison is made once.
            new.training_args = {key: value for key, value in new.training_args.items() if key != "_source_run"}
            if (old is None or old.state != "done" or old.artifacts_deleted_at is not None
                    or old.dataset_id != listing.dataset_id or old.workspace_id != new.workspace_id):
                await session.commit()
                continue
            old_score, new_score = (await session.execute(
                select(_checkpoint_score(old.id), _checkpoint_score(new.id)))).one()
            keep, drop = (old, new) if old_score > new_score else (new, old)
            listing.test_run_id = keep.id
            logger.info("Market listing %s keeps run %s (%.4f) over run %s (%.4f)", listing.id, keep.id,
                        max(old_score, new_score), drop.id, min(old_score, new_score))
            await delete_model_run(session, storage_dir, drop)


async def tend_listing_models(app):
    await train_next_listing(app)
    await keep_best_models(app)

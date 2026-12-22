"""Statistics for the classes and sources included in one YOLO training request."""

from __future__ import annotations

import math
from collections import Counter
from itertools import groupby

import psutil
from sqlalchemy import Integer, bindparam, func, literal, select
from sqlalchemy.dialects.postgresql import ARRAY, aggregate_order_by
from sqlalchemy.ext.asyncio import AsyncSession

from app.inference.models_dir import is_preset
from app.models import Annotation, Dataset, Image, RunImage, RunMetric, TrainingRun
from app.services.training import training_data_version
from app.training_recommendation import TrainingDatasetProfile, TrainingHistoryRun


async def dataset_profile(
    session: AsyncSession, dataset_ids: set[int], remap: dict[tuple[int, int], int],
    *, labeled_only: bool,
) -> tuple[TrainingDatasetProfile, int, int, str | None]:
    # Unselected labels disappear, but their images still participate as background.
    labeled = Image.has_label_source | (Image.box_count > 0)
    groups = func.count(func.distinct(Image.training_group_key))
    total, annotated, group_count, version = (await session.execute(
        select(func.count(), func.count().filter(labeled),
               groups.filter(labeled) if labeled_only else groups, training_data_version())
        .select_from(Image).join(Dataset, Dataset.id == Image.dataset_id)
        .where(Image.dataset_id.in_(dataset_ids))
    )).one()

    # Join the final class map in SQL so merged classes count each image only once.
    mapping = func.unnest(
        bindparam(None, [pid for pid, _ in remap], type_=ARRAY(Integer)),
        bindparam(None, [cid for _, cid in remap], type_=ARRAY(Integer)),
        bindparam(None, list(remap.values()), type_=ARRAY(Integer)),
    ).table_valued("project_id", "class_id", "target").render_derived()
    width, height = Annotation.w * Image.width, Annotation.h * Image.height
    long_side = func.greatest(Image.width, Image.height)
    stats = (await session.execute(
        select(
            mapping.c.target, func.count().label("instances"),
            func.count(func.distinct(Image.id)).label("images"),
            func.count().filter(Annotation.w * Annotation.h <= 0.01).label("small"),
            func.percentile_cont(0.1).within_group(func.sqrt(width * height) / long_side).label("size"),
            func.percentile_cont(0.1).within_group(func.least(width, height) / long_side).label("short"),
            func.percentile_disc(0.5).within_group(long_side).label("native"),
        )
        .select_from(Annotation).join(Image, Image.id == Annotation.image_id)
        .join(Dataset, Dataset.id == Image.dataset_id)
        .join(mapping, (mapping.c.project_id == Dataset.project_id) & (mapping.c.class_id == Annotation.class_id))
        .where(Image.dataset_id.in_(dataset_ids))
        .group_by(Image.dataset_id, mapping.c.target)
    )).all()
    per_class = Counter()
    for row in stats:
        per_class[row.target] += row.images
    targets = set(remap.values())
    instances = sum(row.instances for row in stats)
    profile = TrainingDatasetProfile(
        image_count=annotated if labeled_only else total,
        annotation_count=instances,
        small_object_ratio=sum(row.small for row in stats) / max(1, instances),
        object_size_p10=min((row.size for row in stats), default=None),
        short_side_p10=min((row.short for row in stats), default=None),
        source_sizes=tuple((row.size, row.short, row.native) for row in stats),
        class_count=len(targets),
        group_count=group_count,
        min_class_images=min(per_class[target] for target in targets),
        available_ram=psutil.virtual_memory().available,
    )
    return profile, total, annotated, version


async def training_history(
    session: AsyncSession, *, workspace_id: int, dataset_ids: set[int], class_map: list[dict],
    data_version: str | None, image_count: int, label_type: str, ratios: dict[str, float],
    seed: int | None, exclude_unlabeled_images: bool, include_unlabeled_images_in_test: bool,
    multi_scale: float,
) -> list[TrainingHistoryRun]:
    # An unset seed requests a fresh random split. Old runs lack the image revisions.
    if seed is None or not data_version:
        return []
    runs = (await session.scalars(
        select(TrainingRun).where(
            TrainingRun.workspace_id == workspace_id,
            TrainingRun.dataset_id.in_(dataset_ids),
            TrainingRun.state == "done",
            TrainingRun.seed == seed,
            TrainingRun.training_args["_data_version"].as_string() == data_version,
        ).order_by(TrainingRun.id.desc()).limit(20)
    )).all()
    candidates = {}
    for run in runs:
        args = run.training_args
        if (not is_preset(run.weights, label_type) or run.class_map != class_map
                or {key for ids in (run.project_datasets or {}).values() for key in ids} != dataset_ids
                or run.ratios.keys() != ratios.keys()
                or any(not math.isclose(run.ratios[key], ratio) for key, ratio in ratios.items())
                or args.get("multi_scale") != multi_scale
                or args.get("exclude_unlabeled_images") != exclude_unlabeled_images
                or args.get("include_unlabeled_images_in_test") != include_unlabeled_images_in_test):
            continue
        candidates[run.id] = run
    if not candidates:
        return []

    # Verify recorded membership too. Equal seeds alone cannot prove equal validation sets.
    split = func.concat_ws(literal(":"), RunImage.image_id, RunImage.split)
    splits = (await session.execute(
        select(RunImage.run_id, func.md5(func.string_agg(split, aggregate_order_by(literal(","), RunImage.image_id))))
        .where(RunImage.run_id.in_(candidates))
        .group_by(RunImage.run_id)
        .having(func.count() == image_count, func.count(RunImage.image_id) == image_count,
                func.count().filter(RunImage.split == "valid") > 0)
        .order_by(RunImage.run_id.desc())
    )).all()
    if not splits:
        return []
    comparable = [run_id for run_id, signature in splits if signature == splits[0][1]]
    score = RunMetric.mask_map5095 if label_type == "polygon" else RunMetric.map5095
    metrics = await session.execute(
        select(RunMetric.run_id, RunMetric.epoch, score)
        .where(RunMetric.run_id.in_(comparable))
        .order_by(RunMetric.run_id, RunMetric.epoch)
    )
    history = []
    for run_id, curve in groupby(metrics, key=lambda row: row.run_id):
        best_epoch = longest_gap = 0
        best_map = -math.inf
        for _, epochs_run, value in curve:
            if value is not None and math.isfinite(value) and value > best_map:
                if best_epoch:
                    longest_gap = max(longest_gap, epochs_run - best_epoch)
                best_epoch, best_map = epochs_run, value
        if not best_epoch:
            continue
        run = candidates[run_id]
        seconds = (run.finished_at - run.started_at).total_seconds() if run.finished_at and run.started_at else 0
        history.append(TrainingHistoryRun(
            run_id=run.id, epochs=run.epochs, epochs_run=epochs_run,
            best_epoch=best_epoch, best_map=best_map, imgsz=run.imgsz,
            training_args=run.training_args, weights=run.weights,
            training_seconds=seconds if seconds > 0 else None, longest_improvement_gap=longest_gap,
        ))
    return history

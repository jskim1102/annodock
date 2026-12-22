"""Deterministic RTX 3090 recommendations for YOLO26 training."""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

from app.training_params import AUTOBATCH_FLOOR


TrainingGoal = Literal["fast", "balanced", "accuracy"]
_GOALS = {"fast": "빠른 학습", "balanced": "균형 학습", "accuracy": "정확도 우선"}
POLICY_VERSION = "rtx3090-detect-v2"
_MODEL_SIZE = re.compile(r"^yolo26([nsmxl])(?:-seg)?\.pt$")
# Screen for the AutoBatch floor and reserve a fallback for non-stride-aligned probes.
_BATCH_AT_640 = {"n": 64, "s": 32, "m": 16, "l": 8, "x": 4}
# specs/learnings.md phase25.ckpt3 measured m/l/x at 640 and s at 960.
_SEG_BATCH_AT_640 = {"n": 32, "s": 18, "m": 10, "l": 8, "x": 5}
_IMGSZ_STEPS = (640, 768, 960, 1280)
_SIZES = ("n", "s", "m", "l", "x")
_OPTIMIZERS = frozenset(
    {"Adam", "Adamax", "AdamW", "NAdam", "RAdam", "RMSProp", "SGD", "MuSGD", "auto"}
)


@dataclass(frozen=True)
class TrainingDatasetProfile:
    image_count: int
    annotation_count: int
    small_object_ratio: float
    # Minimum class-wise p10 of sqrt(box area) and short side, relative to image long side.
    object_size_p10: float | None = None
    class_count: int = 1
    group_count: int | None = None
    min_class_images: int | None = None
    short_side_p10: float | None = None
    # Each dataset and result class retains its own (area p10, short-side p10, median native long side).
    source_sizes: tuple[tuple[float, float, int], ...] = ()
    available_ram: int | None = None


@dataclass(frozen=True)
class TrainingHistoryRun:
    """A finished run on the same datasets, model and class list."""

    run_id: int
    epochs: int
    epochs_run: int
    best_epoch: int
    best_map: float
    imgsz: int
    training_args: Mapping[str, object]
    weights: str = ""
    training_seconds: float | None = None
    longest_improvement_gap: int = 0


@dataclass(frozen=True)
class TrainingRecommendation:
    policy_version: str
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
    copy_paste: float
    compile: bool
    cache: Literal["ram", "none"]
    effective_max_imgsz: int
    reasons: tuple[str, ...]
    # Lowest class-wise p10 at the recommended imgsz, in pixels.
    object_px_p10: float | None = None
    # The past run these values start from; None for a first training.
    based_on_run_id: int | None = None
    # Estimates until actual split size and AutoBatch are known.
    effective_optimizer: str | None = None
    effective_lr0: float | None = None


def _model_size(weights: str) -> str:
    match = _MODEL_SIZE.fullmatch(weights)
    if match is None:
        raise ValueError("unsupported YOLO26 preset")
    return match.group(1)


def _stride_ceil(value: float) -> int:
    return max(32, int(math.ceil(value / 32.0) * 32))


def effective_max_imgsz(imgsz: int, multi_scale: float) -> int:
    """Return the largest stride-aligned shape multi-scale may generate."""
    if imgsz < 1:
        raise ValueError("imgsz must be positive")
    if not 0 <= multi_scale <= 1:
        raise ValueError("multi_scale must be between zero and one")
    return _stride_ceil(int(_stride_ceil(imgsz) * (1.0 + multi_scale)))


def _estimated_batch(size: str, segmentation: bool, max_imgsz: int) -> int:
    estimates = _SEG_BATCH_AT_640 if segmentation else _BATCH_AT_640
    return estimates[size] * 640**2 // max_imgsz**2


def _fits_gpu(size: str, segmentation: bool, max_imgsz: int) -> bool:
    return _estimated_batch(size, segmentation, max_imgsz) >= AUTOBATCH_FLOOR


def needed_imgsz(
    object_size_p10: float | None,
    requested_imgsz: int,
    *,
    short_side_p10: float | None = None,
    native_long_side: int | None = None,
    goal: TrainingGoal = "balanced",
) -> int:
    """Target area-equivalent width and half that width on the shorter side."""
    pixels = {"fast": 24, "balanced": 32, "accuracy": 40}[goal]
    limit = 768 if goal == "fast" else _IMGSZ_STEPS[-1]
    if native_long_side is not None:
        limit = min(limit, native_long_side // 32 * 32)
    if requested_imgsz >= limit:
        return requested_imgsz
    for size in (requested_imgsz, *_IMGSZ_STEPS):
        if size < requested_imgsz:
            continue
        if (object_size_p10 is None or object_size_p10 * size >= pixels) and (
            short_side_p10 is None or short_side_p10 * size >= pixels / 2
        ):
            return min(limit, size)
    return limit


def _target_imgsz(profile: TrainingDatasetProfile, requested_imgsz: int, goal: TrainingGoal) -> int:
    # One low-resolution camera must not use another camera's native resolution as its upper bound.
    sources = profile.source_sizes or ((profile.object_size_p10, profile.short_side_p10, None),)
    return max(
        needed_imgsz(size, requested_imgsz, short_side_p10=short, native_long_side=native, goal=goal)
        for size, short, native in sources
    )


def _choose_run(history: Sequence[TrainingHistoryRun], goal: TrainingGoal) -> TrainingHistoryRun | None:
    best = max(history, key=lambda run: (run.best_map, run.run_id), default=None)
    if best is None or goal == "accuracy" or not best.training_seconds:
        return best
    # Trade at most 1 (balanced) or 3 (fast) mAP points for a shorter measured training.
    tolerance = 0.03 if goal == "fast" else 0.01
    return min(
        (run for run in history if run.training_seconds and run.best_map >= best.best_map - tolerance),
        key=lambda run: (run.training_seconds, -run.best_map, -run.run_id),
    )


def recommend_weights(
    *,
    profile: TrainingDatasetProfile,
    requested_imgsz: int,
    multi_scale: float,
    train_ratio: float,
    segmentation: bool,
    history: Sequence[TrainingHistoryRun] = (),
    goal: TrainingGoal = "balanced",
) -> tuple[str, str]:
    """Compare compatible models, or size a new model for the goal and independent groups."""
    suffix = "-seg.pt" if segmentation else ".pt"
    best = _choose_run(history, goal)
    if best is not None and len({run.weights for run in history if run.weights}) >= 2:
        size = _model_size(best.weights)
        peak = effective_max_imgsz(max(requested_imgsz, best.imgsz), multi_scale)
        if _fits_gpu(size, segmentation, peak):
            duration = f", 학습 {best.training_seconds:,.0f}초" if best.training_seconds else ""
            if goal != "accuracy" and best.best_map < max(run.best_map for run in history):
                duration += ". 최고 점수와 차이가 작아 학습 시간이 짧은 쪽을 골랐습니다"
            return best.weights, (
                f"{_GOALS[goal]} · 같은 검증셋의 #{best.run_id}({best.weights.removesuffix('.pt')}) "
                f"mAP50-95 {best.best_map:.3f}{duration}."
            )
    train_images = max(1, round(profile.image_count * train_ratio))
    groups = max(1, round((profile.group_count or profile.image_count) * train_ratio))
    examples = min(groups, train_images)
    rare = profile.min_class_images is not None and profile.min_class_images * train_ratio < 20
    if goal == "fast":
        size = "s" if examples >= 1_000 and not rare else "n"
    elif goal == "balanced":
        size = "m" if examples >= 1_000 and not rare else "s"
    else:
        size = "m" if examples < 5_000 or rare else "l" if examples < 20_000 else "x"
    peak = effective_max_imgsz(_target_imgsz(profile, requested_imgsz, goal), multi_scale)
    initial = size
    while size != "n" and not _fits_gpu(size, segmentation, peak):
        size = _SIZES[_SIZES.index(size) - 1]
    reason = f"{_GOALS[goal]} · train 이미지 약 {train_images:,}장"
    if groups < train_images:
        reason += f" · 영상·사진 묶음 약 {groups:,}개"
    if rare:
        reason += f" · 가장 드문 클래스 전체 {profile.min_class_images:,}장"
    if size != initial:
        reason += f". 최대 해상도 {peak}에서 AutoBatch 최소 4장을 확보하도록 {initial}에서 {size}로 낮췄습니다."
    return f"yolo26{size}{suffix}", reason


def auto_optimizer(
    *, train_images: int, batch: int, epochs: int, class_count: int,
) -> tuple[str, float]:
    """Return what ultralytics picks for optimizer="auto"; it ignores lr0.

    Mirrors ultralytics 8.4.56 engine/trainer.py (_setup_train and
    build_optimizer). tests/test_training_recommendation.py checks the
    installed library still contains this rule.
    """
    iterations = math.ceil(train_images / max(batch, 64)) * epochs
    if iterations > 10_000:
        return "MuSGD", 0.01
    return "AdamW", round(0.002 * 5 / (4 + class_count), 6)


def epochs_from_history(run: TrainingHistoryRun, goal: TrainingGoal = "balanced") -> int:
    """Leave some room after the best epoch, without inferring a trend from a single peak."""
    percent = {"fast": 110, "balanced": 120, "accuracy": 130}[goal]
    # One-off smoke runs must not cap a subsequent full training.
    minimum = {"fast": 30, "balanced": 50, "accuracy": 100}[goal]
    return max(minimum, min(run.epochs, math.ceil(run.best_epoch * percent / 1000) * 10))


def _past_number(
    args: Mapping[str, object], key: str, default: float, low: float, high: float,
) -> float:
    value = args.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    return float(value) if low <= value <= high else default


def recommend_training(
    *,
    profile: TrainingDatasetProfile,
    weights: str,
    requested_imgsz: int,
    multi_scale: float,
    train_ratio: float,
    history: Sequence[TrainingHistoryRun] = (),
    goal: TrainingGoal = "balanced",
) -> TrainingRecommendation:
    """Build an editable starting recipe using data statistics and compatible runs."""
    if not 0 < train_ratio <= 1:
        raise ValueError("train_ratio must be greater than zero and at most one")
    if not 0 <= profile.small_object_ratio <= 1:
        raise ValueError("small_object_ratio must be between zero and one")

    model_size = _model_size(weights)
    segmentation = weights.endswith("-seg.pt")
    train_images = max(1, round(profile.image_count * train_ratio))
    instances = profile.annotation_count / max(1, profile.image_count)
    steps = math.ceil(train_images / 64)
    best = _choose_run(history, goal)
    # Apply the same winning run as the model picker, without adding a second mAP margin.
    if best is not None and best.weights and best.weights != weights:
        best = _choose_run([run for run in history if run.weights == weights], goal)
    if best is not None:
        target = max(requested_imgsz, best.imgsz)
        epochs = epochs_from_history(best, goal)
        reasons = [
            f"지난 학습 #{best.run_id}(mAP50-95 {best.best_map:.3f}, imgsz {best.imgsz})의 설정에서 시작했습니다.",
            f"지난 학습 {best.epochs_run}회 중 최고점이 {best.best_epoch} epoch이라 최대 {epochs}회로 맞췄습니다.",
        ]
    else:
        target = _target_imgsz(profile, requested_imgsz, goal)
        budget, lower, upper = {
            "fast": (2_000, 30, 100), "balanced": (8_000, 60, 250), "accuracy": (16_000, 100, 300),
        }[goal]
        epochs = max(lower, min(upper, math.ceil(budget / steps / 10) * 10))
        reasons = [
            f"64장 기준으로 epoch당 약 {steps:,}번 업데이트할 수 있어 최대 {epochs}회로 잡았습니다."
        ]
    patience = max(10, round(epochs / 5))
    if best and best.longest_improvement_gap >= patience:
        patience = min(epochs, best.longest_improvement_gap + 1)
        reasons.append(f"지난 학습에서 최고 점수를 다시 넘기까지 최대 {best.longest_improvement_gap}회가 걸려 "
                       f"patience를 {patience}회로 늘렸습니다.")

    # When the user pinned a large model, limit automatic increases only.
    recommended_imgsz = target
    max_imgsz = effective_max_imgsz(target, multi_scale)
    if not _fits_gpu(model_size, segmentation, max_imgsz):
        recommended_imgsz = max(
            (size for size in _IMGSZ_STEPS if requested_imgsz < size < target
             and _fits_gpu(model_size, segmentation, effective_max_imgsz(size, multi_scale))),
            default=requested_imgsz,
        )
        max_imgsz = effective_max_imgsz(recommended_imgsz, multi_scale)
        if recommended_imgsz < target:
            reasons.append(f"AutoBatch 최소 4장을 고려해 imgsz 상향을 {recommended_imgsz}까지로 제한했습니다.")
        if not _fits_gpu(model_size, segmentation, max_imgsz):
            reasons.append("현재 모델과 해상도에서는 AutoBatch가 4장 미만일 수 있어 더 작은 모델이나 해상도를 권합니다.")
    if best is None and recommended_imgsz > requested_imgsz:
        sizes = []
        if profile.object_size_p10 is not None:
            sizes.append(f"면적 기준 {profile.object_size_p10 * requested_imgsz:.0f}px")
        if profile.short_side_p10 is not None:
            sizes.append(f"짧은 변 {profile.short_side_p10 * requested_imgsz:.0f}px")
        reasons.append(
            f"imgsz {requested_imgsz}에서 데이터셋·클래스별 하위 10% 크기의 최솟값이 {', '.join(sizes)}여서 "
            f"imgsz를 {recommended_imgsz}까지 높였습니다."
        )

    # Dense scenes and tiny or narrow boxes lose detail when mosaics shrink them further.
    pressure = max(profile.small_object_ratio, min(1.0, instances / 20))
    if profile.object_size_p10 is not None:
        pressure = max(pressure, 1 - profile.object_size_p10 * recommended_imgsz / 32)
    if profile.short_side_p10 is not None:
        pressure = max(pressure, 1 - profile.short_side_p10 * recommended_imgsz / 16)
    args = best.training_args if best else {}
    mosaic = _past_number(args, "mosaic", round(1 - 0.75 * pressure, 2), 0, 1)
    scale = _past_number(args, "scale", round(0.5 - 0.3 * pressure, 2), 0, 1)
    mixup = _past_number(args, "mixup", 0.0, 0, 1)
    if args.get("augment") is False:
        mosaic = scale = mixup = 0.0
        reasons.append("지난 학습에서 증강을 쓰지 않아 mosaic, scale, mixup을 0으로 맞췄습니다.")
    if best is None and pressure >= 0.5:
        reasons.append(f"작은 객체의 크기와 사진당 객체 {instances:.1f}개를 고려해 mosaic {mosaic}, scale {scale}로 낮췄습니다.")
    amp = args.get("amp", True)
    lr0 = _past_number(args, "lr0", 0.01, 1e-6, 1)
    warmup_epochs = _past_number(args, "warmup_epochs", 3.0, 0, 1_000)
    optimizer = args.get("optimizer")
    if not isinstance(optimizer, str) or optimizer not in _OPTIMIZERS:
        optimizer = "auto"

    # Ultralytics caps AutoBatch at the number of training images.
    probe = int(_stride_ceil(recommended_imgsz) * (1 + multi_scale))
    if train_images < AUTOBATCH_FLOOR:
        batch = train_images
        reasons.append(f"train이 AutoBatch 최소 4장보다 적어 batch를 {batch}로 정했습니다.")
    elif probe % 32:
        # Ultralytics 8.4.56 probes unaligned shapes and can fall back to 16 after a shape failure.
        batch = min(train_images, max(1, _estimated_batch(model_size, segmentation, max_imgsz) // 2))
        reasons.append(
            f"AutoBatch 측정 해상도({probe})가 32의 배수가 아니어서 최대 해상도 {max_imgsz} 기준 "
            f"batch를 {batch}장으로 제한했습니다."
        )
    else:
        batch = -1
        reasons.append(f"학습 시작 시 AutoBatch로 GPU 메모리를 측정합니다. 예상 최대 해상도는 {max_imgsz}입니다.")
    if multi_scale > 0:
        reasons.append("해상도가 달라질 때마다 재컴파일하지 않도록 Compile을 껐습니다.")
    # Budget the full RGB dataset at square resolution, reserving half of free RAM.
    cache_bytes = 3 * _stride_ceil(recommended_imgsz) ** 2 * profile.image_count
    ram_cache = profile.available_ram is not None and 2 * cache_bytes <= profile.available_ram
    if not ram_cache:
        reasons.append("여유 메모리의 절반 안에 전체 이미지를 담을 수 있는지 확인되지 않아 RAM 캐시를 껐습니다.")

    effective_optimizer, effective_lr0 = optimizer, lr0
    if optimizer == "auto":
        effective_optimizer, effective_lr0 = auto_optimizer(
            train_images=train_images, batch=batch, epochs=epochs,
            class_count=profile.class_count,
        )

    return TrainingRecommendation(
        policy_version="rtx3090-segment-v2" if segmentation else POLICY_VERSION,
        train_images=train_images,
        total_instances=profile.annotation_count,
        instances_per_image=round(instances, 4),
        small_object_ratio=round(profile.small_object_ratio, 4),
        epochs=epochs,
        imgsz=recommended_imgsz,
        batch=batch,
        optimizer=optimizer,
        lr0=lr0,
        warmup_epochs=warmup_epochs,
        patience=patience,
        mosaic=mosaic,
        mixup=mixup,
        scale=scale,
        amp=amp if isinstance(amp, bool) else True,
        close_mosaic=10,
        copy_paste=0.0,
        compile=multi_scale == 0 and goal != "fast" and train_images >= 64,
        cache="ram" if ram_cache else "none",
        effective_max_imgsz=max_imgsz,
        reasons=tuple(reasons),
        object_px_p10=(
            None if profile.object_size_p10 is None
            else round(profile.object_size_p10 * recommended_imgsz, 1)
        ),
        based_on_run_id=None if best is None else best.run_id,
        effective_optimizer=effective_optimizer,
        effective_lr0=effective_lr0,
    )

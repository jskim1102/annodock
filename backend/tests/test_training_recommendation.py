from __future__ import annotations

from dataclasses import replace

import pytest

from app.training_recommendation import (
    TrainingDatasetProfile,
    TrainingHistoryRun,
    auto_optimizer,
    effective_max_imgsz,
    epochs_from_history,
    needed_imgsz,
    recommend_training,
    recommend_weights,
)


def _profile(
    *,
    images: int = 1_252,
    annotations: int = 5_986,
    small_ratio: float = 0.1,
) -> TrainingDatasetProfile:
    return TrainingDatasetProfile(
        image_count=images,
        annotation_count=annotations,
        small_object_ratio=small_ratio,
    )


def test_rtx3090_recommendation_uses_model_resolution_and_train_image_count() -> None:
    result = recommend_training(
        profile=_profile(),
        weights="yolo26s.pt",
        requested_imgsz=640,
        multi_scale=0.0,
        train_ratio=0.7,
    )

    assert result.train_images == 876
    assert result.epochs == 250
    assert result.patience == 50
    assert result.batch == -1
    assert result.optimizer == "auto"
    assert result.mixup == 0.0
    assert result.copy_paste == 0.0
    assert result.amp is True
    assert result.close_mosaic == 10
    assert result.compile is True


def _recipe(profile: TrainingDatasetProfile, **values):
    return recommend_training(**{
        "profile": profile, "weights": "yolo26s.pt", "requested_imgsz": 640,
        "multi_scale": 0, "train_ratio": 0.7, **values,
    })


def test_small_object_ratio_does_not_force_a_resolution_jump() -> None:
    below, above = [_recipe(_profile(small_ratio=r)) for r in (0.2999, 0.3)]
    assert below.imgsz == above.imgsz == 640
    assert below.mosaic == pytest.approx(above.mosaic, abs=0.011)
    assert below.scale == pytest.approx(above.scale, abs=0.011)


def test_multi_scale_uses_largest_shape_and_disables_compile() -> None:
    result = _recipe(_profile(images=8_000), weights="yolo26m.pt", multi_scale=0.5)
    assert effective_max_imgsz(640, 0.5) == 960
    assert effective_max_imgsz(641, 0.5) == 1024
    assert result.effective_max_imgsz == 960
    assert result.batch == -1
    assert result.compile is False
    assert result.epochs == 100
    assert result.mixup == 0


def test_unaligned_multi_scale_probe_uses_bounded_explicit_batch() -> None:
    result = _recipe(_profile(), requested_imgsz=768, multi_scale=0.2)
    assert result.effective_max_imgsz == 928
    assert result.batch == 7
    assert not result.compile
    assert any("921" in reason and "32의 배수" in reason for reason in result.reasons)


@pytest.mark.parametrize("weights", ["yolo26n.pt", "yolo26n-seg.pt"])
def test_tiny_splits_do_not_hit_worker_autobatch_floor(weights) -> None:
    tiny = _recipe(_profile(images=4), weights=weights)
    assert tiny.batch == tiny.train_images == 3
    assert not tiny.compile
    assert _recipe(_profile(images=6), weights=weights).batch == -1


def test_density_and_small_boxes_soften_mosaic_and_scale() -> None:
    sparse = _recipe(_profile(annotations=1_252))
    for profile in (_profile(annotations=25_040), _profile(small_ratio=0.99),
                    replace(_profile(), short_side_p10=0.002)):
        result = _recipe(profile)
        assert 0 < result.mosaic < sparse.mosaic
        assert 0 < result.scale < sparse.scale
        assert result.mixup == 0


def test_ram_cache_only_when_square_rgb_images_fit_half_available_memory() -> None:
    profile = _profile()
    required = profile.image_count * 640**2 * 3
    assert _recipe(profile).cache == "none"
    assert _recipe(replace(profile, available_ram=2 * required - 1)).cache == "none"
    assert _recipe(replace(profile, available_ram=2 * required)).cache == "ram"
    assert _recipe(replace(profile, available_ram=2 * required), requested_imgsz=1280).cache == "none"


def test_short_side_can_require_more_pixels_without_upscaling_above_native() -> None:
    profile = replace(_profile(), object_size_p10=0.12, short_side_p10=0.018)
    assert _recipe(profile).imgsz == 960
    assert _recipe(profile, goal="fast").imgsz == 768
    assert _recipe(profile, goal="accuracy").imgsz == 1280
    assert _recipe(replace(profile, source_sizes=((0.12, 0.018, 800),))).imgsz == 800
    assert _recipe(replace(profile, source_sizes=((0.12, 0.018, 400),))).imgsz == 640
    assert _recipe(replace(profile, source_sizes=((0.12, 0.018, 400),)), requested_imgsz=960).imgsz == 960


def test_a_small_low_resolution_source_cannot_force_upscaling_of_a_large_one() -> None:
    sizes = ((0.01, 0.003, 480), (0.15, 0.10, 1920))
    profile = replace(_profile(), source_sizes=sizes, object_size_p10=0.01, short_side_p10=0.003)
    assert _recipe(profile).imgsz == 640


def test_goals_bound_iterations_patience_and_mixup() -> None:
    fast, balanced, accurate = [_recipe(_profile(images=8_000), goal=goal)
                                for goal in ("fast", "balanced", "accuracy")]
    assert 0 < fast.epochs < balanced.epochs < accurate.epochs
    assert 0 < fast.patience < balanced.patience < accurate.patience
    assert not fast.compile
    assert _recipe(_profile(images=80_000)).mixup == 0


# 2026-12-21: 처음 학습은 데이터 분석으로, 학습 이력이 있으면 그 이력으로 정한다.
@pytest.mark.parametrize(
    ("object_size_p10", "imgsz"),
    [(None, 640), (0.2, 640), (0.05, 640), (0.045, 768), (0.034, 960), (0.03, 1280), (0.001, 1280)],
)
def test_resolution_keeps_the_smallest_tenth_of_objects_above_coco_small(
    object_size_p10: float | None, imgsz: int,
) -> None:
    # 크기 = sqrt(가로 x 세로) / 사진 긴 변. imgsz 를 곱한 값이 32px 이상이 되는 가장 작은 단계.
    assert needed_imgsz(object_size_p10, 640) == imgsz


def test_resolution_is_never_lowered_or_raised_without_small_objects() -> None:
    # 요청한 크기에서 이미 32px 이상이면 그대로 (640 보다 작은 요청도)
    assert needed_imgsz(0.2, 512) == 512
    assert needed_imgsz(None, 512) == 512
    assert needed_imgsz(0.034, 1280) == 1280
    # 가장 큰 단계로도 모자라면 가장 큰 단계, 그보다 큰 요청은 그대로
    assert needed_imgsz(0.001, 960) == 1280
    assert needed_imgsz(0.001, 1600) == 1600


def test_first_training_sizes_the_image_from_object_pixels() -> None:
    profile = TrainingDatasetProfile(
        image_count=1_018, annotation_count=2_775, small_object_ratio=0.1,
        object_size_p10=0.034, class_count=2,
    )
    result = recommend_training(
        profile=profile, weights="yolo26s.pt", requested_imgsz=640, multi_scale=0.0, train_ratio=0.7,
    )

    assert (result.imgsz, result.batch, result.epochs, result.patience) == (960, -1, 250, 50)
    assert result.object_px_p10 == pytest.approx(32.6)
    assert result.based_on_run_id is None
    assert any("22px" in reason and "960" in reason for reason in result.reasons)
    # 사용자가 더 크게 정한 해상도는 낮추지 않는다
    bigger = recommend_training(
        profile=profile, weights="yolo26s.pt", requested_imgsz=1280, multi_scale=0.0, train_ratio=0.7,
    )
    assert (bigger.imgsz, bigger.batch) == (1280, -1)
    # 3090에서 960으로 올리면 AutoBatch가 4장 미만인 x-seg는 640 유지
    seg = recommend_training(
        profile=profile, weights="yolo26x-seg.pt", requested_imgsz=640, multi_scale=0.0, train_ratio=0.7,
    )
    assert seg.imgsz == 640


def test_auto_optimizer_reports_what_the_library_really_uses() -> None:
    # 반복 = ceil(train / max(batch, 64)) x epochs. 1만 회 이하면 AdamW · 0.002*5/(4+클래스 수).
    assert auto_optimizer(train_images=713, batch=14, epochs=250, class_count=2) == ("AdamW", 0.001667)
    assert auto_optimizer(train_images=713, batch=-1, epochs=250, class_count=1) == ("AdamW", 0.002)
    assert auto_optimizer(train_images=7_000, batch=32, epochs=100, class_count=2) == ("MuSGD", 0.01)

    result = recommend_training(
        profile=TrainingDatasetProfile(1_018, 2_775, 0.1, 0.2, class_count=2),
        weights="yolo26s.pt", requested_imgsz=640, multi_scale=0.0, train_ratio=0.7,
    )
    assert (result.optimizer, result.effective_optimizer, result.effective_lr0) == ("auto", "AdamW", 0.001667)


def test_auto_optimizer_rule_matches_the_installed_library() -> None:
    import ultralytics.engine.trainer as trainer
    from pathlib import Path

    source = Path(trainer.__file__).read_text()
    assert "math.ceil(len(self.train_loader.dataset) / max(self.batch_size, self.args.nbs)) * self.epochs" in source
    assert "lr_fit = round(0.002 * 5 / (4 + nc), 6)" in source
    assert '("MuSGD", 0.01, 0.9) if iterations > 10000 else ("AdamW", lr_fit, 0.9)' in source
    from ultralytics.cfg import DEFAULT_CFG
    assert DEFAULT_CFG.nbs == 64


def _run(run_id: int, **overrides) -> TrainingHistoryRun:
    values = {
        "run_id": run_id, "epochs": 250, "epochs_run": 220, "best_epoch": 170, "best_map": 0.85,
        "imgsz": 960, "training_args": {"patience": 50, "optimizer": "auto", "lr0": 0.01},
    }
    values.update(overrides)
    return TrainingHistoryRun(**values)


def test_epochs_follow_where_the_past_run_peaked() -> None:
    # 최고점 x 1.2 를 10 단위로 올림, 지난 계획보다 늘리지는 않고 50 아래로 내리지도 않는다
    assert epochs_from_history(_run(1)) == 210
    assert epochs_from_history(_run(1, best_epoch=12, epochs_run=62)) == 50
    assert epochs_from_history(_run(1, best_epoch=215, epochs_run=250)) == 250
    # 후반의 최고점 하나만으로 상승 추세를 단정해 예산을 늘리지 않는다
    assert epochs_from_history(_run(1, epochs=100, epochs_run=100, best_epoch=97)) == 100
    assert epochs_from_history(_run(1, best_epoch=100), "fast") == 110


def test_short_smoke_runs_do_not_cap_full_training() -> None:
    short = _run(1, epochs=1, epochs_run=1, best_epoch=1)
    assert epochs_from_history(short, "balanced") == 50
    assert epochs_from_history(short, "accuracy") == 100


def test_history_ignores_inactive_augmentation_controls() -> None:
    run = _run(1, training_args={"augment": False, "mosaic": 1, "mixup": 0.5, "scale": 0.5})
    result = _recipe(_profile(), history=[run])
    assert (result.mosaic, result.mixup, result.scale) == (0.0, 0.0, 0.0)


def test_history_starts_from_the_best_past_run() -> None:
    profile = TrainingDatasetProfile(1_018, 2_775, 0.6, 0.034, class_count=2)
    weaker = _run(7, best_map=0.71, imgsz=640)
    best = _run(9, best_map=0.85, imgsz=960, training_args={
        "patience": 40, "optimizer": "AdamW", "lr0": 0.002, "warmup_epochs": 5.0,
        "mosaic": 0.5, "mixup": 0.1, "scale": 0.3, "amp": False,
    })
    result = recommend_training(
        profile=profile, weights="yolo26s.pt", requested_imgsz=640, multi_scale=0.0, train_ratio=0.7,
        history=[weaker, best],
    )

    assert result.based_on_run_id == 9
    assert (result.imgsz, result.batch, result.epochs, result.patience) == (960, -1, 210, 42)
    assert (result.optimizer, result.lr0, result.warmup_epochs) == ("AdamW", 0.002, 5.0)
    assert (result.mosaic, result.mixup, result.scale, result.amp) == (0.5, 0.1, 0.3, False)
    # 직접 고른 optimizer 는 lr0 를 그대로 쓴다
    assert (result.effective_optimizer, result.effective_lr0) == ("AdamW", 0.002)
    assert result.reasons[0] == "지난 학습 #9(mAP50-95 0.850, imgsz 960)의 설정에서 시작했습니다."
    assert "최고점이 170 epoch" in result.reasons[1] and "210회" in result.reasons[1]


def test_history_wins_over_the_data_rule_and_ignores_broken_values() -> None:
    # 데이터만 보면 960 이지만, 가장 잘 나온 지난 학습이 640 이었으면 640 에서 시작한다
    profile = TrainingDatasetProfile(1_018, 2_775, 0.6, 0.034, class_count=2)
    past = _run(3, imgsz=640, training_args={"patience": "many", "lr0": 5, "mosaic": True, "optimizer": "LBFGS"})
    result = recommend_training(
        profile=profile, weights="yolo26s.pt", requested_imgsz=640, multi_scale=0.0, train_ratio=0.7,
        history=[past],
    )

    assert (result.imgsz, result.batch) == (640, -1)
    # 범위를 벗어났거나 꼴이 틀린 값은 기본값으로
    assert (result.patience, result.lr0, result.mosaic, result.optimizer) == (42, 0.01, 0.55, "auto")


def _model(profile: TrainingDatasetProfile, **values):
    return recommend_weights(**{
        "profile": profile, "requested_imgsz": 640, "multi_scale": 0, "train_ratio": 0.7,
        "segmentation": False, **values,
    })


@pytest.mark.parametrize(("images", "expected"), [
    (1_000, "nsm"), (2_000, "smm"), (10_000, "sml"), (40_000, "smx"),
])
def test_first_model_follows_goal_and_data_size(images, expected) -> None:
    for goal, size in zip(("fast", "balanced", "accuracy"), expected, strict=True):
        chosen, reason = _model(_profile(images=images), goal=goal)
        assert chosen == f"yolo26{size}.pt"
        assert "train 이미지" in reason


def test_repeated_frames_and_rare_classes_limit_model_growth() -> None:
    many = _profile(images=40_000)
    for profile in (replace(many, group_count=4), replace(many, min_class_images=10)):
        assert _model(profile)[0] == "yolo26s.pt"
        assert _model(profile, goal="accuracy")[0] == "yolo26m.pt"


def test_autobatch_floor_allows_m_at_960_and_limits_more_expensive_models() -> None:
    profile = TrainingDatasetProfile(10_000, 30_000, 0.1, 0.034, class_count=2)
    assert _model(profile)[0] == "yolo26m.pt"
    chosen, reason = _model(profile, segmentation=True, goal="accuracy")
    assert chosen == "yolo26s-seg.pt"
    assert "AutoBatch" in reason and "4장" in reason
    assert _model(profile, multi_scale=0.5)[0] == "yolo26s.pt"
    pinned = _recipe(profile, weights="yolo26x-seg.pt", requested_imgsz=960)
    assert pinned.imgsz == 960
    assert any("4장 미만" in line for line in pinned.reasons)


def test_model_with_the_best_past_result_wins_over_the_data_rule() -> None:
    profile = TrainingDatasetProfile(1_018, 2_775, 0.6, 0.034, class_count=2)
    history = [_run(7, best_map=0.80, weights="yolo26s.pt"), _run(8, best_map=0.86, weights="yolo26m.pt")]
    chosen, reason = _model(profile, history=history)
    assert chosen == "yolo26m.pt"
    assert "#8" in reason and "0.860" in reason
    # 한 가지 크기만 해 봤으면 비교가 아니다 — 데이터 기준으로 고른다
    only_nano = [_run(7, weights="yolo26n.pt"), _run(8, weights="yolo26n.pt")]
    assert _model(profile, history=only_nano)[0] == "yolo26s.pt"


def test_goal_uses_elapsed_time_only_within_an_accuracy_margin() -> None:
    history = [
        _run(1, best_map=0.77, weights="yolo26n.pt", training_seconds=10),
        _run(2, best_map=0.78, weights="yolo26s.pt", training_seconds=20),
        _run(3, best_map=0.80, weights="yolo26m.pt", training_seconds=30),
        _run(4, best_map=0.805, weights="yolo26l.pt", imgsz=640, training_seconds=40),
    ]
    for goal, index in (("fast", 1), ("balanced", 2), ("accuracy", 3)):
        chosen, reason = _model(_profile(), history=history, goal=goal)
        assert chosen == history[index].weights
        assert f"{history[index].training_seconds}초" in reason
        same_model = [replace(run, weights="yolo26s.pt") for run in history]
        assert _recipe(_profile(), history=same_model, goal=goal).based_on_run_id == history[index].run_id
    history[-1] = replace(history[-1], training_seconds=None)
    assert _recipe(_profile(), weights="yolo26l.pt", history=history, goal="fast").based_on_run_id == 4


def test_model_and_settings_apply_the_accuracy_margin_only_once() -> None:
    runs = [
        _run(1, best_map=0.85, weights="yolo26m.pt", training_seconds=100),
        _run(2, best_map=0.845, weights="yolo26s.pt", training_seconds=80),
        _run(3, best_map=0.837, weights="yolo26s.pt", training_seconds=60),
    ]
    chosen, reason = _model(_profile(), history=runs)
    assert chosen == "yolo26s.pt" and "#2" in reason
    assert _recipe(_profile(), history=runs).based_on_run_id == 2
    assert _recipe(_profile(), history=runs, weights="yolo26m.pt").based_on_run_id == 1
    assert _recipe(_profile(), history=runs, weights="yolo26n.pt").based_on_run_id is None

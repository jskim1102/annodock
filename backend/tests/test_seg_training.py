from __future__ import annotations

import asyncio
import os
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.models import Image, RunMetric, TrainingRun
from app.services.rundir import build_run_directory
from app.services.split import AnnotationSnapshot, ImageSnapshot
from app.training_recommendation import TrainingDatasetProfile, recommend_training
from app.worker.callbacks import make_epoch_callback
from tests.test_project_label_type import POINTS, POLYGON_LINE, project, save
from tests.test_dataset_merge import create_ready_dataset, host_ready, training_body
from tests.test_runs_api import _persist_run, _run


pytestmark = pytest.mark.asyncio


async def test_type_specific_model_presets(client):
    for kind, suffix in (("bbox", ""), ("polygon", "-seg")):
        result = await client.get("/api/models", params={"label_type": kind})
        assert result.status_code == 200
        assert [row["name"] for row in result.json()] == [f"yolo26{size}{suffix}.pt" for size in "nsmlx"]
    assert (await client.get("/api/models", params={"label_type": "mixed"})).status_code == 422


@pytest.mark.parametrize("size", list("nsmlx"))
async def test_segmentation_recommendation_recognizes_all_official_sizes(size):
    result = recommend_training(profile=TrainingDatasetProfile(10, 20, 0.1), weights=f"yolo26{size}-seg.pt",
                                requested_imgsz=640, multi_scale=0, train_ratio=0.8)
    assert result.imgsz == 640
    assert result.batch == -1
    assert result.policy_version == "rtx3090-segment-v2"


@pytest.mark.parametrize(("size", "limit"), [("n", 960), ("s", 960), ("m", 960), ("l", 768), ("x", 640)])
@pytest.mark.parametrize("small_ratio", [0.2999, 0.3])
@pytest.mark.parametrize("requested_imgsz", [512, 640, 960])
async def test_small_object_segmentation_resolution_respects_model_size(size, limit, small_ratio, requested_imgsz):
    result = recommend_training(
        profile=TrainingDatasetProfile(277, 742, small_ratio, object_size_p10=0.034),
        weights=f"yolo26{size}-seg.pt",
        requested_imgsz=requested_imgsz,
        multi_scale=0,
        train_ratio=0.8,
    )
    assert result.imgsz == max(limit, requested_imgsz)
    assert result.effective_max_imgsz == result.imgsz
    assert result.batch == -1
    assert result.policy_version == "rtx3090-segment-v2"
    if size in "lx":
        assert any("AutoBatch" in reason and "4장" in reason for reason in result.reasons)


@pytest.mark.parametrize(("size", "limit"), [("n", 960), ("s", 960), ("m", 960), ("l", 768), ("x", 640)])
async def test_small_object_detection_uses_autobatch_and_model_limits(size, limit):
    result = recommend_training(
        profile=TrainingDatasetProfile(277, 742, 0.3, object_size_p10=0.034),
        weights=f"yolo26{size}.pt",
        requested_imgsz=640,
        multi_scale=0,
        train_ratio=0.8,
    )
    assert result.imgsz == result.effective_max_imgsz == limit
    assert result.batch == -1
    assert result.policy_version == "rtx3090-detect-v2"


async def test_run_directory_writes_polygon_vertices_and_remaps_class_ids(tmp_path):
    original = tmp_path / "source.jpg"; original.write_bytes(b"image")
    annotation = AnnotationSnapshot(7, 0.5, 0.5, 0.8, 0.6, tuple(POINTS))
    image = ImageSnapshot(1, "shape", "shape.jpg", "shape.jpg", original, (annotation,))
    output = tmp_path / "run"
    build_run_directory(output, {"train": [image], "valid": []}, {7: "object"}, split_mode="2way")
    assert (output / "workdir/labels/train/shape.txt").read_text() == POLYGON_LINE
    assert original.read_bytes() == b"image"


async def test_segmentation_submission_and_recommendation_follow_project_type(client, app, monkeypatch):
    host_ready(monkeypatch)
    parent = await project(client, "polygon")
    dataset_id = await create_ready_dataset(client, app, project_id=parent["id"], suffix="seg-training", classes={0: "object"},
                                            annotation_class_id=0, content=b"image", count=10)
    async with app.state.session_factory() as session:
        ids = (await session.scalars(select(Image.id).where(Image.dataset_id == dataset_id))).all()
    for image_id in ids:
        assert (await save(client, image_id, [{"class_id": 0, "points": POINTS}])).status_code == 200
    mismatch = await client.post(f"/api/datasets/{dataset_id}/train", json=training_body())
    assert mismatch.status_code == 422, mismatch.text
    bad_recipe = await client.get(f"/api/datasets/{dataset_id}/training-recommendation", params={"weights": "yolo26n.pt"})
    assert bad_recipe.status_code == 422
    recipe = await client.get(f"/api/datasets/{dataset_id}/training-recommendation", params={"weights": "yolo26n-seg.pt"})
    assert recipe.status_code == 200, recipe.text
    response = await client.post(f"/api/datasets/{dataset_id}/train", json={**training_body(), "weights": "yolo26n-seg.pt"})
    assert response.status_code == 201, response.text
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, response.json()["run_id"])
        assert run.weights == "yolo26n-seg.pt"
        from app.services.storage import contained_storage_path
        root = contained_storage_path(app.state.settings.storage_dir, run.out_dir)
        labels = list((root / "workdir/labels").rglob("*.txt"))
        assert len(labels) == 10
        assert all(path.read_text() == POLYGON_LINE for path in labels)


async def test_bbox_project_rejects_segmentation_model(client, app, monkeypatch):
    host_ready(monkeypatch)
    parent = await project(client, "bbox")
    dataset_id = await create_ready_dataset(client, app, project_id=parent["id"], suffix="bbox-training", classes={0: "object"},
                                            annotation_class_id=0, content=b"image", count=10)
    result = await client.post(f"/api/datasets/{dataset_id}/train", json={**training_body(), "weights": "yolo26n-seg.pt"})
    assert result.status_code == 422
    assert "유형" in result.json()["detail"]


async def test_epoch_callback_persists_mask_and_box_metrics_with_scoped_upsert(client, app, tmp_path):
    run = _run(tmp_path / "run", state="running"); run.weights = "yolo26n-seg.pt"
    run_id = await _persist_run(app, run)
    dsn = app.state.settings.database_url.replace("+asyncpg", "", 1)
    trainer = SimpleNamespace(epoch=0, tloss=[], lr={"lr/pg0": 0.001},
        metrics={"val/box_loss": 0.2, "metrics/mAP50(B)": 0.6, "metrics/mAP50-95(B)": 0.4,
                 "metrics/mAP50(M)": 0.5, "metrics/mAP50-95(M)": 0.3},
        label_loss_items=lambda _: {"train/box_loss": 0.3, "train/cls_loss": 0.2, "train/dfl_loss": 0.1, "train/seg_loss": 0.7})
    callback = make_epoch_callback(run_id, 1, dsn)
    await asyncio.to_thread(callback, trainer)
    await asyncio.to_thread(callback, trainer)
    async with app.state.session_factory() as session:
        rows = (await session.scalars(select(RunMetric).where(RunMetric.run_id == run_id))).all()
        assert len(rows) == 1
        assert rows[0].seg_loss == pytest.approx(0.7)
        assert rows[0].mask_map50 == pytest.approx(0.5)
        assert rows[0].mask_map5095 == pytest.approx(0.3)
        assert rows[0].map50 == pytest.approx(0.6)
    result = await client.get(f"/api/runs/{run_id}/metrics")
    assert result.status_code == 200
    row = result.json()[0]
    assert [row[k] for k in ("seg_loss", "mask_map50", "mask_map5095")] == pytest.approx([0.7, 0.5, 0.3])
    await asyncio.to_thread(make_epoch_callback(run_id, 999, dsn), SimpleNamespace(**{**trainer.__dict__, "epoch": 1}))
    assert len((await client.get(f"/api/runs/{run_id}/metrics")).json()) == 1


@pytest.mark.skipif(os.environ.get("ANNODOCK_SEG_GPU_SMOKE") != "1", reason="opt-in real GPU smoke; no downloads")
async def test_real_segmentation_worker_completes_without_external_downloads(client, app, tmp_path, monkeypatch):
    """Train a locally initialized model; this is not official pretrained-weight verification."""
    import json
    import shutil
    from pathlib import Path
    import requests
    import torch
    import ultralytics
    from PIL import Image as PillowImage, ImageDraw
    from ultralytics import YOLO
    from ultralytics.utils import checks, downloads
    from ultralytics.data import utils as data_utils
    from ultralytics.utils import plotting
    from app.models import UploadJob
    from app.services import training
    from app.services.ingest import ingest_collected
    from app.services.storage import contained_storage_path
    from app.worker import train_worker
    from tests.test_ingest import collected
    from tests.test_project_label_type import dataset

    assert torch.cuda.is_available()
    def forbidden_download(*_args, **_kwargs):
        raise AssertionError("external downloads are not allowed in this smoke")
    monkeypatch.setattr(requests.sessions.Session, "request", forbidden_download)
    monkeypatch.setattr(downloads, "safe_download", forbidden_download)
    monkeypatch.setattr(checks, "check_pip_update_available", lambda: None)
    font = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
    assert Path(font).is_file()
    monkeypatch.setattr(data_utils, "check_font", lambda *_args, **_kwargs: font)
    monkeypatch.setattr(plotting, "check_font", lambda *_args, **_kwargs: font)
    weights = tmp_path / "initialized-test-weights"; weights.mkdir()
    config = Path(ultralytics.__file__).parent / "cfg/models/26/yolo26-seg.yaml"
    local_config = tmp_path / "yolo26n-seg.yaml"
    local_config.write_text(config.read_text() + "\nscale: n\n")
    # The rendering assertion depends on initial weights, before YOLO sets its training seed.
    with torch.random.fork_rng(devices=[]):
        torch.random.default_generator.manual_seed(0)
        model = await asyncio.to_thread(YOLO, str(local_config), task="segment")
    model.save(str(weights / "yolo26n-seg.pt"))
    monkeypatch.setattr(training, "WEIGHTS_DIR", weights)
    monkeypatch.setattr(train_worker, "WEIGHTS_DIR", weights)
    monkeypatch.setattr(train_worker, "get_settings", lambda: app.state.settings)
    monkeypatch.setattr(training, "is_container_environment", lambda: False)
    monkeypatch.setattr(training, "spawn_worker", lambda *_args: training.SpawnedWorker(4242, "test", "test"))
    _, data = await dataset(client, "polygon")
    async with app.state.session_factory() as session:
        job = UploadJob(dataset_id=data["id"], kind="file", state="queued", phase="uploading", total=0, processed=0, failed=0)
        session.add(job); await session.commit(); job_id = job.id
    items = []
    for index in range(8):
        path = tmp_path / f"shape-{index}.jpg"
        source = PillowImage.new("RGB", (128, 128), (20 + index, 20, 20))
        ImageDraw.Draw(source).polygon([(13, 26), (115, 38), (51, 102)], fill=(220, 60, 30))
        source.save(path); source.close()
        label = path.with_suffix(".txt"); label.write_text(POLYGON_LINE)
        items.extend([collected(path, f"images/{path.name}", "image"), collected(label, f"labels/{label.name}", "label")])
    await ingest_collected(app.state.settings, app.state.session_factory, job_id, items)
    recipe = await client.get(f"/api/datasets/{data['id']}/training-recommendation", params={
        "weights": "yolo26n-seg.pt", "goal": "fast", "imgsz": 128, "train_ratio": 0.8,
    })
    assert recipe.json()["batch"] == -1
    submitted = await client.post(f"/api/datasets/{data['id']}/train", json={
        **training_body(), "weights": "yolo26n-seg.pt", "epochs": 2, "imgsz": 128, "batch": recipe.json()["batch"],
        "workers": 0, "cache": "none", "amp": False, "compile": False, "augment": False,
        "optimizer": "SGD", "seed": 17,
    })
    assert submitted.status_code == 201, submitted.text
    run_id = submitted.json()["run_id"]
    dsn = app.state.settings.database_url.replace("+asyncpg", "", 1)
    await asyncio.to_thread(train_worker.run_training, run_id, 1, dsn)
    detail = (await client.get(f"/api/runs/{run_id}")).json()
    assert detail["state"] == "done", detail
    metrics = (await client.get(f"/api/runs/{run_id}/metrics")).json()
    assert len(metrics) == 2
    assert all(row[key] is not None for row in metrics for key in ("seg_loss", "mask_map50", "mask_map5095"))
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        root = contained_storage_path(app.state.settings.storage_dir, run.out_dir)
    best = root / "artifacts/best.pt"
    for name in ("best.pt", "last.pt", "results.csv"):
        assert (root / "artifacts" / name).is_file()
    page = (await client.get(f"/api/runs/{run_id}/inference-images", params={"split": "valid"})).json()
    prediction = await client.post(f"/api/runs/{run_id}/inference-images/{page['items'][0]['id']}")
    assert prediction.status_code == 200 and prediction.content.startswith(b"\x89PNG")
    # A two-epoch random initialization is not an accuracy benchmark. Lower
    # confidence only for this rendering check so untrained masks are visible.
    trained = await asyncio.to_thread(YOLO, str(best))
    result = (await asyncio.to_thread(trained.predict, str(tmp_path / "shape-0.jpg"), imgsz=128,
                                      conf=0.000001, max_det=1, device=0, verbose=False))[0]
    assert result.masks is not None and len(result.masks.xy) > 0
    output = Path(os.environ.get("ANNODOCK_SEG_SMOKE_OUTPUT", str(tmp_path / "evidence"))); output.mkdir(parents=True, exist_ok=True)
    rendered = result.plot(pil=True); rendered.save(output / "mask-preview.png"); rendered.close()
    (output / "api-prediction.png").write_bytes(prediction.content)
    shutil.copy2(best, output / "initialized-trained-best.pt")
    shutil.copy2(root / "artifacts/results.csv", output / "results.csv")
    (output / "report.json").write_text(json.dumps({"state": detail["state"], "epochs": 2, "metrics": metrics,
        "weights_source": "local random initialization; no official pretrained weights downloaded",
        "mask_preview_confidence": 0.000001, "mask_count": len(result.masks.xy)}, indent=2))

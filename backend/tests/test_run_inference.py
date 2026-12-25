from __future__ import annotations

import io
import os
import threading
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import numpy as np
import pytest
import torch
from PIL import Image as PillowImage
from ultralytics.engine.results import Results
from ultralytics.utils.torch_utils import select_device

from app.models import Dataset, Image, Project, RunImage, TrainingRun
from app.services import inference as inference_service
from app.services.storage import storage_relative_path
from tests.factories import image_with_media


pytestmark = pytest.mark.asyncio


def _png_bytes(size: tuple[int, int] = (32, 24)) -> bytes:
    output = io.BytesIO()
    PillowImage.new("RGB", size, (245, 245, 245)).save(output, "PNG")
    return output.getvalue()


async def _persist_run_with_images(
    app,
    tmp_path: Path,
    *,
    split_mode: str,
    splits: tuple[str, ...],
    state: str = "done",
    artifacts_deleted_at: datetime | None = None,
) -> tuple[int, dict[str, list[tuple[int, int, Path]]], Path]:
    async with app.state.session_factory() as session:
        project = Project(
            workspace_id=1,
            name=f"test-run-inference-project-{uuid4().hex}",
        )
        session.add(project)
        await session.flush()
        dataset = Dataset(
            workspace_id=1,
            project_id=project.id,
            name=f"test-run-inference-dataset-{uuid4().hex}",
            status="ready",
            storage_path=str(tmp_path / "pending"),
            image_count=len(splits),
            annotation_count=0,
            class_count=1,
        )
        session.add(dataset)
        await session.flush()
        dataset_root = app.state.settings.storage_dir / "datasets" / str(dataset.id)
        original_dir = dataset_root / "original"
        thumb_dir = dataset_root / "thumbs"
        original_dir.mkdir(parents=True)
        thumb_dir.mkdir(parents=True)
        dataset.storage_path = storage_relative_path(
            app.state.settings.storage_dir,
            dataset_root,
        )

        images: list[tuple[str, Image, Path]] = []
        for index, split in enumerate(splits, start=1):
            filename = f"image-{index:04d}.png"
            source = original_dir / filename
            thumb = thumb_dir / filename
            contents = _png_bytes()
            source.write_bytes(contents)
            thumb.write_bytes(contents)
            image = image_with_media(
                workspace_id=dataset.workspace_id,
                dataset_id=dataset.id,
                stem=Path(filename).stem,
                filename=filename,
                rel_path=filename,
                split=None,
                width=32,
                height=24,
                file_path=storage_relative_path(
                    app.state.settings.storage_dir,
                    source,
                ),
                display_path=None,
                thumb_path=storage_relative_path(
                    app.state.settings.storage_dir,
                    thumb,
                ),
                box_count=0,
                is_modified=False,
            )
            session.add(image)
            images.append((split, image, source))
        await session.flush()

        out_dir = (
            app.state.settings.storage_dir
            / "training-runs"
            / uuid4().hex
        )
        artifacts = out_dir / "artifacts"
        artifacts.mkdir(parents=True)
        best_path = artifacts / "best.pt"
        best_path.write_bytes(b"trusted training artifact")
        run = TrainingRun(
            workspace_id=1,
            created_by=1,
            dataset_id=dataset.id,
            dataset_name=f"test-run-inference-{uuid4().hex}",
            weights="yolo26n.pt",
            epochs=10,
            imgsz=640,
            batch=4,
            split_mode=split_mode,
            ratios=(
                {"train": 0.7, "valid": 0.2, "test": 0.1}
                if split_mode == "3way"
                else {"train": 0.8, "valid": 0.2}
            ),
            seed=17,
            state=state,
            started_at=datetime.now(timezone.utc),
            finished_at=(datetime.now(timezone.utc) if state == "done" else None),
            out_dir=storage_relative_path(
                app.state.settings.storage_dir,
                out_dir,
            ),
            error=None,
            artifacts_deleted_at=artifacts_deleted_at,
        )
        session.add(run)
        await session.flush()

        by_split: dict[str, list[tuple[int, int, Path]]] = {}
        for split, image, source in images:
            run_image = RunImage(
                run_id=run.id,
                image_id=image.id,
                split=split,
                stem=image.stem,
                filename=image.filename,
                rel_path=image.rel_path,
            )
            session.add(run_image)
            await session.flush()
            by_split.setdefault(split, []).append(
                (run_image.id, image.id, source)
            )
        await session.commit()
        return run.id, by_split, best_path


async def test_inference_images_uses_run_split_and_cursor_pagination(
    client,
    app,
    tmp_path: Path,
) -> None:
    run_id, rows, _best_path = await _persist_run_with_images(
        app,
        tmp_path,
        split_mode="2way",
        splits=("train", "valid", "valid", "valid", "valid", "valid"),
    )

    first = await client.get(
        f"/api/runs/{run_id}/inference-images?limit=2"
    )
    assert first.status_code == 200
    assert first.json()["supports_batch"] is True
    assert first.json()["split"] == "valid"
    assert first.json()["total"] == 5
    assert [item["id"] for item in first.json()["items"]] == [
        row[0] for row in rows["valid"][:2]
    ]
    assert all(
        item["image_id"] != rows["train"][0][1]
        for item in first.json()["items"]
    )
    cursor = first.json()["next_cursor"]
    assert cursor == rows["valid"][1][0]

    second = await client.get(
        f"/api/runs/{run_id}/inference-images?limit=2&cursor={cursor}"
    )
    assert [item["id"] for item in second.json()["items"]] == [
        row[0] for row in rows["valid"][2:4]
    ]
    assert second.json()["total"] is None
    assert second.json()["next_cursor"] == rows["valid"][3][0]

    url = f"/api/runs/{run_id}/inference-images"
    jump = await client.get(url, params={"limit": 2, "offset": 2})
    assert jump.json() == {**second.json(), "total": 5}
    last = await client.get(url, params={"limit": 2, "offset": 4})
    assert [item["id"] for item in last.json()["items"]] == [rows["valid"][4][0]]
    assert last.json()["next_cursor"] is None
    assert (await client.get(url, params={"offset": -1})).status_code == 422
    assert (await client.get(url, params={"offset": 1, "cursor": cursor})).status_code == 422

    final = await client.get(
        f"/api/runs/{run_id}/inference-images?limit=2&cursor={second.json()['next_cursor']}"
    )
    assert [item["id"] for item in final.json()["items"]] == [rows["valid"][4][0]]
    assert final.json()["next_cursor"] is None


async def test_inference_images_uses_test_for_three_way_run(
    client,
    app,
    tmp_path: Path,
) -> None:
    run_id, rows, _best_path = await _persist_run_with_images(
        app,
        tmp_path,
        split_mode="3way",
        splits=("train", "valid", "test", "test"),
    )

    response = await client.get(f"/api/runs/{run_id}/inference-images")

    assert response.status_code == 200
    assert response.json()["split"] == "test"
    assert response.json()["total"] == 2
    assert [item["id"] for item in response.json()["items"]] == [
        row[0] for row in rows["test"]
    ]


async def test_run_image_inference_uses_selected_split_image_and_best_artifact(
    client,
    app,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    run_id, rows, best_path = await _persist_run_with_images(
        app,
        tmp_path,
        split_mode="2way",
        splits=("train", "valid"),
    )
    selected_id, _image_id, source = rows["valid"][0]
    observed: dict[str, object] = {}
    pool = app.state.engine.sync_engine.pool
    idle = pool.checkedout()

    def fake_render(model_path: Path, image_path: Path, imgsz: int) -> bytes:
        observed.update(
            connections=pool.checkedout(),
            dedicated_worker=threading.current_thread().name.startswith("run-inference"),
            model_path=model_path,
            image_path=image_path,
            imgsz=imgsz,
        )
        return b"rendered-png"

    monkeypatch.setattr(
        "app.routers.runs.render_prediction_file",
        fake_render,
    )
    response = await client.post(
        f"/api/runs/{run_id}/inference-images/{selected_id}"
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
    assert response.content == b"rendered-png"
    assert observed == {
        "connections": idle,
        "dedicated_worker": True,
        "model_path": best_path.resolve(),
        "image_path": source.resolve(),
        "imgsz": 640,
    }


async def test_run_image_inference_rejects_image_outside_selected_split(
    client,
    app,
    tmp_path: Path,
) -> None:
    run_id, rows, _best_path = await _persist_run_with_images(
        app,
        tmp_path,
        split_mode="2way",
        splits=("train", "valid"),
    )

    response = await client.post(
        f"/api/runs/{run_id}/inference-images/{rows['train'][0][0]}"
    )

    assert response.status_code == 404


async def test_render_prediction_file_caches_cpu_model_and_returns_png(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    model_path = tmp_path / "best.pt"
    model_path.write_bytes(b"checkpoint")
    image_path = tmp_path / "source.png"
    image_path.write_bytes(_png_bytes())
    loaded: list[str] = []
    predicted: list[tuple[tuple[int, int], int, str, bool]] = []

    class FakeResult:
        def plot(self, *, pil: bool):
            assert pil is True
            rendered = PillowImage.new("RGB", (32, 24), (245, 245, 245))
            rendered.putpixel((4, 5), (255, 0, 0))
            return rendered

    class FakeModel:
        def __init__(self, path: str) -> None:
            loaded.append(path)

        def predict(self, *, source, imgsz: int, device: torch.device, verbose: bool):
            selected = select_device(device, verbose=verbose)
            predicted.append((source.size, imgsz, selected.type, verbose))
            return [FakeResult()]

    inference_service.clear_model_cache()
    monkeypatch.setenv("CUDA_VISIBLE_DEVICES", "0")
    monkeypatch.setattr(inference_service, "YOLO", FakeModel)
    try:
        first = inference_service.render_prediction_file(
            model_path,
            image_path,
            640,
        )
        second = inference_service.render_prediction_file(
            model_path,
            image_path,
            640,
        )
    finally:
        inference_service.clear_model_cache()

    assert os.environ["CUDA_VISIBLE_DEVICES"] == "0"
    assert loaded == [str(model_path.resolve())]
    assert predicted == [
        ((32, 24), 640, "cpu", False),
        ((32, 24), 640, "cpu", False),
    ]
    with PillowImage.open(io.BytesIO(first)) as rendered:
        assert rendered.format == "PNG"
        assert rendered.getpixel((4, 5)) == (255, 0, 0)
    assert second == first


@pytest.mark.parametrize("archived", [True, False])
async def test_result_viewer_after_the_dataset_is_deleted(
    client,
    app,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    archived: bool,
) -> None:
    """(다) 학습 기록에 보관한 이미지는 데이터셋이 없어져도 보인다. 보관이 없는 옛 기록은 옛 방식 그대로."""
    run_id, rows, best_path = await _persist_run_with_images(
        app,
        tmp_path,
        split_mode="2way",
        splits=("train", "valid", "valid", "valid"),
    )
    valid_ids = [row[0] for row in rows["valid"]]
    selected_id, _image_id, source = rows["valid"][0]
    archive = best_path.parent / "inference-images"
    if archived:
        archive.mkdir()
        for run_image_id in valid_ids:
            (archive / str(run_image_id)).write_bytes(_png_bytes())
            (archive / f"{run_image_id}.thumb").write_bytes(b"kept-thumb")
    observed: list[Path] = []

    def fake_render(_model_path: Path, image_path: Path, _imgsz: int) -> bytes:
        observed.append(image_path)
        return b"rendered-png"

    monkeypatch.setattr("app.routers.runs.render_prediction_file", fake_render)
    listing = f"/api/runs/{run_id}/inference-images"
    one = f"{listing}/{selected_id}"

    # 데이터셋이 있을 때: 둘 다 되고, 보관이 있으면 보관 파일을 쓴다.
    assert (await client.get(listing)).json()["total"] == 3
    assert (await client.post(one)).status_code == 200
    assert observed[-1] == (archive / str(selected_id) if archived else source.resolve())
    thumb = await client.get(f"{one}/thumb")
    assert thumb.status_code == 200 and thumb.headers["content-type"] == "image/jpeg"
    assert thumb.content == (b"kept-thumb" if archived else _png_bytes())
    assert (await client.get(f"{listing}/{rows['train'][0][0]}/thumb")).status_code == 404

    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        dataset_id = run.dataset_id
    assert (await client.delete(f"/api/datasets/{dataset_id}")).status_code == 204
    assert not source.exists()

    page = (await client.get(f"{listing}?limit=2")).json()
    after = await client.post(one)
    thumb = await client.get(f"{one}/thumb")
    if archived:
        assert page["total"] == 3 and page["next_cursor"] == valid_ids[1]
        assert page["items"] == [
            {"id": run_image_id, "image_id": None, "filename": f"image-{index:04d}.png"}
            for index, run_image_id in zip((2, 3), valid_ids[:2])
        ]
        assert after.status_code == 200 and observed[-1] == archive / str(selected_id)
        assert thumb.status_code == 200 and thumb.content == b"kept-thumb"
    else:
        assert page["total"] == 0 and page["items"] == []
        assert after.status_code == 410
        assert after.json()["detail"] == "원본 데이터셋 이미지가 삭제되었습니다."
        assert thumb.status_code == 404


async def test_batch_validates_membership_and_preserves_selection(client, app, tmp_path, monkeypatch):
    run_id, rows, best = await _persist_run_with_images(
        app, tmp_path, split_mode="2way", splits=("train", "valid", "valid", "valid", "valid"),
    )
    ids = [row[0] for row in reversed(rows["valid"])]
    url = f"/api/runs/{run_id}/inference-batch"
    for bad in ([], ids + [999], [ids[0], ids[0]]):
        assert (await client.post(url, json={"ids": bad})).status_code == 422
    assert (await client.post(url, json={"ids": ids, "selected": 999})).status_code == 422
    assert (await client.post(url, json={"ids": [ids[0], rows["train"][0][0]]})).status_code == 404
    pool = app.state.engine.sync_engine.pool
    idle = pool.checkedout()

    gpu_allowed = True

    def render(path, paths, imgsz, selected, allow_gpu):
        assert pool.checkedout() == idle
        assert threading.current_thread().name.startswith("run-inference")
        assert path == best.resolve() and imgsz == 640
        assert list(paths) == ids and selected == ids[0]
        assert allow_gpu is gpu_allowed
        return {i: b"png" if i == selected else b"jpeg" for i in paths}

    monkeypatch.setattr("app.routers.runs.render_prediction_batch", render)
    response = await client.post(url, json={"ids": ids, "selected": ids[0]})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["content-type"].startswith("multipart/form-data")
    assert response.content.count(b"image/jpeg") == 3
    assert response.content.count(b"image/png") == 1

    gpu_allowed = False
    await _persist_run_with_images(
        app, tmp_path, split_mode="2way", splits=("train", "valid"), state="running",
    )
    response = await client.post(url, json={"ids": ids, "selected": ids[0]})
    assert response.status_code == 200


async def test_batch_gpu_and_cpu_fallback(tmp_path, monkeypatch):
    model = tmp_path / "best.pt"
    model.touch()
    source = tmp_path / "in.png"
    source.write_bytes(_png_bytes((800, 600)))
    calls = []

    class FakeModel:
        def __init__(self, path):
            pass

        def predict(self, *, source, device, **kwargs):
            calls.append((device.type, len(source)))
            if len(calls) == 2:
                raise torch.cuda.OutOfMemoryError()
            return [
                Results(np.zeros((600, 800, 3), dtype=np.uint8), "image", {0: "object"},
                        boxes=torch.tensor([[100., 100., 700., 500., 0.9, 0.]]))
                for _ in source
            ]

        def cpu(self):
            return self

    monkeypatch.setattr(inference_service, "YOLO", FakeModel)
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "mem_get_info", lambda: (12 << 30, 24 << 30))
    monkeypatch.setattr(torch.cuda, "empty_cache", lambda: None)
    inference_service.clear_model_cache()
    paths = dict.fromkeys(range(1, 5), source)
    try:
        result = inference_service.render_prediction_batch(model, paths, 640, 1, True)
        assert calls == [("cuda", 4)]
        for key, data in result.items():
            with PillowImage.open(io.BytesIO(data)) as im:
                assert (im.format, im.size) == (("PNG", (800, 600)) if key == 1 else ("JPEG", (480, 360)))
        assert 1 in inference_service.render_prediction_batch(model, paths, 640, 1, True)
        assert calls[-1][0] == "cpu"
        calls.clear()
        inference_service.render_prediction_batch(model, paths, 640, 1, False)
        assert calls == [("cpu", 1)]
    finally:
        inference_service.clear_model_cache()


async def test_batch_thumbnail_scales_both_mask_and_box_without_changing_full_result():
    mask = torch.zeros((1, 160, 160))
    mask[0, 50:110, 40:120] = 1
    result = Results(
        np.zeros((600, 800, 3), dtype=np.uint8), "source", {0: "object"},
        boxes=torch.tensor([[200., 150., 600., 450., 0.9, 0.]]), masks=mask,
    )
    thumb = inference_service._thumbnail_result(result)
    assert thumb.orig_shape == (360, 480)
    assert thumb.boxes.xyxy[0].tolist() == pytest.approx([120, 90, 360, 270])
    assert result.boxes.xyxy.tolist() == [[200, 150, 600, 450]]
    for full in [False, True]:
        with PillowImage.open(io.BytesIO(inference_service._encode_result(result, full))) as image:
            assert max(image.getpixel((image.width // 2, image.height // 2))) > 50
            assert max(image.getpixel((10, 10))) < 10

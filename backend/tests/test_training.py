from __future__ import annotations

import asyncio
import os
import subprocess
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import httpx
import psycopg
import pytest
import yaml
from sqlalchemy import func, select, update

from app.inference.models_dir import PRESET_MODELS
from app.models import (
    Annotation, Dataset, DatasetClass, Image, Project, ProjectClass, RunImage, RunMetric, TrainingRun, Workspace,
    WorkspaceMember,
)
from app.services.proc_identity import ProcessIdentity, parse_proc_stat, read_process_identity
from app.services.storage import contained_storage_path, storage_relative_path
from app.services import training
from app.training_params import ultralytics_training_args
from app.worker import callbacks, train_worker
from tests.factories import image_with_media


pytestmark = pytest.mark.asyncio


def _name(suffix: str) -> str:
    return f"test-training-{suffix}-{uuid4().hex}"


async def _dataset(
    client: httpx.AsyncClient,
    app,
    *,
    count: int = 10,
    class_ids: tuple[int, ...] = (0, 1),
    annotation_class_ids: tuple[int, ...] | None = None,
    annotated: bool = True,
    annotated_count: int | None = None,
    label_source_count: int | None = None,
    headers: dict[str, str] | None = None,
) -> int:
    created = await client.post("/api/datasets", json={"name": _name("data")}, headers=headers)
    assert created.status_code == 201
    dataset_id = created.json()["id"]

    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        assert dataset is not None
        root = contained_storage_path(
            app.state.settings.storage_dir,
            dataset.storage_path,
        )
        root.mkdir(parents=True, exist_ok=True)
        session.add_all(
            DatasetClass(dataset_id=dataset_id, class_id=class_id, name=f"class-{class_id}")
            for class_id in class_ids
        )
        label_class_ids = (
            class_ids if annotation_class_ids is None else annotation_class_ids
        )
        images: list[Image] = []
        for index in range(count):
            image_is_annotated = annotated and (
                annotated_count is None or index < annotated_count
            )
            source = root / f"image {index}.jpg"
            source.write_bytes(f"image-{index}".encode())
            image = image_with_media(
                workspace_id=dataset.workspace_id,
                dataset_id=dataset_id,
                stem=f"image {index}",
                filename=source.name,
                rel_path=f"incoming/{source.name}",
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
                    root / f"thumb-{index}.jpg",
                ),
                box_count=len(label_class_ids) if image_is_annotated else 0,
                has_label_source=(
                    label_source_count is None or index < label_source_count
                ),
            )
            session.add(image)
            await session.flush()
            images.append(image)
            if image_is_annotated:
                for class_id in label_class_ids:
                    session.add(
                        Annotation(
                            image_id=image.id,
                            class_id=class_id,
                            cx=0.5,
                            cy=0.5,
                            w=0.25,
                            h=0.25,
                        )
                    )
        dataset.image_count = count
        labeled_images = (
            count if annotated_count is None else min(count, annotated_count)
        ) if annotated else 0
        dataset.annotation_count = labeled_images * len(label_class_ids)
        dataset.class_count = len(class_ids)
        dataset.status = "ready"
        await session.commit()
    return dataset_id


def _host_ready(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(training, "is_container_environment", lambda: False)
    monkeypatch.setattr(training.torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(
        training.torch.cuda,
        "mem_get_info",
        lambda: (24 * 1024**3, 24 * 1024**3),
    )
    monkeypatch.setattr(
        training,
        "spawn_worker",
        lambda _run_id, _workspace_id, _out_dir, _database_url: training.SpawnedWorker(
            pid=4242,
            pid_started_at="123456",
            boot_id="test-boot-id",
        ),
    )


def _body(**overrides) -> dict:
    body = {
        "weights": "yolo26n.pt",
        "epochs": 3,
        "imgsz": 640,
        "batch": -1,
    }
    body.update(overrides)
    return body


RTX_3090_TRAINING_ARGS = {
    "device": 0,
    "optimizer": "auto",
    "lr0": 0.01,
    "lrf": 0.01,
    "warmup_epochs": 3.0,
    "cos_lr": True,
    "patience": 30,
    "augment": True,
    "mosaic": 1.0,
    "mixup": 0.0,
    "copy_paste": 0.0,
    "close_mosaic": 10,
    "hsv_h": 0.015,
    "hsv_s": 0.7,
    "hsv_v": 0.4,
    "fliplr": 0.5,
    "scale": 0.5,
    "translate": 0.1,
    "workers": 8,
    "cache": "ram",
    "amp": True,
    "compile": True,
    "deterministic": False,
    "save_period": 25,
    "multi_scale": 0.0,
    "exclude_unlabeled_images": False,
    "include_unlabeled_images_in_test": False,
}


async def test_models_list_returns_only_the_five_presets(
    client: httpx.AsyncClient,
) -> None:
    response = await client.get("/api/models")

    assert response.status_code == 200
    assert response.json() == [
        {"name": name, "type": "preset", "size_mb": None}
        for name in PRESET_MODELS
    ]


async def test_training_recommendation_uses_owned_dataset_statistics(
    client: httpx.AsyncClient,
    app,
) -> None:
    dataset_id = await _dataset(client, app, count=10)

    response = await client.get(
        f"/api/datasets/{dataset_id}/training-recommendation",
        params={
            "weights": "yolo26s.pt",
            "imgsz": 640,
            "multi_scale": 0,
            "train_ratio": 0.7,
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["policy_version"] == "rtx3090-detect-v2"
    assert body["goal"] == "balanced"
    assert body["cache"] in ("ram", "none")
    assert body["train_images"] == 7
    assert body["total_instances"] == 20
    assert body["instances_per_image"] == 2.0
    assert body["small_object_ratio"] == 0.0
    assert body["epochs"] == 250
    assert body["batch"] == -1
    assert body["copy_paste"] == 0.0
    assert body["close_mosaic"] == 10
    assert body["total_images"] == 10
    assert body["labeled_images"] == 10
    assert body["unlabeled_images"] == 0


async def test_training_recommendation_can_use_only_labeled_images(
    client: httpx.AsyncClient,
    app,
) -> None:
    dataset_id = await _dataset(
        client,
        app,
        count=10,
        annotated_count=6,
        label_source_count=6,
    )

    response = await client.get(
        f"/api/datasets/{dataset_id}/training-recommendation",
        params={
            "weights": "yolo26s.pt",
            "imgsz": 640,
            "multi_scale": 0,
            "train_ratio": 0.7,
            "exclude_unlabeled_images": True,
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["total_images"] == 10
    assert body["labeled_images"] == 6
    assert body["unlabeled_images"] == 4
    assert body["train_images"] == 4


@pytest.mark.parametrize("annotated,sources", [(0, 6), (6, 0), (6, 3)])
async def test_recommendation_counts_empty_sources_and_manual_boxes_once(
    client, app, annotated, sources,
):
    dataset_id = await _dataset(client, app, annotated_count=annotated, label_source_count=sources)
    response = await client.get(
        f"/api/datasets/{dataset_id}/training-recommendation", params={"weights": "yolo26s.pt"},
    )
    assert response.status_code == 200
    assert response.json()["labeled_images"] == 6
    assert response.json()["total_instances"] == 2 * annotated


async def test_train_validation_rejects_invalid_payloads(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app)

    invalid_bodies = [
        _body(run_name="가" * 256),
        _body(run_name="잘못된\x00이름"),
        _body(run_name="여러\n줄"),
        _body(weights="untrusted.pt"),
        _body(epochs=0),
        _body(imgsz=0),
        _body(batch=0),
        _body(batch=-2),
        _body(split_mode="four-way"),
        _body(ratios={"train": 0.7, "valid": 0.2, "test": 0.1}),
        _body(ratios={"train": 0.7, "valid": 0.4}),
    ]
    for body in invalid_bodies:
        response = await client.post(f"/api/datasets/{dataset_id}/train", json=body)
        assert response.status_code == 422, body


@pytest.mark.parametrize("name,expected", [("  지게차 / 1차  ", "지게차 / 1차"), ("   ", None)])
async def test_run_name_is_display_metadata_only(client, app, monkeypatch, name, expected):
    _host_ready(monkeypatch)
    monkeypatch.setattr(training, "_weight_is_available", lambda _: True)
    dataset_id = await _dataset(client, app)
    response = await client.post(f"/api/datasets/{dataset_id}/train", json=_body(run_name=name))
    assert response.status_code == 201, response.text
    run_id = response.json()["run_id"]
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        assert run.dataset_name == (await session.get(Dataset, dataset_id)).name
        assert run.out_dir == f"training-runs/{run_id}"
        assert "_run_name" not in ultralytics_training_args(run.training_args)
        assert "_origin_workspace" not in ultralytics_training_args(run.training_args)
    summary = (await client.get(f"/api/runs?dataset_id={dataset_id}")).json()["items"][0]
    detail = (await client.get(f"/api/runs/{run_id}")).json()
    status = (await client.get(f"/api/runs/{run_id}/status")).json()
    assert summary["run_name"] == detail["run_name"] == status["run_name"] == expected
    assert "_run_name" not in detail["training_args"]
    assert summary["origin_workspace"] == {"kind": "personal", "name": "개인"}
    assert "_origin_workspace" not in detail["training_args"]


async def test_train_validation_defaults_and_seed_are_persisted(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app)

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(batch=2),
    )

    assert response.status_code == 201
    assert response.json()["warnings"] == []
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, response.json()["run_id"])
        assert run is not None
        assert run.batch == 2
        assert run.split_mode == "2way"
        assert run.ratios == {"train": 0.8, "valid": 0.2}
        assert isinstance(run.seed, int)
        assert run.training_args.pop("_data_version")
        assert run.training_args.pop("_origin_workspace") == {"kind": "personal", "name": "개인"}
        assert run.training_args == RTX_3090_TRAINING_ARGS
        assert run.state == "running"
        assert run.out_dir == f"training-runs/{run.id}"
        assert contained_storage_path(
            app.state.settings.storage_dir,
            run.out_dir,
        ).is_dir()
        split_counts = dict(
            (
                await session.execute(
                    select(RunImage.split, func.count(RunImage.id))
                    .where(RunImage.run_id == run.id)
                    .group_by(RunImage.split)
                )
            ).all()
        )
        assert split_counts == {"train": 8, "valid": 2}


@pytest.mark.parametrize("split_mode,ratios,expected", [
    ("2way", {"train": .8, "valid": .2}, {"train": 16, "valid": 4}),
    ("3way", {"train": .7, "valid": .2, "test": .1}, {"train": 14, "valid": 4, "test": 2}),
])
async def test_train_single_temporal_group_creates_run_with_warning(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
    split_mode,
    ratios,
    expected,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app, count=20)
    async with app.state.session_factory() as session:
        await session.execute(
            update(Image)
            .where(Image.dataset_id == dataset_id)
            .values(training_group_key="sequence:only-video")
        )
        await session.commit()

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(split_mode=split_mode, ratios=ratios),
    )

    assert response.status_code == 201, response.text
    assert any("같은 영상" in warning for warning in response.json()["warnings"])
    async with app.state.session_factory() as session:
        run_id = response.json()["run_id"]
        run = await session.get(TrainingRun, run_id)
        assert run.state == "running"
        counts = dict((await session.execute(
            select(RunImage.split, func.count(RunImage.id))
            .where(RunImage.run_id == run_id).group_by(RunImage.split)
        )).all())
        source_groups = (await session.scalars(
            select(Image.training_group_key).where(Image.dataset_id == dataset_id)
        )).all()
    assert counts == expected
    assert set(source_groups) == {"sequence:only-video"}


async def test_train_custom_arguments_are_validated_and_persisted(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app)
    custom = {
        **RTX_3090_TRAINING_ARGS,
        "optimizer": "MuSGD",
        "lr0": 0.02,
        "workers": 12,
        "cache": "disk",
        "compile": False,
        "multi_scale": 0.5,
    }

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(**custom),
    )

    assert response.status_code == 201
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, response.json()["run_id"])
        assert run is not None
        assert run.training_args.pop("_data_version")
        assert run.training_args.pop("_origin_workspace") == {"kind": "personal", "name": "개인"}
        assert run.training_args == custom


async def test_train_excludes_unlabeled_images_from_run_snapshot(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(
        client,
        app,
        count=10,
        annotated_count=6,
        label_source_count=7,
    )

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(batch=2, exclude_unlabeled_images=True),
    )

    assert response.status_code == 201
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, response.json()["run_id"])
        assert run is not None
        assert run.training_args["exclude_unlabeled_images"] is True
        rows = (
            await session.execute(
                select(RunImage, func.count(Annotation.id))
                .join(Image, Image.id == RunImage.image_id)
                .outerjoin(Annotation, Annotation.image_id == Image.id)
                .where(RunImage.run_id == run.id)
                .group_by(RunImage.id)
            )
        ).all()
        assert len(rows) == 7
        assert sum(annotation_count == 0 for _, annotation_count in rows) == 1


async def test_train_assigns_missing_label_images_only_to_test(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(
        client,
        app,
        count=10,
        annotated_count=6,
        label_source_count=7,
    )

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(
            batch=2,
            split_mode="3way",
            ratios={"train": 0.7, "valid": 0.2, "test": 0.1},
            exclude_unlabeled_images=True,
            include_unlabeled_images_in_test=True,
        ),
    )

    assert response.status_code == 201
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, response.json()["run_id"])
        assert run is not None
        assert run.training_args["include_unlabeled_images_in_test"] is True
        rows = (
            await session.execute(
                select(RunImage.split, Image.has_label_source, func.count(Annotation.id))
                .join(Image, Image.id == RunImage.image_id)
                .outerjoin(Annotation, Annotation.image_id == Image.id)
                .where(RunImage.run_id == run.id)
                .group_by(RunImage.id, Image.has_label_source)
            )
        ).all()
        assert len(rows) == 10
        assert {split for split, has_source, count in rows if not has_source and count == 0} == {"test"}
        assert sum(not has_source and count == 0 for _, has_source, count in rows) == 3


async def test_unlabeled_test_policy_requires_exclusion_and_three_way_mode(
    client: httpx.AsyncClient,
    app,
) -> None:
    dataset_id = await _dataset(client, app)

    two_way = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(
            exclude_unlabeled_images=True,
            include_unlabeled_images_in_test=True,
        ),
    )
    missing_parent = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(
            split_mode="3way",
            ratios={"train": 0.7, "valid": 0.2, "test": 0.1},
            include_unlabeled_images_in_test=True,
        ),
    )

    assert two_way.status_code == 422
    assert missing_parent.status_code == 422


async def test_train_rejects_invalid_or_incompatible_training_arguments(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app)
    invalid = [
        {"device": 1},
        {"optimizer": "unknown"},
        {"lr0": 0},
        {"mixup": 1.1},
        {"copy_paste": 0.1},
        {"workers": -1},
        {"save_period": 0},
        {"compile": True, "multi_scale": 0.5},
    ]

    for overrides in invalid:
        response = await client.post(
            f"/api/datasets/{dataset_id}/train",
            json=_body(**overrides),
        )
        assert response.status_code == 422, overrides


async def test_train_validation_host_and_dataset_preflight_errors(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    dataset_id = await _dataset(client, app)

    monkeypatch.setattr(training, "is_container_environment", lambda: True)
    container = await client.post(
        f"/api/datasets/{dataset_id}/train", json=_body()
    )
    assert container.status_code == 503
    assert container.json()["detail"] == training.CONTAINER_DETAIL

    monkeypatch.setattr(training, "is_container_environment", lambda: False)
    monkeypatch.setattr(training.torch.cuda, "is_available", lambda: False)
    no_gpu = await client.post(f"/api/datasets/{dataset_id}/train", json=_body())
    assert no_gpu.status_code == 400
    assert no_gpu.json()["detail"] == training.GPU_DETAIL

    _host_ready(monkeypatch)
    gapped_id = await _dataset(client, app, class_ids=(0, 2))
    gapped = await client.post(f"/api/datasets/{gapped_id}/train", json=_body())
    assert gapped.status_code == 400
    assert gapped.json()["detail"] == training.GAPPED_CLASS_DETAIL

    small_id = await _dataset(client, app, count=4)
    small = await client.post(f"/api/datasets/{small_id}/train", json=_body())
    assert small.status_code == 400
    assert small.json()["detail"] == training.SMALL_DATASET_DETAIL

    monkeypatch.setattr(training, "WEIGHTS_DIR", tmp_path / "missing-weights")
    monkeypatch.setattr(training, "is_online", lambda: False)
    offline = await client.post(
        f"/api/datasets/{dataset_id}/train", json=_body()
    )
    assert offline.status_code == 400
    assert offline.json()["detail"] == training.OFFLINE_DETAIL


async def test_gapped_annotation_class_range_rejects_used_id_outside_metadata(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(
        client,
        app,
        class_ids=(0, 1),
        annotation_class_ids=(0, 1, 99),
    )

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(),
    )

    assert response.status_code == 400
    assert response.json()["detail"] == training.GAPPED_CLASS_DETAIL
    async with app.state.session_factory() as session:
        run_count = await session.scalar(
            select(func.count(TrainingRun.id)).where(
                TrainingRun.dataset_id == dataset_id
            )
        )
    assert run_count == 0


async def test_gapped_configured_gap_is_not_masked_by_annotations(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(
        client,
        app,
        class_ids=(0, 2),
        annotation_class_ids=(0, 1, 2),
    )

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(),
    )

    assert response.status_code == 400
    assert response.json()["detail"] == training.GAPPED_CLASS_DETAIL
    async with app.state.session_factory() as session:
        run_count = await session.scalar(
            select(func.count(TrainingRun.id)).where(
                TrainingRun.dataset_id == dataset_id
            )
        )
    assert run_count == 0


async def test_gapped_annotation_class_range_allows_normal_dataset(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(
        client,
        app,
        class_ids=(0, 1),
        annotation_class_ids=(0, 1),
    )

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(),
    )

    assert response.status_code == 201
    assert response.json()["warnings"] == []


async def test_existing_extracted_dataset_trains_with_dense_class_ids(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 분리 기능은 2026-12-07 없앰 — 이미 있는 분리 데이터셋(is_extracted)은 계속 학습된다.
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app, class_ids=(2,))
    async with app.state.session_factory() as session:
        await session.execute(
            update(Dataset).where(Dataset.id == dataset_id).values(is_extracted=True)
        )
        await session.commit()

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(),
    )

    assert response.status_code == 201, response.text
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, response.json()["run_id"])
        assert run is not None
        workdir = contained_storage_path(
            app.state.settings.storage_dir,
            run.out_dir,
        ) / "workdir"
    assert "0: class-2" in (workdir / "data.yaml").read_text(encoding="utf-8")
    labels = sorted((workdir / "labels").rglob("*.txt"))
    assert labels
    assert all(
        line.startswith("0 ")
        for label in labels
        for line in label.read_text(encoding="utf-8").splitlines()
    )


async def test_active_run_409_is_enforced_by_concurrent_database_inserts(
    app,
    monkeypatch: pytest.MonkeyPatch,
    auth_headers,
) -> None:
    _host_ready(monkeypatch)
    transport = httpx.ASGITransport(app=app)
    headers = auth_headers(1)
    async with (
        httpx.AsyncClient(
            transport=transport,
            base_url="http://one",
            headers=headers,
        ) as first,
        httpx.AsyncClient(
            transport=transport,
            base_url="http://two",
            headers=headers,
        ) as second,
    ):
        dataset_id = await _dataset(first, app)
        responses = await asyncio.gather(
            first.post(f"/api/datasets/{dataset_id}/train", json=_body()),
            second.post(f"/api/datasets/{dataset_id}/train", json=_body()),
        )

    assert sorted(response.status_code for response in responses) == [201, 409]
    conflict = next(response for response in responses if response.status_code == 409)
    assert conflict.json()["detail"] == training.ACTIVE_RUN_DETAIL
    async with app.state.session_factory() as session:
        runs = (
            await session.scalars(
                select(TrainingRun).where(TrainingRun.dataset_id == dataset_id)
            )
        ).all()
        assert len(runs) == 1
        assert runs[0].state == "running"


async def test_warnings_can_include_vram_and_background_together(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    monkeypatch.setattr(
        training.torch.cuda,
        "mem_get_info",
        lambda: (4 * 1024**3, 24 * 1024**3),
    )
    dataset_id = await _dataset(
        client,
        app,
        count=10,
        class_ids=(0,),
        annotated=False,
    )

    response = await client.post(
        f"/api/datasets/{dataset_id}/train", json=_body(seed=42)
    )

    assert response.status_code == 201
    warnings = response.json()["warnings"]
    assert len(warnings) == 2
    assert any("GPU 메모리" in warning for warning in warnings)
    assert any("valid" in warning and "background" in warning for warning in warnings)


async def test_worker_spawn_uses_detached_argv_and_inherited_environment(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    out_dir = tmp_path / "run with spaces"
    (out_dir / "artifacts").mkdir(parents=True)
    observed: dict[str, object] = {}

    class FakeProcess:
        pid = 8123

    def fake_popen(argv, **kwargs):
        observed["argv"] = argv
        observed.update(kwargs)
        assert not kwargs["stdout"].closed
        return FakeProcess()

    monkeypatch.setenv("WORKER_PARENT_MARKER", "preserved")
    monkeypatch.setattr(training.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(
        training,
        "read_process_identity",
        lambda pid: ProcessIdentity(
            pid=pid,
            state="S",
            started_at="88033929",
            boot_id="boot-without-newline",
        ),
    )

    spawned = training.spawn_worker(
        17,
        171,
        out_dir,
        "postgresql+asyncpg://postgres:postgres@localhost/test_db",
    )

    assert observed["argv"] == [
        sys.executable,
        "-u",
        "-m",
        "app.worker.train_worker",
        "--run-id",
        "17",
        "--workspace-id",
        "171",
    ]
    assert observed["start_new_session"] is True
    assert observed["stderr"] is subprocess.STDOUT
    assert observed["cwd"] == training.BACKEND_ROOT
    environment = observed["env"]
    assert environment["WORKER_PARENT_MARKER"] == "preserved"
    assert environment["DATABASE_URL"].endswith("/test_db")
    assert (
        environment["PYTORCH_CUDA_ALLOC_CONF"]
        == "expandable_segments:True"
    )
    assert observed["stdout"].closed
    assert (out_dir / "artifacts" / "log").is_file()
    assert spawned == training.SpawnedWorker(
        pid=8123,
        pid_started_at="88033929",
        boot_id="boot-without-newline",
    )


async def test_team_training_keeps_actor_and_workspace_distinct_through_worker_launch(
    client: httpx.AsyncClient,
    app,
    auth_headers,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_spawn = training.spawn_worker
    _host_ready(monkeypatch)
    monkeypatch.setattr(training, "spawn_worker", real_spawn)
    workspace_id, actor_id = 7_001, 1
    async with app.state.session_factory() as session:
        session.add(Workspace(
            id=workspace_id, kind="team", name="test-training-team", created_by=2,
        ))
        await session.flush()
        session.add_all([
            WorkspaceMember(workspace_id=workspace_id, user_id=2, role="owner"),
            WorkspaceMember(workspace_id=workspace_id, user_id=actor_id, role="admin"),
        ])
        await session.commit()

    headers = {"X-Workspace-Id": str(workspace_id)}
    dataset_id = await _dataset(client, app, headers=headers)
    launches = []

    def fake_popen(argv, **_kwargs):
        launches.append(argv)
        return SimpleNamespace(pid=9003)

    monkeypatch.setattr(training.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(training, "read_process_identity", lambda pid: ProcessIdentity(
        pid=pid, state="S", started_at="test-team-start", boot_id="test-team-boot",
    ))
    response = await client.post(
        f"/api/datasets/{dataset_id}/train", json=_body(batch=2), headers=headers,
    )
    assert response.status_code == 201, response.text
    run_id = response.json()["run_id"]
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        assert run.workspace_id == workspace_id
        assert run.created_by == actor_id
        assert run.workspace_id != run.created_by
        (await session.get(Workspace, workspace_id)).name = "test-training-team-renamed"
        await session.commit()
    owner = {**headers, **auth_headers(2)}
    listing = await client.get("/api/runs?group=running", headers=owner)
    assert listing.json()["items"][0]["origin_workspace"] == {"kind": "team", "name": "test-training-team"}
    assert listing.json()["items"][0]["created_by"] == actor_id
    for suffix in ("", "/status"):
        detail = await client.get(f"/api/runs/{run_id}{suffix}", headers=owner)
        assert detail.status_code == 200, detail.text
        assert detail.json()["created_by"] == actor_id
        assert (await client.get(f"/api/runs/{run_id}{suffix}")).status_code == 404
    assert launches == [[
        sys.executable, "-u", "-m", "app.worker.train_worker",
        "--run-id", str(run_id), "--workspace-id", str(workspace_id),
    ]]
    dsn = app.state.settings.database_url.replace("+asyncpg", "", 1)
    with pytest.raises(LookupError):
        await asyncio.to_thread(train_worker.load_run_config, run_id, actor_id, dsn)
    config = await asyncio.to_thread(train_worker.load_run_config, run_id, workspace_id, dsn)
    assert config.workspace_id == workspace_id


async def test_worker_spawn_happens_after_commit_and_persists_identity(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app)
    observed: dict[str, object] = {}

    def committed_spawn(
        run_id: int,
        workspace_id: int,
        out_dir: Path,
        database_url: str,
    ):
        dsn = database_url.replace("+asyncpg", "", 1)
        with psycopg.connect(dsn, connect_timeout=5) as connection:
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT state, out_dir, workspace_id FROM training_runs WHERE id=%s",
                    (run_id,),
                )
                observed["row"] = cursor.fetchone()
        observed["out_dir"] = out_dir
        return training.SpawnedWorker(
            pid=9001,
            pid_started_at="88033929",
            boot_id="boot-id",
        )

    monkeypatch.setattr(training, "spawn_worker", committed_spawn)

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(batch=2),
    )

    assert response.status_code == 201
    assert observed["row"] == (
        "running",
        storage_relative_path(
            app.state.settings.storage_dir,
            observed["out_dir"],
        ),
        1,
    )
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, response.json()["run_id"])
        assert run is not None
        assert (run.pid, run.pid_started_at, run.boot_id) == (
            9001,
            "88033929",
            "boot-id",
        )


async def test_worker_identity_write_is_owner_scoped(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app)

    def ownership_changed_spawn(
        run_id: int,
        _workspace_id: int,
        _out_dir: Path,
        database_url: str,
    ) -> training.SpawnedWorker:
        dsn = database_url.replace("+asyncpg", "", 1)
        with psycopg.connect(dsn, connect_timeout=5) as connection:
            with connection.cursor() as cursor:
                cursor.execute(
                    "UPDATE training_runs SET workspace_id=%s WHERE id=%s",
                    (2, run_id),
                )
        return training.SpawnedWorker(
            pid=9002,
            pid_started_at="88033930",
            boot_id="other-owner-boot",
        )

    monkeypatch.setattr(training, "spawn_worker", ownership_changed_spawn)

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(batch=2),
    )

    assert response.status_code == 201
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, response.json()["run_id"])
        assert run is not None
        assert run.workspace_id == 2
        assert (run.pid, run.pid_started_at, run.boot_id) == (None, None, None)


async def test_worker_spawn_failure_marks_committed_run_failed(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app)

    def fail_spawn(
        _run_id: int,
        _workspace_id: int,
        _out_dir: Path,
        _database_url: str,
    ):
        raise OSError("simulated Popen failure")

    monkeypatch.setattr(training, "spawn_worker", fail_spawn)

    response = await client.post(
        f"/api/datasets/{dataset_id}/train",
        json=_body(batch=2),
    )

    assert response.status_code == 500
    async with app.state.session_factory() as session:
        run = await session.scalar(
            select(TrainingRun).where(TrainingRun.dataset_id == dataset_id)
        )
        assert run is not None
        assert run.state == "failed"
        assert run.finished_at is not None
        assert "simulated Popen failure" in (run.error or "")


async def test_worker_spawn_identity_handles_complex_comm_and_zombie(
    tmp_path: Path,
) -> None:
    raw = "321 (sl (x) ee p) S " + " ".join(
        [str(index) for index in range(4, 22)] + ["88033929", "0"]
    )
    state, started_at = parse_proc_stat(raw)
    assert state == "S"
    assert started_at == "88033929"

    proc_root = tmp_path / "proc"
    process_dir = proc_root / "321"
    process_dir.mkdir(parents=True)
    (process_dir / "stat").write_text(raw.replace(") S ", ") Z "))
    boot_id_path = tmp_path / "boot_id"
    boot_id_path.write_text("boot-id-with-newline\n")
    assert (
        read_process_identity(
            321,
            proc_root=proc_root,
            boot_id_path=boot_id_path,
        )
        is None
    )


async def test_autobatch_floor_rejects_only_auto_batch_below_four() -> None:
    auto_callback = train_worker.make_autobatch_floor_callback(-1)
    with pytest.raises(train_worker.AutoBatchFloorError) as error:
        auto_callback(SimpleNamespace(batch_size=3))
    assert "batch 3" in str(error.value)

    explicit_callback = train_worker.make_autobatch_floor_callback(2)
    explicit_callback(SimpleNamespace(batch_size=2))


class _RecordingCursor:
    def __init__(self, observed: dict[str, object], before_execute=None) -> None:
        self.observed = observed
        self.before_execute = before_execute
        self.rowcount = 1

    def __enter__(self):
        return self

    def __exit__(self, *_args) -> None:
        return None

    def execute(self, statement, parameters=None) -> None:
        if self.before_execute is not None:
            self.before_execute()
        self.observed.setdefault("calls", []).append((statement, parameters))
        self.observed["statement"] = statement
        self.observed["parameters"] = parameters


class _RecordingConnection:
    def __init__(self, cursor: _RecordingCursor) -> None:
        self.recording_cursor = cursor

    def __enter__(self):
        return self

    def __exit__(self, *_args) -> None:
        return None

    def cursor(self) -> _RecordingCursor:
        return self.recording_cursor


async def test_epoch_callback_upserts_one_based_metrics_and_all_lr_groups(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    observed: dict[str, object] = {}
    cursor = _RecordingCursor(observed)
    connection = _RecordingConnection(cursor)
    monkeypatch.setattr(
        callbacks.psycopg,
        "connect",
        lambda *_args, **_kwargs: connection,
    )
    trainer = SimpleNamespace(
        epoch=4,
        tloss=[0.11, 0.22, 0.33],
        metrics={
            "val/box_loss": 0.4,
            "metrics/mAP50(B)": 0.77,
            "metrics/mAP50-95(B)": 0.55,
        },
        lr={"lr/pg0": 0.01, "lr/pg1": 0.02, "lr/pg2": 0.03},
        label_loss_items=lambda _loss: {
            "train/box_loss": 0.11,
            "train/cls_loss": 0.22,
            "train/dfl_loss": 0.33,
        },
    )

    callback = callbacks.make_epoch_callback(7, 71, "postgresql://test")
    callback(trainer)

    statement = str(observed["statement"])
    parameters = observed["parameters"]
    assert "ON CONFLICT (run_id, epoch) DO UPDATE" in statement
    assert "owned_run.workspace_id=%s" in statement
    assert "IS DISTINCT FROM" not in statement
    assert parameters[:7] == (7, 5, 0.11, 0.22, 0.33, 0.77, 0.55)
    assert parameters[7].obj == trainer.lr
    assert parameters[8:11] == (None, None, None)
    assert parameters[11:] == (7, 71)


async def test_epoch_callback_skips_final_eval_and_swallows_db_errors(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    calls = 0

    def fail_connect(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        raise OSError("database unavailable")

    monkeypatch.setattr(callbacks.psycopg, "connect", fail_connect)
    callback = callbacks.make_epoch_callback(8, 81, "postgresql://test")
    callback(SimpleNamespace(metrics={"metrics/mAP50(B)": 0.5}))
    assert calls == 0

    trainer = SimpleNamespace(
        epoch=0,
        tloss=[1.0, 2.0, 3.0],
        metrics={"val/box_loss": 1.0},
        lr={},
        label_loss_items=lambda _loss: {},
    )
    callback(trainer)
    assert calls == 1
    assert "epoch metric write failed" in capsys.readouterr().out


async def test_run_complete_moves_trainer_paths_before_conditional_done(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    storage_dir = tmp_path / "storage"
    out_dir = storage_dir / "training-runs" / "9"
    artifacts = out_dir / "artifacts"
    source = out_dir / "workdir" / "train"
    weights = source / "weights"
    weights.mkdir(parents=True)
    artifacts.mkdir(parents=True)
    best = weights / "best.pt"
    last = weights / "last.pt"
    csv = source / "results.csv"
    best.write_bytes(b"best")
    last.write_bytes(b"last")
    csv.write_text("epoch,metric\n1,0.5\n")
    observed: dict[str, object] = {}

    def assert_moved() -> None:
        assert (artifacts / "best.pt").read_bytes() == b"best"
        assert (artifacts / "last.pt").read_bytes() == b"last"
        assert (artifacts / "results.csv").is_file()

    cursor = _RecordingCursor(observed, before_execute=assert_moved)
    monkeypatch.setattr(
        train_worker.psycopg,
        "connect",
        lambda *_args, **_kwargs: _RecordingConnection(cursor),
    )
    trainer = SimpleNamespace(best=best, last=last, csv=csv)

    updated = train_worker.complete_run(
        9,
        91,
        "postgresql://test",
        out_dir,
        trainer,
        storage_dir=storage_dir,
    )

    assert updated is True
    calls = observed["calls"]
    assert "WHERE id=%s AND workspace_id=%s AND state='running'" in str(calls[0][0])
    artifact_bytes = (
        len(b"best")
        + len(b"last")
        + len(b"epoch,metric\n1,0.5\n")
    )
    assert calls[0][1] == (artifact_bytes, 9, 91)
    assert "INSERT INTO workspace_storage" in str(calls[1][0])
    assert calls[1][1] == (91, artifact_bytes)
    assert not best.exists()
    assert not last.exists()
    assert not csv.exists()
    assert not (out_dir / "workdir").exists()
    assert sorted(path.name for path in artifacts.iterdir()) == [
        "best.pt",
        "last.pt",
        "results.csv",
    ]


@pytest.mark.parametrize("weights", ["yolo26n.pt", "yolo26n-seg.pt"])
async def test_worker_spawn_training_uses_absolute_paths_and_exact_save_dir(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    weights: str,
) -> None:
    out_dir = tmp_path / "run output"
    (out_dir / "workdir").mkdir(parents=True)
    (out_dir / "artifacts").mkdir()
    data_yaml = out_dir / "workdir" / "data.yaml"
    data_yaml.write_text("path: /tmp\n")
    config = train_worker.RunConfig(
        run_id=10,
        workspace_id=101,
        weights=weights,
        epochs=2,
        imgsz=320,
        batch=2,
        training_args=RTX_3090_TRAINING_ARGS,
        out_dir=out_dir,
    )
    observed: dict[str, object] = {}

    class FakeYOLO:
        def __init__(self, weights_path: str, *, task: str) -> None:
            observed["weights"] = weights_path
            observed["task"] = self.task = task
            self.registered: dict[str, object] = {}

        def add_callback(self, event: str, callback) -> None:
            self.registered[event] = callback

        def train(self, **kwargs) -> None:
            observed["kwargs"] = kwargs
            save_dir = Path(kwargs["project"]) / kwargs["name"]
            weight_dir = save_dir / "weights"
            weight_dir.mkdir(parents=True)
            best = weight_dir / "best.pt"
            last = weight_dir / "last.pt"
            csv = save_dir / "results.csv"
            best.write_bytes(b"best")
            last.write_bytes(b"last")
            csv.write_text("epoch\n1\n")
            self.trainer = SimpleNamespace(best=best, last=last, csv=csv)

    monkeypatch.setattr(train_worker, "load_run_config", lambda *_args: config)
    monkeypatch.setattr(train_worker, "YOLO", FakeYOLO)
    monkeypatch.setattr(
        train_worker,
        "complete_run",
        lambda run_id, workspace_id, dsn, path, trainer: observed.setdefault(
            "completed", (run_id, workspace_id, dsn, path, trainer)
        ),
    )

    train_worker.run_training(10, 101, "postgresql://test")

    assert Path(observed["weights"]).is_absolute()
    assert Path(observed["weights"]).name == weights
    assert observed["task"] == ("segment" if weights.endswith("-seg.pt") else "detect")
    kwargs = observed["kwargs"]
    worker_training_args = {
        key: value
        for key, value in RTX_3090_TRAINING_ARGS.items()
        if key not in {
            "exclude_unlabeled_images",
            "include_unlabeled_images_in_test",
            "augment",
        }
    }
    assert kwargs == {
        "data": str(data_yaml.resolve()),
        "epochs": 2,
        "imgsz": 320,
        "batch": 2,
        **worker_training_args,
        "project": str((out_dir / "workdir").resolve()),
        "name": "train",
        "exist_ok": True,
    }
    assert "val" not in kwargs
    assert observed["completed"][:3] == (
        10,
        101,
        "postgresql://test",
    )
    assert observed["completed"][3] == out_dir


async def test_autobatch_floor_marks_run_failed_before_first_epoch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    out_dir = tmp_path / "auto floor"
    (out_dir / "workdir").mkdir(parents=True)
    (out_dir / "workdir" / "data.yaml").write_text("path: /tmp\n")
    config = train_worker.RunConfig(
        run_id=11,
        workspace_id=111,
        weights="yolo26n.pt",
        epochs=3,
        imgsz=640,
        batch=-1,
        training_args=RTX_3090_TRAINING_ARGS,
        out_dir=out_dir,
    )
    observed: dict[str, object] = {"epoch_started": False}

    class FloorYOLO:
        def __init__(self, _weights_path: str, *, task: str) -> None:
            self.task = task
            self.registered: dict[str, object] = {}

        def add_callback(self, event: str, callback) -> None:
            self.registered[event] = callback

        def train(self, **_kwargs) -> None:
            self.registered["on_pretrain_routine_end"](
                SimpleNamespace(batch_size=1)
            )
            observed["epoch_started"] = True

    monkeypatch.setattr(train_worker, "load_run_config", lambda *_args: config)
    monkeypatch.setattr(train_worker, "YOLO", FloorYOLO)
    monkeypatch.setattr(
        train_worker,
        "mark_run_failed",
        lambda run_id, workspace_id, dsn, error, **_kwargs: observed.setdefault(
            "failed", (run_id, workspace_id, dsn, error)
        ),
    )

    with pytest.raises(train_worker.AutoBatchFloorError):
        train_worker.run_training(11, 111, "postgresql://test")

    assert observed["epoch_started"] is False
    assert observed["failed"][0:3] == (11, 111, "postgresql://test")
    assert "batch 1" in observed["failed"][3]


async def _same_project_datasets(client, app, **second) -> tuple[int, int]:
    first = await _dataset(client, app, count=10)
    other = await _dataset(client, app, count=10, **second)
    async with app.state.session_factory() as session:
        project_id = (await session.get(Dataset, first)).project_id
        await session.execute(update(Dataset).where(Dataset.id == other).values(project_id=project_id))
        # 결과 보기 썸네일까지 보관되는지 보려고 썸네일 파일을 만든다.
        for image in await session.scalars(select(Image).where(Image.dataset_id.in_([first, other]))):
            contained_storage_path(app.state.settings.storage_dir, image.thumb_path).write_bytes(b"thumb")
        await session.commit()
    return first, other


async def test_training_inputs_preserve_selection_order_and_project_scope(client, app, auth_headers) -> None:
    first, other = await _same_project_datasets(client, app)
    foreign = await _dataset(client, app, count=10, headers=auth_headers(2))
    path = f"/api/datasets/{other}/training-inputs"
    response = await client.get(path, params={"extra_dataset_ids": [first]})
    assert response.status_code == 200
    body = response.json()
    assert body["label_type"] == "bbox"
    assert [row["id"] for row in body["datasets"]] == [other, first]
    assert all(set(row) == {"id", "workspace_id", "name", "image_count"} for row in body["datasets"])
    assert (await client.get(path, params={"extra_dataset_ids": [foreign]})).status_code == 404
    assert (await client.get(path, params={"extra_dataset_ids": [2**31 - 1]})).status_code == 404
    assert (await client.get(path, params={"extra_dataset_ids": list(range(1, 201))})).status_code == 422


async def test_training_several_datasets_rejects_bad_combinations(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
    auth_headers,
) -> None:
    _host_ready(monkeypatch)
    first = await _dataset(client, app, count=10)
    foreign_project = await _dataset(client, app, count=10)
    other_workspace = await _dataset(client, app, headers=auth_headers(2))
    async with app.state.session_factory() as session:
        pid = (await session.get(Dataset, foreign_project)).project_id
        (await session.get(Project, pid)).label_type = "polygon"
        await session.commit()
    url = f"/api/datasets/{first}/train"

    async def submit(extra):
        return await client.post(url, json=_body(batch=2, extra_dataset_ids=extra))

    for invalid in ([first], [0], [foreign_project, foreign_project], list(range(1000, 1200))):
        assert (await submit(invalid)).status_code == 422
    missing = await submit([2**31 - 1])
    assert missing.status_code == 404 and missing.json()["detail"] == "데이터셋을 찾을 수 없습니다."
    assert (await submit([other_workspace])).status_code == 404
    mixed = await submit([foreign_project])
    assert mixed.status_code == 400
    assert mixed.json()["detail"] == training.MIXED_LABEL_DETAIL
    inputs = f"/api/datasets/{first}/training-inputs"
    assert (await client.get(inputs, params={"extra_dataset_ids": [foreign_project]})).status_code == 400
    recommendation = f"/api/datasets/{first}/training-recommendation"
    params = {"weights": "yolo26s.pt"}
    overflow = {**params, "extra_dataset_ids": list(range(1000, 1200))}
    assert (await client.get(recommendation, params=overflow)).status_code == 422
    assert (await client.get(recommendation, params={**params, "extra_dataset_ids": [foreign_project]})).status_code == 400
    assert (await client.get(recommendation, params={**params, "extra_dataset_ids": [other_workspace]})).status_code == 404
    assert (await client.get(recommendation, params={**params, "extra_dataset_ids": [2**31 - 1]})).status_code == 404

    _, renamed = await _same_project_datasets(client, app)
    async with app.state.session_factory() as session:
        same_project = (await session.get(Dataset, renamed)).project_id
        await session.execute(update(Dataset).where(Dataset.id == first).values(project_id=same_project))
        await session.execute(update(DatasetClass).where(
            DatasetClass.dataset_id == renamed, DatasetClass.class_id == 1,
        ).values(name="another-name"))
        await session.commit()
    clash = await submit([renamed])
    assert clash.status_code == 400
    assert clash.json()["detail"] == "데이터셋마다 클래스 구성이 달라 함께 학습할 수 없습니다."
    async with app.state.session_factory() as session:
        assert await session.scalar(select(func.count(TrainingRun.id)).where(TrainingRun.dataset_id == first)) == 0


async def test_training_maps_selected_classes_only_in_the_run(client, app, monkeypatch):
    _host_ready(monkeypatch)
    monkeypatch.setattr(training, "_weight_is_available", lambda _: True)
    first = await _dataset(client, app, class_ids=(0, 1, 2), count=5)
    other = await _dataset(client, app, class_ids=(0,), count=5)
    async with app.state.session_factory() as session:
        for dataset_id, names in [(first, ["person", "ball", "player"]), (other, ["0"])]:
            pid = (await session.get(Dataset, dataset_id)).project_id
            for cid, name in enumerate(names):
                (await session.get(DatasetClass, (dataset_id, cid))).name = name
                session.add(ProjectClass(project_id=pid, class_id=cid, name=name, color="#123456"))
        # Make the retained A.player distinguishable from both A.person and B.0.
        await session.execute(update(Annotation).where(
            Annotation.image_id.in_(select(Image.id).where(Image.dataset_id == first)),
        ).values(cx=0.2 + Annotation.class_id * 0.1))
        await session.commit()

    params = {"extra_dataset_ids": [other]}
    url = f"/api/datasets/{first}"
    inputs = await client.get(f"{url}/training-inputs", params=params)
    assert inputs.status_code == 200, inputs.text
    a, b = inputs.json()["projects"]
    assert [row["name"] for row in a["classes"]] == ["person", "ball", "player"]
    assert b["classes"] == [{
        "class_id": 0, "name": "0", "color": "#123456", "image_count": 5, "annotation_count": 5,
    }]
    recipe = await client.get(f"{url}/training-recommendation", params={**params, "weights": "yolo26n.pt"})
    assert recipe.status_code == 200 and recipe.json()["total_instances"] == 20

    async def originals():
        async with app.state.session_factory() as session:
            return [
                (await session.execute(statement)).all() for statement in (
                    select(ProjectClass.project_id, ProjectClass.class_id, ProjectClass.name, ProjectClass.color)
                    .where(ProjectClass.project_id.in_([a["id"], b["id"]])).order_by(ProjectClass.project_id, ProjectClass.class_id),
                    select(DatasetClass.dataset_id, DatasetClass.class_id, DatasetClass.name)
                    .where(DatasetClass.dataset_id.in_([first, other])).order_by(DatasetClass.dataset_id, DatasetClass.class_id),
                    select(Annotation.id, Annotation.image_id, Annotation.class_id, Annotation.cx,
                           Annotation.cy, Annotation.w, Annotation.h).join(Image)
                    .where(Image.dataset_id.in_([first, other])).order_by(Annotation.id),
                )
            ]

    before = await originals()
    sources = [{"project_id": a["id"], "class_id": 2}, {"project_id": b["id"], "class_id": 0}]
    body = _body(**params, catalog_versions=inputs.json()["catalog_versions"],
                 class_map=[{"name": "player", "sources": sources}])
    response = await client.post(f"{url}/train", json=body)
    assert response.status_code == 201, response.text
    run_id = response.json()["run_id"]
    workdir = app.state.settings.storage_dir / "training-runs" / str(run_id) / "workdir"
    assert yaml.safe_load((workdir / "data.yaml").read_text())["names"] == {0: "player"}
    labels = [path.read_text() for path in (workdir / "labels").rglob("*.txt")]
    assert sorted(labels) == (
        ["0 0.400000 0.500000 0.250000 0.250000\n"] * 5
        + ["0 0.500000 0.500000 0.250000 0.250000\n"] * 5
    )
    assert await originals() == before
    summary = (await client.get("/api/runs", params={"dataset_id": first})).json()["items"][0]
    assert summary["class_names"] == ["player"] and "class_map" not in summary
    for suffix in ("", "/status"):
        detail = (await client.get(f"/api/runs/{run_id}{suffix}")).json()
        assert detail["class_names"] == ["player"]
        assert detail["class_map"] == [{"name": "player", "sources": [
            {**sources[0], "project_name": a["name"], "class_name": "player"},
            {**sources[1], "project_name": b["name"], "class_name": "0"},
        ]}]


async def test_training_uses_result_order_and_keeps_images_with_only_excluded_labels(client, app, monkeypatch):
    _host_ready(monkeypatch)
    monkeypatch.setattr(training, "_weight_is_available", lambda _: True)
    first = await _dataset(client, app, class_ids=(0, 1, 2))
    other = await _dataset(client, app, class_ids=(0,), label_source_count=0)
    async with app.state.session_factory() as session:
        pid = (await session.get(Dataset, first)).project_id
    params = {"extra_dataset_ids": [other]}
    inputs = await client.get(f"/api/datasets/{first}/training-inputs", params=params)
    body = _body(**params, catalog_versions=inputs.json()["catalog_versions"], exclude_unlabeled_images=True, class_map=[
        {"name": "선수", "sources": [{"project_id": pid, "class_id": 2}]},
        {"name": "사람", "sources": [{"project_id": pid, "class_id": 0}]},
    ])
    response = await client.post(f"/api/datasets/{first}/train", json=body)
    assert response.status_code == 201, response.text
    workdir = app.state.settings.storage_dir / "training-runs" / str(response.json()["run_id"]) / "workdir"
    assert yaml.safe_load((workdir / "data.yaml").read_text())["names"] == {0: "선수", 1: "사람"}
    labels = [[int(line.split()[0]) for line in path.read_text().splitlines()]
              for path in (workdir / "labels").rglob("*.txt")]
    assert sorted(labels) == [[]] * 10 + [[1, 0]] * 10
    assert len(list((workdir / "images").rglob("*.jpg"))) == 20


async def test_training_class_map_validation_and_default_by_name(client, app, monkeypatch):
    _host_ready(monkeypatch)
    monkeypatch.setattr(training, "_weight_is_available", lambda _: True)
    first = await _dataset(client, app, class_ids=(0, 1))
    other = await _dataset(client, app, class_ids=(0,))
    async with app.state.session_factory() as session:
        pid = (await session.get(Dataset, first)).project_id
        other_pid = (await session.get(Dataset, other)).project_id
        (await session.get(DatasetClass, (other, 0))).name = "class-1"
        await session.commit()
    first_source = {"project_id": pid, "class_id": 0}
    second_source = {"project_id": other_pid, "class_id": 0}
    target = {"name": "one", "sources": [first_source]}
    url = f"/api/datasets/{first}/train"
    inputs = await client.get(f"/api/datasets/{first}/training-inputs", params={"extra_dataset_ids": [other]})
    versions = inputs.json()["catalog_versions"]
    for invalid in (
        [], [{**target, "name": " "}], [{**target, "sources": []}],
        [target, {"name": " one ", "sources": [second_source]}],
        [target, {**target, "name": "two"}],
        [{**target, "sources": [{**first_source, "project_id": 2**31 - 1}]}],
        [{**target, "sources": [{**second_source, "class_id": 1}]}],
    ):
        rejected = await client.post(url, json=_body(extra_dataset_ids=[other], catalog_versions=versions, class_map=invalid))
        assert rejected.status_code in (400, 422), rejected.text
    response = await client.post(url, json=_body(extra_dataset_ids=[other]))
    assert response.status_code == 201, response.text
    run_id = response.json()["run_id"]
    detail = (await client.get(f"/api/runs/{run_id}")).json()
    assert detail["class_names"] == ["class-0", "class-1"]
    assert [len(row["sources"]) for row in detail["class_map"]] == [1, 2]
    labels = app.state.settings.storage_dir / "training-runs" / str(run_id) / "workdir" / "labels"
    assert sum(path.read_text().startswith("1 ") for path in labels.rglob("*.txt")) == 10


async def test_deleting_primary_project_preserves_cross_project_run(client, app, monkeypatch):
    _host_ready(monkeypatch)
    monkeypatch.setattr(training, "_weight_is_available", lambda _: True)
    first = await _dataset(client, app)
    other = await _dataset(client, app)
    response = await client.post(f"/api/datasets/{first}/train", json=_body(extra_dataset_ids=[other]))
    assert response.status_code == 201, response.text
    run_id = response.json()["run_id"]
    async with app.state.session_factory() as session:
        primary = (await session.get(Dataset, first)).project_id
        secondary = (await session.get(Dataset, other)).project_id
        run = await session.get(TrainingRun, run_id)
        run.state = "canceling"
        await session.commit()
    blocked = await client.delete(f"/api/projects/{secondary}?confirm=true")
    assert blocked.status_code == 409 and blocked.json()["detail"]["code"] == "project-active-runs"
    async with app.state.session_factory() as session:
        (await session.get(TrainingRun, run_id)).state = "canceled"
        await session.commit()
    deleted = await client.delete(f"/api/projects/{primary}?confirm=true")
    assert deleted.status_code == 204, deleted.text
    detail = await client.get(f"/api/runs/{run_id}")
    assert detail.status_code == 200 and detail.json()["dataset_id"] is None
    assert (app.state.settings.storage_dir / "training-runs" / str(run_id) / "workdir" / "data.yaml").is_file()


async def test_training_rejects_stale_class_numbers_after_extra_project_reorder(client, app, monkeypatch):
    _host_ready(monkeypatch)
    monkeypatch.setattr(training, "_weight_is_available", lambda _: True)
    first = await _dataset(client, app)
    other = await _dataset(client, app)
    async with app.state.session_factory() as session:
        pid = (await session.get(Dataset, other)).project_id
        session.add_all(ProjectClass(project_id=pid, class_id=cid, name=f"class-{cid}", color="#123456")
                        for cid in (0, 1))
        await session.commit()
    url = f"/api/datasets/{first}"
    params = {"extra_dataset_ids": [other]}
    inputs = (await client.get(f"{url}/training-inputs", params=params)).json()
    versions = inputs["catalog_versions"]
    assert set(versions) == {str(first), str(other)}
    body = _body(**params, class_map=[
        {"name": "class-0", "sources": [{"project_id": pid, "class_id": 0}]},
    ])
    for missing in (None, {str(first): versions[str(first)]}):
        assert (await client.post(f"{url}/train", json={**body, "catalog_versions": missing})).status_code == 409

    project = (await client.get(f"/api/projects/{pid}")).json()
    reordered = await client.put(f"/api/projects/{pid}/classes", json={
        "expected_updated_at": project["updated_at"],
        "classes": list(reversed(project["classes"])),
    })
    assert reordered.status_code == 200, reordered.text
    stale = await client.post(f"{url}/train", json={**body, "catalog_versions": versions})
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "class_catalog_changed"
    assert "다시 불러오세요" in stale.json()["detail"]["message"]
    refreshed = (await client.get(f"{url}/training-inputs", params=params)).json()
    assert refreshed["projects"][1]["classes"][0]["name"] == "class-1"
    body["class_map"][0]["sources"][0]["class_id"] = 1
    updated = await client.post(f"{url}/train", json={**body, "catalog_versions": refreshed["catalog_versions"]})
    assert updated.status_code == 201, updated.text


@pytest.mark.parametrize("ending", ["done", "failed", "canceled"])
async def test_training_several_datasets_stays_behind_the_scenes(
    client: httpx.AsyncClient,
    app,
    monkeypatch: pytest.MonkeyPatch,
    ending: str,
) -> None:
    """(나) 학습용 데이터는 어떤 목록에도 없고 끝나면 치워진다. (다) 결과 보기 이미지는 학습 기록에 남는다."""
    from app.services.cancel import cancel_training_run
    from app.services.quota import get_bytes_used

    _host_ready(monkeypatch)
    first, other = await _same_project_datasets(client, app)
    storage_dir = app.state.settings.storage_dir

    async def visible() -> tuple:
        async with app.state.session_factory() as session:
            rows = await session.scalar(select(func.count(Dataset.id)))
            project_id = (await session.get(Dataset, first)).project_id
        project = (await client.get(f"/api/projects/{project_id}")).json()
        listing = (await client.get("/api/datasets")).json()
        return rows, project["dataset_count"], sorted(row["id"] for row in project["datasets"]), listing["total"]

    before = await visible()
    assert before[1:3] == (2, sorted([first, other]))
    recommended = await client.get(
        f"/api/datasets/{first}/training-recommendation",
        params={"weights": "yolo26s.pt", "extra_dataset_ids": [other]},
    )
    assert recommended.status_code == 200
    assert (recommended.json()["total_images"], recommended.json()["labeled_images"]) == (20, 20)
    assert recommended.json()["total_instances"] == 40

    response = await client.post(
        f"/api/datasets/{first}/train",
        json=_body(batch=2, extra_dataset_ids=[other]),
    )
    assert response.status_code == 201, response.text
    run_id = response.json()["run_id"]
    assert await visible() == before

    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        first_name = (await session.get(Dataset, first)).name
        assert run.dataset_id == first and run.dataset_name == f"{first_name} 외 1개"
        members = (await session.execute(
            select(RunImage, Image).join(Image, Image.id == RunImage.image_id).where(RunImage.run_id == run_id)
        )).all()
        assert sorted(image.dataset_id for _, image in members) == sorted([first] * 10 + [other] * 10)
        valid = {row.id: image for row, image in members if row.split == "valid"}
        run.pid = 999_999_999  # no such process: failure and cancel only clean up
        await session.commit()
    out_dir = storage_dir / "training-runs" / str(run_id)
    workdir_archive = out_dir / "workdir" / "inference-images"
    assert sorted(path.name for path in workdir_archive.iterdir()) == sorted(
        name for run_image_id in valid for name in (str(run_image_id), f"{run_image_id}.thumb")
    )
    for run_image_id, image in valid.items():
        assert os.path.samefile(workdir_archive / str(run_image_id), storage_dir / image.file_path)
    assert len(list((out_dir / "workdir" / "images").rglob("*.jpg"))) == 20

    # 학습 중에는 함께 고른 데이터셋 어느 것도 지울 수 없다.
    for dataset_id in (first, other):
        assert (await client.delete(f"/api/datasets/{dataset_id}")).status_code == 409

    artifacts = out_dir / "artifacts"
    kept_archive = artifacts / "inference-images"
    (artifacts / "log").write_bytes(b"training log")
    weights = out_dir / "workdir" / "train" / "weights"
    weights.mkdir(parents=True)
    for name in ("epoch0.pt", "epoch25.pt"):
        (weights / name).write_bytes(b"checkpoint")
    if ending == "done":
        for path in (weights / "best.pt", weights / "last.pt", weights.parent / "results.csv"):
            path.write_bytes(b"trained")
        trainer = SimpleNamespace(best=weights / "best.pt", last=weights / "last.pt", csv=weights.parent / "results.csv")
        assert await asyncio.to_thread(
            train_worker.complete_run, run_id, 1,
            app.state.settings.database_url.replace("+asyncpg", "", 1), out_dir, trainer, storage_dir=storage_dir,
        )
    elif ending == "failed":
        async with app.state.session_factory() as session:
            assert await training.mark_training_failed(
                session, run_id, "test failure", workspace_id=1, storage_dir=storage_dir,
            )
    else:
        await cancel_training_run(app.state.session_factory, run_id, 1, storage_dir=storage_dir)

    # 끝나면 학습용 데이터(workdir)는 남지 않는다.
    assert not (out_dir / "workdir").exists()
    assert (artifacts / "log").read_bytes() == b"training log"
    checkpoints = {path.name for path in artifacts.glob("epoch*.pt")}
    assert checkpoints == (set() if ending == "done" else {"epoch0.pt", "epoch25.pt"})
    assert await visible() == before
    listing = f"/api/runs/{run_id}/inference-images"
    if ending != "done":
        assert not kept_archive.exists()
        assert (await client.get(listing)).status_code == 409
        return

    archived_bytes = sum(path.stat().st_size for path in kept_archive.iterdir())
    assert len(list(kept_archive.iterdir())) == 2 * len(valid) and archived_bytes > 0
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        assert run.state == "done" and run.artifact_bytes == archived_bytes + 3 * len(b"trained") + len(b"training log")
        assert await get_bytes_used(session, 1) == run.artifact_bytes

    # 원본 데이터셋을 모두 지워도 테스트 이미지 결과 보기가 된다.
    for dataset_id in (first, other):
        assert (await client.delete(f"/api/datasets/{dataset_id}")).status_code == 204
    observed: list[Path] = []

    def fake_render(_model_path: Path, image_path: Path, _imgsz: int) -> bytes:
        observed.append(image_path)
        return b"rendered-png"

    monkeypatch.setattr("app.routers.runs.render_prediction_file", fake_render)
    page = (await client.get(listing)).json()
    assert page["total"] == len(valid)
    assert [(item["id"], item["image_id"]) for item in page["items"]] == [(key, None) for key in sorted(valid)]
    shown = page["items"][0]["id"]
    rendered = await client.post(f"{listing}/{shown}")
    assert rendered.status_code == 200 and observed == [kept_archive / str(shown)]
    assert (kept_archive / str(shown)).read_bytes().startswith(b"image-")
    thumb = await client.get(f"{listing}/{shown}/thumb")
    assert thumb.status_code == 200 and thumb.content == b"thumb"
    assert (await client.get(f"/api/runs/{run_id}/artifacts/inference-images")).status_code == 404

    # 학습 기록을 지우면 보관 이미지와 그 용량도 함께 사라진다.
    assert (await client.delete(f"/api/runs/{run_id}?confirm=true")).status_code == 204
    assert not out_dir.exists()
    async with app.state.session_factory() as session:
        assert await get_bytes_used(session, 1) == 0


@pytest.mark.parametrize("change_catalog", [False, True])
async def test_run_materialization_releases_dataset_and_publishes_only_a_valid_snapshot(
    client, app, monkeypatch, change_catalog,
):
    _host_ready(monkeypatch)
    monkeypatch.setattr(training, "_weight_is_available", lambda _: True)
    dataset_id = await _dataset(client, app)
    loop = asyncio.get_running_loop()
    building = asyncio.Event()
    resume = threading.Event()
    build = training.build_run_directory

    def paused_build(*args, **kwargs):
        loop.call_soon_threadsafe(building.set)
        assert resume.wait(10)
        return build(*args, **kwargs)

    monkeypatch.setattr(training, "build_run_directory", paused_build)
    pending = asyncio.create_task(client.post(f"/api/datasets/{dataset_id}/train", json=_body()))
    try:
        await asyncio.wait_for(building.wait(), timeout=10)
        async with app.state.session_factory() as other:
            await other.execute(select(Dataset.id).where(
                Dataset.id == dataset_id,
            ).with_for_update(nowait=True))
            if change_catalog:
                await other.execute(update(DatasetClass).where(
                    DatasetClass.dataset_id == dataset_id, DatasetClass.class_id == 0,
                ).values(name="renamed"))
            else:
                await other.execute(update(Annotation).where(
                    Annotation.image_id.in_(select(Image.id).where(Image.dataset_id == dataset_id)),
                ).values(cx=0.25))
            await other.commit()
    finally:
        resume.set()
        response = await pending

    root = app.state.settings.storage_dir / "training-runs"
    if change_catalog:
        assert response.status_code == 409
        assert response.json()["detail"] == training.SNAPSHOT_CHANGED_DETAIL
        assert not any(root.iterdir())
        async with app.state.session_factory() as other:
            assert await other.scalar(select(TrainingRun.id).where(TrainingRun.dataset_id == dataset_id)) is None
    else:
        assert response.status_code == 201
        workdir = root / str(response.json()["run_id"]) / "workdir"
        labels = list((workdir / "labels").rglob("*.txt"))
        assert len(labels) == 10
        assert all(float(label.read_text().split()[1]) == 0.5 for label in labels)


async def test_recommendation_uses_mapped_labels_per_dataset_and_goal(client, app):
    main = await _dataset(client, app, count=30, class_ids=(0, 1))
    other = await _dataset(client, app, count=2, class_ids=(0,))
    async with app.state.session_factory() as session:
        await session.execute(update(Image).where(Image.dataset_id.in_([main, other])).values(
            width=1920, height=1080, training_group_key="sequence:camera",
        ))
        await session.execute(update(Annotation).where(
            Annotation.image_id.in_(select(Image.id).where(Image.dataset_id == other))
        ).values(w=0.015, h=0.3))
        await session.commit()

    url = f"/api/datasets/{main}"
    params = {"extra_dataset_ids": [other], "weights": "yolo26s.pt"}
    inputs = (await client.get(f"{url}/training-inputs", params=params)).json()
    a, b = inputs["projects"]
    sources = [{"project_id": a["id"], "class_id": i} for i in (0, 1)]
    sources.append({"project_id": b["id"], "class_id": 0})
    selection = {"class_map": [{"name": "all", "sources": sources}], "catalog_versions": inputs["catalog_versions"]}

    async def recommend(goal="balanced", **changes):
        return await client.post(f"{url}/training-recommendation", params={**params, "goal": goal},
                                 json={**selection, **changes})

    # Two narrow boxes in a small source still matter after all three inputs merge.
    balanced = (await recommend()).json()
    assert balanced["total_instances"] == 62
    assert balanced["train_images"] == 22
    assert balanced["imgsz"] == 1280
    assert balanced["effective_lr0"] == 0.002
    assert "묶음" in balanced["recommended_weights_reason"]
    fast = (await recommend("fast")).json()
    accurate = (await recommend("accuracy")).json()
    assert fast["imgsz"] <= 768 and fast["epochs"] < balanced["epochs"] < accurate["epochs"]
    assert fast["recommended_weights"] == "yolo26n.pt"
    assert accurate["recommended_weights"] == "yolo26m.pt"
    # Excluded classes leave their images in the dataset as background.
    filtered = (await recommend(class_map=[{"name": "one", "sources": sources[:1]}])).json()
    assert (filtered["imgsz"], filtered["total_instances"], filtered["total_images"]) == (640, 30, 32)
    assert (await recommend("unknown")).status_code == 422
    assert (await recommend(catalog_versions={})).status_code == 409
    assert (await recommend(class_map=[{"name": "x", "sources": sources * 2}])).status_code == 400
    assert (await recommend(class_map=[{"name": "x", "sources": [{"project_id": a["id"], "class_id": 99}]}])).status_code == 400


async def _finished_run(client, app, dataset_id: int, *, weights="yolo26s.pt", imgsz=768, top=0.5):
    # The real submission path records the class map, label revisions and split. Only GPU work is mocked.
    response = await client.post(f"/api/datasets/{dataset_id}/train", json=_body(
        weights=weights, imgsz=imgsz, epochs=100, seed=1, patience=40, mosaic=0.6,
    ))
    assert response.status_code == 201, response.text
    run_id = response.json()["run_id"]
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        run.state = "done"
        session.add_all(
            RunMetric(run_id=run_id, epoch=epoch, map50=0.9, map5095=top - abs(epoch - 40) * 0.01)
            for epoch in range(1, 81)
        )
        await session.commit()
    return run_id


async def test_recommendation_starts_from_comparable_history(client, app, monkeypatch):
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app)
    url = f"/api/datasets/{dataset_id}/training-recommendation"
    params = {"weights": "yolo26s.pt", "seed": 1, "train_ratio": 0.8, "valid_ratio": 0.2}
    first = (await client.get(url, params=params)).json()
    assert first["based_on_run_id"] is None
    assert (first["imgsz"], first["epochs"], first["patience"]) == (640, 250, 50)
    assert first["object_px_p10"] == pytest.approx(138.6, abs=0.1)
    assert (first["effective_optimizer"], first["effective_lr0"]) == ("AdamW", 0.001667)
    assert first["recommended_weights"] == "yolo26s.pt"

    weaker = await _finished_run(client, app, dataset_id, imgsz=640)
    best = await _finished_run(client, app, dataset_id)
    body = (await client.get(url, params=params)).json()
    assert weaker < best and body["based_on_run_id"] == best
    assert (body["imgsz"], body["batch"]) == (768, -1)
    assert (body["epochs"], body["patience"], body["mosaic"]) == (50, 10, 0.6)
    assert body["reasons"][0].startswith(f"지난 학습 #{best}(mAP50-95 0.500, imgsz 768)")
    medium = await _finished_run(client, app, dataset_id, weights="yolo26m.pt", imgsz=640, top=0.7)
    body = (await client.get(url, params=params)).json()
    assert body["recommended_weights"] == "yolo26m.pt"
    assert f"#{medium}" in body["recommended_weights_reason"]
    assert body["based_on_run_id"] == best
    chosen = (await client.get(url, params={**params, "weights": "yolo26m.pt"})).json()
    assert (chosen["based_on_run_id"], chosen["imgsz"], chosen["batch"]) == (medium, 640, -1)
    # Keep enough patience to survive the observed gap between records at epochs 15 and 40.
    async with app.state.session_factory() as session:
        await session.execute(update(RunMetric).where(
            RunMetric.run_id == medium, RunMetric.epoch.between(16, 39),
        ).values(map5095=0.2))
        await session.commit()
    plateau = (await client.get(url, params={**params, "weights": "yolo26m.pt"})).json()
    assert plateau["patience"] == 26
    # Matching seeds alone are insufficient if actual membership differs.
    async with app.state.session_factory() as session:
        await session.execute(update(RunImage).where(
            RunImage.run_id == medium, RunImage.split == "train",
        ).values(split="test"))
        await session.commit()
    assert (await client.get(url, params=params)).json()["based_on_run_id"] is None


async def test_recommendation_ignores_incompatible_runs(client, app, monkeypatch):
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app)
    base = f"/api/datasets/{dataset_id}"
    url = f"{base}/training-recommendation"
    params = {"weights": "yolo26s.pt", "seed": 1, "train_ratio": 0.8, "valid_ratio": 0.2}
    run_id = await _finished_run(client, app, dataset_id)
    inputs = (await client.get(f"{base}/training-inputs")).json()
    versions = inputs["catalog_versions"]
    assert (await client.post(url, params=params, json={"catalog_versions": versions})).json()["based_on_run_id"] == run_id
    for changes in ({"seed": 2}, {"weights": "yolo26n.pt"}, {"train_ratio": 0.7, "valid_ratio": 0.3},
                    {"exclude_unlabeled_images": True}, {"multi_scale": 0.5}):
        assert (await client.get(url, params={**params, **changes})).json()["based_on_run_id"] is None
    assert (await client.get(url, params={"weights": "yolo26s.pt", "train_ratio": 0.8})).json()["based_on_run_id"] is None

    # Same names, different label mapping.
    swapped = [{"name": f"class-{i}", "sources": [{"project_id": inputs["project_id"], "class_id": 1 - i}]}
               for i in (0, 1)]
    result = await client.post(url, params=params, json={"catalog_versions": versions, "class_map": swapped})
    assert result.json()["based_on_run_id"] is None
    async with app.state.session_factory() as session:
        await session.execute(update(Image).where(Image.dataset_id == dataset_id).values(version=Image.version + 1))
        await session.commit()
    assert (await client.get(url, params=params)).json()["based_on_run_id"] is None


async def test_tiny_actual_train_split_uses_explicit_batch(client, app, monkeypatch):
    _host_ready(monkeypatch)
    dataset_id = await _dataset(client, app, count=4)
    response = await client.post(f"/api/datasets/{dataset_id}/train", json=_body(
        batch=-1, ratios={"train": 0.5, "valid": 0.5},
    ))
    assert response.status_code == 201
    assert any("batch" in warning for warning in response.json()["warnings"])
    async with app.state.session_factory() as session:
        assert (await session.get(TrainingRun, response.json()["run_id"])).batch == 2

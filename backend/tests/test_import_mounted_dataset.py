from __future__ import annotations

from pathlib import Path

import pytest
from PIL import Image
from sqlalchemy import select

from app.models import Dataset, UploadJob
from scripts.import_mounted_dataset import build_mounted_items, import_mounted_dataset
from tests.conftest import TEST_DATABASE_URL


def test_build_mounted_items_keeps_pairs_and_external_class_metadata(
    tmp_path: Path,
) -> None:
    source = tmp_path / "yolo_dataset"
    image = source / "images" / "train" / "frame.jpg"
    label = source / "labels" / "train" / "frame.txt"
    cache = source / "labels" / "train.cache"
    metadata = tmp_path / "forklift.yaml"
    image.parent.mkdir(parents=True)
    label.parent.mkdir(parents=True)
    image.write_bytes(b"\xff\xd8\xfftest")
    label.write_text("0 0.5 0.5 0.2 0.2\n", encoding="utf-8")
    cache.write_bytes(b"cache")
    metadata.write_text("names:\n  0: forklift\n", encoding="utf-8")

    items = build_mounted_items(
        source,
        metadata,
        ("jpg", "png"),
    )

    assert [(item.rel_path, item.kind) for item in items] == [
        ("forklift.yaml", "classfile"),
        ("images/train/frame.jpg", "image"),
        ("labels/train/frame.txt", "label"),
    ]


def test_build_mounted_items_rejects_metadata_inside_dataset_tree(
    tmp_path: Path,
) -> None:
    source = tmp_path / "yolo_dataset"
    source.mkdir()
    metadata = source / "data.yaml"
    metadata.write_text("names: [forklift]\n", encoding="utf-8")

    items = build_mounted_items(source, metadata, ("jpg",))

    assert [(item.rel_path, item.kind) for item in items] == [
        ("data.yaml", "classfile"),
    ]


@pytest.mark.asyncio
async def test_mounted_import_refuses_an_unconfirmed_upload(client, app, tmp_path):
    name = "test-mounted-draft"
    project = await client.post("/api/projects", json={"name": "test-mounted-project"})
    project_id = project.json()["id"]
    response = await client.post("/api/datasets", json={
        "name": name, "project_id": project_id, "upload_draft": True, "await_commit": True,
    })
    assert response.status_code == 201, response.text
    dataset_id = response.json()["id"]
    source = tmp_path / "source"
    source.mkdir()
    Image.new("RGB", (4, 4)).save(source / "frame.jpg")
    metadata = source / "data.yaml"
    metadata.write_text("names: [cat]\n")
    with pytest.raises(ValueError, match=f"'{name}' already exists as id {dataset_id}"):
        await import_mounted_dataset(app.state.settings, database_url=TEST_DATABASE_URL, source=source,
                                     metadata=metadata, workspace_id=1, project_id=project_id, name=name)
    async with app.state.session_factory() as session:
        row = await session.get(Dataset, dataset_id)
        assert row.name == name and row.status == "pending" and row.is_placeholder and row.created_by == 1
        assert await session.scalar(select(UploadJob.id).where(UploadJob.dataset_id == dataset_id)) is None

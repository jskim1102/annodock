from __future__ import annotations

from uuid import uuid4

import pytest
from sqlalchemy import select

from app.models import Annotation, Image, ImportIssue, Project, UploadJob
from app.services.annotations_ir import polygon_bounds
from app.services.classify import looks_like_yolo_label
from app.services.ingest import ingest_collected
from app.services.labels import parse_yolo_label
from tests.factories import image_with_media
from tests.test_ingest import collected, make_jpeg


pytestmark = pytest.mark.asyncio
POINTS = [0.1, 0.2, 0.9, 0.3, 0.4, 0.8]
POLYGON_LINE = "0 0.100000 0.200000 0.900000 0.300000 0.400000 0.800000\n"
BOX_LINE = "0 0.5 0.5 0.2 0.2\n"
DEGENERATE_POINTS = [
    [0.2, 0.2, 0.2, 0.2, 0.2, 0.2],  # same point
    [0.2, 0.2, 0.8, 0.8, 0.2, 0.2],  # only two distinct points
    [0.2, 0.2, 0.2, 0.5, 0.2, 0.8],  # zero width
    [0.2, 0.2, 0.5, 0.2, 0.8, 0.2],  # zero height
    [0.1, 0.1, 0.5, 0.5, 0.9, 0.9],  # diagonal line, positive bounds
    [0.1, 0.1, 0.5, 0.5, 0.9, 0.90000000000001],  # effectively zero area
]


async def project(client, label_type=None):
    payload = {"name": f"test-type-{uuid4().hex}", "classes": [{"name": "object", "color": "#EF4444"}]}
    if label_type is not None:
        payload["label_type"] = label_type
    result = await client.post("/api/projects", json=payload)
    assert result.status_code == 201, result.text
    return result.json()


async def dataset(client, label_type):
    parent = await project(client, label_type)
    result = await client.post("/api/datasets", json={"name": f"test-shapes-{uuid4().hex}", "project_id": parent["id"]})
    assert result.status_code == 201, result.text
    return parent, result.json()


async def image_fixture(client, app, label_type):
    parent, data = await dataset(client, label_type)
    async with app.state.session_factory() as session:
        image = image_with_media(workspace_id=1, dataset_id=data["id"], stem="shape", filename="shape.jpg",
                                 rel_path="shape.jpg", width=100, height=100, file_path="shape.jpg", thumb_path="shape-thumb.jpg")
        session.add(image)
        await session.commit()
        image_id = image.id
    return parent, data, image_id


async def save(client, image_id, boxes, **overrides):
    current = (await client.get(f"/api/images/{image_id}/annotations")).json()
    body = {"expected_version": current["version"], "expected_catalog_version": current["catalog_version"], "boxes": boxes, **overrides}
    return await client.put(f"/api/images/{image_id}/annotations", json=body)


async def test_project_type_default_explicit_list_and_immutable(client):
    bbox = await project(client)
    polygon = await project(client, "polygon")
    assert bbox["label_type"] == "bbox"
    assert polygon["label_type"] == "polygon"
    detail = await client.get(f"/api/projects/{polygon['id']}")
    assert detail.json()["label_type"] == "polygon"
    listed = (await client.get("/api/projects")).json()["items"]
    assert next(row for row in listed if row["id"] == polygon["id"])["label_type"] == "polygon"
    rename = await client.patch(f"/api/projects/{polygon['id']}", json={"name": polygon["name"], "label_type": "bbox"})
    assert rename.status_code == 422
    bad = await client.post("/api/projects", json={"name": f"test-bad-{uuid4().hex}", "label_type": "mixed"})
    assert bad.status_code == 422


async def test_polygon_save_derives_bounds_preserves_points_and_conflict(client, app):
    _, _, image_id = await image_fixture(client, app, "polygon")
    initial = (await client.get(f"/api/images/{image_id}/annotations")).json()
    result = await save(client, image_id, [{"class_id": 0, "points": POINTS, "cx": 99, "cy": -1, "w": 0, "h": 0}])
    assert result.status_code == 200, result.text
    row = result.json()["boxes"][0]
    assert row["points"] == POINTS
    assert [row[k] for k in ("cx", "cy", "w", "h")] == pytest.approx([0.5, 0.5, 0.8, 0.6])
    reread = (await client.get(f"/api/images/{image_id}/annotations")).json()
    assert reread["boxes"] == result.json()["boxes"]
    conflict = await save(client, image_id, [], expected_version=initial["version"])
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["current"]["boxes"][0]["points"] == POINTS
    async with app.state.session_factory() as session:
        stored = await session.scalar(select(Annotation).where(Annotation.image_id == image_id))
        assert stored.serialized_bytes == len(POLYGON_LINE.encode())


@pytest.mark.parametrize("points", [None, [], [0, 0, 1, 1], [0, 0, 1, 0, 1, 1, 0], [-0.1, 0, 1, 0, 1, 1], [0, 0, 1.1, 0, 1, 1], [0, 0, "nan", 0, 1, 1], [0, 0, "inf", 0, 1, 1], *DEGENERATE_POINTS])
async def test_polygon_invalid_points_rejected_without_mutation(client, app, points):
    _, _, image_id = await image_fixture(client, app, "polygon")
    result = await save(client, image_id, [{"class_id": 0, "cx": 0.5, "cy": 0.5, "w": 0.5, "h": 0.5, "points": points}])
    assert result.status_code == 422, result.text
    assert (await client.get(f"/api/images/{image_id}/annotations")).json()["boxes"] == []


async def test_bbox_rejects_points_and_keeps_legacy_payload(client, app):
    _, _, image_id = await image_fixture(client, app, "bbox")
    box = {"class_id": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}
    assert (await save(client, image_id, [{**box, "points": POINTS}])).status_code == 422
    result = await save(client, image_id, [box])
    assert result.status_code == 200, result.text
    assert result.json()["boxes"][0].get("points") is None


async def test_polygon_classifier_parser_and_file_level_mismatch(tmp_path):
    path = tmp_path / "shapes.txt"
    path.write_text(POLYGON_LINE)
    assert looks_like_yolo_label(path)
    parsed = parse_yolo_label(path, {0: "object"}, label_type="polygon")
    assert not parsed.issues
    assert list(parsed.boxes[0].points) == POINTS
    path.write_text(POLYGON_LINE + BOX_LINE)
    parsed = parse_yolo_label(path, {0: "object"}, "labels/shapes.txt", label_type="polygon")
    assert parsed.boxes == []
    issue = next(i for i in parsed.issues if i.kind == "label_type_mismatch")
    assert issue.path == "labels/shapes.txt"
    assert "polygon" in issue.detail


async def test_bbox_project_reads_polygon_lines_as_their_enclosing_boxes(tmp_path):
    """박스 프로젝트는 다각형을 거부하지 않고 감싸는 박스로 받는다 (2026-12-07 사용자)."""
    path = tmp_path / "shapes.txt"
    path.write_text(BOX_LINE + POLYGON_LINE * 2)
    parsed = parse_yolo_label(path, {0: "object"}, "labels/shapes.txt", label_type="bbox")
    assert not parsed.issues
    assert [box.points for box in parsed.boxes] == [None, None, None]
    assert [(box.cx, box.cy, box.w, box.h) for box in parsed.boxes[1:]] == [pytest.approx(polygon_bounds(POINTS))] * 2
    assert (parsed.boxes[0].cx, parsed.boxes[0].w) == (0.5, 0.2)


async def test_mismatch_stops_at_first_wrong_line_and_discards_earlier_shapes(tmp_path):
    good, wrong = POLYGON_LINE, BOX_LINE
    path = tmp_path / "mixed.txt"
    path.write_text(good + wrong * 3 + "invalid line\n" + good)
    parsed = parse_yolo_label(path, {0: "object"}, "labels/mixed.txt", label_type="polygon")
    assert parsed.boxes == []
    assert len(parsed.issues) == 1
    assert parsed.issues[0].kind == "label_type_mismatch"
    assert parsed.issues[0].path == "labels/mixed.txt"
    assert parsed.issues[0].detail.startswith("2행:")


async def test_upload_reports_degenerate_lines_and_preserves_valid_polygons(client, app, tmp_path):
    _, data = await dataset(client, "polygon")
    async with app.state.session_factory() as session:
        job = UploadJob(dataset_id=data["id"], kind="file", state="queued", phase="uploading", total=0, processed=0, failed=0)
        session.add(job)
        await session.commit()
        job_id = job.id
    jpg = tmp_path / "shapes.jpg"
    make_jpeg(jpg, (200, 50, 20))
    txt = tmp_path / "shapes.txt"
    invalid = ["0 " + " ".join(map(str, points)) + "\n" for points in DEGENERATE_POINTS]
    txt.write_text(POLYGON_LINE + "".join(invalid) + POLYGON_LINE)
    classes = tmp_path / "classes.txt"
    classes.write_text("object\n")
    await ingest_collected(app.state.settings, app.state.session_factory, job_id, [
        collected(jpg, "images/shapes.jpg", "image"), collected(txt, "labels/shapes.txt", "label"),
        collected(classes, "classes.txt", "classfile"),
    ])
    response = await client.get(f"/api/datasets/{data['id']}/issues")
    assert response.status_code == 200, response.text
    issues = response.json()["items"]
    assert len(issues) == len(DEGENERATE_POINTS)
    assert all(issue["kind"] == "broken_label" and issue["path"] == "labels/shapes.txt" for issue in issues)
    for line_number, issue in enumerate(issues, start=2):
        assert issue["detail"].startswith(f"{line_number}행:")
    async with app.state.session_factory() as session:
        rows = (await session.scalars(select(Annotation).join(Image).where(Image.dataset_id == data["id"]))).all()
        assert len(rows) == 2
        assert all(row.points == POINTS for row in rows)


@pytest.mark.parametrize("label_type", ["bbox", "polygon"])
async def test_upload_rejects_mismatched_file_and_continues_others(client, app, tmp_path, label_type):
    _, data = await dataset(client, label_type)
    async with app.state.session_factory() as session:
        job = UploadJob(dataset_id=data["id"], kind="file", state="queued", phase="uploading", total=0, processed=0, failed=0)
        session.add(job)
        await session.commit()
        job_id = job.id
    items = []
    for name, content in (("good", POLYGON_LINE if label_type == "polygon" else BOX_LINE), ("mixed", POLYGON_LINE + BOX_LINE)):
        jpg = tmp_path / f"{name}.jpg"
        make_jpeg(jpg, (200, 50, 20))
        txt = tmp_path / f"{name}.txt"
        txt.write_text(content)
        items.extend([collected(jpg, f"images/{name}.jpg", "image"), collected(txt, f"labels/{name}.txt", "label")])
    await ingest_collected(app.state.settings, app.state.session_factory, job_id, items)
    async with app.state.session_factory() as session:
        images = (await session.scalars(select(Image).where(Image.dataset_id == data["id"]).order_by(Image.stem))).all()
        issues = (await session.scalars(select(ImportIssue).where(ImportIssue.job_id == job_id))).all()
        if label_type == "bbox":
            # 박스 프로젝트는 다각형 줄을 감싸는 박스로 받는다 — 섞인 파일도 거부하지 않는다.
            assert [i.box_count for i in images] == [1, 2]
            assert not [i for i in issues if i.kind == "label_type_mismatch"]
            stored = (await session.scalars(select(Annotation).where(Annotation.image_id == images[1].id).order_by(Annotation.id))).all()
            assert [row.points for row in stored] == [None, None]
            assert (stored[0].cx, stored[0].cy, stored[0].w, stored[0].h) == pytest.approx(polygon_bounds(POINTS))
            return
        assert [i.box_count for i in images] == [1, 0]
        assert images[1].label_status == "unlabeled"
        assert any(i.kind == "label_type_mismatch" and i.path.endswith("mixed.txt") for i in issues)
        annotation = await session.scalar(select(Annotation).where(Annotation.image_id == images[0].id))
        assert annotation.points == POINTS
    response = await client.get(f"/api/datasets/{data['id']}/issues")
    assert response.status_code == 200, response.text
    mismatches = [issue for issue in response.json()["items"] if issue["kind"] == "label_type_mismatch"]
    assert len(mismatches) == 1
    assert mismatches[0]["path"] == "labels/mixed.txt"
    assert "라벨 파일 전체를 제외했습니다." in mismatches[0]["detail"]


async def test_project_merge_rejects_mixed_types_before_changes(client, app):
    projects = [await project(client, kind) for kind in ("bbox", "polygon")]
    result = await client.post("/api/projects/merge", json={
        "name": f"test-merged-{uuid4().hex}",
        "projects": [{"project_id": p["id"], "expected_updated_at": p["updated_at"]} for p in projects],
        "classes": [{"name": "object", "color": "#EF4444", "sources": [{"project_id": p["id"], "class_id": 0} for p in projects]}],
    })
    assert result.status_code == 409, result.text
    assert "유형" in result.json()["detail"]
    async with app.state.session_factory() as session:
        assert all([await session.get(Project, p["id"]) for p in projects])


async def test_polygon_dataset_merge_extract_split_and_project_merge_preserve_points(client, app):
    from app.services.split import load_dataset_images
    from tests.test_dataset_merge import create_ready_dataset

    parents = [await project(client, "polygon") for _ in range(2)]
    sources = []
    for i, parent in enumerate(parents):
        source = await create_ready_dataset(client, app, project_id=parent["id"], suffix=f"polygon-{i}",
                                            classes={0: "object"}, annotation_class_id=0, content=b"image")
        async with app.state.session_factory() as session:
            image_id = await session.scalar(select(Image.id).where(Image.dataset_id == source))
        result = await save(client, image_id, [{"class_id": 0, "points": POINTS}])
        assert result.status_code == 200, result.text
        sources.append(source)
    fresh = [(await client.get(f"/api/projects/{parent['id']}")).json() for parent in parents]
    merged_project = await client.post("/api/projects/merge", json={
        "name": f"test-polygons-{uuid4().hex}",
        "projects": [{"project_id": p["id"], "expected_updated_at": p["updated_at"]} for p in fresh],
        "classes": [{"name": "object", "color": "#EF4444", "sources": [{"project_id": p["id"], "class_id": 0} for p in fresh]}],
    })
    assert merged_project.status_code == 201, merged_project.text
    assert merged_project.json()["label_type"] == "polygon"
    for endpoint, extra in (("merge", {"purpose": "train"}), ("extract", {"class_ids": [0]})):
        result = await client.post(f"/api/datasets/{endpoint}", json={"name": f"test-{endpoint}-{uuid4().hex}", "dataset_ids": sources, **extra})
        assert result.status_code == 201, result.text
        async with app.state.session_factory() as session:
            snapshots = await load_dataset_images(session, result.json()["id"], app.state.settings.storage_dir)
            assert len(snapshots) == 2
            assert all(tuple(POINTS) == image.annotations[0].points for image in snapshots)
            rows = (await session.scalars(select(Annotation).join(Image).where(Image.dataset_id == result.json()["id"]))).all()
            assert all(row.points == POINTS and row.serialized_bytes == len(POLYGON_LINE.encode()) for row in rows)


async def test_polygon_catalog_remap_updates_serialized_class_bytes_without_changing_points(client, app):
    from tests.test_dataset_merge import create_ready_dataset
    classes = [{"name": f"class-{index}", "color": "#EF4444"} for index in range(11)]
    result = await client.post("/api/projects", json={"name": f"test-many-classes-{uuid4().hex}", "label_type": "polygon", "classes": classes})
    assert result.status_code == 201, result.text
    parent = result.json()
    source = await create_ready_dataset(client, app, project_id=parent["id"], suffix="polygon-remap",
                                        classes={i: row["name"] for i, row in enumerate(classes)}, annotation_class_id=10, content=b"image")
    async with app.state.session_factory() as session:
        image_id = await session.scalar(select(Image.id).where(Image.dataset_id == source))
    assert (await save(client, image_id, [{"class_id": 10, "points": POINTS}])).status_code == 200
    fresh = (await client.get(f"/api/projects/{parent['id']}")).json()
    reordered = [fresh["classes"][10], *fresh["classes"][:10]]
    response = await client.put(f"/api/projects/{parent['id']}/classes", json={"expected_updated_at": fresh["updated_at"], "classes": reordered})
    assert response.status_code == 200, response.text
    async with app.state.session_factory() as session:
        row = await session.scalar(select(Annotation).where(Annotation.image_id == image_id))
        assert row.class_id == 0 and row.points == POINTS
        assert row.serialized_bytes == len(POLYGON_LINE.encode())


async def test_migration_roundtrip_preserves_existing_bbox(client, app, tmp_path):
    import asyncio
    import os
    from pathlib import Path
    from alembic import command
    from alembic.config import Config
    from sqlalchemy import text
    from sqlalchemy.engine import make_url
    from tests.test_annotations import create_image_with_annotation

    assert make_url(os.environ["DATABASE_URL"]).database == "annodock_test"
    _, image_id, _ = await create_image_with_annotation(client, app, tmp_path)
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    async with app.state.session_factory() as session:
        # Never remove polygon data that another test/user left in this database.
        assert not await session.scalar(select(Project.id).where(Project.label_type != "bbox").limit(1))
        before = (await session.execute(text("SELECT id, class_id, cx, cy, w, h, serialized_bytes FROM annotations WHERE image_id=:id"), {"id": image_id})).all()
    try:
        await asyncio.to_thread(command.downgrade, config, "0023_dataset_catalog_version")
        async with app.state.session_factory() as session:
            assert (await session.execute(text("SELECT id, class_id, cx, cy, w, h, serialized_bytes FROM annotations WHERE image_id=:id"), {"id": image_id})).all() == before
        await asyncio.to_thread(command.upgrade, config, "head")
        async with app.state.session_factory() as session:
            assert set((await session.scalars(select(Project.label_type))).all()) == {"bbox"}
            assert (await session.execute(text("SELECT id, class_id, cx, cy, w, h, serialized_bytes FROM annotations WHERE image_id=:id"), {"id": image_id})).all() == before
            assert (await session.scalar(select(Annotation).where(Annotation.image_id == image_id))).points is None
    finally:
        await asyncio.to_thread(command.upgrade, config, "head")

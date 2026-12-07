from __future__ import annotations

import io
import json
import zipfile

import pytest
from PIL import Image as PillowImage
from sqlalchemy import select

from app.models import Annotation, Image, UploadJob
from app.services.ingest import run_upload_batch_job
from tests.test_project_label_type import dataset

pytestmark = pytest.mark.asyncio
POLYGON = [[10, 5], [90, 10], [40, 40]]
NORMALIZED = [.1, .1, .9, .2, .4, .8]


def labelme(kind):
    return json.dumps({"imagePath": "stale.jpg", "imageWidth": 100, "imageHeight": 50,
                       "shapes": [{"label": "object", "shape_type": kind,
                                   "points": POLYGON if kind == "polygon" else [[90, 40], [10, 5]]}]}).encode()


def coco(polygon=True):
    row = {"id": 1, "image_id": 1, "category_id": 7, "bbox": [10, 5, 80, 35]}
    if polygon:
        row["segmentation"] = [[coordinate for point in POLYGON for coordinate in point]]
    return json.dumps({"images": [{"id": 1, "file_name": "frame.jpg", "width": 100, "height": 50}],
                       "categories": [{"id": 7, "name": "object"}], "annotations": [row]}).encode()


def coco_polygon_only():
    document = json.loads(coco())
    del document["annotations"][0]["bbox"]
    return json.dumps(document).encode()


async def start_upload(client, app, label_type, labels):
    """Upload through the real API and run the job once; it may pause for a decision."""
    _, data = await dataset(client, label_type)
    source = io.BytesIO()
    PillowImage.new("RGB", (100, 50), (40, 90, 180)).save(source, format="JPEG")
    files = {"frame.jpg": source.getvalue(), **labels}
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as zipped:
        for name, content in files.items(): zipped.writestr(name, content)
    content = archive.getvalue()
    created = await client.post(f"/api/datasets/{data['id']}/uploads", json={
        "filename": "synthetic.zip", "size": len(content), "chunk_size": len(content), "kind": "zip",
        "file_count": len(files), "expected_extracted_size": sum(map(len, files.values())),
    })
    assert created.status_code == 201, created.text
    upload_id = created.json()["upload_id"]
    assert (await client.put(f"/api/uploads/{upload_id}/chunks/0", content=content)).status_code == 204
    completed = await client.post(f"/api/uploads/{upload_id}/complete")
    assert completed.status_code == 202, completed.text
    job_id = completed.json()["job_id"]
    await run_upload_batch_job(app.state.settings, app.state.session_factory, job_id, [upload_id])
    return data, job_id, upload_id


async def upload(client, app, label_type, labels, polygon="convert"):
    data, job_id, upload_id = await start_upload(client, app, label_type, labels)
    plan = (await client.get(f"/api/jobs/{job_id}")).json().get("class_resolution")
    if plan is not None:
        # 박스 프로젝트에 다각형이 올라오면 박스로 바꿀지 먼저 묻는다 (2026-12-07 사용자)
        assert label_type == "bbox" and not plan["conflicts"]
        answered = await client.post(f"/api/jobs/{job_id}/class-resolution", json={
            "revision": plan["revision"],
            "resolutions": [{"key": plan["polygon_conversion"]["key"], "action": polygon}],
        })
        assert answered.status_code == 202, answered.text
        await run_upload_batch_job(app.state.settings, app.state.session_factory, job_id, [upload_id])
    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, job_id)
        assert job.state == "done", job.error
        images = (await session.scalars(select(Image).where(Image.dataset_id == data['id']))).all()
        boxes = (await session.scalars(select(Annotation).join(Image).where(Image.dataset_id == data['id']))).all()
    response = await client.get(f"/api/datasets/{data['id']}/issues")
    assert response.status_code == 200, response.text
    return images, boxes, response.json()["items"]


@pytest.mark.parametrize(("label_type", "labels"), [
    ("polygon", {"frame.json": labelme("polygon")}),
    ("polygon", {"coco.json": coco()}),
    ("bbox", {"frame.json": labelme("rectangle")}),
    ("bbox", {"coco.json": coco()}),
    # 박스 프로젝트는 다각형을 감싸는 박스로 받는다 (2026-12-07 사용자)
    ("bbox", {"frame.json": labelme("polygon")}),
    ("bbox", {"coco.json": coco_polygon_only()}),
    ("bbox", {"frame.txt": b"0 0.1 0.1 0.9 0.2 0.4 0.8\n", "classes.txt": b"object\n"}),
])
async def test_actual_upload_api_stores_normalized_geometry(client, app, label_type, labels):
    images, boxes, issues = await upload(client, app, label_type, labels)
    assert len(images) == len(boxes) == 1
    assert images[0].has_label_source and images[0].label_status == "labeled"
    assert [boxes[0].cx, boxes[0].cy, boxes[0].w, boxes[0].h] == pytest.approx([.5, .45, .8, .7], abs=1e-6)
    if label_type == "polygon": assert boxes[0].points == pytest.approx(NORMALIZED, abs=1e-6)
    else: assert boxes[0].points is None
    assert not issues


POLYGON_UPLOADS = [
    {"frame.json": labelme("polygon")},
    {"coco.json": coco_polygon_only()},
    {"frame.txt": b"0 0.1 0.1 0.9 0.2 0.4 0.8\n", "classes.txt": b"object\n"},
]


@pytest.mark.parametrize("labels", POLYGON_UPLOADS)
async def test_bbox_project_asks_before_converting_polygons(client, app, labels):
    """박스 프로젝트에 다각형이 올라오면 샘플과 함께 박스로 바꿀지 묻고, 답하기 전에는 아무것도 쓰지 않는다 (2026-12-07 사용자)."""
    data, job_id, _ = await start_upload(client, app, "bbox", labels)
    job = (await client.get(f"/api/jobs/{job_id}")).json()
    assert job["state"] == "awaiting_class_resolution"
    assert job["class_resolution"]["conflicts"] == []
    polygon = job["class_resolution"]["polygon_conversion"]
    assert set(polygon) == {"key", "objects", "files", "sample"}
    assert (polygon["key"], polygon["objects"], polygon["files"]) == ("polygon_conversion", 1, 1)
    sample = polygon["sample"]
    assert sample["image_path"] == "frame.jpg" and sample["has_image"] is True
    assert len(sample["objects"]) == 1 and len(sample["objects"][0]) == 1
    assert sample["objects"][0][0] == pytest.approx(NORMALIZED, abs=1e-5)

    preview = await client.get(f"/api/jobs/{job_id}/polygon-sample")
    assert preview.status_code == 200, preview.text
    assert preview.headers["content-type"] == "image/jpeg"
    assert PillowImage.open(io.BytesIO(preview.content)).size == (100, 50)
    async with app.state.session_factory() as session:
        assert not (await session.scalars(select(Image).where(Image.dataset_id == data["id"]))).all()


@pytest.mark.parametrize("labels", POLYGON_UPLOADS)
async def test_declined_conversion_excludes_polygon_labels_and_keeps_image(client, app, labels):
    images, boxes, issues = await upload(client, app, "bbox", labels, polygon="skip")
    assert len(images) == 1 and not boxes
    mismatch = [row for row in issues if row["kind"] == "label_type_mismatch"]
    assert len(mismatch) == 1 and "박스로 변환하지 않음" in mismatch[0]["detail"]


async def test_polygon_preview_is_gone_once_the_upload_finishes(client, app):
    data, job_id, upload_id = await start_upload(client, app, "bbox", POLYGON_UPLOADS[0])
    plan = (await client.get(f"/api/jobs/{job_id}")).json()["class_resolution"]
    assert (await client.post(f"/api/jobs/{job_id}/class-resolution", json={
        "revision": plan["revision"],
        "resolutions": [{"key": "polygon_conversion", "action": "convert"}],
    })).status_code == 202
    # 답한 뒤(대기 상태가 아님)와 끝난 뒤에는 미리보기를 주지 않는다
    assert (await client.get(f"/api/jobs/{job_id}/polygon-sample")).status_code == 404
    await run_upload_batch_job(app.state.settings, app.state.session_factory, job_id, [upload_id])
    assert (await client.get(f"/api/jobs/{job_id}")).json()["state"] == "done"
    assert (await client.get(f"/api/jobs/{job_id}/polygon-sample")).status_code == 404
    assert (await client.get("/api/jobs/999999999/polygon-sample")).status_code == 404


@pytest.mark.parametrize("labels", [
    {"frame.json": labelme("rectangle")},
    {"coco.json": coco()},
    {"frame.txt": b"0 0.5 0.5 0.2 0.2\n", "classes.txt": b"object\n"},
])
async def test_bbox_labels_in_a_bbox_project_never_ask(client, app, labels):
    data, job_id, _ = await start_upload(client, app, "bbox", labels)
    job = (await client.get(f"/api/jobs/{job_id}")).json()
    assert job["state"] == "done" and "class_resolution" not in job


@pytest.mark.parametrize(("label_type", "labels"), [
    ("polygon", {"frame.json": labelme("rectangle")}),
    ("polygon", {"coco.json": coco(False)}),
    ("polygon", {"frame.xml": b'<annotation><filename>frame.jpg</filename><size><width>100</width><height>50</height></size><object><name>object</name><bndbox><xmin>10</xmin><ymin>5</ymin><xmax>90</xmax><ymax>40</ymax></bndbox></object></annotation>'}),
])
async def test_actual_upload_type_mismatch_is_one_issue_and_keeps_image(client, app, label_type, labels):
    images, boxes, issues = await upload(client, app, label_type, labels)
    assert len(images) == 1 and not boxes
    assert not images[0].has_label_source
    mismatch = [row for row in issues if row['kind'] == 'label_type_mismatch']
    assert len(mismatch) == 1


@pytest.mark.parametrize("winner", ["yolo", "coco", "voc"])
async def test_labelme_loses_to_existing_formats_with_notice(client, app, winner):
    labels = {"frame.json": labelme("rectangle")}
    if winner == "yolo":
        labels.update({"frame.txt": b"0 0.5 0.5 0.2 0.2\n", "classes.txt": b"object\n"})
    elif winner == "coco": labels["coco.json"] = coco()
    else:
        labels["frame.xml"] = b'<annotation><filename>frame.jpg</filename><size><width>100</width><height>50</height></size><object><name>object</name><bndbox><xmin>10</xmin><ymin>5</ymin><xmax>30</xmax><ymax>15</ymax></bndbox></object></annotation>'
    _, boxes, issues = await upload(client, app, "bbox", labels)
    assert len(boxes) == 1
    assert boxes[0].w == pytest.approx(.8 if winner == 'coco' else .2)
    displaced = [i for i in issues if i['kind'] == 'ignored_file' and i['path'].endswith('frame.json')]
    assert len(displaced) == 1 and f'{winner.upper()} 라벨을 우선 적용' in displaced[0]['detail']
    assert 'LABELME' in displaced[0]['detail']


@pytest.mark.parametrize("fallback_name", ["a.json", "z.json"])
async def test_actual_upload_reserves_same_stem_before_any_fallback(client, app, fallback_name):
    fallback = json.loads(labelme("polygon"))
    fallback["imagePath"] = "frame.jpg"
    fallback["shapes"][0]["points"] = [[60, 20], [95, 20], [75, 47.5]]
    images, boxes, issues = await upload(client, app, "polygon", {
        fallback_name: json.dumps(fallback).encode(), "frame.json": labelme("polygon"),
    })
    assert len(images) == len(boxes) == 1
    assert boxes[0].points == pytest.approx(NORMALIZED, abs=1e-6)
    assert [(row["kind"], row["path"]) for row in issues] == [("label_without_image", fallback_name)]


@pytest.mark.parametrize("missing", [True, False])
@pytest.mark.parametrize("label_type", ["bbox", "polygon"])
async def test_actual_upload_defaults_missing_or_null_shape_type(client, app, missing, label_type):
    payload = json.loads(labelme("polygon"))
    if missing:
        del payload["shapes"][0]["shape_type"]
    else:
        payload["shapes"][0]["shape_type"] = None
    images, boxes, issues = await upload(client, app, label_type, {"frame.json": json.dumps(payload).encode()})
    assert len(images) == 1
    if label_type == "polygon":
        assert len(boxes) == 1
        assert boxes[0].points == pytest.approx(NORMALIZED, abs=1e-6)
        assert not issues
    else:
        assert len(boxes) == 1 and boxes[0].points is None
        assert [boxes[0].cx, boxes[0].cy, boxes[0].w, boxes[0].h] == pytest.approx([.5, .45, .8, .7], abs=1e-6)
        assert not issues

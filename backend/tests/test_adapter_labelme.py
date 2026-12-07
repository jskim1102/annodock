from __future__ import annotations

import json
import weakref
from pathlib import Path, PurePosixPath

import pytest
from PIL import Image as PillowImage

from app.services.adapter_labelme import adapt_labelme
from app.services import adapter_labelme
from app.services.collect import CollectedFile, collect_directory

pytestmark = pytest.mark.asyncio
POLYGON = [[10, 5], [90, 10], [40, 40]]


def shape(kind="polygon", points=None, label="object"):
    return {"shape_type": kind, "points": POLYGON if points is None else points, "label": label}


def image(root, name="frame.jpg"):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    PillowImage.new("RGB", (100, 50), (20, 40, 60)).save(path)
    return path


def document(root, shapes, name="frame.json", **overrides):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"shapes": shapes, "imagePath": "stale.jpg", "imageWidth": 100,
                                "imageHeight": 50, "imageData": "deliberately not base64", **overrides}))
    return path


async def adapt(root, paths=None, label_type="polygon", **options):
    return await adapt_labelme(collect_directory(root, ("jpg", "png")),
                               labelme_paths=paths or {"frame.json"}, label_type=label_type, **options)


async def test_same_stem_wins_over_stale_reference_and_uses_actual_size(tmp_path):
    image(tmp_path); image(tmp_path, "stale.jpg")
    document(tmp_path, [shape(label=" object ")], imageWidth=200, imageHeight=100)
    result = await adapt(tmp_path)
    assert result.source_by_image == {"frame.jpg": "frame.json"}
    assert result.ir.images[0].boxes[0].points == pytest.approx([.1, .1, .9, .2, .4, .8])
    assert [(c.class_id, c.name) for c in result.ir.classes] == [(0, "object")]
    assert len(result.issues) == 1 and "실제 이미지 크기를 사용했습니다." in result.issues[0].detail


@pytest.mark.parametrize(("reference", "target", "matched"), [
    ("..\\images\\frame.jpg", "images/frame.jpg", True),
    ("photo.jpg", "labels/photo.jpg", True),
    ("photo.jpg", "elsewhere/photo.jpg", False),
    ("../../photo.jpg", "photo.jpg", False),
    ("/photo.jpg", "photo.jpg", False),
    ("C:\\photo.jpg", "photo.jpg", False),
])
async def test_reference_is_exact_relative_and_stays_in_upload_root(tmp_path, reference, target, matched):
    image(tmp_path, target)
    document(tmp_path, [shape()], name="labels/annotation.json", imagePath=reference)
    result = await adapt(tmp_path, {"labels/annotation.json"})
    assert bool(result.ir.images) == matched
    if not matched:
        assert [issue.kind for issue in result.issues] == ["label_without_image"]


async def test_repeated_basenames_match_only_the_same_folder(tmp_path):
    for folder in ("train", "valid"):
        image(tmp_path, f"{folder}/frame.jpg")
        document(tmp_path, [shape()], name=f"{folder}/frame.json")
    result = await adapt(tmp_path, {"train/frame.json", "valid/frame.json"})
    assert result.source_by_image == {"train/frame.jpg": "train/frame.json", "valid/frame.jpg": "valid/frame.json"}
    assert not result.issues


async def test_mixed_shape_types_reject_entire_file_once(tmp_path):
    image(tmp_path)
    document(tmp_path, [shape(), shape("rectangle", [[10, 5], [20, 15]]), shape()])
    result = await adapt(tmp_path, label_type="polygon")
    assert not result.ir.images and not result.ir.classes
    assert [issue.kind for issue in result.issues] == ["label_type_mismatch"]
    assert "라벨 파일 전체를 제외했습니다." in result.issues[0].detail


async def test_bbox_project_reads_polygons_as_their_enclosing_boxes(tmp_path):
    """박스 프로젝트는 다각형을 거부하지 않고 감싸는 박스로 받는다 (2026-12-07 사용자)."""
    image(tmp_path)
    document(tmp_path, [shape(), shape("rectangle", [[10, 5], [20, 15]])])
    result = await adapt(tmp_path, label_type="bbox")
    assert not result.issues
    polygon, rectangle = result.ir.images[0].boxes
    assert polygon.points is None and rectangle.points is None
    assert (polygon.cx, polygon.cy, polygon.w, polygon.h) == pytest.approx((.5, .45, .8, .7))
    assert (rectangle.cx, rectangle.cy, rectangle.w, rectangle.h) == pytest.approx((.15, .2, .1, .2))


async def test_bbox_project_can_decline_polygon_conversion(tmp_path):
    """변환하지 않기로 하면 다각형이 든 LabelMe 파일 전체를 빼고, 무엇이 다각형이었는지는 그대로 알려 준다 (2026-12-07 사용자)."""
    image(tmp_path)
    image(tmp_path, "boxes.jpg")
    document(tmp_path, [shape(), shape("rectangle", [[10, 5], [20, 15]])])
    document(tmp_path, [shape("rectangle", [[10, 5], [20, 15]], label="crate")], name="boxes.json")

    both = {"frame.json", "boxes.json"}
    converted = await adapt(tmp_path, both, label_type="bbox")
    assert converted.polygon_counts == {"frame.json": 1}
    assert converted.polygon_samples == {"frame.jpg": ((pytest.approx((.1, .1, .9, .2, .4, .8)),),)}

    declined = await adapt(tmp_path, both, label_type="bbox", convert_polygons=False)
    assert declined.polygon_counts == converted.polygon_counts
    assert [item.rel_path for item in declined.ir.images] == ["boxes.jpg"]
    assert [row.name for row in declined.ir.classes] == ["crate"]
    assert declined.source_by_image == {"boxes.jpg": "boxes.json"}
    assert [(issue.kind, issue.path) for issue in declined.issues] == [("label_type_mismatch", "frame.json")]
    assert "박스로 변환하지 않음" in declined.issues[0].detail


async def test_rectangle_extrema_and_boundary_clamping(tmp_path):
    image(tmp_path)
    document(tmp_path, [shape("rectangle", [[101, 50.5], [-1, -.005]])])
    result = await adapt(tmp_path, label_type="bbox")
    box = result.ir.images[0].boxes[0]
    assert (box.cx, box.cy, box.w, box.h, box.points) == (.5, .5, 1, 1, None)
    assert not result.issues


async def test_unsupported_shapes_are_counted_once_and_valid_polygon_survives(tmp_path):
    image(tmp_path)
    kinds = ["circle", "line", "linestrip", "point", "mask", "circle"]
    document(tmp_path, [shape(kind) for kind in kinds] + [shape()])
    result = await adapt(tmp_path)
    assert len(result.ir.images[0].boxes) == 1
    assert len(result.issues) == 1 and result.issues[0].kind == "broken_label"
    assert "6" in result.issues[0].detail
    assert all(kind in result.issues[0].detail for kind in kinds)


@pytest.mark.parametrize("bad", [shape(points=[[0, 0], [1, 1]]),
    shape(points=[[1, 1], [2, 2], [3, 3]]), shape(points=[[-1.01, 0], [10, 0], [10, 20]]),
    shape(points=[[0, 0], [101.01, 0], [10, 20]]), shape(points=[[0, 0], [10, 51.01], [10, 20]]),
    shape(points=[[0, 0], [float("nan"), 5], [10, 20]]), shape(points=[[0, 0, 1], [10, 5], [10, 20]]),
    shape(label="  "), shape(label=None), None])
async def test_bad_shapes_report_and_preserve_valid_shapes(tmp_path, bad):
    image(tmp_path); document(tmp_path, [bad, shape()])
    result = await adapt(tmp_path)
    assert len(result.ir.images[0].boxes) == 1
    assert any(issue.kind == "broken_label" for issue in result.issues)


async def test_polygon_tolerates_one_pixel_but_zero_size_rectangle_is_skipped(tmp_path):
    image(tmp_path); document(tmp_path, [shape(points=[[-.005, -1], [101, 0], [50, 51]])])
    result = await adapt(tmp_path)
    assert result.ir.images[0].boxes[0].points == (0, 0, 1, 0, .5, 1)
    document(tmp_path, [shape("rectangle", [[1, 1], [1, 20]])])
    result = await adapt(tmp_path, label_type="bbox")
    assert result.ir.images[0].boxes == ()
    assert result.issues[0].kind == "broken_label"


@pytest.mark.parametrize("missing", [True, False])
@pytest.mark.parametrize("label_type", ["bbox", "polygon"])
async def test_missing_or_null_shape_type_defaults_to_polygon(tmp_path, missing, label_type):
    entry = shape(None)
    if missing:
        del entry["shape_type"]
    image(tmp_path)
    document(tmp_path, [entry])
    result = await adapt(tmp_path, label_type=label_type)
    if label_type == "polygon":
        assert result.ir.images[0].boxes[0].points == pytest.approx([.1, .1, .9, .2, .4, .8])
        assert not result.issues
    else:
        box = result.ir.images[0].boxes[0]
        assert box.points is None and (box.cx, box.cy, box.w, box.h) == pytest.approx((.5, .45, .8, .7))
        assert not result.issues


@pytest.mark.parametrize("kind", ["", False, 0])
async def test_other_falsey_shape_types_remain_unsupported(tmp_path, kind):
    image(tmp_path)
    document(tmp_path, [shape(kind), shape()])
    result = await adapt(tmp_path)
    assert len(result.ir.images[0].boxes) == 1
    assert len(result.issues) == 1
    assert "지원하지 않는 LabelMe 도형 1개" in result.issues[0].detail


@pytest.mark.parametrize("reference", ["frame.jpg", "frame.png", "missing.jpg"])
async def test_ambiguous_stem_requires_exact_reference(tmp_path, reference):
    image(tmp_path)
    image(tmp_path, "frame.png")
    document(tmp_path, [shape()], imagePath=reference)
    result = await adapt(tmp_path)
    if reference == "missing.jpg":
        assert not result.ir.images
        assert [issue.kind for issue in result.issues] == ["label_without_image"]
    else:
        assert result.source_by_image == {reference: "frame.json"}
        assert not result.issues


async def test_two_fallback_documents_keep_first_sorted_winner(tmp_path):
    image(tmp_path)
    for name in ("z.json", "a.json"):
        document(tmp_path, [shape()], name=name, imagePath="frame.jpg")
    result = await adapt(tmp_path, {"a.json", "z.json"})
    assert result.source_by_image == {"frame.jpg": "a.json"}
    assert [(issue.kind, issue.path) for issue in result.issues] == [("ignored_file", "z.json")]


@pytest.mark.parametrize("fallback_name", ["a.json", "z.json"])
async def test_rejected_same_stem_owner_still_prevents_fallback_theft(tmp_path, fallback_name):
    image(tmp_path)
    document(tmp_path, [shape("rectangle", [[10, 5], [20, 15]])])
    document(tmp_path, [shape()], name=fallback_name, imagePath="frame.jpg")
    result = await adapt(tmp_path, {"frame.json", fallback_name})
    assert not result.ir.images
    assert {(issue.kind, issue.path) for issue in result.issues} == {
        ("label_type_mismatch", "frame.json"), ("label_without_image", fallback_name),
    }


@pytest.mark.parametrize("same_stem", [True, False])
async def test_matching_path_work_is_linear(monkeypatch, same_stem):
    count = 80
    constructions = 0

    def counted_path(*args):
        nonlocal constructions
        constructions += 1
        return PurePosixPath(*args)

    async def load(path):
        number = path.stem.removeprefix("label-")
        return {"shapes": [], "imageWidth": 100, "imageHeight": 50, "imagePath": f"{number}.jpg"}

    async def dimensions(images):
        return {item.rel_path: (100, 50) for item in images}, {}

    items = []
    documents = set()
    for index in range(count):
        name = f"{index:06d}"
        doc = f"set/{'' if same_stem else 'label-'}{name}.json"
        items.extend([
            CollectedFile(rel_path=f"set/{name}.jpg", abs_path=Path("/nonexistent"), kind="image", split=None),
            CollectedFile(rel_path=doc, abs_path=Path(doc), kind="label", split=None),
        ])
        documents.add(doc)
    monkeypatch.setattr(adapter_labelme, "PurePosixPath", counted_path)
    monkeypatch.setattr(adapter_labelme, "load_json_document", load)
    monkeypatch.setattr(adapter_labelme, "load_decoded_dimensions", dimensions)
    result = await adapt_labelme(items, labelme_paths=documents, label_type="polygon")
    assert len(result.ir.images) == count and not result.issues
    assert constructions <= count * 4


async def test_unused_payload_is_released_before_next_document(monkeypatch):
    class EmbeddedData:
        pass

    references = []

    async def load(path):
        assert all(reference() is None for reference in references)
        embedded = EmbeddedData()
        references.append(weakref.ref(embedded))
        return {"shapes": [shape()], "imageWidth": 100, "imageHeight": 50,
                "imagePath": path.with_suffix(".jpg").name,
                "imageData": embedded, "unused_metadata": {"value": embedded}}

    async def dimensions(images):
        assert all(reference() is None for reference in references)
        return {item.rel_path: (100, 50) for item in images}, {}

    items = [CollectedFile(rel_path=f"{index}.{extension}", abs_path=Path(f"{index}.{extension}"),
                           kind="image" if extension == "jpg" else "label", split=None)
             for index in range(3) for extension in ("jpg", "json")]
    monkeypatch.setattr(adapter_labelme, "load_json_document", load)
    monkeypatch.setattr(adapter_labelme, "load_decoded_dimensions", dimensions)
    result = await adapt_labelme(items, labelme_paths={f"{index}.json" for index in range(3)}, label_type="polygon")
    assert len(result.ir.images) == 3
    assert all(len(image.boxes) == 1 for image in result.ir.images)
    assert not result.issues

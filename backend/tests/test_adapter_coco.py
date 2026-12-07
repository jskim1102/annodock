from __future__ import annotations

import json
from pathlib import Path

import pytest
from PIL import Image as PillowImage

from app.services.adapter_coco import adapt_coco
from app.services.collect import CollectedFile, collect_directory
from app.services.format_detect import detect_file_format


pytestmark = pytest.mark.asyncio


def collected(
    path: Path,
    rel_path: str,
    kind: str,
) -> CollectedFile:
    return CollectedFile(
        rel_path=rel_path,
        abs_path=path,
        kind=kind,  # type: ignore[arg-type]
        split=None,
    )


async def test_coco_adapter_uses_decoded_dimensions_and_reports_skips(
    tmp_path: Path,
) -> None:
    image = tmp_path / "frame.jpg"
    PillowImage.new("RGB", (100, 50), (30, 60, 90)).save(image, "JPEG")
    document = tmp_path / "renamed.json"
    document.write_text(
        json.dumps(
            {
                "images": [
                    {
                        "id": 10,
                        "file_name": "frame.jpg",
                        "width": 200,
                        "height": 100,
                    }
                ],
                "categories": [
                    {"id": 7, "name": "forklift"},
                    {"id": 1, "name": "person"},
                ],
                "annotations": [
                    {
                        "id": 1,
                        "image_id": 10,
                        "category_id": 7,
                        "bbox": [10, 5, 20, 10],
                        "iscrowd": 1,
                    },
                    {
                        "id": 2,
                        "image_id": 10,
                        "category_id": 1,
                        "segmentation": [[1, 1, 2, 2, 3, 3]],
                    },
                    {
                        "id": 3,
                        "image_id": 10,
                        "category_id": 1,
                        "bbox": [95, 5, 20, 10],
                    },
                ],
            }
        ),
        encoding="utf-8",
    )

    result = await adapt_coco(
        [
            collected(image, "images/frame.jpg", "image"),
            collected(document, "metadata/anything.json", "other"),
        ],
        coco_paths={"metadata/anything.json"},
    )

    assert [(item.class_id, item.name) for item in result.ir.classes] == [
        (0, "person"),
        (1, "forklift"),
    ]
    assert [
        (item.source_id, item.source_name, item.class_id)
        for item in result.ir.class_mappings
    ] == [
        (1, "person", 0),
        (7, "forklift", 1),
    ]
    assert len(result.ir.images) == 1
    adapted = result.ir.images[0]
    assert (adapted.rel_path, adapted.width, adapted.height) == (
        "images/frame.jpg",
        100,
        50,
    )
    assert len(adapted.boxes) == 1
    box = adapted.boxes[0]
    assert box.class_id == 1
    assert (box.cx, box.cy, box.w, box.h) == pytest.approx(
        (0.2, 0.2, 0.2, 0.2)
    )
    assert result.source_by_image == {
        "images/frame.jpg": "metadata/anything.json"
    }
    assert result.documents == ("metadata/anything.json",)
    assert [issue.kind for issue in result.issues] == [
        "broken_label",
        "broken_label",
        "broken_label",
    ]
    assert any("메타데이터의 크기" in issue.detail for issue in result.issues)
    # bbox 없이 다각형만 있는 객체는 감싸는 박스로 받지만, 이 다각형은 한 줄 위의 점이라 면적이 0이다
    assert any("라벨 ID 2" in issue.detail and "면적" in issue.detail for issue in result.issues)
    assert any("0~1 범위를 벗어났습니다." in issue.detail for issue in result.issues)


async def test_per_image_coco_documents_with_a_single_image_object_are_read(tmp_path: Path) -> None:
    """One JSON per image, as CVAT exports them: `image` instead of the `images` list."""
    items = []
    for name in ("a", "b"):
        image = tmp_path / f"{name}.jpg"
        PillowImage.new("RGB", (100, 50)).save(image, "JPEG")
        document = tmp_path / f"{name}.json"
        document.write_text(json.dumps({
            "image": {"id": 130, "file_name": f"{name}.jpg", "width": 100, "height": 50},
            "categories": [{"id": 1, "name": "Fire"}],
            "annotations": [{"id": 1, "image_id": 130, "category_id": 1, "bbox": [10, 5, 20, 10], "segmentation": []}],
        }))
        items += [collected(image, image.name, "image"), collected(document, document.name, "other")]
    documents = {item.rel_path for item in items if item.kind == "other"}
    assert [await detect_file_format(item) for item in items if item.kind == "other"] == ["coco", "coco"]

    result = await adapt_coco(items, coco_paths=documents)

    assert [(item.source_name, item.class_id) for item in result.ir.class_mappings] == [("Fire", 0)]
    assert sorted((image.rel_path, len(image.boxes)) for image in result.ir.images) == [("a.jpg", 1), ("b.jpg", 1)]
    assert result.issues == ()


async def test_bbox_project_boxes_every_valid_part_of_a_polygon_only_object(tmp_path: Path) -> None:
    """박스 프로젝트는 bbox 없는 객체의 다각형 조각 전부를 감싸는 박스 하나로 받는다 (2026-12-07 사용자)."""
    image = tmp_path / "frame.jpg"
    PillowImage.new("RGB", (100, 50)).save(image, "JPEG")
    document = tmp_path / "coco.json"
    document.write_text(json.dumps({
        "images": [{"id": 1, "file_name": "frame.jpg", "width": 100, "height": 50}],
        "categories": [{"id": 7, "name": "object"}],
        # 셋째 조각은 한 줄 위의 점(면적 0)이라 그 조각만 빠진다
        "annotations": [{"id": 5, "image_id": 1, "category_id": 7,
                         "segmentation": [[10, 5, 30, 5, 30, 20], [60, 30, 90, 30, 90, 45], [1, 1, 2, 2, 3, 3]]}],
    }))

    result = await adapt_coco(
        [collected(image, "frame.jpg", "image"), collected(document, "coco.json", "other")],
        coco_paths={"coco.json"},
    )

    box, = result.ir.images[0].boxes
    assert box.points is None
    assert (box.cx, box.cy, box.w, box.h) == pytest.approx((.5, .5, .8, .8))
    assert result.issues == ()


async def test_bbox_project_can_decline_polygon_conversion(tmp_path: Path) -> None:
    """변환하지 않기로 하면 bbox 없는 다각형 객체만 빠지고 bbox 가 있는 라벨은 남는다 (2026-12-07 사용자)."""
    image = tmp_path / "frame.jpg"
    PillowImage.new("RGB", (100, 50)).save(image, "JPEG")
    document = tmp_path / "coco.json"
    document.write_text(json.dumps({
        "images": [{"id": 1, "file_name": "frame.jpg", "width": 100, "height": 50}],
        "categories": [{"id": 7, "name": "object"}],
        "annotations": [
            {"id": 5, "image_id": 1, "category_id": 7,
             "segmentation": [[10, 5, 30, 5, 30, 20], [60, 30, 90, 30, 90, 45]]},
            {"id": 6, "image_id": 1, "category_id": 7, "bbox": [10, 5, 80, 35],
             "segmentation": [[10, 5, 90, 10, 40, 40]]},
        ],
    }))
    items = [collected(image, "frame.jpg", "image"), collected(document, "coco.json", "other")]

    converted = await adapt_coco(items, coco_paths={"coco.json"})
    assert len(converted.ir.images[0].boxes) == 2 and converted.issues == ()
    assert converted.polygon_counts == {"coco.json": 1}
    # 객체 하나 = 조각 둘 (감싸는 박스는 조각 전부를 감싼다)
    (parts,) = converted.polygon_samples["frame.jpg"]
    assert [list(part) for part in parts] == [
        pytest.approx([.1, .1, .3, .1, .3, .4]), pytest.approx([.6, .6, .9, .6, .9, .9]),
    ]

    declined = await adapt_coco(items, coco_paths={"coco.json"}, convert_polygons=False)
    assert declined.polygon_counts == converted.polygon_counts
    (box,) = declined.ir.images[0].boxes
    assert (box.cx, box.cy, box.w, box.h) == pytest.approx((.5, .45, .8, .7))
    assert [(issue.kind, issue.path) for issue in declined.issues] == [("label_type_mismatch", "coco.json")]
    assert "라벨 1개를 제외했습니다 (박스로 변환하지 않음)" in declined.issues[0].detail


async def test_coco_adapter_reports_missing_image_reference(
    tmp_path: Path,
) -> None:
    document = tmp_path / "annotations.json"
    document.write_text(
        json.dumps(
            {
                "images": [
                    {
                        "id": 1,
                        "file_name": "missing.jpg",
                        "width": 20,
                        "height": 10,
                    }
                ],
                "categories": [{"id": 1, "name": "person"}],
                "annotations": [
                    {
                        "id": 1,
                        "image_id": 1,
                        "category_id": 1,
                        "bbox": [1, 1, 2, 2],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    result = await adapt_coco(
        [collected(document, "annotations.json", "other")],
        coco_paths={"annotations.json"},
    )

    assert result.ir.images == ()
    assert len(result.issues) == 1
    assert result.issues[0].kind == "label_without_image"
    assert "missing.jpg" in result.issues[0].detail


@pytest.mark.parametrize("nested_directories", [False, True])
async def test_coco_adapter_resolves_repeated_filenames_in_each_split(
    tmp_path: Path,
    nested_directories: bool,
) -> None:
    documents: set[str] = set()
    expected_sources: dict[str, str] = {}
    for split, box_width in (("train", 4), ("valid", 8)):
        split_root = tmp_path / split
        image_root = split_root / "images" if nested_directories else split_root
        annotation_root = (
            split_root / "annotations" if nested_directories else split_root
        )
        image_root.mkdir(parents=True, exist_ok=True)
        annotation_root.mkdir(parents=True, exist_ok=True)
        image = image_root / "frame.jpg"
        PillowImage.new("RGB", (20, 20)).save(image, "JPEG")
        document = annotation_root / "_annotations.coco.json"
        document.write_text(
            json.dumps({
                "images": [{
                    "id": 1, "file_name": "frame.jpg", "width": 20, "height": 20,
                }],
                "categories": [{"id": 0, "name": "person"}],
                "annotations": [{
                    "id": 1, "image_id": 1, "category_id": 0,
                    "bbox": [2, 2, box_width, 4],
                }],
            }),
            encoding="utf-8",
        )
        document_path = document.relative_to(tmp_path).as_posix()
        documents.add(document_path)
        expected_sources[image.relative_to(tmp_path).as_posix()] = document_path

    result = await adapt_coco(
        collect_directory(tmp_path, ("jpg",)),
        coco_paths=documents,
    )

    assert result.issues == ()
    assert result.source_by_image == expected_sources
    assert len(result.ir.images) == 2
    assert [len(image.boxes) for image in result.ir.images] == [1, 1]
    assert [image.boxes[0].w for image in result.ir.images] == pytest.approx(
        [0.2, 0.4]
    )


async def polygon_coco(root, annotations):
    image = root / "frame.jpg"
    PillowImage.new("RGB", (100, 50)).save(image)
    doc = root / "labels.json"
    doc.write_text(json.dumps({"images": [{"id": 1, "file_name": "frame.jpg", "width": 100, "height": 50}],
                              "categories": [{"id": 7, "name": "object"}],
                              "annotations": [{"id": i, "image_id": 1, "category_id": 7, **row} for i, row in enumerate(annotations)]}))
    return await adapt_coco(collect_directory(root, ("jpg",)), coco_paths={"labels.json"}, label_type="polygon")


async def test_coco_polygon_parts_skip_unsupported_objects_and_keep_class(tmp_path):
    result = await polygon_coco(tmp_path, [
        {"segmentation": [[10, 5, 90, 10, 40, 40], [0, 0, 20, 0, 20, 10], [1, 1, 2, 2]]},
        {"segmentation": {"counts": "abc", "size": [50, 100]}},
        {"iscrowd": 1, "segmentation": [[0, 0, 20, 0, 20, 10]]},
        {"bbox": [10, 5, 10, 10]}, {"bbox": [20, 5, 10, 10]},
    ])
    boxes = result.ir.images[0].boxes
    assert len(boxes) == 2 and [b.class_id for b in boxes] == [0, 0]
    assert boxes[0].points == pytest.approx([.1, .1, .9, .2, .4, .8])
    assert boxes[1].points == pytest.approx([0, 0, .2, 0, .2, .2])
    assert not any(i.kind == "label_type_mismatch" for i in result.issues)
    assert len(result.issues) == 1 and result.issues[0].kind == "broken_label"
    assert all(text in result.issues[0].detail for text in ["RLE", "iscrowd", "bbox", "2"])


@pytest.mark.parametrize("annotations", [[{"bbox": [1, 1, 2, 2]}],
    [{"segmentation": {"counts": [], "size": [50, 100]}}],
    [{"iscrowd": 1, "segmentation": [[0, 0, 20, 0, 20, 10]]}], []])
async def test_polygon_coco_without_polygon_rejects_whole_file(tmp_path, annotations):
    result = await polygon_coco(tmp_path, annotations)
    assert not result.ir.images
    assert [i.kind for i in result.issues] == ["label_type_mismatch"]


async def test_coco_polygon_pixel_boundary_and_object_atomicity(tmp_path):
    result = await polygon_coco(tmp_path, [
        {"segmentation": [[-.005, -1, 101, 0, 50, 51]]},
        {"segmentation": [[0, 0, 20, 0, 20, 10], [-1.01, 0, 20, 0, 20, 10]]},
        {"segmentation": [[0, 0, 1, 1, 2, 2]]},
    ])
    boxes = result.ir.images[0].boxes
    assert len(boxes) == 1
    assert boxes[0].points == (0, 0, 1, 0, .5, 1)
    assert any(i.kind == "broken_label" for i in result.issues)

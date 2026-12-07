from __future__ import annotations

from pathlib import Path

import pytest

from app.services.collect import CollectedFile
from app.services.labels import (
    ClassFileError,
    _classes_from_yaml,
    classes_for_ids,
    load_classes,
    parse_yolo_label,
)


def class_file(path: Path, relative: str) -> CollectedFile:
    return CollectedFile(
        rel_path=relative,
        abs_path=path,
        kind="classfile",
        split=None,
    )


@pytest.mark.parametrize(("names", "reason"), [
    ("{abc: 고양이}", "labels.yaml의 클래스 ID는 정수여야 합니다."),
    ("{-1: 고양이}", "labels.yaml에 음수인 클래스 ID가 있습니다."),
    ("고양이", "labels.yaml의 names 항목은 목록이거나 클래스 ID와 이름의 대응표여야 합니다."),
])
def test_invalid_yaml_class_catalog_reports_filename_and_reason(tmp_path, names, reason):
    path = tmp_path / "labels.yaml"
    path.write_text(f"names: {names}", encoding="utf-8")
    with pytest.raises(ClassFileError) as error:
        _classes_from_yaml(path)
    assert str(error.value) == reason


def test_valid_and_empty_yolo_labels(tmp_path: Path) -> None:
    valid = tmp_path / "valid.txt"
    valid.write_text(
        "0 0.5 0.5 0.25 0.4\n1 0 1 1 0.1\n",
        encoding="utf-8",
    )
    empty = tmp_path / "empty.txt"
    empty.write_text("", encoding="utf-8")

    parsed = parse_yolo_label(valid, {0: "person", 1: "car"}, "valid.txt")
    parsed_empty = parse_yolo_label(empty, {0: "person"}, "empty.txt")

    assert [
        (box.class_id, box.cx, box.cy, box.w, box.h) for box in parsed.boxes
    ] == [
        (0, 0.5, 0.5, 0.25, 0.4),
        (1, 0.0, 1.0, 1.0, 0.1),
    ]
    assert parsed.issues == []
    assert parsed_empty.boxes == []
    assert parsed_empty.issues == []


def test_broken_lines_are_skipped_not_clamped_and_original_is_unchanged(
    tmp_path: Path,
) -> None:
    label = tmp_path / "broken.txt"
    original = (
        "0 0.5 0.5 0.2 0.2\n"
        "0 1.2 0.5 0.2 0.2\n"
        "not-a-label\n"
        "9 0.5 0.5 0.2 0.2\n"
    )
    label.write_text(original, encoding="utf-8")

    parsed = parse_yolo_label(label, {0: "person"}, "labels/broken.txt")

    assert len(parsed.boxes) == 1
    assert len(parsed.issues) == 3
    assert all(issue.kind == "broken_label" for issue in parsed.issues)
    assert [issue.path for issue in parsed.issues] == [
        "labels/broken.txt",
        "labels/broken.txt",
        "labels/broken.txt",
    ]
    assert "2행" in parsed.issues[0].detail
    assert "3행" in parsed.issues[1].detail
    assert "4행" in parsed.issues[2].detail
    assert label.read_text(encoding="utf-8") == original


def test_yaml_has_priority_over_classes_txt(tmp_path: Path) -> None:
    text = tmp_path / "classes.txt"
    text.write_text("person\ntruck\nhelmet\n", encoding="utf-8")
    yaml = tmp_path / "data.yaml"
    yaml.write_text("names: [yaml-person, yaml-truck]\n", encoding="utf-8")

    classes = load_classes(
        [
            class_file(yaml, "data.yaml"),
            class_file(text, "classes.txt"),
        ]
    )
    assert classes == {0: "yaml-person", 1: "yaml-truck"}


def test_classes_txt_has_priority_over_names_and_uses_line_order(
    tmp_path: Path,
) -> None:
    text = tmp_path / "classes.txt"
    text.write_text("person\ntruck\nhelmet\n", encoding="utf-8")
    names = tmp_path / "obj.names"
    names.write_text("wrong\n", encoding="utf-8")

    classes = load_classes(
        [
            class_file(names, "obj.names"),
            class_file(text, "classes.txt"),
        ]
    )

    assert classes == {0: "person", 1: "truck", 2: "helmet"}


def test_data_yaml_accepts_list_and_mapping_names(tmp_path: Path) -> None:
    list_yaml = tmp_path / "list.yaml"
    list_yaml.write_text("names: [person, car]\n", encoding="utf-8")
    mapping_yaml = tmp_path / "mapping.yaml"
    mapping_yaml.write_text(
        "names:\n  0: bicycle\n  3: bus\n",
        encoding="utf-8",
    )

    assert load_classes([class_file(list_yaml, "data.yaml")]) == {
        0: "person",
        1: "car",
    }
    assert load_classes([class_file(mapping_yaml, "data.yaml")]) == {
        0: "bicycle",
        3: "bus",
    }


def test_numeric_class_names_are_created_when_no_class_file_exists() -> None:
    assert classes_for_ids({5, 1, 5}) == {1: "1", 5: "5"}


def test_names_is_used_when_higher_priority_candidates_are_invalid(
    tmp_path: Path,
) -> None:
    yaml = tmp_path / "data.yaml"
    yaml.write_text("train: images/train\n", encoding="utf-8")
    text = tmp_path / "classes.txt"
    text.write_text("background:0,0,0::\nperson:128,0,0::\n", encoding="utf-8")
    names = tmp_path / "obj.names"
    names.write_text("person\nforklift\n", encoding="utf-8")

    classes = load_classes(
        [
            class_file(names, "obj.names"),
            class_file(text, "classes.txt"),
            class_file(yaml, "data.yaml"),
        ]
    )

    assert classes == {0: "person", 1: "forklift"}


def test_arbitrary_text_and_colon_names_are_not_class_sources(
    tmp_path: Path,
) -> None:
    arbitrary = tmp_path / "readme.txt"
    arbitrary.write_text("person\nforklift\n", encoding="utf-8")
    names = tmp_path / "obj.names"
    names.write_text("background:0,0,0::\n", encoding="utf-8")

    assert (
        load_classes(
            [
                class_file(arbitrary, "readme.txt"),
                class_file(names, "obj.names"),
            ]
        )
        == {}
    )


def test_bbox_project_reports_polygons_and_can_exclude_the_file(tmp_path: Path) -> None:
    """박스 프로젝트: 다각형은 감싸는 박스로 읽고 무엇을 바꿨는지 알려 준다. 변환하지 않기로 하면 라벨 파일 전체를 뺀다 (2026-12-07 사용자)."""
    label = tmp_path / "frame.txt"
    label.write_text("0 0.5 0.5 0.2 0.2\n1 0.1 0.1 0.9 0.2 0.4 0.8\n1 7 7 7 7 7 7\n", encoding="utf-8")

    converted = parse_yolo_label(label, None, "frame.txt", label_type="bbox")
    assert [(box.class_id, box.points) for box in converted.boxes] == [(0, None), (1, None)]
    assert converted.polygons == ((0.1, 0.1, 0.9, 0.2, 0.4, 0.8),)
    assert [issue.kind for issue in converted.issues] == ["broken_label"]

    declined = parse_yolo_label(label, None, "frame.txt", label_type="bbox", convert_polygons=False)
    assert declined.boxes == [] and declined.polygons == converted.polygons
    assert [issue.kind for issue in declined.issues] == ["broken_label", "label_type_mismatch"]
    assert declined.issues[-1].detail.startswith("2행: bbox 프로젝트에 polygon 라벨이 있어 라벨 파일 전체를 제외했습니다")

    # 다각형이 없는 파일과 다각형 프로젝트는 그대로다
    boxes_only = tmp_path / "boxes.txt"
    boxes_only.write_text("0 0.5 0.5 0.2 0.2\n", encoding="utf-8")
    kept = parse_yolo_label(boxes_only, None, "boxes.txt", label_type="bbox", convert_polygons=False)
    assert len(kept.boxes) == 1 and not kept.issues and kept.polygons == ()
    polygon_project = parse_yolo_label(label, None, "frame.txt", label_type="polygon", convert_polygons=False)
    assert polygon_project.polygons == () and [issue.kind for issue in polygon_project.issues] == ["label_type_mismatch"]

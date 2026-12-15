"""Lossless YOLO label parsing with line-scoped issue reporting."""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from collections.abc import Sequence

import yaml

from app.services.classify import (
    CLASS_FILE_NAMES,
    looks_like_class_names,
)
from app.services.collect import CollectedFile
from app.services.annotations_ir import polygon_bounds


@dataclass(frozen=True)
class ParsedBox:
    class_id: int
    cx: float
    cy: float
    w: float
    h: float
    points: tuple[float, ...] | None = None


def yolo_line(class_id: int, coordinates: Sequence[float]) -> str:
    return f"{class_id} " + " ".join(f"{value:.6f}" for value in coordinates) + "\n"


@dataclass(frozen=True)
class IssueData:
    kind: str
    path: str
    detail: str


def class_catalog_issue(
    path: str, class_id: int, uploaded_name: str, existing_name: str | None,
    uploaded_count: int, existing_count: int,
) -> IssueData:
    if existing_name is None:
        kind = "class_registered"
        detail = f"ID {class_id}: '{uploaded_name}' 클래스를 새로 등록했습니다."
    else:
        kind = "class_conflict"
        detail = f"ID {class_id}: '{existing_name}' 클래스를 유지하고 업로드한 '{uploaded_name}' 클래스는 제외했습니다."
    if uploaded_count > existing_count:
        detail += f" 업로드한 클래스는 {uploaded_count}개로 기존 {existing_count}개보다 많습니다."
    return IssueData(kind, path, detail)


@dataclass(frozen=True)
class ParsedLabel:
    boxes: list[ParsedBox]
    issues: list[IssueData]
    # Valid polygons found for a bbox project: converted to enclosing boxes, or
    # (convert_polygons=False) the reason the whole label file was excluded.
    polygons: tuple[tuple[float, ...], ...] = ()


@dataclass(frozen=True)
class LoadedClasses:
    classes: dict[int, str]
    source: CollectedFile | None


class ClassFileError(ValueError):
    pass


def _broken(path: str, line_number: int, reason: str) -> IssueData:
    return IssueData(
        kind="broken_label",
        path=path,
        detail=f"{line_number}행: {reason}",
    )


def parse_yolo_label(
    path: Path,
    known_classes: dict[int, str] | frozenset[int] | None,
    rel_path: str | None = None,
    *,
    label_type: str | None = None,
    convert_polygons: bool = True,
) -> ParsedLabel:
    boxes: list[ParsedBox] = []
    issues: list[IssueData] = []
    polygons: list[tuple[float, ...]] = []
    first_polygon_line = 0
    issue_path = rel_path or path.name
    content = path.read_text(encoding="utf-8-sig")

    for line_number, raw_line in enumerate(content.splitlines(), start=1):
        line = raw_line.strip()
        if not line:
            continue
        tokens = line.split()
        is_polygon = len(tokens) >= 7 and len(tokens) % 2 == 1
        if len(tokens) != 5 and not is_polygon:
            issues.append(_broken(issue_path, line_number, "박스는 클래스 ID와 좌표 4개, 다각형은 클래스 ID와 꼭짓점 3개 이상이 필요합니다."))
            continue
        actual_type = "polygon" if is_polygon else "bbox"
        # 박스 프로젝트는 다각형을 감싸는 박스로 받는다 (2026-12-07 사용자). 박스에서 다각형은 만들 수 없어 그대로 거부한다.
        if label_type == "polygon" and actual_type == "bbox":
            issues.append(IssueData(
                "label_type_mismatch", issue_path,
                f"{line_number}행: {label_type} 프로젝트에 {actual_type} 라벨이 있어 라벨 파일 전체를 제외했습니다.",
            ))
            return ParsedLabel(boxes=[], issues=issues)
        try:
            class_id = int(tokens[0])
            values = tuple(float(token) for token in tokens[1:])
        except ValueError:
            issues.append(_broken(issue_path, line_number, "숫자를 읽을 수 없습니다."))
            continue
        if class_id < 0:
            issues.append(_broken(issue_path, line_number, "클래스 ID가 음수입니다."))
            continue
        if not all(math.isfinite(value) for value in values):
            issues.append(_broken(issue_path, line_number, "좌표는 유한한 수여야 합니다."))
            continue
        if not all(0.0 <= value <= 1.0 for value in values):
            issues.append(
                _broken(issue_path, line_number, "좌표가 0~1 범위를 벗어났습니다.")
            )
            continue
        if known_classes is not None and class_id not in known_classes:
            issues.append(_broken(issue_path, line_number, "등록되지 않은 클래스 ID입니다."))
            continue
        if is_polygon:
            try:
                bounds = polygon_bounds(values)
            except ValueError as error:
                issues.append(_broken(issue_path, line_number, str(error)))
                continue
            if label_type == "bbox":
                polygons.append(values)
                first_polygon_line = first_polygon_line or line_number
            boxes.append(ParsedBox(class_id, *bounds, points=None if label_type == "bbox" else values))
        else:
            boxes.append(ParsedBox(class_id, *values))

    if polygons and not convert_polygons:
        # 박스로 변환하지 않기로 한 업로드 (2026-12-07 사용자 — 변환할지 묻는다): 예전처럼 라벨 파일 전체를 제외한다.
        issues.append(IssueData(
            "label_type_mismatch", issue_path,
            f"{first_polygon_line}행: bbox 프로젝트에 polygon 라벨이 있어 라벨 파일 전체를 제외했습니다 (박스로 변환하지 않음).",
        ))
        return ParsedLabel(boxes=[], issues=issues, polygons=tuple(polygons))
    return ParsedLabel(boxes=boxes, issues=issues, polygons=tuple(polygons))


def parse_yolo_batch(
    files: list[tuple[Path, str]],
    known_ids: frozenset[int] | None,
    label_type: str,
    convert_polygons: bool,
) -> list[ParsedLabel]:
    return [
        parse_yolo_label(
            path, known_ids, rel_path, label_type=label_type,
            convert_polygons=convert_polygons,
        )
        for path, rel_path in files
    ]


def _classes_from_text(path: Path) -> dict[int, str]:
    lines = [
        line.strip()
        for line in path.read_text(encoding="utf-8-sig").splitlines()
    ]
    return {
        class_id: name
        for class_id, name in enumerate(lines)
    }


def _classes_from_yaml(path: Path) -> dict[int, str]:
    try:
        payload: Any = yaml.safe_load(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError, yaml.YAMLError) as error:
        raise ClassFileError(f"cannot parse {path.name}: {error}") from error
    if not isinstance(payload, dict) or "names" not in payload:
        raise ClassFileError(f"{path.name} has no names entry")
    names = payload["names"]
    if isinstance(names, list):
        return {index: str(name) for index, name in enumerate(names)}
    if isinstance(names, dict):
        try:
            classes = {int(key): str(value) for key, value in names.items()}
        except (TypeError, ValueError) as error:
            raise ClassFileError(f"{path.name}의 클래스 ID는 정수여야 합니다.") from error
        if any(class_id < 0 for class_id in classes):
            raise ClassFileError(f"{path.name}에 음수인 클래스 ID가 있습니다.")
        return dict(sorted(classes.items()))
    raise ClassFileError(f"{path.name}의 names 항목은 목록이거나 클래스 ID와 이름의 대응표여야 합니다.")


def _class_file_priority(item: CollectedFile) -> int | None:
    path = Path(item.rel_path)
    suffix = path.suffix.lower()
    if suffix in {".yaml", ".yml"}:
        return 0
    if path.name.lower() in CLASS_FILE_NAMES:
        return 1
    if suffix == ".names":
        return 2
    return None


def load_classes_with_source(
    class_files: list[CollectedFile],
) -> LoadedClasses:
    candidates = sorted(
        (
            (priority, item)
            for item in class_files
            if item.kind == "classfile"
            if (priority := _class_file_priority(item)) is not None
        ),
        key=lambda candidate: (candidate[0], candidate[1].rel_path),
    )
    for _, selected in candidates:
        suffix = Path(selected.rel_path).suffix.lower()
        try:
            if suffix in {".yaml", ".yml"}:
                classes = _classes_from_yaml(selected.abs_path)
            else:
                if not looks_like_class_names(selected.abs_path):
                    continue
                classes = _classes_from_text(selected.abs_path)
        except ClassFileError:
            continue
        return LoadedClasses(classes=classes, source=selected)
    return LoadedClasses(classes={}, source=None)


def load_classes(class_files: list[CollectedFile]) -> dict[int, str]:
    return load_classes_with_source(class_files).classes


def classes_for_ids(class_ids: set[int]) -> dict[int, str]:
    return {class_id: str(class_id) for class_id in sorted(class_ids)}

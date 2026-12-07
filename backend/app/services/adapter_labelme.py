"""LabelMe JSON to normalized annotation IR, using only uploaded images."""

from __future__ import annotations

import posixpath
from collections import Counter
from dataclasses import dataclass, field
from pathlib import PurePosixPath, PureWindowsPath

from app.services.annotations_ir import (
    AnnotationIR, IRBox, IRImage, SourceClass, load_decoded_dimensions,
    normalize_pixel_points, normalize_source_classes, polygon_bounds,
)
from app.services.collect import CollectedFile
from app.services.format_detect import load_json_document
from app.services.labels import IssueData


POLYGON_SAMPLE_LIMIT = 3


@dataclass(frozen=True)
class LabelMeAdapterResult:
    ir: AnnotationIR
    issues: tuple[IssueData, ...]
    source_by_image: dict[str, str]
    documents: tuple[str, ...]
    # bbox projects only: valid polygon shapes per document, and the first few
    # images' polygons (image -> objects -> parts -> points) for the preview.
    polygon_counts: dict[str, int] = field(default_factory=dict)
    polygon_samples: dict[str, tuple] = field(default_factory=dict)


def _index_images(images: list[CollectedFile]) -> tuple[
    dict[tuple[PurePosixPath, str], CollectedFile | None], dict[str, CollectedFile | None],
]:
    by_stem: dict[tuple[PurePosixPath, str], CollectedFile | None] = {}
    by_path: dict[str, CollectedFile | None] = {}
    for image in images:
        path = PurePosixPath(image.rel_path)
        key = (path.parent, path.stem)
        # None preserves ambiguity: only a unique match may supply an image.
        by_stem[key] = None if key in by_stem else image
        by_path[image.rel_path] = None if image.rel_path in by_path else image
    return by_stem, by_path


def _match_image(
    source_path: str, reference: str, by_path: dict[str, CollectedFile | None],
) -> CollectedFile | None:
    # Resolve only within the upload namespace. Never fall back to a basename
    # search: old LabelMe imagePath values often refer to a different image.
    reference = reference.replace("\\", "/")
    if not reference or "\x00" in reference or reference.startswith("/") or PureWindowsPath(reference).drive:
        return None
    resolved = posixpath.normpath((PurePosixPath(source_path).parent / reference).as_posix())
    if resolved == ".." or resolved.startswith("../"):
        return None
    return by_path.get(resolved)


def _shape_type(shape: dict):
    kind = shape.get("shape_type")
    return "polygon" if kind is None else kind


async def adapt_labelme(
    items: list[CollectedFile], *, labelme_paths: set[str], label_type: str | None,
    convert_polygons: bool = True,
) -> LabelMeAdapterResult:
    item_by_path = {item.rel_path: item for item in items}
    documents = tuple(sorted(labelme_paths & item_by_path.keys()))
    images = [item for item in items if item.kind == "image"]
    by_stem, by_path = _index_images(images)
    same_stem_matches = {}
    for path in documents:
        source = PurePosixPath(path)
        same_stem_matches[path] = by_stem.get((source.parent, source.stem))
    # Reserve every same-stem owner before a stale imagePath can claim it,
    # even when its document will later be rejected for invalid annotations.
    reserved_images = {image.rel_path for image in same_stem_matches.values() if image is not None}
    issues: list[IssueData] = []
    matched: dict[str, CollectedFile] = {}
    payloads: dict[str, dict] = {}
    source_by_image: dict[str, str] = {}
    for path in documents:
        payload = await load_json_document(item_by_path[path].abs_path)
        if isinstance(payload, dict):
            # Drop embedded imageData and unused metadata before reading another document.
            payload = {key: payload.get(key) for key in ("shapes", "imageWidth", "imageHeight", "imagePath")}
        if (not isinstance(payload, dict) or not isinstance(payload.get("shapes"), list)
                or not isinstance(payload.get("imagePath"), str)):
            issues.append(IssueData("broken_label", path, "LabelMe 문서 형식이 올바르지 않습니다."))
            continue
        # 박스 프로젝트는 다각형을 감싸는 박스로 받는다 (2026-12-07 사용자). 사각형에서 다각형은 만들지 않는다.
        if label_type == "polygon" and any(isinstance(shape, dict) and _shape_type(shape) == "rectangle" for shape in payload["shapes"]):
            issues.append(IssueData("label_type_mismatch", path,
                                   "polygon 프로젝트에 rectangle 라벨이 있어 라벨 파일 전체를 제외했습니다."))
            continue
        image = same_stem_matches[path]
        if image is None:
            image = _match_image(path, payload["imagePath"], by_path)
            if image is not None and image.rel_path in reserved_images:
                image = None
        if image is None:
            issues.append(IssueData("label_without_image", path, "LabelMe 파일과 이름이 같거나 imagePath의 상대 경로와 일치하는 이미지를 찾지 못했습니다."))
            continue
        if image.rel_path in source_by_image:
            issues.append(IssueData("ignored_file", path, "다른 LabelMe 파일에 이 이미지의 라벨이 있어 중복 파일을 제외했습니다."))
            continue
        matched[image.rel_path] = image
        source_by_image[image.rel_path] = path
        payloads[image.rel_path] = payload

    dimensions, failures = await load_decoded_dimensions(list(matched.values()))
    for rel_path, error in failures.items():
        issues.append(IssueData("broken_label", source_by_image[rel_path],
                                f"{rel_path}: 이미지 크기를 읽지 못했습니다: {error}"))
    shapes_by_image: dict[str, list[tuple[str, tuple[float, ...], tuple[float, ...] | None]]] = {}
    polygon_counts: dict[str, int] = {}
    polygon_samples: dict[str, tuple] = {}
    unconverted: list[str] = []
    for rel_path, (width, height) in dimensions.items():
        payload = payloads[rel_path]
        source_path = source_by_image[rel_path]
        declared = (payload.get("imageWidth"), payload.get("imageHeight"))
        if declared != (width, height):
            issues.append(IssueData("broken_label", source_path,
                f"{rel_path}: 메타데이터의 크기 {declared!r}와 실제 크기 {(width, height)!r}가 달라 실제 이미지 크기를 사용했습니다."))
        accepted = shapes_by_image[rel_path] = []
        polygons: list[tuple[float, ...]] = []
        unsupported: Counter[str] = Counter()
        for index, shape in enumerate(payload["shapes"]):
            if not isinstance(shape, dict):
                issues.append(IssueData("broken_label", source_path, f"도형 {index}의 형식이 올바르지 않습니다."))
                continue
            kind = _shape_type(shape)
            if kind not in ("polygon", "rectangle"):
                unsupported[str(kind)] += 1
                continue
            try:
                name = shape.get("label")
                if not isinstance(name, str) or not name.strip():
                    raise ValueError("클래스 이름이 비었거나 올바르지 않습니다.")
                pairs = shape.get("points")
                if not isinstance(pairs, list) or not all(isinstance(pair, list) and len(pair) == 2 for pair in pairs):
                    raise ValueError("점은 x, y 좌표 쌍이어야 합니다.")
                points = normalize_pixel_points([v for pair in pairs for v in pair], width, height)
                if kind == "polygon":
                    bounds = polygon_bounds(points)
                    if label_type == "bbox":
                        polygons.append(points)
                    accepted.append((name.strip(), bounds, None if label_type == "bbox" else points))
                else:
                    left, right = min(points[::2]), max(points[::2])
                    top, bottom = min(points[1::2]), max(points[1::2])
                    if right == left or bottom == top:
                        raise ValueError("사각형의 너비와 높이는 0보다 커야 합니다.")
                    accepted.append((name.strip(), ((left + right) / 2, (top + bottom) / 2, right - left, bottom - top), None))
            except (TypeError, ValueError, OverflowError) as error:
                issues.append(IssueData("broken_label", source_path, f"도형 {index} 항목을 제외했습니다: {error}"))
        if unsupported:
            detail = ", ".join(f"{kind}: {count}" for kind, count in sorted(unsupported.items()))
            issues.append(IssueData("broken_label", source_path,
                                    f"지원하지 않는 LabelMe 도형 {sum(unsupported.values())}개를 제외했습니다 ({detail})."))
        if polygons:
            polygon_counts[source_path] = len(polygons)
            if len(polygon_samples) < POLYGON_SAMPLE_LIMIT:
                polygon_samples[rel_path] = tuple((points,) for points in polygons)
            if not convert_polygons:
                # 박스로 변환하지 않기로 한 업로드 (2026-12-07 사용자 — 변환할지 묻는다): 예전처럼 라벨 파일 전체를 제외한다.
                issues.append(IssueData("label_type_mismatch", source_path,
                                        "bbox 프로젝트에 polygon 라벨이 있어 라벨 파일 전체를 제외했습니다 (박스로 변환하지 않음)."))
                unconverted.append(rel_path)
    for rel_path in unconverted:
        del shapes_by_image[rel_path]
        del source_by_image[rel_path]
    normalized = normalize_source_classes([
        SourceClass(None, name) for shapes in shapes_by_image.values() for name, _, _ in shapes
    ])
    class_ids = {row.name: row.class_id for row in normalized.classes}
    ir_images = tuple(IRImage(rel_path, *dimensions[rel_path], tuple(
        IRBox(class_ids[name], *bounds, points=points) for name, bounds, points in shapes_by_image[rel_path]
    )) for rel_path in sorted(shapes_by_image))
    return LabelMeAdapterResult(AnnotationIR(ir_images, normalized.classes, normalized.mappings),
                                tuple(issues), source_by_image, documents, polygon_counts, polygon_samples)

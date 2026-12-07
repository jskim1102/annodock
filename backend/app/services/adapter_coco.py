"""COCO JSON to normalized annotation IR adapter."""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from typing import Any

from app.services.annotations_ir import (
    AnnotationIR,
    IRBox,
    IRImage,
    SourceClass,
    load_decoded_dimensions,
    match_image_reference,
    normalize_source_classes,
    normalize_pixel_points,
    polygon_bounds,
    safe_image_reference,
)
from app.services.collect import CollectedFile
from app.services.format_detect import load_json_document
from app.services.labels import IssueData


POLYGON_SAMPLE_LIMIT = 3


@dataclass(frozen=True)
class CocoAdapterResult:
    ir: AnnotationIR
    issues: tuple[IssueData, ...]
    source_by_image: dict[str, str]
    documents: tuple[str, ...]
    # Non-polygon projects only: bbox-less polygon objects per document, and the
    # first few images' polygons (image -> objects -> parts -> points) for the preview.
    polygon_counts: dict[str, int] = field(default_factory=dict)
    polygon_samples: dict[str, tuple] = field(default_factory=dict)


def _issue(kind: str, path: str, detail: str) -> IssueData:
    return IssueData(kind=kind, path=path, detail=detail)


def _as_number(value: Any) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("유한한 수가 아닙니다.")
    return number


def _normalized_box(
    bbox: Any,
    width: int,
    height: int,
    class_id: int,
) -> IRBox:
    if not isinstance(bbox, list) or len(bbox) != 4:
        raise ValueError("bbox는 [x, y, width, height] 형식이어야 합니다.")
    x, y, box_width, box_height = (_as_number(value) for value in bbox)
    if (
        x < 0.0
        or y < 0.0
        or box_width < 0.0
        or box_height < 0.0
        or x + box_width > width
        or y + box_height > height
    ):
        raise ValueError("변환한 bbox가 0~1 범위를 벗어났습니다.")
    return IRBox(
        class_id=class_id,
        cx=(x + box_width / 2.0) / width,
        cy=(y + box_height / 2.0) / height,
        w=box_width / width,
        h=box_height / height,
    )


async def adapt_coco(
    items: list[CollectedFile],
    *,
    coco_paths: set[str],
    label_type: str = "bbox",
    convert_polygons: bool = True,
) -> CocoAdapterResult:
    documents = tuple(
        sorted(path for path in coco_paths if any(
            item.rel_path == path for item in items
        ))
    )
    item_by_path = {item.rel_path: item for item in items}
    payloads: list[tuple[str, dict[str, Any]]] = []
    issues: list[IssueData] = []
    for path in documents:
        payload = await load_json_document(item_by_path[path].abs_path)
        if not isinstance(payload, dict):
            issues.append(
                _issue("broken_label", path, "COCO 문서를 읽지 못했습니다.")
            )
            continue
        if label_type == "polygon" and not any(
            isinstance(annotation, dict) and annotation.get("iscrowd") != 1
            and isinstance(annotation.get("segmentation"), list)
            and any(isinstance(part, list) and len(part) >= 6 and len(part) % 2 == 0
                    for part in annotation["segmentation"])
            for annotation in payload.get("annotations", [])
        ):
            issues.append(_issue("label_type_mismatch", path,
                "COCO 문서에 지원하는 다각형이 없어 라벨 파일 전체를 제외했습니다. bbox만 있는 라벨, RLE 및 iscrowd는 다각형 프로젝트에서 지원하지 않습니다."))
            continue
        payloads.append((path, payload))

    source_classes: list[SourceClass] = []
    for path, payload in payloads:
        for category in payload.get("categories", []):
            if not isinstance(category, dict):
                issues.append(
                    _issue("broken_label", path, "COCO 클래스 항목의 형식이 올바르지 않습니다.")
                )
                continue
            try:
                source_id = int(category["id"])
                name = str(category["name"]).strip()
            except (KeyError, TypeError, ValueError):
                issues.append(
                    _issue("broken_label", path, "COCO 클래스 항목의 형식이 올바르지 않습니다.")
                )
                continue
            if not name:
                issues.append(
                    _issue("broken_label", path, "COCO 클래스 이름이 비어 있습니다.")
                )
                continue
            source_classes.append(SourceClass(source_id=source_id, name=name))

    normalized = normalize_source_classes(source_classes)
    class_id_by_source = {
        mapping.source_id: mapping.class_id
        for mapping in normalized.mappings
    }
    image_files = [item for item in items if item.kind == "image"]
    metadata_by_source_id: dict[tuple[str, Any], tuple[CollectedFile, dict[str, Any]]] = {}
    source_by_image: dict[str, str] = {}
    matched_images: dict[str, CollectedFile] = {}
    metadata_dimensions: dict[str, tuple[Any, Any]] = {}

    for source_path, payload in payloads:
        for metadata in payload.get("images", []):
            if not isinstance(metadata, dict) or "id" not in metadata:
                issues.append(
                    _issue("broken_label", source_path, "COCO 이미지 항목의 형식이 올바르지 않습니다.")
                )
                continue
            reference = safe_image_reference(metadata.get("file_name"))
            matched = (
                match_image_reference(
                    reference, image_files, source_path=source_path
                )
                if reference is not None
                else None
            )
            if matched is None:
                issues.append(
                    _issue(
                        "label_without_image",
                        source_path,
                        (
                            "COCO의 file_name으로 이미지를 하나로 특정할 수 없습니다: "
                            f"{metadata.get('file_name')!r}"
                        ),
                    )
                )
                continue
            if matched.rel_path in source_by_image:
                continue
            source_by_image[matched.rel_path] = source_path
            matched_images[matched.rel_path] = matched
            metadata_by_source_id[(source_path, metadata["id"])] = (
                matched,
                metadata,
            )
            metadata_dimensions[matched.rel_path] = (
                metadata.get("width"),
                metadata.get("height"),
            )

    dimensions, dimension_failures = await load_decoded_dimensions(
        list(matched_images.values())
    )
    for rel_path, detail in dimension_failures.items():
        issues.append(
            _issue(
                "broken_label",
                source_by_image[rel_path],
                f"{rel_path}: 이미지 크기를 읽지 못했습니다: {detail}",
            )
        )
    for rel_path, actual in dimensions.items():
        declared = metadata_dimensions.get(rel_path)
        if declared != actual:
            issues.append(
                _issue(
                    "broken_label",
                    source_by_image[rel_path],
                    (
                        f"{rel_path}: 메타데이터의 크기 {declared!r}와 실제 크기 {actual!r}가 달라 "
                        "실제 이미지 크기를 사용했습니다."
                    ),
                )
            )

    boxes_by_image: dict[str, list[IRBox]] = defaultdict(list)
    polygon_counts: Counter[str] = Counter()
    polygon_samples: dict[str, list] = {}
    for source_path, payload in payloads:
        polygon_skips: Counter[str] = Counter()
        for annotation in payload.get("annotations", []):
            if not isinstance(annotation, dict):
                issues.append(
                    _issue("broken_label", source_path, "COCO 라벨의 형식이 올바르지 않습니다.")
                )
                continue
            metadata_entry = metadata_by_source_id.get(
                (source_path, annotation.get("image_id"))
            )
            if metadata_entry is None:
                continue
            image_item, _ = metadata_entry
            actual = dimensions.get(image_item.rel_path)
            if actual is None:
                continue
            if label_type == "polygon":
                segmentation = annotation.get("segmentation")
                if annotation.get("iscrowd") == 1:
                    polygon_skips["iscrowd"] += 1
                    continue
                if isinstance(segmentation, dict):
                    polygon_skips["RLE"] += 1
                    continue
                if not isinstance(segmentation, list) or not segmentation:
                    polygon_skips["bbox만 있거나 segmentation 누락"] += 1
                    continue
                converted = []
                try:
                    class_id = class_id_by_source[int(annotation["category_id"])]
                    for part in segmentation:
                        if not isinstance(part, list) or len(part) < 6 or len(part) % 2:
                            polygon_skips["잘못된 다각형 좌표열"] += 1
                            continue
                        points = normalize_pixel_points(part, *actual)
                        try:
                            bounds = polygon_bounds(points)
                        except ValueError:
                            polygon_skips["면적이 0인 다각형"] += 1
                            continue
                        converted.append(IRBox(class_id, *bounds, points=points))
                except (KeyError, TypeError, ValueError, OverflowError) as error:
                    # A point beyond the pixel tolerance invalidates the entire
                    # object, even if an earlier fragment was valid.
                    polygon_skips[f"잘못된 다각형 객체 ({error})"] += 1
                    continue
                boxes_by_image[image_item.rel_path].extend(converted)
                continue
            if "bbox" not in annotation:
                # 박스 프로젝트는 다각형을 감싸는 박스로 받는다 (2026-12-07 사용자). 조각이 여럿이면 전부를 감싼다.
                segmentation = annotation.get("segmentation")
                parts = [
                    part for part in segmentation
                    if isinstance(part, list) and len(part) >= 6 and len(part) % 2 == 0
                ] if isinstance(segmentation, list) else []
                if not parts:
                    detail = (
                        "bbox 없이 다각형이 아닌 segmentation만 있는 라벨을 제외했습니다."
                        if segmentation
                        else "bbox가 없는 라벨을 제외했습니다."
                    )
                    issues.append(_issue("broken_label", source_path, detail))
                    continue
                try:
                    class_id = class_id_by_source[int(annotation["category_id"])]
                    # 다각형 프로젝트와 같다: 경계 밖 점은 객체 전체를 무효로 하고, 면적 0 조각은 그 조각만 건너뛴다.
                    bounds = []
                    outlines = []
                    for part in parts:
                        points = normalize_pixel_points(part, *actual)
                        try:
                            bounds.append(polygon_bounds(points))
                        except ValueError:
                            continue
                        outlines.append(points)
                    if not bounds:
                        raise ValueError("다각형의 면적은 0보다 커야 합니다.")
                    left, right = min(cx - w / 2 for cx, _, w, _ in bounds), max(cx + w / 2 for cx, _, w, _ in bounds)
                    top, bottom = min(cy - h / 2 for _, cy, _, h in bounds), max(cy + h / 2 for _, cy, _, h in bounds)
                    box = IRBox(class_id, (left + right) / 2, (top + bottom) / 2, right - left, bottom - top)
                except (KeyError, TypeError, ValueError, OverflowError) as error:
                    issues.append(_issue("broken_label", source_path,
                                         f"라벨 ID {annotation.get('id')!r} 항목을 제외했습니다: {error}"))
                    continue
                polygon_counts[source_path] += 1
                if image_item.rel_path in polygon_samples or len(polygon_samples) < POLYGON_SAMPLE_LIMIT:
                    polygon_samples.setdefault(image_item.rel_path, []).append(tuple(outlines))
                if convert_polygons:
                    boxes_by_image[image_item.rel_path].append(box)
                continue
            try:
                source_class_id = int(annotation["category_id"])
                class_id = class_id_by_source[source_class_id]
                box = _normalized_box(
                    annotation["bbox"],
                    actual[0],
                    actual[1],
                    class_id,
                )
            except (KeyError, TypeError, ValueError) as error:
                issues.append(
                    _issue(
                        "broken_label",
                        source_path,
                        (
                            f"라벨 ID {annotation.get('id')!r} 항목을 제외했습니다: "
                            f"{error}"
                        ),
                    )
                )
                continue
            boxes_by_image[image_item.rel_path].append(box)
        if polygon_skips:
            issues.append(_issue("broken_label", source_path, "제외한 COCO 다각형 라벨: " + "; ".join(
                f"{reason}: {count}" for reason, count in sorted(polygon_skips.items())
            )))
        if polygon_counts[source_path] and not convert_polygons:
            # 박스로 변환하지 않기로 한 업로드 (2026-12-07 사용자 — 변환할지 묻는다): bbox 가 있는 라벨만 남긴다.
            issues.append(_issue("label_type_mismatch", source_path,
                                 f"bbox 없이 다각형만 있는 라벨 {polygon_counts[source_path]}개를 제외했습니다 (박스로 변환하지 않음)."))

    ir_images = tuple(
        IRImage(
            rel_path=rel_path,
            width=dimensions[rel_path][0],
            height=dimensions[rel_path][1],
            boxes=tuple(boxes_by_image.get(rel_path, [])),
        )
        for rel_path in sorted(source_by_image)
        if rel_path in dimensions
    )
    return CocoAdapterResult(
        ir=AnnotationIR(
            images=ir_images,
            classes=normalized.classes,
            class_mappings=normalized.mappings,
        ),
        issues=tuple(issues),
        source_by_image=source_by_image,
        documents=documents,
        polygon_counts={path: count for path, count in polygon_counts.items() if count},
        polygon_samples={path: tuple(objects) for path, objects in polygon_samples.items()},
    )

"""LabelMe JSON to normalized annotation IR, using only uploaded images."""

from __future__ import annotations

import posixpath
from collections import Counter
from dataclasses import dataclass
from pathlib import PurePosixPath, PureWindowsPath

from app.services.annotations_ir import (
    AnnotationIR, IRBox, IRImage, SourceClass, load_decoded_dimensions,
    normalize_pixel_points, normalize_source_classes, polygon_bounds,
)
from app.services.collect import CollectedFile
from app.services.format_detect import load_json_document
from app.services.labels import IssueData


@dataclass(frozen=True)
class LabelMeAdapterResult:
    ir: AnnotationIR
    issues: tuple[IssueData, ...]
    source_by_image: dict[str, str]
    documents: tuple[str, ...]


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
    wrong_type = "rectangle" if label_type == "polygon" else "polygon"
    for path in documents:
        payload = await load_json_document(item_by_path[path].abs_path)
        if isinstance(payload, dict):
            # Drop embedded imageData and unused metadata before reading another document.
            payload = {key: payload.get(key) for key in ("shapes", "imageWidth", "imageHeight", "imagePath")}
        if (not isinstance(payload, dict) or not isinstance(payload.get("shapes"), list)
                or not isinstance(payload.get("imagePath"), str)):
            issues.append(IssueData("broken_label", path, "invalid LabelMe document"))
            continue
        if label_type is not None and any(isinstance(shape, dict) and _shape_type(shape) == wrong_type for shape in payload["shapes"]):
            issues.append(IssueData("label_type_mismatch", path,
                                   f"{wrong_type} annotations in {label_type} project; entire label file rejected"))
            continue
        image = same_stem_matches[path]
        if image is None:
            image = _match_image(path, payload["imagePath"], by_path)
            if image is not None and image.rel_path in reserved_images:
                image = None
        if image is None:
            issues.append(IssueData("label_without_image", path, "LabelMe same-stem image or exact relative imagePath was not found"))
            continue
        if image.rel_path in source_by_image:
            issues.append(IssueData("ignored_file", path, "another LabelMe file already supplies this image"))
            continue
        matched[image.rel_path] = image
        source_by_image[image.rel_path] = path
        payloads[image.rel_path] = payload

    dimensions, failures = await load_decoded_dimensions(list(matched.values()))
    for rel_path, error in failures.items():
        issues.append(IssueData("broken_label", source_by_image[rel_path],
                                f"{rel_path}: actual image dimensions unavailable: {error}"))
    shapes_by_image: dict[str, list[tuple[str, tuple[float, ...], tuple[float, ...] | None]]] = {}
    for rel_path, (width, height) in dimensions.items():
        payload = payloads[rel_path]
        source_path = source_by_image[rel_path]
        declared = (payload.get("imageWidth"), payload.get("imageHeight"))
        if declared != (width, height):
            issues.append(IssueData("broken_label", source_path,
                f"{rel_path}: metadata dimensions {declared!r} differ from decoded dimensions {(width, height)!r}; decoded dimensions used"))
        accepted = shapes_by_image[rel_path] = []
        unsupported: Counter[str] = Counter()
        for index, shape in enumerate(payload["shapes"]):
            if not isinstance(shape, dict):
                issues.append(IssueData("broken_label", source_path, f"shape {index}: invalid shape entry"))
                continue
            kind = _shape_type(shape)
            if kind not in ("polygon", "rectangle"):
                unsupported[str(kind)] += 1
                continue
            try:
                name = shape.get("label")
                if not isinstance(name, str) or not name.strip():
                    raise ValueError("empty or invalid class label")
                pairs = shape.get("points")
                if not isinstance(pairs, list) or not all(isinstance(pair, list) and len(pair) == 2 for pair in pairs):
                    raise ValueError("points must be coordinate pairs")
                points = normalize_pixel_points([v for pair in pairs for v in pair], width, height)
                if kind == "polygon":
                    bounds = polygon_bounds(points)
                    accepted.append((name.strip(), bounds, points))
                else:
                    left, right = min(points[::2]), max(points[::2])
                    top, bottom = min(points[1::2]), max(points[1::2])
                    if right == left or bottom == top:
                        raise ValueError("rectangle must have non-zero size")
                    accepted.append((name.strip(), ((left + right) / 2, (top + bottom) / 2, right - left, bottom - top), None))
            except (TypeError, ValueError, OverflowError) as error:
                issues.append(IssueData("broken_label", source_path, f"shape {index} skipped: {error}"))
        if unsupported:
            detail = ", ".join(f"{kind}: {count}" for kind, count in sorted(unsupported.items()))
            issues.append(IssueData("broken_label", source_path,
                                    f"{sum(unsupported.values())} unsupported LabelMe shape(s) skipped ({detail})"))
    normalized = normalize_source_classes([
        SourceClass(None, name) for shapes in shapes_by_image.values() for name, _, _ in shapes
    ])
    class_ids = {row.name: row.class_id for row in normalized.classes}
    ir_images = tuple(IRImage(rel_path, *dimensions[rel_path], tuple(
        IRBox(class_ids[name], *bounds, points=points) for name, bounds, points in shapes_by_image[rel_path]
    )) for rel_path in sorted(shapes_by_image))
    return LabelMeAdapterResult(AnnotationIR(ir_images, normalized.classes, normalized.mappings),
                                tuple(issues), source_by_image, documents)

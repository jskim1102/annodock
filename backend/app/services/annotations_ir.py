"""Common normalized annotation representation used by import adapters."""

from __future__ import annotations

import asyncio
import math
from bisect import bisect_left
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from contextvars import ContextVar
from dataclasses import dataclass
from operator import attrgetter
from pathlib import Path, PurePosixPath
from typing import Any

from app.services.collect import CollectedFile
from app.services.derive import DERIVE_EXECUTOR, _decoded_rgb


def normalize_pixel_points(points: Sequence[Any], width: int, height: int) -> tuple[float, ...]:
    """Clamp annotation rounding drift up to one pixel, then normalize."""
    if len(points) < 4 or len(points) % 2:
        raise ValueError("각 점에는 x, y 좌표가 필요합니다.")
    normalized = []
    for index, value in enumerate(points):
        number = float(value)
        bound = width if index % 2 == 0 else height
        if not math.isfinite(number) or number < -1 or number > bound + 1:
            raise ValueError("좌표가 이미지 경계를 1픽셀 넘게 벗어났거나 유한한 수가 아닙니다.")
        normalized.append(min(bound, max(0.0, number)) / bound)
    return tuple(normalized)


def polygon_bounds(points: Sequence[float]) -> tuple[float, float, float, float]:
    if len(points) < 6 or len(points) % 2:
        raise ValueError("다각형에는 꼭짓점이 3개 이상 필요합니다.")
    if not all(math.isfinite(value) and 0.0 <= value <= 1.0 for value in points):
        raise ValueError("다각형 좌표는 0~1 범위의 유한한 수여야 합니다.")
    xs, ys = points[::2], points[1::2]
    left, right, top, bottom = min(xs), max(xs), min(ys), max(ys)
    # Translate before the shoelace sum to limit cancellation for small shapes.
    area_twice = math.fsum(
        (xs[i] - left) * (ys[(i + 1) % len(xs)] - top)
        - (xs[(i + 1) % len(xs)] - left) * (ys[i] - top)
        for i in range(len(xs))
    )
    if right == left or bottom == top or abs(area_twice) <= 1e-12:
        raise ValueError("다각형의 면적은 0보다 커야 합니다.")
    return ((left + right) / 2, (top + bottom) / 2, right - left, bottom - top)


@dataclass(frozen=True)
class IssueData:
    kind: str
    path: str
    detail: str


@dataclass(frozen=True)
class IRBox:
    class_id: int
    cx: float
    cy: float
    w: float
    h: float
    points: tuple[float, ...] | None = None

    def __post_init__(self) -> None:
        if self.points is not None:
            polygon_bounds(self.points)
        if self.class_id < 0:
            raise ValueError("클래스 ID는 0 이상이어야 합니다.")
        coordinates = (self.cx, self.cy, self.w, self.h)
        if not all(
            math.isfinite(value) and 0.0 <= value <= 1.0
            for value in coordinates
        ):
            raise ValueError("박스 좌표는 0~1 범위의 유한한 수여야 합니다.")


@dataclass(frozen=True)
class IRImage:
    rel_path: str
    width: int
    height: int
    boxes: tuple[IRBox, ...]

    def __post_init__(self) -> None:
        if not self.rel_path:
            raise ValueError("이미지의 상대 경로가 비어 있습니다.")
        if self.width <= 0 or self.height <= 0:
            raise ValueError("이미지의 너비와 높이는 0보다 커야 합니다.")


@dataclass(frozen=True)
class IRClass:
    class_id: int
    name: str


@dataclass(frozen=True)
class SourceClass:
    source_id: int | None
    name: str


@dataclass(frozen=True)
class ClassMapping:
    source_id: int | None
    source_name: str
    class_id: int


@dataclass(frozen=True)
class NormalizedClasses:
    classes: tuple[IRClass, ...]
    mappings: tuple[ClassMapping, ...]


@dataclass(frozen=True)
class AnnotationIR:
    images: tuple[IRImage, ...]
    classes: tuple[IRClass, ...]
    class_mappings: tuple[ClassMapping, ...]


def normalize_source_classes(
    source_classes: list[SourceClass],
) -> NormalizedClasses:
    if not source_classes:
        return NormalizedClasses(classes=(), mappings=())
    if any(not item.name.strip() for item in source_classes):
        raise ValueError("클래스 이름이 비어 있습니다.")

    has_ids = [item.source_id is not None for item in source_classes]
    if any(has_ids) and not all(has_ids):
        raise ValueError("원본 클래스 목록에 ID가 있는 항목과 이름만 있는 항목이 섞여 있습니다.")

    if all(has_ids):
        by_id: dict[int, str] = {}
        for item in source_classes:
            assert item.source_id is not None
            if item.source_id < 0:
                raise ValueError("원본 클래스 ID는 0 이상이어야 합니다.")
            previous = by_id.setdefault(item.source_id, item.name.strip())
            if previous != item.name.strip():
                raise ValueError(
                    f"원본 클래스 ID {item.source_id}에 서로 다른 이름이 지정되었습니다."
                )
        ordered = [
            SourceClass(source_id=source_id, name=name)
            for source_id, name in sorted(by_id.items())
        ]
    else:
        ordered = [
            SourceClass(source_id=None, name=name)
            for name in sorted({item.name.strip() for item in source_classes})
        ]

    classes = tuple(
        IRClass(class_id=class_id, name=item.name)
        for class_id, item in enumerate(ordered)
    )
    mappings = tuple(
        ClassMapping(
            source_id=item.source_id,
            source_name=item.name,
            class_id=class_id,
        )
        for class_id, item in enumerate(ordered)
    )
    return NormalizedClasses(classes=classes, mappings=mappings)


def safe_image_reference(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.replace("\\", "/")
    path = PurePosixPath(normalized)
    if (
        not normalized
        or normalized.startswith("/")
        or path.is_absolute()
        or ".." in path.parts
        or "\x00" in normalized
    ):
        return None
    return path.as_posix()


class ImageReferenceIndex:
    """Resolve COCO/VOC paths without scanning unrelated images per reference."""

    def __init__(self, items: list[CollectedFile]) -> None:
        self.by_path: dict[str, CollectedFile | None] = {}
        self.by_name: dict[str, list[CollectedFile]] = defaultdict(list)
        for item in items:
            if item.kind != "image":
                continue
            path = item.rel_path
            self.by_path[path] = None if path in self.by_path else item
            self.by_name[PurePosixPath(path).name].append(item)
        for bucket in self.by_name.values():
            if len(bucket) > 1:
                bucket.sort(key=attrgetter("rel_path"))

    def match(
        self, reference: str, *, source_path: str | None = None,
    ) -> CollectedFile | None:
        bucket = self.by_name.get(PurePosixPath(reference).name)
        if not bucket:
            return None
        if len(bucket) == 1:
            return bucket[0]

        suffix = f"/{reference}"
        if source_path is not None:
            parent = PurePosixPath(source_path).parent
            for path in ((parent / reference).as_posix(), reference):
                exact = self.by_path.get(path)
                if exact is not None:
                    return exact

            # The nearest directory with any matches wins. Two matches in
            # that directory are ambiguous even if another split has one.
            for directory in (parent, *parent.parents):
                if directory == PurePosixPath("."):
                    break
                prefix = directory.as_posix() + "/"
                start = bisect_left(bucket, prefix, key=attrgetter("rel_path"))
                match = None
                for index in range(start, len(bucket)):
                    item = bucket[index]
                    if not item.rel_path.startswith(prefix):
                        break
                    if item.rel_path.endswith(suffix):
                        if match is not None:
                            return None
                        match = item
                if match is not None:
                    return match

        match = None
        for item in bucket:
            if item.rel_path == reference or item.rel_path.endswith(suffix):
                if match is not None:
                    return None
                match = item
        return match


def match_image_reference(
    reference: str, images: list[CollectedFile], *, source_path: str | None = None,
) -> CollectedFile | None:
    """Resolve one reference. Batch adapters share a single ImageReferenceIndex."""
    return ImageReferenceIndex(images).match(reference, source_path=source_path)


def _decoded_dimensions(item: CollectedFile) -> tuple[int, int]:
    extension = Path(item.rel_path).suffix.removeprefix(".").lower()
    decoded = _decoded_rgb(item.abs_path, extension)
    try:
        return decoded.size
    finally:
        decoded.close()


# Called with each image path once it was read; lets a long check report progress.
image_checked: ContextVar[Callable[[str], None] | None] = ContextVar("image_checked", default=None)


async def load_decoded_dimensions(
    images: list[CollectedFile],
) -> tuple[dict[str, tuple[int, int]], dict[str, str]]:
    loop = asyncio.get_running_loop()
    dimensions: dict[str, tuple[int, int]] = {}
    failures: dict[str, str] = {}

    async def load(item: CollectedFile) -> None:
        try:
            dimensions[item.rel_path] = await loop.run_in_executor(
                DERIVE_EXECUTOR,
                _decoded_dimensions,
                item,
            )
        except Exception as error:
            failures[item.rel_path] = str(error)
        if (checked := image_checked.get()) is not None:
            checked(item.rel_path)

    for start in range(0, len(images), 64):
        await asyncio.gather(*(load(item) for item in images[start:start + 64]))
    return dimensions, failures


async def checked_image_dimensions(
    matched_images: dict[str, CollectedFile],
    metadata: Mapping[str, tuple[Any, Any] | None],
    source_by_image: dict[str, str],
    issues: list[IssueData],
) -> dict[str, tuple[int, int]]:
    dimensions, failures = await load_decoded_dimensions(list(matched_images.values()))
    for path, detail in failures.items():
        issues.append(IssueData(
            "broken_label", source_by_image[path], f"{path}: 이미지 크기를 읽지 못했습니다: {detail}",
        ))
    for path, actual in dimensions.items():
        declared = metadata.get(path)
        if declared != actual:
            issues.append(IssueData(
                "broken_label", source_by_image[path],
                f"{path}: 메타데이터의 크기 {declared!r}와 실제 크기 {actual!r}가 달라 "
                "실제 이미지 크기를 사용했습니다.",
            ))
    return dimensions


def build_annotation_ir(
    normalized: NormalizedClasses,
    dimensions: dict[str, tuple[int, int]],
    boxes_by_image: dict[str, list[IRBox]],
) -> AnnotationIR:
    return AnnotationIR(
        images=tuple(
            IRImage(path, *dimensions[path], tuple(boxes_by_image.get(path, ())))
            for path in sorted(dimensions)
        ),
        classes=normalized.classes,
        class_mappings=normalized.mappings,
    )

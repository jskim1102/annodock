"""Deterministic upload decision plans for resumable ingestion.

A paused upload asks the user about same-ID class name mismatches and, for a
bbox project, whether polygon labels may be converted to enclosing boxes.
"""

from __future__ import annotations

import hashlib
import json
from typing import Literal, NotRequired, TypedDict


PLAN_VERSION = 2
PolygonAction = Literal["convert", "skip"]
POLYGON_KEY = "polygon_conversion"
POLYGON_ACTIONS = ("convert", "skip")
# The preview stays small enough to live in the job row and the job response.
POLYGON_SAMPLE_OBJECTS = 30
POLYGON_SAMPLE_VERTICES = 200


class ClassEntry(TypedDict):
    class_id: int
    name: str


class ClassNameConflict(TypedDict):
    key: str
    class_id: int
    source_path: str
    project_name: str
    uploaded_name: str


class MappingDefault(TypedDict):
    action: Literal["map", "add"]
    project_class_id: NotRequired[int]


class UploadClassMapping(TypedDict):
    key: str
    uploaded_class_id: int
    uploaded_name: str
    source_path: str
    default: MappingDefault


class PolygonSample(TypedDict):
    image_path: str
    # objects -> parts -> flat normalized x, y pairs
    objects: list[list[list[float]]]
    has_image: bool


class PolygonConversion(TypedDict):
    key: str
    objects: int
    files: int
    fingerprint: str
    # Set once the user has answered; a later pause then asks only about classes.
    decided: NotRequired[PolygonAction]
    sample: NotRequired[PolygonSample]


class ClassResolutionPlan(TypedDict):
    version: int
    revision: str
    mappings: list[UploadClassMapping]
    conflicts: list[ClassNameConflict]
    project_classes: list[ClassEntry]
    uploaded_classes: list[ClassEntry]
    polygon_conversion: NotRequired[PolygonConversion]


class StoredClassResolution(TypedDict):
    key: str
    action: Literal["map", "add", "drop"] | PolygonAction
    project_class_id: NotRequired[int]


def polygon_fingerprint(polygon_counts: dict[str, int]) -> str:
    """Identify the polygon labels a decision was made for, whatever the decision."""

    return hashlib.sha256(
        json.dumps(
            sorted(polygon_counts.items()),
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
    ).hexdigest()


def polygon_sample_objects(objects) -> list[list[list[float]]]:
    """Bound and round preview polygons (objects -> parts -> flat x, y pairs)."""

    sample: list[list[list[float]]] = []
    for parts in list(objects)[:POLYGON_SAMPLE_OBJECTS]:
        outlines: list[list[float]] = []
        for points in parts:
            pairs = list(zip(points[::2], points[1::2]))
            step = max(1, -(-len(pairs) // POLYGON_SAMPLE_VERTICES))
            outlines.append([
                round(value, 5) for pair in pairs[::step] for value in pair
            ])
        sample.append(outlines)
    return sample


def build_class_resolution_plan(
    *,
    dataset_id: int,
    project_id: int,
    project_classes: dict[int, str],
    uploaded_classes: dict[int, str],
    class_sources: dict[int, str],
    polygon_counts: dict[str, int] | None = None,
    polygon_decided: PolygonAction | None = None,
    polygon: PolygonConversion | None = None,
    reconfirm: bool = False,
) -> ClassResolutionPlan:
    """Return the decisions this upload needs from the user.

    Class conflicts are only same-ID name mismatches. ``polygon_counts`` (label
    source -> polygon objects in a bbox project) adds the conversion question.
    """

    project_names = {name: class_id for class_id, name in project_classes.items()}
    conflicts: list[ClassNameConflict] = []
    for class_id, uploaded_name in sorted(uploaded_classes.items()):
        project_name = project_classes.get(class_id)
        if (
            project_name is None
            or project_name == uploaded_name
            or uploaded_name in project_names
        ):
            continue
        conflicts.append(
            {
                "key": f"class:{class_id}",
                "class_id": class_id,
                "source_path": class_sources[class_id],
                "project_name": project_name,
                "uploaded_name": uploaded_name,
            }
        )

    mappings: list[UploadClassMapping] = []
    if conflicts or reconfirm:
        for class_id, name in sorted(uploaded_classes.items()):
            target = project_names.get(name, class_id)
            mappings.append({
                "key": f"upload:{class_id}",
                "uploaded_class_id": class_id,
                "uploaded_name": name,
                "source_path": class_sources[class_id],
                "default": (
                    {"action": "map", "project_class_id": target}
                    if target in project_classes else {"action": "add"}
                ),
            })

    revision_payload: dict[str, object] = {
        "version": PLAN_VERSION,
        "mappings": mappings,
        "dataset_id": dataset_id,
        "project_id": project_id,
        "project_classes": sorted(project_classes.items()),
        "uploaded_classes": sorted(uploaded_classes.items()),
        "class_sources": sorted(class_sources.items()),
        "conflicts": conflicts,
    }
    if polygon_counts:
        polygon = {
            "key": POLYGON_KEY,
            "objects": sum(polygon_counts.values()),
            "files": len(polygon_counts),
            "fingerprint": polygon_fingerprint(polygon_counts),
        }
        if polygon_decided is not None:
            polygon["decided"] = polygon_decided
    if polygon is not None:
        revision_payload["polygon_conversion"] = [
            polygon["fingerprint"],
            polygon.get("decided"),
        ]
    revision = hashlib.sha256(
        json.dumps(
            revision_payload,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    plan: ClassResolutionPlan = {
        "version": PLAN_VERSION,
        "mappings": mappings,
        "revision": revision,
        "conflicts": conflicts,
        "project_classes": [
            {"class_id": class_id, "name": name}
            for class_id, name in sorted(project_classes.items())
        ],
        "uploaded_classes": [
            {"class_id": class_id, "name": name}
            for class_id, name in sorted(uploaded_classes.items())
        ],
    }
    if polygon is not None:
        plan["polygon_conversion"] = polygon
    return plan


def _open_polygon_question(plan: object) -> bool:
    polygon = plan.get(POLYGON_KEY) if isinstance(plan, dict) else None
    return isinstance(polygon, dict) and polygon.get("decided") not in POLYGON_ACTIONS


def validate_class_resolutions(
    plan: ClassResolutionPlan,
    resolutions: object,
) -> dict[int, int | None]:
    """Resolve every upload ID in catalog order. None discards only its labels."""

    if plan.get("version") != PLAN_VERSION or not isinstance(resolutions, list):
        raise ValueError("클래스 선택값이 올바르지 않습니다.")

    project_ids = {row["class_id"] for row in plan["project_classes"]}
    polygon_asked = _open_polygon_question(plan)
    polygon_answered = False
    choices: dict[str, StoredClassResolution] = {}
    for item in resolutions:
        if not isinstance(item, dict):
            raise ValueError("클래스 선택값이 올바르지 않습니다.")
        key = item.get("key")
        action = item.get("action")
        if action != "map" and "project_class_id" in item:
            raise ValueError("프로젝트 클래스 번호는 클래스에 연결할 때만 선택해 주세요.")
        if key == POLYGON_KEY:
            if not polygon_asked or polygon_answered or action not in POLYGON_ACTIONS:
                raise ValueError("다각형 변환 선택값이 올바르지 않습니다.")
            polygon_answered = True
            continue
        if not isinstance(key, str) or action not in ("map", "add", "drop"):
            raise ValueError("클래스 선택값이 올바르지 않습니다.")
        if key in choices:
            raise ValueError("같은 클래스의 선택값이 중복되었습니다.")
        if action == "map":
            target = item.get("project_class_id")
            if type(target) is not int or target not in project_ids:
                raise ValueError("프로젝트에 있는 클래스 번호를 선택해 주세요.")
        choices[key] = item

    if choices.keys() != {row["key"] for row in plan["mappings"]}:
        raise ValueError("업로드 클래스마다 가져올 방법을 선택해 주세요.")
    if polygon_asked and not polygon_answered:
        raise ValueError("다각형 라벨을 박스로 변환할지 선택해 주세요.")

    by_name = {row["name"]: row["class_id"] for row in plan["project_classes"]}
    next_id = max(project_ids, default=-1) + 1
    targets: dict[int, int | None] = {}
    for row in plan["mappings"]:
        choice = choices[row["key"]]
        target = choice.get("project_class_id")
        if choice["action"] == "add":
            name = row["uploaded_name"]
            if name not in by_name:
                by_name[name] = next_id
                next_id += 1
            target = by_name[name]
        targets[row["uploaded_class_id"]] = target
    return targets


def polygon_action(plan: object, resolutions: object) -> PolygonAction | None:
    """Read the polygon decision stored with a job, if one was made."""

    if not isinstance(plan, dict) or plan.get("version") != PLAN_VERSION:
        return None
    polygon = plan.get(POLYGON_KEY)
    if not isinstance(polygon, dict):
        return None
    if isinstance(resolutions, list):
        for item in resolutions:
            if (
                isinstance(item, dict)
                and item.get("key") == POLYGON_KEY
                and item.get("action") in POLYGON_ACTIONS
            ):
                return item["action"]
    decided = polygon.get("decided")
    return decided if decided in POLYGON_ACTIONS else None


def carried_resolutions(
    plan: ClassResolutionPlan,
    stored_plan: object,
    stored_resolutions: object,
) -> list[StoredClassResolution] | None:
    """Carry choices only across the polygon decision itself, never a catalog change."""

    polygon = plan.get(POLYGON_KEY)
    if (
        not polygon
        or polygon.get("decided") not in POLYGON_ACTIONS
        or not isinstance(stored_plan, dict)
        or not isinstance(stored_resolutions, list)
        or any(not isinstance(item, dict) for item in stored_resolutions)
        or not _open_polygon_question(stored_plan)
        or stored_plan[POLYGON_KEY].get("fingerprint") != polygon["fingerprint"]
        or polygon_action(stored_plan, stored_resolutions) != polygon["decided"]
        or stored_plan.get("mappings") != plan["mappings"]
        or stored_plan.get("project_classes") != plan["project_classes"]
    ):
        return None
    return [item for item in stored_resolutions if item.get("key") != POLYGON_KEY]

"""Deterministic upload decision plans for resumable ingestion.

A paused upload asks the user about same-ID class name mismatches and, for a
bbox project, whether polygon labels may be converted to enclosing boxes.
"""

from __future__ import annotations

import hashlib
import json
from typing import Literal, NotRequired, TypedDict


ClassResolutionAction = Literal["use_project", "use_upload"]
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
    revision: str
    conflicts: list[ClassNameConflict]
    project_classes: NotRequired[list[ClassEntry]]
    uploaded_classes: NotRequired[list[ClassEntry]]
    polygon_conversion: NotRequired[PolygonConversion]


class StoredClassResolution(TypedDict):
    key: str
    action: ClassResolutionAction | PolygonAction


class ClassResolutionNameConflict(ValueError):
    """Raised when an upload choice would duplicate a project class name."""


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
) -> ClassResolutionPlan:
    """Return the decisions this upload needs from the user.

    Class conflicts are only same-ID name mismatches. ``polygon_counts`` (label
    source -> polygon objects in a bbox project) adds the conversion question.
    """

    project_names = set(project_classes.values())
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

    revision_payload: dict[str, object] = {
        "dataset_id": dataset_id,
        "project_id": project_id,
        "project_classes": sorted(project_classes.items()),
        "uploaded_classes": sorted(uploaded_classes.items()),
        "class_sources": sorted(class_sources.items()),
        "conflicts": conflicts,
    }
    polygon: PolygonConversion | None = None
    if polygon_counts:
        polygon = {
            "key": POLYGON_KEY,
            "objects": sum(polygon_counts.values()),
            "files": len(polygon_counts),
            "fingerprint": polygon_fingerprint(polygon_counts),
        }
        if polygon_decided is not None:
            polygon["decided"] = polygon_decided
        # Class-only plans keep their historical revision payload.
        revision_payload["polygon_conversion"] = [
            polygon["fingerprint"],
            polygon_decided,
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
) -> dict[str, ClassResolutionAction]:
    """Check one complete answer to ``plan`` and return its class choices.

    The polygon answer is required exactly when the plan still asks for it;
    read it with ``polygon_action``.
    """

    if not isinstance(resolutions, list):
        raise ValueError("클래스 명칭 선택값이 올바르지 않습니다.")

    expected_keys = {conflict["key"] for conflict in plan["conflicts"]}
    polygon_asked = _open_polygon_question(plan)
    polygon_answered = False
    actions: dict[str, ClassResolutionAction] = {}
    for item in resolutions:
        if not isinstance(item, dict):
            raise ValueError("클래스 명칭 선택값이 올바르지 않습니다.")
        key = item.get("key")
        action = item.get("action")
        if key == POLYGON_KEY:
            if (
                not polygon_asked
                or polygon_answered
                or action not in POLYGON_ACTIONS
            ):
                raise ValueError("다각형 변환 선택값이 올바르지 않습니다.")
            polygon_answered = True
            continue
        if not isinstance(key, str) or action not in {
            "use_project",
            "use_upload",
        }:
            raise ValueError("클래스 명칭 선택값이 올바르지 않습니다.")
        if key in actions:
            raise ValueError("같은 클래스의 선택값이 중복되었습니다.")
        actions[key] = action

    if set(actions) != expected_keys:
        raise ValueError("모든 클래스 오류의 명칭을 선택해 주세요.")
    if polygon_asked and not polygon_answered:
        raise ValueError("다각형 라벨을 박스로 변환할지 선택해 주세요.")
    return actions


def polygon_action(plan: object, resolutions: object) -> PolygonAction | None:
    """Read the polygon decision stored with a job, if one was made."""

    polygon = plan.get(POLYGON_KEY) if isinstance(plan, dict) else None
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
    """Move stored answers onto a plan rebuilt under the polygon decision.

    Skipping polygon labels can drop classes, so the rebuilt plan's revision
    differs from the one the user answered. Answers carry over only when the
    decision covers the same polygon labels and every remaining class question
    is unchanged; otherwise return None and ask again.
    """

    polygon = plan.get(POLYGON_KEY)
    stored_polygon = (
        stored_plan.get(POLYGON_KEY) if isinstance(stored_plan, dict) else None
    )
    if (
        polygon is None
        or polygon.get("decided") not in POLYGON_ACTIONS
        or not isinstance(stored_polygon, dict)
        or stored_polygon.get("fingerprint") != polygon["fingerprint"]
        or not isinstance(stored_resolutions, list)
    ):
        return None
    stored_conflicts = {
        conflict.get("key"): conflict
        for conflict in stored_plan.get("conflicts", [])
        if isinstance(conflict, dict)
    }
    stored_actions = {
        item.get("key"): item.get("action")
        for item in stored_resolutions
        if isinstance(item, dict) and item.get("key") != POLYGON_KEY
    }
    carried: list[StoredClassResolution] = []
    for conflict in plan["conflicts"]:
        key = conflict["key"]
        if stored_conflicts.get(key) != conflict or key not in stored_actions:
            return None
        carried.append({"key": key, "action": stored_actions[key]})
    return carried


def project_renames_for_resolutions(
    plan: ClassResolutionPlan,
    actions: dict[str, ClassResolutionAction],
    project_classes: dict[int, str],
) -> dict[int, str]:
    """Validate and return project-wide renames selected by the user."""

    name_owner = {
        name: class_id for class_id, name in project_classes.items()
    }
    renames: dict[int, str] = {}
    for conflict in plan["conflicts"]:
        class_id = conflict["class_id"]
        current_name = project_classes.get(class_id)
        if current_name != conflict["project_name"]:
            raise ClassResolutionNameConflict(
                "프로젝트 클래스가 변경되었습니다. 다시 확인해 주세요."
            )
        if actions[conflict["key"]] != "use_upload":
            continue
        uploaded_name = conflict["uploaded_name"]
        conflicting_id = name_owner.get(uploaded_name)
        if conflicting_id is not None and conflicting_id != class_id:
            raise ClassResolutionNameConflict(
                "업로드 클래스명이 다른 프로젝트 클래스와 중복됩니다."
            )
        renames[class_id] = uploaded_name
        name_owner.pop(current_name, None)
        name_owner[uploaded_name] = class_id
    return renames

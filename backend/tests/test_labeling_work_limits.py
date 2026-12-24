import asyncio
import math
import threading
from time import perf_counter

import pytest
from sqlalchemy import update

from app.models import LabelingTask
from app.routers import labeling_work
from app.routers.annotations import BoxInput
from app.services.labeling_diff import label_diff
from tests.test_labeling_work import (
    REVIEW, WORK, market_admin, no_faces, save, shape, start, studio, submit, task_url,
)

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("no_faces")]


def star(n, cx=0.5, radius=0.3):
    points = []
    for k in range(n):
        angle = math.tau * k / n
        r = radius if k % 2 else radius * 0.55
        points.extend((cx + r * math.cos(angle), 0.5 + r * math.sin(angle)))
    return BoxInput(class_id=0, points=points).model_dump()


async def set_base(app, task, boxes):
    async with app.state.session_factory() as session:
        await session.execute(update(LabelingTask).where(LabelingTask.id == task["task_id"])
                              .values(base_boxes=boxes, boxes=boxes))
        await session.commit()


async def test_only_submission_and_review_compare_labels(client, studio, monkeypatch, app):
    calls = []

    def compare(base, boxes):
        calls.append((threading.current_thread().name, app.state.engine.pool.checkedout()))
        return label_diff(base, boxes)

    monkeypatch.setattr(labeling_work, "label_diff", compare)
    row, _, a, _ = await studio()
    task = await start(client, row, a)
    task = await save(client, task, a, [shape(False, cx=0.501)])
    opened = await client.get(task_url(task), headers=a)
    assert calls == []
    assert task["changed"] and opened.json()["changed"]
    url = task_url(task) + "/submit"
    assert (await client.post(url, headers=a, json={"version": 1})).json() == {"detail": {"code": "confirm_empty"}}
    result = await client.post(url, headers=a, json={"version": 1, "confirm_empty": True})
    assert (await client.get(f"{REVIEW}/submissions/{result.json()['submission_id']}")).status_code == 200
    assert len(calls) == 3
    assert all(name.startswith("labeling-diff") and connections == 0 for name, connections in calls)


async def test_concurrent_save_during_comparison(client, studio, monkeypatch, app):
    row, _, a, b = await studio(2)
    task = await save(client, await start(client, row, a), a, [])
    entered, release = threading.Event(), threading.Event()

    def paused(base, boxes):
        entered.set()
        assert release.wait(5)
        return label_diff(base, boxes)

    monkeypatch.setattr(labeling_work, "label_diff", paused)
    pending = asyncio.create_task(client.post(task_url(task) + "/submit", headers=a, json={"version": 1}))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        assert app.state.engine.pool.checkedout() == 0
        async with asyncio.timeout(3):
            other = await start(client, row, b)
            await save(client, other, b, [])
            updated = await save(client, task, a, [shape(False, width=0.2)])
    finally:
        release.set()
        response = await pending
    assert response.status_code == 409
    assert response.json()["detail"] == {"code": "version_conflict", "current": {
        "version": updated["version"], "boxes": updated["boxes"], "changed": True,
    }}


@pytest.mark.parametrize("polygon", [False, True])
async def test_limit_counts_only_edits(client, studio, polygon):
    row, _, a, _ = await studio(polygon=polygon)
    task = await start(client, row, a)
    at_limit = [star(10_000)] if polygon else task["boxes"] * 500
    too_many = [star(10_001)] if polygon else task["boxes"] * 501
    task = await save(client, task, a, task["boxes"] + at_limit)
    response = await client.put(task_url(task) + "/draft", headers=a,
                                json={"boxes": task["boxes"][:1] + too_many, "version": 1})
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["code"] == "too_many_labels" and "도형" in detail["message"]
    assert (await client.get(task_url(task), headers=a)).json()["version"] == 1


def viewer_roundtrip(box, width=1379, height=773):
    # Viewer.fromDto and toDto pass through pixel coordinates.
    x = (box["cx"] - box["w"] / 2) * width
    y = (box["cy"] - box["h"] / 2) * height
    left, right = max(0, x), min(width, x + box["w"] * width)
    top, bottom = max(0, y), min(height, y + box["h"] * height)
    points = box["points"]
    if points:
        pixels = [v * (height if i % 2 else width) for i, v in enumerate(points)]
        points = [min(1, max(0, v / (height if i % 2 else width))) for i, v in enumerate(pixels)]
    return dict(class_id=box["class_id"], cx=(left + right) / (2 * width), cy=(top + bottom) / (2 * height),
                w=(right - left) / width, h=(bottom - top) / height, points=points)


@pytest.mark.parametrize("polygon", [False, True])
async def test_oversized_baseline_roundtrip(client, app, studio, polygon):
    row, _, a, _ = await studio(4, polygon=polygon)
    task = await start(client, row, a)
    base = [star(20, cx=0.45 + i / 5000) if polygon else shape(False, cx=0.45 + i / 5000) for i in range(501)]
    boxes = [viewer_roundtrip(box) for box in base]
    assert [BoxInput.model_validate(box).model_dump() for box in boxes] != base
    edit = shape(polygon, cx=0.25)
    for draft, expected in [(boxes + [edit], ["added"]), ([edit, *boxes[1:]], ["changed"]),
                            (boxes[:-1], ["deleted"]), (boxes, [])]:
        await set_base(app, task, base)
        task = await save(client, task, a, draft)
        assert task["changed"]
        response = await client.post(task_url(task) + "/submit", headers=a,
                                     json={"version": task["version"], "confirm_empty": not expected})
        assert response.status_code == 200
        detail = (await client.get(f"{REVIEW}/submissions/{response.json()['submission_id']}")).json()
        assert len(detail["diff"]) == max(len(draft), len(base))
        assert [item["kind"] for item in detail["diff"] if item["kind"] != "same"] == expected
        task = response.json()["next"]


async def test_full_polygon_comparison_keeps_api_responsive(client, studio, monkeypatch, app):
    row, _, a, b = await studio(2, polygon=True)
    task = await start(client, row, a)
    await set_base(app, task, [star(20, 0.45 + i / 5000) for i in range(500)])
    boxes = [star(20, 0.45 + i / 5000, radius=0.24) for i in range(500)]
    started = threading.Event()
    times = []
    main = threading.get_ident()

    def measure(base, submitted):
        assert threading.get_ident() != main
        times.append(perf_counter())
        started.set()
        diff = label_diff(base, submitted)
        times.append(perf_counter())
        return diff

    monkeypatch.setattr(labeling_work, "label_diff", measure)
    task = await save(client, task, a, boxes)
    pending = asyncio.create_task(submit(client, task, a))
    assert await asyncio.to_thread(started.wait, 3)
    responses = [perf_counter()]
    assert (await client.get(WORK + "/me", headers=b)).status_code == 200
    responses.append(perf_counter())
    other = await start(client, row, b)
    responses.append(perf_counter())
    await save(client, other, b, [])
    responses.append(perf_counter())
    await pending
    longest = max(end - start for start, end in zip(responses, responses[1:]))
    elapsed = times[1] - times[0]
    print(f"500 x 20 vs 500 x 20 polygon comparison {elapsed:.3f}s, longest concurrent API {longest:.3f}s")
    assert times[0] <= responses[0] < responses[-1] <= times[1]
    assert elapsed < 10 and longest < 2


async def test_clipped_boxes_match_viewer_and_do_not_use_limits(client, studio, app):
    row, _, a, _ = await studio()
    task = await start(client, row, a)
    original = [dict(shape(False, cx=x, width=0.2), cy=y, h=0.3)
                for x, y in [(0.05, 0.5), (0.95, 0.5), (0.5, 0.05), (0.5, 0.95)]]
    clipped = [viewer_roundtrip(box) for box in original]
    assert clipped != original
    await set_base(app, task, original)
    task = await save(client, task, a, clipped + [shape(False)] * 500)
    task = await save(client, task, a, clipped)
    assert task["changed"]
    unchanged = await client.post(task_url(task) + "/submit", headers=a, json={"version": task["version"]})
    assert unchanged.status_code == 409 and unchanged.json()["detail"]["code"] == "confirm_empty"
    # The same clipping applies to the submitted side and to duplicate checks.
    assert all(item["kind"] == "same" for item in label_diff(clipped, original))
    assert sum(item["counted"] for item in label_diff([], [clipped[0], original[0]])) == 1
    clipped[0] = {**clipped[0], "w": 0.07}
    result = await submit(client, await save(client, task, a, clipped), a)
    review = (await client.get(f"{REVIEW}/submissions/{result['submission_id']}")).json()
    assert review["credits"] == 10
    assert [(item["kind"], item["counted"]) for item in review["diff"]] == [
        ("changed", True), ("same", False), ("same", False), ("same", False),
    ]


async def test_only_original_zero_area_boxes_are_allowed(client, app, studio):
    listing, _, a, _ = await studio()
    task = await start(client, listing, a)
    zero = [shape(False, width=0), {**shape(False, cx=0.2), "h": 0}]
    await set_base(app, task, zero)
    unchanged = [viewer_roundtrip(box) for box in reversed(zero)]
    task = await save(client, task, a, [*unchanged, shape(False)])
    for extra in (zero[0], {**zero[1], "cx": 0.3}):
        invalid = await client.put(task_url(task) + "/draft", headers=a,
                                   json={"version": task["version"], "boxes": [*unchanged, extra]})
        assert invalid.status_code == 422 and "면적" in invalid.json()["detail"]
    sent = await submit(client, task, a)
    detail = (await client.get(f"{REVIEW}/submissions/{sent['submission_id']}")).json()
    assert detail["counted_objects"] == 1


async def test_comparison_slot_is_per_user_and_released_on_failure(client, studio, monkeypatch):
    listing, _, a, b = await studio(2)
    task = await save(client, await start(client, listing, a), a, [])
    other = await save(client, await start(client, listing, b), b, [])
    entered, release = threading.Event(), threading.Event()

    def failing(base, boxes):
        if not entered.is_set():
            entered.set()
            assert release.wait(5)
            raise RuntimeError("failed comparison")
        return label_diff(base, boxes)

    monkeypatch.setattr(labeling_work, "label_diff", failing)
    url = task_url(task) + "/submit"
    pending = asyncio.create_task(client.post(url, headers=a, json={"version": task["version"]}))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        async with asyncio.timeout(3):
            repeated = await client.post(url, headers=a, json={"version": task["version"]})
            assert repeated.status_code == 409
            detail = repeated.json()["detail"]
            assert detail["code"] == "comparing" and "비교" in detail["message"]
            await submit(client, other, b)
    finally:
        release.set()
        with pytest.raises(RuntimeError, match="failed comparison"):
            await pending
    await submit(client, task, a)

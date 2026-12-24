from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.exc import DBAPIError, IntegrityError

from app.db import create_engine, create_session_factory, get_session
from app.models import (
    Annotation, Dataset, Image, LabelingCredit, LabelingSubmission, LabelingTask, ProjectClass,
    WorkspaceMember, WorkspaceStorage,
)
from app.routers import admin
from app.services.admin import AuthDirectoryUser
from app.services.assignments import dataset_progress
from app.services.labels import yolo_line
from tests.conftest import TEST_DATABASE_URL
from tests.test_labeling_market import ADMIN, PUBLIC, labeling_import, no_faces, unlabeled_source
from tests.test_labeling_work_diff import shape
from tests.test_market_import import label, market_admin, picture

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("no_faces")]
WORK = "/api/labeling-work"
REVIEW = "/api/admin/labeling-work"


@pytest.fixture
def studio(client, app, market_admin, auth_headers, monkeypatch):
    async def create(count=1, *, polygon=False, unlabeled=False):
        folder = market_admin / "test-studio"
        for index in range(count):
            picture(folder, f"{index}.jpg")
            coords = ".3 .3 .7 .3 .7 .7 .3 .7" if polygon else ".5 .5 .4 .4"
            if not unlabeled:
                label(folder, f"{index}.txt", f"0 {coords}\n")
        label(folder, "classes.txt", "person\n")
        await labeling_import(client, app, folder.name, "polygon" if polygon else "bbox")
        listing, = (await client.get(ADMIN)).json()["listings"]
        listing_id = listing["id"]
        if unlabeled:
            assert not listing["classes"]
            added = await client.post(f"{REVIEW}/listings/{listing_id}/classes", json={"name": "person"})
            assert added.status_code == 200
        else:
            assert listing["classes"] == [{"class_id": 0, "name": "person"}]
        assert (await client.patch(f"{ADMIN}/{listing_id}", json={"status": "published"})).status_code == 200
        # The ledger survives dataset cleanup, so each fixture has its own participants.
        participant = 100_000 + listing_id * 2

        async def directory(_url):
            return [AuthDirectoryUser(participant, "tester@example.org", "tester", datetime.now(timezone.utc), ())]

        monkeypatch.setattr(admin, "load_auth_directory", directory)
        return listing, participant, auth_headers(participant), auth_headers(participant + 1)

    return create


def start_url(listing):
    return f"{WORK}/listings/{listing['id']}/start"


def task_url(task):
    return f"{WORK}/tasks/{task['task_id']}"


async def start(client, listing, headers):
    response = await client.post(start_url(listing), headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


async def save(client, task, headers, boxes):
    response = await client.put(task_url(task) + "/draft", headers=headers,
                                json={"version": task["version"], "boxes": boxes})
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["version"] == task["version"] + 1
    return {**task, "boxes": boxes, **data}


async def submit(client, task, headers):
    response = await client.post(task_url(task) + "/submit", headers=headers, json={"version": task["version"]})
    assert response.status_code == 200, response.text
    return response.json()


async def annotations(app, image_id):
    async with app.state.session_factory() as session:
        return (await session.execute(select(
            Annotation.class_id, Annotation.cx, Annotation.cy, Annotation.w, Annotation.h,
            Annotation.points, Annotation.serialized_bytes,
        ).where(Annotation.image_id == image_id).order_by(Annotation.id))).all()


async def test_classes_publish_and_price_validation(client, app, market_admin, auth_headers):
    folder = market_admin / "test-studio-labels"
    unlabeled_source(folder, 1)
    await labeling_import(client, app, folder.name)
    row, = (await client.get(ADMIN)).json()["listings"]
    edit = f"{ADMIN}/{row['id']}"
    classes = f"{REVIEW}/listings/{row['id']}/classes"
    assert row["classes"] == []
    assert (await client.post(start_url(row), headers=auth_headers(2))).status_code == 404
    denied = await client.patch(edit, json={"status": "published"})
    assert denied.status_code == 422 and denied.json()["detail"] == "클래스가 없는 항목은 공개할 수 없습니다."
    assert (await client.post(classes, json={"name": " "})).status_code == 422
    assert (await client.post(classes, json={"name": "차량"}, headers=auth_headers(2))).status_code == 403
    result = await client.post(classes, json={"name": " 차량 "})
    assert result.json() == {"classes": [{"name": "차량", "class_id": 0}]}
    assert (await client.post(classes, json={"name": "차량"})).status_code == 409
    for field in ("price_object", "price_empty"):
        for invalid in (-1, 0.2, True, "4", None):
            assert (await client.patch(edit, json={field: invalid})).status_code == 422
    result = await client.patch(edit, json={"status": "published", "price_empty": 0, "price_object": 0})
    assert result.status_code == 200 and result.json()["classes"] == [{"name": "차량", "class_id": 0}]
    task = await start(client, row, auth_headers(2))
    assert task["prices"] == {"object": 0, "empty": 0} and task["boxes"] == []


@pytest.mark.parametrize("polygon", [False, True])
async def test_submit_review_credit_and_dataset_counters(client, app, studio, polygon):
    row, user_id, a, b = await studio(2, polygon=polygon)
    task = await start(client, row, a)
    path = task_url(task)
    assert task["prices"] == {"object": 10, "empty": 2} and not task["changed"]
    assert task["image"] == {"width": 100, "height": 80} and len(task["boxes"]) == 1
    assert task["label_type"] == row["label_type"] and task["classes"] == row["classes"]
    assert await start(client, row, a) == task
    async with app.state.session_factory() as session:
        image_id = (await session.get(LabelingTask, task["task_id"])).image_id
        dataset = await session.get(Dataset, row["dataset_id"])
        assert (await session.get(Image, image_id)).label_status == "labeled"
        storage = (await session.get(WorkspaceStorage, dataset.workspace_id)).bytes_used
    before = await annotations(app, image_id)
    public, = (await client.get(PUBLIC)).json()["listings"]
    assert public["remaining"] == 1 and public["price_object"] == 10 and public["price_empty"] == 2
    edit = await client.patch(f"{ADMIN}/{row['id']}", json={"price_object": 17, "price_empty": 5})
    assert edit.status_code == 200
    for bad in ([shape(not polygon)], [shape(polygon, category=99)], [{"class_id": 0, "points": [0, 0]}]):
        assert (await client.put(path + "/draft", headers=a, json={"version": 0, "boxes": bad})).status_code == 422
    boxes = task["boxes"] + [shape(polygon, cx=0.1, width=0.1), shape(polygon, cx=0.9, width=0.1)]
    task = await save(client, task, a, boxes)
    assert task["changed"] and (await client.get(path, headers=a)).json() == task
    for method, suffix, extra in [("PUT", "/draft", {"boxes": []}), ("POST", "/submit", {}), ("POST", "/skip", {})]:
        conflict = await client.request(method, path + suffix, headers=a, json={"version": 0, **extra})
        assert conflict.status_code == 409
        assert conflict.json()["detail"] == {"code": "version_conflict", "current": {"version": 1, "boxes": boxes, "changed": True}}
    fake = await client.post(path + "/submit", headers=a, json={"version": 1, "counted_objects": 20, "credits": 200})
    assert fake.status_code == 422
    result = await submit(client, task, a)
    assert result["next"]["prices"] == {"object": 17, "empty": 5}
    assert (await client.get(path, headers=a)).status_code == 404
    assert await annotations(app, image_id) == before
    assert (await client.get(WORK + "/me", headers=a)).json()["credits"] == 0
    url = f"{REVIEW}/submissions/{result['submission_id']}"
    pending, = (await client.get(REVIEW + "/submissions", params={"listing_id": row["id"]})).json()["submissions"]
    detail = (await client.get(url)).json()
    assert detail["user"] == {"user_id": user_id, "name": "tester", "email": "tester@example.org"}
    assert detail["prices"] == task["prices"] and detail["image"] == task["image"]
    assert detail["classes"] == task["classes"] and detail.items() >= pending.items()
    assert [(d["kind"], d["counted"]) for d in detail["diff"]] == [("same", False), ("added", True), ("added", True)]
    assert (await client.get(url + "/image")).status_code == 200
    approved = (await client.post(url + "/approve")).json()
    assert approved["status"] == "approved" and approved["reviewed_at"]
    assert approved["counted_objects"] == 2 and approved["credits"] == 20
    assert (await client.post(url + "/reject", json={"reason": "late"})).status_code == 409
    assert (await client.post(start_url(row), headers=b)).json()["detail"] == {"code": "none_left"}
    assert (await client.get(PUBLIC)).json()["listings"][0]["remaining"] == 0
    history = (await client.get(WORK + "/me", headers=a)).json()
    assert history["credits"] == 20 and history["counts"] == {"pending": 0, "approved": 1, "rejected": 0}
    assert history["submissions"][0]["status"] == "approved"
    totals = (await client.get(REVIEW + "/users")).json()["users"]
    assert {**detail["user"], "approved_images": 1, "approved_objects": 2, "credits": 20} in totals
    saved = await annotations(app, image_id)
    assert len(saved) == len(boxes)
    for box, actual in zip(boxes, saved):
        assert dict(actual._mapping) == {
            **box, "serialized_bytes": len(yolo_line(box["class_id"], box["points"] or (
                box["cx"], box["cy"], box["w"], box["h"],
            )).encode()),
        }
    async with app.state.session_factory() as session:
        image = await session.get(Image, image_id)
        assert image.box_count == 3 and image.version == 1 and image.is_modified
        assert (await session.get(Dataset, dataset.id)).annotation_count == 4
        assert (await session.get(WorkspaceStorage, dataset.workspace_id)).bytes_used == storage


async def race(app, client, url, headers, **kwargs):
    """Hold a different PostgreSQL connection in each request at the same barrier."""
    engines = [create_engine(TEST_DATABASE_URL) for _ in range(2)]
    factories = iter(create_session_factory(engine) for engine in engines)
    barrier = asyncio.Barrier(2)
    connections = set()

    async def separate_session():
        async with next(factories)() as session:
            connections.add(await session.scalar(select(func.pg_backend_pid())))
            await asyncio.wait_for(barrier.wait(), timeout=5)
            yield session

    app.dependency_overrides[get_session] = separate_session
    try:
        responses = await asyncio.gather(*(client.post(url, headers=h, **kwargs) for h in headers))
        assert len(connections) == 2
        return responses
    finally:
        del app.dependency_overrides[get_session]
        for engine in engines:
            await engine.dispose()


async def test_simultaneous_allocation_and_approval(client, app, studio):
    row, user_id, a, b = await studio(2)
    first, second = await race(app, client, start_url(row), [a, b])
    assert first.status_code == second.status_code == 200
    task = first.json()
    async with app.state.session_factory() as session:
        assignments = list(await session.scalars(select(LabelingTask).where(LabelingTask.listing_id == row["id"])))
        assert len(assignments) == len({t.image_id for t in assignments}) == 2
        with pytest.raises(IntegrityError):
            session.add(LabelingTask(listing_id=row["id"], listing_title="duplicate", user_id=user_id + 2,
                                     image_id=assignments[0].image_id, boxes=[], base_boxes=[], price_object=1,
                                     price_empty=1))
            await session.flush()
    assert (await client.post(task_url(task) + "/submit", headers=a, json={"version": 0})).json() == {
        "detail": {"code": "confirm_empty"},
    }
    assert (await client.patch(f"{ADMIN}/{row['id']}", json={"price_empty": 999})).status_code == 200
    submitted = await race(app, client, task_url(task) + "/submit", [a, a], json={"version": 0, "confirm_empty": True})
    assert sorted(r.status_code for r in submitted) in ([200, 404], [200, 409])
    async with app.state.session_factory() as session:
        assert await session.scalar(select(func.count()).select_from(LabelingSubmission).where(
            LabelingSubmission.task_id == task["task_id"])) == 1
    result = next(r.json() for r in submitted if r.status_code == 200)
    assert result["next"] is None
    sid = result["submission_id"]
    approved = await race(app, client, f"{REVIEW}/submissions/{sid}/approve", [{}, {}])
    assert sorted(r.status_code for r in approved) == [200, 409]
    assert (await client.post(start_url(row), headers=a)).status_code == 409
    assert (await client.get(WORK + "/me", headers=a)).json()["credits"] == 2
    async with app.state.session_factory() as session:
        assert list(await session.scalars(select(LabelingCredit.credits).where(LabelingCredit.user_id == user_id))) == [2]
        with pytest.raises(IntegrityError):
            await session.execute(insert(LabelingCredit).values(user_id=user_id, submission_id=sid, credits=2))
        await session.rollback()
        for statement in (update(LabelingCredit).values(credits=0), delete(LabelingCredit)):
            with pytest.raises(DBAPIError, match="append-only"):
                await session.execute(statement.where(LabelingCredit.submission_id == sid))
            await session.rollback()
        await session.execute(delete(Dataset).where(Dataset.id == row["dataset_id"]))
        assert (await session.get(LabelingCredit, sid)).credits == 2


async def test_same_participant_resume_expiry_skip_and_late_writes(client, app, studio):
    row, _, a, b = await studio()
    first, second = await race(app, client, start_url(row), [a, a])
    assert first.status_code == second.status_code == 200 and first.json() == second.json()
    task = first.json()
    path = task_url(task)
    async with app.state.session_factory() as session:
        assigned = await session.get(LabelingTask, task["task_id"])
        remaining = assigned.expires_at - await session.scalar(select(func.now()))
        assert timedelta(hours=23, minutes=59) < remaining <= timedelta(hours=24)
        image_id = assigned.image_id
    before = await annotations(app, image_id)
    task = await save(client, task, a, [])
    async with app.state.session_factory() as session:
        await session.execute(update(LabelingTask).where(LabelingTask.id == task["task_id"])
                              .values(expires_at=func.now() - timedelta(seconds=1)))
        await session.commit()
    assert (await client.get(PUBLIC)).json()["listings"][0]["remaining"] == 1
    assert (await client.get(path, headers=a)).status_code == 404
    assert (await client.get(path + "/image", headers=a)).status_code == 404
    assert (await client.get(WORK + "/me", headers=a)).json()["active"] == []
    late = await client.put(path + "/draft", headers=a, json={"version": 1, "boxes": []})
    assert late.status_code == 410 and late.json()["detail"]["code"] == "expired"
    replacement = await start(client, row, b)
    assert len(replacement["boxes"]) == 1 and replacement["task_id"] != task["task_id"]
    late = await client.post(path + "/submit", headers=a, json={"version": 1})
    assert late.status_code == 410 and late.json()["detail"]["code"] == "expired"
    assert await annotations(app, image_id) == before
    saved = await save(client, replacement, b, [])
    assert (await client.post(task_url(replacement) + "/skip", headers=b, json={"version": saved["version"]})).json() == {"next": None}
    assert (await client.post(start_url(row), headers=b)).status_code == 409
    assert (await start(client, row, a))["boxes"] == replacement["boxes"]
    assert await annotations(app, image_id) == before


@pytest.mark.parametrize("returned_first", [False, True])
async def test_returned_work_preserves_current_draft(client, app, studio, returned_first):
    row, _, a, b = await studio(3)
    task = await start(client, row, a)
    async with app.state.session_factory() as session:
        image_id = (await session.get(LabelingTask, task["task_id"])).image_id
    before = await annotations(app, image_id)
    changed = await save(client, task, a, [])
    assert changed["changed"]
    result = await submit(client, changed, a)
    first_url = f"{REVIEW}/submissions/{result['submission_id']}"
    next_draft = await save(client, result["next"], a, [shape(False, width=0.2)])
    assert (await client.post(first_url + "/reject", json={"reason": "  "})).status_code == 422
    rejected = (await client.post(first_url + "/reject", json={"reason": " 다시 확인 "})).json()
    assert rejected["status"] == "rejected" and rejected["reject_reason"] == "다시 확인"
    assert rejected["counted_objects"] == 0 and rejected["credits"] == 2
    assert (await client.post(first_url + "/approve")).status_code == 409
    assert await annotations(app, image_id) == before
    assert await start(client, row, a) == next_draft
    returned = (await client.get(task_url(task), headers=a)).json()
    assert (await client.get(task_url(task) + "/image", headers=a)).status_code == 200
    assert returned["task_id"] == task["task_id"] and returned["reject_reason"] == "다시 확인"
    assert returned["boxes"] == []
    assert datetime.fromisoformat(returned["expires_at"]) - datetime.fromisoformat(rejected["reviewed_at"]) == timedelta(hours=24)
    assert (await client.get(task_url(returned), headers=b)).status_code == 404
    me = (await client.get(WORK + "/me", headers=a)).json()
    assert me["credits"] == 0 and me["counts"]["rejected"] == 1
    assert [item["task_id"] for item in me["active"]] == [task["task_id"], next_draft["task_id"]]
    continued = await save(client, next_draft, a, [shape(False, width=0.25)])
    if not returned_first:
        assert (await submit(client, continued, a))["next"] == returned
    fixed = await save(client, returned, a, [shape(False, width=0.2)])
    second = await submit(client, fixed, a)
    if returned_first:
        assert second["next"] == continued
        following = (await submit(client, continued, a))["next"]
    else:
        following = second["next"]
    assert following["task_id"] not in {task["task_id"], continued["task_id"]}
    assert following["reject_reason"] is None
    assert second["submission_id"] != result["submission_id"]
    assert (await client.get(first_url)).json()["diff"][0]["kind"] == "deleted"
    approved = await client.post(f"{REVIEW}/submissions/{second['submission_id']}/approve")
    assert approved.status_code == 200 and approved.json()["credits"] == 10
    me = (await client.get(WORK + "/me", headers=a)).json()
    assert me["counts"] == {"pending": 1, "approved": 1, "rejected": 1}
    assert me["credits"] == 10 and (await annotations(app, image_id))[0].w == 0.2


async def test_owner_privacy_storage_boundary_and_unpublishing(client, app, studio):
    row, user_id, a, b = await studio(2)
    task = await start(client, row, a)
    path = task_url(task)
    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, row["dataset_id"])
        image = await session.get(Image, (await session.get(LabelingTask, task["task_id"])).image_id)
        assert not await session.scalar(select(WorkspaceMember).where(WorkspaceMember.user_id == user_id))
        storage = app.state.settings.storage_dir
        saved = (storage / (image.display_path or image.file_path)).read_bytes()
        assert not {"image_id", "filename", "file_path", "source_folder", "dataset_id", "user_id"} & task.keys()
        assert set(task["image"]) == {"width", "height"}
        response = await client.get(path + "/image", headers=a)
        assert response.content == saved
        assert "content-disposition" not in response.headers
        assert response.headers["cache-control"] == "private, no-store"
        image.display_path = "../outside-storage.jpg"
        (storage.parent / "outside-storage.jpg").write_bytes(b"secret")
        await session.commit()
        assert (await client.get(path + "/image", headers=a)).status_code == 404
    async with httpx.AsyncClient(transport=client._transport, base_url="http://test") as guest:
        assert (await guest.post(start_url(row))).status_code == 401
        assert (await guest.put(path + "/draft", json={"version": 0, "boxes": []})).status_code == 401
        assert (await guest.post(path + "/submit", json={"version": 0})).status_code == 401
        assert (await guest.post(path + "/skip")).status_code == 401
        assert (await guest.get(path + "/image")).status_code == 401
        assert (await guest.get(WORK + "/me")).status_code == 401
    for method, suffix, body in [("GET", "", None), ("GET", "/image", None), ("POST", "/skip", {"version": 0}),
                                 ("PUT", "/draft", {"version": 0, "boxes": []}), ("POST", "/submit", {"version": 0})]:
        denied = await client.request(method, path + suffix, headers=b, json=body)
        assert denied.status_code == 404
    for endpoint in (f"/api/images/{image.id}", f"/api/images/{image.id}/file", f"/api/images/{image.id}/annotations",
                     f"/api/datasets/{dataset.id}", f"/api/datasets/{dataset.id}/images", f"/api/datasets/{dataset.id}/classes"):
        assert (await client.get(endpoint, headers=a)).status_code == 404
    assert (await client.get(f"/api/datasets/{dataset.id}", headers={**a, "X-Workspace-Id": str(dataset.workspace_id)})).status_code == 404
    assert (await client.put(f"/api/images/{image.id}/annotations", headers=a, json={"boxes": []})).status_code == 404
    assert (await client.patch(f"{ADMIN}/{row['id']}", json={"status": "draft"})).status_code == 200
    assert (await client.post(start_url(row), headers=b)).status_code == 404
    assert (await client.get(path, headers=a)).status_code == 200
    result = await submit(client, await save(client, task, a, []), a)
    assert result["next"] is None
    sid = result["submission_id"]
    assert (await client.get(f"{WORK}/submissions/{sid}", headers=b)).status_code == 404
    assert (await client.get(WORK + "/me", headers=b)).json() == {
        "credits": 0, "active": [], "submissions": [], "counts": {"pending": 0, "approved": 0, "rejected": 0},
    }
    review_url = f"{REVIEW}/submissions/{sid}"
    for url in (REVIEW + "/users", REVIEW + "/submissions", review_url, review_url + "/image"):
        assert (await client.get(url, headers=b)).status_code == 403
    assert (await client.post(review_url + "/approve", headers=a)).status_code == 403
    assert (await client.post(review_url + "/reject", headers=b, json={"reason": "no"})).status_code == 403


async def test_skip_requires_current_version(client, studio):
    row, _, a, _ = await studio()
    task = await start(client, row, a)
    url = task_url(task) + "/skip"
    assert (await client.post(url, headers=a)).status_code == 422
    assert (await client.post(url, headers=a, json={"version": 1})).json() == {
        "detail": {"code": "version_conflict", "current": {
            "version": 0, "changed": False, "boxes": task["boxes"],
        }},
    }
    assert await start(client, row, a) == task


async def test_two_returns_and_skip_from_waiting(client, studio):
    row, _, a, _ = await studio(4)
    first = await start(client, row, a)
    one = await submit(client, await save(client, first, a, []), a)
    two = await submit(client, await save(client, one["next"], a, []), a)
    for submission, reason in [(one, "first"), (two, "second")]:
        url = f"{REVIEW}/submissions/{submission['submission_id']}/reject"
        assert (await client.post(url, json={"reason": reason})).status_code == 200
    assert await start(client, row, a) == two["next"]
    active = (await client.get(WORK + "/me", headers=a)).json()["active"]
    assert [item["reject_reason"] for item in active] == ["first", "second", None]
    waiting = (await client.get(task_url(one["next"]), headers=a)).json()
    skipped = await client.post(task_url(waiting) + "/skip", headers=a, json={"version": waiting["version"]})
    assert skipped.json()["next"] == two["next"]
    following = (await submit(client, await save(client, two["next"], a, []), a))["next"]
    assert following["task_id"] == first["task_id"] and following["reject_reason"] == "first"


@pytest.mark.parametrize("unpublish", [False, True])
async def test_return_after_current_expires_or_listing_unpublished(client, app, studio, unpublish):
    row, _, a, _ = await studio(3)
    task = await start(client, row, a)
    result = await submit(client, await save(client, task, a, []), a)
    if unpublish:
        assert (await client.patch(f"{ADMIN}/{row['id']}", json={"status": "draft"})).status_code == 200
    reject = await client.post(f"{REVIEW}/submissions/{result['submission_id']}/reject", json={"reason": "수정"})
    assert reject.status_code == 200
    if unpublish:
        assert (await client.post(start_url(row), headers=a)).status_code == 404
        current = await save(client, result["next"], a, [])
        returned = (await submit(client, current, a))["next"]
    else:
        async with app.state.session_factory() as session:
            await session.execute(update(LabelingTask).where(LabelingTask.id == result["next"]["task_id"])
                                  .values(expires_at=func.now() - timedelta(seconds=1)))
            await session.commit()
        returned = await start(client, row, a)
    assert returned["task_id"] == task["task_id"] and returned["reject_reason"] == "수정"
    assert (await client.get(task_url(task), headers=a)).json() == returned


@pytest.mark.parametrize("status,draw", [
    ("unlabeled", True), ("unlabeled", False), ("in_progress", True), ("labeled", False),
])
async def test_approval_finishes_image_without_assigning_participant(client, app, studio, status, draw):
    row, participant, a, _ = await studio(unlabeled=True)
    async with app.state.session_factory() as session:
        image = await session.scalar(select(Image).where(Image.dataset_id == row["dataset_id"]))
        image_id = image.id
        assert image.label_status == "unlabeled"
        image.label_status = status
        image.version = 7
        stamp = datetime.now(timezone.utc) - timedelta(days=1)
        if status == "in_progress":
            image.assignee_id, image.assigned_at = 1, stamp
        if status == "labeled":
            image.labeled_by, image.labeled_at = 1, stamp
        await session.commit()
    task = await start(client, row, a)
    if draw:
        task = await save(client, task, a, [shape(False)])
    result = await client.post(task_url(task) + "/submit", headers=a,
                               json={"version": task["version"], "confirm_empty": not draw})
    approved = await client.post(f"{REVIEW}/submissions/{result.json()['submission_id']}/approve")
    assert approved.status_code == 200
    assert approved.json()["credits"] == (10 if draw else 2)
    async with app.state.session_factory() as session:
        image = await session.get(Image, image_id)
        assert (image.label_status, image.assignee_id, image.assigned_at) == ("labeled", None, None)
        if status == "labeled":
            assert (image.labeled_by, image.labeled_at) == (1, stamp)
        else:
            assert image.labeled_by is None
        progress = await dataset_progress(session, row["dataset_id"])
        assert progress["labeled"] == 1 and progress["in_progress"] == 0
        assert participant not in {m["user_id"] for m in progress["members"]}


@pytest.mark.parametrize("reject_first", [False, True])
async def test_assignment_after_submission_preserves_draft(client, app, studio, reject_first):
    listing, participant, a, _ = await studio(unlabeled=True)
    task = await start(client, listing, a)
    assert task["boxes"] == []
    boxes = [shape(False, cx=x, width=0.1) for x in (0.2, 0.5, 0.8)]
    result = await submit(client, await save(client, task, a, boxes), a)
    async with app.state.session_factory() as session:
        lease = await session.get(LabelingTask, task["task_id"])
        image_id = lease.image_id
        dataset = await session.get(Dataset, listing["dataset_id"])
        team = {"X-Workspace-Id": str(dataset.workspace_id)}
    assigned = await client.patch(f"/api/images/{image_id}/assignment", headers=team, json={"assignee_id": 1})
    assert assigned.status_code == 200, assigned.text
    assert assigned.json()["version"] == lease.image_version + 1
    if reject_first:
        returned = await client.post(f"{REVIEW}/submissions/{result['submission_id']}/reject",
                                     json={"reason": "위치 확인"})
        assert returned.status_code == 200
        resumed = await start(client, listing, a)
        assert resumed["boxes"] == boxes and resumed["changed"]
        assert resumed["reject_reason"] == "위치 확인"
        async with app.state.session_factory() as session:
            lease = await session.get(LabelingTask, task["task_id"])
            assert lease.base_boxes == [] and lease.image_version == assigned.json()["version"]
        result = await submit(client, resumed, a)
    approved = await client.post(f"{REVIEW}/submissions/{result['submission_id']}/approve")
    assert approved.status_code == 200, approved.text
    saved = await annotations(app, image_id)
    assert [{key: value for key, value in row._mapping.items() if key != "serialized_bytes"}
            for row in saved] == boxes
    async with app.state.session_factory() as session:
        image = await session.get(Image, image_id)
        assert (image.label_status, image.assignee_id, image.assigned_at) == ("labeled", None, None)
        credits = await session.scalars(select(LabelingCredit.credits).where(LabelingCredit.user_id == participant))
        assert list(credits) == [30]


async def test_approval_after_sibling_class_reorder(client, app, studio):
    listing, _, a, _ = await studio()
    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, listing["dataset_id"])
        team = {"X-Workspace-Id": str(dataset.workspace_id)}
        project_id = dataset.project_id
        # Only the new sibling will inherit these two classes.
        session.add_all(ProjectClass(project_id=project_id, class_id=i, name=name, color="#222222")
                        for i, name in [(1, "car"), (2, "truck")])
        await session.commit()
    sibling = await client.post("/api/datasets", headers=team,
                                json={"name": "test-studio-sibling", "project_id": project_id})
    assert sibling.status_code == 201, sibling.text
    task = await start(client, listing, a)
    boxes = [*task["boxes"], shape(False, cx=0.1, width=0.1)]
    result = await submit(client, await save(client, task, a, boxes), a)
    url = f"/api/projects/{project_id}"
    project = (await client.get(url, headers=team)).json()
    person, car, truck = project["classes"]
    swapped = await client.put(url + "/classes", headers=team, json={
        "expected_updated_at": project["updated_at"], "classes": [person, truck, car],
    })
    assert swapped.status_code == 200, swapped.text
    catalog = await client.get(f"/api/datasets/{sibling.json()['id']}/classes", headers=team)
    assert [row["name"] for row in catalog.json()["classes"]] == ["person", "truck", "car"]
    async with app.state.session_factory() as session:
        lease = await session.get(LabelingTask, task["task_id"])
        assert (await session.get(Image, lease.image_id)).version == lease.image_version + 1
    approved = await client.post(f"{REVIEW}/submissions/{result['submission_id']}/approve")
    assert approved.status_code == 200, approved.text
    assert approved.json()["counted_objects"] == 1


async def test_review_keeps_each_submission_baseline_after_rejection(client, app, studio):
    listing, _, a, _ = await studio()
    task = await start(client, listing, a)
    added = shape(False, cx=0.9, width=0.1)
    first = await submit(client, await save(client, task, a, [*task["boxes"], added]), a)
    url = f"{REVIEW}/submissions/{first['submission_id']}"
    original = (await client.get(url)).json()
    assert [item["kind"] for item in original["diff"]] == ["same", "added"]
    assert (original["counted_objects"], original["credits"]) == (1, 10)

    async with app.state.session_factory() as session:
        image_id = (await session.get(LabelingTask, task["task_id"])).image_id
        dataset = await session.get(Dataset, listing["dataset_id"])
        team = {"X-Workspace-Id": str(dataset.workspace_id)}
    editor = f"/api/images/{image_id}/annotations"
    current = (await client.get(editor, headers=team)).json()
    team_box = shape(False, cx=0.1, width=0.1)
    edited = await client.put(editor, headers=team, json={
        "expected_version": current["version"], "expected_catalog_version": current["catalog_version"],
        "boxes": [*task["boxes"], team_box],
    })
    assert edited.status_code == 200, edited.text
    assert (await client.post(url + "/reject", json={"reason": "새 라벨 확인"})).status_code == 200
    reopened = (await client.get(url)).json()
    assert reopened["status"] == "rejected"
    assert reopened["diff"] == original["diff"]
    assert (reopened["counted_objects"], reopened["credits"]) == (1, 10)

    refreshed = await start(client, listing, a)
    again = await submit(client, await save(client, refreshed, a, [*refreshed["boxes"], added]), a)
    latest = (await client.get(f"{REVIEW}/submissions/{again['submission_id']}")).json()
    assert [item["kind"] for item in latest["diff"]] == ["same", "same", "added"]
    assert latest["diff"][1]["base"] == team_box
    assert (latest["counted_objects"], latest["credits"]) == (1, 10)


async def test_approval_protects_team_edits_and_rejection_refreshes_labels(client, app, studio):
    listing, _, a, _ = await studio()
    task = await start(client, listing, a)
    async with app.state.session_factory() as session:
        image_id = (await session.get(LabelingTask, task["task_id"])).image_id
        dataset = await session.get(Dataset, listing["dataset_id"])
        team = {"X-Workspace-Id": str(dataset.workspace_id)}
    editor = f"/api/images/{image_id}/annotations"
    original = (await client.get(editor, headers=team)).json()
    boxes = task["boxes"] + [shape(False, cx=x, width=0.06) for x in (0.1, 0.2, 0.8)]
    edited = await client.put(editor, headers=team, json={
        "expected_version": original["version"], "expected_catalog_version": original["catalog_version"],
        "boxes": boxes,
    })
    assert edited.status_code == 200, edited.text
    before = await annotations(app, image_id)
    result = await submit(client, await save(client, task, a, []), a)
    url = f"{REVIEW}/submissions/{result['submission_id']}"
    conflict = await client.post(url + "/approve")
    assert conflict.status_code == 409
    detail = conflict.json()["detail"]
    assert detail["code"] == "image_changed" and "반려" in detail["message"]
    assert await annotations(app, image_id) == before
    assert (await client.get(WORK + "/me", headers=a)).json()["credits"] == 0
    returned = await client.post(url + "/reject", json={"reason": "새 라벨 확인"})
    assert returned.status_code == 200
    refreshed = await start(client, listing, a)
    assert refreshed["reject_reason"] == "새 라벨 확인"
    assert refreshed["boxes"] == boxes and not refreshed["changed"]
    assert datetime.fromisoformat(refreshed["expires_at"]) - datetime.fromisoformat(
        returned.json()["reviewed_at"]) == timedelta(hours=24)
    async with app.state.session_factory() as session:
        current = await session.get(LabelingTask, task["task_id"])
        assert current.image_version == edited.json()["version"]
        assert current.base_boxes == current.boxes == boxes
    redrawn = await save(client, refreshed, a, [*boxes, shape(False, cx=0.9, width=0.05)])
    again = await submit(client, redrawn, a)
    approved = await client.post(f"{REVIEW}/submissions/{again['submission_id']}/approve")
    assert approved.status_code == 200 and approved.json()["counted_objects"] == 1
    assert len(await annotations(app, image_id)) == 5


@pytest.mark.parametrize("state,elapsed,blocked", [
    ("active", False, True), ("waiting", False, True), ("pending", True, True),
    ("active", True, False), ("waiting", True, False), ("approved", False, False), ("skipped", False, False),
])
async def test_class_renumbering_respects_live_tasks(client, app, studio, state, elapsed, blocked):
    listing, _, a, _ = await studio()
    task = await start(client, listing, a)
    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, listing["dataset_id"])
        team = {"X-Workspace-Id": str(dataset.workspace_id)}
        url = f"/api/projects/{dataset.project_id}"
        lease = await session.get(LabelingTask, task["task_id"])
        lease.status = state
        if elapsed:
            lease.expires_at = func.now() - timedelta(seconds=1)
        await session.commit()
    project = (await client.get(url, headers=team)).json()
    # Renaming an existing class and appending a new class leave the stored ID intact.
    change = await client.put(url + "/classes", headers=team, json={
        "expected_updated_at": project["updated_at"],
        "classes": [{"class_id": 0, "name": "human", "color": "#111111"},
                    {"class_id": None, "name": "car", "color": "#222222"}],
    })
    assert change.status_code == 200, change.text
    project = (await client.get(url, headers=team)).json()
    swap = await client.put(url + "/classes", headers=team, json={
        "expected_updated_at": project["updated_at"], "classes": project["classes"][::-1],
    })
    if blocked:
        assert swap.status_code == 409
        assert "라벨링" in swap.json()["detail"] and "클래스" in swap.json()["detail"]
        assert (await client.get(url, headers=team)).json()["classes"] == project["classes"]
    else:
        assert swap.status_code == 200, swap.text


async def test_project_merge_only_guards_remapped_studio_datasets(client, app, studio):
    from tests.test_project_merge import create_project, project_revisions, unique_name

    listing, _, a, _ = await studio()
    task = await start(client, listing, a)
    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, listing["dataset_id"])
        team = {"X-Workspace-Id": str(dataset.workspace_id)}
        studio_id = dataset.project_id
    other = await create_project(client, "other", [{"name": "car", "color": "#222222"}], headers=team)
    created = await client.post("/api/datasets", headers=team,
                                json={"name": unique_name("other"), "project_id": other["id"]})
    assert created.status_code == 201
    one, two = [(await client.get(f"/api/projects/{pid}", headers=team)).json() for pid in (studio_id, other["id"])]
    classes = [{"name": name, "color": "#111111", "sources": [{"project_id": project["id"], "class_id": 0}]}
               for project, name in [(one, "person"), (two, "car")]]
    plan = {"name": unique_name("merged"), "projects": project_revisions(one, two)}
    blocked = await client.post("/api/projects/merge", headers=team, json={**plan, "classes": classes[::-1]})
    assert blocked.status_code == 409
    assert "라벨링" in blocked.json()["detail"] and "클래스" in blocked.json()["detail"]
    merged = await client.post("/api/projects/merge", headers=team, json={**plan, "classes": classes})
    assert merged.status_code == 201, merged.text
    assert (await client.get(task_url(task), headers=a)).json()["boxes"] == task["boxes"]

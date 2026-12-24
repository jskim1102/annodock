"""Authenticated browser detections, resumable reviews and transactional publication."""

from unittest.mock import patch

import pytest
import pytest_asyncio
from sqlalchemy import select

from app.class_colors import class_color
from app.models import (
    Annotation, AutoLabelFrame, AutoLabelJob, Dataset, DatasetClass, DatasetMergeSource, Image, Project,
    ProjectClass, Workspace, WorkspaceMember,
)
from app.routers import auto_labeling
from app.services.quota import get_bytes_used, increase_bytes_used, set_quota_limit
from app.services.storage import create_dataset_storage, storage_relative_path
from tests.factories import image_with_media


pytestmark = pytest.mark.asyncio
BASE = "/api/auto-labeling"
MODEL = "yolo26x.onnx"
BOX = dict(cx=0.4, cy=0.5, w=0.2, h=0.3, confidence=0.65)
FORKLIFT = dict(name="forklift", cx=0.8, cy=0.2, w=0.1, h=0.2)


@pytest_asyncio.fixture
async def sources(client, app, tmp_path, monkeypatch):
    model_dir = tmp_path / "webgpu_models"
    model_dir.mkdir()
    (model_dir / MODEL).write_bytes(b"test browser model")
    (model_dir / "yolo26n.onnx").write_bytes(b"old model")
    monkeypatch.setattr(auto_labeling, "MODEL_DIR", model_dir)
    root = app.state.settings.storage_dir
    async with app.state.session_factory() as session:
        team = Workspace(kind="team", name="test-auto-team", created_by=1)
        session.add(team)
        await session.flush()
        session.add_all([
            WorkspaceMember(workspace_id=team.id, user_id=1, role="owner"),
            WorkspaceMember(workspace_id=team.id, user_id=2, role="editor"),
        ])
        project = Project(workspace_id=team.id, name="test-auto-project")
        session.add(project)
        await session.flush()
        session.add(ProjectClass(project_id=project.id, class_id=4, name="0", color="#00aa00"))
        datasets = []
        used = 0
        for name, count in [("test-auto-first", 3), ("test-auto-second", 1)]:
            dataset = Dataset(workspace_id=team.id, project_id=project.id, name=name, status="ready",
                              image_count=count, class_count=1, storage_path="")
            session.add(dataset)
            await session.flush()
            folder = create_dataset_storage(root, dataset.id)
            dataset.storage_path = storage_relative_path(root, folder)
            session.add(DatasetClass(dataset_id=dataset.id, class_id=4, name="0"))
            for index in range(count):
                stem = f"frame-{index:03}"
                original, thumb = folder / f"{stem}.jpg", folder / f"{stem}-thumb.jpg"
                original.write_bytes(f"{name}-{index}".encode())
                thumb.write_bytes(b"thumb")
                used += original.stat().st_size + thumb.stat().st_size
                session.add(image_with_media(
                    workspace_id=team.id, dataset_id=dataset.id, stem=stem, filename=original.name,
                    rel_path=f"images/train/{original.name}", width=64, height=32, split="train",
                    file_path=storage_relative_path(root, original), thumb_path=storage_relative_path(root, thumb),
                    original_bytes=original.stat().st_size, thumb_bytes=thumb.stat().st_size,
                    has_label_source=False,
                ))
            datasets.append(dataset)
        await increase_bytes_used(session, team.id, used)
        await session.commit()
    client.headers["X-Workspace-Id"] = str(team.id)
    return datasets


def _request(*datasets):
    return dict(dataset_ids=[d.id for d in datasets], model=MODEL, model_class_id=0, threshold=0.5)


async def _start(client, *datasets):
    response = await client.post(BASE, json=_request(*datasets))
    assert response.is_success, response.text
    ids = response.json()["ids"]
    assert len(ids) == len(datasets)
    return [f"{BASE}/{job_id}" for job_id in ids]


async def _review(client, url):
    response = await client.get(url)
    assert response.status_code == 200, response.text
    return response.json()


def _batch(review, start=0, count=8):
    return dict(start=start, items=[
        dict(image_id=frame["image_id"], boxes=[BOX, dict(BOX, confidence=0.25)])
        for frame in review["frames"][start:start + count]
    ])


def _vote(version, position, decision, *, threshold=0.5, cursor=0):
    return dict(version=version, threshold=threshold, cursor=cursor,
                vote=dict(position=position, decision=decision, threshold=threshold if decision else None))


async def _save(client, url, *args, **kwargs):
    response = await client.patch(url, json=_vote(*args, **kwargs))
    assert response.status_code == 200, response.text
    return response.json()["version"]


async def test_fail_publishes_mixed_edits_background_and_untouched_frames(client, app, sources):
    source, _ = sources
    async with app.state.session_factory() as session:
        session.add(ProjectClass(project_id=source.project_id, class_id=7, name="forklift", color="#00aa00"))
        await session.commit()
    url, = await _start(client, source)
    review = await _review(client, url)
    assert review["project_classes"] == ["0", "forklift"]
    assert review["review_classes"] == [
        dict(class_id=4, name="0", color="#00aa00", model_name="person"),
        dict(class_id=7, name="forklift", color="#00aa00"),
    ]
    assert review["model_classes"] == [dict(class_id=0, name="person")]
    batch = _batch(review)
    assert (await client.post(url + "/detections", json=batch)).status_code == 204
    originals = [item["boxes"] for item in batch["items"]]
    edits = [dict(box, name="person") for box in originals[0]] + [FORKLIFT]
    version = review["version"]
    for index, boxes in enumerate([edits, []]):
        payload = _vote(version, index, "fail", threshold=0.65, cursor=index + 1)
        payload["edit"] = dict(position=index, boxes=boxes)
        response = await client.patch(url, json=payload)
        assert response.status_code == 200, response.text
        version = response.json()["version"]
    version = await _save(client, url, version, 2, "fail", threshold=0.1)
    assert (await client.get(url + "/boxes?start=0")).json() == {
        "items": originals, "edits": [edits, [], None],
    }
    done = await client.post(url + "/complete", json={"version": version})
    assert done.status_code == 200, done.text
    async with app.state.session_factory() as session:
        failed = await session.get(Dataset, done.json()["fail_id"])
        assert (failed.image_count, failed.annotation_count) == (3, 2)
        images = list(await session.scalars(select(Image).where(Image.dataset_id == failed.id).order_by(Image.stem)))
        assert [(im.label_status, im.box_count, im.has_label_source, im.labeled_by) for im in images] == [
            ("labeled", 2, True, 1), ("labeled", 0, True, 1), ("unlabeled", 0, False, None),
        ]
        boxes = await session.scalars(select(Annotation).where(Annotation.image_id == images[0].id))
        assert sorted((box.class_id, box.cx) for box in boxes) == [(4, 0.4), (7, 0.8)]
        assert (await session.get(DatasetClass, (failed.id, 7))).name == "forklift"
        assert await session.scalar(select(Image.id).where(Image.dataset_id == source.id, Image.has_label_source)) is None


async def test_renamed_project_class_needs_reselection_before_publishing(client, app, sources):
    source = sources[1]
    async with app.state.session_factory() as session:
        session.add(ProjectClass(project_id=source.project_id, class_id=7, name="forklift", color="#00aa00"))
        await session.commit()
    url, = await _start(client, source)
    review = await _review(client, url)
    assert (await client.post(url + "/detections", json=_batch(review))).status_code == 204
    payload = _vote(review["version"], 0, "fail") | {"edit": dict(position=0, boxes=[FORKLIFT])}
    saved = await client.patch(url, json=payload)
    async with app.state.session_factory() as session:
        forklift = await session.get(ProjectClass, (source.project_id, 7))
        forklift.name = "지게차"
        await session.commit()
    response = await client.post(url + "/complete", json={"version": saved.json()["version"]})
    assert response.status_code == 409 and "forklift" in response.json()["detail"]
    assert (await client.get(url + "/boxes?start=0")).json()["edits"] == [[FORKLIFT]]
    payload.update(version=saved.json()["version"], edit=dict(position=0, boxes=[dict(FORKLIFT, name="지게차")]))
    saved = await client.patch(url, json=payload)
    assert (await client.post(url + "/complete", json={"version": saved.json()["version"]})).status_code == 200


async def test_edit_reopens_vote_and_undo_keeps_edits_until_reset(client, sources):
    url, = await _start(client, sources[1])
    review = await _review(client, url)
    batch = _batch(review)
    assert (await client.post(url + "/detections", json=batch)).status_code == 204
    version = await _save(client, url, review["version"], 0, "pass")
    edits = [dict(FORKLIFT, name="person")]
    payload = dict(version=version, cursor=0, threshold=0.5, edit=dict(position=0, boxes=edits))
    saved = await client.patch(url, json=payload)
    assert saved.status_code == 200, saved.text
    assert (await client.patch(url, json=payload)).status_code == 409
    version = saved.json()["version"]
    resumed = await _review(client, url)
    assert resumed["reviewed"] == 0
    assert resumed["frames"][0]["decision"] is None and resumed["frames"][0]["threshold"] is None
    assert (await client.patch(url, json=_vote(version, 0, "pass"))).status_code == 422
    assert (await client.post(url + "/complete", json={"version": version})).status_code == 409
    version = await _save(client, url, version, 0, "fail")
    version = await _save(client, url, version, 0, None)
    assert (await client.get(url + "/boxes?start=0")).json()["edits"] == [edits]
    reset = _vote(version, 0, "pass") | {"edit": dict(position=0, boxes=None)}
    assert (await client.patch(url, json=reset)).status_code == 200
    assert (await _review(client, url))["reviewed"] == 1
    assert (await client.get(url + "/boxes?start=0")).json() == {
        "items": [batch["items"][0]["boxes"]], "edits": [None],
    }


async def test_edits_require_current_frame_allowed_classes_and_original_confidence(client, app, sources):
    source, other = sources
    async with app.state.session_factory() as session:
        session.add(ProjectClass(project_id=source.project_id, class_id=7, name="forklift",
                                 color="#00aa00", upload_dataset_id=other.id))
        await session.commit()
    url, = await _start(client, source)
    review = await _review(client, url)
    assert review["project_classes"] == ["0"]
    valid = dict(BOX, name="person")
    payload = dict(version=review["version"], cursor=1, threshold=0.5, edit=dict(position=0, boxes=[valid]))
    assert (await client.patch(url, json=payload)).status_code == 409
    assert (await client.post(url + "/detections", json=_batch(review))).status_code == 204
    assert (await client.patch(url, json=payload, headers={"X-Workspace-Id": "2"})).status_code == 404
    assert (await client.patch(url, json=dict(payload, edit=dict(position=1, boxes=[])))).status_code == 422
    for boxes in ([FORKLIFT], [dict(FORKLIFT, name="사람")], [dict(FORKLIFT, name="person", cx=0)],
                  [dict(FORKLIFT, name="person", h=0)], [dict(FORKLIFT, name="person")] * 1001,
                  [dict(valid, name="0")], [dict(valid, confidence=0.9)], [dict(valid, cy=0.6)], [valid, valid]):
        response = await client.patch(url, json=dict(payload, edit=dict(position=0, boxes=boxes)))
        assert response.status_code == 422, response.text
    assert (await _review(client, url))["version"] == review["version"]
    assert (await client.get(url + "/boxes?start=0")).json()["edits"] == [None] * 3


async def test_missing_manual_class_blocks_publication_and_preserves_edits(client, app, sources):
    _, source = sources
    async with app.state.session_factory() as session:
        session.add(ProjectClass(project_id=source.project_id, class_id=7, name="forklift", color="#00aa00"))
        await session.commit()
    url, = await _start(client, source)
    review = await _review(client, url)
    assert (await client.post(url + "/detections", json=_batch(review))).status_code == 204
    payload = _vote(review["version"], 0, "fail") | {"edit": dict(position=0, boxes=[FORKLIFT])}
    version = (await client.patch(url, json=payload)).json()["version"]
    async with app.state.session_factory() as session:
        (await session.get(ProjectClass, (source.project_id, 7))).name = "지게차"
        await session.commit()
    assert (await client.post(url + "/complete", json={"version": version})).status_code == 409
    assert (await client.get(url + "/boxes?start=0")).json()["edits"] == [[FORKLIFT]]


async def test_resume_batches_and_publish_independent_snapshots(client, app, sources):
    first, second = sources
    url, other = await _start(client, first, second)
    review = await _review(client, url)
    version = review["version"]
    assert review["status"] == "queued" and review["processed"] == 0
    assert review["dataset_id"] == first.id
    assert (await client.delete(f"/api/datasets/{first.id}")).status_code == 409
    assert (await client.delete(f"/api/projects/{first.project_id}?confirm=true")).status_code == 409
    assert {item["dataset_id"] for item in (await client.get(BASE)).json()["items"]} == {first.id, second.id}
    assert (await client.post(url + "/detections", json=_batch(review, count=1))).status_code == 204
    resumed = await _review(client, url)
    assert (resumed["status"], resumed["processed"], resumed["version"]) == ("running", 1, version)
    assert (await client.post(url + "/detections", json=_batch(resumed, start=1))).status_code == 204
    assert (await _review(client, url))["status"] == "ready"
    assert (await client.get(url + "/boxes?start=0")).json()["items"] == [
        item["boxes"] for item in _batch(review)["items"]
    ]
    version = await _save(client, url, version, 0, "pass", threshold=0.65, cursor=1)
    assert (await client.post(url + "/complete", json={"version": version})).status_code == 409
    resumed = await _review(client, url)
    assert (resumed["cursor"], resumed["reviewed"], resumed["threshold"]) == (1, 1, 0.65)
    assert resumed["frames"][0]["decision"] == "pass"
    version = await _save(client, url, version, 1, "pass", threshold=0.8, cursor=2)
    version = await _save(client, url, version, 2, "fail", threshold=0.3, cursor=2)
    async with app.state.session_factory() as session:
        used = await get_bytes_used(session, first.workspace_id)
    completed = await client.post(url + "/complete", json={"version": version})
    assert completed.status_code == 200, completed.text
    assert (await client.get(url)).status_code == 404
    assert (await _review(client, other))["status"] == "queued"

    root = app.state.settings.storage_dir
    async with app.state.session_factory() as session:
        assert await get_bytes_used(session, first.workspace_id) == used
        passed = await session.get(Dataset, completed.json()["pass_id"])
        failed = await session.get(Dataset, completed.json()["fail_id"])
        assert (passed.name, passed.status, passed.image_count, passed.annotation_count) == (
            first.name + "_pass", "ready", 2, 1,
        )
        assert (failed.name, failed.status, failed.image_count, failed.annotation_count) == (
            first.name + "_fail", "ready", 1, 0,
        )
        images = select(Image).order_by(Image.stem)
        originals = list(await session.scalars(images.where(Image.dataset_id == first.id)))
        results = list(await session.scalars(images.where(Image.dataset_id.in_([passed.id, failed.id]))))
        assert len(originals) == len(results) == 3
        for original, result in zip(originals, results):
            assert original.label_status == "unlabeled" and not original.box_count
            assert result.training_source_key == original.training_source_key
            assert result.training_group_key == original.training_group_key
            assert result.split == original.split and result.filename == original.filename
            assert result.media_object_id == original.media_object_id
            assert result.file_path != original.file_path
            assert (root / result.file_path).samefile(root / original.file_path)
        assert [(r.label_status, r.box_count, r.has_label_source, r.labeled_by) for r in results] == [
            ("labeled", 1, True, 1), ("labeled", 0, True, 1), ("unlabeled", 0, False, None),
        ]
        box = (await session.scalars(select(Annotation).where(Annotation.image_id == results[0].id))).one()
        assert (box.class_id, box.cx, box.cy, box.w, box.h) == (4, 0.4, 0.5, 0.2, 0.3)
        assert await session.get(AutoLabelJob, review["id"]) is None
        assert await session.scalar(select(AutoLabelFrame.job_id).where(AutoLabelFrame.job_id == review["id"])) is None
    assert (await client.delete(f"/api/datasets/{first.id}")).status_code == 204
    assert all((root / result.file_path).is_file() for result in results)
    assert all((root / result.thumb_path).read_bytes() == b"thumb" for result in results)


async def test_member_review_races_changed_votes_and_empty_group(client, app, sources, auth_headers):
    first, second = sources
    client.headers.update(auth_headers(2))
    url, = await _start(client, second)
    assert (await client.post(BASE, json=_request(first, second))).status_code == 409
    assert len((await client.get(BASE)).json()["items"]) == 1
    review = await _review(client, url)
    version = review["version"]
    batch = _batch(review)
    assert (await client.post(url + "/detections", json=batch)).status_code == 204
    assert (await client.get(url + "/boxes?start=0")).json()["items"] == [batch["items"][0]["boxes"]]
    assert (await client.post(url + "/detections", json=batch)).status_code == 409
    saved = await _save(client, url, version, 0, "fail")
    assert (await client.patch(url, json=_vote(version, 0, "pass"))).status_code == 409
    assert (await client.delete(f"{url}?version={version}", headers=auth_headers(1))).status_code == 409
    assert (await client.post(url + "/complete", json={"version": version})).status_code == 409
    saved = await _save(client, url, saved, 0, None)
    assert (await _review(client, url))["reviewed"] == 0
    saved = await _save(client, url, saved, 0, "pass")
    done = await client.post(url + "/complete", json={"version": saved})
    assert done.status_code == 200, done.text
    async with app.state.session_factory() as session:
        assert (await session.get(Dataset, done.json()["pass_id"])).created_by == 2
        failed = await session.get(Dataset, done.json()["fail_id"])
        assert failed.status == "ready" and failed.image_count == 0
    assert (await client.post(BASE, json=_request(second))).status_code == 409


async def test_workspace_roles_and_discard_preserve_source(client, app, sources, auth_headers):
    first, second = sources
    client.headers.update(auth_headers(2))
    outsider = auth_headers(3)
    foreign = {"X-Workspace-Id": "2"}  # The member's personal workspace.
    for path in (BASE, BASE + "/options", BASE + "/models/" + MODEL):
        assert (await client.get(path)).status_code == 200
        assert (await client.get(path, headers=outsider)).status_code == 404
    for headers in (outsider, foreign):
        assert (await client.post(BASE, json=_request(first), headers=headers)).status_code == 404
    url, = await _start(client, first)
    review = await _review(client, url)
    assert (await client.get(BASE, headers=foreign)).json()["items"] == []
    for headers in (outsider, foreign):
        for method, path, payload in (
            ("GET", url, None),
            ("GET", url + "/boxes?start=0", None),
            ("POST", url + "/detections", _batch(review)),
            ("PATCH", url, _vote(review["version"], 0, "pass")),
            ("POST", url + "/complete", {"version": review["version"]}),
            ("DELETE", f"{url}?version={review['version']}", None),
        ):
            response = await client.request(method, path, json=payload, headers=headers)
            assert response.status_code == 404, (method, path, response.text)
    denied = await client.delete(f"{url}?version={review['version']}")
    assert denied.status_code == 403 and denied.json()["detail"]["required"] == "owner", denied.text
    assert len((await client.get(BASE)).json()["items"]) == 1
    owner = auth_headers(1)
    assert (await client.delete(f"{url}?version={review['version']}", headers=owner)).status_code == 204
    assert (await client.get(BASE)).json()["items"] == []
    async with app.state.session_factory() as session:
        assert set(await session.scalars(select(Dataset.id).where(
            Dataset.project_id == first.project_id,
        ))) == {first.id, second.id}
        assert await session.get(AutoLabelFrame, (review["id"], 0)) is None
    assert (app.state.settings.storage_dir / first.storage_path / "frame-000.jpg").is_file()


async def test_only_trusted_presets_bounded_boxes_and_contiguous_batches(client, sources):
    first, second = sources
    options = (await client.get(BASE + "/options")).json()
    assert options["models"] == [MODEL] and options["classes"][0] == "person"
    weights = await client.get(BASE + "/models/" + MODEL)
    assert weights.content == b"test browser model"
    assert weights.headers["vary"] == "Authorization, X-Workspace-Id"
    assert "private" in weights.headers["cache-control"]
    assert (await client.get(BASE + "/models/unknown.onnx")).status_code == 404
    for invalid in ({"model": "../weights/yolo26n.pt"}, {"model": "yolo26n.onnx"},
                    {"model_class_id": len(options["classes"])}, {"threshold": 1.1},
                    {"dataset_ids": [first.id, first.id]}):
        response = await client.post(BASE, json={**_request(first), **invalid})
        assert response.status_code == 422, response.text
    url, other = await _start(client, first, second)
    review = await _review(client, url)
    assert (await client.get(url + "/boxes?start=0")).status_code == 409
    assert (await client.patch(url, json=_vote(review["version"], 0, "pass"))).status_code == 409
    for invalid in ({"cx": 0}, {"cy": 1}, {"w": 0}, {"h": -0.1}, {"confidence": 1.01}, {"class_id": 9}):
        batch = _batch(review)
        batch["items"][1]["boxes"] = [dict(BOX, **invalid)]
        assert (await client.post(url + "/detections", json=batch)).status_code == 422
    for conflict in (_batch(review, start=1), _batch(await _review(client, other))):
        assert (await client.post(url + "/detections", json=conflict)).status_code == 409
    assert (await _review(client, url))["processed"] == 0


async def test_review_previews_class_ids_and_colors_without_writing_or_exposing_pending_uploads(client, app, sources):
    source, other = sources
    async with app.state.session_factory() as session:
        session.add_all([
            ProjectClass(project_id=source.project_id, class_id=6, name="트럭", color="#abc123"),
            ProjectClass(project_id=source.project_id, class_id=9, name="reserved", color="#111111",
                         upload_dataset_id=other.id),
        ])
        await session.commit()
    response = await client.post(BASE, json=dict(dataset_ids=[source.id], threshold=0.5, class_names=["car", "트럭"]))
    url = f"{BASE}/{response.json()['ids'][0]}"
    review = await _review(client, url)
    assert review["project_classes"] == ["0", "트럭"]
    assert review["review_classes"] == [
        dict(class_id=4, name="0", color="#00aa00"),
        dict(class_id=6, name="트럭", color="#abc123", model_name="truck"),
        dict(class_id=10, name="car", color=class_color(10), model_name="car"),
    ]
    async with app.state.session_factory() as session:
        assert await session.get(ProjectClass, (source.project_id, 10)) is None
        assert await session.get(DatasetClass, (source.id, 10)) is None


async def test_multi_class_job_keeps_model_ids_through_review_and_remaps_pass_boxes(client, app, sources):
    _, source = sources
    payload = dict(dataset_ids=[source.id], threshold=0.5)
    for ids in ([], [0, 0], [0, -1], [0, 80], [False], ["0"]):
        assert (await client.post(BASE, json=dict(payload, model_class_ids=ids))).status_code == 422
    response = await client.post(BASE, json=dict(payload, model_class_ids=[2, 0]))
    assert response.status_code == 201, response.text
    url = f"{BASE}/{response.json()['ids'][0]}"
    review = await _review(client, url)
    assert review["model"] == MODEL
    assert review["model_classes"] == [{"class_id": 2, "name": "car"}, {"class_id": 0, "name": "person"}]
    assert review["review_classes"] == [
        dict(class_id=4, name="0", color="#00aa00", model_name="person"),
        dict(class_id=5, name="car", color=class_color(5), model_name="car"),
    ]
    assert (await client.get(BASE)).json()["items"][0]["model_classes"] == review["model_classes"]
    batch = _batch(review)
    for invalid in (BOX, dict(BOX, class_id=1)):
        batch["items"][0]["boxes"] = [invalid]
        assert (await client.post(url + "/detections", json=batch)).status_code == 422
    boxes = [dict(BOX, class_id=0), dict(BOX, class_id=2), dict(BOX, class_id=2, confidence=0.25)]
    batch["items"][0]["boxes"] = boxes
    assert (await client.post(url + "/detections", json=batch)).status_code == 204
    assert (await client.get(url + "/boxes?start=0")).json()["items"] == [boxes]
    version = await _save(client, url, review["version"], 0, "pass")
    done = await client.post(url + "/complete", json={"version": version})
    assert done.status_code == 200, done.text
    async with app.state.session_factory() as session:
        passed = done.json()["pass_id"]
        assert (await session.get(DatasetClass, (passed, 5))).name == "car"
        assert (await session.get(ProjectClass, (source.project_id, 5))).color == review["review_classes"][1]["color"]
        ids = await session.scalars(select(Annotation.class_id).join(Image).where(Image.dataset_id == passed))
        assert sorted(ids) == [4, 5]


async def test_named_classes_route_only_custom_prompts_and_publish_both(client, app, sources, auth_headers):
    _, source = sources
    payload = dict(dataset_ids=[source.id], threshold=0.5, class_names=["사람", "지게차", "person", "hard hat"])
    directory = auto_labeling.MODEL_DIR
    world = directory / auto_labeling.WORLD
    text = directory / auto_labeling.TEXT
    assert (await client.post(BASE, json=payload)).status_code == 503
    world.write_bytes(b"world")
    assert (await client.post(BASE, json=payload)).status_code == 503
    text.write_bytes(b"backend only")
    assert (await client.get(f"{BASE}/models/{text.name}")).status_code == 404
    assert (await client.get(f"{BASE}/models/{world.name}")).content == b"world"
    assert (await client.get(f"{BASE}/models/{world.name}", headers=auth_headers(3))).status_code == 404
    response = await client.post(BASE, json=payload)
    assert response.status_code == 201, response.text
    url = f"{BASE}/{response.json()['ids'][0]}"
    review = await _review(client, url)
    assert review["model_classes"] == [
        {"class_id": 0, "name": "person"},
        {"class_id": 80, "name": "forklift", "prompt": "forklift"},
        {"class_id": 81, "name": "hard hat", "prompt": "hard hat"},
    ]
    with patch.object(auto_labeling, "embeddings", return_value=[[0.1], [0.2]]) as encode:
        assert (await client.get(url + "/embeddings", headers=auth_headers(3))).status_code == 404
        assert (await client.get(url + "/embeddings")).json()["items"] == [[0.1], [0.2]]
        encode.assert_called_once_with(text, ("forklift", "hard hat"))
    batch = _batch(review)
    batch["items"][0]["boxes"] = [dict(BOX, class_id=i) for i in (0, 80, 81)]
    assert (await client.post(url + "/detections", json=batch)).status_code == 204
    version = await _save(client, url, review["version"], 0, "pass")
    done = await client.post(url + "/complete", json={"version": version})
    assert done.status_code == 200, done.text
    async with app.state.session_factory() as session:
        passed = done.json()["pass_id"]
        assert (await session.get(DatasetClass, (passed, 5))).name == "forklift"
        assert (await session.get(DatasetClass, (passed, 6))).name == "hard hat"
        ids = await session.scalars(select(Annotation.class_id).join(Image).where(Image.dataset_id == passed))
        assert sorted(ids) == [4, 5, 6]


async def test_names_validate_before_creating_jobs_and_require_only_selected_models(client, sources, monkeypatch):
    first, second = sources
    payload = dict(dataset_ids=[first.id], threshold=0.5)
    for invalid in ({}, {"class_names": []}, {"class_names": ["person"], "model_class_ids": [0]},
                    {"class_names": ["person", "미등록 객체"]}, {"class_names": ["a"] * 101}):
        assert (await client.post(BASE, json=payload | invalid)).status_code == 422
    response = await client.post(BASE, json=dict(payload, class_names=["사람", "truck"]))
    assert response.status_code == 201
    url = f"{BASE}/{response.json()['ids'][0]}"
    assert (await client.get(url + "/embeddings")).json() == {"items": []}
    monkeypatch.setattr(auto_labeling, "_models", lambda: [auto_labeling.WORLD])
    (auto_labeling.MODEL_DIR / auto_labeling.TEXT).write_bytes(b"encoder")
    response = await client.post(BASE, json=dict(dataset_ids=[second.id], threshold=0.5, class_names=["지게차"]))
    assert response.status_code == 201
    review = await _review(client, f"{BASE}/{response.json()['ids'][0]}")
    assert review["model_class_id"] == 80 and review["class_name"] == "forklift"


async def test_missing_fixed_model_cannot_fall_back_to_another_preset(client, sources, monkeypatch):
    monkeypatch.setattr(auto_labeling, "_models", lambda: ["yolo26n.onnx"])
    assert (await client.get(BASE + "/options")).json()["models"] == []
    assert (await client.post(BASE, json=_request(sources[0]))).status_code == 422


async def test_completion_conflicts_leave_review_intact(client, app, sources):
    _, source = sources
    url, = await _start(client, source)
    review = await _review(client, url)
    assert (await client.post(url + "/detections", json=_batch(review))).status_code == 204
    version = await _save(client, url, review["version"], 0, "pass")
    async with app.state.session_factory() as session:
        collision = Dataset(name=source.name + "_pass", workspace_id=source.workspace_id,
                            project_id=source.project_id, status="ready", storage_path="")
        session.add(collision)
        await session.commit()
    complete = url + "/complete"
    assert (await client.post(complete, json={"version": version})).status_code == 409
    async with app.state.session_factory() as session:
        await session.delete(await session.get(Dataset, collision.id))
        stored = await session.get(Dataset, source.id)
        stored.image_count += 1
        await session.commit()
    assert (await client.post(complete, json={"version": version})).status_code == 409
    assert (await _review(client, url))["version"] == version


async def test_quota_rollback_and_new_class_on_retry(client, app, sources):
    first, source = sources
    response = await client.post(BASE, json=dict(_request(source), model_class_id=1))
    url = f"{BASE}/{response.json()['ids'][0]}"
    review = await _review(client, url)
    assert (await client.post(url + "/detections", json=_batch(review))).status_code == 204
    version = await _save(client, url, review["version"], 0, "pass")
    parent = app.state.settings.storage_dir / "datasets"
    original_directories = set(parent.iterdir())
    async with app.state.session_factory() as session:
        used = await get_bytes_used(session, source.workspace_id)
        await set_quota_limit(session, source.workspace_id, used)
        await session.commit()
    with patch("app.services.dataset_merge.os.link", side_effect=OSError("copy required")):
        complete = url + "/complete"
        assert (await client.post(complete, json={"version": version})).status_code == 413
        assert set(parent.iterdir()) == original_directories
        assert (await _review(client, url))["reviewed"] == 1
        async with app.state.session_factory() as session:
            assert await session.get(ProjectClass, (source.project_id, 5)) is None
            assert await get_bytes_used(session, source.workspace_id) == used
            await set_quota_limit(session, source.workspace_id, used + 1024)
            await session.commit()
        done = await client.post(complete, json={"version": version})
        assert done.status_code == 200, done.text

    async with app.state.session_factory() as session:
        for dataset_id in [first.id, source.id, done.json()["pass_id"], done.json()["fail_id"]]:
            assert (await session.get(DatasetClass, (dataset_id, 5))).name == "bicycle"
        image = await session.scalar(select(Image).where(Image.dataset_id == done.json()["pass_id"]))
        assert await get_bytes_used(session, source.workspace_id) == used + image.original_bytes + image.thumb_bytes
        assert await session.scalar(select(Annotation.class_id).where(Annotation.image_id == image.id)) == 5

async def test_cannot_process_merged_dataset_and_its_source_together(client, app, sources):
    merged, original = sources
    async with app.state.session_factory() as session:
        session.add(DatasetMergeSource(merged_dataset_id=merged.id, source_dataset_id=original.id, position=0))
        await session.commit()
    assert (await client.post(BASE, json=_request(merged, original))).status_code == 409
    assert (await client.get(BASE)).json()["items"] == []


def _onnx(*, names="{0: 'person', 1: '지게차'}", task="detect", output=(1, 6, 2100)):
    from onnx import TensorProto, helper

    image = helper.make_tensor_value_info("rgb", TensorProto.FLOAT, [1, 3, 320, 320])
    result = helper.make_tensor_value_info("pred", TensorProto.FLOAT, list(output))
    shape = helper.make_tensor("shape", TensorProto.INT64, [len(output)], list(output))
    graph = helper.make_graph([helper.make_node("ConstantOfShape", ["shape"], ["pred"])],
                              "detector", [image], [result], initializer=[shape])
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    helper.set_model_props(model, {"task": task, "names": names})
    return model.SerializeToString()


async def test_upload_model_resumes_across_datasets_and_is_private_until_inference_finishes(client, app, sources):
    import os
    from app.services.auto_label_weights import sweep_weights, weight_dir

    root = app.state.settings.storage_dir
    model = _onnx()
    params = dict(threshold=.6, format="onnx", dataset_ids=[s.id for s in sources])
    response = await client.post(BASE + "/weights/upload", params=params, content=model)
    assert response.status_code == 201, response.text
    first, second = [f"{BASE}/{i}" for i in response.json()["ids"]]
    review = await _review(client, first)
    assert review["weight_source"] == {"label": "업로드 · .onnx", "size": 320}
    assert review["model_classes"] == [dict(class_id=0, name="person"), dict(class_id=1, name="지게차")]
    assert [c["name"] for c in review["review_classes"]] == ["0", "person", "지게차"]
    assert (await client.get(first + "/weights", headers={"X-Workspace-Id": "2"})).status_code == 404
    assert (await client.get(BASE + "/models/" + review["model"])).status_code == 404
    download = await client.get(first + "/weights")
    assert download.content == model and "no-store" in download.headers["cache-control"]
    path, = weight_dir(root).iterdir()
    os.utime(path, (1, 1))
    for url in (first, second):
        await sweep_weights(app.state.session_factory, root)
        assert (await client.get(url + "/weights")).content == model
        batch = _batch(await _review(client, url))
        for frame in batch["items"]:
            frame["boxes"] = [dict(BOX, class_id=1)]
        assert (await client.post(url + "/detections", json=batch)).status_code == 204
        assert (await client.get(url + "/weights")).status_code == 404
    await sweep_weights(app.state.session_factory, root)
    assert not path.exists()
    version = await _save(client, second, 0, 0, "pass")
    result = await client.post(second + "/complete", json={"version": version})
    assert result.status_code == 200, result.text
    async with app.state.session_factory() as session:
        assert await session.scalar(select(ProjectClass.name).where(
            ProjectClass.project_id == sources[1].project_id, ProjectClass.class_id == 6,
        )) == "지게차"


async def test_bad_weights_do_not_create_jobs_or_keep_files(client, app, sources, monkeypatch):
    from app.services import auto_label_weights
    params = dict(threshold=.5, dataset_ids=[sources[0].id])
    for fmt, data in (("pt", b"invalid"), ("onnx", b""), ("onnx", _onnx(task="segment")),
                      ("onnx", _onnx(names="")), ("onnx", _onnx(output=(1, 8, 8400))),
                      ("onnx", _onnx(names="['a', 'a']")), ("bin", b"invalid")):
        response = await client.post(BASE + "/weights/upload", params=dict(params, format=fmt), content=data)
        assert response.status_code == 422, response.text
    monkeypatch.setattr(auto_label_weights, "MAX_BYTES", 10)
    response = await client.post(BASE + "/weights/upload", params=dict(params, format="onnx"), content=_onnx())
    assert response.status_code == 413
    assert (await client.get(BASE)).json()["items"] == []
    assert not list(auto_label_weights.weight_dir(app.state.settings.storage_dir).iterdir())


async def test_workspace_checkpoints_and_uploaded_pt_are_exported_as_detection_models(client, app, sources):
    import onnx
    import torch
    from ultralytics.nn.tasks import DetectionModel
    from app.models import TrainingRun

    folder = app.state.settings.storage_dir / "train" / "artifacts"
    folder.mkdir(parents=True)
    model = DetectionModel("yolo26n.yaml", nc=2, verbose=False)
    model.names = {0: "truck", 1: "차량"}
    torch.save({"model": model.half(), "ema": None}, folder / "best.pt")
    (folder / "last.pt").symlink_to(folder / "best.pt")
    async with app.state.session_factory() as session:
        def run(state="done", weights="yolo26n.pt"):
            return TrainingRun(workspace_id=sources[0].workspace_id, created_by=1, dataset_name="test-auto-warehouse",
                               out_dir="train", epochs=1, imgsz=640, batch=1, split_mode="2way", ratios={},
                               seed=1, state=state, weights=weights, training_args={"_run_name": "day"},
                               class_map=[{"name": "truck"}, {"name": "차량"}])
        valid = run()
        teammate = run()
        teammate.created_by = 2
        session.add_all([valid, teammate, run("failed"), run(weights="yolo26n-seg.pt")])
        await session.commit()
    other = {"X-Workspace-Id": "1"}
    history = "/api/runs?group=ended&for_auto_label=true"
    assert (await client.get(history, headers=other)).json()["items"] == []
    page = (await client.get(history)).json()
    assert page["total"] == 1
    item, = page["items"]
    assert item["id"] == valid.id and item["run_name"] == "day"
    assert item["class_names"] == ["truck", "차량"] and item["checkpoints"] == ["best.pt"]
    normal = (await client.get("/api/runs?group=ended")).json()
    assert normal["total"] == 4 and all("checkpoints" not in r for r in normal["items"])
    body = dict(run_id=valid.id, dataset_ids=[sources[0].id], threshold=.6, checkpoint="best.pt")
    route = BASE + "/weights/run"
    assert (await client.post(route, json=dict(body, run_id=teammate.id))).status_code == 404
    assert (await client.post(route, headers=other, json=body)).status_code == 404
    assert (await client.post(route, json=dict(body, checkpoint="last.pt"))).status_code == 404
    assert (await client.post(route, json=dict(body, checkpoint="../best.pt"))).status_code == 422
    trained = await client.post(route, json=body)
    uploaded = await client.post(BASE + "/weights/upload", params=dict(
        dataset_ids=[sources[1].id], threshold=.3, format="pt",
    ), content=(folder / "best.pt").read_bytes())
    for response in (trained, uploaded):
        assert response.status_code == 201, response.text
        url = BASE + "/" + str(response.json()["ids"][0])
        job = await _review(client, url)
        assert job["model_classes"] == [dict(class_id=0, name="truck"), dict(class_id=1, name="차량")]
        assert job["weight_source"]["size"] == 640
        exported = onnx.load_from_string((await client.get(url + "/weights")).content)
        onnx.checker.check_model(exported)
        assert [d.dim_value for d in exported.graph.output[0].type.tensor_type.shape.dim] == [1, 300, 6]


async def test_weight_chunks_are_private_ordered_and_consumed_once(client, app, sources):
    from app.services.auto_label_weights import weight_dir
    root = app.state.settings.storage_dir
    model = _onnx()
    token = "f" * 32
    parts = BASE + "/weights/parts/" + token
    params = dict(format="onnx", size=len(model))
    start = dict(params, dataset_ids=[sources[1].id], threshold=.5, upload_id=token)
    assert (await client.put(parts, params=dict(params, offset=0), content=model[:40])).status_code == 204
    assert (await client.put(parts, headers={"X-Workspace-Id": "1"}, params=dict(params, offset=40),
                             content=model[40:])).status_code == 409
    assert (await client.put(parts, params=dict(params, offset=41), content=model[40:50])).status_code == 409
    assert (await client.post(BASE + "/weights/upload", params=start)).status_code == 409
    assert (await client.put(parts, params=dict(params, offset=40), content=model[40:])).status_code == 204
    response = await client.post(BASE + "/weights/upload", params=start)
    assert response.status_code == 201, response.text
    url = f"{BASE}/{response.json()['ids'][0]}/weights"
    assert (await client.get(url)).content == model
    assert (await client.post(BASE + "/weights/upload", params=start)).status_code == 409
    assert len(list(weight_dir(root).iterdir())) == 1


async def test_weight_conversion_waits_for_previous_request(client, sources, monkeypatch):
    import asyncio
    from app.services import auto_label_weights

    lock = asyncio.Lock()
    monkeypatch.setattr(auto_label_weights, "_conversion", lock)
    await lock.acquire()
    request = asyncio.create_task(client.post(
        BASE + "/weights/upload", params=dict(format="onnx", dataset_ids=[sources[0].id], threshold=.4),
        content=_onnx(),
    ))
    try:
        await asyncio.sleep(.15)
        assert not request.done()
    finally:
        lock.release()
    assert (await request).status_code == 201


async def test_missing_onnx_is_reported_as_a_server_dependency(client, sources, monkeypatch):
    from app.services import auto_label_weights

    monkeypatch.setattr(auto_label_weights, "WORKER_FLAGS", ("-I", "-S"))
    monkeypatch.setattr(auto_label_weights, "find_spec", lambda name: None)
    response = await client.post(BASE + "/weights/upload", params=dict(
        format="onnx", threshold=.3, dataset_ids=[sources[1].id],
    ), content=_onnx())
    assert response.status_code == 503 and "ONNX" in response.json()["detail"]
    assert (await client.get(BASE)).json()["items"] == []


async def test_converter_blocks_unrelated_files_and_sockets(tmp_path):
    import subprocess
    import sys
    from app.services import auto_label_sandbox

    for name in ("source", "output", "unrelated"):
        (tmp_path / name).write_text("sample")
    check = """
import runpy, socket, sys
from pathlib import Path
source, output, unrelated = map(Path, ("source", "output", "unrelated"))
runpy.run_path(sys.argv[1])["isolate"](source, [output])
assert source.read_text() == "sample"
output.write_text("ok")
for action in (unrelated.read_bytes, lambda: unrelated.write_bytes(b""), lambda: source.write_bytes(b""),
               lambda: Path("another").touch(), socket.socket, lambda: socket.socket(socket.AF_UNIX)):
    try:
        action()
    except PermissionError:
        continue
    raise AssertionError("sandbox allowed an unrelated operation")
"""
    subprocess.run([sys.executable, "-I", "-B", "-c", check, auto_label_sandbox.__file__],
                   cwd=tmp_path, env={}, check=True, timeout=5)
    assert (tmp_path / "output").read_text() == "ok"


async def test_unfinished_weight_upload_limits_cancel_and_expiry(client, app, sources, monkeypatch):
    import os
    from app.services import auto_label_weights as weights

    root = app.state.settings.storage_dir
    monkeypatch.setattr(weights, "CHUNK_BYTES", 4)
    url = BASE + "/weights/parts/" + "f" * 32
    params = dict(format="pt", size=8, offset=0)
    assert (await client.put(url, params=params, content=b"12345")).status_code == 413
    assert (await client.put(url, params=dict(params, size=weights.MAX_BYTES + 1), content=b"x")).status_code == 422
    assert (await client.put(url, params=params, content=b"1234")).status_code == 204
    path, = weights.weight_dir(root).iterdir()
    assert (await client.delete(url, params=params, headers={"X-Workspace-Id": "1"})).status_code == 204
    await weights.sweep_weights(app.state.session_factory, root)
    assert path.exists()
    assert (await client.delete(url, params=params)).status_code == 204
    assert not path.exists()
    assert (await client.put(url, params=params, content=b"1234")).status_code == 204
    os.utime(path, (1, 1))
    await weights.sweep_weights(app.state.session_factory, root)
    assert not path.exists()

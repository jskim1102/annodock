import asyncio
import errno
import json
import os
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from PIL import Image as PillowImage
from sqlalchemy import select

from app.models import (
    Dataset, DatasetClass, DatasetMergeSource, Image, ProjectClass, UploadBatch, UploadJob, UploadSession, WorkspaceMember,
    WorkspaceStorage,
)
from app.services import dataset_merge
from app.services.collect import CollectedFile
from app.services.ingest import ClassResolutionRequired, _finish_file_write, ingest_collected
from app.services.quota import get_bytes_used, get_referenced_bytes, set_quota_limit
from app.services.upload_drafts import sweep_upload_drafts
from tests.test_dataset_merge import training_body

pytestmark = pytest.mark.asyncio

COMMIT = "/api/datasets/upload-commit"
DISCARD = "/api/datasets/upload-discard"
MANIFEST = {"total_size": 100, "largest_file_size": 100, "expected_extracted_size": 100, "file_count": 1}


async def project(client, headers=None):
    response = await client.post("/api/projects", headers=headers, json={"name": f"test-project-{uuid4().hex}"})
    assert response.status_code == 201, response.text
    return response.json()


async def draft(client, project_id, headers=None, *, legacy=False):
    response = await client.post("/api/datasets", headers=headers, json={
        "project_id": project_id, "name": f"test-draft-{uuid4().hex}", "upload_draft": True,
        **({} if legacy else {"await_commit": True}),
    })
    assert response.status_code == 201, response.text
    return response.json()["id"]


async def process(app, tmp_path, dataset_id, *, count=1, partition_size=5000, catalog="cat\ndog\n"):
    async with app.state.session_factory() as session:
        job = UploadJob(dataset_id=dataset_id, kind="folder")
        session.add(job)
        await session.commit()
    files = []
    for index in range(count):
        path = tmp_path / f"img{index}.jpg"
        PillowImage.new("RGB", (20, 20)).save(path)
        files.append(CollectedFile(path.name, path, "image", None))
        label = path.with_suffix(".txt")
        label.write_text("0 .5 .5 .2 .2\n")
        files.append(CollectedFile(label.name, label, "label", None))
    classes = tmp_path / "classes.txt"
    classes.write_text(catalog)
    files.append(CollectedFile(classes.name, classes, "classfile", None))
    await ingest_collected(app.state.settings.model_copy(update={"dataset_max_images": partition_size}),
                           app.state.session_factory, job.id, files)
    return job.id


async def team(client, app, auth_headers):
    workspace = (await client.post("/api/workspaces", json={"name": "test-team"})).json()["id"]
    async with app.state.session_factory() as session:
        session.add(WorkspaceMember(workspace_id=workspace, user_id=2, role="editor"))
        await session.commit()
    headers = {"X-Workspace-Id": str(workspace)}
    return workspace, headers, {**headers, **auth_headers(2)}


async def test_hidden_from_members_and_actions_until_atomic_commit(client, app, tmp_path, auth_headers):
    _, owner, editor = await team(client, app, auth_headers)
    parent = await project(client, owner)
    pid = parent["id"]
    root = await draft(client, pid, editor)
    pending = await draft(client, pid, editor)
    job_id = await process(app, tmp_path, root)
    body = {"dataset_ids": [root]}
    progress = [f"/api/jobs/{job_id}", f"/api/datasets/{root}/issues"]
    for url in progress:
        assert (await client.get(url, headers=owner)).status_code == 404
        assert (await client.get(url, headers=editor)).status_code == 200
    async with app.state.session_factory() as session:
        image = await session.scalar(select(Image.id).where(Image.dataset_id == root))
    for headers in (owner, editor):
        summary = (await client.get(f"/api/projects/{pid}", headers=headers)).json()
        assert summary["dataset_count"] == summary["class_count"] == 0
        assert summary["datasets"] == [] and summary["updated_at"] == parent["updated_at"]
        listing = (await client.get("/api/projects", headers=headers)).json()["items"]
        assert next(p for p in listing if p["id"] == pid)["dataset_count"] == 0
        assert (await client.get("/api/datasets", headers=headers)).json()["total"] == 0
        for path in (f"/api/datasets/{root}", f"/api/datasets/{root}/images",
                     f"/api/images/{image}/annotations", f"/api/images/{image}/file"):
            assert (await client.get(path, headers=headers)).status_code == 404
        assert (await client.post(f"/api/datasets/{root}/claim", json={}, headers=headers)).status_code == 404
    assert (await client.post(COMMIT, json=body, headers=owner)).status_code == 404
    assert (await client.post(DISCARD, json=body, headers=owner)).status_code == 204
    assert (await client.post(DISCARD, json={"dataset_ids": [root, root, 2**40]}, headers=owner)).status_code == 204
    assert (await client.post(COMMIT, json={"dataset_ids": [root, pending]}, headers=editor)).status_code == 409
    assert (await client.get(f"/api/datasets/{root}", headers=editor)).status_code == 404
    # A project catalog edit during the wait preserves unpublished classes and adds the new class to the draft.
    edited = await client.put(f"/api/projects/{pid}/classes", headers=owner, json={
        "expected_updated_at": parent["updated_at"], "classes": [{"class_id": None, "name": "bird", "color": "#abcdef"}],
    })
    assert edited.status_code == 200, edited.text
    for _ in range(2):
        committed = await client.post(COMMIT, json={**body, "confirm_labeling": True}, headers=editor)
        assert committed.status_code == 200 and committed.json()["datasets"][0]["status"] == "ready"
    assert (await client.post(COMMIT, json=body, headers=owner)).status_code == 200
    assert (await client.post(COMMIT, json=body)).status_code == 404  # different workspace
    for url in progress:
        assert (await client.get(url, headers=owner)).status_code == 200
    assert (await client.post(DISCARD, json=body, headers=editor)).status_code == 204
    visible = (await client.get(f"/api/projects/{pid}", headers=owner)).json()
    assert visible["datasets"][0]["labeling_confirmed_at"] is not None
    assert visible["dataset_count"] == 1 and visible["classes"][0]["name"] == "bird"
    assert {row["name"] for row in visible["classes"]} == {"bird", "cat", "dog"}
    assert (await client.get(f"/api/datasets/{root}/classes", headers=editor)).json()["classes"] == [
        {"class_id": row["class_id"], "name": row["name"]} for row in visible["classes"]
    ]


@pytest.mark.parametrize("confirmed", [False, True])
async def test_labeling_choice_covers_all_new_parts_once(client, app, tmp_path, confirmed):
    pid = (await project(client))["id"]
    root = await draft(client, pid)
    job_id = await process(app, tmp_path, root, count=2, partition_size=1)
    assert (await client.get(f"/api/jobs/{job_id}")).json()["has_label_source"] is True
    body = {"dataset_ids": [root], "confirm_labeling": confirmed}
    assert (await client.post(COMMIT, json={**body, "confirm_labeling": "false"})).status_code == 422
    assert (await client.post(COMMIT, json=body)).status_code == 200
    assert (await client.post(COMMIT, json={**body, "confirm_labeling": not confirmed})).status_code == 200
    parts = (await client.get(f"/api/projects/{pid}")).json()["datasets"]
    assert len(parts) == 2
    assert all(bool(part["labeling_confirmed_at"]) == confirmed for part in parts)


async def test_matching_empty_label_file_can_be_confirmed(client, app, tmp_path):
    pid = (await project(client))["id"]
    root = await draft(client, pid)
    async with app.state.session_factory() as session:
        job = UploadJob(dataset_id=root, kind="folder")
        session.add(job)
        await session.commit()
    image, label = tmp_path / "bg.jpg", tmp_path / "bg.txt"
    PillowImage.new("RGB", (20, 20)).save(image)
    label.write_text("")
    await ingest_collected(app.state.settings, app.state.session_factory, job.id, [
        CollectedFile(image.name, image, "image", None), CollectedFile(label.name, label, "label", None),
    ])
    result = (await client.get(f"/api/jobs/{job.id}")).json()
    assert result["datasets"][0]["annotation_count"] == 0 and result["has_label_source"]
    assert (await client.post(COMMIT, json={"dataset_ids": [root], "confirm_labeling": True})).status_code == 200
    assert (await client.get(f"/api/projects/{pid}")).json()["datasets"][0]["labeling_confirmed_at"]


@pytest.mark.parametrize("reap", [False, True])
async def test_reclaim_partition_files_classes_and_quota(client, app, tmp_path, auth_headers, reap):
    workspace, owner, editor = await team(client, app, auth_headers)
    pid = (await project(client, owner))["id"]
    root = await draft(client, pid, editor)
    survivor = await draft(client, pid, editor)
    upload = await client.post(f"/api/datasets/{root}/uploads", headers=editor, json={
        "filename": "file.zip", "size": 10, "chunk_size": 10, "kind": "zip",
    })
    assert upload.status_code == 201, upload.text
    upload_id = upload.json()["upload_id"]
    job_id = await process(app, tmp_path, root, count=2, partition_size=1)
    storage = app.state.settings.storage_dir
    async with app.state.session_factory() as session:
        group = (await session.get(Dataset, root)).upload_group_id
        parts = list(await session.scalars(select(Dataset).where(Dataset.upload_group_id == group)))
        assert len(parts) == 2
        usage = await session.get(WorkspaceStorage, workspace)
        assert usage.bytes_used > 100
        await set_quota_limit(session, workspace, usage.bytes_used)
        # Only one of the tentative project classes is used outside the group.
        session.add(DatasetClass(dataset_id=survivor, class_id=0, name="cat"))
        await session.commit()
    paths = [storage / part.storage_path for part in parts] + [storage / "uploads" / str(upload_id)]
    assert all(path.is_dir() for path in paths)
    assert (await client.get("/api/storage", headers=owner)).json()["used_bytes"] == usage.bytes_used
    assert (await client.get("/api/storage", headers=auth_headers(2))).json()["used_bytes"] == 0
    batch_url = f"/api/datasets/{survivor}/upload-batches/{uuid4()}"
    assert (await client.put(batch_url, headers=editor, json=MANIFEST)).status_code == 413
    if reap:
        async with app.state.session_factory() as session:
            # An active sibling upload is kept during the same sweep.
            session.add(UploadJob(dataset_id=survivor, kind="folder", state="running"))
            await session.commit()
        await sweep_upload_drafts(app.state.session_factory, storage_dir=storage,
                                  now=datetime.now(timezone.utc) + timedelta(hours=25))
    else:
        assert (await client.delete(f"/api/datasets/{root}", headers=editor)).status_code == 404
        for _ in range(2):
            assert (await client.post(DISCARD, headers=editor, json={"dataset_ids": [parts[1].id]})).status_code == 204
    assert not any(path.exists() for path in paths)
    async with app.state.session_factory() as session:
        for part in parts:
            assert await session.get(Dataset, part.id) is None
        assert await session.get(UploadJob, job_id) is None
        assert await session.get(UploadSession, upload_id) is None
        assert await get_bytes_used(session, workspace) == 0
        assert (await session.get(ProjectClass, (pid, 0))).upload_dataset_id is None
        assert await session.get(ProjectClass, (pid, 1)) is None
    assert (await client.put(batch_url, headers=editor, json=MANIFEST)).status_code == 200


async def test_reaper_respects_activity_and_legacy_datasets(client, app):
    pid = (await project(client))["id"]
    now = datetime.now(timezone.utc)
    old = now - timedelta(hours=25)
    names = ["old_batch", "new_batch", "session", "file", "waiting", "expired_wait", "queued", "legacy", "published"]
    ids = {name: await draft(client, pid) for name in names}
    for name in ("old_batch", "new_batch"):
        assert (await client.put(f"/api/datasets/{ids[name]}/upload-batches/{uuid4()}", json=MANIFEST)).status_code == 200
    for name in ("session", "file"):
        result = await client.post(f"/api/datasets/{ids[name]}/uploads", json={
            "filename": "test.zip", "kind": "zip", "chunk_size": 1, "size": 1,
        })
        assert result.status_code == 201
    async with app.state.session_factory() as session:
        for name, dataset_id in ids.items():
            row = await session.get(Dataset, dataset_id)
            row.created_at = old
            if name == "legacy":
                row.created_by = None
            elif name == "published":
                row.is_placeholder = False
            elif name in ("waiting", "expired_wait", "queued"):
                if name == "expired_wait":
                    row.created_at = now - timedelta(days=8)
                session.add(UploadJob(dataset_id=dataset_id, kind="folder", updated_at=row.created_at,
                                      state="queued" if name == "queued" else "awaiting_class_resolution"))
        batch = await session.scalar(select(UploadBatch).where(UploadBatch.dataset_id == ids["old_batch"]))
        batch.updated_at = old
        file_session = await session.scalar(select(UploadSession).where(UploadSession.dataset_id == ids["file"]))
        file_session.created_at = old
        folder = app.state.settings.storage_dir / "uploads" / str(file_session.id)
        (folder / "fresh.part").write_bytes(b"x")
        os.utime(folder, (old.timestamp(), old.timestamp()))
        await session.commit()
    await sweep_upload_drafts(app.state.session_factory, storage_dir=app.state.settings.storage_dir, now=now)
    async with app.state.session_factory() as session:
        for name, dataset_id in ids.items():
            assert (await session.get(Dataset, dataset_id) is None) == (name in ("old_batch", "expired_wait")), name


async def test_discard_cancels_local_ingest_and_refuses_a_remote_worker(client, app):
    root = await draft(client, (await project(client))["id"])
    async with app.state.session_factory() as session:
        job = UploadJob(dataset_id=root, kind="folder", state="running")
        session.add(job)
        await session.commit()
    body = {"dataset_ids": [root]}
    assert (await client.post(COMMIT, json=body)).status_code == 409
    assert (await client.post(DISCARD, json=body)).status_code == 409
    task = asyncio.create_task(asyncio.Event().wait(), name=f"dataset-ingest-{job.id}")
    app.state.job_tasks.add(task)
    try:
        assert (await client.post(DISCARD, json=body)).status_code == 204
        assert task.cancelled()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_cancel_waits_for_an_inflight_file_write(tmp_path):
    started = asyncio.Event()
    finish = asyncio.Event()
    path = tmp_path / "thumbnail"

    async def write():
        started.set()
        await finish.wait()
        await asyncio.to_thread(path.write_bytes, b"done")

    task = asyncio.create_task(_finish_file_write(write()))
    await started.wait()
    task.cancel("upload-discard")
    await asyncio.sleep(0)
    assert not task.done()
    finish.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert path.read_bytes() == b"done"


async def test_legacy_ingest_and_catalog_changes_while_waiting(client, app, tmp_path):
    pid = (await project(client))["id"]
    legacy = await draft(client, pid, legacy=True)
    async with app.state.session_factory() as session:
        original = await session.get(Dataset, legacy)
        assert original.class_count == 0 and original.created_by is None
    waiting = await draft(client, pid)
    assert waiting != legacy
    async with app.state.session_factory() as session:
        old = await session.get(Dataset, legacy)
        assert old.name == original.name and old.created_by is None and old.is_placeholder and old.status == "pending"
        assert (await session.get(Dataset, waiting)).created_by == 1
    await process(app, tmp_path, waiting, catalog="cat\n")
    await process(app, tmp_path, legacy, catalog="cat\ndog\n")
    assert (await client.get(f"/api/datasets/{legacy}")).json()["status"] == "ready"
    assert (await client.get(f"/api/projects/{pid}")).json()["class_count"] == 2
    assert (await client.get(f"/api/datasets/{waiting}")).status_code == 404
    rename = await client.patch(f"/api/projects/{pid}/classes/1", json={"name": "hound"})
    assert rename.status_code == 200
    committed = await client.post(COMMIT, json={"dataset_ids": [waiting]})
    assert committed.json()["datasets"][0]["class_count"] == 2
    assert (await client.get(f"/api/datasets/{waiting}/classes")).json()["classes"] == [
        {"class_id": 0, "name": "cat"}, {"class_id": 1, "name": "hound"},
    ]


async def test_classes_set_after_an_image_only_upload_reach_the_dataset_on_commit(client, app, tmp_path):
    """The upload page's 클래스 설정 saves project classes while the upload is still unpublished."""
    pid = (await project(client))["id"]
    waiting = await draft(client, pid)
    async with app.state.session_factory() as session:
        job = UploadJob(dataset_id=waiting, kind="folder")
        session.add(job)
        await session.commit()
    path = tmp_path / "only.jpg"
    PillowImage.new("RGB", (20, 20)).save(path)
    await ingest_collected(app.state.settings, app.state.session_factory, job.id,
                           [CollectedFile(path.name, path, "image", None)])
    current = (await client.get(f"/api/projects/{pid}")).json()
    assert current["class_count"] == 0
    saved = await client.put(f"/api/projects/{pid}/classes", json={"expected_updated_at": current["updated_at"], "classes": [
        {"class_id": None, "name": "fire", "color": "#ff0000"}, {"class_id": None, "name": "smoke", "color": "#888888"},
    ]})
    assert saved.status_code == 200, saved.text
    # Saving classes must not publish the upload: 업로드 완료 still decides that.
    assert (await client.get(f"/api/datasets/{waiting}")).status_code == 404
    assert (await client.get(f"/api/jobs/{job.id}")).json()["has_label_source"] is False
    assert (await client.post(COMMIT, json={"dataset_ids": [waiting], "confirm_labeling": True})).status_code == 422
    committed = await client.post(COMMIT, json={"dataset_ids": [waiting]})
    assert committed.status_code == 200, committed.text
    assert committed.json()["datasets"][0]["class_count"] == 2
    assert (await client.get(f"/api/datasets/{waiting}/classes")).json()["classes"] == [
        {"class_id": 0, "name": "fire"}, {"class_id": 1, "name": "smoke"},
    ]


async def test_a_per_image_json_label_asks_when_only_the_case_of_the_class_name_differs(client, app, tmp_path):
    """A loose JSON label reaches ingest, and `Fire` against the project's `fire` stays the user's call."""
    pid = (await project(client))["id"]
    current = (await client.get(f"/api/projects/{pid}")).json()
    saved = await client.put(f"/api/projects/{pid}/classes", json={"expected_updated_at": current["updated_at"], "classes": [
        {"class_id": None, "name": "fire", "color": "#ff0000"},
    ]})
    assert saved.status_code == 200, saved.text
    waiting = await draft(client, pid)
    async with app.state.session_factory() as session:
        job = UploadJob(dataset_id=waiting, kind="folder")
        session.add(job)
        await session.commit()
    image = tmp_path / "frame.jpg"
    PillowImage.new("RGB", (100, 50)).save(image)
    label = tmp_path / "frame.json"
    label.write_text(json.dumps({
        "image": {"id": 130, "file_name": "frame.jpg", "width": 100, "height": 50},
        "categories": [{"id": 1, "name": "Fire"}],
        "annotations": [{"id": 1, "image_id": 130, "category_id": 1, "bbox": [10, 5, 20, 10], "segmentation": []}],
    }))
    with pytest.raises(ClassResolutionRequired):  # the upload page's worker asks the same way
        await ingest_collected(app.state.settings, app.state.session_factory, job.id, [
            CollectedFile(image.name, image, "image", None), CollectedFile(label.name, label, "other", None),
        ], require_class_resolution=True)
    async with app.state.session_factory() as session:
        stored = await session.get(UploadJob, job.id)
        assert stored.state == "awaiting_class_resolution"
        assert [(conflict["project_name"], conflict["uploaded_name"]) for conflict in stored.class_resolution_plan["conflicts"]] == [
            ("fire", "Fire"),
        ]


async def test_legacy_parts_survive_discard_and_expiry_and_commit_with_new_draft(client, app, tmp_path):
    pid = (await project(client))["id"]
    legacy = await draft(client, pid, legacy=True)
    job = await process(app, tmp_path, legacy, count=2, partition_size=1)
    parts = [part["id"] for part in (await client.get(f"/api/jobs/{job}")).json()["datasets"]]
    assert len(parts) == 2 and parts[0] == legacy
    assert (await client.post(DISCARD, json={"dataset_ids": [legacy]})).status_code == 204
    await sweep_upload_drafts(app.state.session_factory, storage_dir=app.state.settings.storage_dir,
                              now=datetime.now(timezone.utc) + timedelta(hours=25))
    rows = (await client.get("/api/datasets")).json()["items"]
    assert {row["id"] for row in rows if row["status"] == "ready"} == set(parts)
    pending = await draft(client, pid)
    await process(app, tmp_path, pending)
    assert (await client.get(f"/api/datasets/{pending}")).status_code == 404
    response = await client.post(COMMIT, json={"dataset_ids": [parts[1], pending], "confirm_labeling": True})
    assert response.status_code == 200, response.text
    assert response.json()["job_id"] is None
    assert [row["id"] for row in response.json()["datasets"]] == [*parts, pending]
    visible = (await client.get(f"/api/projects/{pid}")).json()["datasets"]
    assert [row["id"] for row in visible if row["labeling_confirmed_at"]] == [pending]


async def test_merge_extend_and_train(client, app, tmp_path):
    parent = await project(client)
    pid = parent["id"]
    other = await project(client)
    ids = [await draft(client, pid) for _ in range(3)]
    for dataset_id in ids:
        await process(app, tmp_path, dataset_id)
    merge = {"name": "test-merge-confirmed", "dataset_ids": ids[:2]}
    assert (await client.post("/api/datasets/merge", json=merge)).status_code == 404
    assert (await client.post(f"/api/datasets/{ids[0]}/train", json=training_body())).status_code == 404
    assert (await client.post("/api/projects/merge", json={
        "name": "test-project-merge", "projects": [
            {"project_id": p["id"], "expected_updated_at": p["updated_at"]} for p in (parent, other)
        ],
    })).status_code == 409
    assert (await client.post(COMMIT, json={"dataset_ids": ids[:2]})).status_code == 200
    merged = await client.post("/api/datasets/merge", json=merge)
    assert merged.status_code == 201, merged.text
    url = f"/api/datasets/{merged.json()['id']}/merge-sources"
    body = {"dataset_ids": ids[2:]}
    assert (await client.post(url, json=body)).status_code == 404
    assert (await client.post(COMMIT, json=body)).status_code == 200
    assert (await client.post(url, json=body)).status_code == 200


async def test_merge_limit_counts_all_parts_before_publication(client, app):
    pid = (await project(client))["id"]
    group = uuid4()
    async with app.state.session_factory() as session:
        parts = [Dataset(project_id=pid, workspace_id=1, created_by=1,
                         is_placeholder=True, status="ready", name=f"test-{group}-{i}",
                         storage_path=f"datasets/{group}-{i}", upload_group_id=group,
                         upload_part_index=i, upload_part_count=201) for i in range(1, 202)]
        session.add_all(parts)
        await session.commit()
        body = {"dataset_ids": [parts[0].id]}
    rejected = await client.post(COMMIT, json={**body, "name": f"test-one-{group}"})
    assert rejected.status_code == 409
    assert rejected.json()["detail"]["code"] == "too_many_merge_sources"
    assert (await client.get(f"/api/projects/{pid}")).json()["dataset_count"] == 0
    published = await client.post(COMMIT, json=body)
    assert published.status_code == 200 and len(published.json()["datasets"]) == 201


async def _merge_state(app, workspace):
    async with app.state.session_factory() as session:
        rows = list(await session.scalars(select(Dataset).where(Dataset.workspace_id == workspace).order_by(Dataset.id)))
        links = list(await session.scalars(select(DatasetMergeSource.source_dataset_id)))
        return rows, links, await get_bytes_used(session, workspace)


@pytest.mark.parametrize("hardlink", [True, False])
async def test_several_bundles_become_one_ordinary_dataset(client, app, tmp_path, auth_headers, monkeypatch, hardlink):
    """(가) 여러 묶음을 한 번에 올려도 데이터셋 하나 — editor 도, 용량은 합치기 전과 같다."""
    workspace, owner, editor = await team(client, app, auth_headers)
    pid = (await project(client, owner))["id"]
    ids = [await draft(client, pid, editor) for _ in range(2)]
    upload = await client.post(f"/api/datasets/{ids[0]}/uploads", headers=editor, json={
        "filename": "file.zip", "size": 10, "chunk_size": 10, "kind": "zip",
    })
    assert upload.status_code == 201, upload.text
    for dataset_id in ids:
        await process(app, tmp_path, dataset_id, count=2)
    storage = app.state.settings.storage_dir
    rows, _, used = await _merge_state(app, workspace)
    gone = [storage / row.storage_path for row in rows] + [storage / "uploads" / str(upload.json()["upload_id"])]
    assert used > 0 and all(path.is_dir() for path in gone)
    name = f"test-one-{uuid4().hex}"
    body = {"dataset_ids": ids, "name": name, "confirm_labeling": True}

    assert (await client.post(COMMIT, json={"dataset_ids": ids[:1], "name": name}, headers=editor)).status_code == 422
    assert (await client.post(COMMIT, json=body, headers=owner)).status_code == 404  # not the uploader's drafts
    reserved = await client.post(COMMIT, json=body, headers=editor)
    assert reserved.status_code == 200, reserved.text
    job_id, (target,) = reserved.json()["job_id"], reserved.json()["datasets"]
    assert target["status"] == "pending" and target["name"] == name
    # 예약만 한 상태: 프로젝트에는 아무것도 보이지 않는다. 다시 부르면 같은 작업.
    assert (await client.get(f"/api/projects/{pid}", headers=owner)).json()["datasets"] == []
    assert (await client.get("/api/datasets", headers=owner)).json()["total"] == 0
    assert (await client.post(COMMIT, json=body, headers=editor)).json()["job_id"] == job_id
    assert (await client.get(f"/api/jobs/{job_id}", headers=editor)).json()["state"] == "queued"

    # 합치는 중 실패: 전부 초안으로 돌아가고, 다시 누르면 새 작업으로 된다.
    def broken(*_args, **_kwargs):
        raise RuntimeError("test-copy-failed")

    with monkeypatch.context() as patch:
        patch.setattr(dataset_merge, "copy_source_images", broken)
        await dataset_merge.run_dataset_merge_job(app.state.settings, app.state.session_factory, job_id)
    assert (await client.get(f"/api/jobs/{job_id}", headers=editor)).json()["state"] == "failed"
    issues = (await client.get(f"/api/datasets/{target['id']}/issues", headers=editor)).json()["items"]
    assert issues[0]["detail"] == "test-copy-failed"
    assert (await client.get(f"/api/projects/{pid}", headers=owner)).json()["dataset_count"] == 0
    rows, links, failed_used = await _merge_state(app, workspace)
    assert [row.is_placeholder for row in rows] == [True] * 3 and sorted(links) == ids and failed_used == used
    assert all(path.is_dir() for path in gone)

    retried = (await client.post(COMMIT, json=body, headers=editor)).json()
    assert retried["job_id"] != job_id and retried["datasets"][0]["id"] == target["id"]
    if not hardlink:
        def fail_link(_source, _target):
            raise OSError(errno.EXDEV, "cross-device link")

        monkeypatch.setattr(dataset_merge.os, "link", fail_link)
    await dataset_merge.run_dataset_merge_job(app.state.settings, app.state.session_factory, retried["job_id"])
    assert (await client.get(f"/api/jobs/{retried['job_id']}", headers=owner)).json()["state"] == "done"

    rows, links, merged_used = await _merge_state(app, workspace)
    assert [(row.id, row.name, row.is_placeholder, row.is_merged, row.merge_purpose, row.status, row.image_count)
            for row in rows] == [(target["id"], name, False, False, None, "ready", 4)]
    assert links == [] and merged_used == used
    assert not any(path.exists() for path in gone)
    summary = (await client.get(f"/api/projects/{pid}", headers=owner)).json()
    assert summary["dataset_count"] == 1
    (shown,) = summary["datasets"]
    assert shown["labeling_confirmed_at"] is not None
    assert (shown["id"], shown["is_merged"], shown["merge_purpose"], shown["source_datasets"]) == (
        target["id"], False, None, [])
    assert {row["name"] for row in summary["classes"]} == {"cat", "dog"}
    listing = (await client.get("/api/datasets", headers=owner)).json()
    assert listing["total"] == 1 and listing["items"][0]["source_datasets"] == []
    images = (await client.get(f"/api/datasets/{target['id']}/images", headers=owner)).json()
    assert images["total"] == 4
    async with app.state.session_factory() as session:
        stored = list(await session.scalars(select(Image).where(Image.dataset_id == target["id"])))
        assert len({image.stem for image in stored}) == 4
        assert all((storage / image.file_path).is_file() and (storage / image.thumb_path).is_file() for image in stored)
        assert await get_referenced_bytes(session, workspace) == merged_used
    # 지우면 용량이 0 으로 돌아간다.
    assert (await client.delete(f"/api/datasets/{target['id']}", headers=owner)).status_code == 204
    assert (await _merge_state(app, workspace))[2] == 0


async def test_discard_removes_the_reserved_merge_target(client, app, tmp_path):
    pid = (await project(client))["id"]
    name = f"test-one-{uuid4().hex}"

    async def reserve():
        ids = [await draft(client, pid) for _ in range(2)]
        for dataset_id in ids:
            await process(app, tmp_path, dataset_id)
        response = await client.post(COMMIT, json={"dataset_ids": ids, "name": name})
        return ids, response

    ids, first = await reserve()
    assert first.status_code == 200, first.text
    taken = await reserve()
    assert taken[1].status_code == 409 and taken[1].json()["detail"] == "이미 있는 이름입니다."
    assert (await client.post(DISCARD, json={"dataset_ids": taken[0]})).status_code == 204
    target = app.state.settings.storage_dir / "datasets" / str(first.json()["datasets"][0]["id"])
    assert target.is_dir()
    assert (await client.post(DISCARD, json={"dataset_ids": ids})).status_code == 204
    assert not target.exists()
    async with app.state.session_factory() as session:
        assert await session.get(Dataset, first.json()["datasets"][0]["id"]) is None
        assert await session.get(UploadJob, first.json()["job_id"]) is None
        assert await get_bytes_used(session, 1) == 0
    assert (await reserve())[1].status_code == 200


async def test_classes_registered_by_an_upload_reach_every_dataset_of_the_project(client, app, tmp_path):
    """모든 클래스는 프로젝트의 것이다 (2026-12-07 사용자) — 업로드로 새로 생긴 클래스도 다른 데이터셋에 보인다."""
    pid = (await project(client))["id"]
    older = (await client.post("/api/datasets", json={"project_id": pid, "name": f"test-older-{uuid4().hex}"})).json()["id"]

    # 초안 업로드: 업로드 완료 전에는 다른 데이터셋에 보이지 않는다
    waiting = await draft(client, pid)
    await process(app, tmp_path, waiting, catalog="fire\nsmoke\n")
    assert (await client.get(f"/api/datasets/{older}/classes")).json()["classes"] == []
    committed = await client.post(COMMIT, json={"dataset_ids": [waiting]})
    assert committed.status_code == 200, committed.text
    expected = [{"class_id": 0, "name": "fire"}, {"class_id": 1, "name": "smoke"}]
    for dataset_id in (waiting, older):
        assert (await client.get(f"/api/datasets/{dataset_id}/classes")).json()["classes"] == expected
    assert (await client.get(f"/api/datasets/{older}")).json()["class_count"] == 2

    # 바로 공개되는 업로드(초안 아님)도 같다. 이미 그 번호를 가진 데이터셋의 이름은 건드리지 않는다
    direct = (await client.post("/api/datasets", json={"project_id": pid, "name": f"test-direct-{uuid4().hex}"})).json()["id"]
    (tmp_path / "direct").mkdir()
    await process(app, tmp_path / "direct", direct, catalog="fire\nsmoke\nember\n")
    expected.append({"class_id": 2, "name": "ember"})
    for dataset_id in (direct, waiting, older):
        assert (await client.get(f"/api/datasets/{dataset_id}/classes")).json()["classes"] == expected
    assert (await client.get(f"/api/datasets/{older}")).json()["class_count"] == 3


async def test_absorbed_merge_is_done_even_when_worker_stops_at_publication(client, app, tmp_path, monkeypatch):
    from app.services.storage import FileCommit, recover_dataset_deletions

    pid = (await project(client))["id"]
    sources = [await draft(client, pid) for _ in range(2)]
    for source_id in sources:
        await process(app, tmp_path, source_id)
    response = await client.post(COMMIT, json={
        "dataset_ids": sources, "name": f"test-atomic-{uuid4().hex}", "confirm_labeling": True,
    })
    assert response.status_code == 200, response.text
    job_id = response.json()["job_id"]
    target_id = response.json()["datasets"][0]["id"]
    factory = app.state.session_factory
    root = app.state.settings.storage_dir
    original_commit = FileCommit.commit

    async def cancel_after_publication(files, session, staged):
        commit = session.commit

        async def commit_then_cancel():
            await commit()
            raise asyncio.CancelledError

        monkeypatch.setattr(session, "commit", commit_then_cancel)
        await original_commit(files, session, staged)

    monkeypatch.setattr(FileCommit, "commit", cancel_after_publication)
    with pytest.raises(asyncio.CancelledError):
        await dataset_merge.run_dataset_merge_job(app.state.settings, factory, job_id)
    await recover_dataset_deletions(root, factory, periodic=True)
    assert (await client.get(f"/api/projects/{pid}")).json()["datasets"][0]["labeling_confirmed_at"]

    async with factory() as session:
        job = await session.get(UploadJob, job_id)
        assert (job.state, job.phase, job.image_processed, job.image_total) == ("done", "done", 2, 2)
        assert await session.scalar(select(Dataset.id).where(Dataset.id.in_(sources))) is None
        images = list(await session.scalars(select(Image).where(Image.dataset_id == target_id)))
        assert len(images) == 2
        assert all((root / image.file_path).is_file() and (root / image.thumb_path).is_file() for image in images)
        # Simulate a restart with the old worker's gap between commit and completion.
        job.state = job.phase = "queued"
        await session.commit()
    await dataset_merge.run_dataset_merge_job(app.state.settings, factory, job_id)
    async with factory() as session:
        assert (await session.get(UploadJob, job_id)).state == "done"
        assert (await session.get(Dataset, target_id)).image_count == 2

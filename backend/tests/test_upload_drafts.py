import asyncio
import json
import os
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from PIL import Image as PillowImage
from sqlalchemy import select

from app.models import (
    Dataset, DatasetClass, Image, ProjectClass, UploadBatch, UploadJob, UploadSession, WorkspaceMember,
    WorkspaceStorage,
)
from app.services.collect import CollectedFile
from app.services.ingest import ClassResolutionRequired, _finish_file_write, ingest_collected
from app.services.quota import get_bytes_used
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
    transfer = await client.post(f"/api/projects/{pid}/transfer", headers=owner, json={"target_workspace_id": 1})
    assert transfer.status_code == 409
    assert transfer.json()["detail"] == {"code": "transfer_upload_active", "names": []}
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
        committed = await client.post(COMMIT, json=body, headers=editor)
        assert committed.status_code == 200 and committed.json()[0]["status"] == "ready"
    assert (await client.post(COMMIT, json=body, headers=owner)).status_code == 200
    assert (await client.post(COMMIT, json=body)).status_code == 404  # different workspace
    for url in progress:
        assert (await client.get(url, headers=owner)).status_code == 200
    assert (await client.post(DISCARD, json=body, headers=editor)).status_code == 204
    visible = (await client.get(f"/api/projects/{pid}", headers=owner)).json()
    assert visible["dataset_count"] == 1 and visible["classes"][0]["name"] == "bird"
    assert {row["name"] for row in visible["classes"]} == {"bird", "cat", "dog"}
    assert (await client.get(f"/api/datasets/{root}/classes", headers=editor)).json()["classes"] == [
        {"class_id": row["class_id"], "name": row["name"]} for row in visible["classes"]
    ]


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
        usage.quota_limit_bytes = usage.bytes_used
        # Only one of the tentative project classes is used outside the group.
        session.add(DatasetClass(dataset_id=survivor, class_id=0, name="cat"))
        await session.commit()
    paths = [storage / part.storage_path for part in parts] + [storage / "uploads" / str(upload_id)]
    assert all(path.is_dir() for path in paths)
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
    assert committed.json()[0]["class_count"] == 2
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
    committed = await client.post(COMMIT, json={"dataset_ids": [waiting]})
    assert committed.status_code == 200, committed.text
    assert committed.json()[0]["class_count"] == 2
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
    response = await client.post(COMMIT, json={"dataset_ids": [parts[1], pending]})
    assert response.status_code == 200, response.text
    assert [row["id"] for row in response.json()] == [*parts, pending]


async def test_merge_extend_extract_train_and_project_moves(client, app, tmp_path):
    parent = await project(client)
    pid = parent["id"]
    other = await project(client)
    target_workspace = (await client.post("/api/workspaces", json={"name": "test-target"})).json()["id"]
    ids = [await draft(client, pid) for _ in range(3)]
    for dataset_id in ids:
        await process(app, tmp_path, dataset_id)
    merge = {"name": "test-merge-confirmed", "dataset_ids": ids[:2]}
    assert (await client.post("/api/datasets/merge", json=merge)).status_code == 404
    assert (await client.post("/api/datasets/extract", json={
        "name": "test-extract", "dataset_ids": [ids[0]], "class_ids": [0],
    })).status_code == 404
    assert (await client.post(f"/api/datasets/{ids[0]}/train", json=training_body())).status_code == 404
    assert (await client.post(f"/api/projects/{pid}/transfer", json={
        "target_workspace_id": target_workspace,
    })).status_code == 409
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
    rejected = await client.post(COMMIT, json={**body, "for_merge": True})
    assert rejected.status_code == 409
    assert rejected.json()["detail"]["code"] == "too_many_merge_sources"
    assert (await client.get(f"/api/projects/{pid}")).json()["dataset_count"] == 0
    published = await client.post(COMMIT, json=body)
    assert published.status_code == 200 and len(published.json()) == 201

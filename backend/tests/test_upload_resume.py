"""Browser upload replay with an independent sign-in and a partial POST failure."""
import hashlib
import json
import os
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest

from app.models import Dataset
from app.services.cleanup import sweep_upload_storage
from app.services.upload_drafts import sweep_upload_drafts
from tests.test_upload_drafts import draft, project, team

pytestmark = pytest.mark.asyncio


async def create_manifest(client, pid, headers):
    did = await draft(client, pid, headers)
    bid = str(uuid4())
    base = f"/api/datasets/{did}"
    body = dict(total_size=7, largest_file_size=5, file_count=2, expected_extracted_size=7,
                selection_fingerprint="0123456789abcdef")
    path = f"{base}/upload-batches/{bid}"
    created = await client.put(path, headers=headers, json=body)
    assert created.status_code == 200, created.text
    wrong = await client.put(path, headers=headers, json={**body, "selection_fingerprint": "1" * 16})
    assert wrong.status_code == 409
    request = dict(batch_id=bid, files=[
        dict(filename="train/1.jpg", size=5, chunk_size=4, kind="folder"),
        dict(filename="train/1.txt", size=2, chunk_size=4, kind="folder"),
    ])
    response = await client.post(f"{base}/uploads/batch", headers=headers, json=request)
    assert response.status_code == 201, response.text
    return did, base, request, [item["upload_id"] for item in response.json()["uploads"]]


async def send(client, base, headers, parts):
    metadata = dict(chunks=[dict(upload_id=uid, chunk_number=n, size=len(data),
                                 sha256=hashlib.sha256(expected).hexdigest())
                            for uid, n, data, expected in parts])
    return await client.post(
        f"{base}/uploads/chunks/batch", headers=headers, data={"metadata": json.dumps(metadata)},
        files=[("chunks", (f"{i}.part", part[2], "application/octet-stream")) for i, part in enumerate(parts)],
    )


async def test_resume_partial_checksums_and_creator_scope(client, app, auth_headers):
    _, owner, editor = await team(client, app, auth_headers)
    pid = (await project(client, owner))["id"]
    did, base, body, (a, b) = await create_manifest(client, pid, editor)
    path = f"/api/projects/{pid}/resumable-uploads"
    assert (await client.get(path, headers=owner)).json() == []
    assert (await client.post(f"{base}/uploads/batch", headers=owner, json=body)).status_code == 404
    assert (await client.get(f"/api/uploads/{a}", headers=owner)).status_code == 404
    bad = await send(client, base, editor, [(a, 1, b"e", b"e"), (b, 0, b"xx", b"ok")])
    assert bad.status_code == 422, bad.text
    assert bad.json()["detail"]["rejected_indexes"] == [1]
    row, = (await client.get(path, headers=editor)).json()
    assert row["dataset_id"] == did and row["batch_id"] == body["batch_id"]
    assert row["received_bytes"] == 1 and row["total_size"] == 7
    assert datetime.fromisoformat(row["expires_at"].replace("Z", "+00:00")) > datetime.now(timezone.utc) + timedelta(hours=71)
    replay = (await client.post(f"{base}/uploads/batch", headers=editor, json=body)).json()["uploads"]
    assert replay[0]["received"] == [1]
    assert replay[0]["chunk_sha256"] == {"1": hashlib.sha256(b"e").hexdigest()}
    assert replay[1]["received"] == []
    assert not (app.state.settings.storage_dir / "uploads" / str(b) / "chunks" / "0.part").exists()
    for _ in range(2):
        good = await send(client, base, editor, [(a, 0, b"abcd", b"abcd"), (b, 0, b"ok", b"ok")])
        assert good.status_code == 204, good.text
    assert (await client.get(path, headers=editor)).json()[0]["received_bytes"] == 7
    sealed = await client.post(f"{base}/upload-batches/{body['batch_id']}/complete", headers=editor)
    assert sealed.status_code == 202, sealed.text
    row, = (await client.get(path, headers=editor)).json()
    assert row["state"] == "sealed" and row["received_bytes"] == 7


async def test_draft_retention_checks_latest_file_across_all_sessions(client, app):
    pid = (await project(client))["id"]
    did, base, _, (a, b) = await create_manifest(client, pid, {})
    assert (await send(client, base, {}, [(a, 1, b"e", b"e"), (b, 0, b"ok", b"ok")])).status_code == 204
    settings = app.state.settings
    assert settings.upload_gc_ttl_hours == 72
    now = datetime.now(timezone.utc)
    fresh = settings.storage_dir / "uploads" / str(b) / "chunks" / "0.part"
    early = settings.storage_dir / "uploads" / str(a) / "chunks" / "1.part"
    timestamp = (now + timedelta(hours=70)).timestamp()
    os.utime(fresh, (timestamp, timestamp))
    for elapsed, retained in [(48, True), (90, True), (144, False)]:
        options = dict(storage_dir=settings.storage_dir, ttl_hours=settings.upload_gc_ttl_hours,
                       now=now + timedelta(hours=elapsed))
        await sweep_upload_storage(app.state.session_factory, **options)
        await sweep_upload_drafts(app.state.session_factory, **options)
        async with app.state.session_factory() as session:
            assert (await session.get(Dataset, did) is not None) == retained
        assert fresh.exists() == early.exists() == retained


async def test_streamed_chunk_checks_digest_before_publication(client, app):
    pid = (await project(client))["id"]
    _, base, body, (uid, _) = await create_manifest(client, pid, {})
    digest = hashlib.sha256(b"abcd").hexdigest()
    headers = {"X-Chunk-Sha256": digest}
    path = f"/api/uploads/{uid}/chunks/0"
    bad = await client.put(path, content=b"XXXX", headers=headers)
    assert bad.status_code == 422
    assert bad.json()["detail"]["code"] == "chunk_checksum_mismatch"
    assert (await client.get(f"/api/uploads/{uid}")).json()["received"] == []
    assert (await client.put(path, content=b"abcd", headers=headers)).status_code == 204
    replay = (await client.post(f"{base}/uploads/batch", json=body)).json()["uploads"]
    assert replay[0]["chunk_sha256"] == {"0": digest}

from __future__ import annotations

import asyncio
import os
from dataclasses import replace
from datetime import datetime
from pathlib import Path

import httpx
import pytest
from PIL import Image as PillowImage
from sqlalchemy import func, select, text
from sqlalchemy.engine import make_url

from app.models import Annotation, Dataset, Image, MarketImportJob, Project, Workspace
from app.services import market_import
from app.services.market_import import run_market_import
from tests.test_market_import import market_admin, mixed_source, no_faces, picture, label, start_import

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("no_faces")]


PUBLIC = "/api/labeling-market/listings"
ADMIN = "/api/admin/labeling-market/listings"


async def labeling_import(client, app, name, label_type="bbox"):
    response = await client.post(f"/api/admin/market/sources/{name}/labeling-import", json={"label_type": label_type})
    assert response.status_code == 202, response.text
    job = response.json()
    assert job["kind"] == "labeling" and job["label_type"] == label_type
    await run_market_import(app, job["id"])
    response = await client.get(f"/api/admin/market/imports/{job['id']}")
    assert response.status_code == 200
    result = response.json()
    assert result["state"] == "done", result
    assert result["kind"] == "labeling" and result["label_type"] == label_type
    return result


def unlabeled_source(folder, count=8):
    for i in range(count):
        picture(folder, f"unlabeled/{i}.jpg")


@pytest.mark.parametrize("label_type", ["bbox", "polygon"])
async def test_images_are_copied_with_their_labels_and_repeat_is_idempotent(client, app, market_admin, label_type):
    folder = market_admin / "[1]_test-labeling"
    mixed_source(folder)
    unlabeled_source(folder)
    # A corrupt image with no label is rejected by the existing ingest decoder.
    label(folder, "unlabeled/corrupt.jpg", "not an image")
    before = {p.relative_to(folder).as_posix(): (p.stat().st_size, p.stat().st_mtime_ns)
              for p in folder.rglob("*") if p.is_file()}
    labeled = {"mixed/both.jpg", "lm/frame.jpg", f"{'box' if label_type == 'bbox' else 'poly'}/images/train/frame.jpg"}
    # An empty label file has no shape that could conflict with the chosen type.
    empty = "box/images/val/empty.jpg"
    result = await labeling_import(client, app, folder.name, label_type)
    assert result["report"]["labeling"] == {"images": 13, "added": 13}
    assert [row["path"] for row in result["report"]["excluded"] if row["reason"] == "label_type_mismatch"] == [
        f"{'poly' if label_type == 'bbox' else 'box'}/images/train/frame.jpg"]
    response = await client.get(ADMIN)
    assert response.status_code == 200
    row = response.json()["listings"][0]
    assert row["title"] == "test-labeling · 라벨링"
    assert row["status"] == "draft" and row["label_type"] == label_type and row["seller_name"] == "AnnoDock"
    assert row["image_count"] == 13 and row["preview_count"] == 6
    assert not {"price", "field", "class_names"}.intersection(row)
    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, row["dataset_id"])
        project = await session.get(Project, dataset.project_id)
        workspace = await session.get(Workspace, dataset.workspace_id)
        assert workspace.name == "AnnoDock" and workspace.kind == "team"
        assert project.label_type == label_type and project.name == "test-labeling · 라벨링"
        images = list(await session.scalars(select(Image).where(Image.dataset_id == dataset.id)))
        assert {image.rel_path for image in images} == {"alone/no.jpg", empty, *labeled, *(f"unlabeled/{i}.jpg" for i in range(8))}
        annotations = list(await session.scalars(select(Annotation).join(Image).where(Image.dataset_id == dataset.id)))
        assert len(annotations) == 3 and all((row.points is not None) == (label_type == "polygon") for row in annotations)
        for image in images:
            if image.rel_path in labeled:
                assert image.has_label_source and image.box_count == 1
            elif image.rel_path != empty:
                assert image.label_status == "unlabeled" and not image.has_label_source and image.box_count == 0
            saved = app.state.settings.storage_dir / image.file_path
            assert saved.is_file() and not saved.is_symlink()
            assert saved.read_bytes() == (folder / image.rel_path).read_bytes()
    assert (await labeling_import(client, app, folder.name, label_type))["report"]["labeling"]["added"] == 0
    picture(folder, "unlabeled/new.jpg")
    assert (await labeling_import(client, app, folder.name, label_type))["report"]["labeling"] == {"images": 14, "added": 1}
    conflict = await client.post(f"/api/admin/market/sources/{folder.name}/labeling-import",
                                 json={"label_type": "polygon" if label_type == "bbox" else "bbox"})
    assert conflict.status_code == 409
    assert len((await client.get(ADMIN)).json()["listings"]) == 1
    source = (await client.get("/api/admin/market/sources")).json()["sources"][0]
    assert source["labeling_label_type"] == label_type
    assert source["last_labeling_import"]["kind"] == "labeling" and source["last_import"] is None
    assert all(((folder / p).stat().st_size, (folder / p).stat().st_mtime_ns) == value for p, value in before.items())


async def test_public_catalog_is_thumbnail_only_and_preserves_private_dataset_boundary(client, app, market_admin, auth_headers):
    folder = market_admin / "test-labeling-catalog"
    unlabeled_source(folder)
    await labeling_import(client, app, folder.name)
    row = (await client.get(ADMIN)).json()["listings"][0]
    edit = f"{ADMIN}/{row['id']}"
    preview = f"{PUBLIC}/{row['id']}/preview"
    assert (await client.get(PUBLIC, headers=auth_headers(2))).json() == {"listings": []}
    assert (await client.get(f"{preview}/0")).status_code == 404
    assert (await client.patch(edit, json={"title": " ", "status": "published"})).status_code == 422
    assert (await client.post(f"/api/admin/labeling-work/listings/{row['id']}/classes", json={"name": "box"})).status_code == 200
    response = await client.patch(edit, json={"title": "  라벨링 요청  ", "description": "사진 설명", "status": "published"})
    assert response.status_code == 200
    public = (await client.get(PUBLIC, headers=auth_headers(2))).json()["listings"]
    assert public == [{"id": row["id"], "title": "라벨링 요청", "description": "사진 설명", "label_type": "bbox",
                       "seller_name": "AnnoDock", "image_count": 8, "preview_count": 6,
                       "price_object": 10, "price_empty": 2, "remaining": 8}]
    for n in range(6):
        response = await client.get(f"{preview}/{n}", headers=auth_headers(2))
        assert response.status_code == 200 and response.headers["content-type"].startswith("image/")
        assert response.headers["cache-control"] == "private, no-store"
    async with httpx.AsyncClient(transport=client._transport, base_url="http://test") as guest:
        guest_rows = (await guest.get(PUBLIC)).json()["listings"]
        assert guest_rows == public
        assert not {"dataset_id", "source_folder", "status", "updated_at"}.intersection(guest_rows[0])
        response = await guest.get(f"{preview}/0")
        assert response.status_code == 200 and response.headers["content-type"].startswith("image/")
    for n in (-1, 6, 99):
        assert (await client.get(f"{preview}/{n}", headers=auth_headers(2))).status_code == 404
    assert (await client.get(f"{PUBLIC}/{2**80}/preview/0")).status_code == 404
    async with app.state.session_factory() as session:
        image_id = await session.scalar(select(Image.id).where(Image.dataset_id == row["dataset_id"]).limit(1))
    for endpoint in (f"/api/datasets/{row['dataset_id']}", f"/api/datasets/{row['dataset_id']}/images",
                     f"/api/images/{image_id}/original", f"/api/images/{image_id}/annotations"):
        assert (await client.get(endpoint, headers=auth_headers(2))).status_code == 404
    assert (await client.patch(edit, json={"status": "draft"})).status_code == 200
    assert (await client.get(PUBLIC)).json()["listings"] == []
    assert (await client.get(f"{preview}/0")).status_code == 404
    assert (await client.get(ADMIN, headers=auth_headers(2))).status_code == 403
    assert (await client.patch(edit, json={"title": "not allowed"}, headers=auth_headers(2))).status_code == 403
    client.headers.pop("Authorization")
    # Logged out: the public read paths answer, and a draft stays hidden.
    assert (await client.get(PUBLIC)).json() == {"listings": []}
    assert (await client.get(f"{preview}/0")).status_code == 404
    assert (await client.post(PUBLIC)).status_code == 401
    assert (await client.get(ADMIN)).status_code == 401
    assert (await client.get(f"{ADMIN}/{row['id']}/preview/0")).status_code == 401
    assert (await client.get(f"/api/datasets/{row['dataset_id']}")).status_code == 401


async def test_admin_labeling_nas_images_and_videos_are_visible_without_registration(client, app, market_admin, auth_headers):
    category = market_admin / "[5]_사람·행동"
    section = category / "[2]_labeling"
    draft = section / "[1]_test-phone"
    picture(draft, "phone.jpg")
    picture(section / "[2]_사무실", "one.PNG")
    video = section / "[3]_영상"
    label(video, "camera.AVI", "fixture")
    for folder in (section / "보류" / "하위", section / ".hidden", section / "@eaDir",
                   category / "[1]_store" / "store", category / "[3]_open" / "open"):
        picture(folder, "skip.jpg")
    (section / "링크").symlink_to(draft, target_is_directory=True)
    (section / "보류" / "link.jpg").symlink_to(draft / "phone.jpg")
    await labeling_import(client, app, f"{market_admin.name}/{draft.relative_to(market_admin).as_posix()}")
    registered, = (await client.get(ADMIN)).json()["listings"]
    url = ADMIN + "?include_nas=true"
    response = await client.get(url)
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    cards = response.json()["listings"]
    assert len(cards) == 3
    assert [(c["id"], c["status"]) for c in cards if c["status"] != "unlisted"] == [(registered["id"], "draft")]
    raw = {c["media_type"]: c for c in cards if c["status"] == "unlisted"}
    assert raw["image"]["title"] == "사무실" and raw["image"]["thumbnail"].startswith("data:image/jpeg;base64,")
    assert raw["video"]["id"] == video.relative_to(market_admin).as_posix() and not raw["video"].get("thumbnail")
    assert (await client.get(ADMIN)).json()["listings"] == [registered]
    assert (await client.get(PUBLIC + "?include_nas=true")).json()["listings"] == []
    assert (await client.get(url, headers=auth_headers(2))).status_code == 403
    async with httpx.AsyncClient(transport=client._transport, base_url="http://test") as guest:
        assert (await guest.get(url)).status_code == 401
        assert (await guest.get(PUBLIC + "?include_nas=true")).json()["listings"] == []
    assert (await client.post(f"/api/admin/labeling-work/listings/{registered['id']}/classes", json={"name": "phone"})).status_code == 200
    assert (await client.patch(f"{ADMIN}/{registered['id']}", json={"status": "published"})).status_code == 200
    assert [r["id"] for r in (await client.get(PUBLIC)).json()["listings"]] == [registered["id"]]
    assert len((await client.get(url)).json()["listings"]) == 3
    app.state.settings = app.state.settings.model_copy(update={"market_nas_root": str(market_admin / "offline")})
    offline = (await client.get(url)).json()
    assert offline["nas_error"] and [r["id"] for r in offline["listings"]] == [registered["id"]]


@pytest.mark.parametrize("body", [{"label_type": "line"}, {}, {"label_type": None}, {"label_type": "bbox", "price": 5}])
async def test_labeling_import_body_validation(client, market_admin, body):
    (market_admin / "test-input").mkdir()
    assert (await client.post("/api/admin/market/sources/test-input/labeling-import", json=body)).status_code == 422


@pytest.mark.parametrize("body", [{"price": 1}, {"field": "물류"}, {"label_type": "polygon"}, {"dataset_id": 1},
                                   {"status": "deleted"}, {"title": None}, {"description": None}])
async def test_labeling_edit_rejects_unsupported_fields(client, app, market_admin, body):
    folder = market_admin / "test-labeling-fields"
    unlabeled_source(folder, 1)
    await labeling_import(client, app, folder.name)
    row = (await client.get(ADMIN)).json()["listings"][0]
    assert (await client.patch(f"{ADMIN}/{row['id']}", json=body)).status_code == 422


async def test_shared_folder_lock_paths_and_disabled_root(client, app, market_admin, auth_headers, tmp_path):
    folder = market_admin / "test-labeling-lock"
    unlabeled_source(folder, 1)
    endpoint = f"/api/admin/market/sources/{folder.name}"
    assert (await client.post(endpoint + "/labeling-import", json={"label_type": "bbox"}, headers=auth_headers(2))).status_code == 403
    one, two = await asyncio.gather(client.post(endpoint + "/import"),
                                    client.post(endpoint + "/labeling-import", json={"label_type": "bbox"}))
    assert sorted([one.status_code, two.status_code]) == [202, 409]
    accepted = one if one.status_code == 202 else two
    await run_market_import(app, accepted.json()["id"])
    (market_admin / "link").symlink_to(tmp_path, target_is_directory=True)
    for name in ("link", "a%2Fb", "%2E%2E", "a%5Cb"):
        assert (await client.post(f"/api/admin/market/sources/{name}/labeling-import", json={"label_type": "bbox"})).status_code == 400
    app.state.settings = app.state.settings.model_copy(update={"market_source_root": ""})
    assert (await client.post(endpoint + "/labeling-import", json={"label_type": "bbox"})).status_code == 503


async def test_labeling_recovery_preserves_kind_and_committed_images(client, app, market_admin, monkeypatch):
    from app.services import market_import
    folder = market_admin / "test-labeling-resume"
    unlabeled_source(folder, 1)
    ingest = market_import.ingest_collected

    async def interrupted(*args, **kwargs):
        await ingest(*args, **kwargs)
        raise asyncio.CancelledError()

    monkeypatch.setattr(market_import, "ingest_collected", interrupted)
    response = await client.post(f"/api/admin/market/sources/{folder.name}/labeling-import", json={"label_type": "polygon"})
    assert response.status_code == 202
    with pytest.raises(asyncio.CancelledError):
        await run_market_import(app, response.json()["id"])
    monkeypatch.setattr(market_import, "ingest_collected", ingest)
    await run_market_import(app, response.json()["id"])
    job = (await client.get(f"/api/admin/market/imports/{response.json()['id']}")).json()
    assert job["kind"] == "labeling" and job["label_type"] == "polygon"
    assert job["report"]["labeling"] == {"images": 1, "added": 0}


async def test_0026_roundtrip_preserves_existing_market_rows(client, app, market_admin):
    from alembic import command
    from alembic.config import Config
    assert make_url(os.environ["DATABASE_URL"]).database == make_url(os.environ["TEST_DATABASE_URL"]).database == "annodock_test"
    folder = market_admin / "test-migration-market"
    picture(folder, "frame.jpg")
    label(folder, "frame.txt", "0 .5 .5 .2 .2\n")
    await start_import(client, app, folder.name)
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))

    async def snapshot():
        async with app.state.session_factory() as session:
            return {table: list(await session.scalars(text(f"SELECT row_to_json(t)::text FROM {table} t ORDER BY id")))
                    for table in ("market_listings", "market_import_jobs")}

    at_head = await snapshot()
    assert all(at_head.values())
    try:
        # Compare 0026 against 0025 with the same market columns. 0042 adds
        # model metadata, which is checked separately after returning to head.
        await asyncio.to_thread(command.downgrade, config, "0026_labeling_listings")
        before = await snapshot()
        await asyncio.to_thread(command.downgrade, config, "0025_market_listings")
        assert await snapshot() == before
        await asyncio.to_thread(command.upgrade, config, "0026_labeling_listings")
        assert await snapshot() == before
        await asyncio.to_thread(command.downgrade, config, "0025_market_listings")
        assert await snapshot() == before
    finally:
        await asyncio.to_thread(command.upgrade, config, "head")
    assert await snapshot() == at_head


async def test_admin_labeling_previews_include_drafts_but_keep_guest_boundary(client, app, market_admin, auth_headers):
    from tests.test_market_import import assert_admin_preview_boundary
    folder = market_admin / 'test-admin-labeling-preview'
    unlabeled_source(folder, 7)
    await labeling_import(client, app, folder.name)
    row = (await client.get(ADMIN)).json()['listings'][0]
    assert (await client.post(f"/api/admin/labeling-work/listings/{row['id']}/classes", json={"name": "box"})).status_code == 200
    await assert_admin_preview_boundary(client, app, auth_headers, row, labeling=True)


async def test_folder_check_reports_images_read(client, app, market_admin, monkeypatch):
    mixed_source(market_admin / "test-labeling-progress")
    classify, seen = market_import.classify_market_items, []

    async def checked(items):
        result = await classify(items)
        # The status endpoint reads this while the job is running.
        job_id, = market_import._checking
        now = datetime.now()
        seen.append(market_import.job_payload(MarketImportJob(id=job_id, created_at=now, updated_at=now))["progress"])
        return result

    monkeypatch.setattr(market_import, "classify_market_items", checked)
    result = await start_import(client, app, "test-labeling-progress")
    # The image without a label and the two unusable labels are never decoded.
    assert seen == [{"processed": 5, "total": 8}]
    assert result["progress"] is None and not market_import._checking


async def test_mosaicked_images_are_stored_and_unchecked_ones_are_left_out(client, app, market_admin, monkeypatch):
    folder = market_admin / "test-labeling-faces"
    unlabeled_source(folder, 3)
    original = (folder / "unlabeled/0.jpg").read_bytes()
    covered = []

    async def mosaic(rows, temporary, done):
        assert len(rows) == 3
        target = temporary / "face-0.jpg"
        PillowImage.new("RGB", (64, 48), "black").save(target)
        covered.append(target.read_bytes())
        entry = rows["unlabeled/0.jpg"]
        return {"unlabeled/0.jpg": replace(entry, source=replace(entry.source, abs_path=target)),
                "unlabeled/1.jpg": rows["unlabeled/1.jpg"]}

    monkeypatch.setattr(market_import, "_mosaic_faces", mosaic)
    result = await labeling_import(client, app, folder.name)
    assert result["report"]["labeling"] == {"images": 2, "added": 2}
    assert result["report"]["excluded"] == [{"path": "unlabeled/2.jpg", "reason": "broken_image"}]
    async with app.state.session_factory() as session:
        image = await session.scalar(select(Image).where(Image.rel_path == "unlabeled/0.jpg"))
    assert (app.state.settings.storage_dir / image.file_path).read_bytes() == covered[0]
    assert (folder / "unlabeled/0.jpg").read_bytes() == original


async def test_labeling_import_needs_the_face_model(client, app, market_admin, monkeypatch, tmp_path):
    folder = market_admin / "test-labeling-no-model"
    unlabeled_source(folder, 1)
    monkeypatch.setattr(market_import, "FACE_MODEL", tmp_path / "missing.jit")
    response = await client.post(f"/api/admin/market/sources/{folder.name}/labeling-import", json={"label_type": "bbox"})
    await run_market_import(app, response.json()["id"])
    result = (await client.get(f"/api/admin/market/imports/{response.json()['id']}")).json()
    assert result["state"] == "failed" and "모자이크" in result["error"]
    async with app.state.session_factory() as session:
        assert await session.scalar(select(func.count()).select_from(Image)) == 0

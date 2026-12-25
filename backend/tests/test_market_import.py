from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
import pytest_asyncio
from PIL import Image as PillowImage
from sqlalchemy import delete, func, select

from app.models import AdminUser, Annotation, Dataset, Image, MarketListing
from app.services.market_import import classify_market_source, run_market_import

pytestmark = pytest.mark.asyncio


def picture(root: Path, name: str) -> Path:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    PillowImage.new("RGB", (100, 80), (200, 30, 10)).save(path)
    return path


def label(root: Path, name: str, text: str) -> None:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def mixed_source(root: Path) -> None:
    for name in ("box/images/train/frame.jpg", "poly/images/train/frame.jpg",
                 "box/images/val/empty.jpg", "mixed/both.jpg", "alone/no.jpg",
                 "unknown/empty.jpg", "broken/bad.jpg", "lm/frame.jpg"):
        picture(root, name)
    label(root, "box/labels/train/frame.txt", "0 .5 .5 .4 .4\n")
    label(root, "box/labels/val/empty.txt", "\n")
    label(root, "box/dataset.yaml", "names: {0: fire}\npath: C:/old/path\n")
    label(root, "poly/labels/train/frame.txt", "0 .1 .1 .8 .1 .8 .8\n")
    label(root, "poly/dataset.yaml", "names: [fire]\n")
    label(root, "mixed/both.txt", "0 .5 .5 .4 .4\n0 .1 .1 .8 .1 .8 .8\n")
    label(root, "mixed/classes.txt", "fire\n")
    label(root, "unknown/empty.txt", "")
    label(root, "broken/bad.txt", "garbage\n")
    label(root, "lm/frame.json", json.dumps({"imagePath": "frame.jpg", "imageWidth": 100,
        "imageHeight": 80, "shapes": [
            {"label": "fire", "shape_type": "rectangle", "points": [[10, 8], [50, 40]]},
            {"label": "fire", "shape_type": "polygon", "points": [[10, 8], [80, 8], [80, 64]]},
        ]}))


async def test_classify_mixed_formats_empty_parent_and_duplicate_stems(tmp_path, test_settings):
    mixed_source(tmp_path)
    result = await classify_market_source(tmp_path, test_settings)
    assert set(result.images["bbox"]) == {
        "box/images/train/frame.jpg", "box/images/val/empty.jpg", "mixed/both.jpg", "lm/frame.jpg"}
    assert set(result.images["polygon"]) == {
        "poly/images/train/frame.jpg", "mixed/both.jpg", "lm/frame.jpg"}
    assert result.excluded["alone/no.jpg"] == "no_label"
    assert result.excluded["unknown/empty.jpg"] == "ambiguous_empty_label"
    assert result.excluded["broken/bad.jpg"] == "broken_label"
    assert all(shape.name == "fire" for rows in result.images.values() for entry in rows.values()
               for shape in entry.shapes)


@pytest_asyncio.fixture
async def market_admin(app, tmp_path):
    root = tmp_path / "nas"
    root.mkdir()
    app.state.settings = app.state.settings.model_copy(update={
        "market_source_root": str(root), "market_nas_root": "", "market_source_aliases": {},
    })
    async with app.state.session_factory() as session:
        session.add(AdminUser(user_id=1))
        await session.commit()
    yield root
    from app.models import MarketImportJob
    async with app.state.session_factory() as session:
        await session.execute(delete(MarketImportJob))
        await session.execute(delete(AdminUser).where(AdminUser.user_id == 1))
        await session.commit()


async def start_import(client, app, name):
    response = await client.post(f"/api/admin/market/sources/{name}/import")
    assert response.status_code == 202, response.text
    job_id = response.json()["id"]
    await run_market_import(app, job_id)
    response = await client.get(f"/api/admin/market/imports/{job_id}")
    assert response.status_code == 200
    assert response.json()["state"] == "done", response.text
    return response.json()


@pytest.fixture
def no_faces(monkeypatch, tmp_path):
    """NAS identity and label import tests use solid-color images and no external face model."""
    from app.services import market_import
    model = tmp_path / "face.jit"
    model.touch()

    async def unchanged(rows, temporary, done):
        return rows

    monkeypatch.setattr(market_import, "FACE_MODEL", model)
    monkeypatch.setattr(market_import, "_mosaic_faces", unchanged)


async def test_import_copies_and_repeats_without_duplicates(client, app, market_admin):
    same_name = (await client.post("/api/workspaces", json={"name": "AnnoDock"})).json()["id"]
    app.state.settings = app.state.settings.model_copy(update={"quota_bytes_per_user": 1})
    folder = market_admin / "[1]_test-market"
    mixed_source(folder)
    before = {p.relative_to(folder).as_posix(): (p.stat().st_size, p.stat().st_mtime_ns)
              for p in folder.rglob("*") if p.is_file()}
    result = await start_import(client, app, folder.name)
    assert result["report"]["bbox"] == {"images": 4, "annotations": 3, "empty": 1, "added": 4}
    assert result["report"]["polygon"] == {"images": 3, "annotations": 3, "empty": 0, "added": 3}
    assert len(result["report"]["excluded"]) == 3
    async with app.state.session_factory() as session:
        datasets = (await session.scalars(select(Dataset).where(Dataset.name.like("test-market%")))).all()
        assert all(d.workspace_id != same_name for d in datasets)
        assert (await client.get("/api/storage")).json()["used_bytes"] == 0
        catalog = await client.get("/api/storage", headers={"X-Workspace-Id": str(datasets[0].workspace_id)})
        assert catalog.json()["limit_bytes"] is None and catalog.json()["used_bytes"] > 0
        assert {d.name for d in datasets} == {"test-market · 박스", "test-market · 다각형"}
        images = (await session.scalars(select(Image).where(Image.dataset_id.in_([d.id for d in datasets])))).all()
        for image in images:
            path = app.state.settings.storage_dir / image.file_path
            assert path.is_file() and not path.is_symlink()
            assert path.read_bytes() == (folder / image.rel_path).read_bytes()
        assert await session.scalar(select(func.count(Annotation.id)).join(Image).where(
            Image.dataset_id.in_([d.id for d in datasets]))) == 6
    again = await start_import(client, app, folder.name)
    assert again["report"]["bbox"]["added"] == again["report"]["polygon"]["added"] == 0
    picture(folder, "box/images/train/new.jpg")
    label(folder, "box/labels/train/new.txt", "0 .5 .5 .2 .2\n")
    third = await start_import(client, app, folder.name)
    assert third["report"]["bbox"]["added"] == 1
    assert third["report"]["polygon"]["added"] == 0
    assert all((folder / p).stat().st_size == stat[0] and (folder / p).stat().st_mtime_ns == stat[1]
               for p, stat in before.items())


async def test_admin_disabled_path_and_concurrency(client, app, market_admin, auth_headers, tmp_path):
    path = "/api/admin/market/sources"
    assert (await client.get(path, headers=auth_headers(2))).status_code == 403
    folder = market_admin / "test-empty"
    folder.mkdir()
    (market_admin / "link").symlink_to(tmp_path, target_is_directory=True)
    assert (await client.post(path + "/link/import")).status_code == 400
    for name in ("a%2Fb", "%2E%2E", "a%5Cb"):
        assert (await client.post(path + f"/{name}/import")).status_code == 400
    one, two = await asyncio.gather(client.post(path + "/test-empty/import"), client.post(path + "/test-empty/import"))
    assert sorted([one.status_code, two.status_code]) == [202, 409]
    accepted = one if one.status_code == 202 else two
    await run_market_import(app, accepted.json()["id"])
    sources = (await client.get(path)).json()["sources"]
    assert len(sources) == 1 and sources[0]["last_import"]["state"] == "done"
    app.state.settings = app.state.settings.model_copy(update={"market_source_root": ""})
    assert (await client.get(path)).status_code == 503


async def test_nas_columns_and_nested_import_identity(client, app, market_admin, auth_headers, tmp_path, no_faces):
    root = market_admin / "annodock"
    legacy = root / "[2]_도로·교통"
    name = "[1]_test-휴대폰매장(실내)"
    people = root / "[5]_사람·행동"
    for folder in (legacy / name, people / "[1]_store" / name, people / "[2]_labeling" / name):
        picture(folder, "one.jpg")
    label(people / "[1]_store" / name, "one.txt", "0 .5 .5 .2 .2\n")
    (people / ".hidden").mkdir()
    (people / "@eaDir").mkdir()
    (people / "outside").symlink_to(tmp_path, target_is_directory=True)
    app.state.settings = app.state.settings.model_copy(update={
        "market_source_root": str(legacy), "market_nas_root": str(root),
    })
    api = "/api/admin/market/sources"

    async def children(path):
        response = await client.get(api, params={"path": path})
        assert response.status_code == 200, response.text
        assert response.json()["root"] == "annodock"
        return response.json()["sources"]

    assert [r["path"] for r in await children("")] == [legacy.name, people.name]
    assert [r["path"].split("/")[-1] for r in await children(people.name)] == ["[1]_store", "[2]_labeling"]
    assert (await children(legacy.name))[0]["name"] == name
    store, = await children(f"{people.name}/[1]_store")
    studio, = await children(f"{people.name}/[2]_labeling")
    assert store["name"] != studio["name"]
    assert await children(store["path"]) == []
    picture(people / "[1]_store" / name, "two.png")
    (people / "[1]_store" / name / "._two.png").write_bytes(b"")
    leaf = await client.get(api, params={"path": store["path"]})
    assert leaf.json()["image_count"] == 2  # one.jpg and two.png; the label and the hidden file do not count
    for extra in ("two.png", "._two.png"):
        (people / "[1]_store" / name / extra).unlink()
    for bad in ("../", "/outside", f"{people.name}/outside", f"{people.name}/outside/child", f"{people.name}/.hidden"):
        assert (await client.get(api, params={"path": bad})).status_code == 400
    assert (await client.get(api, params={"path": people.name}, headers=auth_headers(2))).status_code == 403

    job = await start_import(client, app, store["name"])
    assert job["source_folder"] == store["name"] and job["report"]["bbox"]["added"] == 1
    assert (await children(f"{people.name}/[1]_store"))[0]["last_import"]["id"] == job["id"]
    assert (await start_import(client, app, store["name"]))["report"]["bbox"]["added"] == 0
    response = await client.post(f"{api}/{studio['name']}/labeling-import", json={"label_type": "bbox"})
    assert response.status_code == 202
    await run_market_import(app, response.json()["id"])
    labeling, = await children(f"{people.name}/[2]_labeling")
    assert labeling["last_labeling_import"]["state"] == "done" and labeling["labeling_label_type"] == "bbox"


async def test_registered_folder_follows_verified_move_and_reimport(client, app, market_admin):
    old = market_admin / "[2]_test-thermal"
    picture(old, "frame.png")
    label(old, "frame.txt", "0 .5 .5 .2 .2\n")
    first = await start_import(client, app, old.name)
    store = market_admin / "[2]_도로·교통" / "[1]_store"
    store.mkdir(parents=True)
    moved = store / "test-thermal_bbox"
    old.rename(moved)
    other = store / "[1]_test-thermal_bbox"
    other.mkdir()
    old.mkdir()
    path = moved.relative_to(market_admin).as_posix()
    app.state.settings = app.state.settings.model_copy(update={"market_source_aliases": {path: old.name}})
    api = "/api/admin/market/sources"

    async def entries(at):
        response = await client.get(api, params={"path": at})
        assert response.status_code == 200, response.text
        return {row["path"]: row for row in response.json()["sources"]}

    folders = await entries(store.relative_to(market_admin).as_posix())
    assert folders[path]["name"] == old.name and folders[path]["registered"]
    assert folders[path]["last_import"]["id"] == first["id"]
    assert not folders[other.relative_to(market_admin).as_posix()]["registered"]
    assert not (await entries(""))[old.name]["registered"]
    second = await start_import(client, app, f"{market_admin.name}/{path}")
    assert second["source_folder"] == old.name and second["report"]["bbox"]["added"] == 0
    assert (await entries(store.relative_to(market_admin).as_posix()))[path]["last_import"]["id"] == second["id"]


async def test_nested_symlink_rejected_without_reading_target(client, app, market_admin, tmp_path):
    folder = market_admin / "test-symlink"
    folder.mkdir()
    (folder / "escape.jpg").symlink_to(picture(tmp_path, "secret.jpg"))
    response = await client.post(f"/api/admin/market/sources/{folder.name}/import")
    assert response.status_code == 202
    await run_market_import(app, response.json()["id"])
    result = await client.get(f"/api/admin/market/imports/{response.json()['id']}")
    assert result.json()["state"] == "failed"


async def test_coco_voc_and_independent_class_catalogs(tmp_path, test_settings):
    for group, name in (("one", "fire"), ("two", "smoke")):
        picture(tmp_path, f"{group}/frame.jpg")
        label(tmp_path, f"{group}/annotations.json", json.dumps({
            "images": [{"id": 1, "file_name": "frame.jpg", "width": 100, "height": 80}],
            "categories": [{"id": 1, "name": name}],
            "annotations": [{"id": 1, "image_id": 1, "category_id": 1, "bbox": [10, 8, 40, 32],
                             "segmentation": [[10, 8, 80, 8, 80, 64]]}],
        }))
    picture(tmp_path, "voc/rect.jpg")
    label(tmp_path, "voc/rect.xml", '<annotation><filename>rect.jpg</filename><size><width>100</width><height>80</height></size><object><name>fire</name><bndbox><xmin>10</xmin><ymin>8</ymin><xmax>50</xmax><ymax>40</ymax></bndbox></object></annotation>')
    picture(tmp_path, "voc/empty.jpg")
    label(tmp_path, "voc/empty.xml", '<annotation><filename>empty.jpg</filename><size><width>100</width><height>80</height></size></annotation>')
    picture(tmp_path, "broken/frame.jpg")
    label(tmp_path, "broken/frame.json", '{broken')
    result = await classify_market_source(tmp_path, test_settings)
    assert len(result.images["bbox"]) == 2
    assert len(result.images["polygon"]) == 2
    assert result.images["polygon"]["two/frame.jpg"].shapes[0].name == "smoke"
    assert result.images["bbox"]["voc/rect.jpg"].shapes[0].coordinates == (.3, .3, .4, .4)
    assert result.images["polygon"]["one/frame.jpg"].shapes[0].coordinates == (.1, .1, .8, .1, .8, .8)
    assert result.excluded["broken/frame.jpg"] == "broken_label"


async def test_coco_segmentation_export_creates_only_polygon_listing(client, app, market_admin):
    folder = market_admin / "test-coco-segmentation"
    for name in ("frame.jpg", "empty.jpg"):
        picture(folder, name)
    label(folder, "annotations.json", json.dumps({
        "images": [{"id": i, "file_name": name, "width": 100, "height": 80}
                   for i, name in enumerate(("frame.jpg", "empty.jpg"))],
        "categories": [{"id": 1, "name": "fire"}],
        "annotations": [{"id": 1, "image_id": 0, "category_id": 1,
                         "bbox": [10, 8, 70, 56], "iscrowd": 0,
                         "segmentation": [[10, 8, 80, 8, 80, 64]]}],
    }))
    result = await start_import(client, app, folder.name)
    assert result["report"]["polygon"] == {"images": 2, "annotations": 1, "empty": 1, "added": 2}
    assert result["report"]["bbox"] == {"images": 0, "annotations": 0, "empty": 0, "added": 0}
    assert result["report"]["excluded"] == []
    async with app.state.session_factory() as session:
        listings = (await session.scalars(select(MarketListing).where(
            MarketListing.source_folder == folder.name))).all()
        assert [listing.label_type for listing in listings] == ["polygon"]
        points = await session.scalar(select(Annotation.points).join(Image).where(
            Image.dataset_id == listings[0].dataset_id))
        assert points == [.1, .1, .8, .1, .8, .8]


async def test_coco_mixed_objects_choose_one_type_and_report_issues_once(tmp_path, test_settings):
    picture(tmp_path, "frame.jpg")
    objects = [
        {"bbox": [10, 8, 40, 32]},
        {"bbox": [10, 8, 40, 32], "segmentation": {"counts": "abc", "size": [80, 100]}},
        {"bbox": [10, 8, 40, 32], "iscrowd": 1, "segmentation": [[10, 8, 80, 8, 80, 64]]},
        # A polygon's bbox envelope is never validated or imported separately.
        {"bbox": [0, 0, 1000, 800], "segmentation": [[10, 8, 80, 8, 80, 64]]},
    ]
    label(tmp_path, "annotations.json", json.dumps({
        "images": [{"id": 1, "file_name": "frame.jpg", "width": 200, "height": 160}],
        "categories": [{"id": 1, "name": "fire"}, {"name": "invalid"}],
        "annotations": [dict(id=i, image_id=1, category_id=1, **row) for i, row in enumerate(objects)],
    }))
    result = await classify_market_source(tmp_path, test_settings)
    assert len(result.images["bbox"]["frame.jpg"].shapes) == 3
    assert len(result.images["polygon"]["frame.jpg"].shapes) == 1
    assert result.images["polygon"]["frame.jpg"].shapes[0].coordinates == (.1, .1, .8, .1, .8, .8)
    assert len(result.issues) == 2  # invalid category and metadata dimensions, once each
    assert result.excluded == {}


async def test_coco_reference_scope_and_empty_images(tmp_path, test_settings):
    for name in ("train/images/frame.jpg", "val/images/frame.jpg", "val/images/empty.jpg",
                 "other/unique.jpg", "ambiguous/a/same.jpg", "ambiguous/b/same.jpg"):
        picture(tmp_path, name)
    label(tmp_path, "val/annotations/instances.json", json.dumps({
        "images": [{"id": i, "file_name": name, "width": 100, "height": 80}
                   for i, name in enumerate(("frame.jpg", "empty.jpg", "train/images/frame.jpg",
                                             "old/unique.jpg", "same.jpg", "../escape.jpg"))],
        "categories": [{"id": 1, "name": "fire"}],
        "annotations": [{"image_id": i, "category_id": 1, "bbox": [10, 8, 40, 32]}
                        for i in (0, 2, 3)],
    }))
    result = await classify_market_source(tmp_path, test_settings)
    assert set(result.images["bbox"]) == {
        "train/images/frame.jpg", "val/images/frame.jpg", "val/images/empty.jpg", "other/unique.jpg"}
    assert result.images["bbox"]["val/images/empty.jpg"].shapes == ()
    assert set(result.excluded) == {"ambiguous/a/same.jpg", "ambiguous/b/same.jpg"}
    assert len(result.issues) == 2


async def test_coco_polygon_validation_does_not_fall_back_to_envelope(tmp_path, test_settings):
    valid = [10, 8, 80, 8, 80, 64]
    segments = [
        [valid, [10, 8, 10, 8, 10, 8]],  # zero-area fragment is skipped
        [valid, [10, 8, 200, 8, 80, 64]],  # out-of-bounds fragment rejects the object
        [[10, 8, 10, 8, 10, 8]],
    ]
    for i in range(3):
        picture(tmp_path, f"{i}.jpg")
    label(tmp_path, "annotations.json", json.dumps({
        "images": [{"id": i, "file_name": f"{i}.jpg", "width": 100, "height": 80} for i in range(3)],
        "categories": [{"id": 1, "name": "fire"}],
        "annotations": [{"id": i, "image_id": i, "category_id": 1, "bbox": [10, 8, 40, 32],
                         "segmentation": parts} for i, parts in enumerate(segments)],
    }))
    result = await classify_market_source(tmp_path, test_settings)
    assert result.images["bbox"] == {}
    assert set(result.images["polygon"]) == {"0.jpg"}
    assert len(result.images["polygon"]["0.jpg"].shapes) == 1
    assert result.excluded == {"1.jpg": "broken_label", "2.jpg": "broken_label"}
    assert len(result.issues) == 2


async def test_folder_classification_runs_outside_callers_event_loop(tmp_path, test_settings, monkeypatch):
    from app.services import market_import
    caller_loop = asyncio.get_running_loop()
    detect = market_import.detect_formats
    observed = []

    async def checked_detect(items):
        observed.append(asyncio.get_running_loop() is not caller_loop)
        return await detect(items)

    monkeypatch.setattr(market_import, "detect_formats", checked_detect)
    mixed_source(tmp_path)
    result = await classify_market_source(tmp_path, test_settings)
    assert observed == [True]
    assert len(result.images["bbox"]) == 4


async def test_large_coco_import_keeps_event_loop_responsive(client, app, market_admin):
    folder = market_admin / "test-coco-2000"
    content = picture(folder, "0.jpg").read_bytes()
    for index in range(1, 2000):
        (folder / f"{index}.jpg").write_bytes(content)
    label(folder, "annotations.json", json.dumps({
        "images": [{"id": i, "file_name": f"{i}.jpg", "width": 100, "height": 80} for i in range(2000)],
        "categories": [{"id": 1, "name": "fire"}],
        "annotations": [{"id": i, "image_id": i, "category_id": 1, "bbox": [10, 8, 70, 56],
                         "segmentation": [[10, 8, 80, 8, 80, 64]]} for i in range(1800)],
    }))
    loop = asyncio.get_running_loop()
    ticks = [loop.time()]

    async def heartbeat():
        while True:
            await asyncio.sleep(.01)
            ticks.append(loop.time())

    timer = asyncio.create_task(heartbeat())
    await asyncio.sleep(0)
    try:
        result = await start_import(client, app, folder.name)
    finally:
        ticks.append(loop.time())
        timer.cancel()
        await asyncio.gather(timer, return_exceptions=True)
    longest_gap = max(b - a for a, b in zip(ticks, ticks[1:]))
    print(f"2000-image COCO import: {ticks[-1] - ticks[0]:.3f}s, max 10ms timer gap: {longest_gap:.3f}s")
    assert longest_gap < 1
    assert result["report"]["polygon"] == {"images": 2000, "annotations": 1800, "empty": 200, "added": 2000}
    assert result["report"]["bbox"]["images"] == 0
    assert result["report"]["excluded"] == []


async def test_broken_image_and_unknown_empty_do_not_create_datasets(client, app, market_admin):
    folder = market_admin / "test-invalid"
    folder.mkdir()
    label(folder, "bad.jpg", "not an image")
    label(folder, "bad.txt", "0 .5 .5 .2 .2\n")
    # Empty files in a wholly separate folder have no evidence.
    other = market_admin / "test-untyped"
    picture(other, "empty.jpg")
    label(other, "empty.txt", "")
    result = await start_import(client, app, folder.name)
    assert result["report"]["excluded"] == [{"path": "bad.jpg", "reason": "broken_image"}]
    await start_import(client, app, other.name)
    async with app.state.session_factory() as session:
        assert not await session.scalar(select(Dataset.id).where(Dataset.name.like("test-invalid%")))
        assert not await session.scalar(select(Dataset.id).where(Dataset.name.like("test-untyped%")))


async def test_cancelled_worker_retries_committed_paths(client, app, market_admin, monkeypatch):
    from app.services import market_import
    folder = market_admin / "test-recovery"
    picture(folder, "frame.jpg")
    label(folder, "frame.txt", "0 .5 .5 .2 .2\n")
    real_ingest = market_import.ingest_collected

    async def interrupted(*args, **kwargs):
        await real_ingest(*args, **kwargs)
        raise asyncio.CancelledError()

    monkeypatch.setattr(market_import, "ingest_collected", interrupted)
    response = await client.post(f"/api/admin/market/sources/{folder.name}/import")
    job_id = response.json()["id"]
    with pytest.raises(asyncio.CancelledError):
        await run_market_import(app, job_id)
    monkeypatch.setattr(market_import, "ingest_collected", real_ingest)
    await run_market_import(app, job_id)
    result = (await client.get(f"/api/admin/market/imports/{job_id}")).json()
    assert result["state"] == "done"
    assert result["report"]["bbox"]["images"] == 1
    assert result["report"]["bbox"]["added"] == 0


async def test_market_migration_roundtrip_preserves_existing_rows(client, app, tmp_path):
    import os
    from alembic import command
    from alembic.config import Config
    from sqlalchemy import text
    from sqlalchemy.engine import make_url
    from tests.test_annotations import create_image_with_annotation

    assert make_url(os.environ["DATABASE_URL"]).database == "annodock_test"
    await create_image_with_annotation(client, app, tmp_path)
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))

    async def snapshot():
        async with app.state.session_factory() as session:
            tables = list(await session.scalars(text("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('alembic_version','market_listings','market_import_jobs','labeling_listings','labeling_imports') ORDER BY tablename")))
            return {table: list(await session.scalars(text(f'SELECT row_to_json(t)::text FROM "{table}" t ORDER BY row_to_json(t)::text')))
                    for table in tables}

    try:
        await asyncio.to_thread(command.downgrade, config, "0025_market_listings")
        before = await snapshot()
        await asyncio.to_thread(command.downgrade, config, "0024_project_label_type_polygon")
        assert await snapshot() == before
        await asyncio.to_thread(command.upgrade, config, "0025_market_listings")
        assert await snapshot() == before
        await asyncio.to_thread(command.downgrade, config, "0024_project_label_type_polygon")
        assert await snapshot() == before
    finally:
        await asyncio.to_thread(command.upgrade, config, "head")


async def test_malformed_coco_document_does_not_abort_other_sources(tmp_path, test_settings):
    picture(tmp_path, "valid/frame.jpg")
    label(tmp_path, "valid/frame.txt", "0 .5 .5 .2 .2\n")
    picture(tmp_path, "bad/frame.jpg")
    label(tmp_path, "bad/annotations.json", json.dumps({
        "images": [{"id": 1, "file_name": "frame.jpg", "width": 100, "height": 80}],
        "categories": [{"id": 0, "name": "fire"}], "annotations": [{"image_id": []}],
    }))
    result = await classify_market_source(tmp_path, test_settings)
    assert set(result.images["bbox"]) == {"valid/frame.jpg"}
    assert result.excluded["bad/frame.jpg"] == "broken_label"
    assert any(issue["path"] == "bad/annotations.json" and issue["kind"] == "broken_label" for issue in result.issues)


async def test_malformed_coco_allows_valid_fallback_for_same_image(tmp_path, test_settings):
    picture(tmp_path, "frame.jpg")
    label(tmp_path, "annotations.json", json.dumps({
        "images": [{"id": 1, "file_name": "frame.jpg", "width": 100, "height": 80}],
        "categories": [{"id": 0, "name": "fire"}], "annotations": [{"image_id": []}],
    }))
    label(tmp_path, "frame.xml", '<annotation><filename>frame.jpg</filename><object><name>fire</name><bndbox><xmin>10</xmin><ymin>8</ymin><xmax>50</xmax><ymax>40</ymax></bndbox></object></annotation>')
    result = await classify_market_source(tmp_path, test_settings)
    assert result.images["bbox"]["frame.jpg"].shapes[0].coordinates == (.3, .3, .4, .4)
    assert result.excluded == {}


async def assert_admin_preview_boundary(client, app, auth_headers, row, *, labeling=False):
    """Both catalogs share the same private thumbnail contract."""
    from app.models import Image
    root = 'labeling-market' if labeling else 'market'
    admin = f"/api/admin/{root}/listings/{row['id']}"
    public = f"/api/{root}/listings/{row['id']}"
    for status in ('draft', 'published', 'draft'):
        body = {'status': status, **({} if labeling else {'price': 0})}
        assert (await client.patch(admin, json=body)).status_code == 200
        for n in range(6):
            response = await client.get(f'{admin}/preview/{n}')
            assert response.status_code == 200 and response.headers['content-type'].startswith('image/')
            assert response.headers['cache-control'] == 'private, no-store'
            assert response.headers['x-content-type-options'] == 'nosniff'
        assert (await client.get(f'{public}/preview/0', headers=auth_headers(2))).status_code == (200 if status == 'published' else 404)
    for n in (-1, 6, 999):
        assert (await client.get(f'{admin}/preview/{n}')).status_code == 404
    for id in (0, 99999999, 2**80):
        assert (await client.get(f'/api/admin/{root}/listings/{id}/preview/0')).status_code == 404
    assert (await client.get(f'{admin}/preview/0', headers=auth_headers(2))).status_code == 403
    token = client.headers.pop('Authorization')
    assert (await client.get(f'{admin}/preview/0')).status_code == 401
    client.headers['Authorization'] = token
    storage = app.state.settings.storage_dir
    outside = storage.parent / 'test-preview-secret.txt'
    outside.write_text('private content')
    link = storage / 'test-preview-link'
    link.symlink_to(outside)
    async with app.state.session_factory() as session:
        image = await session.scalar(select(Image).where(Image.dataset_id == row['dataset_id']).order_by(Image.id))
        original = image.thumb_path
        for path in ('../test-preview-secret.txt', 'test-preview-link', 'test-missing-thumb.webp'):
            image.thumb_path = path
            await session.commit()
            assert (await client.get(f'{admin}/preview/0')).status_code == 404
        image.thumb_path = original
        await session.commit()


async def test_admin_dataset_previews_include_drafts_but_keep_guest_boundary(client, app, market_admin, auth_headers):
    folder = market_admin / 'test-admin-preview'
    for i in range(7):
        picture(folder, f'{i}.jpg')
        label(folder, f'{i}.txt', '0 .5 .5 .2 .2\n')
    await start_import(client, app, folder.name)
    row = (await client.get('/api/admin/market/listings')).json()['listings'][0]
    await assert_admin_preview_boundary(client, app, auth_headers, row)


async def test_nas_preview_reuses_decoded_dimensions_for_shared_coco(client, market_admin, monkeypatch):
    from app.services import market_import

    folder = market_admin / "shared"
    picture(folder, "frame.jpg")
    label(folder, "annotations.json", json.dumps({
        "images": [{"id": 1, "file_name": "frame.jpg", "width": 100, "height": 80}],
        "categories": [{"id": 1, "name": "fire"}],
        "annotations": [{"image_id": 1, "category_id": 1, "bbox": [10, 8, 20, 16]}],
    }))
    url = "/api/admin/market/source-preview"
    opened = (await client.get(url, params={"path": folder.name})).json()
    monkeypatch.setattr(market_import, "_decoded_dimensions", lambda _: pytest.fail("duplicate decode"))
    response = await client.get(
        f"{url}/0/labels", params={"path": folder.name, "snapshot": opened["snapshot"]},
    )
    assert response.status_code == 200
    assert [shape["name"] for shape in response.json()["shapes"]] == ["fire"]


async def test_nas_preview_browses_actual_labels_without_importing(client, app, market_admin, auth_headers):
    from io import BytesIO
    from app.models import MarketImportJob

    folder = market_admin / "원본 #1"
    mixed_source(folder)
    picture(folder, "coco/photo.jpg")
    label(folder, "coco/annotations.json", json.dumps({
        "images": [{"id": 7, "file_name": "photo.jpg", "width": 100, "height": 80}],
        "categories": [{"id": 1, "name": "smoke"}],
        "annotations": [{"id": 1, "image_id": 7, "category_id": 1, "bbox": [10, 8, 20, 16]}],
    }))
    picture(folder, "@eaDir/hidden.jpg")
    (folder / "linked.jpg").symlink_to(folder / "coco/photo.jpg")
    url = "/api/admin/market/source-preview"
    path = {"path": folder.name}
    assert (await client.get(url, params=path, headers=auth_headers(2))).status_code == 403
    assert (await client.get(url, params={"path": "../elsewhere"})).status_code == 400
    overview = await client.get(url, params=path)
    assert overview.headers["cache-control"] == "private, no-store"
    opened = overview.json()
    assert opened["total"] == 9
    query = {**path, "snapshot": opened["snapshot"]}
    rows = {}
    for i in range(opened["total"]):
        item = await client.get(f"{url}/{i}/labels", params=query)
        assert item.status_code == 200, item.text
        assert item.headers["cache-control"] == "private, no-store"
        rows[item.json()["path"]] = item.json()
    assert {s["name"] for s in rows["mixed/both.jpg"]["shapes"]} == {"fire"}
    assert sorted(bool(s["points"]) for s in rows["lm/frame.jpg"]["shapes"]) == [False, True]
    assert rows["poly/images/train/frame.jpg"]["shapes"][0]["points"] == [.1,.1,.8,.1,.8,.8]
    assert rows["box/images/train/frame.jpg"]["shapes"][0]["points"] is None
    assert rows["box/images/val/empty.jpg"]["state"] == "empty"
    assert rows["broken/bad.jpg"]["state"] == "invalid"
    assert rows["alone/no.jpg"]["state"] == "unlabeled"
    assert rows["coco/photo.jpg"]["shapes"] == [{"name": "smoke", "source_id": 1, "cx": .2, "cy": .2, "w": .2, "h": .2, "points": None}]
    for part in ("image", "thumb"):
        response = await client.get(f"{url}/0/{part}", params=query)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "private, no-store"
        with PillowImage.open(BytesIO(response.content)) as decoded:
            assert decoded.size == (100, 80)
        assert (await client.get(f"{url}/0/{part}", params=query, headers=auth_headers(2))).status_code == 403
    assert (await client.get(url + "/9/labels", params=query)).status_code == 404
    async with app.state.session_factory() as session:
        assert not await session.scalar(select(func.count()).select_from(MarketImportJob))
    first = folder / min(rows)
    first.unlink()
    first.symlink_to(folder / "coco/photo.jpg")
    assert (await client.get(url + "/0/image", params=query)).status_code == 404
    assert (await client.get(url + "/0/labels", params=query)).status_code == 404
    folder_empty = market_admin / "empty"
    folder_empty.mkdir()
    assert (await client.get(url, params={"path": folder_empty.name})).json()["total"] == 0

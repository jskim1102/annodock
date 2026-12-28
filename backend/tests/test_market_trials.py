import io
import zipfile

import pytest
from PIL import Image as PILImage
import pytest_asyncio
from sqlalchemy import delete, select

from app.models import MarketListing, RunImage, RunMetric, TrainingRun
from app.services import training
from app.services.rundir import INFERENCE_ARCHIVE
from tests.test_market_import import market_admin as _market_admin
from tests.test_market_listings import catalog

market_admin = _market_admin
pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture(autouse=True)
async def clean_trials(app):
    # Temporary trials have no "test-" dataset name for the common fixture.
    async def clean():
        async with app.state.session_factory() as session:
            await session.execute(delete(TrainingRun).where(
                TrainingRun.dataset_name == "임시 업로드",
                TrainingRun.training_args["_market_trial"].as_integer().is_not(None),
            ))
            await session.commit()
    await clean()
    yield
    await clean()


async def publish(client, app, root):
    row = await catalog(client, app, root)
    url = f"/api/admin/market/listings/{row['id']}"
    assert (await client.patch(url, json={"price": 10, "status": "published"})).status_code == 200
    return row["id"]


def archive(labels=True, *, polygon=False):
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as bundle:
        for i in range(10):
            picture = io.BytesIO()
            PILImage.new("RGB", (60, 60), (20 * i, 10, 100)).save(picture, "PNG")
            bundle.writestr(f"images/p{i}.png", picture.getvalue())
            label = "0 .1 .1 .8 .1 .5 .8" if polygon else "0 .5 .5 .3 .3"
            bundle.writestr(f"labels/p{i}.txt", label if labels else "invalid")
        bundle.writestr("classes.txt", "fire")
    return data.getvalue()


async def upload(client, url, data, *, images_only=False):
    response = await client.post(url + "/uploads", json={
        "files": [{"name": "a.zip", "size": len(data)}], "images_only": images_only,
    })
    assert response.status_code == 200, response.text
    token = response.json()["token"]
    for offset in (0, 500):
        part = data[:500] if offset == 0 else data[500:]
        result = await client.put(f"{url}/uploads/{token}?offset={offset}", content=part)
        assert result.status_code == 200, result.text
    return token


def fake_worker(monkeypatch):
    monkeypatch.setattr(training, "is_container_environment", lambda: False)
    monkeypatch.setattr(training.torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(training, "_vram_warnings", lambda: [])
    monkeypatch.setattr(training, "_weight_is_available", lambda name: True)
    monkeypatch.setattr(training, "spawn_worker", lambda *args: training.SpawnedWorker(1234, "now", "boot"))


async def test_publish_queues_and_isolates_model(client, app, market_admin, monkeypatch, auth_headers):
    from app.services.market_training import train_next_listing
    listing = await publish(client, app, market_admin)
    url = f"/api/market/listings/{listing}/trial"
    assert (await client.get(url)).json()["state"] == "queued"
    fake_worker(monkeypatch)
    await train_next_listing(app)
    async with app.state.session_factory() as session:
        row = await session.get(MarketListing, listing)
        run = await session.get(TrainingRun, row.test_run_id)
        assert run.dataset_id == row.dataset_id
        assert not (app.state.settings.storage_dir / run.out_dir / "workdir" / INFERENCE_ARCHIVE).exists()
        run.state = "done"
        best = app.state.settings.storage_dir / run.out_dir / "artifacts/best.pt"
        best.write_bytes(b"internal")
        await session.commit()
    assert (await client.get(url)).json()["state"] == "ready"
    token = await upload(client, url, archive(False), images_only=True)
    assert not list((app.state.settings.storage_dir / "market-trials").rglob("*.txt"))
    query = f"?token={token}"
    page = await client.get(url + "/images" + query)
    assert page.status_code == 200 and page.json()["total"] == 10
    assert (await client.get(url + "/images" + query, headers=auth_headers(2))).status_code == 404
    def render(path, paths, imgsz, selected, allow_gpu):
        assert path == best and list(paths) == [1, 2]
        return {1: b"annotated", 2: b"thumb"}
    monkeypatch.setattr("app.routers.runs.render_prediction_batch", render)
    result = await client.post(url + "/predict" + query, json={"ids": [1, 2], "selected": 1})
    assert b"annotated" in result.content
    assert (await client.delete(f"{url}/uploads/{token}")).status_code == 204
    assert (await client.get(url + "/images" + query)).status_code == 404


async def test_combined_training_only_tests_buyer_images(client, app, market_admin, monkeypatch):
    listing = await publish(client, app, market_admin)
    url = f"/api/market/listings/{listing}/trial"
    token = await upload(client, url, archive())
    fake_worker(monkeypatch)
    result = await client.post(url + "/train", json={"token": token, "test_percent": 30})
    assert result.status_code == 201, result.text
    run_id = result.json()["run_id"]
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        images = (await session.scalars(select(RunImage).where(RunImage.run_id == run_id))).all()
        assert not list((app.state.settings.storage_dir / "market-trials").glob("*" + token.replace("-", "")))
        tests = [r for r in images if r.split == "test"]
        assert len(tests) == 3 and all(r.filename.startswith("p") for r in tests)
        assert run.dataset_id is None
        root = app.state.settings.storage_dir / run.out_dir
        files = {name: {p.read_bytes() for p in (root / "workdir/images" / name).iterdir()}
                 for name in ("train", "valid", "test")}
        assert not files["test"] & (files["train"] | files["valid"])
        assert list((root / "workdir/images/train").glob("market-*.jpg"))
        assert not list((root / "workdir").rglob("frame*"))
        assert all(not row.filename.startswith("frame") for row in images)
        assert list((root / "workdir/images/train").glob("p*"))
        (root / "artifacts/best.pt").write_bytes(b"private")
        (root / "workdir" / INFERENCE_ARCHIVE).rename(root / "artifacts" / INFERENCE_ARCHIVE)
        run.state = "done"
        await session.commit()
    assert (await client.get(f"/api/runs/{run_id}/artifacts/best.pt")).status_code == 403
    page = await client.get(f"/api/runs/{run_id}/inference-images")
    assert page.json()["total"] == 3
    assert {row["filename"] for row in page.json()["items"]} == {r.filename for r in tests}
    ids = [row["id"] for row in page.json()["items"]]
    def render(path, paths, imgsz, selected, allow_gpu):
        assert {file.read_bytes() for file in paths.values()} == files["test"]
        return {key: b"rendered" for key in paths}
    monkeypatch.setattr("app.routers.runs.render_prediction_batch", render)
    batch = await client.post(f"/api/runs/{run_id}/inference-batch", json={"ids": ids, "selected": ids[0]})
    assert batch.status_code == 200 and batch.content.count(b"rendered") == 3
    fit_image = next(row.id for row in images if row.split == "train")
    denied = await client.post(f"/api/runs/{run_id}/inference-batch", json={"ids": [fit_image]})
    assert denied.status_code == 404


async def test_project_inputs_stay_in_the_buyer_workspace(client, app, market_admin, auth_headers, monkeypatch):
    from tests.test_training import _dataset
    from app.models import Image

    listing = await publish(client, app, market_admin)
    url = f"/api/market/listings/{listing}/trial"
    own = await _dataset(client, app, count=10)
    async with app.state.session_factory() as session:
        seller = (await session.get(MarketListing, listing)).dataset_id
        expected = set(await session.scalars(select(Image.id).where(Image.dataset_id == own)))
    assert (await client.get(f"{url}/images?dataset_id={seller}")).status_code == 404
    assert (await client.get(f"{url}/images?dataset_id={2**40}")).status_code == 404
    assert (await client.get(f"/api/market/listings/{2**40}/trial")).status_code == 404
    assert (await client.get(f"{url}/images?dataset_id={own}", headers=auth_headers(2))).status_code == 404
    assert (await client.post(f"{url}/train", json={"dataset_id": own}, headers=auth_headers(2))).status_code == 404
    response = await client.get(f"{url}/images?dataset_id={own}")
    assert {row["id"] for row in response.json()["items"]} == expected
    assert (await client.post(f"{url}/train", json={"dataset_id": own, "test_percent": 0})).status_code == 422
    fake_worker(monkeypatch)
    response = await client.post(f"{url}/train", json={"dataset_id": own})
    assert response.status_code == 201, response.text
    run_id = response.json()["run_id"]
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, run_id)
        assert run.dataset_id == own
        assert run.training_args["_market_trial"] == listing
        held = set(await session.scalars(select(RunImage.image_id).where(
            RunImage.run_id == run_id, RunImage.split == "test")))
        assert len(held) == 2 and held < expected
        assert not held.intersection(await session.scalars(select(RunImage.image_id).where(
            RunImage.run_id == run_id, RunImage.split != "test")))
    assert (await client.get(f"/api/runs/{run_id}/status")).json()["market_trial"] is True


async def test_upload_folder_polygon_labels_and_expiry(client, app, market_admin):
    import os
    from uuid import UUID
    from app.services import trial_uploads

    listing = await publish(client, app, market_admin)
    url = f"/api/market/listings/{listing}/trial"
    sample = io.BytesIO()
    PILImage.new("RGB", (64, 64), (10, 30, 50)).save(sample, "PNG")
    files = {"root/classes.txt": b"thing"}
    for n in range(3):
        files[f"root/images/{n}.png"] = sample.getvalue()
        files[f"root/labels/{n}.txt"] = b"0 .1 .1 .8 .1 .5 .8"
    response = await client.post(url + "/uploads", json={"files": [
        {"name": name, "size": len(data)} for name, data in files.items()
    ]})
    token = response.json()["token"]
    upload_url = f"{url}/uploads/{token}"
    assert (await client.put(upload_url + "?offset=1", content=b"wrong offset")).status_code == 409
    assert (await client.put(upload_url + "?offset=0", content=b"".join(files.values()))).status_code == 200
    assert (await client.get(f"{url}/images?token={token}")).json()["total"] == 3
    folder = trial_uploads.directory(app.state.settings, 1, 1, listing, UUID(token))
    items = trial_uploads.read_items(folder)
    import asyncio
    snapshots, classes = await asyncio.to_thread(trial_uploads.training_inputs, items, "polygon")
    assert classes == {0: "thing"}
    assert all(row.annotations[0].points == (.1, .1, .8, .1, .5, .8) for row in snapshots)
    os.utime(folder, (0, 0))
    trial_uploads.sweep_trials(app.state.settings.storage_dir)
    assert not folder.exists()


async def test_exact_copies_of_buyer_holdout_never_appear_in_fit_sets(tmp_path):
    from app.services.market_training import trial_splits
    from app.services.split import AnnotationSnapshot, ImageSnapshot
    def image(key, source, data):
        path = tmp_path / f"{key}.jpg"
        path.write_bytes(data)
        return ImageSnapshot(key, path.stem, path.name, path.name, path,
                             (AnnotationSnapshot(0, .5, .5, .5, .5),), project_id=source)
    own = [image(i, 1, bytes([i])) for i in range(1, 11)]
    store = [image(i + 20, 2, bytes([i])) for i in range(1, 16)]
    for percent in (1, 20, 50, 99):
        result = await trial_splits(own + store, 2, percent, 5)
        groups = result.assignments
        test = {row.file_path.read_bytes() for row in groups["test"]}
        assert test
        assert all(row.project_id == 1 for row in groups["test"])
        assert {row.project_id for row in groups["train"]} == {1, 2}
        assert not test & {row.file_path.read_bytes() for row in groups["train"] + groups["valid"]}


async def test_existing_listing_waits_for_admin_request(client, app, market_admin, auth_headers, monkeypatch):
    from app.services.market_training import train_next_listing
    row = await catalog(client, app, market_admin)
    listing_id = row["id"]
    edit = f"/api/admin/market/listings/{listing_id}"
    async with app.state.session_factory() as session:
        listing = await session.get(MarketListing, listing_id)
        listing.price = 100
        listing.status = "published"
        await session.commit()
    fake_worker(monkeypatch)
    await train_next_listing(app)
    trial = f"/api/market/listings/{listing_id}/trial"
    assert (await client.get(trial)).json()["state"] == "unprepared"
    assert (await client.patch(edit, json={"prepare_model": True}, headers=auth_headers(2))).status_code == 403
    assert (await client.patch(edit, json={"prepare_model": True})).json()["test_state"] == "queued"
    assert (await client.patch(edit, json={"prepare_model": True})).status_code == 409
    await train_next_listing(app)
    assert (await client.get(trial)).json()["state"] == "running"
    assert (await client.patch(edit, json={"prepare_model": True})).status_code == 409


async def test_polygon_reimport_retrains_only_when_images_change(client, app, market_admin, monkeypatch):
    from app.services.market_training import train_next_listing
    from tests.test_market_import import picture, label, start_import
    root = market_admin / "[2]_test-polygon-trial"
    for i in range(6):
        picture(root, f"p{i}.jpg")
        label(root, f"p{i}.txt", "0 .1 .1 .8 .1 .5 .8")
    label(root, "classes.txt", "fire")
    await start_import(client, app, root.name)
    listing = (await client.get("/api/admin/market/listings")).json()["listings"][0]
    url = f"/api/market/listings/{listing['id']}/trial"
    edit = f"/api/admin/market/listings/{listing['id']}"
    assert (await client.get(url)).status_code == 404
    assert (await client.patch(edit, json={"price": 0, "status": "published"})).status_code == 200
    fake_worker(monkeypatch)
    await train_next_listing(app)
    async with app.state.session_factory() as session:
        model_id = (await session.get(MarketListing, listing["id"])).test_run_id
        run = await session.get(TrainingRun, model_id)
        assert run.weights == "yolo26n-seg.pt"
        run.state = "done"
        (app.state.settings.storage_dir / run.out_dir / "artifacts/best.pt").write_bytes(b"internal")
        await session.commit()
    await start_import(client, app, root.name)
    assert (await client.get(url)).json()["state"] == "ready"
    token = await upload(client, url, archive(polygon=True))
    response = await client.post(url + "/train", json={"token": token})
    assert response.status_code == 201, response.text
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, response.json()["run_id"])
        assert run.weights == "yolo26n-seg.pt"
        assert [group["name"] for group in run.class_map] == ["fire"]
        files = app.state.settings.storage_dir / run.out_dir / "workdir/labels"
        assert len(list((files / "test").glob("*.txt"))) == 2
        assert all(len(file.read_text().split()) == 7 for file in files.rglob("*.txt"))
    picture(root, "new.jpg")
    label(root, "new.txt", "0 .1 .1 .8 .1 .5 .8")
    await start_import(client, app, root.name)
    assert (await client.get(url)).json()["state"] == "queued"
    await train_next_listing(app)
    assert (await client.get(url)).json()["state"] == "queued"  # Busy GPU.


async def test_test_models_are_pinned_while_trial_files_expire(client, app, market_admin, monkeypatch):
    from datetime import datetime, timedelta, timezone
    from app.services.cleanup import retain_run_artifacts
    from app.services.market_training import train_next_listing
    listing = await publish(client, app, market_admin)
    fake_worker(monkeypatch)
    await train_next_listing(app)
    now = datetime.now(timezone.utc)
    async with app.state.session_factory() as session:
        model_id = (await session.get(MarketListing, listing)).test_run_id
        run = await session.get(TrainingRun, model_id)
        run.state = "done"
        run.finished_at = now - timedelta(days=50)
        run.artifact_bytes = 0
        await session.commit()
    url = f"/api/market/listings/{listing}/trial"
    token = await upload(client, url, archive())
    trial_id = (await client.post(url + "/train", json={"token": token})).json()["run_id"]
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, trial_id)
        run.state = "done"
        run.finished_at = now - timedelta(hours=25)
        run.artifact_bytes = 0
        await session.commit()
    await retain_run_artifacts(app.state.session_factory, storage_dir=app.state.settings.storage_dir,
                               keep_count=10, keep_days=30, now=now)
    async with app.state.session_factory() as session:
        assert (await session.get(TrainingRun, model_id)).artifacts_deleted_at is None
        assert (await session.get(TrainingRun, trial_id)).artifacts_deleted_at is not None
        expired = list(await session.scalars(select(RunImage).where(RunImage.run_id == trial_id)))
        assert expired and all(row.filename in {"market", "expired"} for row in expired)


async def test_temporary_uploads_share_remaining_space_in_one_workspace(client, app, market_admin):
    listing = await publish(client, app, market_admin)
    url = f"/api/market/listings/{listing}/trial/uploads"
    app.state.settings = app.state.settings.model_copy(update={"quota_bytes_per_user": 1000})
    body = {"files": [{"name": "photo.jpg", "size": 600}]}
    first = await client.post(url, json=body)
    assert first.status_code == 200
    assert (await client.post(url, json=body)).status_code == 413
    assert (await client.delete(f"{url}/{first.json()['token']}")).status_code == 204
    assert (await client.post(url, json=body)).status_code == 200


async def test_phone_upload_keeps_label_pairing_and_uses_trainer_pixels(client, app, market_admin, monkeypatch):
    from tests.test_stabilization_gpu import _heif_archive
    listing = await publish(client, app, market_admin)
    url = f"/api/market/listings/{listing}/trial"
    app.state.settings = app.state.settings.model_copy(update={"allowed_image_exts": ("jpg", "heif")})
    data, _, _ = _heif_archive()
    token = await upload(client, url, data)
    fake_worker(monkeypatch)
    response = await client.post(url + "/train", json={"token": token})
    assert response.status_code == 201, response.text
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, response.json()["run_id"])
        files = app.state.settings.storage_dir / run.out_dir / "workdir"
        own = list((files / "images").rglob("sample-*.jpg"))
        assert len(own) == 10
        for photo in own:
            with PILImage.open(photo) as opened:
                assert opened.format == "JPEG" and opened.size == (64, 48)
            label = files / "labels" / photo.parent.name / (photo.stem + ".txt")
            assert list(map(float, label.read_text().split()[1:])) == [.5, .5, .25, .25]


@pytest.mark.parametrize("outcome", ["done", "failed", "canceled"])
async def test_retrain_keeps_serving_until_success(client, app, market_admin, monkeypatch, outcome):
    from app.services.market_training import train_next_listing

    listing = await publish(client, app, market_admin)
    edit = f"/api/admin/market/listings/{listing}"
    trial = f"/api/market/listings/{listing}/trial"
    fake_worker(monkeypatch)
    await train_next_listing(app)
    async with app.state.session_factory() as session:
        original = (await session.get(MarketListing, listing)).test_run_id
        run = await session.get(TrainingRun, original)
        run.state = "done"
        run.weights, run.imgsz, run.epochs, run.batch = "yolo26m.pt", 1280, 50, 2
        run.training_args = {**run.training_args, "mosaic": 0.25}
        (app.state.settings.storage_dir / run.out_dir / "artifacts/best.pt").write_bytes(b"old")
        await session.commit()

    request = {"prepare_model": True}
    response = await client.patch(edit, json=request)
    assert response.status_code == 200
    assert response.json()["test_state"] == "queued"
    assert (await client.get(trial)).json()["state"] == "ready"
    async def no_resplit(*args, **kwargs):
        pytest.fail("must reuse run_images")
    monkeypatch.setattr(training, "prepare_splits", no_resplit)
    await train_next_listing(app)
    assert (await client.patch(edit, json=request)).status_code == 409
    assert (await client.patch(edit, json={"price": 123})).json()["test_state"] == "running"
    assert (await client.get(trial)).json()["state"] == "ready"
    async with app.state.session_factory() as session:
        row = await session.get(MarketListing, listing)
        assert row.test_run_id == original
        new = await session.get(TrainingRun, row.pending_run_id)
        new_id = new.id
        assert (new.weights, new.imgsz, new.epochs, new.batch) == ("yolo26m.pt", 1280, 50, 2)
        assert new.training_args["mosaic"] == 0.25
        async def assignments(key):
            return set((await session.execute(select(RunImage.image_id, RunImage.split)
                                              .where(RunImage.run_id == key))).all())
        assert await assignments(original) == await assignments(new_id)
        new.state = outcome
        if outcome == "done":
            (app.state.settings.storage_dir / new.out_dir / "artifacts/best.pt").write_bytes(b"new")
        await session.commit()
    async with app.state.session_factory() as session:
        row = await session.get(MarketListing, listing)
        assert row.test_run_id == (new_id if outcome == "done" else original)
        assert row.pending_run_id is None
    assert (await client.get(trial)).json()["state"] == "ready"
    result = (await client.patch(edit, json={"title": "updated"})).json()
    assert result["test_state"] == ("ready" if outcome == "done" else "failed")
    assert result["has_test_model"]


async def test_admin_lists_market_model_runs(client, app, market_admin, monkeypatch, auth_headers):
    from app.services.market_training import train_next_listing

    listing = await publish(client, app, market_admin)
    fake_worker(monkeypatch)
    await train_next_listing(app)
    assert (await client.get("/api/admin/market-runs", headers=auth_headers(2))).status_code == 403
    async with app.state.session_factory() as session:
        run = await session.get(TrainingRun, (await session.get(MarketListing, listing)).test_run_id)
    (row,) = (await client.get("/api/admin/market-runs")).json()["items"]
    assert (row["id"], row["listing_id"], row["workspace_id"]) == (run.id, listing, run.workspace_id)
    assert row["state"] == run.state and row["weights"] == run.weights
    # The detail screen reads the run through that workspace.
    scope = {"X-Workspace-Id": str(run.workspace_id)}
    assert (await client.get(f"/api/runs/{run.id}/status", headers=scope)).status_code == 200


@pytest.mark.parametrize("better", ["new", "old"])
async def test_retrain_leaves_only_the_better_model(client, app, market_admin, monkeypatch, better):
    from app.services.market_training import keep_best_models, train_next_listing

    listing = await publish(client, app, market_admin)
    edit = f"/api/admin/market/listings/{listing}"
    root = app.state.settings.storage_dir
    fake_worker(monkeypatch)
    await train_next_listing(app)

    async def finish(run_id, map5095):
        async with app.state.session_factory() as session:
            run = await session.get(TrainingRun, run_id)
            run.state = "done"
            (root / run.out_dir / "artifacts/best.pt").write_bytes(b"weights")
            session.add(RunMetric(run_id=run_id, epoch=1, map50=0.9, map5095=map5095))
            await session.commit()

    async def linked():
        async with app.state.session_factory() as session:
            row = await session.get(MarketListing, listing)
            return row.test_run_id, row.pending_run_id

    old, _ = await linked()
    await finish(old, 0.6)
    await keep_best_models(app)  # A first model has nothing to be compared with.
    assert (await client.patch(edit, json={"prepare_model": True})).status_code == 200
    await train_next_listing(app)
    _, new = await linked()
    await keep_best_models(app)  # The retrain is still running.
    assert await linked() == (old, new)
    await finish(new, 0.7 if better == "new" else 0.5)

    await keep_best_models(app)
    kept, dropped = (new, old) if better == "new" else (old, new)
    assert await linked() == (kept, None)
    async with app.state.session_factory() as session:
        assert await session.get(TrainingRun, dropped) is None
        assert "_source_run" not in (await session.get(TrainingRun, kept)).training_args
    assert not (root / "training-runs" / str(dropped)).exists()
    assert (root / "training-runs" / str(kept) / "artifacts/best.pt").exists()
    assert (await client.get(f"/api/market/listings/{listing}/trial")).json()["state"] == "ready"
    assert [row["id"] for row in (await client.get("/api/admin/market-runs")).json()["items"]] == [kept]
    await keep_best_models(app)
    assert await linked() == (kept, None)


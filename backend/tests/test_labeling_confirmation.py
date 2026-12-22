"""A dataset counts as labelled only after an admin confirms it (2026-12-23)."""

from __future__ import annotations

import zipfile

import httpx
import pytest
from sqlalchemy import update

from app.models import Dataset, Image
from app.services.ingest import run_upload_job
from tests.test_atomic import make_jpeg, upload_zip
from tests.test_training import _dataset


pytestmark = pytest.mark.asyncio


async def _mark_imported_labels(app, dataset_id: int) -> None:
    async with app.state.session_factory() as session:
        await session.execute(update(Image).where(
            Image.dataset_id == dataset_id, Image.has_label_source,
        ).values(label_status="labeled"))
        await session.commit()


async def _listed(client: httpx.AsyncClient, dataset_id: int) -> dict:
    projects = (await client.get("/api/projects")).json()["items"]
    return next(row for project in projects for row in project["datasets"] if row["id"] == dataset_id)


@pytest.mark.parametrize("total, labeled", [(4, 4), (3, 2), (3, 0), (0, 0)])
async def test_confirmation_is_independent_of_image_progress(client, app, total, labeled) -> None:
    dataset_id = await _dataset(client, app, count=total, annotated_count=labeled, label_source_count=labeled)
    await _mark_imported_labels(app, dataset_id)
    url = f"/api/datasets/{dataset_id}/labeling-confirmation"
    progress = {"total": total, "unlabeled": total - labeled, "in_progress": 0, "labeled": labeled}

    listed = await _listed(client, dataset_id)
    assert listed["progress"] == progress
    assert listed["labeling_confirmed_at"] is None

    confirmed = await client.post(url)
    assert confirmed.status_code == 200
    assert confirmed.json()["id"] == dataset_id and confirmed.json()["labeling_confirmed_at"]
    listed = await _listed(client, dataset_id)
    assert listed["labeling_confirmed_at"] == confirmed.json()["labeling_confirmed_at"]
    assert listed["progress"] == progress

    undone = await client.delete(url)
    assert undone.status_code == 200 and undone.json() == {"id": dataset_id, "labeling_confirmed_at": None}
    listed = await _listed(client, dataset_id)
    assert listed["labeling_confirmed_at"] is None
    assert listed["progress"] == progress


async def test_a_processing_dataset_cannot_be_confirmed(client, app) -> None:
    dataset_id = await _dataset(client, app, count=3)
    async with app.state.session_factory() as session:
        await session.execute(update(Dataset).where(Dataset.id == dataset_id).values(status="processing"))
        await session.commit()

    response = await client.post(f"/api/datasets/{dataset_id}/labeling-confirmation")

    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["code"] == "labeling_not_finished"
    async with app.state.session_factory() as session:
        assert (await session.get(Dataset, dataset_id)).labeling_confirmed_at is None


async def test_confirming_another_workspaces_dataset_is_not_found(client, app) -> None:
    response = await client.post("/api/datasets/999999999/labeling-confirmation")
    assert response.status_code == 404


async def test_uploading_more_images_withdraws_the_confirmation(client, app, tmp_path) -> None:
    dataset_id = await _dataset(client, app, count=2)
    await _mark_imported_labels(app, dataset_id)
    assert (await client.post(f"/api/datasets/{dataset_id}/labeling-confirmation")).status_code == 200

    # 라벨과 함께 올린 이미지는 아무도 보지 않았는데 완료로 들어온다 — 그래서 확정이 풀려야 한다
    image = tmp_path / "later.jpg"
    make_jpeg(image, (10, 120, 200))
    archive = tmp_path / "later.zip"
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.write(image, "images/train/later.jpg")
        zipped.writestr("labels/train/later.txt", "0 0.5 0.5 0.2 0.2\n")
    upload_id, job_id = await upload_zip(client, dataset_id, archive)
    await run_upload_job(app.state.settings, app.state.session_factory, job_id, upload_id)

    listed = await _listed(client, dataset_id)
    assert listed["progress"]["total"] == 3 and listed["progress"]["labeled"] == 3
    assert listed["labeling_confirmed_at"] is None

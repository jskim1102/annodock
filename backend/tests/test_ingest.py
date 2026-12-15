from __future__ import annotations

import asyncio
import io
import zipfile
from collections import Counter
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from PIL import Image as PillowImage
from sqlalchemy import func, select, text
from sqlalchemy.exc import OperationalError

from app.models import (
    Annotation,
    Dataset,
    DatasetClass,
    Image,
    ImportIssue,
    MediaObject,
    Project,
    ProjectClass,
    UploadJob,
    UploadSession,
    WorkspaceStorage,
)
from app.services.collect import CollectedFile
from app.services.ingest import ingest_collected, run_upload_batch_job
from app.services.storage import contained_storage_path


pytestmark = pytest.mark.asyncio


def collected(
    path: Path,
    rel_path: str,
    kind: str,
    split: str | None = None,
) -> CollectedFile:
    return CollectedFile(
        rel_path=rel_path,
        abs_path=path,
        kind=kind,  # type: ignore[arg-type]
        split=split,
    )


async def create_dataset_and_job(
    client: httpx.AsyncClient,
    app,
    *,
    status: str = "pending",
) -> tuple[int, int]:
    response = await client.post(
        "/api/datasets",
        json={"name": f"test-ingest-{uuid4().hex}"},
    )
    dataset_id = response.json()["id"]
    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        assert dataset is not None
        dataset.status = status
        job = UploadJob(
            dataset_id=dataset_id,
            kind="file",
            state="queued",
            phase="uploading",
            total=0,
            processed=0,
            failed=0,
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        return dataset_id, job.id


def make_jpeg(path: Path, color: tuple[int, int, int]) -> None:
    PillowImage.new("RGB", (80, 40), color).save(path, "JPEG")


async def test_ingest_matches_stems_reports_issues_and_updates_progress(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
) -> None:
    dataset_id, job_id = await create_dataset_and_job(client, app)
    classes = tmp_path / "classes.txt"
    classes.write_text("person\n", encoding="utf-8")
    image_a = tmp_path / "a.jpg"
    image_b = tmp_path / "b.jpg"
    image_bad = tmp_path / "bad.jpg"
    make_jpeg(image_a, (255, 0, 0))
    make_jpeg(image_b, (0, 255, 0))
    image_bad.write_bytes(b"not-jpeg")
    label_a = tmp_path / "a.txt"
    label_a_original = (
        "0 0.5 0.5 0.2 0.4\n"
        "0 1.2 0.5 0.2 0.2\n"
        "9 0.5 0.5 0.2 0.2\n"
    )
    label_a.write_text(label_a_original, encoding="utf-8")
    label_c = tmp_path / "c.txt"
    label_c.write_text("0 0.5 0.5 0.1 0.1\n", encoding="utf-8")
    items = [
        collected(classes, "classes.txt", "classfile"),
        collected(image_a, "images/train/a.jpg", "image", "train"),
        collected(label_a, "labels/train/a.txt", "label", "train"),
        collected(image_b, "images/val/b.jpg", "image", "val"),
        collected(label_c, "labels/val/c.txt", "label", "val"),
        collected(image_bad, "images/train/bad.jpg", "image", "train"),
    ]
    phases: list[str] = []

    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        job_id,
        items,
        phase_observer=phases.append,
    )

    assert phases == [
        "uploading",
        "collecting",
        "parsing",
        "storing",
        "deriving",
        "thumbnailing",
        "done",
    ]
    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        job = await session.get(UploadJob, job_id)
        assert dataset is not None
        assert job is not None
        assert dataset.status == "ready"
        assert (
            dataset.image_count,
            dataset.annotation_count,
            dataset.class_count,
        ) == (2, 1, 1)
        assert (job.state, job.phase, job.total, job.processed, job.failed) == (
            "done",
            "done",
            6,
            6,
            1,
        )
        assert (job.image_processed, job.image_total) == (3, 3)
        stored_images = list(
            (
                await session.scalars(
                    select(Image).where(Image.dataset_id == dataset_id)
                )
            ).all()
        )
        assert len(stored_images) == 2
        assert {image.filename: image.label_status for image in stored_images} == {
            "a.jpg": "labeled", "b.jpg": "unlabeled",
        }
        for image in stored_images:
            assert (image.assignee_id, image.assigned_at, image.labeled_by,
                    image.labeled_at, image.version, image.is_modified) == (
                None, None, None, None, 0, False,
            )
        assert all(image.media_object_id is not None for image in stored_images)
        assert len({image.media_object_id for image in stored_images}) == 2
        media_objects = list(
            (
                await session.scalars(
                    select(MediaObject).where(
                        MediaObject.created_by_dataset_id == dataset_id
                    )
                )
            ).all()
        )
        assert len(media_objects) == 2
        usage = await session.get(WorkspaceStorage, dataset.workspace_id)
        assert usage is not None
        assert usage.bytes_used == sum(
            item.original_bytes + item.display_bytes + item.thumb_bytes
            for item in media_objects
        )
        assert len((await session.scalars(select(Annotation))).all()) == 1
        assert len((await session.scalars(select(DatasetClass).where(DatasetClass.dataset_id == dataset_id))).all()) == 1
        project_class = await session.get(
            ProjectClass,
            (dataset.project_id, 0),
        )
        assert project_class is not None
        assert (project_class.name, project_class.color) == (
            "person",
            "#EF4444",
        )
        project_id = dataset.project_id
        issues = (
            await session.scalars(
                select(ImportIssue).where(ImportIssue.job_id == job_id)
            )
        ).all()
        assert Counter(issue.kind for issue in issues) == {
            "broken_label": 2,
            "image_without_label": 1,
            "label_without_image": 1,
            "broken_image": 1,
        }
        for image in await session.scalars(
            select(Image).where(Image.dataset_id == dataset_id)
        ):
            assert not Path(image.file_path).is_absolute()
            assert not Path(image.thumb_path).is_absolute()
            assert contained_storage_path(
                app.state.settings.storage_dir,
                image.file_path,
            ).is_file()
            assert contained_storage_path(
                app.state.settings.storage_dir,
                image.thumb_path,
            ).is_file()

    sibling = await client.post(
        "/api/datasets",
        json={
            "name": f"test-ingest-sibling-{uuid4().hex}",
            "project_id": project_id,
        },
    )
    assert sibling.status_code == 201
    sibling_classes = await client.get(
        f"/api/datasets/{sibling.json()['id']}/classes"
    )
    async with app.state.session_factory() as session:
        catalog_version = await session.scalar(select(Dataset.class_catalog_version).where(
            Dataset.id == sibling.json()["id"],
        ))
    assert sibling_classes.json() == {
        "catalog_version": catalog_version,
        "classes": [{"class_id": 0, "name": "person"}]
    }

    assert label_a.read_text(encoding="utf-8") == label_a_original
    job_response = await client.get(f"/api/jobs/{job_id}")
    assert job_response.status_code == 200
    assert job_response.json()["state"] == "done"
    assert job_response.json()["image_processed"] == 3
    assert job_response.json()["image_total"] == 3
    issue_response = await client.get(
        f"/api/datasets/{dataset_id}/issues?offset=0&limit=100"
    )
    assert issue_response.status_code == 200
    assert issue_response.json()["total"] == 5
    assert "next_after_id" not in issue_response.json()
    collected_issues = []
    cursor = 0
    for _ in range(3):
        page = await client.get(f"/api/datasets/{dataset_id}/issues?after_id={cursor}&limit=2")
        assert page.status_code == 200, page.text
        payload = page.json()
        assert payload["total"] is None
        collected_issues.extend(payload["items"])
        cursor = payload["next_after_id"]
        if cursor is None:
            break
    assert cursor is None
    assert collected_issues == issue_response.json()["items"]


async def test_empty_yolo_label_is_separate_from_missing_label(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
) -> None:
    dataset_id, job_id = await create_dataset_and_job(client, app)
    classes = tmp_path / "classes.txt"
    classes.write_text("person\n", encoding="utf-8")
    missing_image = tmp_path / "missing.jpg"
    empty_image = tmp_path / "empty.jpg"
    empty_label = tmp_path / "empty.txt"
    make_jpeg(missing_image, (255, 0, 0))
    make_jpeg(empty_image, (0, 255, 0))
    empty_label.write_text("\n  \n", encoding="utf-8")

    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        job_id,
        [
            collected(classes, "classes.txt", "classfile"),
            collected(missing_image, "images/missing.jpg", "image"),
            collected(empty_image, "images/empty.jpg", "image"),
            collected(empty_label, "labels/empty.txt", "label"),
        ],
    )

    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        issues = (
            await session.scalars(
                select(ImportIssue)
                .where(ImportIssue.job_id == job_id)
                .order_by(ImportIssue.id)
            )
        ).all()
        images = (
            await session.scalars(
                select(Image)
                .where(Image.dataset_id == dataset_id)
                .order_by(Image.filename)
            )
        ).all()
        assert dataset is not None
        assert (dataset.image_count, dataset.annotation_count) == (2, 0)
        assert {
            image.filename: image.has_label_source for image in images
        } == {"empty.jpg": True, "missing.jpg": False}
        assert {image.filename: image.label_status for image in images} == {
            "empty.jpg": "labeled", "missing.jpg": "unlabeled",
        }
        for image in images:
            assert image.box_count == 0
            assert (image.assignee_id, image.assigned_at, image.labeled_by,
                    image.labeled_at, image.version, image.is_modified) == (
                None, None, None, None, 0, False,
            )
        assert Counter(issue.kind for issue in issues) == {
            "image_without_label": 1,
            "empty_label": 1,
        }
        assert {
            (issue.kind, issue.path)
            for issue in issues
        } == {
            ("image_without_label", "images/missing.jpg"),
            ("empty_label", "labels/empty.txt"),
        }

    response = await client.get(
        f"/api/datasets/{dataset_id}/issues?offset=0&limit=100"
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["total"] == 2
    assert {
        (item["kind"], item["path"], item["detail"])
        for item in payload["items"]
    } == {
        (
            "image_without_label",
            "images/missing.jpg",
            "이미지에 맞는 라벨 파일을 찾지 못했습니다.",
        ),
        (
            "empty_label",
            "labels/empty.txt",
            "이미지에 맞는 라벨 파일에 주석이 없습니다.",
        ),
    }


async def test_ready_dataset_stays_ready_during_merge(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
) -> None:
    dataset_id, job_id = await create_dataset_and_job(
        client,
        app,
        status="ready",
    )
    image = tmp_path / "merge.jpg"
    make_jpeg(image, (0, 0, 255))

    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        job_id,
        [collected(image, "images/merge.jpg", "image")],
    )

    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        assert dataset is not None
        assert dataset.status == "ready"


async def test_http_batch_upload_matches_extensionless_file_sessions(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
) -> None:
    response = await client.post(
        "/api/datasets",
        json={"name": f"test-ingest-batch-{uuid4().hex}"},
    )
    dataset_id = response.json()["id"]
    files: list[tuple[str, bytes]] = []
    for stem, color in [("a", (40, 80, 120)), ("b", (120, 80, 40))]:
        image_path = tmp_path / f"{stem}.jpg"
        make_jpeg(image_path, color)
        files.extend(
            [
                (f"images/train/{stem}.jpg", image_path.read_bytes()),
                (f"labels/train/{stem}.txt", b"0 0.5 0.5 0.2 0.2\n"),
            ]
        )

    upload_ids: list[int] = []
    for filename, content in files:
        created = await client.post(
            f"/api/datasets/{dataset_id}/uploads",
            json={
                "filename": filename,
                "size": len(content),
                "chunk_size": len(content),
                "kind": "file",
                "file_count": len(files),
                "expected_extracted_size": sum(
                    len(value) for _, value in files
                ),
            },
        )
        assert created.status_code == 201
        upload_id = created.json()["upload_id"]
        upload_ids.append(upload_id)
        sent = await client.put(
            f"/api/uploads/{upload_id}/chunks/0",
            content=content,
        )
        assert sent.status_code == 204

    completed = await client.post(
        f"/api/datasets/{dataset_id}/upload-batches/complete",
        json={"upload_ids": upload_ids},
    )
    assert completed.status_code == 202
    job_id = completed.json()["job_id"]
    await run_upload_batch_job(
        app.state.settings,
        app.state.session_factory,
        job_id,
        upload_ids,
    )

    async with app.state.session_factory() as session:
        sql_counts = (
            await session.execute(
                text(
                    """
                    SELECT
                      (SELECT count(*) FROM images
                       WHERE dataset_id = :dataset_id) AS image_count,
                      (SELECT count(*) FROM annotations AS annotations
                       JOIN images AS images
                         ON images.id = annotations.image_id
                       WHERE images.dataset_id = :dataset_id)
                        AS annotation_count,
                      (SELECT count(*) FROM upload_sessions
                       WHERE dataset_id = :dataset_id) AS session_count,
                      (SELECT count(*) FROM upload_jobs
                       WHERE id = :job_id) AS job_count
                    """
                ),
                {"dataset_id": dataset_id, "job_id": job_id},
            )
        ).mappings().one()
        dataset = await session.get(Dataset, dataset_id)
        job = await session.get(UploadJob, job_id)
        sessions = (
            await session.scalars(
                select(UploadSession).where(UploadSession.id.in_(upload_ids))
            )
        ).all()
        assert dataset is not None
        assert job is not None
        assert (dataset.image_count, dataset.annotation_count) == (2, 2)
        assert dict(sql_counts) == {
            "image_count": 2,
            "annotation_count": 2,
            "session_count": 4,
            "job_count": 1,
        }
        assert (job.state, job.total, job.processed, job.failed) == (
            "done",
            4,
            4,
            0,
        )
        assert len(sessions) == 4
        assert all(upload.state == "complete" for upload in sessions)
        assert (
            await session.scalar(
                select(func.count(ImportIssue.id)).where(
                    ImportIssue.job_id == job_id,
                    ImportIssue.kind == "rejected_file",
                )
            )
        ) == 0
    assert all(
        not (
            Path(app.state.settings.storage_dir) / "uploads" / str(upload_id)
        ).exists()
        for upload_id in upload_ids
    )


async def test_batch_zip_upload_suffixes_duplicate_image_and_label_stems(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
) -> None:
    response = await client.post(
        "/api/datasets",
        json={"name": f"test-ingest-zip-collisions-{uuid4().hex}"},
    )
    dataset_id = response.json()["id"]
    upload_ids: list[int] = []

    for index, center_x in enumerate((0.2, 0.4, 0.6), start=1):
        image_path = tmp_path / f"duplicate-{index}.jpg"
        make_jpeg(image_path, (index * 40, index * 30, index * 20))
        archive_buffer = io.BytesIO()
        with zipfile.ZipFile(archive_buffer, "w") as archive:
            archive.writestr(
                "images/train/repeated.jpg",
                image_path.read_bytes(),
            )
            archive.writestr(
                "labels/train/repeated.txt",
                f"0 {center_x} 0.5 0.2 0.2\n",
            )
        content = archive_buffer.getvalue()
        created = await client.post(
            f"/api/datasets/{dataset_id}/uploads",
            json={
                "filename": f"part-{index}.zip",
                "size": len(content),
                "chunk_size": len(content),
                "kind": "zip",
                "file_count": 2,
                "expected_extracted_size": len(content),
            },
        )
        assert created.status_code == 201
        upload_id = created.json()["upload_id"]
        upload_ids.append(upload_id)
        sent = await client.put(
            f"/api/uploads/{upload_id}/chunks/0",
            content=content,
        )
        assert sent.status_code == 204

    completed = await client.post(
        f"/api/datasets/{dataset_id}/upload-batches/complete",
        json={"upload_ids": upload_ids},
    )
    assert completed.status_code == 202
    job_id = completed.json()["job_id"]
    await run_upload_batch_job(
        app.state.settings,
        app.state.session_factory,
        job_id,
        upload_ids,
    )

    async with app.state.session_factory() as session:
        images = (
            await session.scalars(
                select(Image)
                .where(Image.dataset_id == dataset_id)
                .order_by(Image.id)
            )
        ).all()
        centers = (
            await session.execute(
                select(Image.stem, Annotation.cx)
                .join(Annotation, Annotation.image_id == Image.id)
                .where(Image.dataset_id == dataset_id)
                .order_by(Image.id)
            )
        ).all()
        duplicate_issues = (
            await session.scalars(
                select(ImportIssue).where(
                    ImportIssue.job_id == job_id,
                    ImportIssue.kind == "duplicate_skipped",
                )
            )
        ).all()

    images_by_stem = {image.stem: image for image in images}
    assert set(images_by_stem) == {
        "repeated",
        "repeated (1)",
        "repeated (2)",
    }
    assert {
        stem: image.filename for stem, image in images_by_stem.items()
    } == {
        "repeated": "repeated.jpg",
        "repeated (1)": "repeated (1).jpg",
        "repeated (2)": "repeated (2).jpg",
    }
    assert {
        stem: image.rel_path for stem, image in images_by_stem.items()
    } == {
        "repeated": "images/train/repeated.jpg",
        "repeated (1)": "images/train/repeated (1).jpg",
        "repeated (2)": "images/train/repeated (2).jpg",
    }
    assert dict(centers) == {
        "repeated": 0.2,
        "repeated (1)": 0.4,
        "repeated (2)": 0.6,
    }
    assert len(duplicate_issues) == 2
    assert [issue.path for issue in duplicate_issues] == [
        "images/train/repeated.jpg",
        "images/train/repeated.jpg",
    ]
    assert [issue.detail.rsplit("새 경로에 저장했습니다: ", 1)[-1] for issue in duplicate_issues] == [
        "images/train/repeated (1).jpg",
        "images/train/repeated (2).jpg",
    ]


async def test_http_batch_upload_keeps_valid_lines_in_mixed_label(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
) -> None:
    response = await client.post(
        "/api/datasets",
        json={"name": f"test-ingest-mixed-label-{uuid4().hex}"},
    )
    dataset_id = response.json()["id"]
    image_path = tmp_path / "mixed.jpg"
    make_jpeg(image_path, (30, 60, 90))
    label_content = (
        "0 0.5 0.5 0.2 0.2\n"
        "0 0.25 0.25 0.1 0.1\n"
        "0 0.75 0.75 0.1 0.1\n"
        "broken\n"
        "0 0.5 0.5 0.2\n"
        "zero 0.5 0.5 0.2 0.2\n"
        "-1 0.5 0.5 0.2 0.2\n"
        "0 nan 0.5 0.2 0.2\n"
        "0 1.1 0.5 0.2 0.2\n"
        "0 0.5 0.5 nope 0.2\n"
    ).encode()
    files = [
        ("images/train/mixed.jpg", image_path.read_bytes()),
        ("labels/train/mixed.txt", label_content),
        ("images/train/rejected.jpg", b"not-a-valid-image"),
        (
            "labels/train/rejected.txt",
            b"broken label\n0 1.1 0.5 0.2 0.2\n",
        ),
    ]

    upload_ids: list[int] = []
    for filename, content in files:
        created = await client.post(
            f"/api/datasets/{dataset_id}/uploads",
            json={
                "filename": filename,
                "size": len(content),
                "chunk_size": len(content),
                "kind": "file",
                "file_count": len(files),
                "expected_extracted_size": sum(
                    len(value) for _, value in files
                ),
            },
        )
        assert created.status_code == 201
        upload_id = created.json()["upload_id"]
        upload_ids.append(upload_id)
        sent = await client.put(
            f"/api/uploads/{upload_id}/chunks/0",
            content=content,
        )
        assert sent.status_code == 204

    completed = await client.post(
        f"/api/datasets/{dataset_id}/upload-batches/complete",
        json={"upload_ids": upload_ids},
    )
    assert completed.status_code == 202
    job_id = completed.json()["job_id"]
    await run_upload_batch_job(
        app.state.settings,
        app.state.session_factory,
        job_id,
        upload_ids,
    )

    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        assert dataset is not None
        assert (dataset.image_count, dataset.annotation_count) == (1, 3)
        issues = (
            await session.scalars(
                select(ImportIssue).where(ImportIssue.job_id == job_id)
            )
        ).all()
        assert Counter(
            (issue.kind, issue.path) for issue in issues
        ) == {
            ("broken_label", "labels/train/mixed.txt"): 7,
            ("broken_label", "labels/train/rejected.txt"): 2,
            ("broken_image", "images/train/rejected.jpg"): 1,
            ("label_without_image", "labels/train/rejected.txt"): 1,
        }


async def test_decompression_bomb_rejects_one_image_without_rolling_back_batch(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dataset_id, job_id = await create_dataset_and_job(client, app)
    monkeypatch.setattr(PillowImage, "MAX_IMAGE_PIXELS", 100)
    normal_a = tmp_path / "normal-a.jpg"
    normal_b = tmp_path / "normal-b.jpg"
    bomb = tmp_path / "bomb.jpg"
    PillowImage.new("RGB", (8, 8), (255, 0, 0)).save(normal_a, "JPEG")
    PillowImage.new("RGB", (8, 8), (0, 255, 0)).save(normal_b, "JPEG")
    PillowImage.new("RGB", (20, 20), (0, 0, 255)).save(bomb, "JPEG")
    bomb_label = tmp_path / "bomb.txt"
    bomb_label.write_text("0 0.5 0.5 0.2 0.2\n", encoding="utf-8")

    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        job_id,
        [
            collected(normal_a, "images/normal-a.jpg", "image"),
            collected(normal_b, "images/normal-b.jpg", "image"),
            collected(bomb, "images/bomb.jpg", "image"),
            collected(bomb_label, "labels/bomb.txt", "label"),
        ],
    )

    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        job = await session.get(UploadJob, job_id)
        issues = (
            await session.scalars(
                select(ImportIssue).where(ImportIssue.job_id == job_id)
            )
        ).all()
        assert dataset is not None
        assert job is not None
        assert dataset.image_count == 2
        assert (job.state, job.failed) == ("done", 1)
        assert Counter(issue.kind for issue in issues) == {
            "image_without_label": 2,
            "broken_image": 1,
            "label_without_image": 1,
        }


async def test_zip_rejects_unsafe_member_but_keeps_valid_file_and_issue_path(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
) -> None:
    response = await client.post(
        "/api/datasets",
        json={"name": f"test-ingest-zip-{uuid4().hex}"},
    )
    dataset_id = response.json()["id"]
    image_path = tmp_path / "valid.jpg"
    make_jpeg(image_path, (20, 40, 60))
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("images/valid.jpg", image_path.read_bytes())
        zipped.writestr("../escape.jpg", b"not-an-image")
    content = archive.getvalue()
    created = await client.post(
        f"/api/datasets/{dataset_id}/uploads",
        json={
            "filename": "dataset.zip",
            "size": len(content),
            "chunk_size": len(content),
            "kind": "zip",
            "expected_extracted_size": len(content) * 4,
        },
    )
    upload_id = created.json()["upload_id"]
    assert (
        await client.put(
            f"/api/uploads/{upload_id}/chunks/0",
            content=content,
        )
    ).status_code == 204
    completed = await client.post(f"/api/uploads/{upload_id}/complete")
    job_id = completed.json()["job_id"]

    await run_upload_batch_job(
        app.state.settings,
        app.state.session_factory,
        job_id,
        [upload_id],
    )

    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        job = await session.get(UploadJob, job_id)
        upload = await session.get(UploadSession, upload_id)
        issues = (
            await session.scalars(
                select(ImportIssue).where(ImportIssue.job_id == job_id)
            )
        ).all()
        assert dataset is not None
        assert job is not None
        assert upload is not None
        assert dataset.image_count == 1
        assert (job.state, job.failed) == ("done", 1)
        assert upload.state == "complete"
        assert any(
            issue.kind == "rejected_file"
            and issue.path == "../escape.jpg"
            for issue in issues
        )
    assert not (
        Path(app.state.settings.storage_dir) / "uploads" / str(upload_id)
    ).exists()


async def test_zip_limit_failure_persists_actual_member_path(
    client: httpx.AsyncClient,
    app,
) -> None:
    response = await client.post(
        "/api/datasets",
        json={"name": f"test-ingest-zip-limit-{uuid4().hex}"},
    )
    dataset_id = response.json()["id"]
    archive = io.BytesIO()
    with zipfile.ZipFile(
        archive,
        "w",
        compression=zipfile.ZIP_DEFLATED,
    ) as zipped:
        zipped.writestr("bomb.txt", b"a" * 100_000)
    content = archive.getvalue()
    created = await client.post(
        f"/api/datasets/{dataset_id}/uploads",
        json={
            "filename": "bomb.zip",
            "size": len(content),
            "chunk_size": len(content),
            "kind": "zip",
            "expected_extracted_size": 100_000,
        },
    )
    upload_id = created.json()["upload_id"]
    assert (
        await client.put(
            f"/api/uploads/{upload_id}/chunks/0",
            content=content,
        )
    ).status_code == 204
    completed = await client.post(f"/api/uploads/{upload_id}/complete")
    job_id = completed.json()["job_id"]

    await run_upload_batch_job(
        app.state.settings,
        app.state.session_factory,
        job_id,
        [upload_id],
    )

    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, job_id)
        issue = await session.scalar(
            select(ImportIssue).where(ImportIssue.job_id == job_id)
        )
        assert job is not None
        assert issue is not None
        assert job.state == "failed"
        assert issue.path == "bomb.txt"
    assert not (
        Path(app.state.settings.storage_dir) / "uploads" / str(upload_id)
    ).exists()


async def test_unconsumed_files_are_reported_with_specific_reasons(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
) -> None:
    dataset_id, job_id = await create_dataset_and_job(client, app)
    image = tmp_path / "kept.jpg"
    make_jpeg(image, (40, 60, 80))
    label = tmp_path / "kept.txt"
    label.write_text("0 0.5 0.5 0.2 0.2\n", encoding="utf-8")
    classes = tmp_path / "classes.txt"
    classes.write_text("person\n", encoding="utf-8")
    coco = tmp_path / "instances_default.json"
    coco.write_text('{"annotations": []}', encoding="utf-8")
    voc = tmp_path / "frame.xml"
    voc.write_text("<annotation />", encoding="utf-8")
    nested = tmp_path / "nested.zip"
    nested.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        job_id,
        [
            collected(image, "images/kept.jpg", "image"),
            collected(label, "labels/kept.txt", "label"),
            collected(classes, "classes.txt", "classfile"),
            collected(
                coco,
                "annotations/instances_default.json",
                "other",
            ),
            collected(voc, "Annotations/frame.xml", "other"),
            collected(nested, "archives/nested.zip", "zip"),
        ],
    )

    async with app.state.session_factory() as session:
        issues = (
            await session.scalars(
                select(ImportIssue)
                .where(
                    ImportIssue.job_id == job_id,
                    ImportIssue.kind == "ignored_file",
                )
                .order_by(ImportIssue.path)
            )
        ).all()
        assert [issue.path for issue in issues] == [
            "Annotations/frame.xml",
            "annotations/instances_default.json",
            "archives/nested.zip",
        ]
        details = {issue.path: issue.detail for issue in issues}
        assert "VOC/XML" in details["Annotations/frame.xml"]
        assert "COCO/JSON" in details[
            "annotations/instances_default.json"
        ]
        assert "중첩된 ZIP" in details["archives/nested.zip"]
        assert not any(
            issue.path in {
                "images/kept.jpg",
                "labels/kept.txt",
                "classes.txt",
            }
            for issue in issues
        )
    response = await client.get(
        f"/api/datasets/{dataset_id}/issues?offset=0&limit=100"
    )
    assert response.status_code == 200
    assert sum(
        item["kind"] == "ignored_file"
        for item in response.json()["items"]
    ) == 3


async def test_job_processed_advances_monotonically_before_completion(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dataset_id, job_id = await create_dataset_and_job(client, app)
    images: list[CollectedFile] = []
    for index in range(4):
        path = tmp_path / f"progress-{index}.jpg"
        make_jpeg(path, (index * 20, 40, 80))
        images.append(collected(path, f"images/{path.name}", "image"))

    from app.services import ingest as ingest_service

    original_prepare = ingest_service.prepare_image
    prepare_order = 0

    async def slow_prepare(*args, **kwargs):
        nonlocal prepare_order
        prepare_order += 1
        # Four workers start together now. Stagger their finishes so the poller
        # deterministically observes at least one committed progress update.
        await asyncio.sleep(0.03 * prepare_order)
        return await original_prepare(*args, **kwargs)

    monkeypatch.setattr(ingest_service, "prepare_image", slow_prepare)
    task = asyncio.create_task(
        ingest_collected(
            app.state.settings,
            app.state.session_factory,
            job_id,
            images,
        )
    )
    observed: list[int] = []
    while not task.done():
        async with app.state.session_factory() as session:
            job = await session.get(UploadJob, job_id)
            assert job is not None
            observed.append(job.image_processed)
        await asyncio.sleep(0.01)
    await task
    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, job_id)
        assert job is not None
        observed.append(job.image_processed)

    assert observed == sorted(observed)
    assert any(0 < value < len(images) for value in observed)
    assert observed[-1] == len(images)
    assert job.image_total == len(images)


async def test_image_derivation_runs_four_at_a_time(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _dataset_id, job_id = await create_dataset_and_job(client, app)
    images: list[CollectedFile] = []
    for index in range(8):
        path = tmp_path / f"parallel-{index}.jpg"
        make_jpeg(path, (index * 20, 40, 80))
        images.append(collected(path, f"images/{path.name}", "image"))

    from app.services import ingest as ingest_service

    original_prepare = ingest_service.prepare_image
    active = 0
    max_active = 0

    async def observed_prepare(*args, **kwargs):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        try:
            await asyncio.sleep(0.02)
            return await original_prepare(*args, **kwargs)
        finally:
            active -= 1

    monkeypatch.setattr(ingest_service, "prepare_image", observed_prepare)
    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        job_id,
        images,
    )

    assert max_active == 4


async def test_ingest_commits_checkpoints_and_resumes_without_duplicates(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
) -> None:
    dataset_id, job_id = await create_dataset_and_job(client, app)
    images: list[CollectedFile] = []
    for index in range(5):
        path = tmp_path / f"checkpoint-{index}.jpg"
        make_jpeg(path, (index * 20, 60, 100))
        images.append(collected(path, f"images/{path.name}", "image"))
    settings = app.state.settings.model_copy(
        update={"ingest_batch_size": 2},
    )
    commit_attempt = 0

    def cancel_during_second_checkpoint() -> None:
        nonlocal commit_attempt
        commit_attempt += 1
        if commit_attempt == 2:
            raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        await ingest_collected(
            settings,
            app.state.session_factory,
            job_id,
            images,
            before_commit=cancel_during_second_checkpoint,
        )

    async with app.state.session_factory() as session:
        partial_job = await session.get(UploadJob, job_id)
        partial_images = (
            await session.scalars(
                select(Image)
                .where(Image.dataset_id == dataset_id)
                .order_by(Image.id)
            )
        ).all()
        assert partial_job is not None
        assert partial_job.ingest_cursor == 2
        assert partial_job.image_total == len(images)
        assert partial_job.image_processed >= partial_job.ingest_cursor
        assert len(partial_images) == 2

    await ingest_collected(
        settings,
        app.state.session_factory,
        job_id,
        images,
    )

    async with app.state.session_factory() as session:
        finished_job = await session.get(UploadJob, job_id)
        stored_images = (
            await session.scalars(
                select(Image)
                .where(Image.dataset_id == dataset_id)
                .order_by(Image.id)
            )
        ).all()
        assert finished_job is not None
        assert finished_job.ingest_cursor == len(images)
        assert finished_job.image_processed == len(images)
        assert finished_job.image_total == len(images)
        assert finished_job.state == "done"
        assert len(stored_images) == len(images)
        assert len({image.rel_path for image in stored_images}) == len(images)


async def test_checkpoint_resume_keeps_collision_suffixes_stable(
    client: httpx.AsyncClient,
    app,
    tmp_path: Path,
) -> None:
    dataset_id, first_job_id = await create_dataset_and_job(client, app)
    original = tmp_path / "original-same.jpg"
    make_jpeg(original, (10, 20, 30))
    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        first_job_id,
        [collected(original, "images/same.jpg", "image")],
    )
    async with app.state.session_factory() as session:
        second_job = UploadJob(
            dataset_id=dataset_id,
            kind="folder",
            state="queued",
            phase="uploading",
            total=0,
            processed=0,
            failed=0,
        )
        session.add(second_job)
        await session.commit()
        second_job_id = second_job.id

    replacement = tmp_path / "replacement-same.jpg"
    later = tmp_path / "z-later.jpg"
    make_jpeg(replacement, (40, 50, 60))
    make_jpeg(later, (70, 80, 90))
    incoming = [
        collected(replacement, "images/same.jpg", "image"),
        collected(later, "images/z-later.jpg", "image"),
    ]
    settings = app.state.settings.model_copy(update={"ingest_batch_size": 1})
    commit_attempt = 0

    def cancel_second_checkpoint() -> None:
        nonlocal commit_attempt
        commit_attempt += 1
        if commit_attempt == 2:
            raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        await ingest_collected(
            settings,
            app.state.session_factory,
            second_job_id,
            incoming,
            before_commit=cancel_second_checkpoint,
        )
    await ingest_collected(
        settings,
        app.state.session_factory,
        second_job_id,
        incoming,
    )

    async with app.state.session_factory() as session:
        stems = list(
            (
                await session.scalars(
                    select(Image.stem)
                    .where(Image.dataset_id == dataset_id)
                    .order_by(Image.stem)
                )
            ).all()
        )
    assert stems == ["same", "same (1)", "z-later"]


@pytest.mark.parametrize("sqlstate", ["55P03", "40P01"], ids=["lock-timeout", "deadlock"])
@pytest.mark.parametrize("failure_stage", ["format-detection", "checkpoint"])
async def test_retryable_ingest_database_failure_preserves_source_and_resumes(
    client, app, monkeypatch, sqlstate, failure_stage,
):
    from app.services import ingest as ingest_service, jobs as jobs_service
    from app.services.uploads import assembled_upload_path, upload_directory
    from tests.test_upload_gc import _completed_image_upload

    created = await client.post("/api/datasets", json={"name": f"test-ingest-retry-{uuid4().hex}"})
    assert created.status_code == 201, created.text
    dataset_id = created.json()["id"]
    upload_id, job_id = await _completed_image_upload(client, dataset_id)
    path = upload_directory(app.state.settings, upload_id)
    original_bytes = (path / "chunks" / "0.part").read_bytes()
    async with app.state.session_factory() as session:
        original_catalog = await session.scalar(select(Dataset.class_catalog_version).where(Dataset.id == dataset_id))

    original_ingest, original_detect = ingest_service.ingest_collected, ingest_service.detect_formats
    attempts = 0

    def raise_database_failure():
        nonlocal attempts
        attempts += 1
        cause = RuntimeError(f"forced retryable SQLSTATE {sqlstate}")
        cause.sqlstate = sqlstate
        raise OperationalError("fixture ingest transaction", {}, cause)

    async def ingest_until_checkpoint(*args, **kwargs):
        return await original_ingest(*args, **{**kwargs, "before_commit": raise_database_failure})

    async def fail_detection(*_args, **_kwargs):
        raise_database_failure()

    if failure_stage == "checkpoint":
        monkeypatch.setattr(ingest_service, "ingest_collected", ingest_until_checkpoint)
    else:
        monkeypatch.setattr(ingest_service, "detect_formats", fail_detection)
    raised = None
    try:
        await run_upload_batch_job(app.state.settings, app.state.session_factory, job_id, [upload_id])
    except OperationalError as error:
        raised = error
    assert attempts == 1
    assert path.is_dir(), "retryable database errors must retain the immutable upload source"
    assert assembled_upload_path(app.state.settings, upload_id).read_bytes() == original_bytes
    assert raised is not None and raised.orig.sqlstate == sqlstate
    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, job_id)
        dataset = await session.get(Dataset, dataset_id)
        upload = await session.get(UploadSession, upload_id)
        assert job.state in {"running", "queued"} and job.failed == 0 and job.ingest_cursor == 0
        assert dataset.status != "failed" and dataset.image_count == 0
        assert dataset.class_catalog_version == original_catalog
        assert upload.state == "complete" and job.upload_ids == [upload_id]
        assert await session.scalar(select(func.count(Image.id)).where(Image.dataset_id == dataset_id)) == 0
        assert await session.scalar(select(func.count(ImportIssue.id)).where(
            ImportIssue.job_id == job_id, ImportIssue.kind == "rejected_file",
        )) == 0

    monkeypatch.setattr(ingest_service, "ingest_collected", original_ingest)
    monkeypatch.setattr(ingest_service, "detect_formats", original_detect)
    enqueued = []
    monkeypatch.setattr(jobs_service, "enqueue_upload_batch_job",
                        lambda _app, target_job, upload_ids: enqueued.append((target_job, list(upload_ids))))
    recovered = await jobs_service.recover_upload_jobs(app)
    assert job_id in recovered and (job_id, [upload_id]) in enqueued
    await run_upload_batch_job(app.state.settings, app.state.session_factory, job_id, [upload_id])
    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, job_id)
        dataset = await session.get(Dataset, dataset_id)
        images = (await session.scalars(select(Image).where(Image.dataset_id == dataset_id))).all()
        assert job.state == "done" and job.failed == 0 and job.ingest_cursor == 1
        assert dataset.status == "ready" and dataset.image_count == 1
        assert len(images) == 1
        assert contained_storage_path(app.state.settings.storage_dir, images[0].file_path).read_bytes() == original_bytes
    assert not path.exists(), "successful retry reclaims the temporary upload only after ingestion"


@pytest.mark.parametrize("sqlstate", ["55P03", "40P01"], ids=["lock-timeout", "deadlock"])
@pytest.mark.parametrize("exhaust_retries", [False, True], ids=["retry-to-done", "retry-limit"])
async def test_enqueued_upload_retries_lock_failures_and_releases_mutation_guards(
    client, app, monkeypatch, sqlstate, exhaust_retries,
):
    from app.services import ingest as ingest_service, jobs as jobs_service
    from app.services.uploads import assembled_upload_path, upload_directory
    from tests.test_annotation_version import _finish_tasks
    from tests.test_dataset_merge import create_ready_dataset
    from tests.test_upload_gc import _completed_image_upload

    project = await client.post("/api/projects", json={
        "name": f"test-enqueued-retry-project-{uuid4().hex}",
        "classes": [{"name": "person", "color": "#123456"}, {"name": "vehicle", "color": "#654321"}],
    })
    assert project.status_code == 201, project.text
    project_id = project.json()["id"]
    dataset_ids = [await create_ready_dataset(
        client, app, project_id=project_id, suffix=f"retry-{index}",
        classes={0: "person", 1: "vehicle"}, annotation_class_id=0,
        content=f"existing-{index}".encode(),
    ) for index in range(2)]
    dataset_id = dataset_ids[0]
    upload_id, job_id = await _completed_image_upload(client, dataset_id)
    path = upload_directory(app.state.settings, upload_id)
    original_bytes = (path / "chunks" / "0.part").read_bytes()
    real_ingest, real_run = ingest_service.ingest_collected, ingest_service.run_upload_batch_job
    attempts = 0
    preserved_failures = []

    def at_checkpoint():
        nonlocal attempts
        attempts += 1
        if exhaust_retries or attempts == 1:
            cause = RuntimeError(f"forced checkpoint SQLSTATE {sqlstate}")
            cause.sqlstate = sqlstate
            raise OperationalError("fixture durable upload checkpoint", {}, cause)

    async def ingest_with_checkpoint(*args, **kwargs):
        return await real_ingest(*args, **{**kwargs, "before_commit": at_checkpoint})

    async def observe_run_failure(*args, **kwargs):
        try:
            return await real_run(*args, **kwargs)
        except OperationalError:
            async with app.state.session_factory() as session:
                job = await session.get(UploadJob, job_id)
                dataset = await session.get(Dataset, dataset_id)
                images = await session.scalar(select(func.count(Image.id)).where(Image.dataset_id == dataset_id))
                preserved_failures.append((job.state, job.failed, job.ingest_cursor, dataset.image_count, images,
                                           assembled_upload_path(app.state.settings, upload_id).read_bytes()))
            raise

    monkeypatch.setattr(ingest_service, "ingest_collected", ingest_with_checkpoint)
    monkeypatch.setattr(ingest_service, "run_upload_batch_job", observe_run_failure)
    # Exercise the actual dispatcher, including its duplicate-task protection.
    jobs_service.enqueue_upload_batch_job(app, job_id, [upload_id])
    jobs_service.enqueue_upload_batch_job(app, job_id, [upload_id])

    async def await_terminal_job():
        while True:
            tasks = list(app.state.job_tasks)
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            # Done callbacks may create the next task after the old task exits.
            await asyncio.sleep(0)
            async with app.state.session_factory() as session:
                job = await session.get(UploadJob, job_id)
                if job.state in ("done", "failed") and not app.state.job_tasks:
                    return job.state

    try:
        terminal = await asyncio.wait_for(await_terminal_job(), timeout=10)
    finally:
        await _finish_tasks(list(app.state.job_tasks))
    assert attempts == (4 if exhaust_retries else 2)
    assert len(preserved_failures) == (4 if exhaust_retries else 1)
    queued = ("queued", 0, 0, 1, 1, original_bytes)
    expected_failures = ([queued] * 3 + [("failed", 1, 0, 1, 1, original_bytes)]
                         if exhaust_retries else [queued])
    assert preserved_failures == expected_failures
    assert terminal == ("failed" if exhaust_retries else "done")
    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, job_id)
        dataset = await session.get(Dataset, dataset_id)
        issues = list(await session.scalars(select(ImportIssue).where(ImportIssue.job_id == job_id)))
        retries = [issue for issue in issues if issue.kind == "upload_lock_retry"]
        failures = [issue for issue in issues if issue.kind == "rejected_file"]
        assert len(retries) == (3 if exhaust_retries else 1)
        assert len(failures) == int(exhaust_retries)
        assert all(issue.detail for issue in issues)
        assert job.upload_ids == [upload_id]
        assert job.failed == int(exhaust_retries)
        assert job.ingest_cursor == (0 if exhaust_retries else 1)
        assert dataset.status == "ready" and dataset.image_count == (1 if exhaust_retries else 2)
        images = list(await session.scalars(select(Image).where(Image.dataset_id == dataset_id)))
        assert len(images) == dataset.image_count
        if exhaust_retries:
            assert assembled_upload_path(app.state.settings, upload_id).read_bytes() == original_bytes
        else:
            assert not path.exists()
            uploaded = [image for image in images if image.filename == "source.jpg"]
            assert len(uploaded) == 1
            assert contained_storage_path(app.state.settings.storage_dir, uploaded[0].file_path).read_bytes() == original_bytes

    issue_response = await client.get(f"/api/datasets/{dataset_id}/issues?offset=0&limit=100")
    assert issue_response.status_code == 200, issue_response.text
    assert sum(item["kind"] == "upload_lock_retry" for item in issue_response.json()["items"]) == (
        3 if exhaust_retries else 1
    )

    # Neither a successful retry nor an exhausted retry may leave the durable
    # active-job guard stuck, even though a failed attempt retains its input.
    detail = await client.get(f"/api/projects/{project_id}")
    assert detail.status_code == 200, detail.text
    reordered = await client.put(f"/api/projects/{project_id}/classes", json={
        "expected_updated_at": detail.json()["updated_at"],
        "classes": [{"class_id": 1, "name": "vehicle", "color": "#654321"},
                    {"class_id": 0, "name": "person", "color": "#123456"}],
    })
    assert reordered.status_code == 200, reordered.text
    merged = await client.post("/api/datasets/merge", json={
        "name": f"test-enqueued-retry-merge-{uuid4().hex}", "dataset_ids": dataset_ids,
    })
    assert merged.status_code == 201, merged.text
    if exhaust_retries:
        assert assembled_upload_path(app.state.settings, upload_id).read_bytes() == original_bytes


async def test_yolo_batches_preserve_label_order_and_unknown_class_issues(tmp_path, monkeypatch):
    from app.services import ingest
    from app.services.preparation import shutdown_preparation

    labels = {}
    for index in range(5):
        path = tmp_path / f"batch-{index}.txt"
        path.write_text(f"{index} 0.5 0.5 0.2 0.4\n", encoding="utf-8")
        labels[("train", path.stem)] = collected(path, f"labels/{path.name}", "label", "train")

    monkeypatch.setattr(ingest, "YOLO_PARSE_BATCH_SIZE", 2)
    try:
        results = await ingest._parse_yolo_files(labels, frozenset(range(4)), "bbox", True)
    finally:
        await shutdown_preparation()

    assert list(results) == list(labels)
    assert [box.class_id for result in results.values() for box in result.boxes] == [0, 1, 2, 3]
    assert [(issue.kind, issue.path) for result in results.values() for issue in result.issues] == [
        ("broken_label", "labels/batch-4.txt"),
    ]


async def test_ingest_rechecks_class_membership_after_parsing(client, app, tmp_path, monkeypatch):
    from app.services import ingest

    dataset_id, job_id = await create_dataset_and_job(client, app)
    classes = tmp_path / "classes.txt"
    classes.write_text("person\n", encoding="utf-8")
    image = tmp_path / "a.jpg"
    make_jpeg(image, (255, 0, 0))
    label = tmp_path / "a.txt"
    label.write_text("9 0.5 0.5 0.2 0.4\n", encoding="utf-8")

    async def stale_catalog(*args):
        return frozenset({0, 9})

    monkeypatch.setattr(ingest, "_known_yolo_ids", stale_catalog)
    await ingest_collected(
        app.state.settings, app.state.session_factory, job_id, [
            collected(classes, classes.name, "classfile"),
            collected(image, image.name, "image"),
            collected(label, label.name, "label"),
        ],
    )
    async with app.state.session_factory() as session:
        assert await session.scalar(select(Image.box_count).where(Image.dataset_id == dataset_id)) == 0
        assert await session.scalar(select(ImportIssue.path).where(
            ImportIssue.job_id == job_id, ImportIssue.kind == "broken_label",
        )) == label.name


async def test_assembly_batches_isolate_multi_chunk_files_and_keep_order(monkeypatch):
    from app.services import ingest
    from app.services.uploads import UploadSource

    monkeypatch.setattr(ingest, "ASSEMBLY_BATCH_SIZE", 2)
    uploads = [
        UploadSource(index, f"file-{index}", "file", size, 4)
        for index, size in enumerate([0, 4, 3, 12, 5, 1])
    ]
    assert [[row.id for row in batch] for batch in ingest._assembly_batches(uploads)] == [
        [0, 1], [2], [3], [4], [5],
    ]


async def test_upload_replans_after_concurrent_dataset_change_without_duplicate_writes(
    client, app, tmp_path, monkeypatch,
):
    from app.services import ingest

    dataset_id, job_id = await create_dataset_and_job(client, app)
    source = tmp_path / "frame.jpg"
    make_jpeg(source, (0, 0, 255))
    lock_plan = ingest._lock_upload_plan
    attempts = 0

    async def change_plan(session, project, *args):
        nonlocal attempts
        attempts += 1
        assert not session.in_transaction()
        if attempts == 1:
            async with app.state.session_factory() as other:
                await other.execute(select(Project.id).where(
                    Project.id == project.id,
                ).with_for_update(nowait=True))
                dataset = await other.scalar(select(Dataset).where(
                    Dataset.id == dataset_id,
                ).with_for_update(nowait=True))
                dataset.name = f"test-ingest-renamed-{uuid4().hex}"
                await other.commit()
        await lock_plan(session, project, *args)

    monkeypatch.setattr(ingest, "_lock_upload_plan", change_plan)
    await ingest_collected(
        app.state.settings, app.state.session_factory, job_id,
        [collected(source, source.name, "image")],
    )
    assert attempts == 2
    async with app.state.session_factory() as session:
        assert await session.scalar(select(func.count(Image.id)).where(Image.dataset_id == dataset_id)) == 1
        job = await session.get(UploadJob, job_id)
        assert job.state == "done" and job.ingest_cursor == 1


async def test_image_only_checkpoint_keeps_a_concurrent_annotation_delta(
    client, app, tmp_path, monkeypatch,
):
    from app.services import ingest

    dataset_id, job_id = await create_dataset_and_job(client, app, status="ready")
    source = tmp_path / "before.jpg"
    make_jpeg(source, (0, 0, 255))
    await ingest_collected(app.state.settings, app.state.session_factory, job_id, [
        collected(source, source.name, "image"),
    ])
    async with app.state.session_factory() as session:
        job = UploadJob(dataset_id=dataset_id, kind="file", state="queued", phase="uploading")
        session.add(job)
        await session.commit()
        next_job_id = job.id

    apply_counts = ingest._apply_chunk_counts

    async def concurrent_edit(session, part_id, **deltas):
        async with app.state.session_factory() as other:
            dataset = await other.scalar(select(Dataset).where(
                Dataset.id == part_id,
            ).with_for_update(key_share=True, nowait=True))
            image = await other.scalar(select(Image).where(Image.dataset_id == part_id))
            other.add(Annotation(image_id=image.id, class_id=0, cx=.5, cy=.5, w=.2, h=.2))
            image.box_count += 1
            image.version += 1
            dataset.annotation_count += 1
            await other.commit()
        await apply_counts(session, part_id, **deltas)

    monkeypatch.setattr(ingest, "_apply_chunk_counts", concurrent_edit)
    await ingest_collected(app.state.settings, app.state.session_factory, next_job_id, [
        collected(source, "after.jpg", "image"),
    ])
    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        assert (dataset.image_count, dataset.annotation_count) == (2, 1)

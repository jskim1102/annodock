from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from PIL import Image as PillowImage
from sqlalchemy import func, select

from app.models import (
    Annotation,
    Dataset,
    DatasetClass,
    Image,
    ImportIssue,
    ProjectClass,
    UploadJob,
)
from app.routers.jobs import ClassResolutionPlanResponse
from app.services.class_resolution import (
    build_class_resolution_plan,
    carried_resolutions,
    polygon_action,
    polygon_sample_objects,
    validate_class_resolutions,
)
from app.services.collect import CollectedFile
from app.services.ingest import (
    ClassResolutionRequired,
    ingest_collected,
    run_upload_batch_job,
)
from app.services.uploads import upload_directory


pytestmark = pytest.mark.asyncio


def _name(label: str) -> str:
    return f"test-class-resolution-{label}-{uuid4().hex}"


def _collected(path: Path, rel_path: str, kind: str) -> CollectedFile:
    return CollectedFile(
        rel_path=rel_path,
        abs_path=path,
        kind=kind,  # type: ignore[arg-type]
        split="train",
    )


async def _project_dataset_job(
    client: httpx.AsyncClient,
    app,
    *,
    sibling: bool = False,
    upload_draft: bool = False,
    names: tuple[str, ...] = ("person", "forklift"),
) -> tuple[int, int, int, int | None]:
    project = await client.post(
        "/api/projects",
        json={
            "name": _name("project"),
            "classes": [{"name": name, "color": "#EF4444"} for name in names],
        },
    )
    assert project.status_code == 201
    project_id = project.json()["id"]
    dataset = await client.post(
        "/api/datasets",
        json={
            "name": _name("dataset"),
            "project_id": project_id,
            "upload_draft": upload_draft,
            "await_commit": upload_draft,
        },
    )
    assert dataset.status_code == 201
    sibling_id: int | None = None
    if sibling:
        sibling_response = await client.post(
            "/api/datasets",
            json={"name": _name("sibling"), "project_id": project_id},
        )
        assert sibling_response.status_code == 201
        sibling_id = sibling_response.json()["id"]

    async with app.state.session_factory() as session:
        job = UploadJob(
            dataset_id=dataset.json()["id"],
            kind="folder",
            state="queued",
            phase="uploading",
            total=0,
            processed=0,
            failed=0,
            upload_ids=[],
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        job_id = job.id
    return project_id, dataset.json()["id"], job_id, sibling_id


def _incoming_files(tmp_path: Path) -> list[CollectedFile]:
    names = tmp_path / "obj.names"
    names.write_text("person\norklift\n", encoding="utf-8")
    image = tmp_path / "worker.jpg"
    PillowImage.new("RGB", (32, 24), (40, 80, 120)).save(image, "JPEG")
    label = tmp_path / "worker.txt"
    label.write_text("1 0.5 0.5 0.2 0.2\n", encoding="utf-8")
    return [
        _collected(names, "obj.names", "classfile"),
        _collected(image, "images/train/worker.jpg", "image"),
        _collected(label, "labels/train/worker.txt", "label"),
    ]


async def _pause_for_resolution(app, job_id: int, files: list[CollectedFile]):
    with pytest.raises(ClassResolutionRequired):
        await ingest_collected(
            app.state.settings,
            app.state.session_factory,
            job_id,
            files,
            require_class_resolution=True,
        )
    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, job_id)
        assert job is not None
        assert job.state == "awaiting_class_resolution"
        assert job.phase == "awaiting_class_resolution"
        assert job.class_resolution_plan is not None
        return job.class_resolution_plan


@pytest.mark.parametrize(
    ("polygon_counts", "legacy_revision"),
    [
        (None, "c1bc749cdc711e2e00f09d46d0b6e61f9fa356315b571b58c40d7e91bb51a783"),
        ({"a.txt": 2}, "2ff363f3c65c5187da24b6e727cddafcf8fc079b81b906eba042f5ccc6753958"),
    ],
)
async def test_plan_lists_all_classes_and_versions_revision(
    polygon_counts, legacy_revision,
) -> None:
    plan = build_class_resolution_plan(
        dataset_id=1,
        project_id=1,
        project_classes={2: "upper_body", 0: "person", 1: "full_body"},
        uploaded_classes={1: "1", 0: "0"},
        class_sources={0: "obj.names", 1: "obj.names"},
        polygon_counts=polygon_counts,
    )

    assert plan["version"] == 2
    assert plan["revision"] != legacy_revision
    assert plan["mappings"] == [
        {"key": f"upload:{key}", "uploaded_class_id": key, "uploaded_name": str(key),
         "source_path": "obj.names", "default": {"action": "map", "project_class_id": key}}
        for key in (0, 1)
    ]
    assert len(plan["conflicts"]) == 2
    assert plan["project_classes"] == [
        {"class_id": 0, "name": "person"},
        {"class_id": 1, "name": "full_body"},
        {"class_id": 2, "name": "upper_body"},
    ]
    assert plan["uploaded_classes"] == [
        {"class_id": 0, "name": "0"},
        {"class_id": 1, "name": "1"},
    ]


async def test_job_response_accepts_legacy_plan_without_class_lists() -> None:
    plan = {"revision": "0" * 64, "conflicts": []}
    response = ClassResolutionPlanResponse.model_validate(plan)
    assert response.model_dump(exclude_none=True) == plan


def _map(source, target):
    return {"key": f"upload:{source}", "action": "map", "project_class_id": target}


async def test_mapping_defaults_prefer_name_then_id_then_add() -> None:
    plan = build_class_resolution_plan(
        dataset_id=1, project_id=1, project_classes={0: "person", 1: "forklift"},
        uploaded_classes={0: "forklift", 1: "car", 7: "bus"},
        class_sources={0: "a", 1: "b", 7: "c"},
    )
    assert [row["default"] for row in plan["mappings"]] == [
        {"action": "map", "project_class_id": 1},
        {"action": "map", "project_class_id": 1},
        {"action": "add"},
    ]
    assert validate_class_resolutions(plan, [
        {"key": "upload:7", "action": "add"},
        {"key": "upload:1", "action": "add"},
        {"key": "upload:0", "action": "add"},
    ]) == {0: 1, 1: 2, 7: 3}


async def test_project_name_choice_pauses_before_writes_and_resumes(
    client,
    app,
    tmp_path: Path,
) -> None:
    project_id, dataset_id, job_id, _ = await _project_dataset_job(client, app)
    files = _incoming_files(tmp_path)

    plan = await _pause_for_resolution(app, job_id, files)

    assert plan["conflicts"] == [
        {
            "key": "class:1",
            "class_id": 1,
            "source_path": "obj.names",
            "project_name": "forklift",
            "uploaded_name": "orklift",
        }
    ]
    async with app.state.session_factory() as session:
        assert await session.scalar(
            select(func.count(Image.id)).where(Image.dataset_id == dataset_id)
        ) == 0
        assert await session.scalar(
            select(func.count(ImportIssue.id)).where(ImportIssue.job_id == job_id)
        ) == 0

    accepted = await client.post(
        f"/api/jobs/{job_id}/class-resolution",
        json={
            "revision": plan["revision"],
            "resolutions": [
                _map(0, 0), _map(1, 1),
            ],
        },
    )
    assert accepted.status_code == 202
    assert accepted.json() == {"job_id": job_id}

    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        job_id,
        files,
        require_class_resolution=True,
    )

    async with app.state.session_factory() as session:
        project_class = await session.get(ProjectClass, (project_id, 1))
        dataset_class = await session.get(DatasetClass, (dataset_id, 1))
        annotation = await session.scalar(
            select(Annotation)
            .join(Image, Image.id == Annotation.image_id)
            .where(Image.dataset_id == dataset_id)
        )
        job = await session.get(UploadJob, job_id)
        assert project_class is not None and project_class.name == "forklift"
        assert dataset_class is not None and dataset_class.name == "forklift"
        assert annotation is not None and annotation.class_id == 1
        assert job is not None and job.state == "done"
        assert job.class_resolution_plan is None
        assert job.class_resolutions is None
        assert await session.scalar(
            select(func.count(ImportIssue.id)).where(
                ImportIssue.job_id == job_id,
                ImportIssue.kind == "class_conflict",
            )
        ) == 0


def _two_classes(tmp_path: Path, fmt: str) -> list[CollectedFile]:
    image = tmp_path / "frame.jpg"
    PillowImage.new("RGB", (100, 50)).save(image)
    if fmt == "yolo":
        label = image.with_suffix(".txt")
        label.write_text("0 .2 .5 .2 .4\n1 .8 .5 .2 .4\n")
    elif fmt == "coco":
        label = image.with_suffix(".json")
        label.write_text(json.dumps({
            "images": [{"id": 1, "file_name": image.name, "width": 100, "height": 50}],
            "categories": [{"id": 10, "name": "0"}, {"id": 20, "name": "1"}],
            "annotations": [
                {"id": 1, "image_id": 1, "category_id": 10, "bbox": [10, 15, 20, 20]},
                {"id": 2, "image_id": 1, "category_id": 20, "bbox": [70, 15, 20, 20]},
            ],
        }))
    elif fmt == "labelme":
        label = image.with_suffix(".json")
        label.write_text(json.dumps({
            "imagePath": image.name, "imageWidth": 100, "imageHeight": 50,
            "shapes": [{"label": str(i), "shape_type": "rectangle", "points": [[x, 15], [x + 20, 35]]}
                       for i, x in enumerate([10, 70])],
        }))
    else:
        label = image.with_suffix(".xml")
        objects = "".join(
            f"<object><name>{i}</name><bndbox><xmin>{x}</xmin><xmax>{x + 20}</xmax>"
            "<ymin>15</ymin><ymax>35</ymax></bndbox></object>" for i, x in enumerate([10, 70])
        )
        label.write_text(f"<annotation><filename>{image.name}</filename>{objects}</annotation>")
    return [_collected(image, image.name, "image"), _collected(label, label.name, "label" if fmt == "yolo" else "other")]


@pytest.mark.parametrize("fmt,choices,expected", [
    *((fmt, [{"key": "upload:0", "action": "drop"}, _map(1, 0)], [(0, .8)])
      for fmt in ("yolo", "coco", "voc", "labelme")),
    ("yolo", [_map(0, 2), _map(1, 2)], [(2, .2), (2, .8)]),
    ("yolo", [_map(0, 0), {"key": "upload:1", "action": "add"}], [(0, .2), (3, .8)]),
    ("yolo", [{"key": "upload:0", "action": "drop"}, {"key": "upload:1", "action": "drop"}], []),
])
async def test_mapping_saved_labels_and_catalog(client, app, tmp_path, fmt, choices, expected):
    names = ("person", "full_body", "upper_body")
    pid, did, jid, _ = await _project_dataset_job(client, app, names=names)
    files = _two_classes(tmp_path, fmt)
    plan = await _pause_for_resolution(app, jid, files)
    assert [row["uploaded_name"] for row in plan["mappings"]] == ["0", "1"]
    accepted = await client.post(f"/api/jobs/{jid}/class-resolution", json={
        "revision": plan["revision"], "resolutions": choices,
    })
    assert accepted.status_code == 202, accepted.text
    await _resume(app, jid, files)
    async with app.state.session_factory() as session:
        assert (await session.get(UploadJob, jid)).state == "done"
        dataset = await session.get(Dataset, did)
        assert (dataset.image_count, dataset.annotation_count) == (1, len(expected))
        image = (await session.scalars(select(Image).where(Image.dataset_id == did))).one()
        assert image.box_count == len(expected)
        annotations = list(await session.scalars(
            select(Annotation).where(Annotation.image_id == image.id).order_by(Annotation.cx)
        ))
        assert [a.class_id for a in annotations] == [key for key, _ in expected]
        assert [a.cx for a in annotations] == pytest.approx([x for _, x in expected])
        if not expected:
            assert image.has_label_source and image.label_status == "labeled"
            assert await session.scalar(select(ImportIssue.kind).where(ImportIssue.job_id == jid)) == "empty_label"
        catalog = dict((await session.execute(select(ProjectClass.class_id, ProjectClass.name)
                                               .where(ProjectClass.project_id == pid))).all())
        assert catalog == dict(enumerate((*names, "1") if choices[1]["action"] == "add" else names))
        classes = dict((await session.execute(select(DatasetClass.class_id, DatasetClass.name)
                                               .where(DatasetClass.dataset_id == did))).all())
        assert classes == catalog
        assert dataset.class_count == len(classes)


async def test_add_rolls_back_with_the_ingest(
    client,
    app,
    tmp_path: Path,
) -> None:
    project_id, dataset_id, job_id, sibling_id = await _project_dataset_job(
        client,
        app,
        sibling=True,
    )
    assert sibling_id is not None
    files = _incoming_files(tmp_path)
    plan = await _pause_for_resolution(app, job_id, files)
    accepted = await client.post(
        f"/api/jobs/{job_id}/class-resolution",
        json={
            "revision": plan["revision"],
            "resolutions": [
                _map(0, 0), {"key": "upload:1", "action": "add"},
            ],
        },
    )
    assert accepted.status_code == 202

    def fail_before_commit() -> None:
        raise RuntimeError("rollback class resolution")

    with pytest.raises(RuntimeError, match="rollback class resolution"):
        await ingest_collected(
            app.state.settings,
            app.state.session_factory,
            job_id,
            files,
            require_class_resolution=True,
            before_commit=fail_before_commit,
        )

    async with app.state.session_factory() as session:
        project_class = await session.get(ProjectClass, (project_id, 1))
        target_class = await session.get(DatasetClass, (dataset_id, 1))
        sibling_class = await session.get(DatasetClass, (sibling_id, 1))
        assert project_class is not None and project_class.name == "forklift"
        assert target_class is not None and target_class.name == "forklift"
        assert await session.get(ProjectClass, (project_id, 2)) is None
        assert sibling_class is not None and sibling_class.name == "forklift"
        assert await session.scalar(
            select(func.count(Image.id)).where(Image.dataset_id == dataset_id)
        ) == 0


async def test_resolution_rejects_missing_choices_and_stale_revision(
    client,
    app,
    tmp_path: Path,
) -> None:
    _, _, job_id, _ = await _project_dataset_job(client, app)
    plan = await _pause_for_resolution(app, job_id, _incoming_files(tmp_path))

    for invalid in [
        [], [_map(0, 0)], [_map(0, 0), _map(1, 99)], [_map(0, 0), _map(2, 1)],
        [_map(0, 0), _map(1, 1), _map(1, 0)], [_map(0, 0), _map(1, False)],
        [_map(0, 0), {"key": "upload:1", "action": "map"}],
        [_map(0, 0), {"key": "upload:1", "action": "drop", "project_class_id": 0}],
        [_map(0, 0), {"key": "upload:1", "action": "use_upload"}],
    ]:
        response = await client.post(f"/api/jobs/{job_id}/class-resolution",
                                     json={"revision": plan["revision"], "resolutions": invalid})
        assert response.status_code == 422, response.text
    stale = await client.post(
        f"/api/jobs/{job_id}/class-resolution",
        json={
            "revision": "0" * 64,
            "resolutions": [
                _map(0, 0), _map(1, 1),
            ],
        },
    )

    assert stale.status_code == 409
    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, job_id)
        assert job is not None
        assert job.state == "awaiting_class_resolution"
        assert job.class_resolutions is None


@pytest.mark.parametrize("after_post", [False, True])
async def test_changed_project_requires_new_answer(client, app, tmp_path, after_post):
    project_id, _, job_id, _ = await _project_dataset_job(client, app)
    files = _incoming_files(tmp_path)
    plan = await _pause_for_resolution(app, job_id, files)
    url = f"/api/jobs/{job_id}/class-resolution"
    body = {"revision": plan["revision"], "resolutions": [_map(0, 0), _map(1, 0)]}
    if after_post:
        assert (await client.post(url, json=body)).status_code == 202
    async with app.state.session_factory() as session:
        (await session.get(ProjectClass, (project_id, 0))).name = "worker"
        await session.commit()
    if after_post:
        await _pause_for_resolution(app, job_id, files)
    else:
        assert (await client.post(url, json=body)).status_code == 409
    waiting = (await client.get(f"/api/jobs/{job_id}")).json()
    updated = waiting["class_resolution"]
    assert waiting["state"] == "awaiting_class_resolution"
    assert updated["revision"] != plan["revision"]
    assert updated["project_classes"][0]["name"] == "worker"
    assert (await client.post(url, json={**body, "revision": updated["revision"]})).status_code == 202
    await _resume(app, job_id, files)


@pytest.mark.parametrize("old_action", [None, "use_project", "use_upload"])
async def test_legacy_plan_or_answer_replans_before_writing(client, app, tmp_path, old_action):
    pid, did, jid, _ = await _project_dataset_job(client, app)
    files = _incoming_files(tmp_path)
    plan = await _pause_for_resolution(app, jid, files)
    legacy = {"revision": "a" * 64, "conflicts": plan["conflicts"]}
    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, jid)
        job.class_resolution_plan = legacy
        if old_action:
            job.state = "queued"
            job.class_resolutions = [{"key": "class:1", "action": old_action}]
        await session.commit()
    url = f"/api/jobs/{jid}"
    if not old_action:
        assert (await client.get(url)).json()["class_resolution"] == legacy
        response = await client.post(f"{url}/class-resolution", json={"revision": legacy["revision"], "resolutions": []})
        assert response.status_code == 202, response.text
    refreshed = await _pause_for_resolution(app, jid, files)
    assert refreshed == plan
    async with app.state.session_factory() as session:
        assert (await session.get(ProjectClass, (pid, 1))).name == "forklift"
        assert (await session.get(Dataset, did)).image_count == 0
        assert (await session.get(UploadJob, jid)).class_resolutions is None


async def test_same_name_at_another_id_remaps_without_a_prompt(
    client,
    app,
    tmp_path: Path,
) -> None:
    _, dataset_id, job_id, _ = await _project_dataset_job(client, app)
    names = tmp_path / "classes.txt"
    names.write_text("forklift\n", encoding="utf-8")
    image = tmp_path / "forklift.jpg"
    PillowImage.new("RGB", (32, 24), (40, 80, 120)).save(image, "JPEG")
    label = tmp_path / "forklift.txt"
    label.write_text("0 0.5 0.5 0.2 0.2\n", encoding="utf-8")

    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        job_id,
        [
            _collected(names, "classes.txt", "classfile"),
            _collected(image, "images/train/forklift.jpg", "image"),
            _collected(label, "labels/train/forklift.txt", "label"),
        ],
        require_class_resolution=True,
    )

    async with app.state.session_factory() as session:
        annotation = await session.scalar(
            select(Annotation)
            .join(Image, Image.id == Annotation.image_id)
            .where(Image.dataset_id == dataset_id)
        )
        job = await session.get(UploadJob, job_id)
        assert annotation is not None and annotation.class_id == 1
        assert job is not None and job.state == "done"
        assert job.class_resolution_plan is None


async def test_zip_pause_preserves_input_and_resume_reextracts(
    client,
    app,
) -> None:
    project = await client.post(
        "/api/projects",
        json={
            "name": _name("zip-project"),
            "classes": [
                {"name": "person", "color": "#EF4444"},
                {"name": "forklift", "color": "#F59E0B"},
            ],
        },
    )
    dataset = await client.post(
        "/api/datasets",
        json={
            "name": _name("zip-dataset"),
            "project_id": project.json()["id"],
        },
    )
    image_bytes = io.BytesIO()
    PillowImage.new("RGB", (32, 24), (40, 80, 120)).save(
        image_bytes,
        "JPEG",
    )
    archive_bytes = io.BytesIO()
    with zipfile.ZipFile(archive_bytes, "w", zipfile.ZIP_STORED) as archive:
        archive.writestr("obj.names", "person\norklift\n")
        archive.writestr("images/train/worker.jpg", image_bytes.getvalue())
        archive.writestr(
            "labels/train/worker.txt",
            "1 0.5 0.5 0.2 0.2\n",
        )
    payload = archive_bytes.getvalue()
    created = await client.post(
        f"/api/datasets/{dataset.json()['id']}/uploads",
        json={
            "filename": "incoming.zip",
            "size": len(payload),
            "chunk_size": len(payload),
            "kind": "zip",
            "expected_extracted_size": len(payload),
        },
    )
    upload_id = created.json()["upload_id"]
    assert (
        await client.put(
            f"/api/uploads/{upload_id}/chunks/0",
            content=payload,
        )
    ).status_code == 204
    completed = await client.post(
        f"/api/datasets/{dataset.json()['id']}/upload-batches/complete",
        json={"upload_ids": [upload_id]},
    )
    job_id = completed.json()["job_id"]

    await run_upload_batch_job(
        app.state.settings,
        app.state.session_factory,
        job_id,
        [upload_id],
    )

    waiting = await client.get(f"/api/jobs/{job_id}")
    assert waiting.status_code == 200
    assert waiting.json()["state"] == "awaiting_class_resolution"
    plan = waiting.json()["class_resolution"]
    assert plan["project_classes"] == [
        {"class_id": 0, "name": "person"},
        {"class_id": 1, "name": "forklift"},
    ]
    assert plan["uploaded_classes"] == [
        {"class_id": 0, "name": "person"},
        {"class_id": 1, "name": "orklift"},
    ]
    upload_root = upload_directory(app.state.settings, upload_id)
    assert (upload_root / "source").is_file()
    assert not (upload_root / "chunks").exists()
    assert (upload_root / "extracted").is_dir()
    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, job_id)
        assert job is not None and job.upload_ids == [upload_id]

    accepted = await client.post(
        f"/api/jobs/{job_id}/class-resolution",
        json={
            "revision": plan["revision"],
            "resolutions": [
                _map(0, 0), _map(1, 1),
            ],
        },
    )
    assert accepted.status_code == 202
    await run_upload_batch_job(
        app.state.settings,
        app.state.session_factory,
        job_id,
        [upload_id],
    )

    finished = await client.get(f"/api/jobs/{job_id}")
    assert finished.json()["state"] == "done"
    assert "class_resolution" not in finished.json()
    assert not upload_root.exists()


async def test_resolved_upload_draft_stays_hidden_until_commit(
    client,
    app,
    tmp_path: Path,
) -> None:
    project_id, dataset_id, job_id, _ = await _project_dataset_job(
        client,
        app,
        upload_draft=True,
    )
    files = _incoming_files(tmp_path)
    (tmp_path / "obj.names").write_text("person\norklift\nunused\n")

    plan = await _pause_for_resolution(app, job_id, files)
    waiting = (await client.get(f"/api/jobs/{job_id}")).json()
    assert waiting["class_resolution"] == plan

    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        assert dataset is not None
        assert dataset.is_placeholder is True
        assert dataset.image_count == 0
    project_before = await client.get(f"/api/projects/{project_id}")
    assert project_before.status_code == 200
    assert all(
        row["id"] != dataset_id
        for row in project_before.json()["datasets"]
    )

    accepted = await client.post(
        f"/api/jobs/{job_id}/class-resolution",
        json={
            "revision": plan["revision"],
            "resolutions": [
                {"key": f"upload:{key}", "action": "add"} for key in (0, 1, 2)
            ],
        },
    )
    assert accepted.status_code == 202
    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        job_id,
        files,
        require_class_resolution=True,
    )

    async with app.state.session_factory() as session:
        dataset = await session.get(Dataset, dataset_id)
        assert dataset is not None
        assert dataset.is_placeholder is True
        assert dataset.status == "ready"
        assert dataset.image_count == 1
        job = await session.get(UploadJob, job_id)
        assert job.state == "done" and job.class_resolution_plan is None and job.class_resolutions is None
        assert dataset.class_count == 4
    assert (await client.get(f"/api/datasets/{dataset_id}")).status_code == 404
    assert (await client.post("/api/datasets/upload-commit", json={"dataset_ids": [dataset_id]})).status_code == 200
    project_after = await client.get(f"/api/projects/{project_id}")
    assert project_after.status_code == 200
    assert [row["name"] for row in project_after.json()["classes"]] == ["person", "forklift", "orklift", "unused"]
    assert (await client.get(f"/api/datasets/{dataset_id}/classes")).json()["classes"] == [
        {"class_id": row["class_id"], "name": row["name"]} for row in project_after.json()["classes"]
    ]
    assert any(
        row["id"] == dataset_id
        for row in project_after.json()["datasets"]
    )


# ── 박스 프로젝트에 올라온 다각형을 박스로 바꿀지 묻기 (2026-12-07 사용자) ──

def _polygon_files(tmp_path: Path, *, class_names: str | None) -> list[CollectedFile]:
    image = tmp_path / "worker.jpg"
    PillowImage.new("RGB", (32, 24), (40, 80, 120)).save(image, "JPEG")
    label = tmp_path / "worker.txt"
    label.write_text("1 0.1 0.1 0.9 0.2 0.4 0.8\n", encoding="utf-8")
    files = [
        _collected(image, "images/train/worker.jpg", "image"),
        _collected(label, "labels/train/worker.txt", "label"),
    ]
    if class_names is not None:
        names = tmp_path / "obj.names"
        names.write_text(class_names, encoding="utf-8")
        files.insert(0, _collected(names, "obj.names", "classfile"))
    return files


async def _resume(app, job_id: int, files: list[CollectedFile]) -> None:
    await ingest_collected(
        app.state.settings,
        app.state.session_factory,
        job_id,
        files,
        require_class_resolution=True,
    )


async def test_polygon_question_is_asked_with_the_class_question_and_convert_applies_both(
    client,
    app,
    tmp_path: Path,
) -> None:
    project_id, dataset_id, job_id, _ = await _project_dataset_job(client, app)
    files = _polygon_files(tmp_path, class_names="person\norklift\n")

    plan = await _pause_for_resolution(app, job_id, files)

    assert [conflict["key"] for conflict in plan["conflicts"]] == ["class:1"]
    polygon = plan["polygon_conversion"]
    assert (polygon["key"], polygon["objects"], polygon["files"]) == ("polygon_conversion", 1, 1)
    assert "decided" not in polygon
    # 이 시험의 작업에는 업로드 원본 폴더가 없어 미리보기 그림은 못 만든다 — 윤곽은 그대로 준다
    assert polygon["sample"] == {
        "image_path": "images/train/worker.jpg",
        "objects": [[[0.1, 0.1, 0.9, 0.2, 0.4, 0.8]]],
        "has_image": False,
    }
    assert (await client.get(f"/api/jobs/{job_id}/polygon-sample")).status_code == 404

    class_answers = [_map(0, 0), _map(1, 0)]
    for resolutions, message in [
        (class_answers, "다각형 라벨을 박스로 변환할지 선택해 주세요."),
        ([*class_answers, {"key": "polygon_conversion", "action": "drop"}], "다각형 변환 선택값이 올바르지 않습니다."),
        ([*class_answers, {"key": "polygon_conversion", "action": "convert"},
          {"key": "polygon_conversion", "action": "skip"}], "다각형 변환 선택값이 올바르지 않습니다."),
        ([{"key": "class:1", "action": "convert"}, {"key": "polygon_conversion", "action": "convert"}],
         "클래스 선택값이 올바르지 않습니다."),
    ]:
        rejected = await client.post(
            f"/api/jobs/{job_id}/class-resolution",
            json={"revision": plan["revision"], "resolutions": resolutions},
        )
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["detail"] == message

    accepted = await client.post(
        f"/api/jobs/{job_id}/class-resolution",
        json={"revision": plan["revision"], "resolutions": [
            *class_answers, {"key": "polygon_conversion", "action": "convert"},
        ]},
    )
    assert accepted.status_code == 202, accepted.text
    await _resume(app, job_id, files)

    async with app.state.session_factory() as session:
        annotation = await session.scalar(
            select(Annotation).join(Image, Image.id == Annotation.image_id)
            .where(Image.dataset_id == dataset_id)
        )
        job = await session.get(UploadJob, job_id)
        project_class = await session.get(ProjectClass, (project_id, 1))
        assert job is not None and job.state == "done"
        assert job.class_resolution_plan is None and job.class_resolutions is None
        assert annotation is not None and annotation.class_id == 0 and annotation.points is None
        assert [annotation.cx, annotation.cy, annotation.w, annotation.h] == pytest.approx([.5, .45, .8, .7])
        assert project_class is not None and project_class.name == "forklift"
        assert await session.scalar(
            select(func.count(ImportIssue.id)).where(ImportIssue.job_id == job_id)
        ) == 0


async def test_declined_conversion_drops_the_labels_and_their_class_question(
    client,
    app,
    tmp_path: Path,
) -> None:
    """변환하지 않으면 그 라벨이 만든 클래스 질문도 사라진다 — 다시 묻지 않고, 프로젝트 클래스 이름도 바꾸지 않는다."""
    project_id, dataset_id, job_id, _ = await _project_dataset_job(client, app)
    files = _polygon_files(tmp_path, class_names=None)

    plan = await _pause_for_resolution(app, job_id, files)
    assert [(c["key"], c["project_name"], c["uploaded_name"]) for c in plan["conflicts"]] == [
        ("class:1", "forklift", "1"),
    ]
    accepted = await client.post(
        f"/api/jobs/{job_id}/class-resolution",
        json={"revision": plan["revision"], "resolutions": [
            {"key": "upload:1", "action": "add"},
            {"key": "polygon_conversion", "action": "skip"},
        ]},
    )
    assert accepted.status_code == 202, accepted.text
    await _resume(app, job_id, files)

    async with app.state.session_factory() as session:
        job = await session.get(UploadJob, job_id)
        assert job is not None and job.state == "done"
        assert await session.scalar(
            select(func.count(Image.id)).where(Image.dataset_id == dataset_id)
        ) == 1
        assert await session.scalar(
            select(func.count(Annotation.id)).join(Image, Image.id == Annotation.image_id)
            .where(Image.dataset_id == dataset_id)
        ) == 0
        names = {
            row.class_id: row.name for row in (await session.scalars(
                select(ProjectClass).where(ProjectClass.project_id == project_id)
            )).all()
        }
        assert names == {0: "person", 1: "forklift"}
        issues = (await session.scalars(
            select(ImportIssue).where(ImportIssue.job_id == job_id)
        )).all()
        assert [issue.kind for issue in issues if issue.kind == "label_type_mismatch"] == ["label_type_mismatch"]
        assert not [issue for issue in issues if issue.kind in ("class_conflict", "class_registered")]


async def test_skipping_polygons_asks_again_when_mapping_rows_shrink(client, app, tmp_path):
    _, did, jid, _ = await _project_dataset_job(client, app)
    files = _polygon_files(tmp_path, class_names=None) + _two_classes(tmp_path, "yolo")
    (tmp_path / "frame.txt").write_text("0 .2 .5 .2 .4\n")
    plan = await _pause_for_resolution(app, jid, files)
    url = f"/api/jobs/{jid}/class-resolution"
    accepted = await client.post(url, json={
        "revision": plan["revision"],
        "resolutions": [_map(0, 0), _map(1, 0), {"key": "polygon_conversion", "action": "skip"}],
    })
    assert accepted.status_code == 202, accepted.text
    refreshed = await _pause_for_resolution(app, jid, files)
    assert [row["key"] for row in refreshed["mappings"]] == ["upload:0"]
    assert refreshed["polygon_conversion"]["decided"] == "skip"
    accepted = await client.post(url, json={"revision": refreshed["revision"], "resolutions": [_map(0, 1)]})
    assert accepted.status_code == 202, accepted.text
    await _resume(app, jid, files)
    async with app.state.session_factory() as session:
        assert (await session.scalars(select(Annotation.class_id).join(Image).where(Image.dataset_id == did))).one() == 1


async def test_polygon_decision_helpers() -> None:
    def plan(conflict_name: str = "orklift", decided=None, counts=None):
        return build_class_resolution_plan(
            dataset_id=1, project_id=1,
            project_classes={0: "person", 1: "forklift"},
            uploaded_classes={0: "person", 1: conflict_name},
            class_sources={0: "obj.names", 1: "obj.names"},
            polygon_counts={"a.txt": 2} if counts is None else counts,
            polygon_decided=decided,
        )

    asked = plan()
    class_only = plan(counts={})
    assert "polygon_conversion" not in class_only
    assert class_only["revision"] == build_class_resolution_plan(
        dataset_id=1, project_id=1, project_classes={0: "person", 1: "forklift"},
        uploaded_classes={0: "person", 1: "orklift"}, class_sources={0: "obj.names", 1: "obj.names"},
    )["revision"]
    assert asked["revision"] != class_only["revision"] != plan(decided="skip")["revision"]

    answers = [_map(0, 0), {"key": "upload:1", "action": "add"}, {"key": "polygon_conversion", "action": "skip"}]
    assert validate_class_resolutions(asked, answers) == {0: 0, 1: 2}
    assert polygon_action(asked, answers) == "skip"
    assert polygon_action(asked, None) is None and polygon_action(class_only, answers) is None
    assert polygon_action(plan(decided="convert"), [answers[0]]) == "convert"
    with pytest.raises(ValueError):   # 이미 정한 계획에는 다각형 답을 다시 받지 않는다
        validate_class_resolutions(plan(decided="skip"), answers)
    assert validate_class_resolutions(plan(decided="skip"), answers[:2]) == {0: 0, 1: 2}

    # 결정 뒤 다시 세운 계획으로 답을 옮긴다 — 같은 다각형 · 같은 질문일 때만
    assert carried_resolutions(plan(decided="skip"), asked, answers) == answers[:2]
    no_conflicts = build_class_resolution_plan(
        dataset_id=1, project_id=1, project_classes={0: "person", 1: "forklift"},
        uploaded_classes={}, class_sources={}, polygon_counts={"a.txt": 2}, polygon_decided="skip",
    )
    assert carried_resolutions(no_conflicts, asked, answers) is None
    assert carried_resolutions(plan("other", decided="skip"), asked, answers) is None
    assert carried_resolutions(plan(decided="skip", counts={"a.txt": 3}), asked, answers) is None
    assert carried_resolutions(plan(), asked, answers) is None
    assert carried_resolutions(plan(decided="skip"), asked, None) is None

    # 미리보기 윤곽은 객체 30개 · 꼭짓점 200개로 줄인다
    ring = tuple(value for index in range(1000) for value in (index / 1000, 0.5))
    sample = polygon_sample_objects([(ring,)] * 40)
    assert len(sample) == 30 and len(sample[0][0]) == 400 and sample[0][0][:2] == [0.0, 0.5]

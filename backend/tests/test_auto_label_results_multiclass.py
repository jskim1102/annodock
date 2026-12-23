"""Project catalog resolution and legacy frame compatibility during publication."""

from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AutoLabelJob, ProjectClass
from app.services.auto_label_results import _accepted_boxes, _catalog
from app.services.labels import yolo_line


BOX = dict(cx=0.4, cy=0.5, w=0.2, h=0.3, confidence=0.65)


@pytest.mark.asyncio
async def test_sparse_catalog_reuses_names_and_reserves_upload_ids():
    session = Mock(spec=AsyncSession)
    session.scalars.return_value = [
        ProjectClass(class_id=0, name="car"),
        ProjectClass(class_id=2, name="renamed"),
        ProjectClass(class_id=4, name="0"),
        ProjectClass(class_id=19, name="pending", upload_dataset_id=7),
    ]
    job = AutoLabelJob(model_classes=[
        dict(class_id=0, name="person"), dict(class_id=1, name="bicycle"),
        dict(class_id=2, name="car"), dict(class_id=5, name="bus"),
    ])
    with patch("app.services.auto_label_results.add_classes_to_project_datasets") as sync:
        remap, catalog = await _catalog(session, 3, job)
        sync.assert_awaited_once_with(session, 3, {20: "bicycle", 21: "bus"}, skip=[])
    assert remap == {0: 4, 1: 20, 2: 0, 5: 21}
    assert catalog == {0: "car", 2: "renamed", 4: "0", 20: "bicycle", 21: "bus"}
    frame = SimpleNamespace(threshold=0.65, boxes=[
        dict(BOX, class_id=1), dict(BOX, class_id=0, confidence=0.64), dict(BOX, class_id=2),
    ])
    boxes = _accepted_boxes(frame, remap)
    assert [box.class_id for box in boxes] == [20, 0]
    assert boxes[0].serialized_bytes == len(yolo_line(20, (0.4, 0.5, 0.2, 0.3)).encode())


@pytest.mark.asyncio
async def test_reuses_existing_korean_names_but_prefers_exact_match():
    session = Mock(spec=AsyncSession)
    session.scalars.return_value = [
        ProjectClass(class_id=0, name="person"),
        ProjectClass(class_id=1, name="사람"),
        ProjectClass(class_id=2, name="지게차"),
    ]
    job = AutoLabelJob(model_classes=[
        dict(class_id=0, name="person"), dict(class_id=80, name="forklift", prompt="forklift"),
    ])
    with patch("app.services.auto_label_results.add_classes_to_project_datasets") as sync:
        remap, _ = await _catalog(session, 3, job)
        sync.assert_awaited_once_with(session, 3, {}, skip=[])
    assert remap == {0: 0, 80: 2}


@pytest.mark.asyncio
async def test_person_name_reserved_by_upload_blocks_alias_fallback():
    session = Mock(spec=AsyncSession)
    session.scalars.return_value = [
        ProjectClass(class_id=4, name="0"),
        ProjectClass(class_id=8, name="person", upload_dataset_id=7),
    ]
    job = AutoLabelJob(model_class_id=0, class_name="person")
    with pytest.raises(HTTPException) as error:
        await _catalog(session, 3, job)
    assert error.value.status_code == 409


def test_only_single_class_reviews_can_publish_legacy_boxes():
    frame = SimpleNamespace(threshold=0.5, boxes=[BOX])
    assert _accepted_boxes(frame, {5: 9})[0].class_id == 9
    with pytest.raises(HTTPException) as error:
        _accepted_boxes(frame, {5: 9, 6: 11})
    assert error.value.status_code == 409

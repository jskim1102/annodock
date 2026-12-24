"""Run the entire chain inside the existing rollback-only test schema."""

import pytest
import sqlalchemy as sa

from tests.test_catalog_version import _seed_catalog_dataset
from tests.test_workspace_migration import VERSIONS, _apply, _load_migration, _schema_snapshot, legacy_db


@pytest.mark.parametrize("with_listing", [False, True])
def test_labeling_work_roundtrip(legacy_db, with_listing):
    # legacy_db already ran 0001-0020 from empty on TEST_DATABASE_URL.
    db = legacy_db
    previous = "0020_upload_size_bigint"
    for path in sorted(VERSIONS.glob("00*.py")):
        if 21 <= int(path.name[:4]) <= 37:
            migration = _load_migration(path)
            assert migration.down_revision == previous
            _apply(db, migration, "upgrade")
            previous = migration.revision
    migration = _load_migration(VERSIONS / "0038_labeling_work.py")
    assert migration.down_revision == previous == "0037_auto_label_review_boxes"
    if with_listing:
        dataset = _seed_catalog_dataset(db, "studio")
        db.execute(sa.text("""
            INSERT INTO labeling_listings (dataset_id, source_folder, label_type, title, status)
            VALUES (:dataset, 'studio', 'polygon', 'Test studio', 'published')
        """), {"dataset": dataset})
    before = _schema_snapshot(db)
    _apply(db, migration, "upgrade")
    after = _schema_snapshot(db)
    assert {"labeling_tasks", "labeling_submissions", "labeling_credits"} <= {row[0] for row in after["columns"]}
    if with_listing:
        assert db.execute(sa.text("SELECT title, price_object, price_empty FROM labeling_listings")).one() == (
            "Test studio", 10, 2,
        )
        for column in ("price_object", "price_empty"):
            with pytest.raises(sa.exc.IntegrityError), db.begin_nested():
                db.execute(sa.text(f"UPDATE labeling_listings SET {column} = -1"))
    _apply(db, migration, "downgrade")
    assert _schema_snapshot(db) == before
    _apply(db, migration, "upgrade")
    assert _schema_snapshot(db) == after

    if with_listing:
        db.execute(sa.text("""
            INSERT INTO labeling_tasks (listing_id, listing_title, user_id, base_boxes, boxes, price_object, price_empty)
            SELECT id, title, 11, '[{"class_id": 0}]', '[]', price_object, price_empty FROM labeling_listings
        """))
    head = _load_migration(VERSIONS / "0039_labeling_image_version.py")
    assert head.down_revision == migration.revision
    _apply(db, head, "upgrade")
    latest = _schema_snapshot(db)
    assert ("labeling_tasks", "image_version") in {(row[0], row[1]) for row in latest["columns"]}
    if with_listing:
        # The pre-upgrade image version is unknown, so an old task must go through review again.
        assert db.execute(sa.text("SELECT image_version FROM labeling_tasks")).scalar_one() is None
    _apply(db, head, "downgrade")
    assert _schema_snapshot(db) == after
    _apply(db, head, "upgrade")
    assert _schema_snapshot(db) == latest

    if with_listing:
        db.execute(sa.text("""
            INSERT INTO labeling_submissions (task_id, boxes, counted_objects, credits)
            SELECT id, boxes, 0, price_empty FROM labeling_tasks
        """))
    snapshot = _load_migration(VERSIONS / "0040_labeling_submission_base.py")
    assert snapshot.down_revision == head.revision
    _apply(db, snapshot, "upgrade")
    upgraded = _schema_snapshot(db)
    assert ("labeling_submissions", "base_boxes", "jsonb", "NO") in {row[:4] for row in upgraded["columns"]}
    if with_listing:
        assert db.execute(sa.text("SELECT base_boxes, boxes FROM labeling_submissions")).one() == (
            [{"class_id": 0}], [],
        )
    _apply(db, snapshot, "downgrade")
    assert _schema_snapshot(db) == latest
    _apply(db, snapshot, "upgrade")
    assert _schema_snapshot(db) == upgraded

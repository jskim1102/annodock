from sqlalchemy import CheckConstraint, UniqueConstraint

from app.db import Base
from app.models import (
    Annotation,
    AutoLabelJob,
    AutoLabelFrame,
    Dataset,
    DatasetClass,
    DatasetMergeSource,
    ExportArtifact,
    Image,
    ImportIssue,
    MarketListing,
    WorkspaceMember,
    MediaObject,
    Workspace,
    Project,
    ProjectClass,
    RunImage,
    RunMetric,
    WorkspaceInvite,
    TrainingRun,
    UploadBatch,
    UploadJob,
    UploadSession,
    WorkspaceStorage,
)


EXPECTED_TABLES = {
    "bbox_shortcuts",
    "projects",
    "project_classes",
    "datasets",
    "dataset_classes",
    "dataset_merge_sources",
    "images",
    "media_objects",
    "annotations",
    "auto_label_jobs",
    "auto_label_frames",
    "upload_sessions",
    "upload_batches",
    "upload_jobs",
    "import_issues",
    "exports",
    "workspace_storage",
    "admin_users",
    "workspaces",
    "workspace_members",
    "workspace_invites",
}

TRAINER_TABLES = {
    "training_runs",
    "run_images",
    "run_metrics",
}

EXPECTED_COLUMNS = {
    AutoLabelJob: {
        "id", "dataset_id", "created_by", "model", "model_class_id", "class_name", "model_classes", "threshold",
        "total", "processed", "reviewed", "cursor", "version", "status", "updated_at",
    },
    AutoLabelFrame: {"job_id", "position", "image_id", "boxes", "review_boxes", "decision", "threshold"},
    Dataset: {
        "id",
        "workspace_id",
        "project_id",
        "name",
        "status",
        "storage_path",
        "image_count",
        "annotation_count",
        "class_count",
        "class_catalog_version",
        "is_merged",
        "merge_purpose",
        "is_extracted",
        "is_purchased",
        "labeling_confirmed_at",
        "is_placeholder",
        "created_by",
        "upload_group_id",
        "upload_part_index",
        "upload_part_count",
        "created_at",
    },
    Project: {
        "id",
        "workspace_id",
        "personal_workspace_id",
        "name",
        "label_type",
        "archived_at",
        "created_at",
        "updated_at",
    },
    ProjectClass: {"project_id", "class_id", "name", "color", "upload_dataset_id"},
    DatasetClass: {"dataset_id", "class_id", "name"},
    DatasetMergeSource: {
        "merged_dataset_id",
        "source_dataset_id",
        "position",
    },
    Image: {
        "id",
        "dataset_id",
        "media_object_id",
        "stem",
        "filename",
        "rel_path",
        "training_source_key",
        "training_group_key",
        "split",
        "width",
        "height",
        "file_path",
        "display_path",
        "thumb_path",
        "original_bytes",
        "display_bytes",
        "thumb_bytes",
        "box_count",
        "has_label_source",
        "label_status",
        "assignee_id",
        "assigned_at",
        "labeled_by",
        "labeled_at",
        "version",
        "is_modified",
        "created_at",
    },
    MediaObject: {
        "id",
        "workspace_id",
        "created_by_dataset_id",
        "original_bytes",
        "display_bytes",
        "thumb_bytes",
        "created_at",
    },
    Annotation: {
        "id",
        "image_id",
        "class_id",
        "cx",
        "cy",
        "w",
        "h",
        "points",
        "serialized_bytes",
        "created_at",
        "updated_at",
    },
    UploadSession: {
        "id",
        "dataset_id",
        "upload_batch_id",
        "file_key",
        "filename",
        "size",
        "chunk_size",
        "chunk_sha256",
        "received_chunks",
        "kind",
        "state",
        "created_at",
    },
    UploadBatch: {
        "id",
        "dataset_id",
        "selection_fingerprint",
        "expected_file_count",
        "expected_total_size",
        "expected_extracted_size",
        "largest_file_size",
        "state",
        "created_at",
        "updated_at",
    },
    UploadJob: {
        "id",
        "dataset_id",
        "upload_batch_id",
        "kind",
        "state",
        "phase",
        "total",
        "processed",
        "failed",
        "ingest_cursor",
        "image_total",
        "image_processed",
        "upload_ids",
        "class_resolution_plan",
        "class_resolutions",
        "created_at",
        "updated_at",
    },
    ImportIssue: {"id", "job_id", "kind", "path", "detail"},
    ExportArtifact: {
        "job_id",
        "dataset_id",
        "archive_path",
        "archive_bytes",
        "created_at",
    },
    WorkspaceStorage: {
        "workspace_id",
        "bytes_used",
        "quota_limit_bytes",
        "updated_at",
    },
    Workspace: {"id", "kind", "name", "created_by", "created_at"},
    WorkspaceMember: {"workspace_id", "user_id", "role", "created_at"},
    WorkspaceInvite: {"id", "workspace_id", "role", "token_hash", "encrypted_token", "created_by",
                      "created_at", "expires_at", "max_uses", "uses", "revoked_at"},
    TrainingRun: {
        "id",
        "created_by",
        "workspace_id",
        "dataset_id",
        "dataset_name",
        "weights",
        "epochs",
        "imgsz",
        "batch",
        "split_mode",
        "ratios",
        "seed",
        "training_args",
        "class_map",
        "project_datasets",
        "state",
        "pid",
        "pid_started_at",
        "boot_id",
        "started_at",
        "finished_at",
        "out_dir",
        "error",
        "artifacts_deleted_at",
        "artifact_bytes",
        "created_at",
    },
    RunImage: {
        "id",
        "run_id",
        "image_id",
        "split",
        "stem",
        "filename",
        "rel_path",
    },
    RunMetric: {
        "id",
        "run_id",
        "epoch",
        "box_loss",
        "cls_loss",
        "dfl_loss",
        "seg_loss",
        "mask_map50",
        "mask_map5095",
        "map50",
        "map5095",
        "lr",
    },
}


def test_metadata_contains_exactly_the_expected_tables() -> None:
    assert set(Base.metadata.tables) == EXPECTED_TABLES | TRAINER_TABLES | {
        "market_listings", "market_import_jobs", "labeling_listings", "labeling_imports",
        "labeling_tasks", "labeling_submissions", "labeling_credits",
    }


def test_market_test_model_is_an_optional_internal_run() -> None:
    columns = MarketListing.__table__.columns
    assert columns.test_state.nullable and columns.test_state.server_default is None
    assert columns.test_run_id.nullable
    reference, = columns.test_run_id.foreign_keys
    assert reference.column is TrainingRun.__table__.columns.id
    assert reference.ondelete == "SET NULL"


def test_initial_tables_contain_the_contract_columns() -> None:
    for model, expected_columns in EXPECTED_COLUMNS.items():
        assert set(model.__table__.columns.keys()) == expected_columns


def test_dataset_uses_precomputed_counts_and_owner_scoped_unique_names() -> None:
    columns = Dataset.__table__.columns
    assert {"image_count", "annotation_count", "class_count"} <= set(columns.keys())
    assert columns["name"].unique is not True

    unique_constraints = {
        tuple(column.name for column in constraint.columns)
        for constraint in Dataset.__table__.constraints
        if isinstance(constraint, UniqueConstraint)
    }
    assert ("name",) not in unique_constraints
    assert ("workspace_id", "name") in unique_constraints

    merge_purpose = columns["merge_purpose"]
    assert merge_purpose.nullable is True
    check_constraints = {
        constraint.name: str(constraint.sqltext)
        for constraint in Dataset.__table__.constraints
        if isinstance(constraint, CheckConstraint)
    }
    assert "ck_datasets_merge_purpose" in check_constraints
    assert "merge_purpose" in check_constraints["ck_datasets_merge_purpose"]


def test_dataset_class_uses_the_required_composite_primary_key() -> None:
    primary_key = tuple(
        column.name for column in DatasetClass.__table__.primary_key.columns
    )
    assert primary_key == ("dataset_id", "class_id")


def test_merge_source_belongs_to_only_one_merged_dataset() -> None:
    table = DatasetMergeSource.__table__
    unique_constraints = {
        tuple(column.name for column in constraint.columns)
        for constraint in table.constraints
        if isinstance(constraint, UniqueConstraint)
    }
    assert ("source_dataset_id",) in unique_constraints


def test_image_supports_display_derivatives_and_split_navigation() -> None:
    table = Image.__table__
    assert table.c.display_path.nullable is True
    assert table.c.split.nullable is True
    assert table.c.media_object_id.nullable is False
    assert table.c.training_source_key.nullable is False
    assert table.c.training_group_key.nullable is False

    unique_constraints = {
        tuple(column.name for column in constraint.columns): constraint
        for constraint in table.constraints
        if isinstance(constraint, UniqueConstraint)
    }
    indexes = {
        tuple(column.name for column in index.columns) for index in table.indexes
    }

    split_stem_unique = unique_constraints[
        ("dataset_id", "split", "stem")
    ]
    assert ("dataset_id", "stem") not in unique_constraints
    assert (
        split_stem_unique.dialect_options["postgresql"][
            "nulls_not_distinct"
        ]
        is True
    )
    assert ("dataset_id", "split", "stem") in indexes


def test_high_volume_child_tables_have_parent_indexes() -> None:
    annotation_indexes = {
        tuple(column.name for column in index.columns)
        for index in Annotation.__table__.indexes
    }
    issue_indexes = {
        tuple(column.name for column in index.columns)
        for index in ImportIssue.__table__.indexes
    }

    assert ("image_id",) in annotation_indexes
    assert ("job_id",) in issue_indexes


def test_schema_does_not_store_clamped_import_state() -> None:
    all_columns = {
        column.name
        for table in Base.metadata.tables.values()
        for column in table.columns
    }
    assert not {name for name in all_columns if "clamp" in name.lower()}

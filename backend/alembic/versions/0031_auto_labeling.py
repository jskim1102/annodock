"""Persist browser inference and review independently of source annotations."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0031_auto_labeling"
down_revision = "0030_run_project_datasets"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "auto_label_jobs",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("dataset_id", sa.Integer(), sa.ForeignKey("datasets.id", ondelete="CASCADE"),
                  nullable=False, unique=True),
        sa.Column("created_by", sa.Integer(), nullable=False),
        sa.Column("model", sa.String(64), nullable=False),
        sa.Column("model_class_id", sa.Integer(), nullable=False),
        sa.Column("class_name", sa.String(255), nullable=False),
        sa.Column("threshold", sa.Float(), nullable=False),
        sa.Column("total", sa.Integer(), nullable=False),
        sa.Column("processed", sa.Integer(), nullable=False),
        sa.Column("reviewed", sa.Integer(), nullable=False),
        sa.Column("cursor", sa.Integer(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("status IN ('queued','running','ready')", name="ck_auto_label_status"),
    )
    op.create_table(
        "auto_label_frames",
        sa.Column("job_id", sa.Integer(), sa.ForeignKey("auto_label_jobs.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("position", sa.Integer(), primary_key=True),
        sa.Column("image_id", sa.Integer(), sa.ForeignKey("images.id", ondelete="CASCADE"), nullable=False),
        sa.Column("boxes", JSONB(), nullable=True),
        sa.Column("decision", sa.String(4), nullable=True),
        sa.Column("threshold", sa.Float(), nullable=True),
        sa.CheckConstraint("decision IN ('pass','fail')", name="ck_auto_label_decision"),
        sa.CheckConstraint("(decision IS NULL) = (threshold IS NULL)", name="ck_auto_label_threshold"),
    )
    op.create_index("ix_auto_label_frames_image_id", "auto_label_frames", ["image_id"])


def downgrade() -> None:
    op.drop_table("auto_label_frames")
    op.drop_table("auto_label_jobs")

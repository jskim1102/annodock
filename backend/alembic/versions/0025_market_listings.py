"""Market listings and durable NAS import jobs (additive)."""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "0025_market_listings"
down_revision = "0024_project_label_type_polygon"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "market_listings",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("dataset_id", sa.Integer(), sa.ForeignKey("datasets.id", ondelete="CASCADE"), nullable=False),
        sa.Column("source_folder", sa.String(255), nullable=False),
        sa.Column("label_type", sa.String(16), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="draft"),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("field", sa.String(32)),
        sa.Column("price", sa.BigInteger()),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("seller_name", sa.String(255), nullable=False, server_default="AnnoDock"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("dataset_id", name="uq_market_listings_dataset"),
        sa.UniqueConstraint("source_folder", "label_type", name="uq_market_listings_source_type"),
        sa.CheckConstraint("label_type IN ('bbox','polygon')", name="ck_market_listings_label_type"),
        sa.CheckConstraint("status IN ('draft','published')", name="ck_market_listings_status"),
        sa.CheckConstraint("price IS NULL OR price >= 0", name="ck_market_listings_price"),
        sa.CheckConstraint("status != 'published' OR (length(trim(title)) > 0 AND price IS NOT NULL)",
                           name="ck_market_listings_publishable"),
    )
    op.create_table(
        "market_import_jobs",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("source_folder", sa.String(255), nullable=False),
        sa.Column("created_by", sa.Integer(), nullable=False),
        sa.Column("workspace_id", sa.Integer(), sa.ForeignKey("workspaces.id", ondelete="SET NULL")),
        sa.Column("state", sa.String(16), nullable=False, server_default="queued"),
        sa.Column("phase", sa.String(32), nullable=False, server_default="queued"),
        sa.Column("upload_job_id", sa.Integer(), sa.ForeignKey("upload_jobs.id", ondelete="SET NULL")),
        sa.Column("report", postgresql.JSONB()),
        sa.Column("error", sa.Text()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("state IN ('queued','running','done','failed')", name="ck_market_import_jobs_state"),
    )
    op.create_index("ix_market_import_jobs_source_folder", "market_import_jobs", ["source_folder"])
    op.create_index("uq_market_import_jobs_active_source", "market_import_jobs", ["source_folder"], unique=True,
                    postgresql_where=sa.text("state IN ('queued','running')"))


def downgrade() -> None:
    op.drop_table("market_import_jobs")
    op.drop_table("market_listings")

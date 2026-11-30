"""Add labeling listings and options without modifying existing market rows."""
from alembic import op
import sqlalchemy as sa

revision = "0026_labeling_listings"
down_revision = "0025_market_listings"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "labeling_listings",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("dataset_id", sa.Integer(), sa.ForeignKey("datasets.id", ondelete="CASCADE"), nullable=False),
        sa.Column("source_folder", sa.String(255), nullable=False),
        sa.Column("label_type", sa.String(16), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="draft"),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("seller_name", sa.String(255), nullable=False, server_default="AnnoDock"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("dataset_id", name="uq_labeling_listings_dataset"),
        sa.UniqueConstraint("source_folder", name="uq_labeling_listings_source"),
        sa.CheckConstraint("label_type IN ('bbox','polygon')", name="ck_labeling_listings_label_type"),
        sa.CheckConstraint("status IN ('draft','published')", name="ck_labeling_listings_status"),
        sa.CheckConstraint("status != 'published' OR length(trim(title)) > 0", name="ck_labeling_listings_publishable"),
    )
    op.create_table(
        "labeling_imports",
        sa.Column("job_id", sa.Integer(), sa.ForeignKey("market_import_jobs.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("label_type", sa.String(16), nullable=False),
        sa.CheckConstraint("label_type IN ('bbox','polygon')", name="ck_labeling_imports_label_type"),
    )


def downgrade() -> None:
    op.drop_table("labeling_imports")
    op.drop_table("labeling_listings")

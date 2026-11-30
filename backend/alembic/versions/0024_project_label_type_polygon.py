"""Project annotation type, polygon vertices, and segmentation metrics."""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision = "0024_project_label_type_polygon"
down_revision = "0023_dataset_catalog_version"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("projects", sa.Column("label_type", sa.String(16), nullable=False, server_default="bbox"))
    op.create_check_constraint("ck_projects_label_type", "projects", "label_type IN ('bbox', 'polygon')")
    op.add_column("annotations", sa.Column("points", postgresql.JSONB(), nullable=True))
    for name in ("seg_loss", "mask_map50", "mask_map5095"):
        op.add_column("run_metrics", sa.Column(name, sa.Float(), nullable=True))


def downgrade() -> None:
    for name in ("mask_map5095", "mask_map50", "seg_loss"):
        op.drop_column("run_metrics", name)
    op.drop_column("annotations", "points")
    op.drop_constraint("ck_projects_label_type", "projects", type_="check")
    op.drop_column("projects", "label_type")

"""Keep all selected dataset IDs by project, even after source deletion."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0030_run_project_datasets"
down_revision = "0029_training_class_map"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("training_runs", sa.Column("project_datasets", JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("training_runs", "project_datasets")

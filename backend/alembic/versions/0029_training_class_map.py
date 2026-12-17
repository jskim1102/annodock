"""Keep the selected output classes and their sources with each training run."""

import sqlalchemy as sa
from alembic import op

revision = "0029_training_class_map"
down_revision = "0028_upload_resume"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("training_runs", sa.Column("class_map", sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column("training_runs", "class_map")

"""Keep each submission's original labels for later review."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0040_labeling_submission_base"
down_revision = "0039_labeling_image_version"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("labeling_submissions", sa.Column("base_boxes", JSONB(), nullable=True))
    op.execute("""
        UPDATE labeling_submissions AS s SET base_boxes = t.base_boxes
        FROM labeling_tasks AS t WHERE t.id = s.task_id
    """)
    op.alter_column("labeling_submissions", "base_boxes", nullable=False)


def downgrade() -> None:
    op.drop_column("labeling_submissions", "base_boxes")

"""Keep review edits separate from the original auto-label predictions."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0037_auto_label_review_boxes"
down_revision = "0036_auto_label_classes"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("auto_label_frames", sa.Column("review_boxes", JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("auto_label_frames", "review_boxes")

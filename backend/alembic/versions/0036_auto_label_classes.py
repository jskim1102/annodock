"""Keep the model IDs and names selected for each auto-labeling job."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0036_auto_label_classes"
down_revision = "0035_invite_links"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("auto_label_jobs", sa.Column("model_classes", JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("auto_label_jobs", "model_classes")

"""Remember the dataset image version at studio assignment."""

import sqlalchemy as sa
from alembic import op

revision = "0039_labeling_image_version"
down_revision = "0038_labeling_work"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Existing assignments have no trustworthy version until returned for editing.
    op.add_column("labeling_tasks", sa.Column("image_version", sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column("labeling_tasks", "image_version")

"""Record when a person confirmed that a dataset's labelling is finished."""

import sqlalchemy as sa
from alembic import op

revision = "0033_dataset_labeling_confirmed"
down_revision = "0032_dataset_purchased_marker"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # NULL = nobody confirmed yet. Existing datasets start unconfirmed on purpose:
    # images uploaded with labels were marked labelled without anyone looking.
    op.add_column("datasets", sa.Column("labeling_confirmed_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column("datasets", "labeling_confirmed_at")

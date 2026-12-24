"""Store dataset bbox key overrides with the user's personal workspace."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0041_bbox_shortcuts"
down_revision = "0040_labeling_submission_base"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "bbox_shortcuts",
        sa.Column("personal_workspace_id", sa.Integer(), sa.ForeignKey("workspaces.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("bindings", JSONB(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("bbox_shortcuts")

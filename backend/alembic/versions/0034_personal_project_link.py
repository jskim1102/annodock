"""Remember the personal workspace a project was moved from."""

import sqlalchemy as sa
from alembic import op

revision = "0034_personal_project_link"
down_revision = "0033_dataset_labeling_confirmed"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("projects", sa.Column(
        "personal_workspace_id", sa.Integer(), sa.ForeignKey("workspaces.id", ondelete="SET NULL"),
        nullable=True,
    ))


def downgrade() -> None:
    op.drop_column("projects", "personal_workspace_id")

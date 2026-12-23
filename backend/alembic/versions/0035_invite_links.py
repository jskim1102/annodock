"""Make invite URLs recoverable by managers and support non-expiring links."""

import sqlalchemy as sa
from alembic import op

revision = "0035_invite_links"
down_revision = "0034_personal_project_link"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("workspace_invites", sa.Column("encrypted_token", sa.LargeBinary(), nullable=True))
    op.alter_column("workspace_invites", "expires_at", nullable=True)


def downgrade() -> None:
    op.execute("UPDATE workspace_invites SET expires_at = 'infinity' WHERE expires_at IS NULL")
    op.alter_column("workspace_invites", "expires_at", nullable=False)
    op.drop_column("workspace_invites", "encrypted_token")

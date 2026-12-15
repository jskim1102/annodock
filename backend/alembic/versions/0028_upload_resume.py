"""Recover browser selections and verify received chunks without replacing old manifests."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0028_upload_resume"
down_revision = "0027_upload_drafts"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("upload_batches", sa.Column("selection_fingerprint", sa.String(16)))
    op.add_column("upload_sessions", sa.Column("chunk_sha256", JSONB()))


def downgrade() -> None:
    op.drop_column("upload_sessions", "chunk_sha256")
    op.drop_column("upload_batches", "selection_fingerprint")

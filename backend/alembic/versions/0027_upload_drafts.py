"""Track the uploader and project classes awaiting upload confirmation."""
import sqlalchemy as sa
from alembic import op

revision = "0027_upload_drafts"
down_revision = "0026_labeling_listings"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("datasets", sa.Column("created_by", sa.Integer(), nullable=True))
    op.add_column("project_classes", sa.Column(
        "upload_dataset_id", sa.Integer(), sa.ForeignKey("datasets.id", ondelete="SET NULL"),
        nullable=True,
    ))


def downgrade() -> None:
    op.drop_column("project_classes", "upload_dataset_id")
    op.drop_column("datasets", "created_by")

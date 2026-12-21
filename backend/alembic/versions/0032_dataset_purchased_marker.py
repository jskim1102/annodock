"""Mark datasets copied from a market listing, apart from the ones their owner uploaded."""

import sqlalchemy as sa
from alembic import op

revision = "0032_dataset_purchased_marker"
down_revision = "0031_auto_labeling"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("datasets", sa.Column("is_purchased", sa.Boolean(), nullable=False, server_default=sa.false()))
    # Copies made before the marker are known by where the copy put their files (market_copy._link_chunk).
    op.execute(sa.text(
        """
        UPDATE datasets AS dataset
        SET is_purchased = true
        WHERE EXISTS (
            SELECT 1 FROM images AS image
            WHERE image.dataset_id = dataset.id
              AND image.file_path LIKE 'datasets/' || dataset.id || '/market/%'
        )
        """
    ))


def downgrade() -> None:
    op.drop_column("datasets", "is_purchased")

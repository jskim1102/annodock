"""Track automatic model preparation for newly published listings."""
from alembic import op
import sqlalchemy as sa

revision = "0042_market_test_models"
down_revision = "0041_bbox_shortcuts"
branch_labels = None
depends_on = None


def upgrade():
    # No backfill: existing catalog training is a separate operation.
    op.add_column("market_listings", sa.Column("test_state", sa.String(16)))
    op.add_column("market_listings", sa.Column("test_run_id", sa.Integer(),
                  sa.ForeignKey("training_runs.id", ondelete="SET NULL")))
    op.create_index("ix_market_test_run", "market_listings", ["test_run_id"])


def downgrade():
    op.drop_index("ix_market_test_run", table_name="market_listings")
    op.drop_column("market_listings", "test_run_id")
    op.drop_column("market_listings", "test_state")

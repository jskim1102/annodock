"""Swap the listing checkpoint atomically on successful retraining."""
from alembic import op
import sqlalchemy as sa

revision = "0043_market_retrain"
down_revision = "0042_market_test_models"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("market_listings", sa.Column("pending_run_id", sa.Integer(),
                  sa.ForeignKey("training_runs.id", ondelete="SET NULL")))
    op.create_index("ix_market_pending_run", "market_listings", ["pending_run_id"])
    # Workers, cancellation and crash recovery all update training_runs directly.
    op.execute("""
        CREATE FUNCTION finish_market_retrain() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            UPDATE market_listings
               SET test_run_id = CASE WHEN NEW.state = 'done' THEN NEW.id ELSE test_run_id END,
                   pending_run_id = NULL,
                   test_state = CASE WHEN NEW.state = 'done' THEN 'submitted' ELSE 'failed' END
             WHERE pending_run_id = NEW.id AND dataset_id = NEW.dataset_id;
            RETURN NEW;
        END;
        $$
    """)
    op.execute("""
        CREATE TRIGGER market_retrain_finished AFTER UPDATE OF state ON training_runs
        FOR EACH ROW WHEN (NEW.state IN ('done', 'failed', 'canceled'))
        EXECUTE FUNCTION finish_market_retrain()
    """)


def downgrade():
    op.execute("DROP TRIGGER market_retrain_finished ON training_runs")
    op.execute("DROP FUNCTION finish_market_retrain()")
    op.drop_index("ix_market_pending_run", table_name="market_listings")
    op.drop_column("market_listings", "pending_run_id")

"""Studio assignments, review history and an append-only credit ledger."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0038_labeling_work"
down_revision = "0037_auto_label_review_boxes"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("labeling_listings", sa.Column("price_object", sa.Integer(), nullable=False, server_default="10"))
    op.add_column("labeling_listings", sa.Column("price_empty", sa.Integer(), nullable=False, server_default="2"))
    op.create_check_constraint("ck_labeling_listings_prices", "labeling_listings", "price_object >= 0 AND price_empty >= 0")
    op.create_table(
        "labeling_tasks",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("listing_id", sa.Integer(), sa.ForeignKey("labeling_listings.id", ondelete="SET NULL")),
        sa.Column("image_id", sa.Integer(), sa.ForeignKey("images.id", ondelete="SET NULL")),
        sa.Column("listing_title", sa.String(255), nullable=False),
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="active"),
        sa.Column("base_boxes", JSONB(), nullable=False),
        sa.Column("boxes", JSONB(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("reject_reason", sa.Text()),
        sa.Column("price_object", sa.Integer(), nullable=False),
        sa.Column("price_empty", sa.Integer(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False,
                  server_default=sa.text("now() + interval '24 hours'")),
        sa.CheckConstraint("status IN ('active','waiting','pending','approved','skipped','expired')",
                           name="ck_labeling_tasks_status"),
    )
    op.create_index("uq_labeling_tasks_image", "labeling_tasks", ["image_id"], unique=True,
                    postgresql_where=sa.text("status IN ('active','waiting','pending','approved')"))
    op.create_index("uq_labeling_tasks_active_user", "labeling_tasks", ["listing_id", "user_id"], unique=True,
                    postgresql_where=sa.text("status = 'active'"))
    op.create_index("ix_labeling_tasks_user_listing", "labeling_tasks", ["user_id", "listing_id"])
    op.create_index("ix_labeling_tasks_listing_status", "labeling_tasks", ["listing_id", "status", "expires_at"])
    op.create_table(
        "labeling_submissions",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("task_id", sa.Integer(), sa.ForeignKey("labeling_tasks.id"), nullable=False),
        sa.Column("boxes", JSONB(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="pending"),
        sa.Column("counted_objects", sa.Integer(), nullable=False),
        sa.Column("credits", sa.BigInteger(), nullable=False),
        sa.Column("reject_reason", sa.Text()),
        sa.Column("submitted_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("reviewed_at", sa.DateTime(timezone=True)),
        sa.CheckConstraint("status IN ('pending','approved','rejected')", name="ck_labeling_submissions_status"),
        sa.CheckConstraint("counted_objects >= 0 AND credits >= 0", name="ck_labeling_submissions_rewards"),
    )
    op.create_index("ix_labeling_submissions_task_id", "labeling_submissions", ["task_id"])
    op.create_index("ix_labeling_submissions_review", "labeling_submissions", ["status", "submitted_at"])
    op.create_table(
        "labeling_credits",
        sa.Column("submission_id", sa.Integer(), sa.ForeignKey("labeling_submissions.id"), primary_key=True),
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column("credits", sa.BigInteger(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint("credits >= 0", name="ck_labeling_credits_nonnegative"),
    )
    op.create_index("ix_labeling_credits_user_id", "labeling_credits", ["user_id"])
    op.execute("""
        CREATE FUNCTION protect_labeling_credits() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            RAISE EXCEPTION 'Labeling credits are append-only';
        END;
        $$
    """)
    op.execute("""
        CREATE TRIGGER labeling_credits_immutable BEFORE UPDATE OR DELETE ON labeling_credits
        FOR EACH ROW EXECUTE FUNCTION protect_labeling_credits()
    """)


def downgrade() -> None:
    op.drop_table("labeling_credits")
    op.execute("DROP FUNCTION protect_labeling_credits()")
    op.drop_table("labeling_submissions")
    op.drop_table("labeling_tasks")
    op.drop_constraint("ck_labeling_listings_prices", "labeling_listings", type_="check")
    op.drop_column("labeling_listings", "price_empty")
    op.drop_column("labeling_listings", "price_object")

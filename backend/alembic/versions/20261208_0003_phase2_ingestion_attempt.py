"""Fence background ingestion writes by source attempt."""

import sqlalchemy as sa

from alembic import op

revision = "20261208_0003"
down_revision = "20261207_0002"
branch_labels = None
depends_on = None

_ATTEMPT_CHECK = "ingestion_attempt_positive"


def upgrade() -> None:
    op.add_column(
        "source_documents",
        sa.Column("ingestion_attempt", sa.Integer(), nullable=False, server_default="1"),
    )
    op.create_check_constraint(_ATTEMPT_CHECK, "source_documents", "ingestion_attempt >= 1")


def downgrade() -> None:
    op.drop_constraint(_ATTEMPT_CHECK, "source_documents", type_="check")
    op.drop_column("source_documents", "ingestion_attempt")

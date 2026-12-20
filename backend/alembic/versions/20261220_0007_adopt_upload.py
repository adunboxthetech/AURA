"""Separate verified direct uploads from legacy disposable keys."""

import sqlalchemy as sa
from alembic import op

revision = "20261220_0007"
down_revision = "20261220_0006"


def upgrade():
    op.add_column("upload_tickets", sa.Column("direct_key", sa.Text(), nullable=True))
    op.create_index("ix_ticket_direct_key", "upload_tickets", ["direct_key"], unique=True)


def downgrade():
    op.drop_index("ix_ticket_direct_key", table_name="upload_tickets")
    op.drop_column("upload_tickets", "direct_key")

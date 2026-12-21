"""Optional byte-exact compressed and parallel upload transport."""

import sqlalchemy as sa
from alembic import op

revision = "20261220_0008"
down_revision = "20261220_0007"


def upgrade():
    op.add_column("upload_tickets", sa.Column("wire_size", sa.BigInteger(), nullable=True))
    op.add_column(
        "upload_tickets", sa.Column("parts", sa.Integer(), nullable=False, server_default="1")
    )


def downgrade():
    op.drop_column("upload_tickets", "parts")
    op.drop_column("upload_tickets", "wire_size")

"""Extend direct-upload ticket window and add created_at for bounded renewal."""

import sqlalchemy as sa
from alembic import op

revision = "20261221_0009"
down_revision = "20261220_0008"


def upgrade():
    op.add_column(
        "upload_tickets",
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
    )
    op.alter_column(
        "upload_tickets",
        "expires",
        server_default=sa.text("now() + interval '30 minutes'"),
    )


def downgrade():
    op.alter_column(
        "upload_tickets",
        "expires",
        server_default=sa.text("now() + interval '5 minutes'"),
    )
    op.drop_column("upload_tickets", "created_at")

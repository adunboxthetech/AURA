"""Add grounding_mode and web_citations_json to messages."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "20261209_0004"
down_revision = "20261208_0003"
branch_labels = None
depends_on = None

_GROUNDING_MODE_CHECK = "messages_grounding_mode_valid"


def upgrade() -> None:
    op.add_column(
        "messages",
        sa.Column(
            "grounding_mode",
            sa.Text(),
            nullable=False,
            server_default=sa.text("'sources'"),
        ),
    )
    op.add_column(
        "messages",
        sa.Column(
            "web_citations_json",
            postgresql.JSONB(),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
    )
    op.create_check_constraint(
        _GROUNDING_MODE_CHECK,
        "messages",
        "grounding_mode IN ('sources','abstained','web_fallback')",
    )
    op.execute(
        "UPDATE messages SET grounding_mode = 'abstained' "
        "WHERE role = 'assistant' AND abstained = true"
    )


def downgrade() -> None:
    op.drop_constraint(_GROUNDING_MODE_CHECK, "messages", type_="check")
    op.drop_column("messages", "web_citations_json")
    op.drop_column("messages", "grounding_mode")

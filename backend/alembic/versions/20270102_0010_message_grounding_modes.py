"""Expand messages.grounding_mode check constraint with web, mixed, and general."""

from alembic import op

revision = "20270102_0010"
down_revision = "20261221_0009"
branch_labels = None
depends_on = None

# Matches 20261209_0004 and Base.metadata NAMING_CONVENTION:
# expands to PostgreSQL constraint name ck_messages_messages_grounding_mode_valid.
_GROUNDING_MODE_CHECK = "messages_grounding_mode_valid"


def upgrade() -> None:
    op.drop_constraint(_GROUNDING_MODE_CHECK, "messages", type_="check")
    op.create_check_constraint(
        _GROUNDING_MODE_CHECK,
        "messages",
        "grounding_mode IN ('sources','abstained','web_fallback','web','mixed','general')",
    )


def downgrade() -> None:
    # Requires no rows with grounding_mode in ('web','mixed','general').
    op.drop_constraint(_GROUNDING_MODE_CHECK, "messages", type_="check")
    op.create_check_constraint(
        _GROUNDING_MODE_CHECK,
        "messages",
        "grounding_mode IN ('sources','abstained','web_fallback')",
    )

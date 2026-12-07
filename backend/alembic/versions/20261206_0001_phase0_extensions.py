"""Phase 0 base Postgres extensions (pgcrypto, vector).

Revision ID: 20261206_0001
Revises:
Create Date: 2026-12-06 00:00:00.000000
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op

revision: str = "20261206_0001"
down_revision: Union[str, None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("CREATE EXTENSION IF NOT EXISTS pgcrypto;")
    op.execute("CREATE EXTENSION IF NOT EXISTS vector;")


def downgrade() -> None:
    # Extensions may be shared across schemas on Neon; do not drop destructively by default.
    pass

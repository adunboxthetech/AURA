"""Phase 1 core Postgres schema: enums, 7 tables, composite FKs, and 12 indexes.

Revision ID: 20261207_0002
Revises: 20261206_0001
Create Date: 2026-12-07 00:00:00.000000
"""
from __future__ import annotations

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from pgvector.sqlalchemy import Vector
from sqlalchemy.dialects import postgresql

revision: str = "20261207_0002"
down_revision: Union[str, None] = "20261206_0001"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

source_status_enum = postgresql.ENUM(
    "pending",
    "parsing",
    "indexing",
    "ready",
    "failed",
    "deleting",
    name="source_status",
    create_type=False,
)
doc_type_enum = postgresql.ENUM(
    "syllabus",
    "notes",
    "pyq",
    "other",
    name="doc_type",
    create_type=False,
)
chunk_content_type_enum = postgresql.ENUM(
    "text",
    "table",
    "formula",
    "mixed",
    name="chunk_content_type",
    create_type=False,
)
extraction_method_enum = postgresql.ENUM(
    "embedded",
    "ocr",
    name="extraction_method",
    create_type=False,
)
message_role_enum = postgresql.ENUM(
    "user",
    "assistant",
    name="message_role",
    create_type=False,
)


def upgrade() -> None:
    op.execute(
        "CREATE TYPE source_status AS ENUM ('pending','parsing','indexing','ready','failed','deleting');"
    )
    op.execute("CREATE TYPE doc_type AS ENUM ('syllabus','notes','pyq','other');")
    op.execute(
        "CREATE TYPE chunk_content_type AS ENUM ('text','table','formula','mixed');"
    )
    op.execute("CREATE TYPE extraction_method AS ENUM ('embedded','ocr');")
    op.execute("CREATE TYPE message_role AS ENUM ('user','assistant');")

    op.create_table(
        "workspaces",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column(
            "is_demo",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("false"),
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.CheckConstraint(
            "length(trim(name)) BETWEEN 1 AND 120", name="ck_workspaces_name_len"
        ),
        sa.CheckConstraint(
            "(is_demo AND owner_id = '__demo__') OR (NOT is_demo AND owner_id <> '__demo__')",
            name="ck_workspaces_demo_owner",
        ),
        sa.UniqueConstraint("id", "owner_id", name="uq_workspaces_id_owner_id"),
    )
    op.execute(
        "CREATE INDEX ix_workspaces_owner_updated "
        "ON workspaces(owner_id, updated_at DESC) WHERE is_demo = false;"
    )

    op.create_table(
        "stored_objects",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column("sha256", postgresql.CHAR(64), nullable=False, unique=True),
        sa.Column("object_key", sa.Text(), nullable=False, unique=True),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column(
            "ref_count",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("0"),
        ),
        sa.Column("state", sa.Text(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.CheckConstraint("size_bytes > 0", name="ck_stored_objects_size_positive"),
        sa.CheckConstraint("ref_count >= 0", name="ck_stored_objects_ref_count_nonneg"),
        sa.CheckConstraint(
            "state IN ('uploading','ready','deleting','failed')",
            name="ck_stored_objects_state_valid",
        ),
    )

    op.create_table(
        "source_documents",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column(
            "workspace_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("workspaces.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column(
            "stored_object_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("stored_objects.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("filename", sa.Text(), nullable=False),
        sa.Column(
            "doc_type",
            doc_type_enum,
            nullable=False,
            server_default=sa.text("'other'::doc_type"),
        ),
        sa.Column(
            "status",
            source_status_enum,
            nullable=False,
            server_default=sa.text("'pending'::source_status"),
        ),
        sa.Column("total_pages", sa.Integer(), nullable=True),
        sa.Column(
            "processed_pages",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("0"),
        ),
        sa.Column("error_code", sa.Text(), nullable=True),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column(
            "retryable",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("false"),
        ),
        sa.Column(
            "extraction_summary",
            postgresql.JSONB(),
            nullable=False,
            server_default=sa.text("'{}'::jsonb"),
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.Column(
            "heartbeat_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.CheckConstraint(
            "total_pages IS NULL OR total_pages BETWEEN 1 AND 500",
            name="ck_source_documents_total_pages_range",
        ),
        sa.CheckConstraint(
            "processed_pages >= 0",
            name="ck_source_documents_processed_pages_nonneg",
        ),
        sa.CheckConstraint(
            "total_pages IS NULL OR processed_pages <= total_pages",
            name="ck_source_documents_processed_le_total",
        ),
        sa.UniqueConstraint(
            "id", "workspace_id", "owner_id", name="uq_sources_id_workspace_owner"
        ),
        sa.ForeignKeyConstraint(
            ["workspace_id", "owner_id"],
            ["workspaces.id", "workspaces.owner_id"],
            ondelete="CASCADE",
            name="fk_sources_workspace_owner",
        ),
    )
    op.execute(
        "CREATE INDEX ix_sources_workspace_status "
        "ON source_documents(workspace_id, status, created_at DESC);"
    )
    op.execute(
        "CREATE INDEX ix_sources_owner_workspace "
        "ON source_documents(owner_id, workspace_id, created_at DESC);"
    )
    op.create_index("ix_sources_object", "source_documents", ["stored_object_id"])

    op.create_table(
        "chunks",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column("workspace_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("source_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column("ordinal", sa.Integer(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("section_heading", sa.Text(), nullable=True),
        sa.Column(
            "content_type",
            chunk_content_type_enum,
            nullable=False,
            server_default=sa.text("'text'::chunk_content_type"),
        ),
        sa.Column("page_start", sa.Integer(), nullable=False),
        sa.Column("page_end", sa.Integer(), nullable=False),
        sa.Column("page_segments_json", postgresql.JSONB(), nullable=False),
        sa.Column("extraction_method", extraction_method_enum, nullable=False),
        sa.Column("embedding", Vector(768), nullable=True),
        sa.Column(
            "search_tsv",
            postgresql.TSVECTOR(),
            sa.Computed("to_tsvector('english', coalesce(text,''))", persisted=True),
            nullable=True,
        ),
        sa.Column("content_sha256", postgresql.CHAR(64), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.CheckConstraint("ordinal >= 0", name="ck_chunks_ordinal_nonneg"),
        sa.CheckConstraint("page_start >= 1", name="ck_chunks_page_start_positive"),
        sa.CheckConstraint("page_end >= page_start", name="ck_chunks_page_end_ge_start"),
        sa.UniqueConstraint("source_id", "ordinal", name="uq_chunks_source_ordinal"),
        sa.ForeignKeyConstraint(
            ["source_id", "workspace_id", "owner_id"],
            [
                "source_documents.id",
                "source_documents.workspace_id",
                "source_documents.owner_id",
            ],
            ondelete="CASCADE",
            name="fk_chunks_source_workspace_owner",
        ),
    )
    op.create_index(
        "ix_chunks_workspace_source_page",
        "chunks",
        ["workspace_id", "source_id", "page_start", "page_end"],
    )
    op.create_index("ix_chunks_owner_workspace", "chunks", ["owner_id", "workspace_id"])
    op.execute("CREATE INDEX ix_chunks_search_tsv ON chunks USING gin(search_tsv);")
    op.execute(
        "CREATE INDEX ix_chunks_embedding_hnsw "
        "ON chunks USING hnsw (embedding vector_cosine_ops) WHERE embedding IS NOT NULL;"
    )

    op.create_table(
        "conversations",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column("workspace_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column(
            "title",
            sa.Text(),
            nullable=False,
            server_default=sa.text("'New conversation'"),
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.UniqueConstraint("id", "workspace_id", "owner_id", name="uq_conversations_id_ws_owner"),
        sa.ForeignKeyConstraint(
            ["workspace_id", "owner_id"],
            ["workspaces.id", "workspaces.owner_id"],
            ondelete="CASCADE",
            name="fk_conversations_workspace_owner",
        ),
    )
    op.execute(
        "CREATE INDEX ix_conversations_owner_workspace_updated "
        "ON conversations(owner_id, workspace_id, updated_at DESC);"
    )

    op.create_table(
        "messages",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column("conversation_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("workspace_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column("role", message_role_enum, nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column(
            "citations_json",
            postgresql.JSONB(),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
        sa.Column(
            "retrieval_trace_json",
            postgresql.JSONB(),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
        sa.Column(
            "abstained",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("false"),
        ),
        sa.Column("original_question", sa.Text(), nullable=True),
        sa.Column("rewritten_question", sa.Text(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.ForeignKeyConstraint(
            ["conversation_id", "workspace_id", "owner_id"],
            [
                "conversations.id",
                "conversations.workspace_id",
                "conversations.owner_id",
            ],
            ondelete="CASCADE",
            name="fk_messages_conversation_workspace_owner",
        ),
    )
    op.create_index(
        "ix_messages_conversation_created", "messages", ["conversation_id", "created_at"]
    )
    op.create_index("ix_messages_owner_workspace", "messages", ["owner_id", "workspace_id"])

    op.create_table(
        "curriculum_audits",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column("workspace_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("owner_id", sa.Text(), nullable=False),
        sa.Column("syllabus_source_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column(
            "comparison_source_ids",
            postgresql.ARRAY(postgresql.UUID(as_uuid=True)),
            nullable=False,
        ),
        sa.Column("algorithm_version", sa.Text(), nullable=False),
        sa.Column(
            "status",
            sa.Text(),
            nullable=False,
            server_default=sa.text("'processing'"),
        ),
        sa.Column("error_code", sa.Text(), nullable=True),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column(
            "result_json",
            postgresql.JSONB(),
            nullable=False,
            server_default=sa.text("'{}'::jsonb"),
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.CheckConstraint(
            "status IN ('processing','ready','failed')",
            name="ck_curriculum_audits_status_valid",
        ),
        sa.ForeignKeyConstraint(
            ["workspace_id", "owner_id"],
            ["workspaces.id", "workspaces.owner_id"],
            ondelete="CASCADE",
            name="fk_audits_workspace_owner",
        ),
        sa.ForeignKeyConstraint(
            ["syllabus_source_id", "workspace_id", "owner_id"],
            [
                "source_documents.id",
                "source_documents.workspace_id",
                "source_documents.owner_id",
            ],
            ondelete="CASCADE",
            name="fk_audits_syllabus_source_owner",
        ),
    )
    op.execute(
        "CREATE INDEX ix_audits_owner_workspace_created "
        "ON curriculum_audits(owner_id, workspace_id, created_at DESC);"
    )


def downgrade() -> None:
    op.drop_table("curriculum_audits")
    op.drop_table("messages")
    op.drop_table("conversations")
    op.drop_table("chunks")
    op.drop_table("source_documents")
    op.drop_table("stored_objects")
    op.drop_table("workspaces")

    op.execute("DROP TYPE IF EXISTS message_role;")
    op.execute("DROP TYPE IF EXISTS extraction_method;")
    op.execute("DROP TYPE IF EXISTS chunk_content_type;")
    op.execute("DROP TYPE IF EXISTS doc_type;")
    op.execute("DROP TYPE IF EXISTS source_status;")

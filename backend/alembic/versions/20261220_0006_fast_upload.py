"""Private upload reservations and a restartable secondary index."""

from alembic import op

revision = "20261220_0006"
down_revision = "20261215_0005"


def upgrade():
    op.execute("ALTER TABLE chunks ADD COLUMN gemini_embedding vector(768)")
    op.execute("""CREATE TABLE enrichment_jobs (
        source_id uuid PRIMARY KEY REFERENCES source_documents(id) ON DELETE CASCADE,
        attempt int NOT NULL, lease uuid, due timestamptz DEFAULT now(),
        failures int NOT NULL DEFAULT 0, complete boolean NOT NULL DEFAULT false
    )""")
    op.execute("CREATE INDEX enrichment_due ON enrichment_jobs(due) WHERE NOT complete")
    # Keep the cleanup record even if the user deletes the workspace during transfer.
    op.execute("""CREATE TABLE upload_tickets (
        id uuid PRIMARY KEY, workspace_id uuid NOT NULL, owner_id text NOT NULL,
        size_bytes bigint NOT NULL CHECK(size_bytes>0), digest text NOT NULL,
        reuse boolean NOT NULL, claimed boolean DEFAULT false NOT NULL,
        expires timestamptz NOT NULL DEFAULT now()+interval '5 minutes'
    )""")


def downgrade():
    op.drop_table("upload_tickets")
    op.drop_table("enrichment_jobs")
    op.execute("ALTER TABLE chunks DROP COLUMN gemini_embedding")

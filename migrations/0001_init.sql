-- Runs recorded by the n8n Ticket Sync plugin.
-- Unqualified names only: the host sets search_path to plg_<slug>_<hash> for every statement.
CREATE TABLE IF NOT EXISTS n8n_sync_runs (
    id TEXT PRIMARY KEY,
    triggered_by TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed',
    summary TEXT NOT NULL DEFAULT '',
    ticket_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS n8n_sync_runs_created_idx ON n8n_sync_runs (created_at DESC);

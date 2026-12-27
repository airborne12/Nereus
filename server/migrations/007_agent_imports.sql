-- Existing keys may be embedded in public websites. Never upgrade them to private writers.
ALTER TABLE ingest_keys ADD COLUMN target TEXT NOT NULL DEFAULT 'browser'
    CHECK (target IN ('browser', 'agents'));

-- Short-lived operational receipts. Never store request bodies, user file paths, titles,
-- secret values or arbitrary exception messages here.
CREATE TABLE agent_imports (
    id BIGSERIAL PRIMARY KEY,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    setup_id UUID,
    channel TEXT NOT NULL CHECK (channel IN ('upload', 'cli', 'http')),
    environment VARCHAR(32),
    key_id BIGINT REFERENCES ingest_keys(id) ON DELETE SET NULL,
    user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (status IN ('verified', 'imported', 'unchanged', 'rejected', 'failed', 'memories')),
    reason VARCHAR(48),
    session_id VARCHAR(128),
    format VARCHAR(32),
    messages INTEGER,
    events INTEGER,
    branches INTEGER,
    risks INTEGER,
    redactions INTEGER
);
CREATE INDEX agent_imports_recent ON agent_imports (received_at DESC, id DESC);
CREATE INDEX agent_imports_setup ON agent_imports (setup_id, received_at DESC, id DESC)
    WHERE setup_id IS NOT NULL;
CREATE INDEX agent_imports_by_key ON agent_imports (key_id, received_at DESC, id DESC)
    WHERE key_id IS NOT NULL;
CREATE INDEX agent_imports_attention ON agent_imports (received_at DESC, id DESC)
    WHERE reason IS NOT NULL OR status IN ('failed', 'rejected');

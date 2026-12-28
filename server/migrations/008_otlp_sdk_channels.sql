-- Allow first-class SDK and OpenTelemetry (OTLP) channels in import receipts.
ALTER TABLE agent_imports DROP CONSTRAINT IF EXISTS agent_imports_channel_check;
ALTER TABLE agent_imports ADD CONSTRAINT agent_imports_channel_check
    CHECK (channel IN ('upload', 'cli', 'http', 'sdk', 'otlp'));

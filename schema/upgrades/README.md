# Telemetry schema upgrades

## Agent ingestion and existing private shippers

Before starting this version, apply `schema/apply.sh` to the target database. In an existing
installation with current Agent tables, the last five `CREATE TABLE IF NOT EXISTS … LIKE`
statements in [003_agent_tables.sql](../003_agent_tables.sql) add the import staging tables.
Each must match the destination column layout, including on later upgrades. Configure
[read and write privileges](../../README.md#security) for the API and direct importer. Keep
staging tables under the same data protection and retention policies as the destinations.
Do not run the old direct importer concurrently with the new writer for the same sessions.

The server applies [PostgreSQL migration 007](../../server/migrations/007_agent_imports.sql)
on startup. Existing public keys remain valid for the browser SDK. For each workstation
or application, create a private **Agent** key under **Data sources**, update the secret
and download the matching shipper. Verify access and send a sample before resuming imports.
See the [migration and recovery checklist](../../docs/agent-import.md).

## Preserve nested attribute strings

Fresh installations use VARIANT for span events, span links and metric exemplars.
The old ARRAY/STRUCT/MAP columns can lose escapes during JSON Stream Load and return
invalid JSON over MySQL. VARIANT accepts the same Collector payload and preserves
newlines, quotes, backslashes and Unicode.

For an existing installation on Doris 4.1.5 or later:

1. Stop every Collector and other process that writes telemetry to the database.
2. Install the server dependencies and run with Node 24:

   ```sh
   DORIS_HOST=127.0.0.1 DORIS_PORT=9030 DORIS_DB=otel \
     node schema/upgrades/002_complex_attributes.ts --writers-stopped
   ```

   Set DORIS_USER and DORIS_PASSWORD if required. The script preserves table
   partitions, properties, indexes and rows. It compares row counts before each
   atomic table swap. Readers can continue using the original table names.

3. Verify the five changed tables, then restart the writers.

Each original table remains at `<table>_before_complex_variant`, under its existing
retention policy. Keep these backups until verification is complete. The script
skips columns already using VARIANT and refuses to overwrite a backup from an
incomplete attempt. If it fails, inspect the tables before restarting or retrying.

To roll back a completed table while writers are stopped:

```sql
ALTER TABLE otel.otel_traces REPLACE WITH TABLE otel_traces_before_complex_variant
    PROPERTIES('swap' = 'true');
```

Apply the same operation to each changed metric table. After rollback, the backup
name contains the migrated table. A rollback after ingestion resumes needs a plan
to retain the newly ingested rows.

The migration preserves the values already stored. It cannot reconstruct string
characters that were lost before the upgrade; re-export the original telemetry
when those historical values are needed.

## Rename browser sessions to rum_sessions

Browser sessions moved from `otel_sessions` to `rum_sessions`, and their read API from
`/api/sessions` to `/api/rum/sessions`. The SDK's ingestion URL is unchanged. With the server
and every writer stopped, run `schema/upgrades/003_rum_sessions.sql` with `${DB}` replaced by the
database name, then start the new server. Grants on the old table name must be given again on the
new one (`GRANT LOAD_PRIV ON otel.rum_sessions TO ...`).

`schema/apply.sh` stops with a message while `otel_sessions` exists and `rum_sessions` does not,
so a new server never starts on an empty `rum_sessions`. With the Compose deployment, where
`schema-init` runs `apply.sh` on every `docker compose up`:

1. `docker compose stop nereus otel-collector telemetrygen`
2. `docker compose exec doris-fe mysql -h127.0.0.1 -P9030 -uroot -e 'ALTER TABLE otel.otel_sessions RENAME rum_sessions'`
3. Pull the new version and `docker compose up -d`.

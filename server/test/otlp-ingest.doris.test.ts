// End-to-end Doris + PostgreSQL test for native OTLP/HTTP GenAI ingestion, incremental
// multi-batch session growth, inline backend microservice span linking, and JS/Python SDKs.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { AuthStore } from '../src/control/auth/store.ts';
import { ContentStore } from '../src/control/content/store.ts';
import { IngestKeys } from '../src/control/ingest-keys.ts';
import { Doris, configFromEnv } from '../src/db/doris.ts';
import { Leases } from '../src/db/leases.ts';
import { streamLoad, streamLoadConfigFromEnv } from '../src/db/stream-load.ts';
import { createApp } from '../src/server.ts';
import { NereusClient } from '../../sdk/js/index.mjs';
import { freshMetaDb } from './meta-helper.ts';
import { applySchemaFile } from './schema-helper.ts';

const exec = promisify(execFile);

test('JS & Python SDKs stream OTLP spans into Doris otel_traces + agent tables with incremental session growth', {
  skip: !process.env.DORIS_TEST || !process.env.PG_TEST,
}, async () => {
  const db = `nereus_otlp_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const doris = new Doris(configFromEnv());
  const meta = await freshMetaDb();
  let closeServer = async () => {};
  try {
    await doris.query(`CREATE DATABASE ${db}`);
    await applySchemaFile(doris, '001_otel_tables.sql', db);
    await applySchemaFile(doris, '003_agent_tables.sql', db);
    const cfg = streamLoadConfigFromEnv();
    const load = (table: string, label: string, rows: readonly object[]) => streamLoad(cfg, db, table, label, rows);

    const authStore = new AuthStore(meta.pool);
    await authStore.setup('admin@nereus.test', 'Admin', 'test-password-123');
    const keys = new IngestKeys(meta.pool);
    const agentKey = (await keys.create(1, 'otlp-suite', 'agents')).key;

    const app = createApp({
      doris,
      db,
      auth: { store: authStore, secureCookie: false },
      content: new ContentStore(meta.pool),
      ingestKeys: keys,
      reviewLease: () => new Leases(meta.pool),
      agentLoad: load,
    });
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    closeServer = () => new Promise<void>((resolve) => app.close(() => resolve()));
    const baseUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

    // 1. JS SDK multi-step run + correlated microservice span in the same trace
    const sdk = new NereusClient({
      apiKey: agentKey,
      baseUrl,
      serviceName: 'checkout-agent',
      environment: 'staging',
      flushIntervalMs: 0,
    });

    const fakeOpenAI = sdk.wrapOpenAI({
      chat: {
        completions: {
          async create(params: { model: string; messages: { role: string; content: string }[] }) {
            const n = params.messages.length;
            return {
              id: `cmpl-${n}`,
              model: 'gpt-4.1',
              usage: { prompt_tokens: 150, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 100 } },
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: `Reply for ${n} messages` } }],
            };
          },
        },
      },
    });

    // Batch 1: Turn 1
    await sdk.withSession({ sessionId: 'otlp-live-grow-1', traceId: 'abcdef0123456789abcdef0123456789', userId: 'u-1' }, async () => {
      await fakeOpenAI.chat.completions.create({
        model: 'gpt-4.1',
        messages: [{ role: 'user', content: 'Turn 1: check order 77' }],
      });
    });
    await sdk.flush();

    // Downstream microservice HTTP span sharing the exact same traceId sent to /v1/traces
    const microRes = await fetch(`${baseUrl}/v1/traces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentKey}` },
      body: JSON.stringify({
        resourceSpans: [{
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'orders-db-service' } }] },
          scopeSpans: [{
            scope: { name: 'otel-http' },
            spans: [{
              traceId: 'abcdef0123456789abcdef0123456789',
              spanId: '9999888877776666',
              name: 'SELECT * FROM orders WHERE id = 77',
              kind: 3,
              startTimeUnixNano: String(BigInt(Date.now()) * 1_000_000n),
              endTimeUnixNano: String(BigInt(Date.now() + 25) * 1_000_000n),
              status: { code: 2, message: 'Deadlock detected' },
            }],
          }],
        }],
      }),
    });
    assert.equal(microRes.status, 200);

    // Batch 2: Turn 2 for the same sessionId — must merge with Batch 1 in Doris!
    await sdk.withSession({ sessionId: 'otlp-live-grow-1', userId: 'u-1' }, async () => {
      await fakeOpenAI.chat.completions.create({
        model: 'gpt-4.1',
        messages: [
          { role: 'user', content: 'Turn 1: check order 77' },
          { role: 'assistant', content: 'Reply for 1 messages' },
          { role: 'user', content: 'Turn 2: retry order 77' },
        ],
      });
    });
    await sdk.flush();

    const [sess] = await doris.query(`SELECT turns, steps, cache_read_tokens FROM ${db}.agent_sessions WHERE session_id = 'otlp-live-grow-1'`);
    assert.equal(Number(sess!.turns), 2);
    assert.equal(Number(sess!.steps), 2);
    assert.equal(Number(sess!.cache_read_tokens), 200);

    const otelRows = await doris.query(`SELECT service_name, status_code FROM ${db}.otel_traces WHERE trace_id = 'abcdef0123456789abcdef0123456789'`);
    assert.ok(otelRows.some((r: Record<string, unknown>) => r.service_name === 'orders-db-service' && r.status_code === 'STATUS_CODE_ERROR'));

    // 2. Verify hosted SDK endpoints & Python SDK live write
    for (const sdkPath of ['/sdk/nereus.mjs', '/sdk/nereus-sdk.tgz', '/sdk/nereus-python.tar.gz']) {
      const r = await fetch(baseUrl + sdkPath);
      assert.equal(r.status, 200, sdkPath);
    }

    await exec('python3', ['-c', `
import sys
sys.path.insert(0, "sdk/python")
import nereus

nereus.configure(api_key="${agentKey}", base_url="${baseUrl}", service_name="python-live-agent", environment="production")

@nereus.observe(kind="tool")
def query_warehouse(sql: str) -> str:
    return "42 rows"

@nereus.observe(session_id="otlp-python-live-1")
def main():
    return query_warehouse("SELECT count(*) FROM items")

main()
nereus.flush()
`], { cwd: new URL('../../', import.meta.url).pathname });

    const [pySess] = await doris.query(`SELECT service_name, tool_calls FROM ${db}.agent_sessions WHERE session_id = 'otlp-python-live-1'`);
    assert.equal(pySess!.service_name, 'python-live-agent');
    assert.equal(Number(pySess!.tool_calls), 1);
  } finally {
    await closeServer();
    await doris.query(`DROP DATABASE IF EXISTS ${db}`).catch(() => {});
    await doris.close();
    await meta.drop();
  }
});

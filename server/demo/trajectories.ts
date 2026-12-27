// Development-only walkthrough and Playwright fixture. Always use two fresh databases, even
// when DORIS_DB or META_DATABASE_URL points at an existing installation. No external models.
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { importFile } from '../src/cli/import-transcripts.ts';
import { AuthStore } from '../src/control/auth/store.ts';
import { ContentStore } from '../src/control/content/store.ts';
import { configFromEnv, Doris } from '../src/db/doris.ts';
import { metaPoolFromEnv, migrate } from '../src/db/meta.ts';
import { streamLoad, streamLoadConfigFromEnv } from '../src/db/stream-load.ts';
import { Leases } from '../src/db/leases.ts';
import { runRulesOn } from '../src/jobs/rules.ts';
import { IngestKeys } from '../src/rum/http.ts';
import { parseReview, saveReviewSql } from '../src/semantics/trajectory/reviews.ts';
import { treeSql } from '../src/semantics/trajectory/session.ts';
import { createApp } from '../src/server.ts';
import { freshMetaDb } from '../test/meta-helper.ts';
import { applySchemaFile } from '../test/schema-helper.ts';
import { demoMemoryRows, demoTelemetryRows, tasks, writeTask } from './material.ts';

function demoLoader(db: string) {
  const cfg = streamLoadConfigFromEnv();
  return (table: string, label: string, rows: readonly object[]) => streamLoad(cfg, db, table, label, rows);
}

export async function seedDemoData(doris: Doris, db: string, pool: pg.Pool, now = Date.now(), signal?: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), 'nereus-walkthrough-'));
  try {
    const load = demoLoader(db);
    const deps = { doris, db, load, leases: new Leases(pool) };
    for (const task of tasks) {
      signal?.throwIfAborted();
      const report = await importFile(writeTask(dir, task, now), deps);
      if (report.malformed || report.unresolved) throw new Error('Incomplete demo capture ' + task.id);
      // The latest report is still awaiting its scan, to illustrate missing coverage.
      if (task.id !== 'signup') await runRulesOn(deps, task.id);
      if (!task.review) continue;
      const [root] = await doris.query(treeSql(db, task.id).sql);
      const [step] = task.review.step ? await doris.query(`SELECT seq FROM ${db}.agent_events
        WHERE session_id = '${task.id}' AND kind = 'llm_call' AND step = ${task.review.step}`) : [];
      const draft = parseReview({
        ...task.review, sourceVersion: root!.source_version, previous: null, training: task.review.training ?? false,
        evidence: step ? { session: task.id, seq: Number(step.seq) } : null,
      });
      await doris.query(saveReviewSql(db, task.id, randomUUID(), 'reviewer@demo.invalid', draft));
    }
    const telemetry = demoTelemetryRows(now);
    await load('otel_traces', 'demo_otel_traces_' + randomUUID().slice(0, 8), telemetry.spans);
    await load('otel_logs', 'demo_otel_logs_' + randomUUID().slice(0, 8), telemetry.logs);
    const mem = demoMemoryRows(now);
    await load('agent_memories', 'demo_memories_' + randomUUID().slice(0, 8), mem.memories);
    await load('agent_judgments', 'demo_mem_judgments_' + randomUUID().slice(0, 8), mem.judgments);
    return load;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function startDemo(now = Date.now(), port = 0, signal?: AbortSignal, { empty = false } = {}) {
  const webDir = fileURLToPath(new URL('../../web/dist/', import.meta.url));
  await access(join(webDir, 'index.html')).catch(() => { throw new Error('Build the UI first with npm --prefix ../web run build'); });
  const db = 'nereus_walkthrough_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const doris = new Doris(configFromEnv());
  let created = false;
  let meta: Awaited<ReturnType<typeof freshMetaDb>> | undefined;
  let server: Server | undefined;
  async function stop() {
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    try {
      if (created) await doris.query(`DROP DATABASE ${db} FORCE`);
    } finally {
      await Promise.all([doris.close(), meta?.drop()]);
    }
  }
  try {
    await doris.query(`CREATE DATABASE ${db}`);
    created = true;
    for (const file of ['001_otel_tables.sql', '002_rum_sessions.sql', '003_agent_tables.sql']) {
      await applySchemaFile(doris, file, db);
    }
    meta = await freshMetaDb();
    const load = empty ? demoLoader(db) : await seedDemoData(doris, db, meta.pool, now, signal);
    signal?.throwIfAborted();
    const store = new AuthStore(meta.pool);
    server = createApp({ doris, db, auth: { store, secureCookie: false }, content: new ContentStore(meta.pool),
      ingestKeys: new IngestKeys(meta.pool), reviewLease: () => new Leases(meta!.pool), agentLoad: load, webDir });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(port, '127.0.0.1', resolve);
    });
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, db, store, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

if (import.meta.main) {
  if (process.argv.includes('--seed-existing')) {
    const db = process.env.DORIS_DB ?? 'otel';
    const doris = new Doris(configFromEnv());
    const pool = metaPoolFromEnv();
    try {
      await doris.query(`CREATE DATABASE IF NOT EXISTS ${db}`);
      for (const file of ['001_otel_tables.sql', '002_rum_sessions.sql', '003_agent_tables.sql']) {
        await applySchemaFile(doris, file, db);
      }
      await migrate(pool);
      await seedDemoData(doris, db, pool, Date.now());
      console.log(`Seeded 12 showcase trajectory trees, memories and correlated OTel spans into ${db}.`);
    } finally {
      await Promise.all([doris.close(), pool.end()]);
    }
  } else {
    const controller = new AbortController();
    const quit = () => controller.abort();
    process.on('SIGINT', quit);
    process.on('SIGTERM', quit);
    console.log('Importing 12 synthetic tasks into disposable Doris and PostgreSQL databases…');
    try {
      const demo = await startDemo(Date.now(), Number(process.env.DEMO_PORT ?? 0), controller.signal);
      try {
        console.log(`Open ${demo.url} and create a temporary admin. Press Ctrl+C to remove demo data.`);
        if (!controller.signal.aborted) await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
      } finally {
        await demo.stop();
      }
    } catch (e) {
      if (!(e instanceof Error && e.name === 'AbortError')) throw e;
    }
  }
}

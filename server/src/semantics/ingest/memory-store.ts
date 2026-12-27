// Persists agent memory stores into `agent_memories`, writing new versions when content changes,
// marking deleted files as removed, and inferring origin sessions from `agent_messages`.

import type { Doris } from '../../db/doris.ts';
import type { LeaseStore } from '../../db/leases.ts';
import { type MemoryRecord, SCOPE_BYTES } from '../memories/model.ts';
import { inferSourceSql, memoryWords, MIN_WORDS, NO_SOURCE, type Source, sourceOf } from '../memories/source.ts';
import { memoryRow, REMOVED, removedRow, storeVersionsSql } from '../memories/statements.ts';
import { dorisTime } from '../trajectory/model.ts';
import { batches, labelFor, type Load } from './writer.ts';

export const MEMORY_JOB = 'memory-capture';
const LEASE_SECONDS = 300;

export interface MemoryStore { agent: string; scope: string; memories: MemoryRecord[] }
export interface CaptureDeps { doris: Doris; db: string; load: Load; leases?: LeaseStore; now?: () => Date }
export interface CaptureOptions { reinfer?: boolean }
export interface CaptureFailed { store: string; error: string }
export interface CaptureReport { stores: number; written: number; removed: number; unchanged: number; inferred: number; reinferred: number; held: number; failed: CaptureFailed[] }
type Counts = Pick<CaptureReport, 'written' | 'removed' | 'unchanged' | 'inferred' | 'reinferred'>;

class LostLease extends Error {}

const LOCAL_LEASE: LeaseStore = {
  take: async () => true,
  release: async () => {},
};

const unitOf = (s: { agent: string; scope: string }): string => `${s.agent}/${s.scope}`;

async function sourceFor(deps: CaptureDeps, m: MemoryRecord, renew: () => Promise<boolean>): Promise<Source> {
  if (m.source_kind === 'recorded') return { source_session_id: m.source_session_id, source_kind: 'recorded', source_score: null };
  const words = memoryWords(m);
  if (words.length < MIN_WORDS) return NO_SOURCE;
  if (!(await renew())) throw new LostLease();
  return sourceOf(await deps.doris.query(inferSourceSql(deps.db, m, words).sql), words);
}

async function captureStore(deps: CaptureDeps, leases: LeaseStore, store: MemoryStore, at: string, run: string, opts: CaptureOptions): Promise<Counts> {
  const renew = () => leases.take(MEMORY_JOB, unitOf(store), LEASE_SECONDS);
  const stored = new Map((await deps.doris.query(storeVersionsSql(deps.db, store.agent, store.scope).sql)).map((r) => [String(r.name), r]));
  const unique = store.memories.filter((m, i) => store.memories.findIndex((x) => x.name === m.name) === i);
  const changed = unique.filter((m) => String(stored.get(m.name)?.content_hash ?? '') !== m.content_hash);
  const names = new Set(unique.map((m) => m.name));
  const gone = [...stored.values()].filter((r) => !names.has(String(r.name)) && r.content_hash !== REMOVED);
  let sources: Source[] = [];
  for (const m of changed) sources = [...sources, await sourceFor(deps, m, renew)];
  const again = opts.reinfer ? unique.filter((m) => !changed.includes(m) && m.source_kind !== 'recorded' && ['none', 'inferred'].includes(String(stored.get(m.name)?.source_kind))) : [];
  let rewritten: Record<string, unknown>[] = [];
  for (const m of again) {
    const s = await sourceFor(deps, m, renew);
    if (s.source_kind === 'inferred' || stored.get(m.name)?.source_kind === 'inferred') rewritten = [...rewritten, memoryRow(m, String(stored.get(m.name)!.captured_at), s)];
  }
  const rows = [
    ...changed.map((m, i) => memoryRow(m, at, sources[i]!)),
    ...rewritten,
    ...gone.map((r) => removedRow({ agent: store.agent, scope: store.scope, name: String(r.name), location: r.location === null ? null : String(r.location), format: r.format === null ? null : String(r.format) }, at)),
  ];
  for (const [i, part] of batches(rows).entries()) await deps.load('agent_memories', labelFor('agent_memories', unitOf(store), i, part, run), part);
  return {
    written: changed.length, removed: gone.length, unchanged: unique.length - changed.length,
    inferred: sources.filter((s) => s.source_kind === 'inferred').length, reinferred: rewritten.length,
  };
}

export async function captureStores(deps: CaptureDeps, stores: readonly MemoryStore[], opts: CaptureOptions = {}): Promise<CaptureReport> {
  const leases = deps.leases ?? LOCAL_LEASE;
  const at = dorisTime((deps.now ?? (() => new Date()))().toISOString());
  const run = at.replace(/\D/g, '');
  let report: CaptureReport = { stores: 0, written: 0, removed: 0, unchanged: 0, inferred: 0, reinferred: 0, held: 0, failed: [] };
  for (const store of stores) {
    const unit = unitOf(store);
    if (Buffer.byteLength(store.scope) > SCOPE_BYTES) {
      report = { ...report, failed: [...report.failed, { store: unit, error: `the scope is longer than ${SCOPE_BYTES} bytes` }] };
      continue;
    }
    if (!(await leases.take(MEMORY_JOB, unit, LEASE_SECONDS))) {
      report = { ...report, held: report.held + 1 };
      continue;
    }
    try {
      const c = await captureStore(deps, leases, store, at, run, opts);
      report = {
        ...report, stores: report.stores + 1, written: report.written + c.written, removed: report.removed + c.removed,
        unchanged: report.unchanged + c.unchanged, inferred: report.inferred + c.inferred, reinferred: report.reinferred + c.reinferred,
      };
    } catch (e) {
      if (e instanceof LostLease) report = { ...report, held: report.held + 1 };
      else report = { ...report, failed: [...report.failed, { store: unit, error: (e as Error).message }] };
    } finally {
      await leases.release(MEMORY_JOB, unit);
    }
  }
  return report;
}

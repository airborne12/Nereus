// Shared idempotent tree persistence for both CLI transcript imports and live HTTP trajectory ingestion.
import { randomUUID } from 'node:crypto';
import { escape } from 'mysql2';
import type { Doris } from '../../db/doris.ts';
import type { Normalised } from '../trajectory/model.ts';
import { type Branch, sessionRows, totalsFromRows, totalsSql } from './totals.ts';
import { batches, labelFor, type Load, writeBranch } from './writer.ts';

export async function removeTree(doris: Doris, db: string, rootId: string, ids: readonly string[]): Promise<void> {
  if (new Set(ids).size !== ids.length) throw new Error('a branch has the same id as its root');
  const stored = await doris.query(`SELECT session_id, root_id FROM ${db}.agent_sessions WHERE root_id = ${escape(rootId)}
    OR session_id IN (${ids.map((id) => escape(id)).join(', ')})`);
  const conflict = stored.find((s) => s.root_id !== rootId);
  if (conflict) throw new Error(`branch ${conflict.session_id} is already in tree ${conflict.root_id}`);
  const all = [...new Set([rootId, ...ids, ...stored.map((r) => String(r.session_id))])].map((x) => escape(x)).join(', ');
  for (const t of ['agent_sessions', 'agent_events', 'agent_messages', 'agent_contexts']) {
    await doris.query(`DELETE FROM ${db}.${t} WHERE session_id IN (${all})`);
  }
}

export async function storeTree(
  deps: { doris: Doris; db: string; load: Load },
  rootId: string,
  branches: readonly Branch[],
  normalised: readonly Normalised[],
  cursor: string,
  source?: string,
): Promise<{ branches: number; events: number; messages: number }> {
  await removeTree(deps.doris, deps.db, rootId, branches.map((b) => b.record.id));
  const run = randomUUID();
  for (const n of normalised) await writeBranch(deps.load, n, run);
  const totals = totalsFromRows(await deps.doris.query(totalsSql(deps.db, branches.map((b) => b.record.id))));
  const rows = sessionRows(branches, totals, cursor).map((r) => (source ? { ...r, source } : r)).reverse();
  for (const [i, part] of batches(rows).entries()) {
    await deps.load('agent_sessions', labelFor('agent_sessions', rootId, i, part, run), part);
  }
  return {
    branches: branches.length,
    events: normalised.reduce((a, n) => a + n.events.length, 0),
    messages: normalised.reduce((a, n) => a + n.messages.length, 0),
  };
}

// A transcript is a snapshot, often split across many HTTP Stream Loads. Load into private
// staging tables, then publish the whole tree with one Doris DML transaction. A bad branch,
// network interruption or incomplete load must not remove an existing session.
import { randomUUID } from 'node:crypto';
import { escape } from 'mysql2';
import type { Doris } from '../../db/doris.ts';
import type { Normalised } from '../trajectory/model.ts';
import { type Branch, sessionRows, totalsFromRows, totalsSql } from './totals.ts';
import { batches, labelFor, type Load, writeBranch } from './writer.ts';

const list = (ids: Iterable<string>) => [...ids].map((id) => escape(id)).join(', ');

export async function storeTree(
  deps: { doris: Doris; db: string; load: Load },
  rootId: string,
  branches: readonly Branch[],
  normalised: readonly Normalised[],
  cursor: string,
  source?: string,
): Promise<{ branches: number; events: number; messages: number }> {
  const { doris, db } = deps;
  const ids = branches.map((b) => b.record.id);
  if (new Set(ids).size !== ids.length) throw new Error('a branch has the same id as its root');
  const stored = await doris.query(`SELECT session_id, root_id FROM ${db}.agent_sessions WHERE root_id = ${escape(rootId)}
    OR session_id IN (${list(ids)})`);
  const conflict = stored.find((s) => s.root_id !== rootId);
  if (conflict) throw new Error(`branch ${conflict.session_id} is already in tree ${conflict.root_id}`);
  const previous = list(new Set([...ids, ...stored.map((r) => String(r.session_id))]));

  const run = Date.now() + '-' + randomUUID();
  const sessions = new Map(ids.map((id, i) => [id, run + '-' + i]));
  const prompts = new Map<string, string>();
  const counts = new Map<string, number>();
  const stage: Load = (table, label, rows) => {
    const prompt = table === 'agent_prompts';
    const key = prompt ? 'prompt_hash' : 'session_id';
    const mapping = prompt ? prompts : sessions;
    const batch = rows.map((r) => {
      const id = String((r as Record<string, unknown>)[key]);
      if (prompt && !prompts.has(id)) prompts.set(id, run + '-' + prompts.size);
      const staged = mapping.get(id);
      if (!staged) throw new Error('Missing import branch');
      return { ...r, [key]: staged };
    });
    counts.set(table, prompt ? prompts.size : (counts.get(table) ?? 0) + batch.length);
    return deps.load(table.replace('agent_', 'agent_import_'), label, batch);
  };

  const cleanup = () => [...counts.keys()].map((table) => {
    const prompt = table === 'agent_prompts';
    const key = prompt ? 'prompt_hash' : 'session_id';
    const staged = table.replace('agent_', 'agent_import_');
    // Also collect any orphan batches left by an interrupted process. Staging IDs always
    // begin with a millisecond timestamp, independent of the event dates in the transcript.
    const cutoff = escape(String(Date.now() - 86_400_000));
    return { sql: `DELETE FROM ${db}.${staged} WHERE ${key} IN (${list((prompt ? prompts : sessions).values())}) OR ${key} < ${cutoff}` };
  });

  try {
    for (const n of normalised) await writeBranch(stage, n, run);
    const data = await doris.query(totalsSql(db, [...sessions.values()], 'agent_import_'));
    const original = new Map([...sessions].map(([id, staged]) => [staged, id]));
    const totals = totalsFromRows(data.map((r) => ({ ...r, session_id: original.get(String(r.session_id)) })));
    const rows = sessionRows(branches, totals, cursor).map((r) => source ? { ...r, source } : r);
    for (const [i, part] of batches(rows).entries()) {
      await stage('agent_sessions', labelFor('agent_sessions', rootId, i, part, run), part);
    }

    const publish = [...counts].map(([table, expected]) => {
      const prompt = table === 'agent_prompts';
      const key = prompt ? 'prompt_hash' : 'session_id';
      const mapping = prompt ? prompts : sessions;
      const staged = table.replace('agent_', 'agent_import_');
      const cases = [...mapping].map(([id, temp]) => `WHEN ${escape(temp)} THEN ${escape(id)}`).join(' ');
      return {
        sql: `INSERT INTO ${db}.${table} SELECT * REPLACE (CASE ${key} ${cases} END AS ${key})
          FROM ${db}.${staged} WHERE ${key} IN (${list(mapping.values())})`,
        expected,
      };
    });
    const remove = ['agent_sessions', 'agent_events', 'agent_messages', 'agent_contexts'].map((table) =>
      ({ sql: `DELETE FROM ${db}.${table} WHERE session_id IN (${previous})` }));
    remove.push({ sql: `DELETE FROM ${db}.agent_risks WHERE root_id = ${escape(rootId)}` });
    await doris.transaction([...remove, ...publish, ...cleanup()]);
  } catch (error) {
    if (counts.size) await doris.transaction(cleanup()).catch(() => {});
    throw error;
  }
  return { branches: branches.length, events: counts.get('agent_events') ?? 0, messages: counts.get('agent_messages') ?? 0 };
}

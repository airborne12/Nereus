// Writes the rows of one normalised branch to the agent tables in batches. A batch's label is
// derived from the import run and the batch's content, so a batch sent twice in one run is loaded
// once, and a later run always loads; the unique keys make a replaced row harmless.

import type { LoadOutcome } from '../../db/stream-load.ts';
import { sha256 } from '../trajectory/hash.ts';
import type { Normalised } from '../trajectory/model.ts';

export type Load = (table: string, label: string, rows: readonly object[]) => Promise<LoadOutcome>;

export const MAX_ROWS = 5000;
export const MAX_BYTES = 64 * 1024 * 1024;

/** Consecutive groups of at most `maxRows` rows and about `maxBytes` of JSON lines; a larger row goes alone. */
export function batches<T extends object>(rows: readonly T[], maxRows = MAX_ROWS, maxBytes = MAX_BYTES): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  for (const r of rows) {
    const size = Buffer.byteLength(JSON.stringify(r), 'utf8') + 1;
    if (cur.length > 0 && (cur.length >= maxRows || bytes + size > maxBytes)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(r);
    bytes += size;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

export function labelFor(table: string, sessionId: string, index: number, rows: readonly object[], run = ''): string {
  const digest = sha256(`${run}\n${sessionId}\n${index}\n${rows.map((r) => JSON.stringify(r)).join('\n')}`).slice(0, 40);
  return `${table}_${digest}`;
}

export async function writeBranch(load: Load, n: Normalised, run = ''): Promise<{ table: string; rows: number; loaded: number; skipped: number }[]> {
  // Stream Load parses strings in VARIANT columns as JSON documents. A custom
  // tool can take source text, or even the literal string "true". Encode scalar
  // strings as JSON strings so neither strict parsing nor type inference loses them.
  const messages = n.messages.map((r) => typeof r.payload === 'string' ? { ...r, payload: JSON.stringify(r.payload) } : r);
  const events = n.events.map((r) => typeof r.args === 'string' ? { ...r, args: JSON.stringify(r.args) } : r);
  const tables: [string, readonly object[]][] = [
    ['agent_prompts', n.prompts], ['agent_messages', messages], ['agent_events', events], ['agent_contexts', n.contexts],
  ];
  const report: { table: string; rows: number; loaded: number; skipped: number }[] = [];
  for (const [table, rows] of tables) {
    const parts = batches(rows);
    const outcomes: LoadOutcome[] = [];
    for (const [i, part] of parts.entries()) outcomes.push(await load(table, labelFor(table, n.session.id, i, part, run), part));
    report.push({ table, rows: rows.length, loaded: outcomes.filter((o) => o === 'loaded').length, skipped: outcomes.filter((o) => o === 'already-loaded').length });
  }
  return report;
}

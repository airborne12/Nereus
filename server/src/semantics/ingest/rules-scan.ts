// Evaluates all sequence safety rules on one ingested session tree in Doris and writes both
// `agent_risks` rows and `agent_sessions.safety_risks` counts.

import type { Doris } from '../../db/doris.ts';
import { sqlString } from '../search/compile.ts';
import { type Risk, risksOf, RULES, ruleSql } from '../sequences/rules.ts';
import { dorisTime } from '../trajectory/model.ts';
import { sessionId } from '../trajectory/session.ts';
import { batches, labelFor, type Load } from './writer.ts';

export interface RulesScanDeps {
  doris: Doris;
  db: string;
  load: Load;
  now?: () => Date;
}

/** Writes how many risks each session of a tree has; the main session counts the whole tree. */
export function countsSql(db: string, rootId: string, ids: readonly string[], risks: readonly Pick<Risk, 'session_id'>[]): string {
  const own = (id: string) => risks.filter((r) => r.session_id === id).length;
  const counts = ids.map((id) => `WHEN ${sqlString(id)} THEN ${id === rootId ? risks.length : own(id)}`).join(' ');
  return `UPDATE ${db}.agent_sessions SET safety_risks = CASE session_id ${counts} ELSE 0 END WHERE session_id IN (${ids.map((id) => sqlString(id)).join(', ')})`;
}

/** Runs every rule on one tree and replaces its risks; answers how many it found. */
export async function runRulesOn(deps: RulesScanDeps, rootId: string): Promise<number> {
  const { doris, db } = deps;
  const root = sqlString(sessionId(rootId));
  const ids = (await doris.query(`SELECT session_id FROM ${db}.agent_sessions WHERE root_id = ${root}`)).map((r) => String(r.session_id));
  if (!ids.length) return 0;
  const foundAt = dorisTime((deps.now ?? (() => new Date()))().toISOString());
  const perRule = await Promise.all(RULES.map(async (rule) => risksOf(rule, await doris.query(ruleSql(db, rule, ids).sql), { rootId, foundAt })));
  const risks: Risk[] = perRule.flat();
  await doris.query(`DELETE FROM ${db}.agent_risks WHERE root_id = ${root}`);
  const run = foundAt.replace(/\D/g, '');
  for (const [i, part] of batches(risks).entries()) await deps.load('agent_risks', labelFor('agent_risks', rootId, i, part, run), part);
  await doris.query(countsSql(db, rootId, ids, risks));
  return risks.length;
}

// The rules job (spec 6.5): runs the safety rules on the session trees that were imported since
// the rules last ran on them, and writes what they find to `agent_risks`.

import type { Doris } from '../db/doris.ts';
import type { LeaseStore } from '../db/leases.ts';
import { countsSql, runRulesOn } from '../semantics/ingest/rules-scan.ts';
import type { Load } from '../semantics/ingest/writer.ts';
import { sqlString } from '../semantics/search/compile.ts';
import type { Statement } from '../semantics/trajectory/query.ts';
import { sessionId } from '../semantics/trajectory/session.ts';

export { countsSql, runRulesOn };

export const RULES_JOB = 'rules';
const LEASE_SECONDS = 300;
const PASS = 100;

export interface RulesDeps { doris: Doris; db: string; load: Load; leases: LeaseStore; now?: () => Date }
export interface Failed { root: string; error: string }
export interface RulesReport { trees: number; risks: number; held: number; failed: Failed[] }

export function dueSql(db: string, limit: number, skip: readonly string[] = []): Statement {
  const left = skip.length ? ` AND session_id NOT IN (${skip.map(sqlString).join(', ')})` : '';
  return { title: 'Due', sql: `SELECT session_id FROM ${db}.agent_sessions\nWHERE kind = 'main' AND safety_risks IS NULL${left}\nORDER BY last_event_at, session_id\nLIMIT ${Math.trunc(limit)}` };
}

export const allDueSql = (db: string): string => `UPDATE ${db}.agent_sessions SET safety_risks = NULL WHERE kind = 'main'`;

async function stillDue(deps: RulesDeps, rootId: string): Promise<boolean> {
  const rows = await deps.doris.query(`SELECT session_id FROM ${deps.db}.agent_sessions WHERE session_id = ${sqlString(sessionId(rootId))} AND safety_risks IS NULL`);
  return rows.length > 0;
}

export async function runRules(deps: RulesDeps, skip: readonly string[] = []): Promise<RulesReport> {
  const due = (await deps.doris.query(dueSql(deps.db, PASS, skip).sql)).map((r) => String(r.session_id));
  let report: RulesReport = { trees: 0, risks: 0, held: 0, failed: [] };
  for (const rootId of due) {
    if (!(await deps.leases.take(RULES_JOB, rootId, LEASE_SECONDS))) {
      report = { ...report, held: report.held + 1 };
      continue;
    }
    try {
      if (await stillDue(deps, rootId)) {
        const found = await runRulesOn(deps, rootId);
        report = { ...report, trees: report.trees + 1, risks: report.risks + found };
      }
    } catch (e) {
      report = { ...report, failed: [...report.failed, { root: rootId, error: (e as Error).message }] };
    } finally {
      await deps.leases.release(RULES_JOB, rootId);
    }
  }
  return report;
}

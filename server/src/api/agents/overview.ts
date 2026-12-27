import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJson } from '../../control/auth/http.ts';
import type { User } from '../../control/auth/store.ts';
import type { Doris, Row } from '../../db/doris.ts';
import type { LeaseStore } from '../../db/leases.ts';
import { CompileError } from '../../semantics/search/compile.ts';
import { treeRisksSql } from '../../semantics/sequences/risks.ts';
import { latestSessionSql, overviewSql, QUEUE_PAGE, signalSql } from '../../semantics/trajectory/overview.ts';
import { sessionId } from '../../semantics/trajectory/query.ts';
import { historySql, parseReview, saveReviewSql } from '../../semantics/trajectory/reviews.ts';
import { BUCKETS, runtimeSql, telemetrySql, TIMELINE_PAGE, timelineSql } from '../../semantics/trajectory/runtime.ts';
import { contextLossSql } from '../../semantics/trajectory/session.ts';
import { intParam, run, type Send } from './request.ts';

export interface OverviewDeps { doris: Doris; db: string; send: Send; reviewLease?: () => LeaseStore }

export async function overviewRoutes({ doris, db, send, reviewLease }: OverviewDeps, req: IncomingMessage, res: ServerResponse, url: URL, user?: User): Promise<boolean> {
  const p = url.searchParams;
  const from = p.get('from') ?? '';
  const to = p.get('to') ?? '';
  const offset = () => intParam(url, 'offset', 0);
  const cohort = {
    model: p.get('model') ?? undefined,
    version: p.get('version') ?? undefined,
    prompt: p.get('prompt') ?? undefined,
  };
  if (req.method === 'GET' && url.pathname === '/api/agents/overview') {
    const sql = overviewSql(db, from, to, p.get('view') ?? 'all', offset(), p.get('q') ?? '', cohort);
    const { results: [counts, sessions, cohorts, pairs, memories], elapsedMs } = await run(doris, sql);
    // Only pay for a cross-range lookup on an empty, unfiltered queue. A recently
    // backfilled old transcript is different from a brand new workspace.
    const empty = !Number(counts![0]?.all) && (p.get('view') ?? 'all') === 'all'
      && !offset() && !p.get('q') && !Object.values(cohort).some(Boolean);
    const latest = empty ? await run(doris, [latestSessionSql(db)]) : null;
    if (latest) sql.push(latestSessionSql(db));
    send(res, 200, { counts: counts![0], sessions, cohorts: cohorts ?? [], pairs: pairs ?? [], memories: memories ?? [],
      latest: latest ? latest.results[0]?.[0] ?? null : undefined,
      pageSize: QUEUE_PAGE, sql, elapsedMs: elapsedMs + (latest?.elapsedMs ?? 0) });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/agents/runtime') {
    const sql = runtimeSql(db, from, to, p.get('sort') ?? 'tool', cohort);
    const { results: [totals, trend, calls, tools], elapsedMs } = await run(doris, sql);
    send(res, 200, { totals: totals![0], trend, calls, tools: tools ?? [], buckets: BUCKETS, sql, elapsedMs });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/agents/telemetry') {
    const ids = (p.get('traces') ?? '').split(',').filter(Boolean);
    const t = telemetrySql(db, ids);
    const sql = [t.spans, t.logs];
    const { results: [spans, logs], elapsedMs } = await run(doris, sql);
    send(res, 200, { spans, logs, sql, elapsedMs });
    return true;
  }
  const match = /^\/api\/agents\/sessions\/([^/]+)\/(signals|reviews|timeline|context-loss)$/.exec(url.pathname);
  if (!match) return false;
  let raw: string;
  try { raw = decodeURIComponent(match[1]!); } catch { throw new CompileError('bad session id'); }
  const id = sessionId(raw);
  const path = match[2];
  if (path === 'reviews' && req.method === 'POST') {
    if (user?.role !== 'admin') {
      send(res, 403, { error: 'only admins can publish task reviews' });
      return true;
    }
    const draft = parseReview(await readJson(req));
    // An INSERT ... SELECT can race with another writer reading the same previous review.
    // Each request needs its own holder, including two writes sent to the same API process.
    const lease = reviewLease?.();
    if (!lease) {
      send(res, 503, { error: 'Review writes require the metadata database.' });
      return true;
    }
    const unit = db + '/' + id;
    if (!await lease.take('task-review', unit, 300)) {
      send(res, 409, { error: 'Another reviewer is saving this session. Reload it to see the latest decision.' });
      return true;
    }
    const reviewId = randomUUID();
    let current: Row | undefined;
    try {
      await doris.query(saveReviewSql(db, id, reviewId, user.email, draft));
      [current] = await doris.query(historySql(db, id).sql);
    } finally {
      await lease.release('task-review', unit);
    }
    if (current?.review_id !== reviewId || !Number(current.same_source)) {
      send(res, 409, { error: 'The session, evidence or latest review changed. Reload the session and check the selected step.' });
    } else send(res, 201, { review: current });
    return true;
  }
  if (req.method !== 'GET') return false;
  if (path === 'reviews') {
    const sql = [historySql(db, id)];
    const { results: [reviews], elapsedMs } = await run(doris, sql);
    send(res, 200, { reviews, sql, elapsedMs });
  } else if (path === 'timeline') {
    const sql = [timelineSql(db, id, intParam(url, 'turn', 0), offset(), intParam(url, 'focus', 0))];
    const { results: [events], elapsedMs } = await run(doris, sql);
    send(res, 200, { events, pageSize: TIMELINE_PAGE, sql, elapsedMs });
  } else if (path === 'context-loss') {
    const q = p.get('q') ?? '';
    const loss = contextLossSql(db, id, q);
    const sql = [loss.dropped, loss.repeats];
    const { results: [dropped, repeats], elapsedMs } = await run(doris, sql);
    send(res, 200, { query: q.trim(), dropped, repeats, sql, elapsedMs });
  } else {
    const sql = [...signalSql(db, id), treeRisksSql(db, id, true)];
    const { results: [failures, violations, last, flags], elapsedMs } = await run(doris, sql);
    send(res, 200, { failures, violations, flags, last: last![0] ?? null, sql, elapsedMs });
  }
  return true;
}

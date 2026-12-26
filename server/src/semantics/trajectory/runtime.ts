// Runtime health uses event start time. A model or tool called by a child is counted exactly
// once. Includes prefix-cache hit ratio, TTFT, estimated token cost, tool breakdown and OTel trace drill-down.
import { parseTime } from '../search/build.ts';
import { CompileError, sqlString } from '../search/compile.ts';
import { type CohortFilter, cohortConditions } from './overview.ts';
import { CTX_TOKENS } from './pages.ts';
import { sessionId, type Statement, timeLiteral, timeRange } from './query.ts';

export const BUCKETS = 24;
const METERED = "e.kind = 'llm_call' AND e.input_tokens IS NOT NULL AND e.output_tokens IS NOT NULL";
const USAGE = `CASE WHEN ${METERED} THEN ${CTX_TOKENS} + e.output_tokens END`;
const COST_EXPR = `CASE WHEN ${METERED} THEN (
  CASE
    WHEN lower(coalesce(e.model, '')) LIKE '%opus%' THEN e.input_tokens * 15.0 + coalesce(e.cache_read_tokens, 0) * 1.5 + coalesce(e.cache_write_tokens, 0) * 18.75 + e.output_tokens * 75.0
    WHEN lower(coalesce(e.model, '')) LIKE '%haiku%' OR lower(coalesce(e.model, '')) LIKE '%flash%' THEN e.input_tokens * 0.8 + coalesce(e.cache_read_tokens, 0) * 0.08 + coalesce(e.cache_write_tokens, 0) * 1.0 + e.output_tokens * 4.0
    ELSE e.input_tokens * 3.0 + coalesce(e.cache_read_tokens, 0) * 0.3 + coalesce(e.cache_write_tokens, 0) * 3.75 + e.output_tokens * 15.0
  END
) / 1000000.0 END`;

const AGGREGATES = `count(if(e.kind = 'llm_call', 1, NULL)) AS requests,
       count(if(e.kind = 'tool_call', 1, NULL)) AS tools,
       count(if(e.kind = 'tool_call' AND e.status = 'error', 1, NULL)) AS errors,
       count(if(e.kind = 'tool_call' AND e.status IN ('ok', 'error'), 1, NULL)) AS completed,
       count(if(e.kind = 'tool_call', e.duration_us, NULL)) AS timed_tools,
       count(if(e.kind = 'llm_call', e.duration_us, NULL)) AS timed,
       count(if(e.kind = 'llm_call', e.ttft_us, NULL)) AS timed_ttft,
       percentile_approx(if(e.kind = 'llm_call', e.duration_us, NULL), 0.95) AS model_p95,
       percentile_approx(if(e.kind = 'llm_call', e.ttft_us, NULL), 0.95) AS ttft_p95,
       percentile_approx(if(e.kind = 'tool_call', e.duration_us, NULL), 0.95) AS tool_p95,
       count(${USAGE}) AS metered, sum(${USAGE}) AS tokens,
       sum(if(${METERED}, e.cache_read_tokens, NULL)) AS cached, sum(if(${METERED}, e.cache_write_tokens, NULL)) AS written,
       sum(if(${METERED}, e.input_tokens, NULL)) AS inputs, sum(if(${METERED}, e.output_tokens, NULL)) AS outputs,
       round(100 * sum(if(${METERED}, e.cache_read_tokens, 0)) / nullif(sum(if(${METERED}, ${CTX_TOKENS}, 0)), 0), 1) AS cache_hit_pct,
       round(sum(${COST_EXPR}), 4) AS cost_usd`;

export function runtimeSql(db: string, from: string, to: string, sort: string, cohort: CohortFilter = {}): Statement[] {
  if (sort !== 'model' && sort !== 'tool' && sort !== 'tokens' && sort !== 'errors' && sort !== 'cache') {
    throw new CompileError('unknown runtime ranking');
  }
  const range = timeRange(from, to);
  const start = parseTime(from);
  const width = Math.ceil((parseTime(to) - start) / BUCKETS) * 1000;
  const dimConds = cohortConditions(cohort, 'm');
  const treeFilter = dimConds.length
    ? ` AND e.session_id IN (SELECT b.session_id FROM ${db}.agent_sessions b JOIN ${db}.agent_sessions m ON m.session_id = b.root_id WHERE ${dimConds.join(' AND ')})`
    : '';
  const events = `FROM ${db}.agent_events e
WHERE ${range.cond('e.ts')} AND e.kind IN ('llm_call', 'tool_call')${treeFilter}`;
  const kind = sort === 'tool' || sort === 'errors' ? 'tool_call' : 'llm_call';
  const cacheMissTokens = `(coalesce(e.input_tokens, 0) + coalesce(e.cache_write_tokens, 0))`;
  const metric = sort === 'tokens' ? 'tokens' : sort === 'cache' ? 'uncached_tokens' : 'duration_us';
  const measured = sort === 'errors'
    ? "e.status = 'error'"
    : sort === 'tokens' || sort === 'cache'
      ? `${USAGE} IS NOT NULL`
      : 'e.duration_us IS NOT NULL';
  const order = (p: string) => (sort === 'errors' ? '' : p + metric + ' DESC, ') + p + 'ts DESC, ' + p + 'session_id, ' + p + 'seq';
  return [
    { title: 'Runtime health', sql: `SELECT ${AGGREGATES}\n${events}` },
    { title: 'Activity over time', sql: `SELECT floor(microseconds_diff(e.ts, ${timeLiteral(start)}) / ${width}) AS bucket,
       ${AGGREGATES}
${events}
GROUP BY bucket ORDER BY bucket` },
    { title: 'Calls to investigate', sql: `SELECT x.*, s.root_id, s.agent_name, m.title
FROM (
  SELECT e.session_id, e.seq, e.turn, e.step, e.kind, e.parent_seq, e.ts, e.name, e.model,
         left(e.resource, 200) AS resource, e.status, e.duration_us, e.ttft_us, e.trace_id, e.span_id,
         ${USAGE} AS tokens, ${cacheMissTokens} AS uncached_tokens,
         round(100 * coalesce(e.cache_read_tokens, 0) / nullif(${CTX_TOKENS}, 0), 1) AS cache_pct
  FROM ${db}.agent_events e
  WHERE ${range.cond('e.ts')} AND e.kind = '${kind}' AND ${measured}${treeFilter}
  ORDER BY ${order('')} LIMIT 20
) x
JOIN ${db}.agent_sessions s ON s.session_id = x.session_id
JOIN ${db}.agent_sessions m ON m.session_id = s.root_id
ORDER BY ${order('x.')}` },
    { title: 'Tool reliability and latency breakdown', sql: `SELECT coalesce(e.name, 'unknown') AS tool_name,
       count(*) AS calls,
       count(if(e.status = 'error', 1, NULL)) AS errors,
       round(100 * count(if(e.status = 'error', 1, NULL)) / nullif(count(if(e.status IN ('ok', 'error'), 1, NULL)), 0), 1) AS error_pct,
       percentile_approx(e.duration_us, 0.95) AS p95_us,
       count(e.trace_id) AS traced_calls
FROM ${db}.agent_events e
WHERE ${range.cond('e.ts')} AND e.kind = 'tool_call'${treeFilter}
GROUP BY coalesce(e.name, 'unknown')
ORDER BY calls DESC, errors DESC, tool_name
LIMIT 12` },
  ];
}

export const TIMELINE_PAGE = 200;
export function timelineSql(db: string, branch: string, turn: number, offset: number, focus = 0): Statement {
  if (![turn, offset, focus].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new CompileError('bad turn, offset or event');
  const id = sqlString(sessionId(branch));
  const start = focus ? `floor(sum(if(e.seq < ${focus}, 1, 0)) OVER () / ${TIMELINE_PAGE}) * ${TIMELINE_PAGE}` : offset;
  return { title: 'Request and tool dependencies', sql: `WITH events AS (
  SELECT session_id, seq, step, ts, end_ts, kind, parent_seq, name, left(resource, 160) AS resource,
         status, duration_us, ttft_us, trace_id, span_id, result_msg, ctx_exact
  FROM ${db}.agent_events
  WHERE session_id = ${id} AND turn = ${turn} AND kind IN ('llm_call', 'tool_call')
), calls AS (
  SELECT seq, lead(seq) OVER (ORDER BY seq) AS next_seq, lead(ts) OVER (ORDER BY seq) AS next_at,
         lead(ctx_exact) OVER (ORDER BY seq) AS exact_input
  FROM events WHERE kind = 'llm_call'
), used AS (
  SELECT t.seq, t.parent_seq, c.next_seq, c.exact_input, t.end_ts
  FROM events t JOIN calls c ON t.parent_seq = c.seq
  JOIN ${db}.agent_contexts r ON r.session_id = t.session_id AND r.seq = c.next_seq
    AND r.rel = 'in' AND t.result_msg BETWEEN r.from_msg AND r.to_msg
  WHERE t.kind = 'tool_call' AND t.end_ts <= c.next_at
), links AS (
  SELECT seq, next_seq, exact_input, end_ts = max(end_ts) OVER (PARTITION BY parent_seq) AS last_result,
         count(*) OVER (PARTITION BY parent_seq) AS siblings,
         lag(end_ts) OVER (PARTITION BY parent_seq ORDER BY end_ts, seq) AS prior_result,
         count(*) OVER (PARTITION BY parent_seq, end_ts) AS tied
  FROM used
), step_wait AS (
  SELECT parent_seq, max(duration_us) AS max_tool_us,
         max(if(name = 'Agent', duration_us, 0)) AS max_agent_us
  FROM events WHERE kind = 'tool_call' GROUP BY parent_seq
), totals AS (
  SELECT sum(if(e.kind = 'llm_call', coalesce(e.duration_us, 0), 0)) AS llm_us,
         sum(if(e.kind = 'llm_call', coalesce(w.max_tool_us, 0), 0)) AS tool_wall_us,
         sum(if(e.kind = 'llm_call', coalesce(w.max_agent_us, 0), 0)) AS subagent_wall_us
  FROM events e LEFT JOIN step_wait w ON w.parent_seq = e.seq
), numbered AS (
  SELECT e.*, l.next_seq, l.exact_input, l.last_result, l.siblings,
         if(l.last_result AND l.tied = 1, microseconds_diff(e.end_ts, l.prior_result), NULL) AS gap_to_previous_us,
         min(e.ts) OVER () AS first_at, max(coalesce(e.end_ts, e.ts)) OVER () AS last_at, count(*) OVER () AS total,
         tot.llm_us, tot.tool_wall_us, tot.subagent_wall_us,
         row_number() OVER (ORDER BY e.seq) - 1 AS pos, ${start} AS page_start
  FROM events e LEFT JOIN links l ON l.seq = e.seq CROSS JOIN totals tot
)
SELECT * FROM numbered WHERE pos >= page_start AND pos < page_start + ${TIMELINE_PAGE}
ORDER BY seq` };
}

const TRACE_ID = /^[0-9a-fA-F]{16,64}$/;

/** Joins agent tool/LLM trace_ids directly against Doris `otel_traces` and `otel_logs` in the same warehouse. */
export function telemetrySql(db: string, rawIds: readonly string[]): { spans: Statement; logs: Statement } {
  const clean = [...new Set(rawIds.map((x) => x.trim()).filter(Boolean))];
  if (clean.length === 0 || clean.length > 20 || !clean.every((id) => TRACE_ID.test(id))) {
    throw new CompileError('provide 1 to 20 valid hex trace IDs');
  }
  const inList = clean.map((id) => sqlString(id)).join(', ');
  return {
    spans: {
      title: 'Correlated OTel backend spans',
      sql: `SELECT trace_id, span_id, parent_span_id, service_name, span_name, span_kind,
       timestamp, duration, status_code, left(status_message, 300) AS status_message
FROM ${db}.otel_traces
WHERE trace_id IN (${inList})
ORDER BY timestamp, duration DESC
LIMIT 100`,
    },
    logs: {
      title: 'Correlated OTel backend logs',
      sql: `SELECT trace_id, span_id, timestamp, service_name, severity_text, left(body, 400) AS body
FROM ${db}.otel_logs
WHERE trace_id IN (${inList})
ORDER BY timestamp
LIMIT 50`,
    },
  };
}

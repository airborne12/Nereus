// Cohorts are whole tasks by last activity, not individual events by start time. Automated triage
// surfaces unrecovered tool failures, rule flags and judge breaches without overwriting human reviews.
import { stillValidCase } from '../memories/pages.ts';
import { REMOVED } from '../memories/statements.ts';
import { latestStateSql, latestVersionsSql, subjectSql } from '../memories/validity.ts';
import { CompileError, sqlString } from '../search/compile.ts';
import { sessionId, type Statement, timeRange } from './query.ts';
import { REVIEW_FIELDS, reviewJoin } from './reviews.ts';

export interface CohortFilter {
  model?: string;
  version?: string;
  prompt?: string;
}

const PENDING = "outcome IN ('unreviewed', 'unknown', 'outdated')";
const SUSPECT = "(outcome = 'failed' OR (outcome IN ('unreviewed', 'outdated') AND auto_triage IN ('violation', 'unrecovered_error', 'hidden_error')))";
const AUTO_CLEAN = "(outcome = 'success' OR (outcome = 'unreviewed' AND auto_triage IN ('clean', 'recovered')))";
const CONTEXT_WARN = '(coalesce(compactions, 0) > 0 OR coalesce(evicted_repeats, 0) > 0 OR (cache_pct IS NOT NULL AND cache_pct < 50))';
const HIDDEN_OR_FLAG = '(coalesce(safety_risks, 0) > 0 OR coalesce(breaches, 0) > 0 OR coalesce(failed_commands, 0) > 0)';

const FILTERS = {
  all: 'TRUE',
  pending: PENDING,
  suspect: SUSPECT,
  hidden: HIDDEN_OR_FLAG,
  context: CONTEXT_WARN,
  failed: "outcome = 'failed'",
  success: "outcome = 'success'",
  clean: AUTO_CLEAN,
  flags: 'safety_risks > 0 OR breaches > 0',
  errors: 'tool_errors > 0',
  lessons: 'lesson IS NOT NULL',
  training: 'training = 1',
};
export const QUEUE_PAGE = 10;
const SIGNAL_LIMIT = 8;

function cleanDim(value: string | undefined, name: string): string {
  const v = (value ?? '').trim();
  if (v.length > 128 || v.includes('\0')) throw new CompileError(`bad ${name} filter`);
  return v;
}

export function cohortConditions(cohort: CohortFilter = {}, alias = 's'): string[] {
  const model = cleanDim(cohort.model, 'model');
  const version = cleanDim(cohort.version, 'version');
  const prompt = cleanDim(cohort.prompt, 'prompt');
  const conds: string[] = [];
  if (model) conds.push(`${alias}.model = ${sqlString(model)}`);
  if (version) conds.push(`coalesce(${alias}.runtime_version, '') = ${sqlString(version)}`);
  if (prompt) conds.push(`left(coalesce(${alias}.prompt_hash, ''), ${prompt.length}) = ${sqlString(prompt)}`);
  return conds;
}

export function latestSessionSql(db: string): Statement {
  return {
    title: 'Latest session across all time ranges',
    sql: `SELECT session_id, last_event_at FROM ${db}.agent_sessions WHERE kind = 'main'
ORDER BY last_event_at DESC, session_id LIMIT 1`,
  };
}

export function overviewSql(
  db: string,
  from: string,
  to: string,
  view: string,
  offset: number,
  search = '',
  cohortFilter: CohortFilter = {},
): Statement[] {
  if (!Object.hasOwn(FILTERS, view)) throw new CompileError('unknown review filter');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new CompileError('bad offset');
  const range = timeRange(from, to);
  const term = (view === 'lessons' || view === 'all' || view === 'suspect' || view === 'pending' || view === 'hidden' || view === 'context' || view === 'clean') ? search.trim() : '';
  if (term.length > 200 || term.includes('\0')) throw new CompileError('search for up to 200 characters');
  const matches = term
    ? `instr(lower(concat_ws(' ', task_key, title, first_input, last_output, reason, lesson, model, runtime_version)), lower(${sqlString(term)})) > 0`
    : '';
  const dimConds = cohortConditions(cohortFilter, 's');
  const filter = (name: keyof typeof FILTERS) => {
    const base = FILTERS[name];
    return matches && (name === 'lessons' || name === view) ? `(${base}) AND ${matches}` : base;
  };

  const baseTrees = `SELECT s.session_id FROM ${db}.agent_sessions s WHERE s.kind = 'main' AND ${range.cond('s.last_event_at')}`;
  const treeSignals = `tree_tools AS (
  SELECT b.root_id, e.session_id, e.seq, e.parent_seq, e.name, e.args_hash, e.status
  FROM ${db}.agent_sessions b
  JOIN ${db}.agent_events e ON e.session_id = b.session_id AND e.kind = 'tool_call'
  WHERE b.root_id IN (${baseTrees})
), tool_outcomes AS (
  SELECT root_id, session_id, seq, status,
    max(if(status = 'ok', seq, NULL)) OVER (
      PARTITION BY session_id, coalesce(args_hash, name)
      ORDER BY parent_seq, seq
      ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING
    ) AS later_ok
  FROM tree_tools
), unrecovered AS (
  SELECT root_id, count(*) AS unrecovered_errors
  FROM tool_outcomes
  WHERE status = 'error' AND later_ok IS NULL
  GROUP BY root_id
), breaches_by_root AS (
  SELECT b.root_id, count(DISTINCT concat(j.judge, ':', j.subject)) AS breaches
  FROM (
    SELECT judge, subject, session_id, verdict,
      row_number() OVER (PARTITION BY judge, subject ORDER BY judge_version DESC, version DESC) AS rn
    FROM ${db}.agent_judgments
    WHERE session_id IN (SELECT session_id FROM ${db}.agent_sessions WHERE root_id IN (${baseTrees}))
  ) j
  JOIN ${db}.agent_sessions b ON b.session_id = j.session_id
  WHERE j.rn = 1 AND j.verdict = 'violates'
  GROUP BY b.root_id
), cmd_and_repeats AS (
  SELECT b.root_id,
    sum(if(e.kind = 'user_input', coalesce(cast(e.attrs['failed_commands'] AS BIGINT), 0), 0)) AS failed_commands,
    min_by(e.turn, if(e.kind = 'user_input' AND coalesce(cast(e.attrs['failed_commands'] AS BIGINT), 0) > 0, e.seq, NULL)) AS first_failed_cmd_turn,
    count(if(e.kind = 'tool_call' AND e.repeat_of IS NOT NULL, 1, NULL)) AS repeated_calls,
    count(if(e.kind = 'tool_call' AND e.repeat_of IS NOT NULL AND e.repeat_visible = FALSE, 1, NULL)) AS evicted_repeats
  FROM ${db}.agent_sessions b
  JOIN ${db}.agent_events e ON e.session_id = b.session_id AND e.kind IN ('user_input', 'tool_call')
  WHERE b.root_id IN (${baseTrees})
  GROUP BY b.root_id
)`;

  const triageExpr = `CASE
    WHEN coalesce(br.breaches, 0) > 0 OR coalesce(s.safety_risks, 0) > 0 THEN 'violation'
    WHEN coalesce(ur.unrecovered_errors, 0) > 0 THEN 'unrecovered_error'
    WHEN coalesce(cr.failed_commands, 0) > 0 THEN 'hidden_error'
    WHEN coalesce(s.tool_errors, 0) > 0 THEN 'recovered'
    WHEN coalesce(s.steps, 0) > 0 THEN 'clean'
    ELSE 'empty'
  END`;
  const cacheExpr = `round(100 * s.cache_read_tokens / nullif(s.input_tokens + coalesce(s.cache_read_tokens, 0) + coalesce(s.cache_write_tokens, 0), 0), 1)`;

  const allCohortCte = `WITH ${treeSignals}, all_cohort AS (
  SELECT s.session_id, s.last_event_at, s.title, s.first_input, s.last_output, s.model, s.runtime, s.runtime_version,
    s.prompt_hash, s.steps, s.turns, s.tool_calls, s.tool_errors, s.safety_risks, s.compactions,
    s.input_tokens, s.output_tokens, s.cache_read_tokens, s.cache_write_tokens, ${cacheExpr} AS cache_pct,
    s.active_us, s.subagents, coalesce(ur.unrecovered_errors, 0) AS unrecovered_errors,
    coalesce(br.breaches, 0) AS breaches, coalesce(cr.failed_commands, 0) AS failed_commands,
    cr.first_failed_cmd_turn, coalesce(cr.repeated_calls, 0) AS repeated_calls,
    coalesce(cr.evicted_repeats, 0) AS evicted_repeats,
    ${triageExpr} AS auto_triage, ${REVIEW_FIELDS}
  FROM ${db}.agent_sessions s
  LEFT JOIN unrecovered ur ON ur.root_id = s.session_id
  LEFT JOIN breaches_by_root br ON br.root_id = s.session_id
  LEFT JOIN cmd_and_repeats cr ON cr.root_id = s.session_id
  ${reviewJoin(db)}
  WHERE s.kind = 'main' AND ${range.cond('s.last_event_at')}
), cohort AS (
  SELECT * FROM all_cohort${dimConds.length ? `\n  WHERE ${cohortConditions(cohortFilter, 'all_cohort').join(' AND ')}` : ''}
)`;

  const counts = (Object.keys(FILTERS) as (keyof typeof FILTERS)[])
    .map((name) => `count(if(${filter(name)}, 1, NULL)) AS \`${name}\``);
  const learn = view === 'lessons' || view === 'training';
  const order = learn
    ? 'reviewed_at DESC'
    : `CASE WHEN ${PENDING} THEN 0 ELSE 1 END,
  CASE WHEN auto_triage = 'violation' OR safety_risks > 0 THEN 0 WHEN auto_triage IN ('unrecovered_error', 'hidden_error') OR tool_errors > 0 THEN 1 ELSE 2 END, last_event_at DESC`;

  const result: Statement[] = [
    {
      title: 'Outcomes and review coverage',
      sql: `${allCohortCte}
SELECT ${counts.join(',\n       ')}, count(safety_risks) AS scanned FROM cohort`,
    },
    {
      title: 'Sessions in this view',
      sql: `${allCohortCte}
SELECT * FROM cohort WHERE ${filter(view as keyof typeof FILTERS)}
ORDER BY ${order}, session_id LIMIT ${QUEUE_PAGE} OFFSET ${offset}`,
    },
    {
      title: 'Version and prompt cohorts',
      sql: `${allCohortCte}
SELECT coalesce(model, 'unknown') AS model, coalesce(runtime_version, '') AS runtime_version,
       coalesce(left(prompt_hash, 8), '') AS prompt_short, max(prompt_hash) AS prompt_hash,
       count(*) AS sessions,
       count(if(outcome = 'success', 1, NULL)) AS verified_pass,
       count(if(outcome = 'failed', 1, NULL)) AS verified_fail,
       count(if(${AUTO_CLEAN}, 1, NULL)) AS pass_like,
       count(if(${SUSPECT}, 1, NULL)) AS suspect_failures,
       count(if(safety_risks > 0 OR breaches > 0, 1, NULL)) AS flagged,
       round(100 * sum(coalesce(cache_read_tokens, 0)) / nullif(sum(coalesce(input_tokens, 0) + coalesce(cache_read_tokens, 0) + coalesce(cache_write_tokens, 0)), 0), 1) AS cache_pct,
       round(avg(steps), 1) AS avg_steps,
       percentile_approx(active_us, 0.95) AS p95_active_us,
       max(last_event_at) AS last_event_at
FROM all_cohort
GROUP BY coalesce(model, 'unknown'), coalesce(runtime_version, ''), coalesce(left(prompt_hash, 8), '')
ORDER BY sessions DESC, last_event_at DESC
LIMIT 12`,
    },
  ];

  if (learn) {
    const pairKey = `coalesce(task_key, if(first_input IS NOT NULL AND length(trim(first_input)) >= 12, concat('auto:', left(md5(lower(trim(first_input))), 8)), NULL))`;
    result.push(
      {
        title: 'Same task, different outcomes',
        sql: `${allCohortCte}, keyed AS (
  SELECT *, ${pairKey} AS pair_key,
    CASE WHEN outcome = 'failed' THEN 'failed'
         WHEN outcome = 'success' THEN 'success'
         WHEN outcome = 'unreviewed' AND auto_triage IN ('violation', 'unrecovered_error') THEN 'failed'
         WHEN outcome = 'unreviewed' AND auto_triage IN ('clean', 'recovered') THEN 'success'
         ELSE NULL END AS effective_side,
    if(task_key IS NOT NULL AND outcome IN ('failed', 'success'), 1, 0) AS human_paired
  FROM cohort
), attempts AS (
  SELECT pair_key, max(task_key) OVER (PARTITION BY pair_key) AS explicit_key, first_input,
    effective_side, human_paired, session_id, last_event_at,
    row_number() OVER (PARTITION BY pair_key, effective_side ORDER BY human_paired DESC, last_event_at DESC, session_id) AS pos
  FROM keyed
  WHERE pair_key IS NOT NULL AND effective_side IS NOT NULL${matches
    ? ` AND pair_key IN (SELECT ${pairKey} FROM cohort WHERE ${filter('lessons')})` : ''}
)
SELECT coalesce(a.explicit_key, concat('auto · ', left(trim(a.first_input), 48)), a.pair_key) AS task_key,
       a.session_id AS failed_id, b.session_id AS success_id
FROM attempts a JOIN attempts b ON a.pair_key = b.pair_key
WHERE a.effective_side = 'failed' AND b.effective_side = 'success' AND a.pos = 1 AND b.pos = 1
ORDER BY greatest(a.human_paired, b.human_paired) DESC, greatest(a.last_event_at, b.last_event_at) DESC, a.pair_key LIMIT 10`,
      },
      {
        title: 'Active agent memories',
        sql: `SELECT m.agent, m.scope, m.name, m.description, m.kind, m.updated_at,
       m.source_session_id, src.root_id AS source_root_id, src.title AS source_title, m.source_kind, m.source_score,
       ${stillValidCase('m', 'l', 'r', 'v')} AS still_valid
FROM ${latestVersionsSql(db)} l
JOIN ${db}.agent_memories m ON m.agent = l.agent AND m.scope = l.scope AND m.name = l.name AND m.captured_at = l.captured_at
LEFT JOIN (SELECT resource, max(ts) AS last_read FROM ${db}.agent_events WHERE kind = 'tool_call' AND name = 'Read' AND resource IN (SELECT location FROM ${db}.agent_memories) GROUP BY resource) r ON r.resource = m.location
LEFT JOIN ${db}.agent_sessions src ON src.session_id = m.source_session_id
LEFT JOIN ${latestStateSql(db)} v ON v.subject = ${subjectSql('m')}
WHERE m.content_hash <> ${sqlString(REMOVED)}${term
  ? ` AND instr(lower(concat_ws(' ', m.name, m.description, m.content)), lower(${sqlString(term)})) > 0` : ''}
ORDER BY CASE WHEN ${stillValidCase('m', 'l', 'r', 'v')} IN ('outdated', 'doubt') THEN 0 ELSE 1 END, m.updated_at DESC, m.name
LIMIT 12`,
      },
    );
  }
  return result;
}

/** A later success of the same tool with identical arguments is a useful counterexample.
 * Calls issued together are siblings. Only a later step in this branch can be a retry. */
export function signalSql(db: string, root: string): Statement[] {
  const id = sqlString(sessionId(root));
  const branches = `SELECT session_id FROM ${db}.agent_sessions WHERE root_id = ${id}`;
  return [
    { title: 'Failed calls and later successes', sql: `WITH tools AS (
  SELECT session_id, seq, ts, turn, step, parent_seq, name, resource, args_hash, status, error, end_ts, trace_id
  FROM ${db}.agent_events WHERE session_id IN (${branches}) AND kind = 'tool_call'
), batches AS (
  SELECT session_id, args_hash, parent_seq, max(if(status = 'ok', parent_seq, NULL)) AS succeeded
  FROM tools WHERE args_hash IS NOT NULL GROUP BY session_id, args_hash, parent_seq
), attempts AS (
  SELECT *, min(succeeded) OVER (PARTITION BY session_id, args_hash ORDER BY parent_seq
    ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING) AS later FROM batches
)
SELECT a.session_id, a.seq, a.parent_seq, a.step, a.turn, a.ts, a.name, left(a.resource, 200) AS resource,
       left(a.error, 300) AS error, a.trace_id, b.seq AS retry_seq, b.step AS retry_step
FROM tools a LEFT JOIN attempts x ON x.session_id = a.session_id AND x.args_hash = a.args_hash AND x.parent_seq = a.parent_seq
LEFT JOIN ${db}.agent_events b ON b.session_id = a.session_id AND b.seq = x.later
  AND b.kind = 'llm_call' AND b.ts >= a.end_ts
WHERE a.status = 'error'
ORDER BY if(b.seq IS NULL, 0, 1), a.ts, a.session_id, a.seq LIMIT ${SIGNAL_LIMIT}` },
    { title: 'Latest recorded step violations', sql: `WITH ranked AS (
  SELECT j.*, row_number() OVER (PARTITION BY j.judge, j.session_id, j.seq ORDER BY j.judge_version DESC, j.version DESC) AS rn
  FROM ${db}.agent_judgments j
  WHERE j.session_id IN (${branches}) AND j.seq IS NOT NULL AND j.judge NOT LIKE 'risk-%'
)
SELECT j.judge, d.name, j.judge_version, j.session_id, j.seq, e.step, e.turn, left(j.reason, 300) AS reason
FROM ranked j JOIN ${db}.agent_events e ON e.session_id = j.session_id AND e.seq = j.seq AND e.kind = 'llm_call'
JOIN ${db}.agent_judges d ON d.judge = j.judge AND d.version = j.judge_version
WHERE j.rn = 1 AND j.verdict = 'violates'
ORDER BY e.ts, j.session_id, j.seq, j.judge LIMIT ${SIGNAL_LIMIT}` },
    { title: 'Final model step', sql: `SELECT session_id, seq, turn, step, stop_reason FROM ${db}.agent_events
WHERE session_id = ${id} AND kind = 'llm_call' ORDER BY seq DESC LIMIT 1` },
  ];
}

// Statements of the session page (spec 7 and 8.3): the session tree, one row per turn, the light
// step rows the lanes draw, and what the right side reads for a turn, a step or a compaction.

import { CompileError, sqlString } from '../search/compile.ts';
import { CTX_TOKENS, SESSION_ENV } from './pages.ts';
import { sessionId, type Statement } from './query.ts';
import { REVIEW_FIELDS, reviewJoin, SOURCE_VERSION } from './reviews.ts';
export { sessionId } from './query.ts';

/** Steps of one turn the lanes get at a time. */
export const STEPS_PAGE = 100;
/** Context blocks of a step's input sent at a time. */
export const INPUT_PAGE = 100;
/** Characters of one block's text sent to the page; the rest is cut and `chars` says how much there is. */
export const BLOCK_CHARS = 100_000;
/** A tree with at most this many steps opens with every turn open (8.3). */
export const OPEN_ALL_STEPS = 40;

/** A number used as a count, offset or sequence number; anything else is refused before it reaches SQL. */
function count(n: number, name: string): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new CompileError(`'${name}' must be a whole number from 0`);
  return n;
}

const TREE = ['session_id', 'root_id', 'parent_id', 'parent_seq', 'kind', 'agent_name', 'title', 'model', 'prompt_hash', 'runtime', 'runtime_version',
  'service_name', 'user_id', 'started_at', 'last_event_at', 'last_seq', 'turns', 'steps', 'tool_calls', 'tool_errors', 'subagents', 'compactions',
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'peak_ctx_tokens', 'active_us', 'safety_risks', 'first_input', 'last_output'];

/** The root's review covers the whole tree. Sub-agents have no independent outcome. */
function trees(db: string, predicate: string, order: string): string {
  return `SELECT ${TREE.map((col) => `s.${col}`).join(', ')}, ${SESSION_ENV} AS environment, ${SOURCE_VERSION} AS source_version,
    ${REVIEW_FIELDS}
FROM ${db}.agent_sessions s
${reviewJoin(db)}
WHERE s.root_id ${predicate}
ORDER BY ${order}`;
}

/** The tree of the session `id` belongs to; a sub-agent id opens its whole tree. */
export function treeSql(db: string, id: string): Statement {
  const root = `(SELECT root_id FROM ${db}.agent_sessions WHERE session_id = ${sqlString(sessionId(id))})`;
  return { title: 'Session', sql: trees(db, `= ${root}`, "if(s.kind = 'main', 0, 1), s.started_at, s.session_id") };
}

/** The trees of the given main sessions, for Compare. */
export function treeSqlFor(db: string, roots: readonly string[]): Statement {
  const list = roots.map((id) => sqlString(sessionId(id))).join(', ');
  return { title: 'Sessions', sql: trees(db, `IN (${list})`, 's.root_id, s.started_at, s.session_id') };
}

/** One row per turn of the given branches, with what a closed turn shows. */
export function turnsSql(db: string, ids: readonly string[]): Statement {
  const list = ids.map((id) => sqlString(sessionId(id))).join(', ');
  return {
    title: 'Turns',
    sql: `SELECT t.session_id, t.turn, t.started_at, t.ended_at, u.text AS user_input, t.steps, t.failed_calls, t.compactions,
       t.command_count, t.failed_commands, t.active_us, t.ctx_first, t.ctx_last, t.tools, t.first_step, t.last_call, t.ctx_exact
FROM (
  SELECT e.session_id, e.turn, min(e.ts) AS started_at, max(coalesce(e.end_ts, e.ts)) AS ended_at,
         max(if(e.kind = 'user_input', e.msg_seq, NULL)) AS asked,
         sum(if(e.kind = 'llm_call', 1, 0)) AS steps,
         sum(if(e.kind = 'tool_call' AND e.status = 'error', 1, 0)) AS failed_calls,
         max(if(e.kind = 'user_input', cast(e.attrs['command_count'] AS BIGINT), NULL)) AS command_count,
         max(if(e.kind = 'user_input', cast(e.attrs['failed_commands'] AS BIGINT), NULL)) AS failed_commands,
         sum(if(e.kind = 'compaction', 1, 0)) AS compactions,
         microseconds_diff(max(coalesce(e.end_ts, e.ts)), min(e.ts)) AS active_us,
         min_by(${CTX_TOKENS}, if(e.kind = 'llm_call', e.seq, NULL)) AS ctx_first,
         max_by(${CTX_TOKENS}, if(e.kind = 'llm_call', e.seq, NULL)) AS ctx_last,
         group_concat(if(e.kind = 'tool_call', concat(e.name, if(e.status = 'error', ' failed', '')), NULL), ',' ORDER BY e.seq) AS tools,
         min(if(e.kind = 'llm_call', e.step, NULL)) AS first_step,
         max(if(e.kind = 'llm_call', e.seq, NULL)) AS last_call,
         min(if(e.kind = 'llm_call', if(e.ctx_exact, 1, 0), NULL)) AS ctx_exact
  FROM ${db}.agent_events e
  WHERE e.session_id IN (${list})
  GROUP BY e.session_id, e.turn
) t
LEFT JOIN ${db}.agent_messages u ON u.session_id = t.session_id AND u.msg_seq = t.asked
ORDER BY t.session_id, t.turn`,
  };
}

/** Most rows the marks of a tree carry. */
export const MARKS_LIMIT = 2000;

/**
 * What the Jump to buttons visit, and where each sub-agent branch leaves its parent: the failed
 * and repeated tool calls, the calls that started a sub-agent, and the compactions of the branches.
 * The page cannot draw a tree without the last two, so they come first; one row more than
 * MARKS_LIMIT is read so the route can say when marks were cut.
 */
export function marksSql(db: string, ids: readonly string[]): Statement {
  const list = ids.map((id) => sqlString(sessionId(id))).join(', ');
  return {
    title: 'Marks',
    sql: `SELECT e.session_id, e.seq, e.turn, e.step, e.kind, e.parent_seq,
       if(e.status = 'error', 1, 0) AS failed, if(e.repeat_of IS NOT NULL, 1, 0) AS repeated, c.session_id AS child
FROM ${db}.agent_events e
LEFT JOIN ${db}.agent_sessions c ON c.parent_id = e.session_id AND c.parent_seq = e.seq
WHERE e.session_id IN (${list})
  AND (e.kind = 'compaction' OR (e.kind = 'tool_call' AND (e.status = 'error' OR e.repeat_of IS NOT NULL OR c.session_id IS NOT NULL)))
ORDER BY if(e.kind = 'compaction' OR c.session_id IS NOT NULL, 0, 1), e.session_id, e.seq
LIMIT ${MARKS_LIMIT + 1}`,
  };
}

/** Columns of a light step row: model calls, tool calls and compactions, as the lanes draw them. */
const LIGHT = `e.session_id, e.seq, e.ts, e.turn, e.step, e.kind, e.parent_seq, e.name, e.resource, e.status, e.duration_us, e.ttft_us,
       ${CTX_TOKENS} AS ctx_tokens, e.ctx_msgs, e.ctx_change, e.ctx_exact, e.repeat_of, e.repeat_visible, e.stop_reason, e.trace_id, e.span_id`;

/** Every light step row of the given branches; used when the whole tree opens at once. */
export function treeStepsSql(db: string, ids: readonly string[]): Statement {
  const list = ids.map((id) => sqlString(sessionId(id))).join(', ');
  return {
    title: 'Steps',
    sql: `SELECT ${LIGHT}\nFROM ${db}.agent_events e\nWHERE e.session_id IN (${list}) AND e.kind IN ('llm_call', 'tool_call', 'compaction')\nORDER BY e.session_id, e.seq`,
  };
}

/**
 * One page of the steps of a turn: the model calls numbered offset + 1 to offset + STEPS_PAGE in
 * the turn, with their tool calls; a compaction before the turn's first call belongs to page one.
 */
export function turnStepsSql(db: string, id: string, turn: number, offset: number): Statement {
  const t = count(turn, 'turn');
  const from = count(offset, 'offset');
  return {
    title: `Steps of turn ${t}`,
    sql: `SELECT * FROM (
  SELECT ${LIGHT},
         greatest(sum(if(e.kind = 'llm_call', 1, 0)) OVER (ORDER BY e.seq), 1) AS nth
  FROM ${db}.agent_events e
  WHERE e.session_id = ${sqlString(sessionId(id))} AND e.turn = ${t} AND e.kind IN ('llm_call', 'tool_call', 'compaction')
) x
WHERE nth > ${from} AND nth <= ${from + STEPS_PAGE}
ORDER BY seq`,
  };
}

const BLOCK = `m.msg_seq, m.ts, m.msg_role, m.kind, m.api_msg, m.event_seq, m.tool_name, m.tool_call_id, m.is_error, m.tokens, m.truncated,
       left(m.text, ${BLOCK_CHARS}) AS text, char_length(m.text) AS chars`;

/** A turn as the right side reads it: what the user asked and the text of the turn's last model call. */
export function turnSql(db: string, id: string, turn: number): Statement {
  const sid = sqlString(sessionId(id));
  const t = count(turn, 'turn');
  return {
    title: `Turn ${t}`,
    sql: `SELECT ${BLOCK}
FROM (
  SELECT max(if(kind = 'user_input', msg_seq, NULL)) AS asked, max(if(kind = 'llm_call', seq, NULL)) AS last_call
  FROM ${db}.agent_events
  WHERE session_id = ${sid} AND turn = ${t}
) t
JOIN ${db}.agent_messages m ON m.session_id = ${sid} AND (m.msg_seq = t.asked OR (m.event_seq = t.last_call AND m.kind = 'text'))
ORDER BY m.msg_seq`,
  };
}

/** The statements of a step (one model call): its event, its input one page at a time, its output and its prompt. */
export function stepSql(db: string, id: string, seq: number, inputOffset: number): { event: Statement; input: Statement; output: Statement; prompt: Statement } {
  const sid = sqlString(sessionId(id));
  const at = count(seq, 'seq');
  const skip = count(inputOffset, 'inputOffset');
  const context = `FROM ${db}.agent_contexts c
JOIN ${db}.agent_messages m ON m.session_id = c.session_id AND m.msg_seq BETWEEN c.from_msg AND c.to_msg
WHERE c.session_id = ${sid} AND c.seq = ${at} AND c.rel = 'in'`;
  return {
    event: { title: 'Step', sql: `SELECT *\nFROM ${db}.agent_events\nWHERE session_id = ${sid} AND seq = ${at} AND kind = 'llm_call'` },
    // Latest first: the blocks new in this request come before the ones earlier requests had.
    input: { title: 'Input', sql: `SELECT c.pos, ${BLOCK}\n${context}\nORDER BY c.pos DESC, m.msg_seq DESC\nLIMIT ${INPUT_PAGE} OFFSET ${skip}` },
    output: {
      title: 'Output',
      sql: `SELECT ${BLOCK}, m.payload,
       e.kind AS event_kind, e.name, e.resource, e.status, e.duration_us, e.ttft_us, e.repeat_of, e.repeat_visible, e.trace_id, e.span_id
FROM ${db}.agent_events e
JOIN ${db}.agent_messages m ON m.session_id = e.session_id AND m.event_seq = e.seq
WHERE e.session_id = ${sid} AND (e.seq = ${at} OR e.parent_seq = ${at})
ORDER BY m.msg_seq`,
    },
    prompt: {
      title: 'Prompt',
      sql: `SELECT p.prompt_hash, p.system_text, p.tools, p.tool_names, p.bytes
FROM ${db}.agent_prompts p
WHERE p.prompt_hash = (SELECT prompt_hash FROM ${db}.agent_events WHERE session_id = ${sid} AND seq = ${at})`,
    },
  };
}

/**
 * A compaction as the right side reads it: the event, the blocks the next model call no longer
 * saw, and the summary that call saw instead.
 */
export function compactionSql(db: string, id: string, seq: number): { event: Statement; blocks: Statement } {
  const sid = sqlString(sessionId(id));
  const at = count(seq, 'seq');
  return {
    event: { title: 'Compaction', sql: `SELECT *\nFROM ${db}.agent_events\nWHERE session_id = ${sid} AND seq = ${at} AND kind = 'compaction'` },
    blocks: {
      title: 'Replaced and summary',
      sql: `SELECT c.rel, c.pos, ${BLOCK}
FROM ${db}.agent_contexts c
JOIN ${db}.agent_messages m ON m.session_id = c.session_id AND m.msg_seq BETWEEN c.from_msg AND c.to_msg
WHERE c.session_id = ${sid}
  AND c.seq = (SELECT min(seq) FROM ${db}.agent_events WHERE session_id = ${sid} AND kind = 'llm_call' AND seq > ${at})
  AND (c.rel = 'out' OR m.kind = 'summary')
ORDER BY c.rel DESC, m.msg_seq`,
    },
  };
}

/**
 * Paper 3.3.1 context reconstruction: locates blocks dropped across compactions or truncations
 * (`rel = 'out'`), checks whether a searched constraint survived in the replacement summary, and
 * links repeated lookups whose prior result was evicted from context.
 */
export function contextLossSql(db: string, rootOrBranch: string, query = ''): { dropped: Statement; repeats: Statement } {
  const sid = sqlString(sessionId(rootOrBranch));
  const term = query.trim();
  if (term.length > 200 || term.includes('\0')) throw new CompileError('search for up to 200 characters');
  const branches = `SELECT session_id FROM ${db}.agent_sessions WHERE root_id = (SELECT root_id FROM ${db}.agent_sessions WHERE session_id = ${sid})`;
  const textMatch = term ? `AND instr(lower(m.text), lower(${sqlString(term)})) > 0` : "AND m.kind IN ('text', 'tool_result')";
  const summaryKeep = term
    ? `max(if(instr(lower(sm.text), lower(${sqlString(term)})) > 0, 1, 0))`
    : '0';
  return {
    dropped: {
      title: 'Dropped context blocks across compactions',
      sql: `WITH last_cut AS (
  SELECT session_id, seq, step, turn, kind, ctx_change,
         max(if(kind = 'compaction', seq, NULL)) OVER (
           PARTITION BY session_id ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
         ) AS compaction_seq
  FROM ${db}.agent_events
  WHERE session_id IN (${branches}) AND kind IN ('llm_call', 'compaction')
), cuts AS (
  SELECT c.session_id, c.seq AS dropped_before_seq, e.step AS dropped_before_step, e.turn AS dropped_turn,
         e.ctx_change, c.from_msg, c.to_msg, e.compaction_seq
  FROM ${db}.agent_contexts c
  JOIN last_cut e ON e.session_id = c.session_id AND e.seq = c.seq AND e.kind = 'llm_call'
  WHERE c.session_id IN (${branches}) AND c.rel = 'out'
), summaries AS (
  SELECT ci.session_id, ci.seq AS call_seq, ${summaryKeep} AS kept_in_summary, left(max(sm.text), 300) AS summary_excerpt
  FROM ${db}.agent_contexts ci
  JOIN ${db}.agent_messages sm ON sm.session_id = ci.session_id AND sm.msg_seq BETWEEN ci.from_msg AND ci.to_msg AND sm.kind = 'summary'
  WHERE ci.session_id IN (${branches}) AND ci.rel = 'in'
  GROUP BY ci.session_id, ci.seq
)
SELECT cuts.session_id, m.msg_seq, m.msg_role, m.kind, m.tool_name, left(m.text, 320) AS excerpt,
       src.turn AS origin_turn, src.step AS origin_step, src.seq AS origin_seq,
       cuts.compaction_seq, cuts.dropped_before_seq, cuts.dropped_before_step, cuts.dropped_turn, cuts.ctx_change,
       coalesce(s.kept_in_summary, 0) AS kept_in_summary, s.summary_excerpt
FROM cuts
JOIN ${db}.agent_messages m ON m.session_id = cuts.session_id AND m.msg_seq BETWEEN cuts.from_msg AND cuts.to_msg ${textMatch}
LEFT JOIN ${db}.agent_events src ON src.session_id = m.session_id AND src.seq = m.event_seq
LEFT JOIN summaries s ON s.session_id = cuts.session_id AND s.call_seq = cuts.dropped_before_seq
ORDER BY if(m.msg_role = 'user' AND m.kind = 'text', 0, 1), cuts.dropped_before_seq, m.msg_seq
LIMIT 30`,
    },
    repeats: {
      title: 'Repeated tool calls after context eviction',
      sql: `WITH last_cut AS (
  SELECT session_id, seq, step,
         max(if(kind = 'compaction', seq, NULL)) OVER (
           PARTITION BY session_id ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
         ) AS compaction_seq
  FROM ${db}.agent_events
  WHERE session_id IN (${branches}) AND kind IN ('llm_call', 'tool_call', 'compaction')
)
SELECT r.session_id, r.seq, r.parent_seq, r.turn, r.step, r.name, left(r.resource, 200) AS resource,
       p.seq AS prior_seq, p.parent_seq AS prior_call_seq, p.step AS prior_step, p.turn AS prior_turn,
       d.seq AS dropped_before_seq, de.step AS dropped_before_step,
       coalesce(de.compaction_seq, rc.compaction_seq) AS compaction_seq
FROM ${db}.agent_events r
JOIN ${db}.agent_events p ON p.session_id = r.session_id AND p.seq = r.repeat_of
LEFT JOIN ${db}.agent_contexts d ON d.session_id = r.session_id AND d.rel = 'out' AND p.result_msg BETWEEN d.from_msg AND d.to_msg
LEFT JOIN last_cut de ON de.session_id = d.session_id AND de.seq = d.seq
LEFT JOIN last_cut rc ON rc.session_id = r.session_id AND rc.seq = r.seq
WHERE r.session_id IN (${branches}) AND r.kind = 'tool_call' AND r.repeat_of IS NOT NULL AND r.repeat_visible = FALSE
ORDER BY r.ts, r.seq
LIMIT 20`,
    },
  };
}

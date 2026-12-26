// A task outcome is a human decision about a specific capture. Tool errors, rule matches and
// model judgments are evidence. None of them assigns an outcome or approves training data.
import { CompileError, sqlString } from '../search/compile.ts';
import { sessionId, type Statement } from './query.ts';

export interface Review {
  sourceVersion: string;
  previous: string | null;
  outcome: 'success' | 'failed' | 'unknown';
  taskKey: string;
  evidence: { session: string; seq: number } | null;
  reason: string;
  lesson: string;
  training: boolean;
}

function field(r: Record<string, unknown>, name: string, max: number, required = false): string {
  const raw = r[name] ?? '';
  if (typeof raw !== 'string' || raw.length > max || raw.includes('\0') || (required && !raw.trim())) {
    throw new CompileError(`'${name}' must be ${required ? 'non-empty ' : ''}text of at most ${max} characters`);
  }
  return raw.trim();
}

export function parseReview(body: Record<string, unknown>): Review {
  const { outcome, sourceVersion, previous, training } = body;
  if (outcome !== 'success' && outcome !== 'failed' && outcome !== 'unknown') throw new CompileError('choose a task outcome');
  if (typeof sourceVersion !== 'string' || !/^[0-9a-f]{32}$/.test(sourceVersion)) throw new CompileError('bad source version');
  if (previous !== null && (typeof previous !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(previous))) throw new CompileError('bad previous review');
  if (typeof training !== 'boolean' || (training && outcome !== 'success')) throw new CompileError('only successful sessions can be approved for training');
  const taskKey = field(body, 'taskKey', 64);
  const reason = field(body, 'reason', 2000, true);
  const lesson = field(body, 'lesson', 2000);
  const ref = body.evidence as Record<string, unknown> | null;
  let evidence = null;
  if (ref !== null) {
    if (!ref || typeof ref.session !== 'string' || typeof ref.seq !== 'number' || !Number.isSafeInteger(ref.seq) || ref.seq < 1) {
      throw new CompileError('choose a model step as evidence');
    }
    evidence = { session: sessionId(ref.session), seq: ref.seq };
  }
  if (!evidence && (outcome !== 'unknown' || lesson)) throw new CompileError('choose a model step to support the outcome or lesson');
  return { sourceVersion, previous, outcome, taskKey, reason, evidence, lesson, training };
}

// A v2 cursor starts with the content digest for the tree. Copying the same files can change
// metadata without changing the reviewed content. Keep a fallback for legacy and other sources.
export const SOURCE_VERSION = `md5(concat_ws('|', s.source, if(s.source_cursor LIKE 'v2:%', split_part(s.source_cursor, ':', 2), coalesce(s.source_cursor, '')), cast(s.last_event_at AS STRING),
    cast(s.last_seq AS STRING), cast(s.last_msg_seq AS STRING), cast(s.steps AS STRING), cast(s.tool_calls AS STRING)))`;
const CURRENT = `v.source_version = ${SOURCE_VERSION}`;
export const OUTCOME = `CASE WHEN v.review_id IS NULL THEN 'unreviewed' WHEN ${CURRENT} THEN v.outcome ELSE 'outdated' END`;
export const APPROVED = `if(${CURRENT} AND v.outcome = 'success' AND v.training, 1, 0)`;
export const TASK_KEY = `if(${CURRENT}, v.task_key, NULL)`;

/** Rank before checking freshness. An old approval must never reappear behind a newer decision. */
export function reviewJoin(db: string, root?: string): string {
  const where = root ? ` WHERE root_id = ${sqlString(sessionId(root))}` : '';
  return `LEFT JOIN (
  SELECT *, row_number() OVER (PARTITION BY root_id ORDER BY reviewed_at DESC, review_id DESC) AS rn
  FROM ${db}.agent_reviews${where}
) v ON v.root_id = s.session_id AND v.rn = 1`;
}

/** Latest outcome, plus the evidence only while the reference is current. */
export const REVIEW_FIELDS = `${OUTCOME} AS outcome, ${APPROVED} AS training, ${TASK_KEY} AS task_key,
    v.review_id, v.reviewed_at, v.reviewed_by, if(${CURRENT}, v.reason, NULL) AS reason,
    if(${CURRENT}, v.lesson, NULL) AS lesson, if(${CURRENT}, v.evidence_session_id, NULL) AS evidence_session_id,
    if(${CURRENT}, v.evidence_seq, NULL) AS evidence_seq, if(${CURRENT}, v.evidence_step, NULL) AS evidence_step`;

export function historySql(db: string, root: string): Statement {
  return { title: 'Review history', sql: `SELECT v.*, if(${CURRENT}, 1, 0) AS same_source
FROM ${db}.agent_reviews v JOIN ${db}.agent_sessions s ON s.session_id = v.root_id
WHERE v.root_id = ${sqlString(sessionId(root))}
ORDER BY reviewed_at DESC, review_id DESC
LIMIT 50` };
}

const nullable = (s: string) => s ? sqlString(s) : 'NULL';

/** Bind the reference to a model step in this tree and check the version in the write itself. */
export function saveReviewSql(db: string, root: string, id: string, reviewer: string, r: Review): string {
  const ref = r.evidence;
  const joins = ref ? `
JOIN ${db}.agent_sessions b ON b.root_id = s.session_id AND b.session_id = ${sqlString(sessionId(ref.session))}
JOIN ${db}.agent_events e ON e.session_id = b.session_id AND e.kind = 'llm_call' AND e.seq = ${ref.seq}` : '';
  return `INSERT INTO ${db}.agent_reviews
  (root_id, review_id, source_version, reviewed_at, reviewed_by, outcome, task_key,
   evidence_session_id, evidence_seq, evidence_step, reason, lesson, training)
SELECT s.session_id, ${sqlString(id)}, ${SOURCE_VERSION}, now(6), ${sqlString(reviewer)}, ${sqlString(r.outcome)}, ${nullable(r.taskKey)},
       ${ref ? 'e.session_id, e.seq, e.step' : 'NULL, NULL, NULL'}, ${sqlString(r.reason)}, ${nullable(r.lesson)}, ${r.training ? 'TRUE' : 'FALSE'}
FROM ${db}.agent_sessions s${joins}
${reviewJoin(db, root)}
WHERE s.session_id = ${sqlString(sessionId(root))} AND s.kind = 'main' AND ${SOURCE_VERSION} = ${sqlString(r.sourceVersion)}
  AND v.review_id ${r.previous ? `= ${sqlString(r.previous)}` : 'IS NULL'}`;
}

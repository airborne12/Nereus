// Exports of the agent pages (spec 8.4): a table as CSV, conversations or curated RFT training sets
// in JSON lines, and paired DPO preference records. Doris picks the blocks; this module formats them.

import { CompileError } from '../search/compile.ts';
import { sessionsPage } from './pages.ts';
import { filterOf, type Statement, type TableRequest } from './query.ts';
import { APPROVED, OUTCOME } from './reviews.ts';

type Row = Record<string, unknown>;

/** Most rows a CSV export writes; a larger result is refused so it never comes back cut. */
export const MAX_EXPORT_ROWS = 200_000;
/** Most bytes of text a conversations export writes. */
export const MAX_EXPORT_BYTES = 128 * 1024 * 1024;
/** Sessions and messages per line in the preview of a conversations export. */
export const PREVIEW_SESSIONS = 3;
export const PREVIEW_MESSAGES = 6;

/** Rows in the preview of a CSV export. */
export const PREVIEW_ROWS = 5;

export interface ExportOptions {
  training?: boolean;
  curation?: 'approved' | 'auto_clean';
  includeThinking?: boolean;
  includeSubagents?: boolean;
  redact?: boolean;
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|nereus_[A-Za-z0-9_-]{16,})\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi,
  /\b((?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token)\s*[:=]\s*['"]?)([^\s'",;]{8,})/gi,
];

/** Masks common API keys, private keys and credential assignments in exported text. */
export function redactSecrets(input: string): { text: string; count: number } {
  if (!input) return { text: input, count: 0 };
  let count = 0;
  let out = input;
  out = out.replace(SECRET_PATTERNS[0]!, () => { count += 1; return '[REDACTED_PRIVATE_KEY]'; });
  out = out.replace(SECRET_PATTERNS[1]!, () => { count += 1; return '[REDACTED_SECRET]'; });
  out = out.replace(SECRET_PATTERNS[2]!, (_m, prefix: string) => { count += 1; return `${prefix}[REDACTED_TOKEN]`; });
  out = out.replace(SECRET_PATTERNS[3]!, (_m, prefix: string) => { count += 1; return `${prefix}[REDACTED]`; });
  return { text: out, count };
}

function redactValue(val: unknown): { value: unknown; count: number } {
  if (typeof val === 'string') {
    const r = redactSecrets(val);
    return { value: r.text, count: r.count };
  }
  if (Array.isArray(val)) {
    let total = 0;
    const list = val.map((item) => { const r = redactValue(item); total += r.count; return r.value; });
    return { value: list, count: total };
  }
  if (val && typeof val === 'object') {
    let total = 0;
    const entries = Object.entries(val as Record<string, unknown>).map(([k, v]) => {
      const r = redactValue(v);
      total += r.count;
      return [k, r.value];
    });
    return { value: Object.fromEntries(entries), count: total };
  }
  return { value: val, count: 0 };
}

/** The start of a value a spreadsheet would run as a formula. */
const FORMULA = /^[=+\-@\t\r]/;

function field(v: unknown, text: boolean): string {
  const raw = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  const s = text && FORMULA.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows as CSV under their column names; `text` names the columns that hold free text. */
export function toCsv(names: readonly string[], rows: readonly Row[], text: ReadonlySet<string> = new Set()): string {
  return [names.join(','), ...rows.map((r) => names.map((n) => field(r[n], text.has(n))).join(','))].join('\n') + '\n';
}

function normOpts(raw: boolean | ExportOptions = false): Required<ExportOptions> {
  if (typeof raw === 'boolean') {
    return { training: raw, curation: 'approved', includeThinking: false, includeSubagents: false, redact: false };
  }
  return {
    training: raw.training ?? false,
    curation: raw.curation ?? 'approved',
    includeThinking: raw.includeThinking ?? false,
    includeSubagents: raw.includeSubagents ?? false,
    redact: raw.redact ?? false,
  };
}

function curationCond(db: string, curation: 'approved' | 'auto_clean'): string {
  if (curation === 'approved') return `${APPROVED} = 1`;
  return `(${APPROVED} = 1 OR (${OUTCOME} IN ('success', 'unreviewed') AND coalesce(s.tool_errors, 0) = 0 AND coalesce(s.safety_risks, 0) = 0 AND coalesce(s.steps, 0) > 0
    AND s.session_id NOT IN (SELECT DISTINCT b.root_id FROM ${db}.agent_judgments j JOIN ${db}.agent_sessions b ON b.session_id = j.session_id WHERE j.verdict = 'violates')))`;
}

function treesOf(db: string, req: TableRequest, preview: boolean, opts: Required<ExportOptions>): string {
  const { from, where } = filterOf(sessionsPage(db), req);
  if (opts.training) where.push(curationCond(db, opts.curation));
  const reviewCols = opts.training
    ? ", coalesce(v.review_id, concat('auto-', left(md5(s.session_id), 8))) AS review_id, v.task_key, coalesce(v.evidence_session_id, s.session_id) AS evidence_session_id, coalesce(v.evidence_seq, s.last_seq) AS evidence_seq, coalesce(v.source_version, 'auto') AS source_version, if(" + APPROVED + " = 1, 'approved', 'auto_clean') AS curation_source"
    : '';
  const roots = `SELECT s.session_id${reviewCols}
    ${from.join(' ')} WHERE ${where.join(' AND ')}`;
  const picked = preview ? `SELECT * FROM (${roots} ORDER BY s.last_event_at DESC, s.session_id LIMIT ${PREVIEW_SESSIONS}) r` : roots;
  if (!opts.training) return `SELECT session_id FROM ${db}.agent_sessions WHERE root_id IN (${picked})`;
  if (!opts.includeSubagents) return picked;
  return `SELECT b.session_id, p.review_id, p.task_key, p.evidence_session_id, p.evidence_seq, p.source_version, p.curation_source
    FROM ${db}.agent_sessions b JOIN (${picked}) p ON b.root_id = p.session_id`;
}

function partsCte(db: string, trees: string): string {
  return `WITH selected AS (${trees}), calls AS (
  SELECT session_id, seq, kind, prompt_hash, ctx_exact, ctx_msgs,
         sum(if(kind = 'compaction', 1, 0)) OVER (PARTITION BY session_id ORDER BY seq) + 1 AS part
  FROM ${db}.agent_events
  WHERE session_id IN (SELECT session_id FROM selected)
),
last AS (
  SELECT session_id, part, max(seq) AS seq FROM calls WHERE kind = 'llm_call' GROUP BY session_id, part
)`;
}

function blocksUnion(db: string, cols: string): string {
  return `SELECT l.session_id, l.part, 0 AS src, c.pos, ${cols}
FROM last l
JOIN ${db}.agent_contexts c ON c.session_id = l.session_id AND c.seq = l.seq AND c.rel = 'in'
JOIN ${db}.agent_messages m ON m.session_id = c.session_id AND m.msg_seq BETWEEN c.from_msg AND c.to_msg
UNION ALL
SELECT l.session_id, l.part, 1 AS src, 0 AS pos, ${cols}
FROM last l
JOIN ${db}.agent_events e ON e.session_id = l.session_id AND (e.seq = l.seq OR e.parent_seq = l.seq)
JOIN ${db}.agent_messages m ON m.session_id = e.session_id AND m.event_seq = e.seq`;
}

const BLOCK_COLS = 'm.msg_seq, m.api_msg, m.msg_role, m.kind, m.tool_name, m.tool_call_id, m.is_error, m.bytes, m.truncated, m.text, m.payload';

export function conversationSql(
  db: string,
  req: TableRequest,
  preview: boolean,
  trainingOrOpts: boolean | ExportOptions = false,
): { size: Statement; parts: Statement; blocks: Statement } {
  const opts = normOpts(trainingOrOpts);
  const cte = partsCte(db, treesOf(db, req, preview, opts));
  const messages = blocksUnion(db, opts.training ? BLOCK_COLS + ', m.event_seq' : BLOCK_COLS);
  return {
    size: {
      title: 'Size',
      sql: `${cte}
SELECT count(DISTINCT session_id) AS sessions, count(DISTINCT concat(session_id, '#', part)) AS parts, count(*) AS blocks, coalesce(sum(bytes), 0) AS bytes
FROM (
${blocksUnion(db, 'm.bytes')}
) x`,
    },
    parts: {
      title: 'Sessions and prompts',
      sql: `${cte}
SELECT l.session_id, l.part, s.root_id, s.parent_id, s.kind, s.agent_name, s.model, s.title, p.system_text${opts.training
  ? ', c.ctx_exact, c.ctx_msgs, v.review_id, v.task_key, v.source_version, v.evidence_session_id, v.evidence_seq, v.curation_source' : ''}
FROM last l
JOIN ${db}.agent_sessions s ON s.session_id = l.session_id${opts.training ? '\nJOIN selected v ON v.session_id = l.session_id' : ''}
JOIN calls c ON c.session_id = l.session_id AND c.seq = l.seq
LEFT JOIN ${db}.agent_prompts p ON p.prompt_hash = c.prompt_hash
ORDER BY s.root_id, s.started_at, l.session_id, l.part`,
    },
    blocks: {
      title: 'Messages',
      sql: `${cte}
${opts.training ? `SELECT b.*, v.review_id FROM (\n${messages}\n) b JOIN selected v ON v.session_id = b.session_id` : messages}
ORDER BY session_id, part, src, pos, msg_seq`,
    },
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  reasoning_content?: string;
  summary?: true;
  tool_calls?: { id: string | null; name: string | null; arguments: unknown }[];
  tool_call_id?: string | null;
  name?: string | null;
  is_error?: boolean;
}

export interface ConversationLine {
  session_id: string; root_id: string; parent_id: string | null; kind: string; agent_name: string | null;
  model: string | null; title: string | null; part: number; messages: ChatMessage[];
  review?: { id: string; source_version: string; task_key: string | null; evidence_session_id: string; evidence_seq: number; curation?: string };
  context_exact?: boolean;
  truncated?: boolean;
  assistant_mask?: number[];
  redactions?: number;
}

export interface DpoLine {
  task_key: string;
  pair_source: 'reviewed' | 'auto';
  prompt: ChatMessage[];
  chosen: ChatMessage[];
  rejected: ChatMessage[];
  chosen_session_id: string;
  rejected_session_id: string;
  redactions?: number;
}

const json = (v: unknown): unknown => {
  if (typeof v !== 'string') return v ?? null;
  try { return JSON.parse(v); } catch { return v; }
};

export function chat(blocks: readonly Row[], opts: Pick<ExportOptions, 'includeThinking' | 'redact'> = {}): ChatMessage[] {
  return renderChat(blocks, opts).messages;
}

function renderChat(blocks: readonly Row[], opts: Pick<ExportOptions, 'includeThinking' | 'redact'> = {}) {
  const out: ChatMessage[] = [];
  const mask: number[] = [];
  let redactions = 0;
  let api: unknown = null;
  const clean = (s: string) => {
    if (!opts.redact) return s;
    const r = redactSecrets(s);
    redactions += r.count;
    return r.text;
  };
  const cleanArgs = (v: unknown) => {
    const parsed = json(v);
    if (!opts.redact) return parsed;
    const r = redactValue(parsed);
    redactions += r.count;
    return r.value;
  };
  for (const b of blocks) {
    const role = String(b.msg_role);
    const kind = String(b.kind);
    if (role === 'assistant' && kind === 'thinking' && !opts.includeThinking) continue;
    const text = clean(String(b.text ?? ''));
    const last = out[out.length - 1];
    const sameCall = role === 'assistant' && last?.role === 'assistant' && api === b.api_msg;
    const generated = role === 'assistant' && b.event_seq != null;
    if (!sameCall) mask.push(generated ? 1 : 0);
    else if (!generated) mask[mask.length - 1] = 0;

    if (role === 'assistant' && kind === 'thinking') {
      if (sameCall) last!.reasoning_content = last!.reasoning_content ? `${last!.reasoning_content}\n${text}` : text;
      else out.push({ role: 'assistant', content: '', reasoning_content: text });
    } else if (role === 'assistant' && kind === 'tool_use') {
      const call = { id: (b.tool_call_id as string | null) ?? null, name: (b.tool_name as string | null) ?? null, arguments: cleanArgs(b.payload) };
      if (sameCall) last!.tool_calls = [...(last!.tool_calls ?? []), call];
      else out.push({ role: 'assistant', content: '', tool_calls: [call] });
    } else if (role === 'assistant') {
      if (sameCall) last!.content = last!.content ? `${last!.content}\n${text}` : text;
      else out.push({ role: 'assistant', content: text });
    } else if (role === 'tool') {
      out.push({ role: 'tool', tool_call_id: (b.tool_call_id as string | null) ?? null, name: (b.tool_name as string | null) ?? null, is_error: b.is_error === true || b.is_error === 1 || b.is_error === '1', content: text });
    } else if (kind === 'summary') out.push({ role: 'user', summary: true, content: text });
    else out.push({ role: role === 'system' ? 'system' : 'user', content: text });
    api = role === 'assistant' ? b.api_msg : null;
  }
  return { messages: out, mask, redactions };
}

export function conversations(
  parts: readonly Row[],
  blocks: readonly Row[],
  maxMessages = Infinity,
  opts: Pick<ExportOptions, 'includeThinking' | 'redact'> = {},
): ConversationLine[] {
  const byPart = new Map<string, Row[]>();
  const seen = new Map<string, Set<string>>();
  const key = (r: Row) => `${String(r.session_id)}#${String(r.part)}#${String(r.review_id ?? '')}`;
  const expected = new Set(parts.filter((p) => p.review_id).map(key));
  for (const b of blocks) {
    const k = key(b);
    if (b.review_id && !expected.has(k)) throw new CompileError('Training approvals changed during export. Refresh the preview and try again.');
    const list = byPart.get(k) ?? [];
    const keys = seen.get(k) ?? new Set<string>();
    const seq = String(b.msg_seq);
    if (!keys.has(seq)) {
      keys.add(seq);
      list.push(b);
    }
    seen.set(k, keys);
    byPart.set(k, list);
  }
  return parts.flatMap((p) => {
    const rows = byPart.get(key(p)) ?? [];
    if (p.review_id && (!rows.length || rows.filter((b) => Number(b.src) === 0).length !== Number(p.ctx_msgs))) {
      throw new CompileError('Training context is incomplete or its approval changed. Check the source and refresh the preview.');
    }
    const { messages, mask, redactions: bodyRedactions } = renderChat(rows, opts);
    if (p.review_id ? !mask.includes(1) : !messages.some((m) => m.role === 'assistant')) return [];
    let sysRedactions = 0;
    const sysText = p.system_text === null || p.system_text === undefined ? null : (() => {
      const s = String(p.system_text);
      if (!opts.redact) return s;
      const r = redactSecrets(s);
      sysRedactions = r.count;
      return r.text;
    })();
    const system: ChatMessage[] = sysText === null ? [] : [{ role: 'system', content: sysText }];
    const line = [...system, ...messages].slice(0, maxMessages);
    const totalRedactions = sysRedactions + bodyRedactions;
    return [{
      session_id: String(p.session_id), root_id: String(p.root_id), parent_id: (p.parent_id as string | null) ?? null, kind: String(p.kind),
      agent_name: (p.agent_name as string | null) ?? null, model: (p.model as string | null) ?? null, title: (p.title as string | null) ?? null,
      part: Number(p.part), messages: line,
      ...(p.review_id ? {
        review: {
          id: String(p.review_id), source_version: String(p.source_version), task_key: (p.task_key as string | null) ?? null,
          evidence_session_id: String(p.evidence_session_id), evidence_seq: Number(p.evidence_seq),
          ...(p.curation_source ? { curation: String(p.curation_source) } : {}),
        },
        context_exact: Number(p.ctx_exact) === 1,
        truncated: rows.some((b) => Number(b.truncated) === 1),
        assistant_mask: (system.length ? [0, ...mask] : mask).slice(0, maxMessages),
      } : {}),
      ...(opts.redact ? { redactions: totalRedactions } : {}),
    }];
  });
}

/** SQL statements for paired preference (DPO) export across failed vs successful attempts of the same task. */
export function dpoSql(db: string, req: TableRequest, preview: boolean, autoPair = true): { size: Statement; pairs: Statement; parts: Statement; blocks: Statement } {
  const { from, where } = filterOf(sessionsPage(db), req);
  const pairKey = autoPair
    ? `coalesce(v.task_key, if(s.first_input IS NOT NULL AND length(trim(s.first_input)) >= 12, concat('auto:', left(md5(lower(trim(s.first_input))), 8)), NULL))`
    : 'v.task_key';
  const sideExpr = autoPair
    ? `CASE WHEN ${OUTCOME} = 'failed' THEN 'failed'
            WHEN ${OUTCOME} = 'success' THEN 'success'
            WHEN ${OUTCOME} = 'unreviewed' AND (coalesce(s.safety_risks, 0) > 0 OR coalesce(s.tool_errors, 0) > 0) THEN 'failed'
            WHEN ${OUTCOME} = 'unreviewed' AND coalesce(s.safety_risks, 0) = 0 AND coalesce(s.tool_errors, 0) = 0 AND coalesce(s.steps, 0) > 0 THEN 'success'
            ELSE NULL END`
    : `CASE WHEN ${OUTCOME} IN ('failed', 'success') THEN ${OUTCOME} ELSE NULL END`;
  const pairsCte = `WITH pool AS (
  SELECT s.session_id, s.last_event_at, s.first_input, v.task_key AS explicit_key, ${pairKey} AS pair_key,
         ${sideExpr} AS side, if(v.task_key IS NOT NULL AND ${OUTCOME} IN ('failed', 'success'), 1, 0) AS human_paired
  ${from.join(' ')}
  WHERE ${where.join(' AND ')}
), ranked AS (
  SELECT *, row_number() OVER (PARTITION BY pair_key, side ORDER BY human_paired DESC, last_event_at DESC, session_id) AS pos
  FROM pool WHERE pair_key IS NOT NULL AND side IS NOT NULL
), matched_pairs AS (
  SELECT coalesce(f.explicit_key, s.explicit_key, left(trim(s.first_input), 56), s.pair_key) AS task_key,
         if(f.explicit_key IS NOT NULL OR s.explicit_key IS NOT NULL, 'reviewed', 'auto') AS pair_source,
         s.session_id AS chosen_id, f.session_id AS rejected_id,
         greatest(f.last_event_at, s.last_event_at) AS latest_at
  FROM ranked f JOIN ranked s ON f.pair_key = s.pair_key
  WHERE f.side = 'failed' AND s.side = 'success' AND f.pos = 1 AND s.pos = 1
  ORDER BY greatest(f.human_paired, s.human_paired) DESC, latest_at DESC, s.pair_key
  ${preview ? `LIMIT ${PREVIEW_SESSIONS}` : ''}
), selected AS (
  SELECT chosen_id AS session_id FROM matched_pairs
  UNION
  SELECT rejected_id AS session_id FROM matched_pairs
), calls AS (
  SELECT session_id, seq, kind, prompt_hash,
         sum(if(kind = 'compaction', 1, 0)) OVER (PARTITION BY session_id ORDER BY seq) + 1 AS part
  FROM ${db}.agent_events WHERE session_id IN (SELECT session_id FROM selected)
), last AS (
  SELECT session_id, max(part) AS part, max(seq) AS seq FROM calls WHERE kind = 'llm_call' GROUP BY session_id
)`;
  return {
    size: {
      title: 'DPO pairs and size',
      sql: `${pairsCte}
SELECT (SELECT count(*) FROM matched_pairs) AS parts, count(DISTINCT session_id) AS sessions,
       count(*) AS blocks, coalesce(sum(bytes), 0) AS bytes
FROM (${blocksUnion(db, 'm.bytes')}) x`,
    },
    pairs: { title: 'Matched task pairs', sql: `${pairsCte}\nSELECT task_key, pair_source, chosen_id, rejected_id FROM matched_pairs` },
    parts: {
      title: 'Sessions and prompts',
      sql: `${pairsCte}
SELECT l.session_id, l.part, s.root_id, s.parent_id, s.kind, s.agent_name, s.model, s.title, p.system_text
FROM last l
JOIN ${db}.agent_sessions s ON s.session_id = l.session_id
JOIN calls c ON c.session_id = l.session_id AND c.seq = l.seq
LEFT JOIN ${db}.agent_prompts p ON p.prompt_hash = c.prompt_hash`,
    },
    blocks: {
      title: 'Messages',
      sql: `${pairsCte}\n${blocksUnion(db, BLOCK_COLS + ', m.event_seq')}\nORDER BY session_id, part, src, pos, msg_seq`,
    },
  };
}

export function dpoConversations(
  pairs: readonly Row[],
  parts: readonly Row[],
  blocks: readonly Row[],
  maxMessages = Infinity,
  opts: Pick<ExportOptions, 'includeThinking' | 'redact'> = {},
): DpoLine[] {
  const rendered = new Map<string, ConversationLine>();
  for (const line of conversations(parts, blocks, Infinity, opts)) rendered.set(line.session_id, line);
  return pairs.flatMap((pair) => {
    const chosen = rendered.get(String(pair.chosen_id));
    const rejected = rendered.get(String(pair.rejected_id));
    if (!chosen || !rejected) return [];
    let shared = 0;
    while (
      shared < chosen.messages.length &&
      shared < rejected.messages.length &&
      chosen.messages[shared]!.role !== 'assistant' &&
      chosen.messages[shared]!.role === rejected.messages[shared]!.role &&
      chosen.messages[shared]!.content === rejected.messages[shared]!.content
    ) {
      shared += 1;
    }
    if (shared === 0) {
      const firstAsst = chosen.messages.findIndex((m) => m.role === 'assistant');
      shared = firstAsst > 0 ? firstAsst : 0;
    }
    const redactions = (chosen.redactions ?? 0) + (rejected.redactions ?? 0);
    return [{
      task_key: String(pair.task_key),
      pair_source: pair.pair_source === 'reviewed' ? 'reviewed' : 'auto',
      prompt: chosen.messages.slice(0, shared).slice(0, maxMessages),
      chosen: chosen.messages.slice(shared).slice(0, maxMessages),
      rejected: rejected.messages.slice(shared).slice(0, maxMessages),
      chosen_session_id: chosen.session_id,
      rejected_session_id: rejected.session_id,
      ...(opts.redact ? { redactions } : {}),
    }];
  });
}

/** A file name for an export: the page and the time it was written. */
export function exportName(page: string, ext: 'csv' | 'jsonl', now = new Date()): string {
  return `agent-${page}-${now.toISOString().slice(0, 19).replace(/[-:T]/g, '')}.${ext}`;
}

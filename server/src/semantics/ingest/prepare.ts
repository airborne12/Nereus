// The dry run and the commit must parse, scrub, identify and count exactly the same tree.
// No storage access in this module.
import { parseAnyTranscript, type DetectedFormat, type ParsedTranscript } from '../adapters/detect.ts';
import { CompileError } from '../search/compile.ts';
import { canonicalJson, sha256 } from '../trajectory/hash.ts';
import type { CaptureRecord, Normalised, SessionRecord } from '../trajectory/model.ts';
import { normalise } from '../trajectory/normalise.ts';
import { sessionId } from '../trajectory/query.ts';
import { redactSecrets, redactTranscript, redactValue } from '../trajectory/scrub.mjs';
import type { Branch } from './totals.ts';

type Body = Record<string, unknown>;
type Capture = { session: SessionRecord; records: CaptureRecord[] };
const FORMATS = ['auto', 'claude-jsonl', 'codex-jsonl', 'gemini-json', 'openai-json', 'neutral'];
const RECORDS = new Set(['input', 'call', 'compaction', 'error', 'turn_end', 'prompt']);
const MAX_BRANCHES = 256;

function id(value: unknown): string {
  if (typeof value !== 'string' || /^\.+$/.test(value) || redactSecrets(value).count) {
    throw new CompileError('Choose a session ID without credentials or path segments.');
  }
  return sessionId(value);
}

export function cleanSessionId(candidate: string | null | undefined, fileName?: string | null, fallbackHash?: string): string {
  if (candidate) return id(candidate);
  const stem = fileName?.replace(/^.*[/\\]/, '').replace(/\.(jsonl|json)$/i, '')
    .replace(/^rollout-\d{4}-\d{2}-\d{2}T[\d-]+-/, '').replace(/[^A-Za-z0-9_.:-]/g, '-').replace(/^-+|-+$/g, '');
  return id(stem && stem.length <= 128 && !/^\.+$/.test(stem) ? stem : `session-${(fallbackHash ?? sha256(String(Date.now()))).slice(0, 16)}`);
}

function field(body: Body, key: string, max = 256): string | null {
  const value = body[key];
  if (value == null) return null;
  if (typeof value !== 'string' || Buffer.byteLength(value) > max || value.includes('\0')) {
    throw new CompileError(`${key} must be text of at most ${max} bytes.`);
  }
  return value.trim() || null;
}

function rawOf(b: Body): string {
  const sources = ['raw', 'jsonl', 'lines', 'branches', 'messages'].filter((k) => b[k] != null);
  if (sources.length > 1) throw new CompileError('Use one of messages, raw, jsonl, lines or branches per session.');
  const raw = b.raw ?? b.jsonl;
  if (typeof raw === 'string') return raw.replace(/^\uFEFF/, '').trim();
  if (Array.isArray(b.lines)) return b.lines.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join('\n').trim();
  if (Array.isArray(b.branches)) return JSON.stringify({ branches: b.branches });
  if (Array.isArray(b.messages)) {
    const { messages, model, startTime, projectHash, version } = b;
    return JSON.stringify({ messages, model, startTime, projectHash, version });
  }
  throw new CompileError('Send messages, raw, jsonl, lines or a neutral branches array.');
}

function validateParsed(parsed: ParsedTranscript, raw: string, name: string, warnings: string[]) {
  const jsonl = parsed.format.endsWith('jsonl');
  if (parsed.malformed) {
    if (jsonl) {
      const bad = raw.split('\n').findIndex((line) => {
        if (!line.trim()) return false;
        try { const v = JSON.parse(line); return !v || typeof v !== 'object' || Array.isArray(v); }
        catch { return true; }
      });
      if (bad >= 0) throw new CompileError(`${name} has invalid JSON on line ${bad + 1}. Fix the line and check again.`);
    }
    throw new CompileError(`${name} contains ${parsed.malformed} malformed record(s). Check the file format.`);
  }
  if (parsed.unresolved) warnings.push(`${parsed.unresolved} context references could not be resolved.`);
  if (parsed.warnings) warnings.push(...parsed.warnings);
  if (!jsonl && Object.keys(parsed.skipped).length) warnings.push('Some message roles were not recognized and will be skipped.');
  if (!parsed.startedAt) warnings.push('No start time was supplied. Missing timestamps will use the time of import.');
  else if (!Number.isFinite(Date.parse(parsed.startedAt))) throw new CompileError('Supply an ISO timestamp for the start time.');
}

function digestOf(parsed: ParsedTranscript, raw: string) {
  if (!parsed.format.endsWith('jsonl')) {
    const doc = JSON.parse(raw);
    // Envelope fields have already been folded into the session record. Identical messages
    // sent using different HTTP clients or pretty-printed files should have one revision.
    if (Array.isArray(doc)) return sha256(canonicalJson({ messages: doc }));
    const { id, sessionId, session_id, title, ...data } = doc;
    return sha256(canonicalJson(data));
  }
  let found: string | undefined;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const value = row.type === 'session_meta' ? row.payload?.session_id ?? row.payload?.id : row.sessionId;
    if (typeof value !== 'string' || !value) continue;
    if (found && found !== value) throw new CompileError('File contains more than one session ID. Split the transcript by session.');
    found = value;
  }
  parsed.sessionId ??= found ?? null;
  return sha256(raw.replace(/\r\n/g, '\n'));
}

function neutralTree(raw: Capture[], override: string | null): Capture[] {
  if (!raw.length || raw.length > MAX_BRANCHES || raw.filter((b) => b?.session?.kind === 'main').length !== 1) {
    throw new CompileError(`A neutral tree needs exactly one main session and at most ${MAX_BRANCHES} branches.`);
  }
  const main = raw.find((b) => b.session.kind === 'main')!;
  const original = id(main.session.id);
  const rootId = id(override ?? original);
  return [main, ...raw.filter((b) => b !== main)].map((b) => {
    const s = b?.session;
    if (!s || (s.kind !== 'main' && s.kind !== 'subagent') || !Array.isArray(b.records)
      || b.records.some((r) => !RECORDS.has(r?.type)) || !Number.isFinite(Date.parse(s.startedAt))) {
      throw new CompileError('Check the session, startedAt and records of every neutral branch.');
    }
    return {
      session: { ...s, id: b === main ? rootId : id(s.id), rootId, runtime: s.runtime || 'custom-agent',
        parentId: b === main ? null : (!s.parentId || s.parentId === original ? rootId : id(s.parentId)) },
      records: b.records,
    };
  });
}

function resolveTree(items: Capture[]): { branches: Branch[]; normalised: Normalised[] } {
  const root = items[0]!.session.id;
  const ids = new Set(items.map((b) => b.session.id));
  if (ids.size !== items.length) throw new CompileError('Each branch needs a different session ID.');
  const rows = items.map(({ session, records }) => normalise(session, records));
  if (rows.some((n) => !n.events.length)) {
    throw new CompileError('No supported trajectory events in one or more files. Check the format and include a user message or model call.');
  }
  const branches = rows.map((n): Branch => {
    const s = n.session;
    if (s.id === root) return { record: s, parentSeq: null };
    const spawn = s.spawnToolCallId;
    const parent = spawn ? rows.find((p) => p.toolCallSeqs.has(spawn)) : undefined;
    return { record: { ...s, parentId: parent?.session.id ?? s.parentId ?? root },
      parentSeq: parent && spawn ? parent.toolCallSeqs.get(spawn)! : null };
  });
  const parents = new Map(branches.map(({ record: b }) => [b.id, b.parentId]));
  for (const { record: b } of branches) {
    const seen = new Set<string>();
    for (let p: string | null = b.id; p; p = parents.get(p) ?? null) {
      if (seen.has(p) || !ids.has(p)) throw new CompileError('A branch has a missing parent or a cycle.');
      seen.add(p);
    }
  }
  return { branches, normalised: rows.map((n, i) => ({ ...n, session: branches[i]!.record })) };
}

export function prepareTrajectory(body: Body) {
  try {
    return prepare(body);
  } catch (e) {
    if (e instanceof CompileError) throw e;
    // Parser or timestamp errors must not echo user input or server internals.
    throw new CompileError('Invalid capture. Check message objects, ISO timestamps and the selected format.');
  }
}

function prepare(body: Body) {
  const receivedAt = new Date().toISOString();
  const hint = field(body, 'format', 32) ?? 'auto';
  if (!FORMATS.includes(hint)) throw new CompileError(`Choose one of these formats: ${FORMATS.join(', ')}.`);
  const redact = body.redact !== false;
  let redactions = Number.isSafeInteger(body.clientRedactions) && Number(body.clientRedactions) >= 0
    && Number(body.clientRedactions) < 100_000_000 ? Number(body.clientRedactions) : 0;
  const warnings: string[] = [];
  const read = (b: Body, format: string, name: string) => {
    let raw = rawOf(b);
    if (!raw) throw new CompileError(`${name} is empty.`);
    if (redact) {
      const r = redactTranscript(raw);
      redactions += r.count;
      raw = r.text;
    }
    const parsed = parseAnyTranscript(raw, format, receivedAt);
    if (parsed.format === 'neutral') return { digest: '', parsed };
    validateParsed(parsed, raw, name, warnings);
    if (format !== 'auto' && format !== parsed.format) throw new CompileError('The selected format does not match the transcript. Try automatic detection.');
    return { digest: digestOf(parsed, raw), parsed };
  };
  const metadata = (b: Body, key: string, max = 256) => {
    const value = field(b, key, max);
    if (!redact || !value) return value;
    const r = redactValue(value);
    redactions += r.count;
    return r.value;
  };
  const override = field(body, 'sessionId', 128);
  const { parsed, digest } = read(body, hint, 'Transcript');
  const format: DetectedFormat = parsed.format;
  const userId = metadata(body, 'userId');
  const serviceName = metadata(body, 'serviceName');
  const environment = field(body, 'environment', 32);
  let items: Capture[];
  const parts: unknown[] = [];
  if (body.subagents != null && !Array.isArray(body.subagents)) throw new CompileError('subagents must be an array.');
  const subs = (body.subagents ?? []) as Body[];
  if (parsed.format === 'neutral') {
    if (subs.length) throw new CompileError('Include subagents inside branches for neutral trees.');
    items = neutralTree(parsed.branches, override);
    parts.push(items);
  } else {
    if (subs.length >= MAX_BRANCHES) throw new CompileError(`At most ${MAX_BRANCHES} branches are supported.`);
    const rootId = cleanSessionId(override ?? parsed.sessionId, field(body, 'fileName', 1024), digest);
    const main: SessionRecord = {
      type: 'session', kind: 'main', id: rootId, rootId, parentId: null, spawnToolCallId: null,
      title: metadata(body, 'title', 4096) ?? parsed.title, agentName: metadata(body, 'agentName'),
      runtime: metadata(body, 'runtime', 64) ?? parsed.runtime,
      runtimeVersion: metadata(body, 'runtimeVersion', 64) ?? parsed.runtimeVersion,
      startedAt: parsed.startedAt ?? receivedAt,
    };
    items = [{ session: main, records: parsed.records }];
    // Import time is not part of the content. Keep a digest even when the client supplies a cursor.
    parts.push({ ...main, startedAt: parsed.startedAt, digest });
    for (const sub of [...subs].sort((a, b) => String(a?.id).localeCompare(String(b?.id), 'en'))) {
      if (!sub || typeof sub !== 'object') throw new CompileError('Each subagent needs an ID and transcript.');
      const subId = id(sub.id);
      const child = read(sub, 'auto', `Subagent ${subId}`);
      const p = child.parsed;
      if (p.format === 'neutral') throw new CompileError('A child transcript cannot contain a separate tree.');
      const session: SessionRecord = {
        type: 'session', kind: 'subagent', id: subId, rootId, parentId: rootId,
        spawnToolCallId: metadata(sub, 'toolUseId'), agentName: metadata(sub, 'agentType') ?? 'Sub-agent',
        title: metadata(sub, 'description', 4096) ?? p.title, runtime: main.runtime,
        runtimeVersion: p.runtimeVersion ?? main.runtimeVersion, startedAt: p.startedAt ?? main.startedAt,
      };
      items.push({ session, records: p.records });
      parts.push({ ...session, startedAt: p.startedAt, digest: child.digest });
    }
  }
  const main = items[0]!.session;
  if (serviceName) main.serviceName = serviceName;
  if (userId) main.userId = userId;
  if (environment) main.config = { ...(main.config as Body), environment };
  const revision = sha256(canonicalJson({ format, parts, serviceName, userId, environment }));
  const tree = resolveTree(items);
  const missing = tree.normalised.reduce((n, branch) =>
    n + branch.events.filter((e) => e.kind === 'tool_call' && e.result_msg == null).length, 0);
  const orphaned = tree.normalised.reduce((n, branch) =>
    n + branch.messages.filter((m) => m.kind === 'tool_result' && m.event_seq == null).length, 0);
  if (missing) warnings.push(`${missing} tool ${missing === 1 ? 'call has' : 'calls have'} no recorded result. Check whether the session is still running.`);
  if (orphaned) warnings.push(`${orphaned} tool ${orphaned === 1 ? 'result has' : 'results have'} no matching call in this capture.`);
  const summary = {
    session: main.id, format, runtime: main.runtime, title: main.title ?? null, revision, redactions,
    startedAt: main.startedAt, branches: tree.branches.length,
    events: tree.normalised.reduce((a, n) => a + n.events.length, 0),
    messages: tree.normalised.reduce((a, n) => a + n.messages.length, 0),
    warnings: [...new Set(warnings)],
  };
  return { ...tree, summary };
}

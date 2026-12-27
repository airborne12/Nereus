// Live HTTP trajectory & memory ingestion:
//   POST /api/ingest/agents           — auto-detects Claude/Codex/Gemini/OpenAI/Neutral, stores tree, scans safety rules
//   POST /api/ingest/agents/check     — batch pre-flight cursor comparison to skip unchanged local transcripts
//   POST /api/ingest/agents/memories  — remote Claude Code & Gemini CLI memory store synchronization

import type { IncomingMessage, ServerResponse } from 'node:http';
import { createGunzip } from 'node:zlib';
import { type AuthContext, authenticate } from '../../control/auth/http.ts';
import { AuthError } from '../../control/auth/store.ts';
import type { Doris } from '../../db/doris.ts';
import type { LeaseStore } from '../../db/leases.ts';
import { streamLoad, streamLoadConfigFromEnv } from '../../db/stream-load.ts';
import type { IngestKeys } from '../../rum/http.ts';
import { parseAnyTranscript } from '../../semantics/adapters/detect.ts';
import { captureStores, type MemoryStore } from '../../semantics/ingest/memory-store.ts';
import { runRulesOn } from '../../semantics/ingest/rules-scan.ts';
import type { Branch } from '../../semantics/ingest/totals.ts';
import { storeTree } from '../../semantics/ingest/tree.ts';
import type { Load } from '../../semantics/ingest/writer.ts';
import { readClaudeMemory } from '../../semantics/memories/claude-memory.ts';
import { readGeminiMemories } from '../../semantics/memories/gemini-memory.ts';
import { CompileError, sqlString } from '../../semantics/search/compile.ts';
import { redactSecrets } from '../../semantics/trajectory/export.ts';
import { sha256 } from '../../semantics/trajectory/hash.ts';
import type { CaptureRecord, Normalised, SessionRecord } from '../../semantics/trajectory/model.ts';
import { normalise } from '../../semantics/trajectory/normalise.ts';
import { sessionId } from '../../semantics/trajectory/query.ts';
import type { Send } from './request.ts';

const MAX_WIRE_BYTES = 32 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_CHECK_CURSORS = 2000;

interface ChildPayload {
  id: string;
  agentType?: string;
  description?: string;
  toolUseId?: string;
  lines?: string[];
  raw?: string;
}

interface RemoteMemoryFile {
  path: string;
  content: string;
  mtimeMs?: number;
}

interface RemoteMemoryStore {
  agent: 'claude-code' | 'gemini-cli';
  scope: string;
  files: RemoteMemoryFile[];
}

function bearerToken(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  const m = h ? /^Bearer\s+(\S+)$/i.exec(h.trim()) : null;
  return m ? m[1]! : null;
}

async function readIngestJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = req.headers['content-type'] ?? '';
  if (!/^application\/json\b/i.test(type)) throw new AuthError(415, 'request body must be application/json');
  const encoding = (req.headers['content-encoding'] ?? '').toLowerCase();
  const stream = encoding === 'gzip' ? req.pipe(createGunzip()) : req;
  const chunks: Buffer[] = [];
  let wireSize = 0;
  let size = 0;
  if (encoding === 'gzip') {
    req.on('data', (c: Buffer) => {
      wireSize += c.length;
      if (wireSize > MAX_WIRE_BYTES) req.destroy(new AuthError(413, 'compressed request body is too large'));
    });
  }
  try {
    for await (const chunk of stream) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > (encoding === 'gzip' ? MAX_UNCOMPRESSED_BYTES : MAX_WIRE_BYTES)) {
        throw new AuthError(413, 'request body is too large (max 32 MiB raw / 64 MiB uncompressed)');
      }
      chunks.push(buf);
    }
  } catch (e) {
    if (e instanceof AuthError) throw e;
    throw new AuthError(400, `malformed request stream: ${(e as Error).message}`);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new AuthError(400, 'request body is not a JSON object');
  }
}

export function cleanSessionId(candidate: string | null | undefined, fileName?: string | null, fallbackHash?: string): string {
  const sanitize = (s: string) => s.trim().replace(/[^A-Za-z0-9_.:-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 128);
  if (candidate && sanitize(candidate)) return sessionId(sanitize(candidate));
  if (fileName) {
    const base = fileName.replace(/^.*[/\\]/, '').replace(/\.(jsonl|json)$/i, '');
    const stripped = base.replace(/^rollout-\d{4}-\d{2}-\d{2}T[\d-]+-/, '');
    if (sanitize(stripped)) return sessionId(sanitize(stripped));
  }
  return sessionId(`session-${(fallbackHash ?? sha256(String(Date.now()))).slice(0, 16)}`);
}

function cursorMatches(storedCursor: string, clientCursor: string): boolean {
  if (!storedCursor || !clientCursor) return false;
  if (storedCursor === clientCursor) return true;
  const suffix = /^v2:[a-f0-9]{64}:(.*)$/.exec(storedCursor)?.[1];
  return suffix === clientCursor;
}

function redactNeutralValue(val: unknown): { value: unknown; count: number } {
  if (typeof val === 'string') {
    const r = redactSecrets(val);
    return { value: r.text, count: r.count };
  }
  if (Array.isArray(val)) {
    let count = 0;
    const next = val.map((x) => { const r = redactNeutralValue(x); count += r.count; return r.value; });
    return { value: next, count };
  }
  if (val && typeof val === 'object') {
    let count = 0;
    const entries = Object.entries(val as Record<string, unknown>).map(([k, v]) => {
      if (k === 'id' || k === 'rootId' || k === 'parentId' || k === 'type' || k === 'role' || k === 'kind' || k === 'ts' || k === 'startTs' || k === 'endTs') {
        return [k, v];
      }
      const r = redactNeutralValue(v);
      count += r.count;
      return [k, r.value];
    });
    return { value: Object.fromEntries(entries), count };
  }
  return { value: val, count: 0 };
}

export function agentIngestRoute(deps: {
  doris: Doris;
  db: string;
  auth: AuthContext;
  keys: IngestKeys;
  send: Send;
  load?: Load;
  leases?: () => LeaseStore;
}) {
  function resolveLoader(): Load | null {
    if (deps.load) return deps.load;
    if (!process.env.DORIS_BE_HTTP_URL) return null;
    const cfg = streamLoadConfigFromEnv();
    return (table, label, rows) => streamLoad(cfg, deps.db, table, label, rows);
  }

  return async function handleIngest(req: IncomingMessage, res: ServerResponse, path = '/api/ingest/agents'): Promise<void> {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, content-encoding',
      });
      res.end();
      return;
    }
    if (req.method !== 'POST') return deps.send(res, 405, { error: 'method not allowed' });

    const token = bearerToken(req);
    const byKey = token ? await deps.keys.verify(token) : false;
    const byUser = byKey ? true : Boolean(await authenticate(deps.auth, req));
    if (!byUser) return deps.send(res, 401, { error: 'valid ingestion key, API key or session login required' });

    // 1. Batch pre-flight cursor check: tells CLI shippers which sessions are already up to date.
    if (path === '/api/ingest/agents/check') {
      const body = await readIngestJson(req);
      const rawCursors = body.cursors;
      if (!rawCursors || typeof rawCursors !== 'object' || Array.isArray(rawCursors)) {
        throw new CompileError('cursors object is required');
      }
      const entries = Object.entries(rawCursors as Record<string, unknown>)
        .filter(([k, v]) => /^[A-Za-z0-9_.:-]{1,128}$/.test(k) && typeof v === 'string')
        .slice(0, MAX_CHECK_CURSORS) as [string, string][];
      if (entries.length === 0) return deps.send(res, 200, { ok: true, unchanged: [], needed: [] });
      const inList = entries.map(([id]) => sqlString(id)).join(', ');
      const rows = await deps.doris.query(
        `SELECT session_id, source_cursor FROM ${deps.db}.agent_sessions WHERE session_id IN (${inList})`,
      );
      const storedMap = new Map(rows.map((r) => [String(r.session_id), String(r.source_cursor ?? '')]));
      const unchanged: string[] = [];
      const needed: string[] = [];
      for (const [id, cur] of entries) {
        if (cursorMatches(storedMap.get(id) ?? '', cur)) unchanged.push(id);
        else needed.push(id);
      }
      return deps.send(res, 200, { ok: true, unchanged, needed });
    }

    const load = resolveLoader();
    if (!load) {
      return deps.send(res, 503, { error: 'Live trajectory ingestion requires DORIS_BE_HTTP_URL.' });
    }

    // 2. Remote memory store synchronization (Claude Code memory/*.md & Gemini GEMINI.md).
    if (path === '/api/ingest/agents/memories') {
      const body = await readIngestJson(req);
      if (!Array.isArray(body.stores)) throw new CompileError('stores array is required');
      const shouldRedact = body.redact === true;
      let redactions = 0;
      const memoryStores: MemoryStore[] = [];
      for (const rawStore of body.stores as RemoteMemoryStore[]) {
        if (!rawStore || (rawStore.agent !== 'claude-code' && rawStore.agent !== 'gemini-cli') || typeof rawStore.scope !== 'string' || !Array.isArray(rawStore.files)) {
          throw new CompileError('each store needs agent (claude-code | gemini-cli), scope and files');
        }
        const scope = rawStore.scope.trim();
        if (!scope) throw new CompileError('store scope cannot be empty');
        const memories = [];
        for (const f of rawStore.files) {
          if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') continue;
          let text = f.content;
          if (shouldRedact) {
            const r = redactSecrets(text);
            text = r.text;
            redactions += r.count;
          }
          const mtime = typeof f.mtimeMs === 'number' && Number.isFinite(f.mtimeMs) ? f.mtimeMs : Date.now();
          if (rawStore.agent === 'claude-code') {
            const m = readClaudeMemory(scope, f.path, text, mtime);
            if (m) memories.push(m);
          } else {
            memories.push(...readGeminiMemories(f.path, text, scope, mtime));
          }
        }
        memoryStores.push({ agent: rawStore.agent, scope, memories });
      }
      const report = await captureStores(
        { doris: deps.doris, db: deps.db, load, leases: deps.leases?.() },
        memoryStores,
        { reinfer: body.reinfer === true },
      );
      return deps.send(res, 200, { ok: true, redactions, ...report });
    }

    if (path !== '/api/ingest/agents') return deps.send(res, 404, { error: 'not found' });

    // 3. Trajectory session tree ingestion (auto-detected or explicit format).
    const body = await readIngestJson(req);
    const hint = typeof body.format === 'string' ? body.format : 'auto';
    const shouldRedact = body.redact === true;
    const shouldRunRules = body.runRules !== false;
    const clientCursor = typeof body.cursor === 'string' && body.cursor ? body.cursor : null;
    const force = body.force === true;
    const fileName = typeof body.fileName === 'string' ? body.fileName : null;
    let redactions = 0;

    let rootId: string;
    let detectedFormat: string;
    let detectedRuntime: string;
    let detectedTitle: string | null = null;
    let branches: Branch[];
    let normalised: Normalised[];
    let revision: string;
    let source: string;

    if (hint === 'neutral' || (hint === 'auto' && Array.isArray(body.branches))) {
      if (!Array.isArray(body.branches) || body.branches.length === 0) throw new CompileError('branches array is required');
      let rawBranches = body.branches as { session: SessionRecord; records: CaptureRecord[] }[];
      if (shouldRedact) {
        const r = redactNeutralValue(rawBranches);
        rawBranches = r.value as typeof rawBranches;
        redactions += r.count;
      }
      const mainEntry = rawBranches.find((b) => b?.session?.kind === 'main') ?? rawBranches[0]!;
      if (!mainEntry?.session?.id) throw new CompileError('main session id is required');
      rootId = sessionId(mainEntry.session.id);
      if (clientCursor && !force) {
        const [existing] = await deps.doris.query(`SELECT source_cursor FROM ${deps.db}.agent_sessions WHERE session_id = ${sqlString(rootId)}`);
        if (existing && cursorMatches(String(existing.source_cursor ?? ''), clientCursor)) {
          return deps.send(res, 200, { ok: true, status: 'unchanged', session: rootId, format: 'neutral', branches: 0, events: 0, messages: 0, risks: 0, redactions: 0 });
        }
      }
      const norm = rawBranches.map((b) => {
        const sid = sessionId(b.session.id);
        return normalise({ ...b.session, id: sid, rootId }, Array.isArray(b.records) ? b.records : []);
      });
      branches = norm.map((n): Branch => {
        const spawn = n.session.spawnToolCallId;
        const parent = spawn ? norm.find((p) => p.toolCallSeqs.has(spawn)) : undefined;
        if (n.session.kind === 'main') return { record: n.session, parentSeq: null };
        return { record: { ...n.session, parentId: parent?.session.id ?? rootId }, parentSeq: parent && spawn ? parent.toolCallSeqs.get(spawn)! : null };
      });
      normalised = norm.map((n, i) => ({ ...n, session: branches[i]!.record }));
      revision = sha256(JSON.stringify(rawBranches));
      detectedFormat = 'neutral';
      detectedRuntime = mainEntry.session.runtime ?? 'custom-agent';
      detectedTitle = mainEntry.session.title ?? null;
      source = 'otlp-http';
    } else {
      let rawText: string | null = typeof body.raw === 'string'
        ? body.raw
        : typeof body.jsonl === 'string'
          ? body.jsonl
          : Array.isArray(body.lines)
            ? body.lines.map(String).join('\n')
            : null;
      if (rawText === null || !rawText.trim()) {
        throw new CompileError('raw, jsonl, lines or branches is required');
      }
      if (shouldRedact) {
        const r = redactSecrets(rawText);
        rawText = r.text;
        redactions += r.count;
      }
      const parsed = parseAnyTranscript(rawText, hint);
      if (parsed.format === 'neutral') {
        if (parsed.branches.length === 0) throw new CompileError('branches array is empty');
        const mainEntry = parsed.branches.find((b) => b?.session?.kind === 'main') ?? parsed.branches[0]!;
        rootId = cleanSessionId(typeof body.sessionId === 'string' ? body.sessionId : mainEntry?.session?.id, fileName, sha256(rawText));
        const norm = parsed.branches.map((b) => {
          const sid = b === mainEntry ? rootId : sessionId(b.session.id);
          return normalise({ ...b.session, id: sid, rootId }, Array.isArray(b.records) ? b.records : []);
        });
        branches = norm.map((n): Branch => {
          const spawn = n.session.spawnToolCallId;
          const parent = spawn ? norm.find((p) => p.toolCallSeqs.has(spawn)) : undefined;
          if (n.session.kind === 'main') return { record: n.session, parentSeq: null };
          return { record: { ...n.session, parentId: parent?.session.id ?? rootId }, parentSeq: parent && spawn ? parent.toolCallSeqs.get(spawn)! : null };
        });
        normalised = norm.map((n, i) => ({ ...n, session: branches[i]!.record }));
        revision = sha256(rawText);
        detectedFormat = 'neutral';
        detectedRuntime = mainEntry.session.runtime ?? 'custom-agent';
        detectedTitle = mainEntry.session.title ?? null;
        source = 'otlp-http';
      } else {
        if (hint === 'claude-jsonl' && typeof body.sessionId !== 'string' && !parsed.sessionId && !fileName) {
          throw new CompileError('sessionId is required');
        }
        rootId = cleanSessionId(
          typeof body.sessionId === 'string' ? body.sessionId : parsed.sessionId,
          fileName,
          sha256(rawText),
        );
        if (clientCursor && !force) {
          const [existing] = await deps.doris.query(`SELECT source_cursor FROM ${deps.db}.agent_sessions WHERE session_id = ${sqlString(rootId)}`);
          if (existing && cursorMatches(String(existing.source_cursor ?? ''), clientCursor)) {
            return deps.send(res, 200, {
              ok: true, status: 'unchanged', session: rootId, format: parsed.format,
              runtime: parsed.runtime, branches: 0, events: 0, messages: 0, risks: 0, redactions: 0,
            });
          }
        }
        const mainRec: SessionRecord = {
          type: 'session',
          id: rootId,
          rootId,
          parentId: null,
          spawnToolCallId: null,
          kind: 'main',
          title: typeof body.title === 'string' ? body.title : parsed.title,
          agentName: typeof body.agentName === 'string' ? body.agentName : null,
          runtime: typeof body.runtime === 'string' ? body.runtime : parsed.runtime,
          runtimeVersion: typeof body.runtimeVersion === 'string' ? body.runtimeVersion : parsed.runtimeVersion,
          serviceName: typeof body.serviceName === 'string' ? body.serviceName : null,
          userId: typeof body.userId === 'string' ? body.userId : null,
          startedAt: parsed.startedAt ?? new Date().toISOString(),
        };
        const items: { record: SessionRecord; records: CaptureRecord[] }[] = [{ record: mainRec, records: parsed.records }];
        const subs = Array.isArray(body.subagents) ? (body.subagents as ChildPayload[]) : [];
        const digestParts: [string, string][] = [[rootId, sha256(rawText)]];
        for (const sub of subs) {
          const subRaw = typeof sub?.raw === 'string'
            ? sub.raw
            : Array.isArray(sub?.lines)
              ? sub.lines.map(String).join('\n')
              : null;
          if (!sub || typeof sub.id !== 'string' || subRaw === null) throw new CompileError('invalid subagent entry');
          let subText = subRaw;
          if (shouldRedact) {
            const r = redactSecrets(subText);
            subText = r.text;
            redactions += r.count;
          }
          const subId = sessionId(sub.id);
          digestParts.push([subId, sha256(subText)]);
          const subParsed = parseAnyTranscript(subText, hint === 'auto' ? undefined : hint);
          const subRecords = subParsed.format === 'neutral' ? (subParsed.branches[0]?.records ?? []) : subParsed.records;
          const subTitle = subParsed.format === 'neutral' ? (subParsed.branches[0]?.session.title ?? null) : subParsed.title;
          const subVer = subParsed.format === 'neutral' ? (subParsed.branches[0]?.session.runtimeVersion ?? null) : subParsed.runtimeVersion;
          const subStart = subParsed.format === 'neutral' ? (subParsed.branches[0]?.session.startedAt ?? null) : subParsed.startedAt;
          items.push({
            record: {
              type: 'session',
              id: subId,
              rootId,
              parentId: rootId,
              spawnToolCallId: typeof sub.toolUseId === 'string' ? sub.toolUseId : null,
              kind: 'subagent',
              title: typeof sub.description === 'string' ? sub.description : subTitle,
              agentName: typeof sub.agentType === 'string' ? sub.agentType : 'Sub-agent',
              runtime: mainRec.runtime,
              runtimeVersion: subVer ?? mainRec.runtimeVersion,
              startedAt: subStart ?? mainRec.startedAt,
            },
            records: subRecords,
          });
        }
        const norm = items.map((x) => normalise(x.record, x.records));
        branches = norm.map((n): Branch => {
          const spawn = n.session.spawnToolCallId;
          const parent = spawn ? norm.find((p) => p.toolCallSeqs.has(spawn)) : undefined;
          if (n.session.kind === 'main') return { record: n.session, parentSeq: null };
          return { record: { ...n.session, parentId: parent?.session.id ?? rootId }, parentSeq: parent && spawn ? parent.toolCallSeqs.get(spawn)! : null };
        });
        normalised = norm.map((n, i) => ({ ...n, session: branches[i]!.record }));
        revision = sha256(JSON.stringify(digestParts));
        detectedFormat = parsed.format;
        detectedRuntime = mainRec.runtime;
        detectedTitle = mainRec.title;
        source = 'http-stream';
      }
    }

    const cursorTag = clientCursor ?? 'live';
    const stored = await storeTree({ doris: deps.doris, db: deps.db, load }, rootId, branches, normalised, `v2:${revision}:${cursorTag}`, source);
    const risks = shouldRunRules ? await runRulesOn({ doris: deps.doris, db: deps.db, load }, rootId) : null;
    deps.send(res, 200, {
      ok: true,
      status: 'imported',
      session: rootId,
      format: detectedFormat,
      runtime: detectedRuntime,
      title: detectedTitle,
      revision,
      risks,
      redactions,
      ...stored,
    });
  };
}

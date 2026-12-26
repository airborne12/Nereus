// Live HTTP trajectory ingestion (`POST /api/ingest/agents`): accepts either Claude JSONL lines
// or neutral SessionRecord + CaptureRecord[] trees, authenticated by an ingestion key or API key.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type AuthContext, authenticate, readJson } from '../../control/auth/http.ts';
import type { Doris } from '../../db/doris.ts';
import { streamLoad, streamLoadConfigFromEnv } from '../../db/stream-load.ts';
import type { IngestKeys } from '../../rum/http.ts';
import { readTranscript } from '../../semantics/adapters/claude-transcript.ts';
import type { Branch } from '../../semantics/ingest/totals.ts';
import { storeTree } from '../../semantics/ingest/tree.ts';
import type { Load } from '../../semantics/ingest/writer.ts';
import { CompileError } from '../../semantics/search/compile.ts';
import { sha256 } from '../../semantics/trajectory/hash.ts';
import type { CaptureRecord, Normalised, SessionRecord } from '../../semantics/trajectory/model.ts';
import { normalise } from '../../semantics/trajectory/normalise.ts';
import { sessionId } from '../../semantics/trajectory/query.ts';
import type { Send } from './request.ts';

const MAX_BODY = 10 * 1024 * 1024;

interface ChildPayload {
  id: string;
  agentType?: string;
  description?: string;
  toolUseId?: string;
  lines: string[];
}

function bearerToken(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  const m = h ? /^Bearer\s+(\S+)$/i.exec(h.trim()) : null;
  return m ? m[1]! : null;
}

export function agentIngestRoute(deps: {
  doris: Doris;
  db: string;
  auth: AuthContext;
  keys: IngestKeys;
  send: Send;
  load?: Load;
}) {
  return async function handleIngest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type',
      });
      res.end();
      return;
    }
    if (req.method !== 'POST') return deps.send(res, 405, { error: 'method not allowed' });

    const token = bearerToken(req);
    const byKey = token ? await deps.keys.verify(token) : false;
    const byUser = byKey ? true : Boolean(await authenticate(deps.auth, req));
    if (!byUser) return deps.send(res, 401, { error: 'valid ingestion key or API key required' });

    let load = deps.load;
    if (!load) {
      if (!process.env.DORIS_BE_HTTP_URL) {
        return deps.send(res, 503, { error: 'Live trajectory ingestion requires DORIS_BE_HTTP_URL.' });
      }
      const cfg = streamLoadConfigFromEnv();
      load = (table, label, rows) => streamLoad(cfg, deps.db, table, label, rows);
    }

    const body = await readJson(req);
    const format = typeof body.format === 'string' ? body.format : 'claude-jsonl';

    let rootId: string;
    let branches: Branch[];
    let normalised: Normalised[];
    let revision: string;
    let source: string;

    if (format === 'claude-jsonl') {
      if (typeof body.sessionId !== 'string') throw new CompileError('sessionId is required');
      rootId = sessionId(body.sessionId);
      const lines = Array.isArray(body.lines)
        ? body.lines.map(String)
        : typeof body.jsonl === 'string' ? body.jsonl.split('\n') : null;
      if (!lines || lines.length === 0) throw new CompileError('lines or jsonl is required');
      const mainRes = readTranscript(lines);
      const mainRec: SessionRecord = {
        type: 'session', id: rootId, rootId, parentId: null, spawnToolCallId: null, kind: 'main',
        title: typeof body.title === 'string' ? body.title : mainRes.title,
        agentName: typeof body.agentName === 'string' ? body.agentName : null,
        runtime: typeof body.runtime === 'string' ? body.runtime : 'claude-code',
        runtimeVersion: typeof body.runtimeVersion === 'string' ? body.runtimeVersion : mainRes.runtimeVersion,
        serviceName: typeof body.serviceName === 'string' ? body.serviceName : null,
        userId: typeof body.userId === 'string' ? body.userId : null,
        startedAt: mainRes.startedAt ?? new Date().toISOString(),
      };
      const items: { record: SessionRecord; records: CaptureRecord[] }[] = [{ record: mainRec, records: mainRes.records }];
      const subs = Array.isArray(body.subagents) ? (body.subagents as ChildPayload[]) : [];
      const digestParts: [string, string][] = [[rootId, sha256(lines.join('\n'))]];
      for (const sub of subs) {
        if (!sub || typeof sub.id !== 'string' || !Array.isArray(sub.lines)) throw new CompileError('invalid subagent entry');
        const subId = sessionId(sub.id);
        const subLines = sub.lines.map(String);
        digestParts.push([subId, sha256(subLines.join('\n'))]);
        const subRes = readTranscript(subLines);
        items.push({
          record: {
            type: 'session', id: subId, rootId, parentId: rootId,
            spawnToolCallId: typeof sub.toolUseId === 'string' ? sub.toolUseId : null,
            kind: 'subagent',
            title: typeof sub.description === 'string' ? sub.description : subRes.title,
            agentName: typeof sub.agentType === 'string' ? sub.agentType : 'Sub-agent',
            runtime: mainRec.runtime, runtimeVersion: subRes.runtimeVersion ?? mainRec.runtimeVersion,
            startedAt: subRes.startedAt ?? mainRec.startedAt,
          },
          records: subRes.records,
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
      source = 'http-stream';
    } else if (format === 'neutral') {
      if (!Array.isArray(body.branches) || body.branches.length === 0) throw new CompileError('branches array is required');
      const rawBranches = body.branches as { session: SessionRecord; records: CaptureRecord[] }[];
      const mainEntry = rawBranches.find((b) => b?.session?.kind === 'main') ?? rawBranches[0]!;
      if (!mainEntry?.session?.id) throw new CompileError('main session id is required');
      rootId = sessionId(mainEntry.session.id);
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
      revision = sha256(JSON.stringify(body.branches));
      source = 'otlp-http';
    } else {
      throw new CompileError("format must be 'claude-jsonl' or 'neutral'");
    }

    const stored = await storeTree({ doris: deps.doris, db: deps.db, load }, rootId, branches, normalised, `v2:${revision}:live`, source);
    deps.send(res, 200, { ok: true, session: rootId, revision, ...stored });
  };
}

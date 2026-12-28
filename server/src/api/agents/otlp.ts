// Native OpenTelemetry (OTLP/HTTP JSON & Protobuf) trace ingestion endpoint:
//   POST /api/otlp/v1/traces (and /v1/traces)
// Writes all incoming spans to `${db}.otel_traces` AND incrementally reconstructs GenAI agent
// trajectories (with full context windows, compactions, sub-agents and safety rules) in Doris.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { ImportSource, Receipt } from '../../control/agent-imports.ts';
import { type AuthContext, authenticate } from '../../control/auth/http.ts';
import { AuthError } from '../../control/auth/store.ts';
import type { IngestKeys } from '../../control/ingest-keys.ts';
import type { Doris } from '../../db/doris.ts';
import { streamLoad, streamLoadConfigFromEnv } from '../../db/stream-load.ts';
import { fromOtelTraceRow, type OtlpSpan, parseOtlpJson, parseOtlpProtobuf, redactOtlpSpans, toOtelTraceRow } from '../../semantics/adapters/otlp-proto.ts';
import { reconstructOtlpTrajectories } from '../../semantics/adapters/otlp-genai.ts';
import { prepareTrajectory } from '../../semantics/ingest/prepare.ts';
import { runRulesOn } from '../../semantics/ingest/rules-scan.ts';
import { storeTree } from '../../semantics/ingest/tree.ts';
import { batches, labelFor, type Load } from '../../semantics/ingest/writer.ts';
import { sqlString } from '../../semantics/search/compile.ts';
import { importEnvironment, importSetup } from './ingest-body.ts';
import type { Send } from './request.ts';

const MAX_WIRE_BYTES = 32 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
const unzip = promisify(gunzip);

interface OtlpDeps {
  doris: Doris;
  db: string;
  auth: AuthContext;
  keys: IngestKeys;
  send: Send;
  load?: Load;
}

function extractToken(req: IncomingMessage): string | null {
  const direct = req.headers['x-nereus-key'];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  let rawAuth = req.headers.authorization?.trim() ?? '';
  if (rawAuth.includes('%20')) {
    try { rawAuth = decodeURIComponent(rawAuth); } catch { /* ignore malformed escape */ }
  }
  const m = /^Bearer\s+(\S+)$/i.exec(rawAuth);
  return m?.[1] ?? null;
}

async function readOtlpBody(req: IncomingMessage): Promise<{ isProto: boolean; bytes: Buffer }> {
  const ct = (req.headers['content-type'] ?? 'application/json').toLowerCase();
  const isProto = ct.includes('application/x-protobuf') || ct.includes('application/protobuf');
  const isJson = ct.includes('application/json');
  if (!isProto && !isJson) {
    throw new AuthError(415, 'OTLP traces require Content-Type application/json or application/x-protobuf.');
  }
  const encoding = (req.headers['content-encoding'] ?? 'identity').toLowerCase();
  if (!['identity', 'gzip'].includes(encoding)) {
    throw new AuthError(415, 'OTLP traces support identity or gzip Content-Encoding.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_WIRE_BYTES) {
      req.resume();
      throw new AuthError(413, 'OTLP payload exceeds 32 MiB.');
    }
    chunks.push(chunk);
  }
  let bytes: Buffer = Buffer.concat(chunks);
  if (encoding === 'gzip') {
    try { bytes = await unzip(bytes, { maxOutputLength: MAX_EXPANDED_BYTES }); }
    catch { throw new AuthError(400, 'Invalid gzip OTLP body.'); }
  }
  return { isProto, bytes };
}

function resolveLoader(deps: OtlpDeps): Load {
  if (deps.load) return deps.load;
  if (!process.env.DORIS_BE_HTTP_URL) {
    throw new AuthError(503, 'Configure DORIS_BE_HTTP_URL to enable OTLP Stream Load.');
  }
  const cfg = streamLoadConfigFromEnv();
  return (table, label, rows) => streamLoad(cfg, deps.db, table, label, rows);
}

export function otlpIngestRoute(deps: OtlpDeps) {
  return async function handleOtlp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') return deps.send(res, 405, { error: 'method not allowed' });

    const token = extractToken(req);
    const keyId = token ? await deps.keys.agentKeyId(token) : null;
    const user = keyId ? null : await authenticate(deps.auth, req);
    if (!user && !keyId) {
      return deps.send(res, 401, { error: 'Provide an active Nereus Agent key in Authorization: Bearer <key>.' });
    }
    if (user?.role === 'member') {
      return deps.send(res, 403, { error: 'Members have read-only access. Use an Agent key to ingest OTLP spans.' });
    }

    const owner = keyId ? `agent-key-${keyId}` : `agent-user-${user!.id}`;
    const hdrChannel = req.headers['x-nereus-sdk'] ? 'sdk' : 'otlp';
    const hdrSetup = (() => {
      try { return importSetup(req.headers['x-nereus-setup-id']); } catch { return null; }
    })();
    const hdrEnv = (() => {
      try { return importEnvironment(req.headers['x-nereus-environment']); } catch { return null; }
    })();
    const source: ImportSource = { keyId, userId: user?.id ?? null, setupId: hdrSetup, environment: hdrEnv, channel: hdrChannel };
    const recordReceipt = async (r: Receipt) => {
      try { await deps.keys.imports.record(source, r); } catch { /* non-fatal operational history */ }
    };

    try {
      const { isProto, bytes } = await readOtlpBody(req);
      let rawSpans: OtlpSpan[];
      if (isProto) {
        try { rawSpans = parseOtlpProtobuf(bytes); }
        catch { throw new AuthError(400, 'Malformed OTLP protobuf ExportTraceServiceRequest.'); }
      } else {
        let parsed: Record<string, unknown>;
        try {
          const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
          parsed = v as Record<string, unknown>;
        } catch {
          throw new AuthError(400, 'Malformed OTLP JSON ExportTraceServiceRequest.');
        }
        rawSpans = parseOtlpJson(parsed);
      }

      const { spans, redactions } = redactOtlpSpans(rawSpans);
      const load = resolveLoader(deps);

      // 1. Write all spans into Doris `otel_traces` so microservice spans and agent spans share the warehouse.
      if (spans.length > 0) {
        const traceRows = spans.map(toOtelTraceRow);
        const runId = `otlp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        for (const [i, part] of batches(traceRows).entries()) {
          await load('otel_traces', labelFor('otel_traces', 'batch', i, part, runId), part);
        }
      }

      // 2. Group and reconstruct any GenAI / Agent trajectories present in this batch.
      const preliminary = reconstructOtlpTrajectories(spans);
      const importedSessions: string[] = [];

      for (const treeCandidate of preliminary) {
        const sid = treeCandidate.sessionId;
        source.channel = treeCandidate.isSdk || hdrChannel === 'sdk' ? 'sdk' : 'otlp';
        if (!source.setupId && treeCandidate.setupId) {
          try { source.setupId = importSetup(treeCandidate.setupId); } catch { /* ignore invalid */ }
        }
        if (!source.environment && treeCandidate.environment) {
          try { source.environment = importEnvironment(treeCandidate.environment); } catch { /* ignore invalid */ }
        }

        await deps.keys.imports.withWriter(deps.db, [sid], async () => {
          // Check ownership if session already exists
          const existing = await deps.doris.query(
            `SELECT session_id, source FROM ${deps.db}.agent_sessions WHERE session_id = ${sqlString(sid)} LIMIT 1`,
          );
          if (existing[0] && !user && existing[0].source !== owner) {
            return;
          }

          // Merge prior spans for the same trace_ids or session_id from `otel_traces` so multi-batch streaming builds one complete trajectory.
          const batchTraceIds = [...new Set(spans.map((s) => s.traceId))].slice(0, 64);
          let mergedMap = new Map<string, OtlpSpan>();
          if (existing.length > 0 || batchTraceIds.length > 0) {
            const traceCond = batchTraceIds.length
              ? `trace_id IN (${batchTraceIds.map(sqlString).join(', ')})`
              : 'FALSE';
            const priorRows = await deps.doris.query(
              `SELECT * FROM ${deps.db}.otel_traces
               WHERE (${traceCond}
                 OR cast(span_attributes['nereus.session.id'] AS STRING) = ${sqlString(sid)}
                 OR cast(span_attributes['gen_ai.conversation.id'] AS STRING) = ${sqlString(sid)}
                 OR cast(span_attributes['session.id'] AS STRING) = ${sqlString(sid)}
                 OR cast(span_attributes['langfuse.session.id'] AS STRING) = ${sqlString(sid)})
               ORDER BY timestamp ASC LIMIT 5000`,
            ).catch(() => []);
            for (const row of priorRows) {
              const hydrated = fromOtelTraceRow(row);
              if (hydrated) mergedMap.set(`${hydrated.traceId}:${hydrated.spanId}`, hydrated);
            }
          }
          for (const s of spans) mergedMap.set(`${s.traceId}:${s.spanId}`, s);

          const rebuilt = reconstructOtlpTrajectories([...mergedMap.values()]).find((t) => t.sessionId === sid) ?? treeCandidate;
          const prepared = prepareTrajectory({
            format: 'neutral',
            redact: false,
            clientRedactions: redactions,
            sessionId: sid,
            serviceName: rebuilt.serviceName ?? undefined,
            userId: rebuilt.userId ?? undefined,
            environment: source.environment ?? rebuilt.environment ?? undefined,
            branches: rebuilt.branches,
          });

          const branchIds = prepared.branches.map((b) => b.record.id);
          await storeTree(
            { db: deps.db, doris: deps.doris, load },
            sid,
            prepared.branches,
            prepared.normalised,
            `v2:${prepared.summary.revision}:otlp`,
            owner,
          );
          let risks: number | null = null;
          let reason: string | undefined;
          try {
            risks = await runRulesOn({ db: deps.db, doris: deps.doris, load }, sid);
          } catch {
            reason = 'scan_pending';
          }
          await recordReceipt({
            status: 'imported',
            reason,
            session: sid,
            format: 'otlp-genai',
            messages: prepared.summary.messages,
            events: prepared.summary.events,
            branches: branchIds.length,
            risks,
            redactions,
          });
          importedSessions.push(sid);
        });
      }

      // Respond per OTLP/HTTP specification
      if (isProto) {
        res.writeHead(200, { 'content-type': 'application/x-protobuf', 'content-length': 0, 'cache-control': 'no-store' });
        res.end();
      } else {
        deps.send(res, 200, { partialSuccess: {}, sessions: importedSessions });
      }
    } catch (e) {
      const status = e instanceof AuthError ? e.status : 400;
      await recordReceipt({ status: status >= 500 ? 'failed' : 'rejected', reason: status === 413 ? 'size_limit' : 'invalid_input' });
      deps.send(res, status, { error: (e as Error).message });
    }
  };
}

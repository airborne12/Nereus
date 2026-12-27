// All three import clients use the same validation and conditional write path.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ImportSource, Receipt } from '../../control/agent-imports.ts';
import { type AuthContext, authenticate } from '../../control/auth/http.ts';
import { AuthError } from '../../control/auth/store.ts';
import type { Doris, Row } from '../../db/doris.ts';
import type { LeaseStore } from '../../db/leases.ts';
import { streamLoad, streamLoadConfigFromEnv } from '../../db/stream-load.ts';
import type { IngestKeys } from '../../control/ingest-keys.ts';
import { captureStores, type MemoryStore } from '../../semantics/ingest/memory-store.ts';
import { prepareTrajectory } from '../../semantics/ingest/prepare.ts';
import { runRulesOn } from '../../semantics/ingest/rules-scan.ts';
import { storeTree } from '../../semantics/ingest/tree.ts';
import type { Load } from '../../semantics/ingest/writer.ts';
import { readClaudeMemory } from '../../semantics/memories/claude-memory.ts';
import { readGeminiMemories } from '../../semantics/memories/gemini-memory.ts';
import { SCOPE_BYTES } from '../../semantics/memories/model.ts';
import { CompileError, sqlString } from '../../semantics/search/compile.ts';
import { sha256 } from '../../semantics/trajectory/hash.ts';
import { redactSecrets } from '../../semantics/trajectory/scrub.mjs';
import { importChannel, importEnvironment, importSetup, readIngestJson } from './ingest-body.ts';
import type { Send } from './request.ts';

export { cleanSessionId } from '../../semantics/ingest/prepare.ts';

const BASE = '/api/ingest/agents';
const MAX_CHECK_CURSORS = 2000;
const CURSOR = /^v2:([a-f0-9]{64}):(.*)$/;
const validCursor = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !/[\0\r\n]/.test(v);
const revisionOf = (r: Row) => CURSOR.exec(String(r.source_cursor))?.[1] ?? sha256(String(r.source_cursor ?? ''));

interface RemoteMemoryStore {
  agent: 'claude-code' | 'gemini-cli';
  scope: string;
  files: { path: string; content: string; mtimeMs?: number }[];
}

interface Deps {
  doris: Doris;
  db: string;
  auth: AuthContext;
  keys: IngestKeys;
  send: Send;
  load?: Load;
  leases?: () => LeaseStore;
}

function resolveLoader(deps: Deps): Load {
  if (deps.load) return deps.load;
  if (!process.env.DORIS_BE_HTTP_URL) throw new AuthError(503, 'Ask an administrator to configure DORIS_BE_HTTP_URL for trajectory imports.');
  const cfg = streamLoadConfigFromEnv();
  return (table, label, rows) => streamLoad(cfg, deps.db, table, label, rows);
}

async function checkCursors({ doris, db }: Deps, cursors: unknown, owner: string, rules: boolean) {
  if (!cursors || typeof cursors !== 'object' || Array.isArray(cursors)) throw new CompileError('cursors object is required.');
  const entries = Object.entries(cursors);
  if (entries.length > MAX_CHECK_CURSORS) throw new CompileError(`Send at most ${MAX_CHECK_CURSORS} cursors per request.`);
  if (entries.some(([k, v]) => !/^[A-Za-z0-9_.:-]{1,128}$/.test(k) || !validCursor(v))) {
    throw new CompileError('Invalid session ID or cursor.');
  }
  const unchanged: string[] = [];
  const needed: string[] = [];
  const revisions: Record<string, string> = Object.create(null);
  if (entries.length) {
    const ids = entries.map(([k]) => sqlString(k)).join(', ');
    const rows = await doris.query(`SELECT session_id, source_cursor, safety_risks FROM ${db}.agent_sessions
      WHERE source = ${sqlString(owner)} AND session_id IN (${ids})`);
    const map = new Map(rows.map((r) => [String(r.session_id), r]));
    for (const [id, cursor] of entries) {
      const row = map.get(id);
      if (row) revisions[id] = revisionOf(row);
      if (row && CURSOR.exec(String(row.source_cursor))?.[2] === cursor && (!rules || row.safety_risks != null)) unchanged.push(id);
      else needed.push(id);
    }
  }
  return { ok: true, unchanged, needed, revisions };
}

async function processTree(deps: Deps, body: Record<string, unknown>, owner: string, admin: boolean, preview: boolean, load: Load) {
  const { db, doris } = deps;
  if (body.cursor != null && !validCursor(body.cursor)) throw new CompileError('Invalid cursor.');
  const tree = prepareTrajectory(body);
  const { summary, branches, normalised } = tree;
  const { session, revision } = summary;
  const ids = branches.map((b) => b.record.id);
  const run = async () => {
    const rows = await doris.query(`SELECT session_id, root_id, source, source_cursor, safety_risks FROM ${db}.agent_sessions
      WHERE session_id IN (${ids.map(sqlString).join(', ')})`);
    if (rows.some((r) => r.root_id !== session)) {
      throw new AuthError(409, 'A branch ID belongs to a different session. Choose unique IDs for the whole tree.');
    }
    const existing = rows.find((r) => r.session_id === session);
    const current = existing ? revisionOf(existing) : null;
    const replaceable = Boolean(existing && (admin || (owner.startsWith('agent-key-') && existing.source === owner)));
    const foreignKey = Boolean(existing && owner.startsWith('agent-key-') && existing.source !== owner);
    const unchanged = !foreignKey && current === revision;
    const status = unchanged ? 'unchanged' : existing ? 'conflict' : 'new';
    const previousRisks = existing?.safety_risks == null ? null : Number(existing.safety_risks);
    if (preview) return { ...summary, status, risks: unchanged ? previousRisks : null,
      currentRevision: replaceable ? current : null, replaceable };
    // A lost response may be retried even if the original expectedRevision is now stale.
    if (!unchanged) {
      if (existing && (!replaceable || body.force !== true || body.expectedRevision !== current)
          || !existing && body.expectedRevision != null) {
        throw new AuthError(409, 'Session ID already used or changed since preview. Check again before replacing, or use a new ID.');
      }
      await storeTree({ db, doris, load }, session, branches, normalised, `v2:${revision}:${body.cursor ?? 'live'}`, owner);
    } else if (existing?.source === owner && body.cursor && CURSOR.exec(String(existing.source_cursor))?.[2] !== body.cursor) {
      await doris.query(`UPDATE ${db}.agent_sessions SET source_cursor = ${sqlString(`v2:${revision}:${body.cursor}`)}
        WHERE session_id = ${sqlString(session)}`);
    }
    let risks = unchanged ? previousRisks : null;
    let reason: string | undefined;
    if (body.runRules !== false && risks === null) {
      try { risks = await runRulesOn({ db, doris, load }, session); }
      catch {
        reason = 'scan_pending';
        summary.warnings.push('Session saved. The risk scan could not finish. Retry this request to scan again.');
      }
    }
    return { ...summary, status: unchanged ? 'unchanged' as const : 'imported' as const, risks, reason };
  };
  const result = preview ? await run() : await deps.keys.imports.withWriter(db, ids, run);
  if (!result) throw new AuthError(409, 'A write to this session is in progress. Check again shortly.');
  return result;
}

export function agentIngestRoute(deps: Deps) {
  return async function handleIngest(req: IncomingMessage, res: ServerResponse, path = BASE): Promise<void> {
    if (req.method !== 'POST') return deps.send(res, 405, { error: 'method not allowed' });
    if (![BASE, BASE + '/check', BASE + '/verify', BASE + '/validate', BASE + '/memories'].includes(path)) {
      return deps.send(res, 404, { error: 'not found' });
    }
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization?.trim() ?? '')?.[1];
    const keyId = token ? await deps.keys.agentKeyId(token) : null;
    const user = keyId ? null : await authenticate(deps.auth, req);
    if (!user && !keyId) return deps.send(res, 401, { error: 'Use a private Agent key, API key or signed-in session. Browser SDK keys cannot send Agent data.' });
    if (user?.role === 'member' && path !== BASE + '/validate') {
      return deps.send(res, 403, { error: 'Members can preview files. Ask an admin to import or provide a private Agent key.' });
    }
    const owner = keyId ? `agent-key-${keyId}` : `agent-user-${user!.id}`;
    const source: ImportSource = { keyId, userId: user?.id ?? null, setupId: null, environment: null, channel: 'http' };
    const receipt = async (r: Receipt) => {
      // A secondary history write must never convert a committed upload into a failed one.
      try { await deps.keys.imports.record(source, r); return true; }
      catch { console.error('Agent import receipt unavailable'); return false; }
    };
    const preview = path === BASE + '/validate';
    try {
      const body = await readIngestJson(req);
      source.channel = importChannel(body.channel) ?? 'http';
      source.setupId = importSetup(body.setupId);
      source.environment = importEnvironment(body.environment);
      for (const flag of ['redact', 'force', 'runRules', 'confirmEmpty', 'reinfer']) {
        if (flag in body && typeof body[flag] !== 'boolean') throw new CompileError(`${flag} must be true or false.`);
      }
      if (path === BASE + '/check') {
        return deps.send(res, 200, await checkCursors(deps, body.cursors, owner, body.runRules !== false));
      }
      const load = resolveLoader(deps);
      if (path === BASE + '/verify') {
        const required = ['sessions', 'events', 'messages', 'contexts', 'prompts'].flatMap((table) => [table, 'import_' + table]);
        await deps.doris.query([...required, 'risks'].map((table) =>
          `SELECT 1 FROM ${deps.db}.agent_${table}`).join('\nUNION ALL ') + ' LIMIT 0');
        const recorded = await receipt({ status: 'verified' });
        return deps.send(res, 200, { ok: true, status: 'verified', recorded });
      }
      if (path === '/api/ingest/agents/memories') {
        if (!Array.isArray(body.stores) || !body.stores.length) throw new CompileError('Provide at least one memory store.');
        const shouldRedact = body.redact !== false;
        let redactions = 0;
        const memoryStores: MemoryStore[] = [];
        for (const rawStore of body.stores as RemoteMemoryStore[]) {
          if (!rawStore || (rawStore.agent !== 'claude-code' && rawStore.agent !== 'gemini-cli') || typeof rawStore.scope !== 'string' || !Array.isArray(rawStore.files)) {
            throw new CompileError('each store needs agent (claude-code | gemini-cli), scope and files');
          }
          const name = rawStore.scope.trim();
          // An import is a complete snapshot and can mark absent entries removed. Two
          // workstations using the same local project name must not own the same snapshot.
          const scope = keyId ? `${owner}:${name}` : name;
          if (!name || /[\0\r\n]/.test(name) || redactSecrets(name).count || Buffer.byteLength(scope) > SCOPE_BYTES) {
            throw new CompileError('Use a short, non-sensitive memory scope.');
          }
          if (memoryStores.some((s) => s.agent === rawStore.agent && s.scope === scope)) {
            throw new CompileError('Send one complete snapshot per memory scope.');
          }
          const memories = [];
          for (const f of rawStore.files) {
            if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') throw new CompileError('Each memory file requires a path and content.');
            const file = f.path.split(/[/\\]/).at(-1);
            if (!file || /^\.+$/.test(file) || /[\0\r\n]/.test(file) || redactSecrets(file).count) {
              throw new CompileError('Use a plain memory file name without credentials.');
            }
            let text = f.content;
            if (shouldRedact) {
              const r = redactSecrets(text);
              text = r.text;
              redactions += r.count;
            }
            const mtime = typeof f.mtimeMs === 'number' && Number.isFinite(f.mtimeMs) ? f.mtimeMs : Date.now();
            if (rawStore.agent === 'claude-code') {
              const m = readClaudeMemory(scope, file, text, mtime);
              if (m) memories.push(m);
            } else {
              memories.push(...readGeminiMemories(file, text, scope, mtime));
            }
          }
          if (!memories.length && body.confirmEmpty !== true) {
            throw new CompileError('Empty memory snapshots require confirmEmpty to mark previous entries removed.');
          }
          memoryStores.push({ agent: rawStore.agent, scope, memories });
        }
        const report = await captureStores(
          { doris: deps.doris, db: deps.db, load, leases: deps.leases?.() },
          memoryStores,
          { reinfer: body.reinfer === true },
        );
        const partial = report.failed.length > 0 || report.held > 0;
        await receipt({ status: partial ? 'failed' : 'memories', redactions, reason: partial ? 'memory_partial' : undefined });
        return deps.send(res, 200, { ok: !partial, redactions, ...report,
          failed: report.failed.map(() => ({ error: 'Memory store write failed. Retry the snapshot.' })) });
      }

      const result = await processTree(deps, body, owner, user?.role === 'admin', preview, load);
      if (preview) return deps.send(res, 200, { ok: true, ...result });
      const recorded = await receipt({ ...result, status: result.status === 'unchanged' ? 'unchanged' : 'imported' });
      if (!recorded) result.warnings.push('The session is saved, but import history is temporarily unavailable.');
      deps.send(res, 200, { ok: true, ...result, recorded });
    } catch (e) {
      const status = e instanceof AuthError ? e.status : e instanceof CompileError ? 400 : 503;
      const reason = status === 409 ? 'conflict' : status === 413 ? 'size_limit' : status >= 500 ? 'storage' : 'invalid_input';
      if (!preview && path !== BASE + '/check') await receipt({ status: status >= 500 ? 'failed' : 'rejected', reason });
      const error = e instanceof AuthError || e instanceof CompileError ? e.message : 'Import storage unavailable. Check your connection and retry this session.';
      if (status >= 500) console.error('Agent import failed', reason, e instanceof Error ? e.name : 'unknown');
      deps.send(res, status, { error, reason });
    }
  };
}

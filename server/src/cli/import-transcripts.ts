// Imports Claude Code transcripts into the agent tables.
//
//   node src/cli/import-transcripts.ts [--force] <dir-or-file>...
//
// A directory is searched two levels deep for <session>.jsonl files; each session's sub-agents are
// read from <session>/subagents/. Trees whose file metadata matches the stored cursor are skipped
// unless --force is given. Doris is reached through DORIS_HOST, DORIS_PORT, DORIS_USER,
// DORIS_PASSWORD, DORIS_DB and DORIS_BE_HTTP_URL.

import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { escape } from 'mysql2';
import { Doris, configFromEnv } from '../db/doris.ts';
import { streamLoad, streamLoadConfigFromEnv } from '../db/stream-load.ts';
import { readTranscript, type TranscriptResult } from '../semantics/adapters/claude-transcript.ts';
import type { Branch } from '../semantics/ingest/totals.ts';
import { storeTree } from '../semantics/ingest/tree.ts';
import type { Load } from '../semantics/ingest/writer.ts';
import { sha256 } from '../semantics/trajectory/hash.ts';
import type { Normalised, SessionRecord } from '../semantics/trajectory/model.ts';
import { normalise } from '../semantics/trajectory/normalise.ts';

export interface Tree { branches: Branch[]; normalised: Normalised[]; revision: string; skipped: Record<string, number>; malformed: number; unresolved: number }
export interface ImportReport {
  session: string; status: 'imported' | 'unchanged'; branches: number; events: number; messages: number;
  skipped: Record<string, number>; malformed: number; unresolved: number;
}

const isDir = (p: string) => stat(p).then((s) => s.isDirectory(), () => false);

export async function findTranscripts(paths: readonly string[], depth = 2): Promise<string[]> {
  const found: string[] = [];
  for (const p of paths) {
    if (!(await isDir(p))) {
      if (p.endsWith('.jsonl')) found.push(p);
      continue;
    }
    const names = (await readdir(p)).sort();
    found.push(...names.filter((n) => n.endsWith('.jsonl')).map((n) => join(p, n)));
    if (depth > 1) {
      const dirs = names.filter((n) => n !== 'subagents').map((n) => join(p, n));
      for (const d of dirs) if (await isDir(d)) found.push(...(await findTranscripts([d], depth - 1)));
    }
  }
  return found;
}

const subagents = (file: string) => join(dirname(file), basename(file, '.jsonl'), 'subagents');
const namesIn = (dir: string) => readdir(dir).catch((e: NodeJS.ErrnoException) => {
  if (e.code === 'ENOENT') return [] as string[];
  throw e;
});

/** Cheap skip check. The content revision is computed separately, from bytes actually read. */
export async function cursorOf(file: string): Promise<string> {
  const s = await stat(file);
  const dir = subagents(file);
  const files = (await namesIn(dir)).filter((f) => /\.(jsonl|meta\.json)$/.test(f)).sort();
  const children = await Promise.all(files.map(async (name) => {
    const child = await stat(join(dir, name));
    return [name, child.size, child.mtimeMs, child.ctimeMs];
  }));
  return JSON.stringify({ bytes: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, children: sha256(JSON.stringify(children)) });
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function record(id: string, rootId: string, r: TranscriptResult, extra: Partial<SessionRecord>): SessionRecord {
  return { type: 'session', id, rootId, parentId: null, spawnToolCallId: null, kind: 'main', title: r.title, agentName: null,
    runtime: 'claude-code', runtimeVersion: r.runtimeVersion, startedAt: r.startedAt ?? new Date(0).toISOString(), ...extra };
}

export async function readTree(file: string): Promise<Tree> {
  const id = basename(file, '.jsonl');
  const sources: [string, string][] = [];
  const source = async (path: string, optional = false) => {
    const content = await readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (optional && e.code === 'ENOENT') return '{}';
      throw e;
    });
    sources.push([basename(path), sha256(content)]);
    return content;
  };
  const main = readTranscript((await source(file)).split('\n'));
  const read: { result: TranscriptResult; record: SessionRecord }[] = [{ result: main, record: record(id, id, main, {}) }];
  const subDir = subagents(file);
  const subFiles = (await namesIn(subDir)).filter((n) => n.endsWith('.jsonl')).sort();
  for (const f of subFiles) {
    const meta = JSON.parse(await source(join(subDir, f.replace(/\.jsonl$/, '.meta.json')), true)) as Record<string, unknown>;
    const result = readTranscript((await source(join(subDir, f))).split('\n'));
    read.push({ result, record: record(basename(f, '.jsonl'), id, result, {
      kind: 'subagent', parentId: id, spawnToolCallId: str(meta.toolUseId), agentName: str(meta.agentType),
      title: str(meta.description) ?? result.title, startedAt: result.startedAt ?? main.startedAt ?? new Date(0).toISOString(),
    }) });
  }
  const normalised = read.map((x) => normalise(x.record, x.result.records));
  // A branch's parent is the branch that issued the tool call that spawned it; failing that, the main session.
  const branches = normalised.map((n): Branch => {
    const spawn = n.session.spawnToolCallId;
    const parent = spawn ? normalised.find((p) => p.toolCallSeqs.has(spawn)) : undefined;
    if (n.session.kind === 'main') return { record: n.session, parentSeq: null };
    return { record: { ...n.session, parentId: parent?.session.id ?? id }, parentSeq: parent && spawn ? parent.toolCallSeqs.get(spawn)! : null };
  });
  const skipped: Record<string, number> = {};
  for (const x of read) for (const [k, v] of Object.entries(x.result.skipped)) skipped[k] = (skipped[k] ?? 0) + v;
  return { branches, revision: sha256(JSON.stringify(sources)), normalised: normalised.map((n, i) => ({ ...n, session: branches[i]!.record })), skipped,
    malformed: read.reduce((a, x) => a + x.result.malformed, 0), unresolved: read.reduce((a, x) => a + x.result.unresolved, 0) };
}

export async function importFile(file: string, deps: { doris: Doris; db: string; load: Load; force?: boolean }): Promise<ImportReport> {
  const id = basename(file, '.jsonl');
  const cursor = await cursorOf(file);
  if (!deps.force) {
    const [row] = await deps.doris.query(`SELECT source_cursor FROM ${deps.db}.agent_sessions WHERE session_id = ${escape(id)}`);
    const saved = String(row?.source_cursor ?? '');
    const storedMetadata = /^v2:[a-f0-9]{64}:(.*)$/.exec(saved)?.[1];
    if (storedMetadata === cursor) {
      return { session: id, status: 'unchanged', branches: 0, events: 0, messages: 0, skipped: {}, malformed: 0, unresolved: 0 };
    }
  }
  const tree = await readTree(file);
  if (await cursorOf(file) !== cursor) throw new Error('transcripts changed while reading this tree, retry the import');
  const stored = await storeTree(deps, id, tree.branches, tree.normalised, `v2:${tree.revision}:${cursor}`);
  return {
    session: id, status: 'imported', ...stored,
    skipped: tree.skipped, malformed: tree.malformed, unresolved: tree.unresolved,
  };
}

function line(r: ImportReport): string {
  if (r.status === 'unchanged') return `${r.session}: unchanged`;
  const skipped = Object.entries(r.skipped).map(([k, v]) => `${k} ${v}`).join(', ');
  return `${r.session}: ${r.branches} branch(es), ${r.events} events, ${r.messages} messages`
    + `${skipped ? `; skipped rows: ${skipped}` : ''}${r.malformed ? `; malformed lines: ${r.malformed}` : ''}`
    + `${r.unresolved ? `; unresolved context messages: ${r.unresolved}` : ''}`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const watchIdx = args.indexOf('--watch');
  const watchSec = watchIdx >= 0 ? (args[watchIdx + 1] && /^\d+$/.test(args[watchIdx + 1]!) ? Number(args[watchIdx + 1]) : 5) : 0;
  const paths = args.filter((a, i) => a !== '--force' && a !== '--watch' && !(watchIdx >= 0 && i === watchIdx + 1 && /^\d+$/.test(a)));
  if (paths.length === 0) {
    console.error('usage: node src/cli/import-transcripts.ts [--force] [--watch [seconds]] <dir-or-file>...');
    process.exit(2);
  }
  const doris = new Doris(configFromEnv());
  const db = process.env.DORIS_DB ?? 'otel';
  const cfg = streamLoadConfigFromEnv();
  const load: Load = (table, label, rows) => streamLoad(cfg, db, table, label, rows);
  let stopped = false;
  const stop = () => { stopped = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let firstPass = true;
  do {
    let failed = 0;
    for (const file of await findTranscripts(paths)) {
      if (stopped) break;
      try {
        const rep = await importFile(file, { doris, db, load, force: force && firstPass });
        if (!watchSec || rep.status === 'imported') console.log(line(rep));
      } catch (e) {
        failed += 1;
        console.error(`${file}: ${(e as Error).message}`);
      }
    }
    firstPass = false;
    if (!watchSec) {
      process.exitCode = failed ? 1 : 0;
      break;
    }
    if (!stopped) await new Promise((r) => setTimeout(r, Math.max(1, watchSec) * 1000));
  } while (!stopped);
  await doris.close();
}

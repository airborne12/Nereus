// Imports agent transcripts (Claude Code JSONL, OpenAI Codex CLI JSONL, Gemini CLI / OpenAI JSON)
// directly into the Doris agent tables.
//
//   node src/cli/import-transcripts.ts [--force] [--watch [seconds]] <dir-or-file>...
//
// A directory is searched up to four levels deep for <session>.jsonl or Gemini chat .json files;
// Claude sub-agents are read from <session>/subagents/. Trees whose file metadata matches the
// stored cursor are skipped unless --force is given.

import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { escape } from 'mysql2';
import { Doris, configFromEnv } from '../db/doris.ts';
import { streamLoad, streamLoadConfigFromEnv } from '../db/stream-load.ts';
import type { TranscriptResult } from '../semantics/adapters/claude-transcript.ts';
import { parseAnyTranscript } from '../semantics/adapters/detect.ts';
import { runRulesOn } from '../semantics/ingest/rules-scan.ts';
import type { Branch } from '../semantics/ingest/totals.ts';
import { storeTree } from '../semantics/ingest/tree.ts';
import type { Load } from '../semantics/ingest/writer.ts';
import { redactSecrets } from '../semantics/trajectory/export.ts';
import { sha256 } from '../semantics/trajectory/hash.ts';
import type { Normalised, SessionRecord } from '../semantics/trajectory/model.ts';
import { normalise } from '../semantics/trajectory/normalise.ts';
import { sessionId } from '../semantics/trajectory/query.ts';

export interface Tree {
  id: string;
  runtime: string;
  branches: Branch[];
  normalised: Normalised[];
  revision: string;
  skipped: Record<string, number>;
  malformed: number;
  unresolved: number;
}

export interface ImportReport {
  session: string;
  status: 'imported' | 'unchanged';
  runtime?: string;
  branches: number;
  events: number;
  messages: number;
  risks?: number;
  skipped: Record<string, number>;
  malformed: number;
  unresolved: number;
}

const isDir = (p: string) => stat(p).then((s) => s.isDirectory(), () => false);
const isTranscriptFile = (n: string): boolean =>
  n.endsWith('.jsonl') || (n.endsWith('.json') && !n.endsWith('.meta.json') && !n.startsWith('package'));

export async function findTranscripts(paths: readonly string[], depth = 4): Promise<string[]> {
  const found: string[] = [];
  for (const p of paths) {
    if (!(await isDir(p))) {
      if (isTranscriptFile(basename(p))) found.push(p);
      continue;
    }
    const names = (await readdir(p)).sort();
    found.push(...names.filter(isTranscriptFile).map((n) => join(p, n)));
    if (depth > 1) {
      const dirs = names.filter((n) => n !== 'subagents' && n !== 'memory' && n !== 'node_modules').map((n) => join(p, n));
      for (const d of dirs) if (await isDir(d)) found.push(...(await findTranscripts([d], depth - 1)));
    }
  }
  return found;
}

const subagents = (file: string) => join(dirname(file), basename(file, extname(file)), 'subagents');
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

function resolveMainId(file: string, embeddedId: string | null): string {
  const base = basename(file, extname(file));
  if ((base.startsWith('rollout-') || base.startsWith('session-')) && embeddedId) {
    const clean = embeddedId.trim().replace(/[^A-Za-z0-9_.:-]/g, '-');
    if (clean) return sessionId(clean.slice(0, 128));
  }
  return sessionId(base.replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 128));
}

function record(id: string, rootId: string, runtime: string, r: TranscriptResult, extra: Partial<SessionRecord>): SessionRecord {
  return {
    type: 'session', id, rootId, parentId: null, spawnToolCallId: null, kind: 'main',
    title: r.title, agentName: null, runtime, runtimeVersion: r.runtimeVersion,
    startedAt: r.startedAt ?? new Date(0).toISOString(), ...extra,
  };
}

export async function readTree(file: string, opts: { redact?: boolean } = {}): Promise<Tree> {
  const sources: [string, string][] = [];
  const source = async (path: string, optional = false) => {
    let content = await readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (optional && e.code === 'ENOENT') return '{}';
      throw e;
    });
    if (opts.redact && content !== '{}') content = redactSecrets(content).text;
    sources.push([basename(path), sha256(content)]);
    return content;
  };
  const rawMain = await source(file);
  const parsed = parseAnyTranscript(rawMain);
  if (parsed.format === 'neutral') {
    const mainEntry = parsed.branches.find((b) => b.session.kind === 'main') ?? parsed.branches[0];
    if (!mainEntry) throw new Error(`neutral transcript ${file} contains no branches`);
    const id = sessionId(mainEntry.session.id);
    const norm = parsed.branches.map((b) => normalise({ ...b.session, id: sessionId(b.session.id), rootId: id }, b.records));
    const branches = norm.map((n): Branch => {
      const spawn = n.session.spawnToolCallId;
      const parent = spawn ? norm.find((p) => p.toolCallSeqs.has(spawn)) : undefined;
      if (n.session.kind === 'main') return { record: n.session, parentSeq: null };
      return { record: { ...n.session, parentId: parent?.session.id ?? id }, parentSeq: parent && spawn ? parent.toolCallSeqs.get(spawn)! : null };
    });
    return {
      id, runtime: mainEntry.session.runtime, branches, revision: sha256(JSON.stringify(sources)),
      normalised: norm.map((n, i) => ({ ...n, session: branches[i]!.record })), skipped: {}, malformed: 0, unresolved: 0,
    };
  }

  const id = resolveMainId(file, parsed.sessionId);
  const read: { result: TranscriptResult; record: SessionRecord }[] = [
    { result: parsed, record: record(id, id, parsed.runtime, parsed, {}) },
  ];
  const subDir = subagents(file);
  const subFiles = (await namesIn(subDir)).filter((n) => n.endsWith('.jsonl')).sort();
  for (const f of subFiles) {
    const meta = JSON.parse(await source(join(subDir, f.replace(/\.jsonl$/, '.meta.json')), true)) as Record<string, unknown>;
    const subParsed = parseAnyTranscript(await source(join(subDir, f)));
    if (subParsed.format === 'neutral') continue;
    read.push({
      result: subParsed,
      record: record(basename(f, '.jsonl'), id, parsed.runtime, subParsed, {
        kind: 'subagent', parentId: id, spawnToolCallId: str(meta.toolUseId), agentName: str(meta.agentType),
        title: str(meta.description) ?? subParsed.title,
        startedAt: subParsed.startedAt ?? parsed.startedAt ?? new Date(0).toISOString(),
      }),
    });
  }
  const normalised = read.map((x) => normalise(x.record, x.result.records));
  const branches = normalised.map((n): Branch => {
    const spawn = n.session.spawnToolCallId;
    const parent = spawn ? normalised.find((p) => p.toolCallSeqs.has(spawn)) : undefined;
    if (n.session.kind === 'main') return { record: n.session, parentSeq: null };
    return { record: { ...n.session, parentId: parent?.session.id ?? id }, parentSeq: parent && spawn ? parent.toolCallSeqs.get(spawn)! : null };
  });
  const skipped: Record<string, number> = {};
  for (const x of read) for (const [k, v] of Object.entries(x.result.skipped)) skipped[k] = (skipped[k] ?? 0) + v;
  return {
    id, runtime: parsed.runtime, branches, revision: sha256(JSON.stringify(sources)),
    normalised: normalised.map((n, i) => ({ ...n, session: branches[i]!.record })), skipped,
    malformed: read.reduce((a, x) => a + x.result.malformed, 0),
    unresolved: read.reduce((a, x) => a + x.result.unresolved, 0),
  };
}

export async function importFile(
  file: string,
  deps: { doris: Doris; db: string; load: Load; force?: boolean; redact?: boolean; runRules?: boolean },
): Promise<ImportReport> {
  const cursor = await cursorOf(file);
  const baseName = basename(file, extname(file));
  const needsParseForId = baseName.startsWith('rollout-') || baseName.startsWith('session-');
  const quickId = needsParseForId ? null : sessionId(baseName.replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 128));
  if (!deps.force && quickId) {
    const [row] = await deps.doris.query(`SELECT source_cursor FROM ${deps.db}.agent_sessions WHERE session_id = ${escape(quickId)}`);
    const saved = String(row?.source_cursor ?? '');
    const storedMetadata = /^v2:[a-f0-9]{64}:(.*)$/.exec(saved)?.[1];
    if (storedMetadata === cursor) {
      return { session: quickId, status: 'unchanged', branches: 0, events: 0, messages: 0, skipped: {}, malformed: 0, unresolved: 0 };
    }
  }
  const tree = await readTree(file, { redact: deps.redact });
  if (!deps.force && !quickId) {
    const [row] = await deps.doris.query(`SELECT source_cursor FROM ${deps.db}.agent_sessions WHERE session_id = ${escape(tree.id)}`);
    const saved = String(row?.source_cursor ?? '');
    const storedMetadata = /^v2:[a-f0-9]{64}:(.*)$/.exec(saved)?.[1];
    if (storedMetadata === cursor) {
      return { session: tree.id, status: 'unchanged', runtime: tree.runtime, branches: 0, events: 0, messages: 0, skipped: {}, malformed: 0, unresolved: 0 };
    }
  }
  if (await cursorOf(file) !== cursor) throw new Error('transcripts changed while reading this tree, retry the import');
  const stored = await storeTree(deps, tree.id, tree.branches, tree.normalised, `v2:${tree.revision}:${cursor}`);
  const risks = deps.runRules ? await runRulesOn(deps, tree.id) : undefined;
  return {
    session: tree.id, status: 'imported', runtime: tree.runtime, ...stored, ...(risks !== undefined ? { risks } : {}),
    skipped: tree.skipped, malformed: tree.malformed, unresolved: tree.unresolved,
  };
}

function line(r: ImportReport): string {
  if (r.status === 'unchanged') return `${r.session}: unchanged`;
  const skipped = Object.entries(r.skipped).map(([k, v]) => `${k} ${v}`).join(', ');
  return `${r.session} [${r.runtime ?? 'agent'}]: ${r.branches} branch(es), ${r.events} events, ${r.messages} messages`
    + `${r.risks !== undefined ? `, ${r.risks} risk(s)` : ''}`
    + `${skipped ? `; skipped rows: ${skipped}` : ''}${r.malformed ? `; malformed lines: ${r.malformed}` : ''}`
    + `${r.unresolved ? `; unresolved context messages: ${r.unresolved}` : ''}`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const redact = args.includes('--redact');
  const runRules = args.includes('--rules');
  const watchIdx = args.indexOf('--watch');
  const watchSec = watchIdx >= 0 ? (args[watchIdx + 1] && /^\d+$/.test(args[watchIdx + 1]!) ? Number(args[watchIdx + 1]) : 5) : 0;
  const flags = new Set(['--force', '--redact', '--rules', '--watch']);
  const paths = args.filter((a, i) => !flags.has(a) && !(watchIdx >= 0 && i === watchIdx + 1 && /^\d+$/.test(a)));
  if (paths.length === 0) {
    console.error('usage: node src/cli/import-transcripts.ts [--force] [--redact] [--rules] [--watch [seconds]] <dir-or-file>...');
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
        const rep = await importFile(file, { doris, db, load, force: force && firstPass, redact, runRules });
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

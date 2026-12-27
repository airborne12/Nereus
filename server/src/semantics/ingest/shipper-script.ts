// Self-contained zero-dependency Node (>= 20) ES module served at GET /sdk/nereus-ship.mjs so any
// developer machine or CI runner can ship Claude Code, Codex CLI and Gemini CLI trajectories and
// memories over HTTP without cloning Nereus or opening internal Doris/PostgreSQL ports.

export const SHIPPER_MJS = `#!/usr/bin/env node
// Nereus Agent Trajectory & Memory Shipper (zero external dependencies, Node >= 20)
//
// Examples:
//   node nereus-ship.mjs --url http://10.26.20.3:18890 --key <INGEST_KEY> --auto --since 7d --redact
//   node nereus-ship.mjs --url http://10.26.20.3:18890 --key <INGEST_KEY> --auto --watch 5
//   node nereus-ship.mjs --url http://10.26.20.3:18890 --key <INGEST_KEY> ./session.jsonl

import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const SECRET_RE = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|nereus_[A-Za-z0-9_-]{16,})\\b/g, '[REDACTED_SECRET]'],
  [/\\b(Bearer\\s+)[A-Za-z0-9._~+/=-]{16,}\\b/gi, '$1[REDACTED_TOKEN]'],
  [/\\b((?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token)\\s*[:=]\\s*['"]?)([^\\s'",;]{8,})/gi, '$1[REDACTED]'],
];

export function redactText(text) {
  let out = text;
  for (const [re, rep] of SECRET_RE) out = out.replace(re, rep);
  return out;
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const cleanId = (s) => String(s).trim().replace(/[^A-Za-z0-9_.:-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 128);
const isDir = (p) => stat(p).then((s) => s.isDirectory(), () => false);
const isFile = (p) => stat(p).then((s) => s.isFile(), () => false);

function parseDurationMs(spec) {
  const m = /^(\\d+(?:\\.\\d+)?)\\s*(m|min|h|hr|d|day|w)s?$/i.exec(String(spec).trim());
  if (!m) throw new Error(\`Invalid --since duration '\${spec}' (use e.g. 30m, 24h, 7d)\`);
  const n = Number(m[1]);
  const unit = m[2].toLowerCase()[0];
  const mult = unit === 'm' ? 60e3 : unit === 'h' ? 3600e3 : unit === 'd' ? 86400e3 : 7 * 86400e3;
  return n * mult;
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    url: env.NEREUS_URL || 'http://127.0.0.1:8090',
    key: env.NEREUS_KEY || env.NEREUS_INGEST_KEY || '',
    auto: false,
    paths: [],
    sinceMs: null,
    limit: 0,
    redact: false,
    memories: true,
    runRules: true,
    gzip: true,
    force: false,
    dryRun: false,
    watchSec: 0,
    hook: false,
    owner: \`\${userInfo().username}@\${hostname()}\`,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; return opts; }
    if (a === '--auto') { opts.auto = true; continue; }
    if (a === '--redact') { opts.redact = true; continue; }
    if (a === '--no-memories') { opts.memories = false; continue; }
    if (a === '--no-rules') { opts.runRules = false; continue; }
    if (a === '--no-gzip') { opts.gzip = false; continue; }
    if (a === '--force') { opts.force = true; continue; }
    if (a === '--dry-run') { opts.dryRun = true; continue; }
    if (a === '--hook') { opts.hook = true; continue; }
    if (a === '--watch') {
      const next = argv[i + 1];
      if (next && /^\\d+$/.test(next)) { opts.watchSec = Math.max(1, Number(next)); i += 1; }
      else opts.watchSec = 5;
      continue;
    }
    if (a === '--url' || a === '--key' || a === '--since' || a === '--limit' || a === '--owner') {
      const val = argv[++i];
      if (!val) throw new Error(\`\${a} requires a value\`);
      if (a === '--url') opts.url = val.replace(/\\/+$/, '');
      else if (a === '--key') opts.key = val;
      else if (a === '--since') opts.sinceMs = parseDurationMs(val);
      else if (a === '--limit') opts.limit = Math.max(1, Number(val) || 0);
      else if (a === '--owner') opts.owner = val;
      continue;
    }
    if (a.startsWith('--')) throw new Error(\`Unknown flag \${a}\`);
    opts.paths.push(resolve(a));
  }
  if (opts.paths.length === 0 && !opts.hook) opts.auto = true;
  return opts;
}

async function walkTranscripts(root, depth = 4) {
  if (!(await isDir(root))) {
    return (await isFile(root)) ? [root] : [];
  }
  const names = (await readdir(root).catch(() => [])).sort();
  const out = [];
  for (const n of names) {
    const full = join(root, n);
    if (n.endsWith('.jsonl') || (n.endsWith('.json') && !n.endsWith('.meta.json') && !n.startsWith('package'))) {
      if (await isFile(full)) out.push(full);
    } else if (depth > 1 && n !== 'subagents' && n !== 'memory' && n !== 'node_modules' && !n.startsWith('.')) {
      if (await isDir(full)) out.push(...(await walkTranscripts(full, depth - 1)));
    }
  }
  return out;
}

async function peekSessionId(file, hint) {
  const base = basename(file, extname(file));
  if (hint === 'claude-jsonl' && !base.startsWith('rollout-') && !base.startsWith('session-')) {
    return cleanId(base);
  }
  try {
    const raw = await readFile(file, 'utf8');
    if (file.endsWith('.json')) {
      const obj = JSON.parse(raw);
      const id = obj?.sessionId || obj?.session_id || obj?.id;
      if (typeof id === 'string' && cleanId(id)) return cleanId(id);
    } else {
      const firstLines = raw.split('\\n', 10);
      for (const l of firstLines) {
        if (!l.trim().startsWith('{')) continue;
        const r = JSON.parse(l);
        if (r?.type === 'session_meta' && (r.payload?.session_id || r.payload?.id)) {
          return cleanId(r.payload.session_id || r.payload.id);
        }
        if (typeof r?.sessionId === 'string' && base.startsWith('session-')) return cleanId(r.sessionId);
      }
    }
  } catch { /* fallback to filename */ }
  return cleanId(base.replace(/^rollout-\\d{4}-\\d{2}-\\d{2}T[\\d-]+-/, ''));
}

async function fileCursor(file) {
  const s = await stat(file);
  const subDir = join(dirname(file), basename(file, extname(file)), 'subagents');
  const subNames = (await readdir(subDir).catch(() => [])).filter((n) => /\\.(jsonl|meta\\.json)$/.test(n)).sort();
  const children = [];
  for (const n of subNames) {
    const cs = await stat(join(subDir, n)).catch(() => null);
    if (cs) children.push([n, cs.size, Math.trunc(cs.mtimeMs)]);
  }
  return {
    mtimeMs: s.mtimeMs,
    bytes: s.size,
    cursor: JSON.stringify({ bytes: s.size, mtimeMs: Math.trunc(s.mtimeMs), children: sha256(JSON.stringify(children)) }),
  };
}

export async function discoverAll(opts, home = homedir()) {
  const items = [];
  if (opts.auto) {
    const claudeDir = join(home, '.claude', 'projects');
    for (const f of await walkTranscripts(claudeDir, 3)) items.push({ file: f, hint: 'claude-jsonl' });
    const codexDir = join(home, '.codex', 'sessions');
    for (const f of await walkTranscripts(codexDir, 5)) items.push({ file: f, hint: 'codex-jsonl' });
    const geminiTmp = join(home, '.gemini', 'tmp');
    if (await isDir(geminiTmp)) {
      for (const h of await readdir(geminiTmp).catch(() => [])) {
        const chats = join(geminiTmp, h, 'chats');
        for (const f of await walkTranscripts(chats, 2)) {
          if (f.endsWith('.json')) items.push({ file: f, hint: 'gemini-json' });
        }
      }
    }
  }
  for (const p of opts.paths) {
    for (const f of await walkTranscripts(p, 5)) items.push({ file: f, hint: 'auto' });
  }

  const now = Date.now();
  const enriched = [];
  const seenFiles = new Set();
  for (const it of items) {
    if (seenFiles.has(it.file)) continue;
    seenFiles.add(it.file);
    const meta = await fileCursor(it.file).catch(() => null);
    if (!meta) continue;
    if (opts.sinceMs !== null && now - meta.mtimeMs > opts.sinceMs) continue;
    const sessionId = await peekSessionId(it.file, it.hint);
    if (!sessionId) continue;
    enriched.push({ ...it, ...meta, sessionId });
  }
  enriched.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return opts.limit > 0 ? enriched.slice(0, opts.limit) : enriched;
}

export async function discoverMemories(opts, home = homedir()) {
  if (!opts.memories || !opts.auto) return [];
  const stores = [];
  const claudeProjects = join(home, '.claude', 'projects');
  if (await isDir(claudeProjects)) {
    for (const proj of (await readdir(claudeProjects).catch(() => [])).sort()) {
      const memDir = join(claudeProjects, proj, 'memory');
      if (!(await isDir(memDir))) continue;
      const files = [];
      for (const n of (await readdir(memDir).catch(() => [])).filter((x) => x.endsWith('.md')).sort()) {
        const p = join(memDir, n);
        const s = await stat(p).catch(() => null);
        if (!s?.isFile()) continue;
        let content = await readFile(p, 'utf8');
        if (opts.redact) content = redactText(content);
        files.push({ path: p, content, mtimeMs: s.mtimeMs });
      }
      stores.push({ agent: 'claude-code', scope: \`\${opts.owner}:\${proj}\`, files });
    }
  }
  const geminiMd = join(home, '.gemini', 'GEMINI.md');
  if (await isFile(geminiMd)) {
    const s = await stat(geminiMd);
    let content = await readFile(geminiMd, 'utf8');
    if (opts.redact) content = redactText(content);
    stores.push({ agent: 'gemini-cli', scope: \`\${opts.owner}:global\`, files: [{ path: geminiMd, content, mtimeMs: s.mtimeMs }] });
  }
  return stores;
}

async function postJson(url, key, payload, useGzip) {
  const json = JSON.stringify(payload);
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = \`Bearer \${key}\`;
  let body = json;
  if (useGzip && Buffer.byteLength(json) > 4096) {
    headers['content-encoding'] = 'gzip';
    body = gzipSync(Buffer.from(json, 'utf8'));
  }
  const res = await fetch(url, { method: 'POST', headers, body });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { error: text }; }
  if (!res.ok) throw new Error(\`HTTP \${res.status}: \${data?.error || text}\`);
  return data;
}

async function buildPayload(target, opts) {
  let raw = await readFile(target.file, 'utf8');
  if (opts.redact) raw = redactText(raw);
  const subDir = join(dirname(target.file), basename(target.file, extname(target.file)), 'subagents');
  const subNames = (await readdir(subDir).catch(() => [])).filter((n) => n.endsWith('.jsonl')).sort();
  const subagents = [];
  for (const f of subNames) {
    let subRaw = await readFile(join(subDir, f), 'utf8');
    if (opts.redact) subRaw = redactText(subRaw);
    const metaText = await readFile(join(subDir, f.replace(/\\.jsonl$/, '.meta.json')), 'utf8').catch(() => '{}');
    let meta = {};
    try { meta = JSON.parse(metaText); } catch { meta = {}; }
    subagents.push({
      id: cleanId(basename(f, '.jsonl')),
      agentType: typeof meta.agentType === 'string' ? meta.agentType : undefined,
      description: typeof meta.description === 'string' ? meta.description : undefined,
      toolUseId: typeof meta.toolUseId === 'string' ? meta.toolUseId : undefined,
      raw: subRaw,
    });
  }
  return {
    format: target.hint,
    sessionId: target.sessionId,
    fileName: basename(target.file),
    cursor: target.cursor,
    force: opts.force,
    runRules: opts.runRules,
    raw,
    ...(subagents.length ? { subagents } : {}),
  };
}

export async function shipPass(opts, home = homedir(), log = console.log) {
  const targets = await discoverAll(opts, home);
  const memStores = await discoverMemories(opts, home);
  if (opts.dryRun) {
    log(\`[dry-run] Discovered \${targets.length} transcript(s) and \${memStores.length} memory store(s):\`);
    for (const t of targets.slice(0, 30)) log(\`  - \${t.sessionId} (\${t.hint}, \${(t.bytes / 1024).toFixed(1)} KiB) <- \${t.file}\`);
    if (targets.length > 30) log(\`  ... and \${targets.length - 30} more\`);
    return { discovered: targets.length, imported: 0, unchanged: 0, failed: 0, memoriesWritten: 0 };
  }

  let neededSet = new Set(targets.map((t) => t.sessionId));
  let preflightSkipped = 0;
  if (!opts.force && targets.length > 0) {
    const cursors = Object.fromEntries(targets.map((t) => [t.sessionId, t.cursor]));
    const check = await postJson(\`\${opts.url}/api/ingest/agents/check\`, opts.key, { cursors }, opts.gzip);
    neededSet = new Set(check.needed || []);
    preflightSkipped = (check.unchanged || []).length;
  }

  let imported = 0;
  let unchanged = preflightSkipped;
  let failed = 0;
  for (const t of targets) {
    if (!neededSet.has(t.sessionId)) continue;
    try {
      const payload = await buildPayload(t, opts);
      const res = await postJson(\`\${opts.url}/api/ingest/agents\`, opts.key, payload, opts.gzip);
      if (res.status === 'unchanged') {
        unchanged += 1;
      } else {
        imported += 1;
        log(\`[shipped] \${res.session} (\${res.runtime || t.hint}): \${res.branches} branch(es), \${res.events} events, \${res.messages} msgs\${res.risks != null ? \`, \${res.risks} risk(s)\` : ''}\`);
      }
    } catch (e) {
      failed += 1;
      console.error(\`[failed] \${t.file}: \${e.message}\`);
    }
  }

  let memoriesWritten = 0;
  if (memStores.length > 0) {
    try {
      const mres = await postJson(\`\${opts.url}/api/ingest/agents/memories\`, opts.key, { stores: memStores }, opts.gzip);
      memoriesWritten = Number(mres.written || 0);
      if (memoriesWritten > 0 || !opts.watchSec) {
        log(\`[memories] \${mres.stores} store(s): \${mres.written} written, \${mres.unchanged} unchanged, \${mres.inferred} inferred\`);
      }
    } catch (e) {
      console.error(\`[memories failed] \${e.message}\`);
    }
  }

  if (!opts.watchSec) {
    log(\`Done: \${imported} imported, \${unchanged} unchanged, \${failed} failed (of \${targets.length} discovered).\`);
  }
  return { discovered: targets.length, imported, unchanged, failed, memoriesWritten };
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

const HELP = \`Usage: node nereus-ship.mjs [options] [file-or-dir...]

Ships local Claude Code, OpenAI Codex CLI and Gemini CLI trajectories & memories to Nereus over HTTP.

Options:
  --url <url>        Nereus server URL (default: $NEREUS_URL or http://127.0.0.1:8090)
  --key <token>      Ingestion key (nereus_ingest_...) or API key ($NEREUS_KEY)
  --auto             Auto-discover ~/.claude/projects, ~/.codex/sessions and ~/.gemini (default if no paths)
  --since <dur>      Only consider files modified within window (e.g. 30m, 24h, 7d)
  --limit <N>        Ship at most the N most recently active sessions
  --redact           Scrub API keys, tokens, passwords and private keys locally before upload
  --no-memories      Skip Claude/Gemini memory synchronization in --auto mode
  --no-rules         Skip immediate server-side safety rule evaluation
  --watch [sec]      Continuously watch and ship updated sessions every N seconds (default: 5)
  --hook             Read Claude Code / Codex Stop-hook JSON from stdin and ship that session
  --force            Re-upload even if server cursor matches
  --dry-run          Print discovered sessions and memory stores without uploading\`;

if (import.meta.url === \`file://\${process.argv[1]}\` || process.argv[1]?.endsWith('nereus-ship.mjs') || process.argv[1] === '-') {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }
  if (opts.hook) {
    const rawHook = await readStdin();
    try {
      const hook = JSON.parse(rawHook || '{}');
      const tp = hook.transcript_path || hook.transcriptPath;
      if (typeof tp === 'string' && await isFile(tp)) {
        opts.auto = false;
        opts.memories = false;
        opts.paths = [resolve(tp)];
      }
    } catch { /* fallback to auto */ }
  }
  let stopped = false;
  process.on('SIGINT', () => { stopped = true; });
  process.on('SIGTERM', () => { stopped = true; });
  do {
    const rep = await shipPass({ ...opts, force: opts.force });
    opts.force = false;
    if (!opts.watchSec) {
      process.exitCode = rep.failed > 0 ? 1 : 0;
      break;
    }
    if (!stopped) await new Promise((r) => setTimeout(r, opts.watchSec * 1000));
  } while (!stopped);
}
`;

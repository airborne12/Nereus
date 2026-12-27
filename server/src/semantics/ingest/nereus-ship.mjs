#!/usr/bin/env node
// Downloadable, dependency-free Node 20+ client. Guidance and the npm command use this file.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { inspectTranscript } from './inspect.mjs';
import { inspectJsonl, projectJsonl } from './compact.mjs';
import { orderSample } from './sample.mjs';
import { redactSecrets, redactTranscript, redactValue } from '../trajectory/scrub.mjs';

const HELP = `Usage: node nereus-ship.mjs [options] [file-or-dir...]
  --url <url>       Nereus endpoint (or NEREUS_URL, default http://127.0.0.1:8090)
  --check           Check credentials and server configuration without reading local files
  --sample          Send a synthetic session without reading local files
  --source <name>   Select claude, codex or gemini
  --auto            Discover all three clients, excluding memories
  --hook            Read one Stop-hook transcript_path from stdin
  --dry-run         Check files and estimate upload size offline, including large JSONL
  --since <window>  Only recently modified trees (30m, 24h, 7d)
  --limit <N>       Attempt up to N changed sessions per pass, newest first
  --watch [sec]     Repeat sync (five seconds by default). Stop with Ctrl+C
  --memories        Also send complete Claude/Gemini memory snapshots for the selected client
  --owner <name>    Memory scope prefix (default user@host)
  --no-redact       Disable common secret masking on client and server
  --no-rules        Skip immediate risk scan
  --no-gzip         Send uncompressed requests
  --force           Re-check even matching cursors. Cannot replace another writer's sessions
  --setup-id <uuid> Link this run to an open setup page
  --environment <name> Label import activity (e.g. development)

Set NEREUS_INGEST_KEY to a private Agent key. Keep credentials out of shell history.
Start with --source claude --since 24h --dry-run. Use HTTPS for remote servers.`;

export function parseArgs(argv, env = process.env) {
  const opts = {
    url: env.NEREUS_URL || 'http://127.0.0.1:8090', key: env.NEREUS_INGEST_KEY || env.NEREUS_KEY || '',
    source: null, setupId: null, environment: null, auto: false, paths: [], sinceMs: null, limit: 0,
    redact: true, memories: false, runRules: true, gzip: true, force: false, dryRun: false,
    watchSec: 0, hook: false, check: false, sample: false, owner: `${userInfo().username}@${hostname()}`,
  };
  const positive = (flag, value, max) => {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error(`${flag} needs an integer from 1 to ${max}.`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error(`${arg} requires a value.`);
      return next;
    };
    switch (arg) {
      case '--help': case '-h': return { ...opts, help: true };
      case '--url': opts.url = value(); break;
      case '--key': opts.key = value(); break; // Backward compatibility. Examples use the environment.
      case '--source': opts.source = value(); break;
      case '--auto': opts.auto = true; break;
      case '--hook': opts.hook = true; break;
      case '--check': opts.check = true; break;
      case '--sample': opts.sample = true; break;
      case '--dry-run': opts.dryRun = true; break;
      case '--redact': opts.redact = true; break;
      case '--no-redact': opts.redact = false; break;
      case '--memories': opts.memories = true; break;
      case '--no-memories': opts.memories = false; break;
      case '--no-rules': opts.runRules = false; break;
      case '--no-gzip': opts.gzip = false; break;
      case '--force': opts.force = true; break;
      case '--setup-id': opts.setupId = value(); break;
      case '--environment': opts.environment = value(); break;
      case '--owner': opts.owner = value(); break;
      case '--limit': opts.limit = positive(arg, value(), 1_000_000); break;
      case '--watch': opts.watchSec = /^\d+$/.test(argv[i + 1]) ? positive(arg, value(), 86400) : 5; break;
      case '--since': {
        const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d|day|w)s?$/i.exec(value());
        if (!m || Number(m[1]) <= 0) throw new Error('Use --since 30m, 24h or 7d.');
        opts.sinceMs = Number(m[1]) * ({ m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 })[m[2][0].toLowerCase()];
        break;
      }
      default:
        if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}. See --help.`);
        opts.paths.push(resolve(arg));
    }
  }
  const url = new URL(opts.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Provide an HTTP(S) server URL without credentials, query or fragment.');
  }
  opts.url = url.href.replace(/\/+$/, '');
  if (opts.source && !['claude', 'codex', 'gemini'].includes(opts.source)) throw new Error('Choose --source claude, codex or gemini.');
  if ([opts.source, opts.auto, opts.paths.length, opts.hook, opts.check, opts.sample].filter(Boolean).length !== 1) {
    throw new Error('Choose one source, --auto, files, --hook, --check or --sample. See --help.');
  }
  if ((opts.check || opts.sample) && (opts.dryRun || opts.watchSec)) throw new Error('Run --check or --sample separately.');
  if (opts.dryRun && opts.watchSec) throw new Error('Preview once before enabling --watch.');
  if (opts.hook && opts.watchSec) throw new Error('Run a hook once per event, without --watch.');
  if (opts.environment && (!/^[a-z0-9][a-z0-9_.-]{0,31}$/i.test(opts.environment) || redactSecrets(opts.environment).count)) {
    throw new Error('Use a short environment label without credentials.');
  }
  if (opts.memories && (redactSecrets(opts.owner).count || /[\0\r\n]/.test(opts.owner))) throw new Error('Choose an owner without credentials or control characters.');
  if (opts.memories && !(opts.auto || ['claude', 'gemini'].includes(opts.source))) throw new Error('--memories needs --source claude, --source gemini or --auto.');
  return opts;
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const inspectJsonlFile = (file) => inspectJsonl(createReadStream(file));
export const projectJsonlFile = (file, info, scrub, limit) => projectJsonl(createReadStream(file), info, scrub, limit, sha256);

const info = (p) => lstat(p).catch((e) => { if (e.code !== 'ENOENT') throw e; return null; });
const enabled = (opts, source) => opts.auto || opts.source === source;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const childrenOf = (file) => join(dirname(file), basename(file, extname(file)), 'subagents');
const isChild = (name) => /^agent-[\w-]+\.jsonl$/i.test(name);
const textOf = async (file) => new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file));
export const redactText = (text) => redactSecrets(text).text;

async function walk(root, match, depth = 5) {
  if (!(await info(root))?.isDirectory()) return [];
  const out = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const name = entry.name;
    if (entry.isFile() && match(name) && !isChild(name)) out.push(join(root, name));
    if (depth && entry.isDirectory() && !name.startsWith('.') && !['subagents', 'memory', 'node_modules'].includes(name)) {
      out.push(...await walk(join(root, name), match, depth - 1));
    }
  }
  return out.sort();
}

async function snapshot(file, opts) {
  const files = [file];
  const dir = childrenOf(file);
  if ((await info(dir))?.isDirectory()) {
    for (const name of (await readdir(dir)).sort()) {
      if (!isChild(name)) continue;
      const sub = join(dir, name);
      if (!(await info(sub))?.isFile()) continue;
      files.push(sub);
      const meta = sub.replace(/\.jsonl$/i, '.meta.json');
      if ((await info(meta))?.isFile()) files.push(meta);
    }
  }
  const stamps = [];
  let bytes = 0, mtimeMs = 0;
  for (const path of files) {
    const stat = await info(path);
    if (!stat?.isFile()) throw new Error('The selected file is missing or changed. Try again.');
    bytes += stat.size;
    mtimeMs = Math.max(mtimeMs, stat.mtimeMs);
    stamps.push([basename(path), stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino]);
  }
  const compact = bytes > MAX_BYTES / 2 && /\.jsonl$/i.test(file);
  const cursor = sha256(JSON.stringify([compact ? 'v4' : 'v3', opts.redact, opts.runRules, opts.environment, stamps]));
  return { files, mtimeMs, bytes, cursor, compact };
}

function identifier(file, { id }, raw = '') {
  const stem = basename(file, extname(file)).replace(/^rollout-\d{4}-\d{2}-\d{2}T[\d-]+-/, '')
    .replace(/[^A-Za-z0-9_.:-]/g, '-').replace(/^-+|-+$/g, '');
  id ||= stem && stem.length <= 128 ? stem : 'session-' + sha256(raw.trim()).slice(0, 16);
  if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id) || /^\.+$/.test(id) || redactSecrets(id).count) {
    throw new Error('Invalid or sensitive session ID.');
  }
  return id;
}

export async function discoverAll(opts, home = homedir(), onError = (e) => { throw e; }) {
  const items = new Map();
  const add = (files, hint) => { for (const f of files) items.set(f, hint); };
  if (enabled(opts, 'claude')) add(await walk(join(home, '.claude', 'projects'), (n) => n.endsWith('.jsonl'), 1), 'claude-jsonl');
  if (enabled(opts, 'codex')) add(await walk(join(home, '.codex', 'sessions'), (n) => /^rollout-.*\.jsonl$/.test(n)), 'codex-jsonl');
  if (enabled(opts, 'gemini')) {
    const tmp = join(home, '.gemini', 'tmp');
    if ((await info(tmp))?.isDirectory()) {
      for (const p of await readdir(tmp, { withFileTypes: true })) {
        if (p.isDirectory()) add(await walk(join(tmp, p.name, 'chats'), (n) => /^session-.*\.json$/.test(n), 0), 'gemini-json');
      }
    }
  }
  for (const p of opts.paths) {
    const stat = await info(p);
    if (stat?.isFile() && /\.jsonl?$/i.test(p) && !p.endsWith('.meta.json') && !isChild(basename(p))) add([p], 'auto');
    else if (stat?.isDirectory()) add(await walk(p, (n) => /\.jsonl?$/i.test(n) && !n.endsWith('.meta.json')), 'auto');
    else onError(new Error('Choose a main JSON/JSONL transcript or directory.'), p);
  }
  const out = [];
  const since = Date.now() - (opts.sinceMs ?? Infinity);
  for (const [file, hint] of items) {
    try {
      const meta = await snapshot(file, opts);
      if (meta.mtimeMs < since) continue;
      if (meta.bytes > MAX_SOURCE_BYTES) throw new Error('Source tree exceeds the 512 MiB local scan limit.');
      if (!meta.compact && meta.bytes > MAX_BYTES) throw new Error('Tree exceeds the 64 MiB limit.');
      let entry = opts.cache?.get(file);
      if (entry?.cursor !== meta.cursor) {
        const raw = meta.compact ? '' : await textOf(file);
        const info = meta.compact ? await inspectJsonlFile(file) : inspectTranscript(raw);
        if (meta.compact && !info.id) throw new Error('Large JSONL sessions need a stable session ID.');
        entry = { cursor: meta.cursor, sessionId: identifier(file, info, raw), inspected: meta.compact ? info : null };
        opts.cache?.set(file, entry);
      }
      out.push({ file, hint: entry.inspected?.format ?? hint, ...entry, ...meta });
    } catch (e) { onError(e, file); }
  }
  for (const file of opts.cache?.keys() ?? []) if (!items.has(file)) opts.cache.delete(file);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
}

// Memory snapshots are separate, explicit and complete. Never mark entries removed after a read failure.
export async function discoverMemories(opts, home = homedir()) {
  if (!opts.memories) return [];
  const stores = [];
  const memory = async (p) => {
    const stat = await info(p);
    if (!stat?.isFile() || stat.size > MAX_BYTES) throw new Error('Cannot read the complete memory snapshot.');
    const raw = await textOf(p);
    if (redactSecrets(basename(p)).count) throw new Error('Remove credentials from memory filenames.');
    return { path: basename(p), content: opts.redact ? redactText(raw) : raw, mtimeMs: stat.mtimeMs };
  };
  const projects = join(home, '.claude', 'projects');
  if (enabled(opts, 'claude') && (await info(projects))?.isDirectory()) {
    for (const project of await readdir(projects, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const dir = join(projects, project.name, 'memory');
      if (!(await info(dir))?.isDirectory()) continue;
      if (redactSecrets(project.name).count) throw new Error('Remove credentials from memory project names.');
      const files = [];
      for (const name of (await readdir(dir)).sort()) {
        if (name.endsWith('.md') && name !== 'MEMORY.md') files.push(await memory(join(dir, name)));
      }
      if (files.length) stores.push({ agent: 'claude-code', scope: `${opts.owner}:${project.name}`, files });
    }
  }
  const gemini = join(home, '.gemini', 'GEMINI.md');
  if (enabled(opts, 'gemini') && (await info(gemini))?.isFile()) {
    const file = await memory(gemini);
    if (/^##\s+Gemini Added Memories\s*$/m.test(file.content)) {
      stores.push({ agent: 'gemini-cli', scope: `${opts.owner}:global`, files: [file] });
    }
  }
  return stores;
}

async function buildPayload(target, opts) {
  let clientRedactions = 0;
  let remaining = MAX_BYTES;
  const read = async (file) => {
    if (target.inspected) {
      const header = file === target.file ? target.inspected : await inspectJsonlFile(file);
      const r = await projectJsonlFile(file, header, opts.redact ? redactValue : null, remaining);
      clientRedactions += r.count;
      remaining -= r.bytes;
      return r.text;
    }
    const raw = await textOf(file);
    if (!opts.redact) return raw;
    const r = redactTranscript(raw);
    clientRedactions += r.count;
    return r.text;
  };
  const raw = await read(target.file);
  if (target.inspected && identifier(target.file, inspectTranscript(raw), raw) !== target.sessionId) throw new Error('Session identity changed. Retry shortly.');
  const subagents = [];
  for (const file of target.files.slice(1)) {
    if (!/\.jsonl$/i.test(file)) continue;
    const id = basename(file, extname(file));
    if (redactSecrets(id).count || subagents.some((s) => s.id === id)) throw new Error('Invalid or duplicate child filename.');
    const path = file.replace(/\.jsonl$/i, '.meta.json');
    let meta = {};
    if (target.files.includes(path)) {
      try { meta = JSON.parse(await textOf(path)); }
      catch { throw new Error('Invalid JSON in subagent metadata.'); }
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('Expected an object in subagent metadata.');
    }
    const { agentType, description, toolUseId } = meta;
    if ([agentType, description, toolUseId].some((v) => v != null && typeof v !== 'string')) {
      throw new Error('Subagent metadata fields must be text.');
    }
    const data = { agentType, description, toolUseId };
    const fields = opts.redact ? redactValue(data) : { value: data, count: 0 };
    clientRedactions += fields.count;
    const child = await read(file);
    const info = inspectTranscript(child);
    if (info.sidechain && info.id && info.id !== target.sessionId) throw new Error('A subagent belongs to another session.');
    subagents.push({ id, ...fields.value, raw: child });
  }
  if (target.cursor !== (await snapshot(target.file, opts)).cursor) throw new Error('Files changed during capture. Retry shortly.');
  return { sessionId: target.sessionId, format: target.hint, cursor: target.cursor, raw, subagents, clientRedactions };
}

function encodeRequest(opts, payload) {
  const json = Buffer.from(JSON.stringify({ ...payload, setupId: opts.setupId, environment: opts.environment,
    channel: 'cli', redact: opts.redact, runRules: opts.runRules }));
  if (json.length > MAX_BYTES) throw new Error('Encoded session exceeds 64 MiB. No session was uploaded.');
  const body = opts.gzip ? gzipSync(json) : json;
  if (body.length > MAX_BYTES / 2) throw new Error('Request exceeds 32 MiB. Enable gzip or split the capture.');
  return body;
}

const request = async (opts, path, payload = {}) => {
  const body = encodeRequest(opts, payload);
  for (let attempt = 0; ; attempt++) {
    let response, data;
    try {
      response = await fetch(opts.url + '/api/ingest/agents' + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000), body,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.key}`,
          ...(opts.gzip ? { 'content-encoding': 'gzip' } : {}) },
      });
      data = await response.json().catch(() => null);
    } catch { /* transport error, eligible for retry */ }
    if (response?.ok && data?.ok) return data;
    if (attempt < 2 && (!response || response.status === 429 || response.status >= 500)) {
      const retry = Number(response?.headers.get('retry-after'));
      await pause(retry > 0 ? Math.min(retry * 1000, 30_000) : 500 * (2 ** attempt));
      continue;
    }
    const error = new Error(!response ? 'Could not reach Nereus. Check --url, TLS and network access.'
      : response.status === 401 ? 'Agent key rejected. Set NEREUS_INGEST_KEY to an active private Agent key.'
      : data?.error ?? (data?.failed?.length || data?.held ? 'Memory snapshot incomplete. Retry this source.'
        : `Unexpected HTTP ${response.status} response. Check the Nereus endpoint.`));
    error.status = response?.status;
    throw error;
  }
};

const link = (opts, session) => opts.url + '/agents/sessions/' + encodeURIComponent(session);
export async function shipPass(opts, home = homedir(), log = console.log) {
  const report = { discovered: 0, imported: 0, unchanged: 0, failed: 0, memoriesWritten: 0 };
  if (!opts.dryRun && !opts.key) throw new Error('Set NEREUS_INGEST_KEY, or use --dry-run to inspect files offline.');
  if (opts.check) {
    await request(opts, '/verify');
    log('[verified] Key accepted and session table reachable. No local files read. Run --sample to test a write.');
    return report;
  }
  if (opts.sample) {
    const sample = await request(opts, '', orderSample('cli', opts.setupId ?? randomUUID(), opts.environment));
    report[sample.status]++;
    log(`[${sample.status}] Sample received. Open lookup_order to check the tool result. ${link(opts, sample.session)}`);
    return report;
  }
  const fail = (e, file) => {
    report.failed++;
    console.error(redactText(`[failed] ${file}: ${e.message}`));
  };
  const targets = await discoverAll(opts, home, fail);
  report.discovered = targets.length;
  const byId = new Map();
  for (const t of targets) byId.set(t.sessionId, (byId.get(t.sessionId) || 0) + 1);
  const unique = targets.filter((t) => {
    if (byId.get(t.sessionId) === 1) return true;
    fail(new Error('Duplicate session ID. Select just one of the matching files.'), t.file);
    return false;
  });
  if (opts.dryRun) log(`[dry-run] No network requests. ${targets.length} candidate(s). Masking ${opts.redact ? 'on' : 'off'}.`);
  if (opts.dryRun && opts.limit) log('Offline preview lists all candidates. The limit applies after checking for changes on the server.');
  if (!targets.length) log('No transcripts found. Check the selected source, --since window or file path.');
  let attempted = 0;
  const batchSize = 1000;
  for (let i = 0; i < unique.length; i += batchSize) {
    const batch = unique.slice(i, i + batchSize);
    const cursors = Object.fromEntries(batch.map((t) => [t.sessionId, t.cursor]));
    const check = opts.dryRun ? { unchanged: [], revisions: {} } : await request(opts, '/check', { cursors });
    const skip = new Set(opts.force ? [] : check.unchanged);
    report.unchanged += skip.size;
    for (const t of batch) {
      if (skip.has(t.sessionId)) continue;
      if (!opts.dryRun && opts.limit && attempted >= opts.limit) continue;
      try {
        attempted++;
        const payload = await buildPayload(t, opts);
        if (opts.dryRun) {
          const wire = encodeRequest(opts, payload).length;
          log(`  ${redactText(t.file)} · ${t.sessionId} · ${(t.bytes / 1024).toFixed(1)} KiB · ${payload.subagents.length} children · ${payload.clientRedactions} masked · ${(wire / 1024).toFixed(1)} KiB to send${t.inspected ? ' (compact JSONL)' : ''}`);
          continue;
        }
        const expectedRevision = check.revisions?.[t.sessionId];
        const result = await request(opts, '', { ...payload, expectedRevision, force: Boolean(expectedRevision) });
        if (result.status === 'unchanged') report.unchanged++;
        else report.imported++;
        log(`[${result.status}] ${result.session} · ${result.messages} messages · ${result.events} events · ${link(opts, result.session)}`);
        for (const warning of result.warnings ?? []) log('[warning] ' + warning);
      } catch (e) {
        if (e.status === 401 || e.status === 403) throw e;
        fail(e, t.file);
      }
    }
  }
  if (opts.memories) {
    try {
      const stores = await discoverMemories(opts, home);
      for (const store of stores) {
        if (opts.dryRun) { log(`  [memories] ${store.scope} · ${store.files.length} files`); continue; }
        const name = store.agent + '/' + store.scope;
        const digest = sha256(JSON.stringify(store));
        if (!opts.force && opts.memoryCache?.get(name) === digest) continue;
        try {
          const result = await request(opts, '/memories', { stores: [store] });
          opts.memoryCache?.set(name, digest);
          report.memoriesWritten += result.written;
          log(`[memories] ${result.written} written, ${result.removed} removed, ${result.unchanged} unchanged`);
        } catch (e) {
          if (e.status === 401 || e.status === 403) throw e;
          fail(e, 'memories');
        }
      }
    } catch (e) {
      if (e.status === 401 || e.status === 403) throw e;
      fail(e, 'memories');
    }
  }
  if (!opts.dryRun && (!opts.watchSec || report.failed || report.imported)) {
    log(`Done: ${report.imported} imported, ${report.unchanged} unchanged, ${report.failed} failed (${targets.length} discovered).`);
  }
  return report;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) { console.log(HELP); return; }
  if (opts.hook) {
    let raw = '';
    for await (const part of process.stdin) raw += part;
    let event;
    try { event = JSON.parse(raw); } catch { throw new Error('Hook input must be a JSON object.'); }
    const path = event?.transcript_path ?? event?.transcriptPath;
    if (typeof path !== 'string' || !(await info(path))?.isFile()) throw new Error('Hook needs one readable transcript_path.');
    opts.paths = [resolve(path)];
  }
  if (!opts.dryRun && opts.url.startsWith('http://') && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(opts.url).hostname)) {
    console.error('[warning] HTTP does not encrypt your key or data. Use HTTPS for remote connections.');
  }
  if (!opts.watchSec) {
    const result = await shipPass(opts);
    if (result.failed) process.exitCode = 1;
    return;
  }
  if (!opts.key) throw new Error('Set NEREUS_INGEST_KEY before starting watch.');
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  opts.cache = new Map();
  opts.memoryCache = new Map();
  console.log(`Watching every ${opts.watchSec}s. Press Ctrl+C to stop.`);
  try {
    while (!stop.signal.aborted) {
      try { await shipPass(opts); opts.force = false; }
      catch (e) {
        if (e.status >= 400 && e.status < 500 && e.status !== 429) throw e;
        console.error(`[retry] ${e.message} Next pass in ${opts.watchSec}s.`);
      }
      await pause(opts.watchSec * 1000, undefined, { signal: stop.signal }).catch(() => {});
    }
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

// Node 20 lacks import.meta.main. Its ESM loader normally resolves symlinks in the
// entry point, while argv retains the spelling passed by the user (e.g. /var on macOS).
function isEntryPoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  const path = process.argv[1];
  if (!path) return false;
  if (path === '-') return /\/\[eval\d*\]$/.test(import.meta.url);
  if (import.meta.url === pathToFileURL(path).href) return true;
  try { return import.meta.url === pathToFileURL(realpathSync(path)).href; }
  catch { return false; } // import from an eval context with non-file arguments
}

if (isEntryPoint()) {
  main().catch((e) => { console.error(e.message); process.exitCode = 1; });
}

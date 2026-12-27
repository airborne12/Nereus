import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadShipperModule } from '../src/cli/ship-agents.ts';
import { prepareTrajectory } from '../src/semantics/ingest/prepare.ts';
import { SHIPPER_MJS } from '../src/semantics/ingest/shipper-script.ts';
import { redactTranscript } from '../src/semantics/trajectory/scrub.mjs';

const messages = [
  { role: 'user', content: 'Where is the shipment?' },
  { role: 'assistant', content: 'On its way.' },
];

test('file and HTTP previews agree across missing timestamps, clients, and envelope formatting', () => {
  const direct = prepareTrajectory({ sessionId: 'parcel-001', messages });
  const raw = JSON.stringify({ sessionId: 'parcel-001', messages: messages.map(({ content, role }) => ({ content, role })) }, null, 2);
  const file = prepareTrajectory({ raw, fileName: 'export.json', cursor: 'client cursor' });
  assert.equal(direct.summary.revision, file.summary.revision);
  assert.equal(direct.summary.messages, 2);
  assert.equal(direct.summary.runtime, 'openai-chat');
  assert.match(direct.summary.warnings.join(' '), /time of import/);
  assert.ok(direct.normalised[0]!.events.every((r) => !r.ts.startsWith('1970-')));
  assert.notEqual(direct.summary.revision, prepareTrajectory({ sessionId: 'parcel-001', messages, environment: 'production' }).summary.revision);
  assert.notEqual(direct.summary.revision, prepareTrajectory({ sessionId: 'parcel-001', messages: messages.slice(0, 1) }).summary.revision);
});

test('a tree revision includes child metadata and contents but not file selection order', () => {
  const a = { id: 'a', agentType: 'Research', messages };
  const b = { id: 'b', messages };
  const rev = (subagents: unknown[]) => prepareTrajectory({ sessionId: 'root', messages, subagents }).summary.revision;
  assert.equal(rev([a, b]), rev([b, a]));
  assert.notEqual(rev([a, b]), rev([b, { ...a, description: 'New task' }]));
  assert.notEqual(rev([a, b]), rev([b, { ...a, messages: messages.slice(0, 1) }]));
  assert.throws(() => rev([a, a]), /different session ID/);
  assert.throws(() => rev([{ id: 'nested', messages: [] }]), /No supported/);
});

test('mixed, malformed and ambiguous transcripts fail without including the original message', () => {
  const row = (sessionId: string) => ({ sessionId, type: 'user', uuid: 'u1', message: { role: 'user', content: 'private message' } });
  assert.throws(() => prepareTrajectory({ lines: [row('a'), row('b')] }), /more than one session ID/);
  assert.throws(() => prepareTrajectory({ lines: [row('a'), 'private message'] }), /invalid JSON on line 2/);
  assert.throws(() => prepareTrajectory({ raw: '{}', messages }), /Use one/);
  assert.throws(() => prepareTrajectory({ messages, startTime: 'invalid' }), /timestamp/);
  assert.throws(() => prepareTrajectory({ messages, sessionId: 'nereus_agent_1234567890abcdefghij' }), /credentials/);
  assert.throws(() => prepareTrajectory({ messages, fileName: 'sk-has-a-key-1234567890abcdefg.json' }), /credentials/);
  assert.throws(() => prepareTrajectory({ messages, sessionId: '..' }), /path/);
  assert.throws(() => prepareTrajectory({ messages, format: 'gemini-json' }), /selected format/);
  const tree = prepareTrajectory({ lines: [row('untimed')] });
  assert.equal(tree.summary.session, 'untimed');
  assert.ok(tree.normalised[0]!.events.every((r) => !r.ts.startsWith('1970-')));
  assert.throws(() => prepareTrajectory({ branches: [] }), /exactly one main/);
});

test('masking is idempotent on structured arguments, secrets inside escaped JSON and short secret fields', () => {
  const args = JSON.stringify({ password: 'z', API_KEY: 'private-"value', public: 'visible' });
  const data = JSON.stringify({ messages: [{ role: 'user', content: 'hello', authorization: 'Bearer testtesttest', arguments: args }] });
  const r = redactTranscript(data);
  assert.equal(r.count, 3);
  const message = JSON.parse(r.text).messages[0];
  assert.equal(message.authorization, '[REDACTED]');
  assert.deepEqual(JSON.parse(message.arguments), { password: '[REDACTED]', API_KEY: '[REDACTED]', public: 'visible' });
  assert.equal(redactTranscript(r.text).count, 0);
  const secret = [{ role: 'user', content: 'password=private-test-secret' }];
  assert.doesNotMatch(JSON.stringify(prepareTrajectory({ messages: secret })), /private-test-secret/);
  assert.match(JSON.stringify(prepareTrajectory({ messages: secret, redact: false })), /private-test-secret/);
});

test('downloaded CLI runs through a symlinked directory, including macOS temporary paths', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nereus-ship-link-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const real = join(dir, 'download');
  const alias = join(dir, 'linked directory');
  mkdirSync(real);
  symlinkSync(real, alias, 'junction');
  writeFileSync(join(real, 'nereus-ship.mjs'), SHIPPER_MJS);
  const script = join(alias, 'nereus-ship.mjs');
  const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: dir });
  assert.match(run('--help'), /--sample/);
  writeFileSync(join(dir, 'test.json'), JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }));
  assert.match(run('--dry-run', 'test.json'), /1 candidate/);
});

test('shipper defaults to a single explicit source, offline preview and no memories unless enabled', async (t) => {
  const cli = await loadShipperModule();
  for (const args of [[], ['--auto', '--source', 'codex'], ['--hook', '--watch'], ['--sample', '--auto'],
    ['--source', 'codex', '--memories'], ['--source', 'claude', '--since', '0h'], ['--check', '--dry-run']]) {
    assert.throws(() => cli.parseArgs(args, {}));
  }
  const home = mkdtempSync(join(tmpdir(), 'nereus-sync-preview-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const project = join(home, '.claude', 'projects', 'fake');
  mkdirSync(join(project, 'memory'), { recursive: true });
  writeFileSync(join(project, 'memory', 'one.md'), 'Only uploaded if selected explicitly.');
  writeFileSync(join(project, 'local.jsonl'), JSON.stringify({ type: 'user', message: { role: 'user', content: 'password=masked-value' }, sessionId: 'local' }));
  const opts = cli.parseArgs(['--source', 'claude', '--dry-run'], {});
  assert.equal(opts.memories, false);
  assert.equal(opts.redact, true);
  assert.equal(opts.gzip, true);
  assert.deepEqual(await cli.discoverMemories(opts, home), []);
  const logs: string[] = [];
  const report = await cli.shipPass(opts, home, (s) => logs.push(s));
  assert.equal(report.discovered, 1);
  assert.equal(report.imported, 0);
  assert.match(logs.join(' '), /1 masked/);
  assert.doesNotMatch(logs.join(' '), /masked-value/);
  assert.equal((await cli.discoverMemories({ ...opts, memories: true }, home)).length, 1);
  for (const raw of ['{"password":"private-abcdefg", broken}', '[{"type":"module"}]', '{"messages":[{"type":"config","content":"other"}]}']) {
    const path = join(home, 'settings.json');
    writeFileSync(path, raw);
    await assert.rejects(cli.discoverAll({ ...opts, source: null, paths: [path] }, home), (e: Error) => {
      assert.doesNotMatch(e.message, /private-abcdefg/);
      return true;
    });
  }
});

test('watch mode only caches acknowledged memory snapshots and retries a failed transfer', async (t) => {
  const cli = await loadShipperModule();
  const home = mkdtempSync(join(tmpdir(), 'nereus-sync-memory-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const dir = join(home, '.claude', 'projects', 'customer', 'memory');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'one.md');
  writeFileSync(file, 'Use UTC for reports.');
  const opts = { ...cli.parseArgs(['--source', 'claude', '--memories', '--watch', '30'], { NEREUS_INGEST_KEY: 'synthetic' }),
    memoryCache: new Map<string, string>() };
  let writes = 0;
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.ok(url.endsWith('/memories'));
    if (++writes === 1) return Response.json({ error: 'retry' }, { status: 409 });
    return Response.json({ ok: true, written: 1, removed: 0, unchanged: 0 });
  });
  const pass = () => cli.shipPass(opts, home, () => {});
  assert.equal((await pass()).failed, 1);
  assert.equal(opts.memoryCache.size, 0);
  assert.equal((await pass()).memoriesWritten, 1);
  assert.equal((await pass()).memoriesWritten, 0);
  writeFileSync(file, 'Use UTC for exports as well.');
  assert.equal((await pass()).memoriesWritten, 1);
  assert.equal(writes, 3);
});

test('a failed upload counts against --limit and cannot expose the next transcript', async (t) => {
  const cli = await loadShipperModule();
  const home = mkdtempSync(join(tmpdir(), 'nereus-sync-limit-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  for (const id of ['one', 'two']) writeFileSync(join(home, id + '.json'), JSON.stringify({ sessionId: id, messages }));
  const opts = cli.parseArgs([home, '--limit', '1'], { NEREUS_INGEST_KEY: 'synthetic' });
  let writes = 0;
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/check')) return Response.json({ ok: true, unchanged: [], revisions: {} });
    writes++;
    return Response.json({ error: 'conflict' }, { status: 409 });
  });
  assert.equal((await cli.shipPass(opts, home, () => {})).failed, 1);
  assert.equal(writes, 1);
});

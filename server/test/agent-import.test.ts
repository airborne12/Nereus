import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { loadShipperModule } from '../src/cli/ship-agents.ts';
import { prepareTrajectory } from '../src/semantics/ingest/prepare.ts';
import { SHIPPER_MJS } from '../src/semantics/ingest/shipper-script.ts';
import { apiMessageHash } from '../src/semantics/trajectory/hash.ts';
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

test('unpaired tool calls and results are visible on preview without manufacturing errors or results', () => {
  const raw = [
    { type: 'message', role: 'user', content: 'read the logs' },
    { type: 'custom_tool_call', call_id: 'a', name: 'exec', input: 'read()' },
    { type: 'custom_tool_call_output', call_id: 'earlier', output: 'some earlier output' },
  ].map((payload) => JSON.stringify({ timestamp: '2026-12-27T01:20:00Z', type: 'response_item', payload })).join('\n');
  const { normalised, summary } = prepareTrajectory({ sessionId: 'unpaired', raw });
  assert.match(summary.warnings.join(' '), /1 tool call has no recorded result/);
  assert.match(summary.warnings.join(' '), /1 tool result has no matching call/);
  const call = normalised[0]!.events.find((event) => event.kind === 'tool_call')!;
  assert.equal(call.result_msg, null);
  assert.notEqual(call.status, 'error');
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

test('downloaded CLI projects a large Codex rollout offline, checks ignored lines and sends only one whole session', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nereus-large-rollout-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const script = join(dir, 'nereus-ship.mjs');
  writeFileSync(script, SHIPPER_MJS);
  const cli = await import(pathToFileURL(script).href);
  const file = join(dir, 'rollout.jsonl');
  const line = (type: string, payload: object) => JSON.stringify({ type, payload, timestamp: '2026-12-27T01:20:00Z' }) + '\r\n';
  writeFileSync(file, line('session_meta', { id: 'large-rollout' }));
  const padding = line('world_state', { content: 'drop-this-' + 'x'.repeat(1024 * 1024) });
  for (let i = 0; i < 65; i++) appendFileSync(file, padding);
  const text = 'check\u2028this\u2029file';
  appendFileSync(file, [
    line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }),
    line('response_item', { type: 'reasoning', encrypted_content: 'opaque-private-blob' }),
    line('response_item', { type: 'custom_tool_call', name: 'exec', input: 'show("password=synthetic-test-token")', call_id: 'a' }),
    line('token_usage_record', { model: 'test', usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 12 } }),
    line('event_msg', { type: 'item_completed', item: { type: 'CommandExecution', status: 'failed', exit_code: 1, aggregated_output: 'drop-this' } }),
    line('response_item', { type: 'custom_tool_call_output', call_id: 'a', output: [
      { type: 'input_text', text: 'first line' }, { type: 'input_text', text: 'second line' },
    ] }),
    line('compacted', { message: 'summary', replacement_history: [{ text: 'drop-this' }] }),
    line('response_item', { type: 'message', role: 'assistant', content: 'done' }).trimEnd(),
  ].join(''));
  const opts = cli.parseArgs([file], { NEREUS_INGEST_KEY: 'synthetic' });
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: { body: Buffer }) => {
    bodies.push(gunzipSync(init.body).toString('utf8'));
    return url.endsWith('/check') ? Response.json({ ok: true, unchanged: [], revisions: {} })
      : Response.json({ ok: true, status: 'imported', session: 'large-rollout' });
  });
  const logs: string[] = [];
  const run = (dryRun: boolean) => cli.shipPass({ ...opts, dryRun }, dir, (s: string) => logs.push(s));
  assert.equal((await run(true)).failed, 0);
  assert.equal(bodies.length, 0);
  assert.match(logs.join(' '), /1 masked .*KiB to send \(compact JSONL\)/);
  assert.equal((await run(false)).imported, 1);
  assert.equal(bodies.length, 2);
  assert.doesNotMatch(bodies[1]!, /drop-this|opaque-private|synthetic-test-token/);
  const tree = prepareTrajectory(JSON.parse(bodies[1]!));
  assert.equal(tree.summary.session, 'large-rollout');
  assert.match(tree.summary.warnings.join(' '), /1 failed command/);
  const { events, messages } = tree.normalised[0]!;
  assert.equal(messages[0]!.text, text);
  assert.equal(messages.find((m) => m.kind === 'tool_result')?.text, 'first line\nsecond line');
  assert.deepEqual(events.map((e) => e.kind), ['user_input', 'llm_call', 'tool_call', 'compaction', 'llm_call']);
  assert.deepEqual(events[0]!.attrs, { command_count: 1, failed_commands: 1 });
  assert.equal(events[1]!.input_tokens, 20);
  assert.equal(events[2]!.status, 'ok');
  appendFileSync(file, '\n{"type":"world_state","secret":"sensitive-incomplete"');
  await assert.rejects(cli.discoverAll(opts), /Invalid JSON on line 75\./);
  assert.equal(bodies.length, 2);
});

test('Codex command counts follow user turns across resumed tasks, without claiming a failed tool', () => {
  const command = (exit_code: number, status = 'completed') => ({
    type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', exit_code, status } },
  });
  const input = (content: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content } });
  const raw = [
    { type: 'session_meta', payload: { id: 'resumed' } }, command(1),
    input('Read'), command(0), { type: 'event_msg', payload: { type: 'task_complete' } },
    { type: 'event_msg', payload: { type: 'task_started' } }, input('<environment_context>'), command(0, 'failed'), command(-1),
    input('Check'), command(0), input('Finish'),
  ].map((record) => JSON.stringify({ ...record, timestamp: '2026-12-27T01:20:00Z' })).join('\n');
  const tree = prepareTrajectory({ raw });
  assert.match(tree.summary.warnings.join(' '), /3 failed commands out of 5/);
  assert.match(tree.summary.warnings.join(' '), /before the first user input/);
  assert.deepEqual(tree.normalised[0]!.events.map((e) => [e.kind, e.attrs]), [
    ['user_input', { command_count: 3, failed_commands: 2 }],
    ['user_input', { command_count: 1, failed_commands: 0 }],
    ['user_input', null],
  ]);
});

test('Claude request references survive masking, removal of media, and grouped user and assistant rows', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nereus-projection-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const script = join(dir, 'nereus-ship.mjs');
  writeFileSync(script, SHIPPER_MJS);
  const { inspectJsonlFile, projectJsonlFile, redactValue } = await import(pathToFileURL(script).href);
  const file = join(dir, 'claude.jsonl');
  const parts = [{ type: 'text', text: 'password=secret-test-text' }, { type: 'image', source: { type: 'base64', data: 'omit-media' } }];
  const a = { type: 'text', text: 'password=secret-response' };
  const b = { type: 'text', text: 'reply' };
  const userHash = apiMessageHash({ role: 'user', content: parts });
  const assistantHash = apiMessageHash({ role: 'assistant', content: [a, b] });
  const rows = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: [parts[0]] }, toolUseResult: 'omit-duplicate' },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: [parts[1]] } },
    { type: 'api-request', id: 'r1', keep: 0, tail: [userHash] },
    { type: 'assistant', apiBlockIndex: 1, requestRef: 'r1', message: { id: 'a', role: 'assistant', content: [b] } },
    { type: 'assistant', apiBlockIndex: 0, requestRef: 'r1', message: { id: 'a', role: 'assistant', content: [a] } },
    { type: 'api-request', id: 'r2', keep: 1, base: 'r1', tail: [assistantHash] },
    { type: 'assistant', requestRef: 'r2', message: { id: 'b', role: 'assistant', content: [b] } },
  ];
  const raw = rows.map((row) => JSON.stringify({ sessionId: 'claude', timestamp: '2026-12-27T01:20:00Z', ...row })).join('\n');
  writeFileSync(file, raw);
  const inspected = await inspectJsonlFile(file);
  const result = await projectJsonlFile(file, inspected, redactValue, 65536);
  assert.equal(result.count, 2);
  assert.doesNotMatch(result.text, /secret-test|secret-response|omit-media|omit-duplicate/);
  const tree = prepareTrajectory({ raw: result.text });
  assert.deepEqual(tree.summary.warnings, []);
  assert.deepEqual(tree.normalised[0]!.events.filter((e) => e.kind === 'llm_call').map((e) => [e.ctx_msgs, e.ctx_exact]), [[2, true], [4, true]]);
  await assert.rejects(projectJsonlFile(file, inspected, redactValue, 16), /Nothing was split/);
  appendFileSync(file, '\n{"sessionId":"another","type":"session-owner"}');
  await assert.rejects(inspectJsonlFile(file), /more than one session ID/);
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

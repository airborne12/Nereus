import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiMessageHash } from '../../server/src/semantics/trajectory/hash.ts';
import { prepareTrajectory } from '../../server/src/semantics/ingest/prepare.ts';
import { bundleFiles, scrubSecretsInBrowser } from '../src/lib/agents/import.ts';
import { prepareJsonl } from '../src/lib/agents/large-file.ts';

test('scrubSecretsInBrowser masks API keys, bearer tokens and private keys before browser upload', () => {
  const sample = 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 and key sk-proj_1234567890abcdefghij';
  const res = scrubSecretsInBrowser(sample);
  assert.equal(res.count, 2);
  assert.ok(!res.text.includes('eyJhbGci'));
  assert.ok(!res.text.includes('sk-proj_1234567890'));
  assert.match(res.text, /Bearer \[REDACTED_TOKEN\]/);
  assert.match(res.text, /\[REDACTED_SECRET\]/);
});

test('bundleFiles pairs dropped agent-*.jsonl and .meta.json files under a single main transcript', async () => {
  const files = [
    new File(['{"type":"user","message":{"role":"user","content":"hi"}}\n'], 'main-01.jsonl'),
    new File(['{"type":"user","message":{"role":"user","content":"sub"}}\n'], 'agent-sub1.jsonl'),
    new File([JSON.stringify({ agentType: 'Explore', description: 'scan files', toolUseId: 'tu_1' })], 'agent-sub1.meta.json'),
  ];
  const bundles = await bundleFiles(files);
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0]!.fileName, 'main-01.jsonl');
  assert.equal(bundles[0]!.subagents.length, 1);
  assert.equal(bundles[0]!.subagents[0]!.id, 'agent-sub1');
  assert.equal(bundles[0]!.subagents[0]!.agentType, 'Explore');
  assert.equal(bundles[0]!.subagents[0]!.toolUseId, 'tu_1');
});

const transcript = (id: string, text: string, sidechain = false) =>
  JSON.stringify({ sessionId: id, isSidechain: sidechain, type: 'user', message: { role: 'user', content: text } });

function entry(path: string, raw: string) {
  return Object.defineProperty(new File([raw], path.split('/').at(-1)!), 'webkitRelativePath', { value: path });
}

test('choosing multiple project folders pairs identical child filenames only with their parent', async () => {
  const files = ['A', 'B'].flatMap((id) => [
    entry(`projects/${id}/chat.jsonl`, transcript(id, 'main')),
    entry(`projects/${id}/chat/subagents/agent-x.jsonl`, transcript(id, 'apiKey=child-secret', true)),
    entry(`projects/${id}/chat/subagents/agent-x.meta.json`, JSON.stringify({ description: `${id} password=metadata-secret` })),
  ]);
  const items = await bundleFiles(files);
  assert.equal(items.length, 2);
  assert.notEqual(items[0]!.key, items[1]!.key);
  for (const [i, id] of ['A', 'B'].entries()) {
    const item = items[i]!;
    assert.equal(item.problem, undefined);
    assert.equal(item.subagents.length, 1);
    assert.equal(item.masked, 2);
    assert.equal(item.bytes, files.slice(i * 3, i * 3 + 3).reduce((n, f) => n + f.size, 0));
    assert.equal(item.subagents[0]!.description, id + ' password=[REDACTED]');
    assert.doesNotMatch(JSON.stringify(item), /metadata-secret|child-secret/);
  }
});

test('unrelated, ambiguous, incomplete, and non UTF-8 files never become upload payloads', async () => {
  const unsupported = new File(['text'], 'notes.txt');
  Object.defineProperty(unsupported, 'arrayBuffer', { value() { assert.fail('do not read unrelated files'); } });
  const files = [
    unsupported, new File(['{"password":"private","messages":[{"type":"config"}]}'], 'settings.json'),
    new File(['[{"type":"module"}]'], 'dependencies.json'),
    new File([new Uint8Array([0xff, 0xfa])], 'broken.json'),
    new File(['{}'], 'agent-lost.meta.json'),
    new File([transcript('a', 'one') + '\n' + transcript('b', 'two')], 'mixed.jsonl'),
    new File([transcript('a', 'child', true)], 'agent-x.jsonl'),
    new File([''], 'empty.json'),
  ];
  const items = await bundleFiles(files);
  assert.equal(items.length, files.length);
  assert.ok(items.every((i) => i.problem && !i.raw && !i.subagents.length));
  assert.doesNotMatch(JSON.stringify(items), /private/);
  const orphan = await bundleFiles([new File([transcript('a', 'main')], 'main.jsonl'),
    new File([transcript('b', 'child', true)], 'agent-x.jsonl')]);
  assert.match(orphan[0]!.problem!, /another session/);
  assert.equal(orphan[0]!.raw, '');
});

test('local checks preserve valid files when a different file fails and enforce the selection limit', async () => {
  const files = [new File([transcript('one', 'first')], 'one.jsonl'), new File(['not JSON'], 'bad.jsonl')];
  const items = await bundleFiles(files);
  assert.ok(items[0]!.raw);
  assert.match(items[1]!.problem!, /line 1/);
  await assert.rejects(bundleFiles(Array(513).fill(files[0])), /512/);
});

test('the browser and server agree on masked Claude message references across UTF-8 chunk boundaries', async () => {
  const content = '检查\u2028this\npassword=fixture-secret';
  const hash = apiMessageHash({ role: 'user', content });
  const rows = [
    { type: 'user', uuid: 'one', message: { role: 'user', content } },
    { type: 'api-request', id: 'request', tail: [hash], keep: 0 },
    { type: 'assistant', requestRef: 'request', message: { id: 'answer', role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  ];
  const text = rows.map((r) => JSON.stringify({ timestamp: '2026-12-27T09:00:00Z', sessionId: 'test', ...r })).join('\r\n');
  const file = new File([text], 'test.jsonl');
  const bytes = new TextEncoder().encode(text);
  Object.defineProperty(file, 'stream', { value: () => new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 2) controller.enqueue(bytes.subarray(i, i + 2));
      controller.close();
    },
  }) });
  const progress: number[] = [];
  const result = await prepareJsonl({ file, mask: true, limit: 65536 }, (n) => progress.push(n));
  assert.equal(progress.at(-1), 100);
  assert.equal(result.bytes, Buffer.byteLength(result.text));
  assert.doesNotMatch(result.text, /fixture-secret/);
  assert.equal(result.count, 1);
  const tree = prepareTrajectory({ raw: result.text });
  assert.equal(tree.normalised[0]!.events[1]!.ctx_exact, true);
  assert.deepEqual(tree.summary.warnings, []);
});

test('a large folder keeps Claude children, rejects mismatched identities and never queues an incomplete main file', async () => {
  const data = JSON.stringify({ type: 'file-history-snapshot', data: 'x'.repeat(1024 * 1024) }) + '\n';
  const large = new File([new Blob(Array(33).fill(data)), transcript('large', 'first')], 'large.jsonl');
  const sub = new File([transcript('large', 'second', true)], 'agent-child.jsonl');
  const [valid] = await bundleFiles([large, sub]);
  assert.equal(valid!.compact, true);
  assert.ok(valid!.preparedBytes! < 10000);
  assert.equal(valid!.subagents.length, 1);
  assert.match(valid!.subagents[0]!.raw, /second/);
  const [invalid] = await bundleFiles([large, new File([transcript('other', 'wrong', true)], 'agent-child.jsonl')]);
  assert.match(invalid!.problem!, /another session/);
  assert.equal(invalid!.raw, '');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(bundleFiles([large], true, { signal: controller.signal }), { name: 'AbortError' });
});

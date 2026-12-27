import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundleFiles, scrubSecretsInBrowser } from '../src/lib/agents/import.ts';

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

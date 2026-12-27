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

// The Claude Code transcript adapter, alone and followed by the normaliser, on the hand-written fixture.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTranscript } from '../src/semantics/adapters/claude-transcript.ts';
import { apiMessageHash } from '../src/semantics/trajectory/hash.ts';
import type { SessionRecord } from '../src/semantics/trajectory/model.ts';
import { normalise } from '../src/semantics/trajectory/normalise.ts';
import { agentLines, MAIN_ID, mainLines } from './fixtures/claude-transcript.ts';

const session = (id: string): SessionRecord => ({ type: 'session', id, rootId: MAIN_ID, parentId: null, spawnToolCallId: null,
  kind: 'main', title: null, agentName: null, runtime: 'claude-code', runtimeVersion: null, startedAt: '2026-11-17T10:00:00.000Z' });

test('records in file order; unknown rows counted; bookkeeping ignored; malformed lines counted', () => {
  const r = readTranscript(mainLines());
  assert.deepEqual(r.records.map((x) => x.type), ['prompt', 'input', 'input', 'call', 'input', 'input', 'call', 'input', 'call', 'input',
    'error', 'call', 'turn_end', 'input', 'compaction', 'input', 'call']);
  assert.deepEqual([r.title, r.runtimeVersion, r.startedAt, r.malformed, r.unresolved, r.hasRequestLog],
    ['Fix the clock test', '2.1.322', '2026-11-17T10:00:00.000Z', 1, 0, true]);
  assert.deepEqual(r.skipped, { mystery: 1 });
});

test('an assistant message spread over rows is one call with its request-log context', () => {
  const calls = readTranscript(mainLines()).records.filter((x) => x.type === 'call');
  const first = calls[0]!;
  assert.equal(first.type, 'call');
  if (first.type !== 'call') return;
  assert.deepEqual(first.blocks.map((b) => [b.kind, b.toolName]), [['text', null], ['tool_use', 'Read'], ['tool_use', 'Bash']]);
  assert.deepEqual([first.startTs, first.endTs, first.requestId, first.model, first.promptHash, first.stopReason],
    ['2026-11-17T10:00:01.000Z', '2026-11-17T10:00:03.000Z', 'req_m1', 'claude-opus-5-5', 'shape1', 'tool_use']);
  assert.deepEqual(first.usage, { input: 10, output: 20, cacheRead: 100, cacheWrite: 5 });
  assert.equal(first.context?.tail.length, 2);
  const second = calls[1]!;
  if (second.type !== 'call') return;
  assert.deepEqual(second.context && [second.context.base, second.context.keep, second.context.tail], ['r1', 2, [['m1'], ['u2', 'u3']]]);
});

test('empty logged messages keep their position without inventing blocks or poisoning every later context', () => {
  const at = '2026-12-27T01:20:00Z';
  const rows = [
    { type: 'custom-title', customTitle: 'Reproduce the regression' },
    { type: 'ai-title', aiTitle: 'Auto title' },
    { type: 'api-request-blob', hash: 'empty', message: { role: 'assistant', content: [] } },
    { type: 'api-request', id: 'r1', keep: 0, tail: ['empty'] },
    { type: 'assistant', requestRef: 'r1', message: { id: 'a1', content: [{ type: 'text', text: 'continue' }] } },
    { type: 'api-request', id: 'r2', base: 'r1', keep: 1, tail: [] },
    { type: 'assistant', requestRef: 'r2', message: { id: 'a2', content: [{ type: 'text', text: 'done' }] } },
    { type: 'api-request', id: 'r3', base: 'r2', keep: 1, tail: ['missing'] },
    { type: 'assistant', requestRef: 'r3', message: { id: 'a3', content: [{ type: 'text', text: 'unknown context' }] } },
  ];
  const cap = readTranscript(rows.map((r) => JSON.stringify({ ...r, timestamp: at })));
  assert.equal(cap.title, 'Reproduce the regression');
  assert.equal(cap.unresolved, 1);
  const n = normalise(session(MAIN_ID), cap.records);
  assert.equal(n.messages.length, 3);
  assert.deepEqual(n.events.map((e) => e.ctx_exact), [true, true, false]);
});

test('the fixture normalised: turns, steps, contexts, repeats and the compaction', () => {
  const n = normalise(session(MAIN_ID), readTranscript(mainLines()).records);
  assert.equal(n.events.length, 13);
  assert.equal(n.messages.length, 15);
  const kinds = n.events.map((e) => e.kind);
  assert.deepEqual([kinds.filter((k) => k === 'llm_call').length, kinds.filter((k) => k === 'tool_call').length], [5, 4]);
  const e = (seq: number) => n.events.find((x) => x.seq === seq)!;
  assert.deepEqual([e(2).ctx_msgs, e(2).ctx_change, e(2).ctx_exact], [2, 'fresh', true]);
  assert.deepEqual([e(5).ctx_msgs, e(5).ctx_change], [7, 'append']);
  assert.deepEqual([e(10).ctx_msgs, e(10).ctx_change], [11, 'append']);
  assert.deepEqual([e(4).status, e(6).repeat_of, e(6).repeat_visible, e(8).name, e(9).kind], ['error', 3, true, 'Agent', 'error']);
  assert.equal(e(1).duration_us, 65_000_000);
  assert.deepEqual([e(11).kind, e(11).turn, e(12).kind, e(13).ctx_change], ['user_input', 2, 'compaction', 'compact']);
  assert.deepEqual(n.contexts.filter((c) => c.seq === 13).map((c) => [c.rel, c.from_msg, c.to_msg]), [['in', 14, 14], ['in', 13, 13], ['out', 1, 11]]);
  assert.equal(n.messages.find((m) => m.msg_seq === 1)!.text, 'Fix the failing test in tests/clock_test.py 😀');
  assert.deepEqual(n.messages.filter((m) => m.kind === 'attachment').map((m) => m.msg_seq), [2]);
  assert.equal(n.toolCallSeqs.get('t4'), 8);
});

test('a transcript without a request log gets inferred contexts', () => {
  const r = readTranscript(agentLines());
  assert.equal(r.hasRequestLog, false);
  const n = normalise(session('agent-a1b2c3'), r.records);
  const e = (seq: number) => n.events.find((x) => x.seq === seq)!;
  assert.deepEqual(n.events.map((x) => x.kind), ['user_input', 'llm_call', 'tool_call', 'llm_call']);
  assert.deepEqual([e(2).ctx_msgs, e(2).ctx_exact, e(3).resource, e(4).ctx_msgs, e(4).ctx_change], [1, false, 'src', 3, 'append']);
  assert.equal(e(2).duration_us, null, 'a response timestamp alone cannot measure latency');
});

test('identical requests and replies keep their own events in the recorded context', () => {
  const content = [{ type: 'text', text: 'Done.' }];
  const user = { role: 'user', content: 'Again' };
  const answer = { role: 'assistant', content };
  const rows = [1, 2, 3].flatMap((i) => [
    { type: 'user', uuid: `u${i}`, message: user },
    { type: 'api-request', id: `r${i}`, base: null, keep: 0, tail: Array.from({ length: i }, (_, j) =>
      [apiMessageHash(user), ...(j < i - 1 ? [apiMessageHash(answer)] : [])]).flat() },
    { type: 'assistant', message: { id: `a${i}`, ...answer }, requestRef: `r${i}` },
  ]);
  const r = readTranscript(rows.map((x, i) => JSON.stringify({ ...x, timestamp: new Date(i * 1000).toISOString() })));
  assert.equal(r.unresolved, 0);
  const n = normalise(session('same'), r.records);
  assert.deepEqual(n.contexts.map((c) => [c.seq, c.from_msg, c.to_msg]), [[2, 1, 1], [4, 1, 3], [6, 1, 5]]);
});

test('a synthetic assistant message (a client-side API error) is an error, not a model call', () => {
  const lines = [
    { type: 'user', uuid: 'u1', timestamp: '2026-11-17T10:00:00.000Z', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'x1', timestamp: '2026-11-17T10:00:01.000Z', isApiErrorMessage: true, requestId: 'req_x',
      message: { id: 'syn1', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your limit" }], stop_reason: 'stop_sequence' } },
  ].map((r) => JSON.stringify(r));
  const r = readTranscript(lines);
  assert.deepEqual(r.records.map((x) => x.type), ['input', 'error']);
  const e = r.records[1]!;
  assert.deepEqual(e.type === 'error' ? [e.ts, e.message, e.attempt] : null, ['2026-11-17T10:00:01.000Z', "You've hit your limit", null]);
});

test('a request whose base was never answered is resolved through that base', () => {
  const h = (text: string) => apiMessageHash({ role: 'user', content: text });
  const lines = [
    { type: 'user', uuid: 'u1', timestamp: '2026-11-17T10:00:00.000Z', message: { role: 'user', content: 'one' } },
    { type: 'api-request', id: 'r1', timestamp: '2026-11-17T10:00:01.000Z', base: null, keep: 0, tail: [h('one')] },
    { type: 'user', uuid: 'u2', timestamp: '2026-11-17T10:00:02.000Z', message: { role: 'user', content: 'two' } },
    { type: 'api-request', id: 'r2', timestamp: '2026-11-17T10:00:03.000Z', base: 'r1', keep: 1, tail: [h('two')] },
    { type: 'assistant', uuid: 'a1', timestamp: '2026-11-17T10:00:04.000Z', requestRef: 'r2', requestId: 'req_2',
      message: { id: 'm1', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } },
  ].map((r) => JSON.stringify(r));
  const call = readTranscript(lines).records.find((x) => x.type === 'call');
  assert.deepEqual(call?.type === 'call' ? call.context : null, { request: 'r2', base: null, keep: 0, tail: [['u1'], ['u2']], exact: true });
});

test('request blobs retain order and a later matching answer cannot fill a missing input', () => {
  const messages = ['one', 'two'].map((content) => ({ role: 'user', content }));
  const future = { role: 'assistant', content: [{ type: 'text', text: 'later' }] };
  const lines = [
    ...messages.map((message) => ({ type: 'api-request-blob', hash: apiMessageHash(message), message })),
    { type: 'api-request', id: 'r', base: null, keep: 0, tail: [...messages.map(apiMessageHash), apiMessageHash(future)] },
    { type: 'assistant', requestRef: 'r', message: { id: 'a', ...future, usage: {} } },
  ];
  const r = readTranscript(lines.map((x, i) => JSON.stringify({ ...x, timestamp: new Date(i * 1000).toISOString() })));
  assert.deepEqual(r.records.flatMap((x) => x.type === 'input' ? [x.block.text] : []), ['one', 'two']);
  const call = r.records.find((x) => x.type === 'call');
  assert.equal(r.unresolved, 1);
  assert.equal(call?.context?.exact, false);
  assert.equal(call?.usage, null);
});

test('a missing usage field stays unknown even when another field is measured as zero', () => {
  const result = readTranscript([JSON.stringify({ type: 'assistant', uuid: 'a0', timestamp: '2026-11-10T01:00:00Z',
    message: { id: 'm0', role: 'assistant', content: [{ type: 'text', text: 'Hello' }], usage: { output_tokens: 0 } } })]);
  const call = result.records.find((r) => r.type === 'call');
  assert.deepEqual(call?.usage, { input: null, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test('the same injected message at two positions survives a retained prefix and an appended tail', () => {
  const message = { role: 'system', content: 'Read the instructions' };
  const hash = apiMessageHash(message);
  const answer = (id: string) => ({ type: 'assistant', requestRef: id, message: {
    id: 'm-' + id, role: 'assistant', content: [{ type: 'text', text: 'Ready' }],
  } });
  const lines = [{ type: 'api-request-blob', hash, message },
    { type: 'api-request', id: 'r1', base: null, keep: 0, tail: [hash] }, answer('r1'),
    { type: 'api-request', id: 'r2', base: 'r1', keep: 1, tail: [hash] }, answer('r2'),
    { type: 'api-request', id: 'r3', base: null, keep: 0, tail: [hash, hash] }, answer('r3')];
  const r = readTranscript(lines.map((x, i) => JSON.stringify({ ...x, timestamp: new Date(i * 1000).toISOString() })));
  const n = normalise(session('twice'), r.records);
  assert.deepEqual(n.messages.filter((m) => m.msg_role === 'system').map((m) => m.msg_seq), [1, 3]);
  assert.deepEqual(n.events.map((e) => [e.ctx_msgs, e.ctx_exact]), [[1, true], [2, true], [2, true]]);
});

test('an unanswered request with a short prefix cannot make the following context exact', () => {
  const message = { role: 'user', content: 'check the total' };
  const rows = [
    { type: 'user', uuid: 'u1', message },
    { type: 'api-request', id: 'r1', base: null, keep: 0, tail: [] },
    { type: 'api-request', id: 'r2', base: 'r1', keep: 1, tail: [apiMessageHash(message)] },
    { type: 'assistant', requestRef: 'r2', message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  ];
  const r = readTranscript(rows.map((x, i) => JSON.stringify({ ...x, timestamp: new Date(i * 1000).toISOString() })));
  const n = normalise(session('short'), r.records);
  const model = n.events.find((e) => e.kind === 'llm_call')!;
  assert.deepEqual([model.ctx_msgs, model.ctx_exact], [1, false]);
});

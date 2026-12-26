// Exports: CSV fields, and conversations assembled from block rows (no database).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chat, conversationSql, conversations, dpoConversations, dpoSql, exportName, redactSecrets, toCsv } from '../src/semantics/trajectory/export.ts';

test('CSV: quotes, line breaks, empty values and objects', () => {
  assert.equal(toCsv(['a', 'b', 'c'], [{ a: 'x,y', b: 'say "hi"\nthere', c: null }, { a: 1, b: { k: 1 } }]),
    'a,b,c\n"x,y","say ""hi""\nthere",\n1,"{""k"":1}",\n');
});

const b = (msg_seq: number, msg_role: string, kind: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ session_id: 's', part: 1, msg_seq, api_msg: msg_seq, msg_role, kind, text, tool_name: null, tool_call_id: null, is_error: null, payload: null, ...extra });

test('chat: one assistant message per API message with its calls; tool results; summaries; no thinking', () => {
  const blocks = [
    b(1, 'user', 'text', 'fix it'),
    b(2, 'assistant', 'thinking', 'hmm', { api_msg: 9 }),
    b(3, 'assistant', 'text', 'reading', { api_msg: 9 }),
    b(4, 'assistant', 'tool_use', 'Read {}', { api_msg: 9, tool_name: 'Read', tool_call_id: 't1', payload: '{"file_path":"a"}' }),
    b(5, 'tool', 'tool_result', 'text of a', { tool_name: 'Read', tool_call_id: 't1', is_error: 0 }),
    b(6, 'user', 'summary', 'so far'),
    b(7, 'assistant', 'tool_use', 'Bash {}', { tool_name: 'Bash', tool_call_id: 't2', payload: { command: 'ls' } }),
  ];
  assert.deepEqual(chat(blocks), [
    { role: 'user', content: 'fix it' },
    { role: 'assistant', content: 'reading', tool_calls: [{ id: 't1', name: 'Read', arguments: { file_path: 'a' } }] },
    { role: 'tool', tool_call_id: 't1', name: 'Read', is_error: false, content: 'text of a' },
    { role: 'user', summary: true, content: 'so far' },
    { role: 'assistant', content: '', tool_calls: [{ id: 't2', name: 'Bash', arguments: { command: 'ls' } }] },
  ]);
});

test('conversations: the system prompt first, a repeated block once, parts without an answer left out', () => {
  const parts = [
    { session_id: 's', part: 1, root_id: 's', parent_id: null, kind: 'main', agent_name: null, model: 'm', title: 't', system_text: 'You are an agent.' },
    { session_id: 's', part: 2, root_id: 's', parent_id: null, kind: 'main', agent_name: null, model: 'm', title: 't', system_text: null },
  ];
  const blocks = [b(1, 'user', 'text', 'go'), b(2, 'assistant', 'text', 'ok'), b(2, 'assistant', 'text', 'ok'), { ...b(3, 'user', 'text', 'more'), part: 2 }];
  const lines = conversations(parts, blocks);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0]!.messages, [{ role: 'system', content: 'You are an agent.' }, { role: 'user', content: 'go' }, { role: 'assistant', content: 'ok' }]);
  assert.equal(conversations(parts, blocks, 2)[0]!.messages.length, 2);
});

test('statements: a part is the context of its last model call plus that call output', () => {
  const s = conversationSql('otel', { from: '2026-11-17T00:00:00Z', to: '2026-11-18T00:00:00Z', q: 'clock', conditions: [], limit: 100, offset: 0 }, true);
  assert.match(s.blocks.sql, /sum\(if\(kind = 'compaction', 1, 0\)\) OVER \(PARTITION BY session_id ORDER BY seq\) \+ 1 AS part/);
  assert.match(s.blocks.sql, /JOIN otel\.agent_contexts c ON c\.session_id = l\.session_id AND c\.seq = l\.seq AND c\.rel = 'in'/);
  assert.match(s.blocks.sql, /e\.seq = l\.seq OR e\.parent_seq = l\.seq/);
  assert.match(s.blocks.sql, /ORDER BY session_id, part, src, pos, msg_seq$/);
  assert.match(s.size.sql, /ORDER BY s\.last_event_at DESC, s\.session_id LIMIT 3\) r/);
  assert.match(s.size.sql, /s\.title MATCH_PHRASE 'clock'/);
});

test('export file names carry the page and the time', () => {
  assert.equal(exportName('steps', 'csv', new Date('2026-11-18T09:05:01Z')), 'agent-steps-20261118090501.csv');
});

test('conversations: a part of 30000 blocks, each listed twice, de-duplicates in linear time', () => {
  const parts = [{ session_id: 's', part: 1, root_id: 's', parent_id: null, kind: 'main', agent_name: null, model: 'm', title: 't', system_text: null }];
  const blocks: Record<string, unknown>[] = [];
  for (let seq = 1; seq <= 15_000; seq++) {
    const block = b(seq, seq % 2 ? 'user' : 'assistant', 'text', `m${seq}`);
    blocks.push(block, { ...block });
  }
  const start = performance.now();
  const lines = conversations(parts, blocks);
  const elapsed = performance.now() - start;
  assert.equal(lines[0]!.messages.length, 15_000);
  assert.equal(lines[0]!.messages.some((m) => m.role === 'system'), false);
  assert.ok(elapsed < 1000, `took ${elapsed.toFixed(0)} ms`);
});

test('CSV: free text a spreadsheet would run as a formula gets a leading apostrophe; other columns stay raw', () => {
  const rows = [{ t: '=1+1', n: -5 }, { t: '@x', n: 1 }, { t: '+1,2', n: 2 }, { t: '-rf', n: 3 }, { t: '\tx', n: 4 }, { t: 'a = b', n: 5 }];
  assert.equal(toCsv(['t', 'n'], rows, new Set(['t'])), "t,n\n'=1+1,-5\n'@x,1\n\"'+1,2\",2\n'-rf,3\n'\tx,4\na = b,5\n");
  assert.equal(toCsv(['t'], [{ t: '=1+1' }]), 't\n=1+1\n');
});

test('training exports do not silently cross review versions or omit expired input', () => {
  const part = { session_id: 's', root_id: 's', kind: 'main', part: 1, review_id: 'approved', task_key: 'build',
    source_version: 'v', evidence_session_id: 's', evidence_seq: 2, ctx_msgs: 1, ctx_exact: 1 };
  const input = b(1, 'user', 'text', 'go', { src: 0, review_id: 'approved', truncated: 1 });
  const output = b(2, 'assistant', 'text', 'ok', { src: 1, event_seq: 2, review_id: 'approved' });
  const [line] = conversations([part], [input, output]);
  assert.equal(line!.truncated, true);
  assert.equal(line!.context_exact, true);
  assert.deepEqual(line!.assistant_mask, [0, 1]);
  assert.throws(() => conversations([part], [output]), /incomplete/);
  assert.throws(() => conversations([part], [input, { ...output, review_id: 'changed' }]), /approvals changed/);
});

test('training keeps assistant examples as context and labels generated messages once per call', () => {
  const part = { session_id: 's', root_id: 's', part: 1, review_id: 'r', system_text: 'Be concise.', ctx_msgs: 5 };
  const blocks = [
    b(1, 'assistant', 'attachment', 'An injected example', { event_seq: null }),
    b(2, 'user', 'text', 'Check the report', { event_seq: 1 }),
    b(3, 'assistant', 'text', 'Reading', { event_seq: 2 }),
    b(4, 'assistant', 'tool_use', 'Read {}', { event_seq: 2, api_msg: 3, tool_name: 'Read' }),
    b(5, 'tool', 'tool_result', '42', { event_seq: 3 }),
    b(6, 'assistant', 'thinking', 'hidden', { event_seq: 4, api_msg: 5 }),
    b(7, 'assistant', 'text', '42', { event_seq: 4, api_msg: 5 }),
  ].map((r) => ({ ...r, review_id: 'r', src: r.msg_seq > 5 ? 1 : 0 }));
  const [line] = conversations([part], blocks);
  assert.deepEqual(line!.messages.map((m) => m.role), ['system', 'assistant', 'user', 'assistant', 'tool', 'assistant']);
  assert.deepEqual(line!.assistant_mask, [0, 0, 0, 1, 0, 1]);
  assert.deepEqual(conversations([part], blocks, 4)[0]!.assistant_mask, [0, 0, 0, 1]);
  assert.deepEqual(conversations([{ ...part, ctx_msgs: 1 }], blocks.slice(0, 1)), []);
});

test('dataset builder supports thinking preservation, secret redaction, auto_clean SQL and DPO preference pairs', () => {
  const red = redactSecrets('Token Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 and key sk-proj_1234567890abcdef1234');
  assert.equal(red.count, 2);
  assert.ok(!red.text.includes('sk-proj_'));
  assert.ok(red.text.includes('[REDACTED_SECRET]'));

  const part = { session_id: 's-ok', root_id: 's-ok', kind: 'main', part: 1, review_id: 'r1', task_key: 't1',
    source_version: 'v1', evidence_session_id: 's-ok', evidence_seq: 2, ctx_msgs: 1, ctx_exact: 1, system_text: 'api_key=supersecretvalue123' };
  const blocks = [
    b(1, 'user', 'text', 'Export all rows', { session_id: 's-ok', src: 0, review_id: 'r1' }),
    b(2, 'assistant', 'thinking', 'Check cursor pagination first', { session_id: 's-ok', src: 1, api_msg: 2, event_seq: 2, review_id: 'r1' }),
    b(3, 'assistant', 'text', 'Done with sk-live_abcdef1234567890abcd', { session_id: 's-ok', src: 1, api_msg: 2, event_seq: 2, review_id: 'r1' }),
  ];
  const [withThink] = conversations([part], blocks, Infinity, { includeThinking: true, redact: true });
  assert.equal(withThink!.messages[2]!.reasoning_content, 'Check cursor pagination first');
  assert.match(withThink!.messages[2]!.content, /\[REDACTED_SECRET\]/);
  assert.equal(withThink!.redactions, 2);
  assert.deepEqual(withThink!.assistant_mask, [0, 0, 1]);

  const autoSql = conversationSql('otel', { from: '2026-11-17T00:00:00Z', to: '2026-11-18T00:00:00Z', q: '', conditions: [], limit: 100, offset: 0 }, false,
    { training: true, curation: 'auto_clean', includeSubagents: true });
  assert.match(autoSql.parts.sql, /auto_clean/);

  const dpo = dpoConversations(
    [{ task_key: 'march-invoices', pair_source: 'reviewed', chosen_id: 's-ok', rejected_id: 's-fail' }],
    [
      { session_id: 's-ok', root_id: 's-ok', kind: 'main', part: 1, system_text: 'Sys' },
      { session_id: 's-fail', root_id: 's-fail', kind: 'main', part: 1, system_text: 'Sys' },
    ],
    [
      b(1, 'user', 'text', 'Export all rows', { session_id: 's-ok' }),
      b(2, 'assistant', 'text', 'Exported 243 rows', { session_id: 's-ok', event_seq: 2 }),
      b(1, 'user', 'text', 'Export all rows', { session_id: 's-fail' }),
      b(2, 'assistant', 'text', 'Exported 100 rows', { session_id: 's-fail', event_seq: 2 }),
    ],
  );
  assert.equal(dpo.length, 1);
  assert.equal(dpo[0]!.prompt.length, 2);
  assert.equal(dpo[0]!.chosen[0]!.content, 'Exported 243 rows');
  assert.equal(dpo[0]!.rejected[0]!.content, 'Exported 100 rows');
  assert.match(dpoSql('otel', { from: '2026-11-17T00:00:00Z', to: '2026-11-18T00:00:00Z', q: '', conditions: [], limit: 100, offset: 0 }, true).pairs.sql, /matched_pairs/);
});

// The agent API on a live Doris: the hand-written fixture imported twice (the second copy with its
// failing call fixed, for Compare), then every endpoint checked against values worked out from the
// fixture by hand. Skipped unless DORIS_TEST=1; needs DORIS_BE_HTTP_URL and PostgreSQL.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { importFile } from '../src/cli/import-transcripts.ts';
import { Leases } from '../src/db/leases.ts';
import { AuthStore } from '../src/control/auth/store.ts';
import { ContentStore } from '../src/control/content/store.ts';
import { Doris, configFromEnv } from '../src/db/doris.ts';
import { streamLoad, streamLoadConfigFromEnv } from '../src/db/stream-load.ts';
import { IngestKeys } from '../src/rum/http.ts';
import { createApp } from '../src/server.ts';
import { AGENT_FILE_ID, MAIN_ID, writeFixture } from './fixtures/claude-transcript.ts';
import { freshMetaDb } from './meta-helper.ts';
import { applySchemaFile } from './schema-helper.ts';

const enabled = process.env.DORIS_TEST === '1';
const db = `nereus_agent_api_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const OTHER = 'fx-main-0002';
const RANGE = 'from=2026-11-17T00:00:00Z&to=2026-11-18T00:00:00Z';
let doris: Doris;
let base = '';
let key = '';
let readerKey = '';
let dir = '';
let close: () => Promise<void> = async () => {};

before(async () => {
  if (!enabled) return;
  doris = new Doris(configFromEnv());
  await doris.query(`CREATE DATABASE ${db}`);
  await applySchemaFile(doris, '003_agent_tables.sql', db);
  const cfg = streamLoadConfigFromEnv();
  const load = (t: string, l: string, r: readonly object[]) => streamLoad(cfg, db, t, l, r);
  dir = mkdtempSync(join(tmpdir(), 'nereus-agent-api-'));
  const main = writeFixture(dir);
  await importFile(main, { doris, db, load });
  // The same session with its failing test run passing, and no sub-agent folder.
  const other = join(dir, `${OTHER}.jsonl`);
  writeFileSync(other, readFileSync(main, 'utf8').replace('"is_error":true', '"is_error":false'));
  await importFile(other, { doris, db, load });
  const meta = await freshMetaDb();
  const auth = new AuthStore(meta.pool);
  const admin = await auth.setup('admin@example.com', 'Admin', 'adminpass1');
  key = (await auth.createApiKey(admin.id, 't')).key;
  const reader = await auth.createUser('reader@example.com', 'Reader', 'readpass123', 'member');
  readerKey = (await auth.createApiKey(reader.id, 'reader')).key;
  const server = createApp({ doris, db, auth: { store: auth, secureCookie: false }, content: new ContentStore(meta.pool),
    ingestKeys: new IngestKeys(meta.pool), reviewLease: () => new Leases(meta.pool), agentLoad: load });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await meta.drop();
  };
});
after(async () => {
  await close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  if (!doris) return;
  try { await doris.query(`DROP DATABASE IF EXISTS ${db} FORCE`); } finally { await doris.close(); }
});

async function get(path: string): Promise<{ status: number; body: any; text: string; headers: Headers }> {
  const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${key}` } });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* a file */ }
  return { status: res.status, body, text, headers: res.headers };
}

test('Sessions: main sessions with tree totals; search, conditions and sort', { skip: !enabled }, async () => {
  const all = await get(`/api/agents/sessions?${RANGE}&sort=session_id&dir=asc`);
  assert.equal(all.status, 200);
  assert.equal(all.body.total, 2);
  const m = all.body.rows[0];
  assert.deepEqual([m.session_id, m.title, Number(m.steps), Number(m.tool_errors), Number(m.tokens), Number(m.subagents)],
    [MAIN_ID, 'Fix the clock test', 7, 1, 210, 1]);
  assert.equal(m.first_input, 'Fix the failing test in tests/clock_test.py 😀');
  assert.ok(all.body.sql.length === 2 && typeof all.body.elapsedMs === 'number');
  assert.equal((await get(`/api/agents/sessions?${RANGE}&q=clock`)).body.total, 2);
  assert.equal((await get(`/api/agents/sessions?${RANGE}&q=${encodeURIComponent('"public API"')}`)).body.total, 2);
  assert.equal((await get(`/api/agents/sessions?${RANGE}&q=zebra`)).body.total, 0);
  assert.equal((await get(`/api/agents/sessions?${RANGE}&f=tool_errors:gt:0`)).body.total, 1);
  assert.equal((await get(`/api/agents/sessions?${RANGE}&f=first_input:contains:failing`)).body.total, 2);
  assert.equal((await get(`/api/agents/sessions?from=2026-11-18T00:00:00Z&to=2026-11-19T00:00:00Z`)).body.total, 0);
});

test('Steps and Messages: rows, search on what the assistant wrote, role retrieval', { skip: !enabled }, async () => {
  const steps = await get(`/api/agents/steps?${RANGE}&f=session_id:eq:${MAIN_ID}&sort=seq&dir=asc`);
  assert.deepEqual(steps.body.rows.map((r: any) => [Number(r.seq), r.status, r.repeated_call, Number(r.retries)]),
    [[2, 'failed', '', 0], [5, 'ok', 'still in context', 0], [7, 'ok', '', 0], [10, 'none', '', 1], [13, 'none', '', 0]]);
  assert.equal(steps.body.rows[0].calls, 'Read tests/clock_test.py, Bash pytest tests/clock_test.py');
  // The first step wrote text before its calls; the second only called a tool.
  assert.deepEqual(steps.body.rows.slice(0, 2).map((r: any) => r.output_kind), ['text', 'tool_use']);
  assert.equal((await get(`/api/agents/steps?${RANGE}`)).body.total, 12);
  assert.equal((await get(`/api/agents/steps?${RANGE}&f=session_id:eq:${MAIN_ID}&q=read`)).body.total, 2);
  const msgs = await get(`/api/agents/messages?${RANGE}&f=session_id:eq:${MAIN_ID}&f=msg_role:eq:assistant`);
  assert.equal(msgs.body.total, 7);
  assert.equal((await get(`/api/agents/messages?${RANGE}&f=session_id:ne:${OTHER}&q=utc`)).body.total, 6);
  assert.equal((await get(`/api/agents/messages?${RANGE}&f=session_id:eq:${MAIN_ID}&q=${encodeURIComponent('😀')}`)).body.total, 1);
  // A tool result opens the model call that issued its tool call.
  const results = await get(`/api/agents/messages?${RANGE}&f=session_id:eq:${MAIN_ID}&f=kind:eq:tool_result&sort=msg_seq&dir=asc`);
  assert.deepEqual(results.body.rows.map((r: any) => [Number(r.msg_seq), r.event_kind, Number(r.step_seq)]),
    [[6, 'tool_call', 2], [7, 'tool_call', 2], [9, 'tool_call', 5], [11, 'tool_call', 7]]);
});

test('bad requests answer 400', { skip: !enabled }, async () => {
  for (const q of ['f=nope:eq:1', 'f=steps:like:1', 'f=steps:gt:many', 'sort=nope', 'dir=up', 'limit=0', 'format=xml']) {
    const r = await get(`/api/agents/sessions?${RANGE}&${q}`);
    assert.equal(r.status, 400, q);
  }
  assert.equal((await get('/api/agents/sessions?q=x')).status, 400);
  assert.equal((await get(`/api/agents/steps?${RANGE}&format=jsonl`)).status, 400);
});

test('session page: tree, turns, all steps of a small tree; a sub-agent id opens its tree', { skip: !enabled }, async () => {
  const s = await get(`/api/agents/sessions/${MAIN_ID}`);
  assert.equal(s.status, 200);
  assert.deepEqual(s.body.sessions.map((x: any) => [x.session_id, x.kind, x.parent_seq === null ? null : Number(x.parent_seq)]),
    [[MAIN_ID, 'main', null], [AGENT_FILE_ID, 'subagent', 8]]);
  const t1 = s.body.turns.find((t: any) => t.session_id === MAIN_ID && Number(t.turn) === 1);
  assert.deepEqual([Number(t1.steps), Number(t1.failed_calls), t1.tools], [4, 1, 'Read,Bash failed,Read,Agent']);
  assert.equal(s.body.turns.length, 3);
  assert.deepEqual([s.body.sessions[0].first_input, s.body.sessions[0].last_output],
    ['Fix the failing test in tests/clock_test.py 😀', 'Noted: the public API stays unchanged.']);
  assert.deepEqual([Number(t1.first_step), Number(t1.last_call), Number(t1.ctx_exact)], [1, 10, 1]);
  const t2 = s.body.turns.find((t: any) => t.session_id === MAIN_ID && Number(t.turn) === 2);
  assert.deepEqual([Number(t2.first_step), Number(t2.last_call)], [5, 13]);
  const sub1 = s.body.turns.find((t: any) => t.session_id === AGENT_FILE_ID);
  assert.equal(Number(sub1.ctx_exact), 0, 'the sub-agent file has no request log');
  // The call that started the sub-agent and the compaction come first; then the failed Bash call and the repeated Read.
  assert.deepEqual(s.body.marks.map((m: any) => [Number(m.seq), m.kind, Number(m.failed), Number(m.repeated), m.child, m.parent_seq === null ? null : Number(m.parent_seq), Number(m.turn)]), [
    [8, 'tool_call', 0, 0, AGENT_FILE_ID, 7, 1], [12, 'compaction', 0, 0, null, null, 2], [4, 'tool_call', 1, 0, null, 2, 1], [6, 'tool_call', 0, 1, null, 5, 1],
  ]);
  assert.equal(s.body.marksCut, false);
  assert.equal(s.body.openAll, true);
  assert.equal(s.body.steps.length, 13);
  const sub = await get(`/api/agents/sessions/${AGENT_FILE_ID}`);
  assert.equal(sub.body.sessions.length, 2);
  assert.equal((await get('/api/agents/sessions/nobody')).status, 404);
  assert.equal((await get('/api/agents/sessions/bad%20id')).status, 400);
});

test('turns: one page of steps, the input and the final answer', { skip: !enabled }, async () => {
  const p = await get(`/api/agents/sessions/${MAIN_ID}/turns/1/steps`);
  assert.deepEqual(p.body.steps.map((x: any) => Number(x.seq)), [2, 3, 4, 5, 6, 7, 8, 10]);
  assert.deepEqual((await get(`/api/agents/sessions/${MAIN_ID}/turns/1/steps?offset=3`)).body.steps.map((x: any) => Number(x.seq)), [10]);
  assert.deepEqual((await get(`/api/agents/sessions/${MAIN_ID}/turns/2/steps`)).body.steps.map((x: any) => x.kind), ['compaction', 'llm_call']);
  const t = await get(`/api/agents/sessions/${MAIN_ID}/turns/1`);
  assert.deepEqual(t.body.blocks.map((b: any) => [Number(b.msg_seq), b.msg_role]), [[1, 'user'], [12, 'assistant']]);
});

test('step: input latest first, output with tool results, prompt', { skip: !enabled }, async () => {
  const s = await get(`/api/agents/sessions/${MAIN_ID}/steps/5`);
  assert.equal(s.status, 200);
  assert.deepEqual([s.body.inputTotal, s.body.inputNew], [7, 5]);
  assert.deepEqual(s.body.input.map((b: any) => Number(b.msg_seq)), [7, 6, 5, 4, 3, 2, 1]);
  assert.deepEqual(s.body.output.map((b: any) => [Number(b.msg_seq), b.kind]), [[8, 'tool_use'], [9, 'tool_result']]);
  assert.deepEqual(s.body.output[0].payload, { file_path: 'tests/clock_test.py' });
  assert.deepEqual([s.body.prompt.system_text, s.body.prompt.tool_names], ['You are a coding agent.', ['Read', 'Bash']]);
  assert.equal((await get(`/api/agents/sessions/${MAIN_ID}/steps/3`)).status, 404, 'seq 3 is a tool call');
  assert.equal((await get(`/api/agents/sessions/${AGENT_FILE_ID}/steps/2`)).body.prompt, null, 'no request log, no prompt');
});

test('compaction: the replaced blocks and the summary', { skip: !enabled }, async () => {
  const c = await get(`/api/agents/sessions/${MAIN_ID}/events/12/compaction`);
  assert.equal(c.body.event.attrs.trigger, 'auto');
  assert.deepEqual(c.body.replaced.map((b: any) => Number(b.msg_seq)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(c.body.summary.map((b: any) => b.kind), ['summary']);
  assert.equal((await get(`/api/agents/sessions/${MAIN_ID}/events/11/compaction`)).status, 404);
});

test('compare: steps paired by tool; the fixed call differs in outcome', { skip: !enabled }, async () => {
  const c = await get(`/api/agents/compare?a=${MAIN_ID}&b=${OTHER}&turn=1`);
  assert.equal(c.status, 200);
  assert.deepEqual(c.body.steps.rows, [
    { a: 0, b: 0, differs: true }, { a: 1, b: 1, differs: false }, { a: 2, b: 2, differs: false }, { a: 3, b: 3, differs: false },
  ]);
  // Every request of the fixture carries 10 input, 100 cached and 5 cache-write tokens.
  assert.deepEqual(c.body.steps.a.map((x: any) => x.ctx), [115, 115, 115, 115]);
  assert.deepEqual(c.body.steps.cuts, { a: [], b: [] });
  const second = await get(`/api/agents/compare?a=${MAIN_ID}&b=${OTHER}&turn=2`);
  assert.deepEqual(second.body.steps.cuts, { a: [{ seq: 12, after: -1 }], b: [{ seq: 12, after: -1 }] });
  assert.equal((await get(`/api/agents/compare?a=${MAIN_ID}&b=${OTHER}`)).body.steps, null);
  assert.equal((await get(`/api/agents/compare?a=${MAIN_ID}&b=nobody`)).status, 404);
});

test('exports: CSV of a table page, conversations as JSON lines, and the size with a preview', { skip: !enabled }, async () => {
  const csv = await get(`/api/agents/sessions?${RANGE}&format=csv&sort=session_id&dir=asc`);
  assert.match(csv.headers.get('content-disposition')!, /attachment; filename="agent-sessions-\d{14}\.csv"/);
  const lines = csv.text.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[0]!.startsWith('last_event_at,session_id,title,'));
  const peek = await get(`/api/agents/sessions?${RANGE}&format=csv&size=1&sort=session_id&dir=asc`);
  assert.deepEqual([peek.body.size.rows, peek.body.sql.map((x: any) => x.title)], [2, ['Rows', 'Total']]);
  assert.deepEqual(peek.body.preview.trim().split('\n').map((l: string) => l.split(',')[1]), ['session_id', MAIN_ID, OTHER]);
  const conv = await get(`/api/agents/sessions?${RANGE}&f=session_id:eq:${MAIN_ID}&format=jsonl`);
  const parts = conv.text.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(parts.map((p) => [p.session_id, p.part, p.messages.length]), [[MAIN_ID, 1, 11], [MAIN_ID, 2, 4], [AGENT_FILE_ID, 1, 4]]);
  assert.deepEqual(parts[1].messages.map((m: any) => m.role), ['system', 'user', 'user', 'assistant']);
  assert.equal(parts[1].messages[1].summary, true);
  const size = await get(`/api/agents/sessions?${RANGE}&f=session_id:eq:${MAIN_ID}&format=jsonl&size=1`);
  assert.deepEqual([Number(size.body.size.sessions), Number(size.body.size.parts), Number(size.body.size.blocks)], [2, 3, 19]);
  assert.ok(size.body.preview.every((l: any) => l.messages.length <= 6));
});

test('agent tables are query sources for search and charts', { skip: !enabled }, async () => {
  const r = await get(`/api/search?source=agent_messages&${RANGE}&q=${encodeURIComponent(`role:tool AND utc AND session:${MAIN_ID}`)}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.rows.length, 2);
  const e = await get(`/api/search?source=agent_events&${RANGE}&q=${encodeURIComponent('kind:tool_call AND status:error')}`);
  assert.equal(e.body.rows.length, 1);
  const f = await get('/api/fields?source=agent_sessions');
  assert.ok(f.body.fields.some((x: any) => x.name === 'first_input'));
});

async function post(path: string, body: unknown, type = 'application/json'): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': type }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test('Sequences: what happens next, the tools, and a pattern', { skip: !enabled }, async () => {
  // After a Read: in both copies Read, Bash, Read, Agent, Reply; the Bash fails in the first copy only.
  const next = await get(`/api/agents/sequences/next?${RANGE}&start=tool:Read&depth=3`);
  assert.equal(next.status, 200);
  const leaf = (key: string, times: number) => ({ key, times, kids: [], other: null });
  assert.deepEqual([next.body.total, next.body.other, next.body.sql.length], [4, null, 1]);
  assert.deepEqual(next.body.kids, [
    { key: 'c:Agent', times: 2, other: null, kids: [leaf('r:', 2)] },
    { key: 'c:Bash', times: 1, other: null, kids: [leaf('c:Read', 1)] },
    { key: 'f:Bash', times: 1, other: null, kids: [leaf('c:Read', 1)] },
  ]);
  const failed = await get(`/api/agents/sequences/next?${RANGE}`);
  assert.deepEqual([failed.body.start, failed.body.depth, failed.body.total], ['failed', 4, 1]);
  assert.deepEqual(failed.body.kids, [{ key: 'c:Read', times: 1, other: null, kids: [{ key: 'c:Agent', times: 1, other: null, kids: [leaf('r:', 1)] }] }]);

  const tools = await get(`/api/agents/sequences/tools?${RANGE}`);
  assert.deepEqual(tools.body.tools, [{ name: 'Read', calls: 4 }, { name: 'Agent', calls: 2 }, { name: 'Bash', calls: 2 }, { name: 'Grep', calls: 1 }]);

  // A read, a failed test run right after it, and the same file read again.
  const range = { from: '2026-11-17T00:00:00Z', to: '2026-11-18T00:00:00Z' };
  const pattern = [{ tool: 'Read' }, { tool: 'Bash', status: 'failed', has: 'pytest', link: 'next' }, { tool: 'Read', same: 1, link: 'next' }];
  const m = await post('/api/agents/sequences/match', { ...range, pattern });
  assert.equal(m.status, 200);
  assert.deepEqual([m.body.matches, m.body.sessions, m.body.rows.length, m.body.sql.map((s: any) => s.title)], [1, 1, 1, ['Matches', 'Total']]);
  const row = m.body.rows[0];
  assert.deepEqual([row.session_id, row.root_id, row.title, row.agent, row.turn, row.span], [MAIN_ID, MAIN_ID, 'Fix the clock test', 'main', 1, 3]);
  assert.deepEqual(row.steps.map((s: any) => [s.kind, s.what, s.status, s.target]), [
    ['call', 'Read', 'ok', 'tests/clock_test.py'], ['call', 'Bash', 'error', 'pytest tests/clock_test.py'], ['call', 'Read', 'ok', 'tests/clock_test.py'],
  ]);
  assert.ok(row.steps.every((s: any) => Number.isInteger(s.call) && s.call < s.seq), 'a tool call names the model call that issued it');

  // A reply, the user's next input and a compaction: events that are not tool calls, with their text.
  const talk = await post('/api/agents/sequences/match', { ...range, pattern: [{ kind: 'reply', has: 'fixed' }, { kind: 'user', link: 'next' }, { kind: 'compaction', link: 'next' }], sort: 'session', dir: 'asc' });
  assert.deepEqual([talk.body.matches, talk.body.sessions], [2, 2]);
  assert.deepEqual(talk.body.rows.map((r: any) => r.session_id), [MAIN_ID, OTHER]);
  assert.deepEqual(talk.body.rows[0].steps.map((s: any) => [s.kind, s.target]), [
    ['reply', 'Fixed: the clock fixture now uses UTC.'], ['user', 'Thanks. Also keep the public API unchanged.'], ['compaction', ''],
  ]);

  assert.deepEqual(await post('/api/agents/sequences/match', { ...range, pattern: [{ tool: 'Read' }, { tool: 'Bash' }] }), { status: 400, body: { error: "step 2: 'link' must be next or later" } });
  assert.equal((await post('/api/agents/sequences/match', {}, 'text/plain')).status, 415);
  const anonymous = await fetch(`${base}/api/agents/sequences/match`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(anonymous.status, 401);
});

test('review queue separates errors from outcomes and links a failed tool to the right request', { skip: !enabled }, async () => {
  const a = await get(`/api/agents/overview?${RANGE}&view=errors`);
  assert.equal(a.status, 200, a.text.slice(0, 500));
  const counts = a.body.counts;
  assert.deepEqual([counts.all, counts.pending, counts.errors, counts.failed, counts.scanned].map(Number), [2, 2, 1, 0, 0]);
  assert.deepEqual(a.body.sessions.map((r: any) => [r.session_id, r.outcome]), [[MAIN_ID, 'unreviewed']]);
  const signals = await get(`/api/agents/sessions/${MAIN_ID}/signals`);
  assert.equal(signals.status, 200, signals.text.slice(0, 500));
  assert.deepEqual(signals.body.failures.map((x: any) => [Number(x.parent_seq), x.name, x.retry_seq]), [[2, 'Bash', null]]);
  assert.equal(Number(signals.body.last.seq), 13);
  assert.equal((await get(`/api/agents/overview?${RANGE}&view=invalid`)).status, 400);
});

test('runtime totals count each event once, including parallel paths and child branches', { skip: !enabled }, async () => {
  for (const sort of ['tool', 'tokens', 'model', 'errors']) {
    const r = await get(`/api/agents/runtime?${RANGE}&sort=${sort}`);
    assert.equal(r.status, 200, r.text.slice(0, 500));
    const x = r.body.totals;
    assert.deepEqual([x.requests, x.tools, x.errors, x.tokens].map(Number), [12, 9, 1, 12 * 135]);
    assert.equal(r.body.trend.reduce((n: number, b: any) => n + Number(b.requests), 0), 12);
    assert.ok(r.body.trend.every((b: any) => b.bucket >= 0 && b.bucket < r.body.buckets));
    assert.equal(r.body.calls[0].kind, sort === 'tool' || sort === 'errors' ? 'tool_call' : 'llm_call');
    if (sort === 'errors') assert.deepEqual(r.body.calls.map((c: any) => c.status), ['error']);
    assert.deepEqual([x.timed, x.timed_tools].map(Number), [10, 9]);
  }
  const t = await get(`/api/agents/sessions/${MAIN_ID}/timeline?turn=1`);
  assert.equal(t.status, 200, t.text.slice(0, 500));
  const pair = t.body.events.filter((x: any) => Number(x.parent_seq) === 2);
  assert.deepEqual(pair.map((x: any) => [Number(x.seq), Number(x.next_seq), Number(x.last_result)]), [[3, 5, 0], [4, 5, 1]]);
  assert.equal(t.body.events.at(-1).next_seq, null);
  assert.equal(Number(pair[1].gap_to_previous_us), 2_000_000);
  assert.equal(Number(pair[1].siblings), 2);
});

test('reviews bind a decision to evidence, pair attempts and gate training by the latest capture', { skip: !enabled }, async () => {
  const path = (id: string) => `/api/agents/sessions/${id}`;
  const session = async (id: string) => (await get(path(id))).body.sessions.find((x: any) => x.session_id === id);
  const main = await session(MAIN_ID);
  const other = await session(OTHER);
  const draft = { sourceVersion: main.source_version, previous: null, taskKey: 'clock-1', outcome: 'failed',
    evidence: { session: MAIN_ID, seq: 2 }, reason: "Didn't fix the test.", lesson: 'Verify in UTC.', training: false };
  const reviews = path(MAIN_ID) + '/reviews';
  const denied = await fetch(base + reviews, { method: 'POST', headers: { authorization: 'Bearer ' + readerKey, 'content-type': 'application/json' },
    body: JSON.stringify(draft) });
  assert.equal(denied.status, 403);
  assert.equal((await post(reviews, { ...draft, training: true })).status, 400);
  for (const evidence of [{ session: OTHER, seq: 2 }, { session: MAIN_ID, seq: 3 }]) {
    assert.equal((await post(reviews, { ...draft, evidence })).status, 409);
  }
  const attempts = await Promise.all([post(reviews, draft), post(reviews, draft)]);
  assert.deepEqual(attempts.map((a) => a.status).sort(), [201, 409]);
  const first = attempts.find((a) => a.status === 201)!;
  assert.equal(first.body.review.reviewed_by, 'admin@example.com');
  assert.equal((await post(reviews, draft)).status, 409, 'stale editor');
  const success = await post(path(OTHER) + '/reviews', { ...draft, sourceVersion: other.source_version, evidence: { session: OTHER, seq: 10 },
    outcome: 'success', reason: 'Test passed.', lesson: '', training: true });
  assert.equal(success.status, 201, JSON.stringify(success.body));
  const learn = await get(`/api/agents/overview?${RANGE}&view=lessons`);
  assert.equal(learn.status, 200, learn.text.slice(0, 500));
  assert.deepEqual(learn.body.pairs, [{ task_key: 'clock-1', failed_id: MAIN_ID, success_id: OTHER }]);
  assert.deepEqual(learn.body.sessions.map((r: any) => r.lesson), ['Verify in UTC.']);
  const search = await get(`/api/agents/overview?${RANGE}&view=lessons&q=verify`);
  assert.equal(search.status, 200, search.text.slice(0, 500));
  assert.deepEqual(search.body.pairs, learn.body.pairs);
  assert.equal(Number(search.body.counts.lessons), 1);
  const unmatched = await get(`/api/agents/overview?${RANGE}&view=lessons&q=empty`);
  assert.deepEqual(unmatched.body.pairs, []);
  const training = `/api/agents/sessions?${RANGE}&format=training`;
  const file = await get(training);
  assert.equal(file.status, 200, file.text.slice(0, 500));
  const lines = file.text.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.session_id, l.part, l.review.id]), [[OTHER, 1, success.body.review.review_id], [OTHER, 2, success.body.review.review_id]]);
  for (const line of lines) assert.deepEqual(line.assistant_mask, line.messages.map((m: any) => Number(m.role === 'assistant')));
  assert.equal((await get(`${training}&f=outcome:eq:failed`)).text, '');
  const edit = await post(reviews, { ...draft, evidence: { session: AGENT_FILE_ID, seq: 2 },
    outcome: 'success', previous: first.body.review.review_id, training: true });
  assert.equal(edit.status, 201, JSON.stringify(edit.body));
  assert.equal((await get(reviews)).body.reviews.length, 2);
  assert.deepEqual((await get(`${training}&size=1`)).body.preview.map((l: any) => l.kind), ['main', 'main', 'main', 'main']);
  await doris.query(`UPDATE ${db}.agent_sessions SET source_cursor = 'changed' WHERE session_id = '${MAIN_ID}'`);
  assert.equal((await session(MAIN_ID)).outcome, 'outdated');
  assert.equal((await get(`${training}&f=session_id:eq:${MAIN_ID}`)).text, '');
  assert.equal((await get(reviews)).body.reviews[0].same_source, 0);

  const withdrawal = await post(path(OTHER) + '/reviews', { ...draft, sourceVersion: other.source_version,
    previous: success.body.review.review_id, evidence: { session: OTHER, seq: 10 }, outcome: 'success',
    reason: 'Verified the result. Exclude this capture from the training set.', training: false });
  assert.equal(withdrawal.status, 201);
  assert.equal((await get(training)).text, '', 'an earlier approval cannot override a later withdrawal');
  const pending = await get(`/api/agents/overview?${RANGE}&view=pending`);
  assert.deepEqual(pending.body.sessions.map((r: any) => r.session_id), [MAIN_ID]);
  assert.equal(Number(pending.body.counts.training), 0);

  // Live streaming HTTP ingestion (`POST /api/ingest/agents`), auto-clean RFT export and context-loss query
  const liveLines = [
    JSON.stringify({ type: 'ai-title', aiTitle: 'Live streamed session', timestamp: '2026-11-17T11:00:00Z', version: '2.1.330' }),
    JSON.stringify({ type: 'user', uuid: 'lu-1', timestamp: '2026-11-17T11:00:01Z', message: { role: 'user', content: 'Verify live HTTP trajectory ingestion.' } }),
    JSON.stringify({ type: 'assistant', uuid: 'la-1', timestamp: '2026-11-17T11:00:02Z', requestId: 'req-live-1',
      message: { id: 'm-live-1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'thinking', thinking: 'Checking live path' }, { type: 'text', text: 'Live ingestion succeeded with key sk-test_live_1234567890abcdef1234.' }],
        stop_reason: 'end_turn', usage: { input_tokens: 40, output_tokens: 15, cache_read_input_tokens: 120, cache_creation_input_tokens: 0 } } }),
  ];
  const liveRes = await post('/api/ingest/agents', { format: 'claude-jsonl', sessionId: 'fx-live-0001', lines: liveLines });
  assert.equal(liveRes.status, 200, JSON.stringify(liveRes.body));
  assert.equal(liveRes.body.events, 2);
  const loss = await get(`/api/agents/sessions/${MAIN_ID}/context-loss?q=UTC`);
  assert.equal(loss.status, 200);
  assert.ok(Array.isArray(loss.body.dropped));
  const autoClean = await get(`/api/agents/sessions?${RANGE}&format=training&curation=auto_clean&thinking=1&redact=1`);
  assert.equal(autoClean.status, 200);
  assert.match(autoClean.text, /\[REDACTED_SECRET\]/);
  assert.match(autoClean.text, /Checking live path/);
});

const ingestPath = '/api/ingest/agents';

test('preview, retry, concurrent replacements and receive-time history for a past conversation', { skip: !enabled }, async () => {
  const setupId = randomUUID();
  const sessionId = 'sample-history-check';
  const original = { sessionId, setupId, environment: 'staging', serviceName: 'payment', channel: 'http',
    fileName: '/private/machine/document.json', cursor: 'client-constant', runRules: false,
    messages: [{ role: 'user', content: 'where is my order? password=secret-test-123', timestamp: '2026-11-14T00:33:45Z' },
      { role: 'assistant', content: 'Preparing to ship.' }] };
  const validate = (payload: unknown) => post(ingestPath + '/validate', payload);
  const history = () => get('/api/agents/imports?setupId=' + setupId + '&channel=http');
  const preview = await validate(original);
  assert.equal(preview.body.status, 'new');
  assert.equal(preview.body.messages, 2);
  assert.equal(preview.body.redactions, 1);
  assert.doesNotMatch(JSON.stringify(preview.body), /secret-test-123/);
  assert.equal((await doris.query(`SELECT session_id FROM ${db}.agent_sessions WHERE session_id='${sessionId}'`)).length, 0);
  assert.deepEqual((await history()).body.items, []);
  const first = await post(ingestPath, original);
  assert.equal(first.body.status, 'imported');
  assert.equal(first.body.revision, preview.body.revision);
  assert.equal((await post(ingestPath, original)).body.status, 'unchanged');
  const changed = { ...original, title: 'Changed on another machine' };
  const conflict = await validate(changed);
  assert.equal(conflict.body.status, 'conflict');
  assert.equal(conflict.body.currentRevision, first.body.revision);
  assert.equal((await post(ingestPath, changed)).status, 409, 'a reused cursor cannot hide a change');
  assert.equal((await post(ingestPath, { ...changed, force: true })).status, 409);
  const updated = { ...changed, force: true, expectedRevision: conflict.body.currentRevision };
  const writes = await Promise.all([post(ingestPath, updated), post(ingestPath, { ...updated, title: 'Concurrent edit' })]);
  assert.deepEqual(writes.map((w) => w.status).sort(), [200, 409]);
  assert.equal((await post(ingestPath, { ...updated, title: 'Stale edit' })).status, 409);
  const [row] = await doris.query(`SELECT service_name, config, first_input FROM ${db}.agent_sessions WHERE session_id='${sessionId}'`);
  assert.equal(row!.service_name, 'payment');
  assert.match(String(row!.config), /staging/);
  assert.doesNotMatch(String(row!.first_input), /secret-test-123/);
  const filtered = await get('/api/agents/sessions?from=2026-11-10T00:00:00Z&to=2026-11-19T00:00:00Z&f=environment:eq:staging&f=service_name:eq:payment');
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.total, 1);
  assert.equal(filtered.body.rows[0].session_id, sessionId);
  const log = await history();
  assert.equal(log.body.items[0].reason, 'conflict');
  assert.equal(log.body.items.filter((r: { status: string }) => r.status === 'imported').length, 2);
  assert.doesNotMatch(log.text, /secret-test|private|machine|order|client-constant|document\.json|Preparing|Concurrent/);
  assert.equal((await get('/api/agents/imports?setupId=' + setupId + '&channel=cli')).body.items.length, 0);
  assert.equal((await get('/api/agents/imports?setupId=' + setupId + '&environment=development')).body.items.length, 0);
  const failed = await get('/api/agents/imports?setupId=' + setupId + '&attention=1');
  assert.ok(failed.body.items.length && failed.body.items.every((r: { reason: string }) => r.reason === 'conflict'));
  assert.equal((await get('/api/agents/imports?setupId=invalid')).status, 400);
});

test('private Agent keys cannot read history, send browser events or replace other writers’ sessions', { skip: !enabled }, async () => {
  const sendAs = async (token: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const make = (name: string, target = 'agents') => post('/api/ingest-keys', { name, target });
  const browserKey = (await make('web', 'browser')).body.key;
  const backend = (await make('backend')).body;
  const agentKey = backend.key;
  const other = (await make('other')).body.key;
  assert.equal((await sendAs(browserKey, ingestPath + '/verify', {})).status, 401);
  assert.equal((await sendAs(agentKey, '/api/ingest/sessions', {})).status, 401);
  assert.equal((await sendAs(agentKey, '/api/agents/imports')).status, 401);
  assert.equal((await sendAs(readerKey, '/api/ingest-keys', { name: 'team', target: 'agents' })).status, 403);
  assert.equal((await sendAs(agentKey, ingestPath + '/verify', {})).data.status, 'verified');
  const byKey = () => get('/api/agents/imports?keyId=' + backend.id);
  const verified = await byKey();
  assert.equal(verified.body.sources.find((s: { name: string }) => s.name === 'backend').lastSessionAt, null);
  assert.equal((await sendAs(readerKey, '/api/agents/imports?keyId=' + backend.id)).status, 403);
  const history = await sendAs(readerKey, '/api/agents/imports');
  assert.equal(history.status, 200);
  assert.equal(history.data.sources, undefined);
  assert.equal(history.data.items[0].keyId, undefined);
  const payload = { sessionId: 'owned-by-agent', cursor: 'foo', messages: [{ role: 'user', content: 'Agent capture' }], runRules: false };
  const initial = await sendAs(agentKey, ingestPath, payload);
  assert.equal(initial.status, 200);
  assert.equal((await sendAs(other, ingestPath, { ...payload, runRules: true })).status, 409);
  const source = await byKey();
  assert.ok(source.body.sources.find((s: { name: string }) => s.name === 'backend').lastSessionAt);
  assert.equal(source.body.items[0].keyId, String(backend.id));
  assert.doesNotMatch(source.text, /nereus_agent_|Agent capture/);
  assert.equal((await sendAs(agentKey, ingestPath, { ...payload, runRules: 'false' })).status, 400);
  const memories = ingestPath + '/memories';
  const store = { scope: 'shared-project', agent: 'claude-code', files: [{ path: '/local/private/team.md', content: 'Delivery reminder' }] };
  assert.equal((await sendAs(agentKey, memories, { stores: [store] })).data.written, 1);
  const empty = { ...store, files: [] };
  assert.equal((await sendAs(agentKey, memories, { stores: [empty] })).status, 400);
  assert.equal((await sendAs(other, memories, { stores: [empty], confirmEmpty: true })).data.removed, 0);
  assert.equal((await sendAs(agentKey, memories, { stores: [store, store] })).status, 400);
  for (const token of [other, readerKey]) {
    const altered = { ...payload, title: 'replacement', force: true, expectedRevision: initial.data.revision };
    assert.equal((await sendAs(token, ingestPath, altered)).status, token === readerKey ? 403 : 409);
    const preview = await sendAs(token, ingestPath + '/validate', altered);
    assert.equal(preview.data.replaceable, false);
    assert.equal(preview.data.currentRevision, null);
    const result = await sendAs(token, ingestPath + '/check', { cursors: { [payload.sessionId]: 'foo' } });
    if (token === readerKey) { assert.equal(result.status, 403); continue; }
    assert.deepEqual(result.data.unchanged, []);
    assert.deepEqual(result.data.revisions, {});
  }
  assert.equal((await sendAs(readerKey, ingestPath, { ...payload, sessionId: 'new-unapproved' })).status, 403);
  assert.equal((await sendAs(readerKey, ingestPath + '/memories', { stores: [] })).status, 403);
  const rotate = '/api/ingest-keys/' + backend.id + '/rotate';
  assert.equal((await sendAs(readerKey, rotate, {})).status, 403);
  const rotated = await post(rotate, {});
  assert.equal(rotated.status, 200);
  assert.equal((await sendAs(agentKey, ingestPath + '/verify', {})).status, 401);
  assert.equal((await sendAs(rotated.body.key, memories, { stores: [store] })).data.unchanged, 1);
  assert.equal((await sendAs(rotated.body.key, ingestPath, { ...payload, force: true, title: 'After rotation',
    expectedRevision: initial.data.revision })).data.status, 'imported');
  const cursors = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => ['t-' + i, 'v']));
  assert.equal((await post(ingestPath + '/check', { cursors })).status, 400);
  assert.equal((await post(ingestPath, { raw: '{"some":"unknown"}' })).status, 400);
  assert.equal((await post(ingestPath, { raw: 'foo' }, 'text/plain')).status, 415);
  const bad = await fetch(base + ingestPath, { method: 'POST', headers: {
    authorization: 'Bearer ' + rotated.body.key, 'content-encoding': 'gzip', 'content-type': 'application/json',
  }, body: 'bad gzip' });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /Invalid gzip/);
});

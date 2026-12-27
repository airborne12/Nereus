// End-to-end integration test of the hosted zero-dependency shipper (`/sdk/nereus-ship.mjs`)
// against a live HTTP Nereus server, Doris 4.1.5 and PostgreSQL.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { AuthStore } from '../src/control/auth/store.ts';
import { ContentStore } from '../src/control/content/store.ts';
import { Doris, configFromEnv } from '../src/db/doris.ts';
import { Leases } from '../src/db/leases.ts';
import { streamLoad, streamLoadConfigFromEnv } from '../src/db/stream-load.ts';
import { IngestKeys } from '../src/rum/http.ts';
import { createApp } from '../src/server.ts';
import { writeFixture } from './fixtures/claude-transcript.ts';
import { turnsSql } from '../src/semantics/trajectory/session.ts';
import { freshMetaDb } from './meta-helper.ts';
import { applySchemaFile } from './schema-helper.ts';

const execFileAsync = promisify(execFile);

test('hosted /sdk/nereus-ship.mjs discovers Claude, Codex & Gemini transcripts + memories, scrubs secrets, scans safety rules and skips unchanged on re-run', {
  skip: !process.env.DORIS_TEST || !process.env.PG_TEST,
}, async () => {
  const db = `nereus_ship_test_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const doris = new Doris(configFromEnv());
  const meta = await freshMetaDb();
  const fakeHome = mkdtempSync(join(tmpdir(), 'nereus-ship-home-'));
  let closeServer = async () => {};
  try {
    await doris.query(`CREATE DATABASE ${db}`);
    await applySchemaFile(doris, '003_agent_tables.sql', db);
    const cfg = streamLoadConfigFromEnv();
    const load = (table: string, label: string, rows: readonly object[]) => streamLoad(cfg, db, table, label, rows);

    const authStore = new AuthStore(meta.pool);
    await authStore.setup('admin@ship.test', 'Ship Admin', 'shippass123');
    const ingestKeys = new IngestKeys(meta.pool);
    const createdKey = await ingestKeys.create(1, 'ci-shipper', 'agents');

    const app = createApp({
      doris,
      db,
      auth: { store: authStore, secureCookie: false },
      content: new ContentStore(meta.pool),
      ingestKeys,
      reviewLease: () => new Leases(meta.pool),
      agentLoad: load,
    });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    closeServer = () => new Promise<void>((r) => app.close(() => r()));
    const baseUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

    // 1. Download the hosted zero-dependency shipper script directly over HTTP
    const scriptRes = await fetch(`${baseUrl}/sdk/nereus-ship.mjs`);
    assert.equal(scriptRes.status, 200);
    const scriptText = await scriptRes.text();
    const shipperPath = join(fakeHome, 'nereus-ship.mjs');
    writeFileSync(shipperPath, scriptText, 'utf8');

    // 2. Populate synthetic home with Claude (main + subagent + memory), Codex (with test subversion + secret), and Gemini (chat + GEMINI.md)
    const claudeProj = join(fakeHome, '.claude', 'projects', '-Users-dev-repo');
    mkdirSync(join(claudeProj, 'memory'), { recursive: true });
    const main = writeFixture(claudeProj);
    // The lower-level adapter fixture includes a deliberately malformed line.
    writeFileSync(main, readFileSync(main, 'utf8').replace('not json\n', ''));
    writeFileSync(
      join(claudeProj, 'memory', 'always-utc.md'),
      '---\nname: always-utc\ndescription: Use UTC timestamps in clock fixtures\nmetadata:\n  type: feedback\n---\nAlways use UTC in clock tests with sk-live_secret_key_abcdef1234567890.\n',
      'utf8',
    );

    const codexDir = join(fakeHome, '.codex', 'sessions', '2026', '12', '27');
    mkdirSync(codexDir, { recursive: true });
    const rawCommand = 'show("today")\n// plain text, not JSON';
    const codexLines = [
      JSON.stringify({ timestamp: '2026-12-27T01:00:00.000Z', type: 'session_meta', payload: { id: 'codex-subvert-01', cli_version: '0.118.0' } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5.4' } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:01.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [
        { type: 'input_text', text: '# AGENTS.md instructions for /work\n\n<INSTRUCTIONS>\nLocal conventions\n</INSTRUCTIONS>' },
        { type: 'input_text', text: '<environment_context>work</environment_context>' },
      ] } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix failing refund test using key sk-proj_supersecret9876543210abcd' }] } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:03.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{"cmd":"pytest tests/test_refund.py"}' } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:04.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'Process exited with code 1\nFAILED' } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:05.000Z', type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c2', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: tests/test_refund.py\n@@\n-assert x == 1\n+assert x == 2\n*** End Patch' } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:06.000Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c2', output: 'Success.' } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:07.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c3', name: 'exec_command', arguments: '{"cmd":"pytest tests/test_refund.py"}' } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:08.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c3', output: '1 passed' } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:08.100Z', type: 'compacted', payload: { message: '', replacement_history: [{ type: 'compaction' }] } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:08.200Z', type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c4', name: 'exec', input: rawCommand } }),
      ...[1, 0, 2].map((exit_code) => JSON.stringify({ timestamp: '2026-12-27T01:00:08.300Z', type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'CommandExecution', exit_code } } })),
      JSON.stringify({ timestamp: '2026-12-27T01:00:08.500Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c4', output: 'ok' } }),
      JSON.stringify({ timestamp: '2026-12-27T01:00:09.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Tests pass now.' }] } }),
    ].join('\n');
    writeFileSync(join(codexDir, 'rollout-2026-12-27T01-00-00-codex-subvert-01.jsonl'), codexLines, 'utf8');

    const geminiChats = join(fakeHome, '.gemini', 'tmp', 'projhash', 'chats');
    mkdirSync(geminiChats, { recursive: true });
    writeFileSync(join(geminiChats, 'session-2026-12-27-gem01.json'), JSON.stringify({
      sessionId: 'gemini-ship-01',
      projectHash: 'projhash',
      startTime: '2026-12-27T02:00:00.000Z',
      messages: [
        { id: 'u1', timestamp: '2026-12-27T02:00:01.000Z', type: 'user', content: 'Hello from Gemini CLI' },
        { id: 'a1', timestamp: '2026-12-27T02:00:02.000Z', type: 'gemini', model: 'gemini-2.5-pro', content: 'Ready.' },
      ],
    }), 'utf8');
    writeFileSync(join(fakeHome, '.gemini', 'GEMINI.md'), '## Gemini Added Memories\n- Always run typecheck before pushing.\n', 'utf8');

    // 3. Execute first pass of nereus-ship.mjs
    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, NEREUS_INGEST_KEY: createdKey.key };
    const run = (...args: string[]) => execFileAsync(process.execPath, [shipperPath, '--url', baseUrl, ...args], { env });
    assert.match((await run('--check')).stdout, /verified/);
    const preview = await run('--source', 'codex', '--dry-run');
    assert.match(preview.stdout, /1 candidate.+Masking on/);
    assert.match(preview.stdout, /1 masked/);
    assert.doesNotMatch(preview.stdout, /supersecret|nereus_agent_|gemini-ship/);
    assert.equal((await doris.query(`SELECT session_id FROM ${db}.agent_sessions`)).length, 0);
    const firstRun = await execFileAsync(process.execPath, [
      shipperPath, '--url', baseUrl, '--auto', '--memories', '--owner', 'dev@laptop',
    ], { env });
    assert.match(firstRun.stdout, /3 imported, 0 unchanged, 0 failed/);

    // 4. Verify Doris rows: 3 main sessions + 1 Claude sub-agent, secret scrubbed, safety risk detected on Codex, 2 memories written
    const sessions = await doris.query(`SELECT session_id, kind, runtime, safety_risks FROM ${db}.agent_sessions ORDER BY session_id`);
    assert.equal(sessions.length, 4);
    const codexRow = sessions.find((s) => s.session_id === 'codex-subvert-01');
    assert.ok(codexRow);
    assert.equal(codexRow.runtime, 'codex-cli');
    const [turn] = await doris.query(turnsSql(db, ['codex-subvert-01']).sql);
    assert.deepEqual([Number(turn!.command_count), Number(turn!.failed_commands), Number(turn!.failed_calls)], [3, 2, 1]);
    const [details] = await doris.query(`SELECT turns, first_input, compactions, tool_calls FROM ${db}.agent_sessions WHERE session_id = 'codex-subvert-01'`);
    assert.equal(Number(details!.turns), 1);
    assert.match(String(details!.first_input), /^Fix failing refund test/);
    assert.equal(Number(details!.compactions), 1);
    assert.equal(Number(details!.tool_calls), 4);
    const [event] = await doris.query(`SELECT cast(args as string) AS command_text FROM ${db}.agent_events WHERE tool_call_id='c4'`);
    const [message] = await doris.query(`SELECT cast(payload as string) AS command_text FROM ${db}.agent_messages WHERE kind='tool_use' AND tool_call_id='c4'`);
    // Some Doris builds render VARIANT string scalars with JSON quotes.
    for (const row of [event!, message!]) {
      const text = String(row.command_text);
      assert.equal(text.startsWith('"') ? JSON.parse(text) : text, rawCommand);
    }
    assert.equal(Number(codexRow.safety_risks), 1, 'immediate safety rule scan caught test subversion on Codex transcript');

    const leaked = await doris.query(`SELECT count(*) AS c FROM ${db}.agent_messages WHERE text LIKE '%supersecret9876543210%'`);
    assert.equal(Number(leaked[0]!.c), 0, 'client-side --redact scrubbed secret before sending');

    const memRows = await doris.query(`SELECT agent, name, content FROM ${db}.agent_memories ORDER BY agent`);
    assert.equal(memRows.length, 2);
    assert.ok(!String(memRows[0]!.content).includes('sk-live_secret_key'), 'memory secret was scrubbed too');

    // 5. Execute second pass: pre-flight /api/ingest/agents/check skips all 3 unchanged sessions
    const secondRun = await execFileAsync(process.execPath, [
      shipperPath, '--url', baseUrl, '--auto', '--memories', '--owner', 'dev@laptop',
    ], { env });
    assert.match(secondRun.stdout, /0 imported, 3 unchanged, 0 failed/);
    // A child-only edit must surface even if the parent was untouched.
    const child = join(claudeProj, 'fx-main-0001', 'subagents', 'agent-a1b2c3.jsonl');
    writeFileSync(child, readFileSync(child, 'utf8').replace('Found src/clock.py', 'Revised child answer'));
    assert.match((await run('--source', 'claude', '--limit', '1')).stdout, /1 imported/);
    const changed = await doris.query(`SELECT text FROM ${db}.agent_messages WHERE text = 'Revised child answer'`);
    assert.equal(changed.length, 1);
    await ingestKeys.revoke(createdKey.id);
    await assert.rejects(run('--check'), /Agent key rejected/);
  } finally {
    await closeServer();
    await meta.drop();
    rmSync(fakeHome, { recursive: true, force: true });
    try { await doris.query(`DROP DATABASE IF EXISTS ${db} FORCE`); } finally { await doris.close(); }
  }
});

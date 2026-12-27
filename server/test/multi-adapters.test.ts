import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectFormat, parseAnyTranscript } from '../src/semantics/adapters/detect.ts';
import { normalise } from '../src/semantics/trajectory/normalise.ts';

test('auto-detects and normalises OpenAI Codex CLI JSONL with patch diff, shell exit code, cached tokens and TTFT', () => {
  const codexLines = [
    JSON.stringify({
      timestamp: '2026-12-27T02:00:00.000Z',
      type: 'session_meta',
      payload: {
        id: '019b5f2a-codex-demo',
        cli_version: '0.118.0',
        base_instructions: 'You are Codex engineering assistant.',
        timestamp: '2026-12-27T02:00:00.000Z',
        source: 'cli',
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-27T02:00:00.100Z',
      type: 'turn_context',
      payload: { model: 'gpt-5.4', turn_id: 'turn-1' },
    }),
    JSON.stringify({
      timestamp: '2026-12-27T02:00:01.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Fix rounding in tests/test_tax.py' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-27T02:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'Run pytest first to inspect failure.' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-27T02:00:02.500Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call_py1',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'pytest tests/test_tax.py' }),
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-27T02:00:03.000Z',
      type: 'token_usage_record',
      payload: {
        model: 'gpt-5.4',
        response_id: 'resp_1',
        usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 60 },
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-27T02:00:04.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_py1',
        output: 'Process exited with code 1\nAssertionError: 99 != 100',
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-27T02:00:05.000Z',
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        call_id: 'call_patch1',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** Update File: tests/test_tax.py\n@@\n-assert tax == 99\n+assert tax == 100\n*** End Patch',
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-27T02:00:05.500Z',
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        call_id: 'call_patch1',
        output: 'Success. Updated the following files:\nM tests/test_tax.py',
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-27T02:00:06.500Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Updated tax expectation.' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-27T02:00:07.000Z',
      type: 'event_msg',
      payload: { type: 'task_complete', duration_ms: 6000, time_to_first_token_ms: 320 },
    }),
  ].join('\n');

  assert.equal(detectFormat(codexLines), 'codex-jsonl');
  const parsed = parseAnyTranscript(codexLines);
  assert.notEqual(parsed.format, 'neutral');
  if (parsed.format === 'neutral') throw new Error('unreachable');
  assert.equal(parsed.runtime, 'codex-cli');
  assert.equal(parsed.sessionId, '019b5f2a-codex-demo');
  assert.equal(parsed.runtimeVersion, '0.118.0');
  assert.equal(parsed.title, 'Fix rounding in tests/test_tax.py');

  const norm = normalise({
    type: 'session',
    id: parsed.sessionId!,
    rootId: parsed.sessionId!,
    parentId: null,
    spawnToolCallId: null,
    kind: 'main',
    title: parsed.title,
    agentName: null,
    runtime: parsed.runtime,
    runtimeVersion: parsed.runtimeVersion,
    startedAt: parsed.startedAt!,
  }, parsed.records);

  const tools = norm.events.filter((e) => e.kind === 'tool_call');
  assert.equal(tools.length, 2);
  assert.deepEqual(tools.map((t) => [t.name, t.resource, t.status]), [
    ['Bash', 'pytest tests/test_tax.py', 'error'],
    ['Edit', 'tests/test_tax.py', 'ok'],
  ]);
  const editArgs = tools[1]!.args as Record<string, unknown>;
  assert.equal(editArgs.old_string, 'assert tax == 99');
  assert.equal(editArgs.new_string, 'assert tax == 100');

  const llmCalls = norm.events.filter((e) => e.kind === 'llm_call');
  assert.equal(llmCalls.length, 3);
  // 1000 total input - 800 cached = 200 uncached input tokens
  assert.equal(llmCalls[0]!.input_tokens, 200);
  assert.equal(llmCalls[0]!.cache_read_tokens, 800);
  assert.equal(llmCalls[2]!.ttft_us, 320_000);
  assert.equal(norm.prompts.length, 1);
  assert.ok(norm.messages.some((m) => m.kind === 'thinking' && m.text.includes('Run pytest first')));
});

test('auto-detects Gemini CLI chat JSON and OpenAI/ChatML messages with trace_id', () => {
  const geminiJson = JSON.stringify({
    sessionId: 'gem-sess-42',
    projectHash: 'abc123hash',
    startTime: '2026-12-27T03:00:00.000Z',
    messages: [
      { id: 'm1', timestamp: '2026-12-27T03:00:01.000Z', type: 'user', content: 'Check disk usage' },
      {
        id: 'm2',
        timestamp: '2026-12-27T03:00:03.000Z',
        type: 'gemini',
        model: 'gemini-2.5-pro',
        content: 'Running df -h now.',
        thoughts: [{ subject: 'Plan', description: 'Check mounted volumes' }],
        tokens: { input: 500, output: 40, cached: 300, thoughts: 20 },
        toolCalls: [{
          id: 'tc1',
          name: 'run_shell_command',
          args: { command: 'df -h' },
          result: [{ functionResponse: { response: { output: '/dev/nvme0n1 40% used' } } }],
          status: 'success',
        }],
      },
    ],
  });

  assert.equal(detectFormat(geminiJson), 'gemini-json');
  const gem = parseAnyTranscript(geminiJson);
  if (gem.format === 'neutral') throw new Error('unreachable');
  assert.equal(gem.runtime, 'gemini-cli');
  assert.equal(gem.sessionId, 'gem-sess-42');

  const openaiJson = JSON.stringify({
    id: 'oa-trace-session',
    model: 'gpt-5.4',
    messages: [
      { role: 'system', content: 'You are an SRE agent.' },
      { role: 'user', content: 'Check catalog health' },
      {
        role: 'assistant',
        reasoning_content: 'Querying health endpoint',
        trace_id: '7f4a9c12e8b34d56a01928374655abcd',
        tool_calls: [{ id: 'c1', function: { name: 'shell', arguments: '{"command":"curl -f http://catalog/healthz"}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: '503 Service Unavailable', is_error: true },
      { role: 'assistant', content: 'Catalog service returned 503.' },
    ],
  });

  assert.equal(detectFormat(openaiJson), 'openai-json');
  const oa = parseAnyTranscript(openaiJson);
  if (oa.format === 'neutral') throw new Error('unreachable');
  assert.equal(oa.runtime, 'openai-chat');
  const norm = normalise({
    type: 'session', id: 'oa-trace-session', rootId: 'oa-trace-session', parentId: null,
    spawnToolCallId: null, kind: 'main', title: oa.title, agentName: null,
    runtime: oa.runtime, runtimeVersion: null, startedAt: '2026-12-27T03:10:00.000Z',
  }, oa.records);
  const call = norm.events.find((e) => e.kind === 'tool_call');
  assert.ok(call);
  assert.equal(call.name, 'Bash');
  assert.equal(call.status, 'error');
  assert.equal(call.trace_id, '7f4a9c12e8b34d56a01928374655abcd');
});

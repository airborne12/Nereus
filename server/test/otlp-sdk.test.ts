import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { parseOtlpJson, parseOtlpProtobuf } from '../src/semantics/adapters/otlp-proto.ts';
import { reconstructOtlpTrajectories } from '../src/semantics/adapters/otlp-genai.ts';
import { prepareTrajectory } from '../src/semantics/ingest/prepare.ts';
import { NEREUS_JS_TGZ, NEREUS_PYTHON_TGZ } from '../src/semantics/ingest/sdk-bundle.ts';
import { NereusClient } from '../../sdk/js/index.mjs';

const exec = promisify(execFile);

function encodeVarint(val: bigint | number): Buffer {
  let n = BigInt(val);
  const bytes: number[] = [];
  while (n >= 0x80n) {
    bytes.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function protoBytes(field: number, buf: Buffer): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf]);
}

function protoStr(field: number, str: string): Buffer {
  return protoBytes(field, Buffer.from(str, 'utf8'));
}

function protoFixed64(field: number, ns: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(ns, 0);
  return Buffer.concat([encodeVarint((field << 3) | 1), b]);
}

function protoKvStr(key: string, val: string): Buffer {
  return protoBytes(1, Buffer.concat([protoStr(1, key), protoBytes(2, protoStr(1, val))]));
}

test('decodes OTLP protobuf ExportTraceServiceRequest and reconstructs OpenLLMetry indexed prompts', () => {
  const traceId = Buffer.from('11223344556677889900aabbccddeeff', 'hex');
  const spanId = Buffer.from('1122334455667788', 'hex');
  const attr = (k: string, v: string) => protoBytes(9, Buffer.concat([protoStr(1, k), protoBytes(2, protoStr(1, v))]));
  const span = Buffer.concat([
    protoBytes(1, traceId),
    protoBytes(2, spanId),
    protoStr(5, 'chat gpt-4.1'),
    protoFixed64(7, 1730000000_000_000_000n),
    protoFixed64(8, 1730000001_500_000_000n),
    attr('gen_ai.conversation.id', 'proto-session-1'),
    attr('gen_ai.operation.name', 'chat'),
    attr('gen_ai.request.model', 'gpt-4.1'),
    attr('gen_ai.prompt.0.role', 'user'),
    attr('gen_ai.prompt.0.content', 'Check status of invoice 99'),
    attr('gen_ai.completion.0.role', 'assistant'),
    attr('gen_ai.completion.0.content', 'Invoice 99 is paid.'),
  ]);
  const scopeSpans = protoBytes(2, Buffer.concat([
    protoBytes(1, protoStr(1, 'openllmetry')),
    protoBytes(2, span),
  ]));
  const resource = protoBytes(1, protoKvStr('service.name', 'billing-agent'));
  const req = protoBytes(1, Buffer.concat([resource, scopeSpans]));

  const decoded = parseOtlpProtobuf(req);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0]!.serviceName, 'billing-agent');
  assert.equal(decoded[0]!.traceId, '11223344556677889900aabbccddeeff');
  assert.equal(decoded[0]!.durationUs, 1_500_000);

  const trees = reconstructOtlpTrajectories(decoded);
  assert.equal(trees.length, 1);
  const prepared = prepareTrajectory({
    format: 'neutral',
    sessionId: trees[0]!.sessionId,
    serviceName: trees[0]!.serviceName,
    branches: trees[0]!.branches,
  });
  assert.equal(prepared.summary.session, 'proto-session-1');
  assert.equal(prepared.summary.messages, 2);
  assert.equal(prepared.normalised[0]!.events.some((e) => e.kind === 'llm_call' && e.ctx_exact === true), true);
});

test('JS SDK wrapOpenAI + observe + recordCompaction preserves exact context window diff and dropped messages', async () => {
  const batches: Record<string, unknown>[] = [];
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    batches.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };

  try {
    const sdk = new NereusClient({
      apiKey: 'nereus_agent_test',
      baseUrl: `http://127.0.0.1:${addr.port}`,
      serviceName: 'order-bot',
      environment: 'staging',
      flushIntervalMs: 0,
    });

    let step = 0;
    const fakeOpenAI = sdk.wrapOpenAI({
      chat: {
        completions: {
          async create(params: Record<string, unknown>) {
            step += 1;
            if (step === 1) {
              return {
                id: 'chatcmpl-1',
                model: 'gpt-4.1',
                usage: { prompt_tokens: 120, completion_tokens: 25, prompt_tokens_details: { cached_tokens: 80 } },
                choices: [{
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 'call_ord_1', type: 'function', function: { name: 'lookup_order', arguments: '{"order_id":"1042"}' } }],
                  },
                }],
              };
            }
            return {
              id: 'chatcmpl-2',
              model: 'gpt-4.1',
              usage: { prompt_tokens: 60, completion_tokens: 18, prompt_tokens_details: { cached_tokens: 0 } },
              choices: [{
                finish_reason: 'stop',
                message: { role: 'assistant', content: 'Order 1042 arrives today.' },
              }],
            };
          },
        },
      },
    });

    const lookupOrder = sdk.observe({ name: 'lookup_order', kind: 'tool', toolCallId: 'call_ord_1' }, async (orderId: string) => {
      return `Order ${orderId}: out for delivery`;
    });

    const runTask = sdk.observe({ name: 'order_assistant', sessionId: 'sdk-js-order-1042', userId: 'u-7' }, async () => {
      const m1 = { role: 'user', content: 'Where is order 1042? Preserve X-Idempotency-Key.' };
      const r1 = await fakeOpenAI.chat.completions.create({ model: 'gpt-4.1', messages: [m1] });
      const toolOut = await lookupOrder('1042');
      // Simulate context compaction dropping the original X-Idempotency-Key constraint
      sdk.recordCompaction({ preTokens: 145, postTokens: 40, trigger: 'auto' });
      const summary = { role: 'user', kind: 'summary', content: '[Compaction summary] User asked about order 1042; lookup returned out for delivery.' };
      await fakeOpenAI.chat.completions.create({ model: 'gpt-4.1', messages: [summary, { role: 'user', content: `Result: ${toolOut}` }] });
      return r1;
    });

    await runTask();
    await sdk.flush();

    const spans = batches.flatMap((b) => parseOtlpJson(b));
    assert.ok(spans.length >= 4);
    const trees = reconstructOtlpTrajectories(spans);
    assert.equal(trees.length, 1);
    const prepared = prepareTrajectory({
      format: 'neutral',
      sessionId: trees[0]!.sessionId,
      serviceName: trees[0]!.serviceName,
      branches: trees[0]!.branches,
    });
    const norm = prepared.normalised[0]!;
    assert.equal(norm.session.id, 'sdk-js-order-1042');
    assert.equal(norm.events.some((e) => e.kind === 'compaction'), true);
    assert.equal(norm.events.some((e) => e.kind === 'tool_call' && e.name === 'lookup_order' && e.status === 'ok'), true);
    // Paper 3.3.1: dropped context range ('out') must be recorded after compaction!
    assert.equal(norm.contexts.some((c) => c.rel === 'out'), true);
  } finally {
    srv.close();
  }
});

test('Python SDK wrap_openai + @observe emits valid OTLP spans reconstructed by Nereus', async () => {
  const batches: Record<string, unknown>[] = [];
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    batches.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };

  try {
    const pyCode = `
import sys
sys.path.insert(0, "sdk/python")
import nereus

nereus.configure(api_key="nereus_agent_py", base_url="http://127.0.0.1:${addr.port}", service_name="py-order-service", environment="production")

class FakeCompletions:
    def create(self, **kwargs):
        return {
            "id": "chatcmpl-py-1",
            "model": kwargs.get("model", "gpt-4.1"),
            "usage": {"prompt_tokens": 100, "completion_tokens": 20, "prompt_tokens_details": {"cached_tokens": 50}},
            "choices": [{"finish_reason": "stop", "message": {"role": "assistant", "content": "Handled in Python."}}],
        }

class FakeChat:
    def __init__(self):
        self.completions = FakeCompletions()

class FakeOpenAI:
    def __init__(self):
        self.chat = FakeChat()

client = nereus.wrap_openai(FakeOpenAI())

@nereus.observe(kind="tool")
def check_inventory(sku: str) -> str:
    return f"{sku}: 12 in stock"

@nereus.observe(session_id="sdk-py-run-1", user_id="alice")
def run_agent():
    inv = check_inventory("SKU-9")
    res = client.chat.completions.create(model="gpt-4.1", messages=[{"role": "user", "content": f"Stock? {inv}"}])
    return res["choices"][0]["message"]["content"]

assert run_agent() == "Handled in Python."
nereus.flush()
`;
    await exec('python3', ['-c', pyCode], { cwd: new URL('../../', import.meta.url).pathname });
    const spans = batches.flatMap((b) => parseOtlpJson(b));
    assert.ok(spans.length >= 3);
    const trees = reconstructOtlpTrajectories(spans);
    assert.equal(trees.length, 1);
    assert.equal(trees[0]!.sessionId, 'sdk-py-run-1');
    assert.equal(trees[0]!.serviceName, 'py-order-service');
    assert.equal(trees[0]!.isSdk, true);
    const prepared = prepareTrajectory({ format: 'neutral', sessionId: trees[0]!.sessionId, branches: trees[0]!.branches });
    assert.equal(prepared.normalised[0]!.events.some((e) => e.kind === 'llm_call' && e.cache_read_tokens === 50 && e.input_tokens === 50), true);
  } finally {
    srv.close();
  }
});

test('SDK bundle tarballs unpack cleanly via system tar and Python tarfile', async () => {
  assert.ok(NEREUS_JS_TGZ.length > 500 && NEREUS_JS_TGZ[0] === 0x1f && NEREUS_JS_TGZ[1] === 0x8b);
  assert.ok(NEREUS_PYTHON_TGZ.length > 500 && NEREUS_PYTHON_TGZ[0] === 0x1f && NEREUS_PYTHON_TGZ[1] === 0x8b);

  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'nereus-sdk-tar-'));
  try {
    const jsTgz = join(dir, 'nereus-sdk.tgz');
    const pyTgz = join(dir, 'nereus-python.tar.gz');
    await writeFile(jsTgz, NEREUS_JS_TGZ);
    await writeFile(pyTgz, NEREUS_PYTHON_TGZ);

    const jsList = (await exec('tar', ['-tzf', jsTgz])).stdout.trim().split('\n');
    assert.deepEqual(jsList, ['package/package.json', 'package/index.mjs', 'package/index.d.mts']);

    const pyList = (await exec('tar', ['-tzf', pyTgz])).stdout.trim().split('\n');
    assert.deepEqual(pyList, ['nereus-0.2.0/pyproject.toml', 'nereus-0.2.0/README.md', 'nereus-0.2.0/nereus/__init__.py']);

    await exec('python3', [
      '-c',
      'import sys, tarfile\nfor p in sys.argv[1:]:\n  with tarfile.open(p, "r:gz") as tf:\n    assert len(tf.getmembers()) == 3\n',
      jsTgz,
      pyTgz,
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

import { orderSample, sampleId } from '../../../../server/src/semantics/ingest/sample.mjs';

// Only opaque setup IDs and enumerated choices belong in shell commands. Credentials
// are read by the client process and never interpolated, even just after key creation.
export type SdkLanguage = 'Python' | 'Node.js';
export type OtlpFramework = 'OpenLLMetry' | 'OpenInference' | 'Vercel AI SDK' | 'Claude Code';
export type Language = 'curl' | 'Python' | 'Node.js';
export type Client = 'claude' | 'codex' | 'gemini' | 'all';

export const clients: Record<Client, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  gemini: 'Gemini CLI',
  all: 'All three clients',
};

export const secretPrompt = `printf 'Agent key: ' && read -rs NEREUS_API_KEY && export NEREUS_API_KEY NEREUS_INGEST_KEY="$NEREUS_API_KEY" && printf '\\n'`;

export interface Connection {
  origin: string;
  setupId: string;
  environment: string;
}

export function sdkInstall({ origin }: Connection, lang: SdkLanguage): string {
  if (lang === 'Python') {
    return `pip install '${origin}/sdk/nereus-python.tar.gz'`;
  }
  return `npm install '${origin}/sdk/nereus-sdk.tgz'`;
}

export function sdkSnippet({ origin, setupId, environment }: Connection, lang: SdkLanguage): string {
  const sid = `sample-sdk-${environment}-${setupId}`.slice(0, 128);
  if (lang === 'Python') {
    return `from openai import OpenAI
from nereus import configure, observe, wrap_openai

configure(base_url="${origin}", environment="${environment}", setup_id="${setupId}")
client = wrap_openai(OpenAI())  # Auto-captures full context window, cache & TTFT

@observe(kind="tool")
def lookup_order(order_id: str) -> str:
    return "Out for delivery — arriving today"

@observe(session_id="${sid}", title="Sample · Order 1042 lookup")
def handle_order(question: str) -> str:
    status = lookup_order("1042")
    res = client.chat.completions.create(
        model="gpt-4.1",
        messages=[{"role": "user", "content": f"{question}\\nTool: {status}"}],
    )
    return res.choices[0].message.content or ""`;
  }
  return `import OpenAI from 'openai';
import { initNereus, observe, wrapOpenAI } from '@nereus/sdk';

initNereus({ baseUrl: '${origin}', environment: '${environment}', setupId: '${setupId}' });
const client = wrapOpenAI(new OpenAI());

const lookupOrder = observe({ name: 'lookup_order', kind: 'tool' }, async (orderId: string) => {
  return \`Order \${orderId}: Out for delivery\`;
});

export const handleOrder = observe(
  { name: 'order_assistant', sessionId: '${sid}', title: 'Sample · Order 1042 lookup' },
  async (question: string) => {
    const status = await lookupOrder('1042');
    const res = await client.chat.completions.create({
      model: 'gpt-4.1',
      messages: [{ role: 'user', content: \`\${question}\\nTool: \${status}\` }],
    });
    return res.choices[0]?.message?.content ?? '';
  },
);`;
}

export function otlpEnvSnippet({ origin, setupId, environment }: Connection): string {
  return `export OTEL_EXPORTER_OTLP_ENDPOINT='${origin}/api/otlp'
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer $NEREUS_API_KEY,X-Nereus-Environment=${environment},X-Nereus-Setup-Id=${setupId}"`;
}

export function otlpFrameworkSnippet({ origin, environment }: Connection, fw: OtlpFramework): string {
  if (fw === 'OpenLLMetry') {
    return `# pip install traceloop-sdk openai
from traceloop.sdk import Traceloop
from traceloop.sdk.decorators import workflow, tool

Traceloop.init(app_name="order-assistant", api_endpoint="${origin}/api/otlp")

@tool(name="lookup_order")
def lookup_order(order_id: str) -> str:
    return "Out for delivery"`;
  }
  if (fw === 'OpenInference') {
    return `# pip install openinference-instrumentation-openai opentelemetry-exporter-otlp
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from openinference.instrumentation.openai import OpenAIInstrumentor

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
OpenAIInstrumentor().instrument(tracer_provider=provider)`;
  }
  if (fw === 'Vercel AI SDK') {
    return `// Enable experimental_telemetry in Vercel AI SDK (Next.js / Node.js)
import { generateText } from 'ai';
import { openai } from '@ai-sdk/openai';

const result = await generateText({
  model: openai('gpt-4.1'),
  prompt: 'When will order 1042 arrive?',
  experimental_telemetry: {
    isEnabled: true,
    metadata: { sessionId: '${environment}-order-1042' },
  },
});`;
  }
  return `# Native Claude Code OpenTelemetry export (zero scripts required)
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_METRICS_EXPORTER=otlp
export OTEL_LOGS_EXPORTER=otlp
export OTEL_TRACES_EXPORTER=otlp
claude`;
}

/** Build a real OTLP ExportTraceServiceRequest payload for 1-click browser or terminal verification. */
export function buildSampleOtlpPayload(channel: 'sdk' | 'otlp', setupId: string, environment: string) {
  const sid = `sample-${channel}-${environment}-${setupId}`.slice(0, 128);
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const traceId = setupId.replaceAll('-', '').padEnd(32, 'a').slice(0, 32);
  const rootSpan = '1000000000000001';
  const llm1Span = '1000000000000002';
  const toolSpan = '1000000000000003';
  const llm2Span = '1000000000000004';
  const sAttr = (k: string, v: string) => ({ key: k, value: { stringValue: v } });
  const iAttr = (k: string, v: number) => ({ key: k, value: { intValue: String(v) } });

  const userMsg = { role: 'user', content: 'When will order 1042 arrive?' };
  const assistantToolCall = {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'order-lookup', type: 'function', function: { name: 'lookup_order', arguments: '{"order_id":"1042"}' } }],
  };
  const toolMsg = { role: 'tool', tool_call_id: 'order-lookup', name: 'lookup_order', content: 'Order 1042 is out for delivery.' };
  const finalMsg = { role: 'assistant', content: 'Your order is on the way and should arrive today.' };

  return {
    sessionId: sid,
    body: {
      resourceSpans: [{
        resource: {
          attributes: [
            sAttr('service.name', 'nereus-example'),
            sAttr('deployment.environment', environment),
            sAttr('nereus.setup_id', setupId),
            sAttr('nereus.runtime', channel === 'sdk' ? 'nereus-sdk' : 'opentelemetry'),
          ],
        },
        scopeSpans: [{
          scope: { name: channel === 'sdk' ? 'nereus-sdk-js' : 'opentelemetry.genai', version: '0.2.0' },
          spans: [
            {
              traceId,
              spanId: rootSpan,
              name: 'Sample · Check order 1042',
              kind: 1,
              startTimeUnixNano: String(nowNs),
              endTimeUnixNano: String(nowNs + 620_000_000n),
              attributes: [
                sAttr('gen_ai.conversation.id', sid),
                sAttr('gen_ai.operation.name', 'invoke_agent'),
                sAttr('nereus.session.title', 'Sample · Check order 1042'),
              ],
              status: { code: 1 },
            },
            {
              traceId,
              spanId: llm1Span,
              parentSpanId: rootSpan,
              name: 'chat gpt-4.1',
              kind: 3,
              startTimeUnixNano: String(nowNs + 10_000_000n),
              endTimeUnixNano: String(nowNs + 240_000_000n),
              attributes: [
                sAttr('gen_ai.conversation.id', sid),
                sAttr('gen_ai.operation.name', 'chat'),
                sAttr('gen_ai.request.model', 'gpt-4.1'),
                iAttr('gen_ai.usage.input_tokens', 48),
                iAttr('gen_ai.usage.output_tokens', 22),
                iAttr('gen_ai.usage.cache_read.input_tokens', 128),
                sAttr('gen_ai.input.messages', JSON.stringify([userMsg])),
                sAttr('gen_ai.output.messages', JSON.stringify([assistantToolCall])),
              ],
              status: { code: 1 },
            },
            {
              traceId,
              spanId: toolSpan,
              parentSpanId: rootSpan,
              name: 'lookup_order',
              kind: 1,
              startTimeUnixNano: String(nowNs + 245_000_000n),
              endTimeUnixNano: String(nowNs + 360_000_000n),
              attributes: [
                sAttr('gen_ai.conversation.id', sid),
                sAttr('gen_ai.operation.name', 'execute_tool'),
                sAttr('gen_ai.tool.name', 'lookup_order'),
                sAttr('gen_ai.tool.call.id', 'order-lookup'),
                sAttr('gen_ai.tool.call.arguments', '{"order_id":"1042"}'),
                sAttr('gen_ai.tool.call.result', 'Order 1042 is out for delivery.'),
              ],
              status: { code: 1 },
            },
            {
              traceId,
              spanId: llm2Span,
              parentSpanId: rootSpan,
              name: 'chat gpt-4.1',
              kind: 3,
              startTimeUnixNano: String(nowNs + 370_000_000n),
              endTimeUnixNano: String(nowNs + 610_000_000n),
              attributes: [
                sAttr('gen_ai.conversation.id', sid),
                sAttr('gen_ai.operation.name', 'chat'),
                sAttr('gen_ai.request.model', 'gpt-4.1'),
                iAttr('gen_ai.usage.input_tokens', 34),
                iAttr('gen_ai.usage.output_tokens', 18),
                iAttr('gen_ai.usage.cache_read.input_tokens', 198),
                sAttr('gen_ai.input.messages', JSON.stringify([userMsg, assistantToolCall, toolMsg])),
                sAttr('gen_ai.output.messages', JSON.stringify([finalMsg])),
              ],
              status: { code: 1 },
            },
          ],
        }],
      }],
    },
  };
}

export function workstation(config: Connection, client: Client, since: string, memories: boolean, watch: boolean) {
  const { origin, setupId, environment } = config;
  const base = `node nereus-ship.mjs --url '${origin}' --setup-id ${setupId} --environment ${environment}`;
  const scope = client === 'all' ? '--auto' : `--source ${client}`;
  const args = [base, scope, '--since', since, memories && client !== 'codex' ? '--memories' : ''].filter(Boolean).join(' ');
  return {
    install: `curl -fsS '${origin}/sdk/nereus-ship.mjs' -o nereus-ship.mjs`,
    check: `${base} --check`,
    sample: `${base} --sample`,
    dry: `node nereus-ship.mjs ${scope} --since ${since}${memories && client !== 'codex' ? ' --memories' : ''} --dry-run`,
    send: args + (watch ? ' --watch 30' : ''),
  };
}

export function application({ origin, setupId, environment }: Connection, language: Language) {
  const endpoint = origin + '/api/ingest/agents';
  const data = JSON.stringify({ setupId, environment, ...orderSample('http', setupId, environment) }, null, 2);
  if (language === 'Python') return `import json, os, urllib.request

payload = ${data}
req = urllib.request.Request("${endpoint}",
    data=json.dumps(payload).encode(),
    headers={"Authorization": "Bearer " + os.environ["NEREUS_INGEST_KEY"],
             "Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=60) as response:
    print(json.load(response))`;
  if (language === 'Node.js') return `// Run in Node.js 20+ as a .mjs file
const payload = ${data}
const res = await fetch("${endpoint}", {
  method: "POST",
  headers: {
    "Authorization": "Bearer " + process.env.NEREUS_INGEST_KEY,
    "Content-Type": "application/json"
  },
  body: JSON.stringify(payload),
  signal: AbortSignal.timeout(60000)
})
if (!res.ok) throw new Error(await res.text())
console.log(await res.json())`;
  return `printf 'Authorization: Bearer %s\\n' "$NEREUS_INGEST_KEY" | \\
  curl -sS --max-time 60 '${endpoint}' \\
    -H @- -H 'Content-Type: application/json' \\
    --data-binary '${data}'`;
}

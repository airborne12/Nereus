// Reconstructs high-fidelity TrajectoryDB trees (sessions, sub-agents, turns, model steps,
// tool calls, compactions and exact ContextDelta windows) from OpenTelemetry GenAI,
// OpenLLMetry, OpenInference, Langfuse OTel and Nereus SDK spans.
import { canonicalJson, sha256 } from '../trajectory/hash.ts';
import type {
  Block, BlockKind, CallRecord, CaptureRecord, ContextDelta, Role, SessionRecord, Usage,
} from '../trajectory/model.ts';
import { cleanSessionId } from '../ingest/prepare.ts';
import type { OtlpSpan } from './otlp-proto.ts';

export interface ReconstructedTree {
  sessionId: string;
  runtime: string;
  serviceName: string | null;
  environment: string | null;
  userId: string | null;
  setupId: string | null;
  isSdk: boolean;
  branches: { session: SessionRecord; records: CaptureRecord[] }[];
}

interface ParsedMsg {
  role: Role;
  blocks: {
    kind: BlockKind;
    text: string;
    payload: unknown;
    toolName: string | null;
    toolCallId: string | null;
    isError: boolean | null;
  }[];
  fingerprint: string;
}

type SpanRole = 'llm' | 'tool' | 'agent' | 'compaction' | 'other';

function str(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

function intOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function tryJson(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return v;
  try { return JSON.parse(s); } catch { return v; }
}

/** Pick the session ID from GenAI, OpenInference, Langfuse or Nereus span/resource attributes. */
export function spanSessionId(s: OtlpSpan): string | null {
  const a = s.attributes;
  const r = s.resourceAttributes;
  const raw = str(
    a['nereus.session.id'] ?? a['gen_ai.conversation.id'] ?? a['session.id']
    ?? a['langfuse.session.id'] ?? a['traceloop.association.properties.session_id']
    ?? a['ai.telemetry.metadata.sessionId']
    ?? r['nereus.session.id'] ?? r['session.id'],
  );
  return raw ? cleanSessionId(raw) : null;
}

/** Classify whether an OTLP span represents a model call, tool execution, agent branch or compaction. */
export function classifyGenAiSpan(s: OtlpSpan): SpanRole {
  const a = s.attributes;
  const op = (str(a['nereus.span.kind'] ?? a['gen_ai.operation.name']) ?? '').toLowerCase();
  const oi = (str(a['openinference.span.kind']) ?? '').toUpperCase();
  const lf = (str(a['langfuse.observation.type']) ?? '').toLowerCase();

  if (op === 'compaction' || op === 'compact' || a['nereus.compaction'] === true) return 'compaction';
  if (op === 'execute_tool' || op === 'tool' || oi === 'TOOL' || lf === 'tool' || str(a['gen_ai.tool.name']) || str(a['tool.name'])) {
    return 'tool';
  }
  if (
    op === 'chat' || op === 'text_completion' || op === 'generate_content' || op === 'llm'
    || oi === 'LLM' || lf === 'generation'
    || str(a['gen_ai.request.model']) || str(a['gen_ai.response.model']) || str(a['llm.model_name']) || str(a['ai.model.id'])
  ) {
    return 'llm';
  }
  if (op === 'invoke_agent' || op === 'create_agent' || op === 'agent' || oi === 'AGENT' || lf === 'agent') {
    return 'agent';
  }
  // Check if any OTel GenAI events exist on the span
  if (s.events.some((e) => e.name.startsWith('gen_ai.'))) return 'llm';
  return 'other';
}

function normalizeRole(raw: unknown): Role {
  const r = String(raw ?? 'user').toLowerCase();
  if (r === 'system' || r === 'developer') return 'system';
  if (r === 'assistant' || r === 'model' || r === 'ai') return 'assistant';
  if (r === 'tool' || r === 'function') return 'tool';
  return 'user';
}

function toolUseText(name: string | null, args: unknown): string {
  return `${name ?? 'tool'} ${typeof args === 'string' ? args : JSON.stringify(args)}`;
}

function parseSingleMessage(raw: unknown): ParsedMsg | null {
  if (typeof raw === 'string') {
    const maybeObj = tryJson(raw);
    if (maybeObj && typeof maybeObj === 'object' && !Array.isArray(maybeObj)) {
      return parseSingleMessage(maybeObj);
    }
    const text = raw.trim();
    if (!text) return null;
    const blocks = [{ kind: 'text' as BlockKind, text, payload: null, toolName: null, toolCallId: null, isError: null }];
    return { role: 'user', blocks, fingerprint: sha256(canonicalJson({ role: 'user', blocks })) };
  }
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const role = normalizeRole(m.role);
  const blocks: ParsedMsg['blocks'] = [];

  if (typeof m.reasoning_content === 'string' && m.reasoning_content.trim()) {
    blocks.push({ kind: 'thinking', text: m.reasoning_content, payload: null, toolName: null, toolCallId: null, isError: null });
  }
  if (typeof m.thinking === 'string' && m.thinking.trim()) {
    blocks.push({ kind: 'thinking', text: m.thinking, payload: null, toolName: null, toolCallId: null, isError: null });
  }

  const isSummary = m.kind === 'summary' || m.summary === true || (typeof m.content === 'string' && m.content.startsWith('[Compaction summary]'));
  if (typeof m.content === 'string' && m.content.length > 0) {
    if (role === 'tool') {
      const toolCallId = str(m.tool_call_id ?? m.toolCallId ?? m.id);
      const toolName = str(m.name ?? m.tool_name ?? m.toolName);
      const isError = m.is_error === true || m.isError === true;
      blocks.push({ kind: 'tool_result', text: m.content, payload: null, toolName, toolCallId, isError });
    } else {
      blocks.push({
        kind: isSummary ? 'summary' : 'text',
        text: m.content,
        payload: null,
        toolName: null,
        toolCallId: null,
        isError: null,
      });
    }
  } else if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (typeof part === 'string') {
        blocks.push({ kind: 'text', text: part, payload: null, toolName: null, toolCallId: null, isError: null });
      } else if (part && typeof part === 'object') {
        const p = part as Record<string, unknown>;
        const pType = String(p.type ?? 'text').toLowerCase();
        if (pType === 'thinking' || pType === 'reasoning') {
          blocks.push({ kind: 'thinking', text: String(p.thinking ?? p.text ?? ''), payload: null, toolName: null, toolCallId: null, isError: null });
        } else if (pType === 'tool_use' || pType === 'tool-call') {
          const args = tryJson(p.input ?? p.arguments ?? p.args ?? {});
          const tName = str(p.name ?? p.toolName);
          blocks.push({
            kind: 'tool_use',
            text: toolUseText(tName, args),
            payload: args,
            toolName: tName,
            toolCallId: str(p.id ?? p.toolCallId ?? p.tool_use_id),
            isError: null,
          });
        } else if (pType === 'tool_result' || pType === 'tool-result') {
          const contentVal = p.content ?? p.output ?? p.result ?? '';
          const text = typeof contentVal === 'string' ? contentVal : JSON.stringify(contentVal);
          blocks.push({
            kind: 'tool_result',
            text,
            payload: typeof contentVal === 'object' ? contentVal : null,
            toolName: str(p.name ?? p.toolName),
            toolCallId: str(p.tool_use_id ?? p.tool_call_id ?? p.toolCallId ?? p.id),
            isError: p.is_error === true || p.isError === true,
          });
        } else if (pType === 'summary') {
          blocks.push({ kind: 'summary', text: String(p.text ?? p.content ?? ''), payload: null, toolName: null, toolCallId: null, isError: null });
        } else {
          const text = str(p.text ?? p.content);
          if (text) blocks.push({ kind: isSummary ? 'summary' : 'text', text, payload: null, toolName: null, toolCallId: null, isError: null });
        }
      }
    }
  } else if (Array.isArray(m.parts)) {
    // OTel GenAI 1.30+ parts format: [{ type: "text", content: "..." }, { type: "tool_call", id, name, arguments }]
    for (const part of m.parts) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      const pType = String(p.type ?? 'text').toLowerCase();
      if (pType === 'tool_call') {
        const args = tryJson(p.arguments ?? p.input ?? {});
        const tName = str(p.name);
        blocks.push({
          kind: 'tool_use',
          text: toolUseText(tName, args),
          payload: args,
          toolName: tName,
          toolCallId: str(p.id),
          isError: null,
        });
      } else if (pType === 'tool_call_response') {
        const resp = p.response ?? p.content ?? '';
        blocks.push({
          kind: 'tool_result',
          text: typeof resp === 'string' ? resp : JSON.stringify(resp),
          payload: typeof resp === 'object' ? resp : null,
          toolName: str(p.name),
          toolCallId: str(p.id),
          isError: p.is_error === true,
        });
      } else if (pType === 'reasoning' || pType === 'thinking') {
        blocks.push({ kind: 'thinking', text: String(p.content ?? p.text ?? ''), payload: null, toolName: null, toolCallId: null, isError: null });
      } else {
        const text = str(p.content ?? p.text);
        if (text) blocks.push({ kind: 'text', text, payload: null, toolName: null, toolCallId: null, isError: null });
      }
    }
  }

  // OpenAI tool_calls array on assistant message
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const t = tc as Record<string, unknown>;
      const fn = (t.function && typeof t.function === 'object') ? t.function as Record<string, unknown> : t;
      const name = str(fn.name ?? t.name);
      if (!name) continue;
      const args = tryJson(fn.arguments ?? t.arguments ?? t.input ?? {});
      blocks.push({
        kind: 'tool_use',
        text: toolUseText(name, args),
        payload: args,
        toolName: name,
        toolCallId: str(t.id ?? t.tool_call_id),
        isError: null,
      });
    }
  }

  if (!blocks.length && role === 'tool') {
    const out = m.output ?? m.result ?? '';
    blocks.push({
      kind: 'tool_result',
      text: typeof out === 'string' ? out : JSON.stringify(out),
      payload: null,
      toolName: str(m.name ?? m.tool_name),
      toolCallId: str(m.tool_call_id ?? m.id),
      isError: m.is_error === true,
    });
  }

  if (!blocks.length) return null;
  return { role, blocks, fingerprint: sha256(canonicalJson({ role, blocks })) };
}

/** Extract indexed attributes such as `gen_ai.prompt.0.role` or `llm.input_messages.0.message.role`. */
function extractIndexedMessages(attrs: Record<string, unknown>, prefixes: readonly string[]): ParsedMsg[] {
  for (const prefix of prefixes) {
    const byIdx = new Map<number, Record<string, unknown>>();
    const toolCallsByIdx = new Map<string, Record<string, unknown>>();
    const esc = prefix.replaceAll('.', '\\.');
    const re = new RegExp(`^${esc}\\.(\\d+)\\.(?:message\\.)?(.+)$`);
    for (const [k, v] of Object.entries(attrs)) {
      const m = re.exec(k);
      if (!m) continue;
      const idx = Number(m[1]);
      const rest = m[2]!;
      let entry = byIdx.get(idx);
      if (!entry) { entry = {}; byIdx.set(idx, entry); }
      const tcMatch = /^tool_calls\.(\d+)\.(?:tool_call\.)?(.+)$/.exec(rest);
      if (tcMatch) {
        const tcKey = `${idx}:${tcMatch[1]}`;
        let tc = toolCallsByIdx.get(tcKey);
        if (!tc) { tc = {}; toolCallsByIdx.set(tcKey, tc); }
        const field = tcMatch[2]!;
        if (field === 'id') tc.id = v;
        else if (field === 'name' || field === 'function.name') tc.name = v;
        else if (field === 'arguments' || field === 'function.arguments') tc.arguments = v;
      } else if (rest === 'role') entry.role = v;
      else if (rest === 'content') entry.content = tryJson(v);
      else if (rest === 'tool_call_id') entry.tool_call_id = v;
      else if (rest === 'name') entry.name = v;
      else if (rest === 'reasoning_content' || rest === 'thinking') entry.thinking = v;
    }
    if (!byIdx.size) continue;
    for (const [tcKey, tc] of toolCallsByIdx) {
      const idx = Number(tcKey.split(':')[0]);
      const entry = byIdx.get(idx);
      if (entry) {
        entry.tool_calls ??= [];
        (entry.tool_calls as unknown[]).push(tc);
      }
    }
    const list: ParsedMsg[] = [];
    for (const idx of [...byIdx.keys()].sort((a, b) => a - b)) {
      const parsed = parseSingleMessage(byIdx.get(idx));
      if (parsed) list.push(parsed);
    }
    if (list.length) return list;
  }
  return [];
}

function extractSpanMessages(s: OtlpSpan): {
  systemText: string;
  tools: unknown[];
  inputs: ParsedMsg[];
  outputs: ParsedMsg[];
  fullWindow: boolean;
} {
  const a = s.attributes;
  let systemText = str(a['nereus.system_prompt'] ?? a['gen_ai.system_instructions'] ?? a['llm.system']) ?? '';
  const rawTools = tryJson(a['nereus.tools'] ?? a['gen_ai.tool.definitions'] ?? a['llm.tools']);
  const tools = Array.isArray(rawTools) ? rawTools : [];

  let inputs: ParsedMsg[] = [];
  let outputs: ParsedMsg[] = [];
  let fullWindow = false;

  const jsonInput = tryJson(a['nereus.input.messages'] ?? a['gen_ai.input.messages'] ?? a['gen_ai.prompt'] ?? a['llm.prompts']);
  if (Array.isArray(jsonInput)) {
    inputs = jsonInput.map(parseSingleMessage).filter((x): x is ParsedMsg => x !== null);
    fullWindow = true;
  } else {
    const indexed = extractIndexedMessages(a, ['gen_ai.prompt', 'llm.input_messages']);
    if (indexed.length) {
      inputs = indexed;
      fullWindow = true;
    }
  }

  const jsonOutput = tryJson(a['nereus.output.messages'] ?? a['gen_ai.output.messages'] ?? a['gen_ai.completion']);
  if (Array.isArray(jsonOutput)) {
    outputs = jsonOutput.map(parseSingleMessage).filter((x): x is ParsedMsg => x !== null);
  } else if (jsonOutput && typeof jsonOutput === 'object') {
    const single = parseSingleMessage({ role: 'assistant', ...(jsonOutput as Record<string, unknown>) });
    if (single) outputs = [single];
  } else {
    const indexedOut = extractIndexedMessages(a, ['gen_ai.completion', 'llm.output_messages']);
    if (indexedOut.length) outputs = indexedOut;
  }

  // OTel GenAI span events fallback (gen_ai.system.message, gen_ai.user.message, gen_ai.assistant.message, gen_ai.tool.message, gen_ai.choice)
  if (!inputs.length && s.events.length) {
    const evInputs: ParsedMsg[] = [];
    for (const ev of s.events) {
      if (ev.name === 'gen_ai.system.message') {
        const c = str(ev.attributes.content);
        if (c && !systemText) systemText = c;
      } else if (ev.name === 'gen_ai.user.message' || ev.name === 'gen_ai.assistant.message' || ev.name === 'gen_ai.tool.message') {
        const role = ev.name.includes('user') ? 'user' : ev.name.includes('tool') ? 'tool' : 'assistant';
        const body = tryJson(ev.attributes.content ?? ev.attributes);
        const msg = typeof body === 'object' && body !== null && !Array.isArray(body)
          ? parseSingleMessage({ role, ...(body as Record<string, unknown>) })
          : parseSingleMessage({ role, content: ev.attributes.content, tool_calls: tryJson(ev.attributes.tool_calls), id: ev.attributes.id });
        if (msg) evInputs.push(msg);
      } else if (ev.name === 'gen_ai.choice' && !outputs.length) {
        const msgRaw = tryJson(ev.attributes.message) ?? ev.attributes;
        const msg = parseSingleMessage(typeof msgRaw === 'object' && msgRaw ? { role: 'assistant', ...(msgRaw as Record<string, unknown>) } : { role: 'assistant', content: String(msgRaw) });
        if (msg) outputs.push(msg);
      }
    }
    if (evInputs.length) {
      inputs = evInputs;
      fullWindow = true;
    }
  }

  // Pull leading system messages into systemText so agent_prompts deduplicates them cleanly
  const nonSystemInputs: ParsedMsg[] = [];
  for (const msg of inputs) {
    if (msg.role === 'system') {
      const txt = msg.blocks.map((b) => b.text).join('\n').trim();
      if (txt && !systemText.includes(txt)) systemText = systemText ? `${systemText}\n\n${txt}` : txt;
    } else {
      nonSystemInputs.push(msg);
    }
  }
  inputs = nonSystemInputs;

  // Single-string fallback (e.g. Vercel AI SDK `ai.prompt` / OpenInference `input.value` / Langfuse `langfuse.observation.input`)
  if (!inputs.length) {
    const fallbackIn = tryJson(a['input.value'] ?? a['ai.prompt.messages'] ?? a['ai.prompt'] ?? a['langfuse.observation.input']);
    if (Array.isArray(fallbackIn)) {
      inputs = fallbackIn.map(parseSingleMessage).filter((x): x is ParsedMsg => x !== null && x.role !== 'system');
      fullWindow = true;
    } else if (fallbackIn && typeof fallbackIn === 'object' && Array.isArray((fallbackIn as { messages?: unknown[] }).messages)) {
      inputs = ((fallbackIn as { messages: unknown[] }).messages).map(parseSingleMessage).filter((x): x is ParsedMsg => x !== null && x.role !== 'system');
      fullWindow = true;
    } else {
      const single = parseSingleMessage(typeof fallbackIn === 'string' ? { role: 'user', content: fallbackIn } : fallbackIn);
      if (single) inputs = [single];
    }
  }

  if (!outputs.length) {
    const fallbackOut = tryJson(a['output.value'] ?? a['ai.response.text'] ?? a['gen_ai.completion'] ?? a['langfuse.observation.output']);
    const toolCallsOut = tryJson(a['ai.response.toolCalls']);
    if (typeof fallbackOut === 'string' || Array.isArray(toolCallsOut)) {
      const single = parseSingleMessage({
        role: 'assistant',
        content: typeof fallbackOut === 'string' ? fallbackOut : '',
        tool_calls: Array.isArray(toolCallsOut) ? toolCallsOut : undefined,
      });
      if (single) outputs = [single];
    } else {
      const single = parseSingleMessage(fallbackOut);
      if (single) outputs = [{ ...single, role: 'assistant' }];
    }
  }

  return { systemText, tools, inputs, outputs, fullWindow };
}

function extractUsage(s: OtlpSpan): Usage | null {
  const a = s.attributes;
  const cacheRead = intOrNull(
    a['gen_ai.usage.cache_read.input_tokens'] ?? a['gen_ai.usage.cache_read_input_tokens']
    ?? a['llm.token_count.prompt_details.cache_read'] ?? a['anthropic.cache_read_input_tokens']
    ?? a['ai.usage.cachedInputTokens'],
  ) ?? 0;
  const cacheWrite = intOrNull(
    a['gen_ai.usage.cache_creation.input_tokens'] ?? a['gen_ai.usage.cache_write_input_tokens']
    ?? a['llm.token_count.prompt_details.cache_write'] ?? a['anthropic.cache_creation_input_tokens'],
  ) ?? 0;
  let input = intOrNull(
    a['gen_ai.usage.input_tokens'] ?? a['gen_ai.usage.prompt_tokens']
    ?? a['llm.token_count.prompt'] ?? a['ai.usage.promptTokens'] ?? a['ai.usage.inputTokens'],
  );
  const output = intOrNull(
    a['gen_ai.usage.output_tokens'] ?? a['gen_ai.usage.completion_tokens']
    ?? a['llm.token_count.completion'] ?? a['ai.usage.completionTokens'] ?? a['ai.usage.outputTokens'],
  );
  // OpenAI reports prompt_tokens inclusive of cached_tokens; normalize to uncached input_tokens as Nereus expects.
  if (input !== null && a['nereus.usage.uncached_input'] !== true && String(a['gen_ai.system'] ?? '').toLowerCase().includes('openai') && input >= cacheRead && cacheRead > 0) {
    input -= cacheRead;
  }
  if (input === null && output === null && cacheRead === 0 && cacheWrite === 0) return null;
  return { input, output, cacheRead, cacheWrite };
}

function buildBranchRecords(
  branchSpans: readonly OtlpSpan[],
): { records: CaptureRecord[]; model: string | null; title: string | null } {
  const sorted = [...branchSpans].sort((a, b) =>
    a.startUnixNano < b.startUnixNano ? -1 : a.startUnixNano > b.startUnixNano ? 1 : a.spanId.localeCompare(b.spanId));
  const toolSpans = sorted.filter((s) => classifyGenAiSpan(s) === 'tool');
  const consumedTools = new Set<string>();
  const records: CaptureRecord[] = [];

  // Track API messages in this branch to reconstruct exact ContextDelta windows across calls.
  const knownMsgs: { key: string; fingerprint: string; role: Role }[] = [];
  let msgCounter = 0;
  let prevCallKeys: string[] | null = null;
  let prevReqId: string | null = null;
  let emittedToolResults = new Set<string>();
  let emittedPrompts = new Set<string>();
  let firstModel: string | null = null;
  let firstUserText: string | null = null;

  const findToolSpan = (toolCallId: string | null, toolName: string | null, afterNs: bigint): OtlpSpan | undefined => {
    if (toolCallId) {
      const exact = toolSpans.find((ts) => !consumedTools.has(ts.spanId)
        && str(ts.attributes['gen_ai.tool.call.id'] ?? ts.attributes['tool.call.id'] ?? ts.attributes['nereus.tool_call_id']) === toolCallId);
      if (exact) return exact;
    }
    return toolSpans.find((ts) => {
      if (consumedTools.has(ts.spanId)) return false;
      const tName = str(ts.attributes['gen_ai.tool.name'] ?? ts.attributes['tool.name']) ?? ts.name.replace(/^execute_tool\s+/i, '');
      return (!toolName || tName === toolName) && ts.endUnixNano >= afterNs;
    });
  };

  for (const span of sorted) {
    const role = classifyGenAiSpan(span);
    if (role === 'compaction') {
      records.push({
        type: 'compaction',
        ts: span.startIso,
        trigger: str(span.attributes['nereus.compaction.trigger']) ?? 'auto',
        preTokens: intOrNull(span.attributes['nereus.compaction.pre_tokens']),
        postTokens: intOrNull(span.attributes['nereus.compaction.post_tokens']),
      });
      continue;
    }

    if (role === 'llm') {
      const { systemText, tools, inputs, outputs, fullWindow } = extractSpanMessages(span);
      const model = str(
        span.attributes['gen_ai.response.model'] ?? span.attributes['gen_ai.request.model']
        ?? span.attributes['llm.model_name'] ?? span.attributes['ai.model.id'],
      ) ?? span.name;
      if (!firstModel && model) firstModel = model;

      let promptHash: string | null = null;
      if (systemText || tools.length) {
        promptHash = sha256(canonicalJson({ system: systemText, tools }));
        if (!emittedPrompts.has(promptHash)) {
          emittedPrompts.add(promptHash);
          records.push({ type: 'prompt', hash: promptHash, system: systemText, tools, ts: span.startIso });
        }
      }

      // Match input messages against knownMsgs in order to build ContextDelta and emit any new InputRecords.
      const currentKeys: string[] = [];
      let searchFrom = 0;
      let sawSummary = false;

      for (const msg of inputs) {
        let matchedIdx = -1;
        for (let i = searchFrom; i < knownMsgs.length; i++) {
          if (knownMsgs[i]!.fingerprint === msg.fingerprint) {
            matchedIdx = i;
            break;
          }
        }
        if (matchedIdx >= 0) {
          currentKeys.push(knownMsgs[matchedIdx]!.key);
          searchFrom = matchedIdx + 1;
          continue;
        }

        // New message entering the context before this model call!
        const apiMsg = `otlp-msg-${++msgCounter}`;
        if (msg.blocks.some((b) => b.kind === 'summary')) sawSummary = true;

        // Detect implicit compaction when previous call had messages that vanished and a summary block appeared
        if (sawSummary && prevCallKeys && currentKeys.length < prevCallKeys.length) {
          records.push({
            type: 'compaction',
            ts: span.startIso,
            trigger: 'summary',
            preTokens: null,
            postTokens: null,
          });
          sawSummary = false;
        }

        for (let bi = 0; bi < msg.blocks.length; bi++) {
          const b = msg.blocks[bi]!;
          if (b.kind === 'tool_result' && b.toolCallId && emittedToolResults.has(b.toolCallId)) {
            continue;
          }
          if (b.kind === 'tool_result' && b.toolCallId) emittedToolResults.add(b.toolCallId);
          if (msg.role === 'user' && b.kind === 'text' && !firstUserText) firstUserText = b.text;
          const opensTurn = msg.role === 'user' && b.kind === 'text' && bi === 0;
          records.push({
            type: 'input',
            opensTurn,
            block: {
              role: msg.role,
              kind: b.kind,
              apiMsg,
              text: b.text,
              payload: b.payload,
              toolName: b.toolName,
              toolCallId: b.toolCallId,
              isError: b.isError,
              ts: span.startIso,
              traceId: span.traceId,
              spanId: span.spanId,
            },
          });
        }
        knownMsgs.push({ key: apiMsg, fingerprint: msg.fingerprint, role: msg.role });
        currentKeys.push(apiMsg);
        searchFrom = knownMsgs.length;
      }

      // Build output blocks of this CallRecord
      const outApiMsg = `otlp-msg-${++msgCounter}`;
      const callBlocks: Block[] = [];
      const pendingToolResults: { block: Block; ts: string }[] = [];

      for (const outMsg of outputs) {
        for (const b of outMsg.blocks) {
          let toolCallId = b.toolCallId;
          let traceId = span.traceId;
          let spanId = span.spanId;
          if (b.kind === 'tool_use') {
            toolCallId ??= `call-${span.spanId}-${callBlocks.length + 1}`;
            const matchedTool = findToolSpan(toolCallId, b.toolName, span.startUnixNano);
            if (matchedTool) {
              consumedTools.add(matchedTool.spanId);
              traceId = matchedTool.traceId;
              spanId = matchedTool.spanId;
              const toolOut = matchedTool.attributes['nereus.tool.result']
                ?? matchedTool.attributes['gen_ai.tool.call.result']
                ?? matchedTool.attributes['output.value']
                ?? matchedTool.attributes['tool.output']
                ?? (matchedTool.statusCode === 'STATUS_CODE_ERROR' ? (matchedTool.statusMessage || 'Tool failed') : 'OK');
              const resText = typeof toolOut === 'string' ? toolOut : JSON.stringify(toolOut);
              const isErr = matchedTool.statusCode === 'STATUS_CODE_ERROR' || matchedTool.attributes['nereus.tool.is_error'] === true;
              const resApiMsg = `otlp-msg-${++msgCounter}`;
              const resFp = sha256(canonicalJson({
                role: 'tool',
                blocks: [{ kind: 'tool_result', text: resText, payload: null, toolName: b.toolName, toolCallId, isError: isErr }],
              }));
              knownMsgs.push({ key: resApiMsg, fingerprint: resFp, role: 'tool' });
              emittedToolResults.add(toolCallId);
              pendingToolResults.push({
                ts: matchedTool.endIso,
                block: {
                  role: 'tool',
                  kind: 'tool_result',
                  apiMsg: resApiMsg,
                  text: resText,
                  payload: null,
                  toolName: b.toolName,
                  toolCallId,
                  isError: isErr,
                  ts: matchedTool.endIso,
                  traceId: matchedTool.traceId,
                  spanId: matchedTool.spanId,
                },
              });
            }
          }
          callBlocks.push({
            role: 'assistant',
            kind: b.kind,
            apiMsg: outApiMsg,
            text: b.text,
            payload: b.payload,
            toolName: b.toolName,
            toolCallId,
            isError: b.isError,
            ts: span.endIso,
            traceId,
            spanId,
          });
        }
      }

      if (!callBlocks.length) {
        callBlocks.push({
          role: 'assistant',
          kind: 'text',
          apiMsg: outApiMsg,
          text: span.statusCode === 'STATUS_CODE_ERROR' ? (span.statusMessage || 'Model call failed') : '',
          payload: null,
          toolName: null,
          toolCallId: null,
          isError: span.statusCode === 'STATUS_CODE_ERROR' ? true : null,
          ts: span.endIso,
          traceId: span.traceId,
          spanId: span.spanId,
        });
      }

      if (outputs[0]) {
        knownMsgs.push({ key: outApiMsg, fingerprint: outputs[0].fingerprint, role: 'assistant' });
      }

      // Compute exact ContextDelta when fullWindow is available
      const reqId = `req-${span.spanId}`;
      let context: ContextDelta | null = null;
      if (fullWindow && currentKeys.length > 0) {
        let keep = 0;
        if (prevCallKeys) {
          while (keep < prevCallKeys.length && keep < currentKeys.length && prevCallKeys[keep] === currentKeys[keep]) {
            keep += 1;
          }
        }
        context = {
          request: reqId,
          base: prevReqId,
          keep,
          tail: currentKeys.slice(keep).map((k) => [k]),
          exact: true,
        };
        prevCallKeys = currentKeys;
        prevReqId = reqId;
      }

      const ttftRaw = span.attributes['nereus.ttft_us'] ?? span.attributes['gen_ai.server.time_to_first_token'];
      let ttftUs: number | null = null;
      if (typeof ttftRaw === 'number' && Number.isFinite(ttftRaw) && ttftRaw >= 0) {
        // OTel `gen_ai.server.time_to_first_token` is in seconds (float), while `nereus.ttft_us` is microseconds.
        ttftUs = span.attributes['nereus.ttft_us'] != null ? Math.round(ttftRaw) : Math.round(ttftRaw * 1_000_000);
      }

      const call: CallRecord = {
        type: 'call',
        blocks: callBlocks,
        requestId: str(span.attributes['gen_ai.response.id']) ?? reqId,
        model,
        startTs: span.startIso,
        endTs: span.endIso,
        ttftUs,
        traceId: span.traceId,
        spanId: span.spanId,
        usage: extractUsage(span),
        stopReason: str(
          Array.isArray(span.attributes['gen_ai.response.finish_reasons'])
            ? (span.attributes['gen_ai.response.finish_reasons'] as unknown[])[0]
            : span.attributes['gen_ai.response.finish_reason'] ?? span.attributes['ai.response.finishReason'],
        ),
        promptHash,
        context,
      };
      records.push(call);

      if (span.statusCode === 'STATUS_CODE_ERROR' && span.statusMessage) {
        records.push({
          type: 'error',
          ts: span.endIso,
          message: span.statusMessage,
          attempt: intOrNull(span.attributes['nereus.attempt']),
          maxAttempts: null,
          retryInMs: null,
        });
      }

      for (const tr of pendingToolResults) {
        records.push({ type: 'input', opensTurn: false, block: tr.block });
      }
    }
  }

  // Handle standalone tool spans that were not attached to any LLM tool_use block
  for (const ts of toolSpans) {
    if (consumedTools.has(ts.spanId)) continue;
    const toolName = str(ts.attributes['gen_ai.tool.name'] ?? ts.attributes['tool.name']) ?? ts.name;
    const toolCallId = str(ts.attributes['gen_ai.tool.call.id'] ?? ts.attributes['tool.call.id']) ?? `call-${ts.spanId}`;
    const args = tryJson(ts.attributes['gen_ai.tool.call.arguments'] ?? ts.attributes['tool.parameters'] ?? ts.attributes['input.value'] ?? {});
    const out = ts.attributes['nereus.tool.result'] ?? ts.attributes['gen_ai.tool.call.result'] ?? ts.attributes['output.value'] ?? (ts.statusCode === 'STATUS_CODE_ERROR' ? (ts.statusMessage || 'Error') : 'OK');
    const isErr = ts.statusCode === 'STATUS_CODE_ERROR';
    if (!records.some((r) => r.type === 'input' && r.opensTurn)) {
      records.unshift({
        type: 'input',
        opensTurn: true,
        block: {
          role: 'user', kind: 'text', apiMsg: `otlp-msg-${++msgCounter}`, text: ts.name,
          payload: null, toolName: null, toolCallId: null, isError: null, ts: ts.startIso, traceId: ts.traceId, spanId: ts.spanId,
        },
      });
    }
    const callApi = `otlp-msg-${++msgCounter}`;
    records.push({
      type: 'call',
      blocks: [{
        role: 'assistant', kind: 'tool_use', apiMsg: callApi,
        text: toolUseText(toolName, args),
        payload: args, toolName, toolCallId, isError: null, ts: ts.startIso, traceId: ts.traceId, spanId: ts.spanId,
      }],
      requestId: `req-${ts.spanId}`,
      model: 'tool-runner',
      startTs: ts.startIso,
      endTs: ts.startIso,
      usage: null,
      stopReason: 'tool_use',
      promptHash: null,
      context: null,
    });
    records.push({
      type: 'input',
      opensTurn: false,
      block: {
        role: 'tool', kind: 'tool_result', apiMsg: `otlp-msg-${++msgCounter}`,
        text: typeof out === 'string' ? out : JSON.stringify(out),
        payload: null, toolName, toolCallId, isError: isErr, ts: ts.endIso, traceId: ts.traceId, spanId: ts.spanId,
      },
    });
  }

  return { records, model: firstModel, title: firstUserText ? firstUserText.slice(0, 120) : null };
}

/** Group OTLP spans into reconstructed agent session trees; pure microservice spans return []. */
export function reconstructOtlpTrajectories(spans: readonly OtlpSpan[]): ReconstructedTree[] {
  if (!spans.length) return [];

  // Map trace_id -> resolved session_id if any span in that trace carries a session id or GenAI signal
  const sessionByTrace = new Map<string, string>();
  const hasGenAiByTrace = new Set<string>();
  for (const s of spans) {
    const role = classifyGenAiSpan(s);
    if (role !== 'other') hasGenAiByTrace.add(s.traceId);
    const sid = spanSessionId(s);
    if (sid && !sessionByTrace.has(s.traceId)) sessionByTrace.set(s.traceId, sid);
  }

  const bySession = new Map<string, OtlpSpan[]>();
  for (const s of spans) {
    const explicit = spanSessionId(s);
    const sid = explicit ?? (hasGenAiByTrace.has(s.traceId) ? (sessionByTrace.get(s.traceId) ?? cleanSessionId(`otlp-${s.traceId}`)) : null);
    if (!sid) continue;
    if (classifyGenAiSpan(s) === 'other') continue;
    const list = bySession.get(sid);
    if (list) list.push(s);
    else bySession.set(sid, [s]);
  }

  const trees: ReconstructedTree[] = [];
  for (const [rootId, sessionSpans] of bySession) {
    const sorted = [...sessionSpans].sort((a, b) =>
      a.startUnixNano < b.startUnixNano ? -1 : a.startUnixNano > b.startUnixNano ? 1 : 0);
    const spanById = new Map(sorted.map((s) => [s.spanId, s]));

    // Identify sub-agent root spans: `agent` spans that have an ancestor span in this session AND have child llm/tool spans.
    const subAgentRoots = new Map<string, OtlpSpan>();
    for (const s of sorted) {
      if (classifyGenAiSpan(s) !== 'agent') continue;
      const isExplicitSub = str(s.attributes['nereus.branch.kind']) === 'subagent';
      let hasAncestorInSession = false;
      let cur = s.parentSpanId;
      const visited = new Set<string>();
      while (cur && !visited.has(cur)) {
        visited.add(cur);
        if (spanById.has(cur)) { hasAncestorInSession = true; break; }
        cur = '';
      }
      const hasChildren = sorted.some((c) => c.spanId !== s.spanId && c.parentSpanId === s.spanId);
      if ((isExplicitSub || hasAncestorInSession) && hasChildren) {
        subAgentRoots.set(s.spanId, s);
      }
    }

    const branchOfSpan = (s: OtlpSpan): string => {
      let cur: string = s.spanId;
      const visited = new Set<string>();
      while (cur && !visited.has(cur)) {
        visited.add(cur);
        if (subAgentRoots.has(cur)) return cur;
        cur = spanById.get(cur)?.parentSpanId ?? '';
      }
      return 'main';
    };

    const grouped = new Map<string, OtlpSpan[]>();
    for (const s of sorted) {
      const bKey = branchOfSpan(s);
      const arr = grouped.get(bKey);
      if (arr) arr.push(s);
      else grouped.set(bKey, [s]);
    }

    const first = sorted[0]!;
    const rootAgentSpan = sorted.find((s) => classifyGenAiSpan(s) === 'agent' && !subAgentRoots.has(s.spanId));
    const metaSpan = rootAgentSpan ?? first;
    const isSdk = sorted.some((s) => s.scopeName.startsWith('nereus'));
    const runtime = str(
      metaSpan.attributes['nereus.runtime'] ?? metaSpan.resourceAttributes['nereus.runtime']
      ?? metaSpan.attributes['gen_ai.system'] ?? (isSdk ? 'nereus-sdk' : (metaSpan.scopeName || 'opentelemetry')),
    ) ?? 'opentelemetry';
    const runtimeVersion = str(
      metaSpan.attributes['nereus.runtime_version'] ?? metaSpan.resourceAttributes['service.version'] ?? metaSpan.scopeVersion,
    );
    const serviceName = str(metaSpan.serviceName) !== 'unknown-agent-service' ? metaSpan.serviceName : null;
    const environment = str(
      metaSpan.attributes['deployment.environment'] ?? metaSpan.attributes['deployment.environment.name']
      ?? metaSpan.resourceAttributes['deployment.environment'] ?? metaSpan.resourceAttributes['deployment.environment.name']
      ?? metaSpan.attributes['nereus.environment'],
    );
    const userId = str(metaSpan.attributes['user.id'] ?? metaSpan.attributes['enduser.id'] ?? metaSpan.attributes['langfuse.user.id']);
    const setupId = str(metaSpan.attributes['nereus.setup_id'] ?? metaSpan.resourceAttributes['nereus.setup_id']);

    const mainSpans = grouped.get('main') ?? sorted;
    const mainBuilt = buildBranchRecords(mainSpans);
    if (!mainBuilt.records.some((r) => r.type === 'call' || r.type === 'input')) continue;

    const explicitTitle = str(metaSpan.attributes['nereus.session.title'] ?? metaSpan.attributes['gen_ai.agent.name'] ?? rootAgentSpan?.name);
    const branches: { session: SessionRecord; records: CaptureRecord[] }[] = [{
      session: {
        type: 'session',
        id: rootId,
        rootId,
        parentId: null,
        spawnToolCallId: null,
        kind: 'main',
        title: mainBuilt.title ?? explicitTitle ?? first.name,
        agentName: str(metaSpan.attributes['gen_ai.agent.name']) ?? serviceName,
        runtime,
        runtimeVersion,
        startedAt: first.startIso,
        serviceName,
        userId,
        config: environment ? { environment } : undefined,
      },
      records: mainBuilt.records,
    }];

    for (const [subSpanId, subRoot] of subAgentRoots) {
      const subSpans = grouped.get(subSpanId) ?? [];
      const subBuilt = buildBranchRecords(subSpans);
      if (!subBuilt.records.some((r) => r.type === 'call' || r.type === 'input')) continue;
      const parentSpan = spanById.get(subRoot.parentSpanId);
      const spawnToolCallId = str(
        subRoot.attributes['nereus.spawn_tool_call_id']
        ?? parentSpan?.attributes['gen_ai.tool.call.id']
        ?? parentSpan?.attributes['tool.call.id'],
      );
      const subId = cleanSessionId(`${rootId}-sub-${subSpanId.slice(0, 12)}`);
      branches.push({
        session: {
          type: 'session',
          id: subId,
          rootId,
          parentId: rootId,
          spawnToolCallId,
          kind: 'subagent',
          title: subBuilt.title ?? subRoot.name,
          agentName: str(subRoot.attributes['gen_ai.agent.name']) ?? subRoot.name,
          runtime,
          runtimeVersion,
          startedAt: subRoot.startIso,
          serviceName,
          userId,
        },
        records: subBuilt.records,
      });
    }

    trees.push({
      sessionId: rootId,
      runtime,
      serviceName,
      environment,
      userId,
      setupId,
      isSdk,
      branches,
    });
  }

  return trees;
}

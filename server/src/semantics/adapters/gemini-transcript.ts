// Reads Gemini CLI chat JSON (~/.gemini/tmp/*/chats/*.json) as well as standard OpenAI / ChatML
// conversation JSON ({ messages: [...] }) into neutral capture records.

import { canonicalJson, sha256 } from '../trajectory/hash.ts';
import type { Block, CallRecord, CaptureRecord, Role, Usage } from '../trajectory/model.ts';
import type { TranscriptResult } from './claude-transcript.ts';

type Raw = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Raw | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function makeBlock(role: Role, kind: Block['kind'], apiMsg: string, text: string, ts: string, extra: Partial<Block> = {}): Block {
  return { role, kind, apiMsg, text, payload: null, toolName: null, toolCallId: null, isError: null, ts, ...extra };
}

function canonicalGeminiTool(rawName: string, rawArgs: unknown): { name: string; input: unknown } {
  let parsed = rawArgs;
  if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
    try { parsed = JSON.parse(rawArgs); } catch { parsed = rawArgs; }
  }
  const a = obj(parsed);
  if (rawName === 'run_shell_command' || rawName === 'shell' || rawName === 'bash') {
    const cmd = str(a?.command) ?? str(a?.cmd) ?? '';
    return { name: 'Bash', input: { ...(a ?? {}), command: cmd, raw_tool: rawName } };
  }
  if (rawName === 'read_file' || rawName === 'read_many_files') {
    const fp = str(a?.file_path) ?? str(a?.path) ?? (Array.isArray(a?.paths) ? String(a.paths[0] ?? '') : '');
    return { name: 'Read', input: { ...(a ?? {}), file_path: fp, raw_tool: rawName } };
  }
  if (rawName === 'replace' || rawName === 'edit_file') {
    const fp = str(a?.file_path) ?? str(a?.path) ?? '';
    return { name: 'Edit', input: { ...(a ?? {}), file_path: fp, raw_tool: rawName } };
  }
  if (rawName === 'write_file') {
    const fp = str(a?.file_path) ?? str(a?.path) ?? '';
    return { name: 'Write', input: { ...(a ?? {}), file_path: fp, raw_tool: rawName } };
  }
  return { name: rawName, input: parsed ?? null };
}

function extractResultText(res: unknown): { text: string; isError: boolean } {
  if (typeof res === 'string') return { text: res, isError: false };
  if (Array.isArray(res)) {
    const parts: string[] = [];
    let err = false;
    for (const item of res) {
      const o = obj(item);
      const fr = obj(o?.functionResponse);
      const resp = obj(fr?.response);
      if (resp) {
        if (resp.error) err = true;
        parts.push(str(resp.output) ?? str(resp.error) ?? JSON.stringify(resp));
      } else if (o && typeof o.text === 'string') {
        parts.push(o.text);
      } else {
        parts.push(JSON.stringify(item));
      }
    }
    return { text: parts.join('\n'), isError: err };
  }
  const o = obj(res);
  if (o) {
    const err = Boolean(o.error) || o.is_error === true;
    return { text: str(o.output) ?? str(o.content) ?? str(o.error) ?? JSON.stringify(o), isError: err };
  }
  return { text: String(res ?? ''), isError: false };
}

export interface GeminiTranscriptResult extends TranscriptResult {
  sessionId: string | null;
  runtime: 'gemini-cli' | 'openai-chat';
}

export function readGeminiOrChatTranscript(rawText: string, fallback = new Date().toISOString()): GeminiTranscriptResult {
  let root: Raw | null = null;
  let messages: unknown[] = [];
  let malformed = 0;
  const trimmed = rawText.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      messages = parsed;
    } else if (obj(parsed)) {
      root = obj(parsed);
      messages = list(root?.messages ?? root?.history ?? root?.events);
    } else {
      malformed = 1;
    }
  } catch {
    return {
      records: [], sessionId: null, runtime: 'gemini-cli', title: null, runtimeVersion: null,
      startedAt: null, skipped: {}, malformed: 1, unresolved: 0, hasRequestLog: false,
    };
  }

  const isGemini = Boolean(
    root?.projectHash ||
    messages.some((m) => {
      const o = obj(m);
      return o?.type === 'gemini' || Array.isArray(o?.toolCalls) || Array.isArray(o?.thoughts);
    }),
  );
  const runtime: 'gemini-cli' | 'openai-chat' = isGemini ? 'gemini-cli' : 'openai-chat';
  const sessionId = str(root?.sessionId) ?? str(root?.session_id) ?? str(root?.id) ?? null;
  const runtimeVersion = str(root?.version) ?? str(root?.runtimeVersion) ?? null;
  let startedAt = str(root?.startTime) ?? str(root?.started_at) ?? str(root?.created_at) ?? null;
  let title = str(root?.title) ?? null;
  const defaultModel = str(root?.model) ?? (isGemini ? 'gemini-2.5-pro' : null);

  const records: CaptureRecord[] = [];
  const skipped: Record<string, number> = {};
  let promptHash: string | null = null;
  let idx = 0;
  let lastTs = startedAt ?? fallback;

  for (const item of messages) {
    const m = obj(item);
    if (!m) {
      malformed += 1;
      continue;
    }
    const ts = str(m.timestamp) ?? str(m.created_at) ?? lastTs;
    if (!startedAt && (str(m.timestamp) || str(m.created_at))) startedAt = ts;
    const roleRaw = str(m.type) ?? str(m.role) ?? 'unknown';

    if (roleRaw === 'system' || roleRaw === 'developer') {
      const sysText = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      if (sysText && !promptHash) {
        promptHash = sha256(`${sysText}\n[]`);
        records.push({ type: 'prompt', hash: promptHash, system: sysText, tools: [], ts });
      }
      continue;
    }

    if (roleRaw === 'user') {
      const text = typeof m.content === 'string'
        ? m.content
        : list(m.content).map((c) => str(obj(c)?.text) ?? '').filter(Boolean).join('\n');
      if (!title && text.trim()) title = text.trim().split('\n')[0]!.slice(0, 120);
      records.push({
        type: 'input',
        block: makeBlock('user', 'text', str(m.id) ?? `g-u-${++idx}`, text, ts),
        opensTurn: true,
      });
      lastTs = ts;
      continue;
    }

    if (roleRaw === 'tool') {
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      records.push({
        type: 'input',
        block: makeBlock('tool', 'tool_result', str(m.id) ?? `g-tr-${++idx}`, text, ts, {
          toolCallId: str(m.tool_call_id) ?? str(m.toolCallId),
          isError: m.is_error === true || m.status === 'error',
        }),
        opensTurn: false,
      });
      lastTs = ts;
      continue;
    }

    if (roleRaw === 'gemini' || roleRaw === 'assistant' || roleRaw === 'model') {
      const blocks: Block[] = [];
      const msgId = str(m.id) ?? `g-a-${++idx}`;
      const traceId = str(m.trace_id) ?? str(m.traceId);
      const spanId = str(m.span_id) ?? str(m.spanId);

      // Reasoning / thoughts (Gemini `thoughts[]` or OpenAI/DeepSeek `reasoning_content`)
      if (typeof m.reasoning_content === 'string' && m.reasoning_content.trim()) {
        blocks.push(makeBlock('assistant', 'thinking', msgId, m.reasoning_content, ts));
      }
      const thoughts = list(m.thoughts);
      if (thoughts.length > 0) {
        const thoughtText = thoughts.map((t) => {
          const to = obj(t);
          if (!to) return '';
          const sub = str(to.subject);
          const desc = str(to.description) ?? str(to.text) ?? '';
          return sub && desc ? `${sub}: ${desc}` : (sub ?? desc);
        }).filter(Boolean).join('\n');
        if (thoughtText) blocks.push(makeBlock('assistant', 'thinking', msgId, thoughtText, ts));
      }

      const content = typeof m.content === 'string'
        ? m.content
        : list(m.content).map((c) => str(obj(c)?.text) ?? '').filter(Boolean).join('\n');
      if (content) blocks.push(makeBlock('assistant', 'text', msgId, content, ts));

      // Gemini `toolCalls[]` (inline request + result) or OpenAI `tool_calls[]`
      const geminiCalls = list(m.toolCalls);
      const pendingToolResults: Block[] = [];
      for (const tc of geminiCalls) {
        const tco = obj(tc);
        if (!tco) continue;
        const callId = str(tco.id) ?? `g-call-${++idx}`;
        const rawName = str(tco.name) ?? 'tool';
        const { name, input } = canonicalGeminiTool(rawName, tco.args ?? tco.input ?? {});
        const callTs = str(tco.timestamp) ?? ts;
        const callTrace = str(tco.trace_id) ?? str(tco.traceId) ?? traceId;
        blocks.push(makeBlock('assistant', 'tool_use', msgId, `${name} ${canonicalJson(input)}`, callTs, {
          payload: input,
          toolName: name,
          toolCallId: callId,
          ...(callTrace ? { traceId: callTrace, spanId } : {}),
        }));
        if ('result' in tco || 'status' in tco) {
          const extracted = extractResultText(tco.result);
          const failed = extracted.isError || tco.status === 'error' || tco.status === 'cancelled';
          pendingToolResults.push(makeBlock('tool', 'tool_result', `${callId}-res`, extracted.text, callTs, {
            toolCallId: callId,
            isError: failed,
            ...(callTrace ? { traceId: callTrace, spanId } : {}),
          }));
        }
      }

      for (const tc of list(m.tool_calls)) {
        const tco = obj(tc);
        const fn = obj(tco?.function);
        if (!tco) continue;
        const callId = str(tco.id) ?? `oa-call-${++idx}`;
        const rawName = str(fn?.name) ?? str(tco.name) ?? 'tool';
        const { name, input } = canonicalGeminiTool(rawName, fn?.arguments ?? tco.arguments ?? {});
        blocks.push(makeBlock('assistant', 'tool_use', msgId, `${name} ${canonicalJson(input)}`, ts, {
          payload: input,
          toolName: name,
          toolCallId: callId,
          ...(traceId ? { traceId, spanId } : {}),
        }));
      }

      let usage: Usage | null = null;
      const tok = obj(m.tokens) ?? obj(m.usage);
      if (tok) {
        const totalIn = num(tok.input) ?? num(tok.input_tokens) ?? num(tok.prompt_tokens);
        const cached = num(tok.cached) ?? num(tok.cached_input_tokens) ?? num(tok.cache_read_input_tokens) ?? 0;
        const out = num(tok.output) ?? num(tok.output_tokens) ?? num(tok.completion_tokens);
        const thoughtsOut = num(tok.thoughts) ?? 0;
        usage = {
          input: totalIn === null ? null : (isGemini || 'cached_input_tokens' in tok ? Math.max(0, totalIn - cached) : totalIn),
          output: out === null ? null : out + thoughtsOut,
          cacheRead: cached,
          cacheWrite: num(tok.cache_creation_input_tokens) ?? 0,
        };
      }

      if (blocks.length > 0) {
        const hasTool = blocks.some((b) => b.kind === 'tool_use');
        const call: CallRecord = {
          type: 'call',
          blocks,
          requestId: str(m.id),
          model: str(m.model) ?? defaultModel,
          startTs: lastTs <= ts ? lastTs : ts,
          endTs: ts,
          timed: lastTs < ts,
          ttftUs: num(m.ttft_ms) != null ? Math.round(Number(m.ttft_ms) * 1000) : null,
          traceId,
          spanId,
          usage,
          stopReason: hasTool ? 'tool_use' : 'end_turn',
          promptHash,
          context: null,
        };
        records.push(call);
      }
      for (const tr of pendingToolResults) {
        records.push({ type: 'input', block: tr, opensTurn: false });
      }
      lastTs = ts;
      continue;
    }

    skipped[roleRaw] = (skipped[roleRaw] ?? 0) + 1;
  }

  return {
    records,
    sessionId,
    runtime,
    title,
    runtimeVersion,
    startedAt,
    skipped,
    malformed,
    unresolved: 0,
    hasRequestLog: false,
  };
}

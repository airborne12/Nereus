// Reads an OpenAI Codex CLI session transcript (JSONL under ~/.codex/sessions/) into neutral
// capture records, mapping shell/patch/read tools onto Nereus's canonical vocabulary.

import { canonicalJson, sha256 } from '../trajectory/hash.ts';
import type { Block, CallRecord, CaptureRecord, InputRecord, PromptRecord, Role, Usage } from '../trajectory/model.ts';
import { patchFilePath } from '../trajectory/resource.ts';
import type { TranscriptResult } from './claude-transcript.ts';

type Raw = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Raw | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const HARNESS_PREFIX = /^\s*<(?:environment_context|permissions\b|collaboration_mode\b|system-reminder\b|turn_aborted\b|user_instructions\b|AGENTS\.md\b)/i;
const PROJECT_INSTRUCTIONS = /^\s*# AGENTS\.md instructions(?: for [^\n]*)?\r?\n\s*<INSTRUCTIONS>/i;

function makeBlock(role: Role, kind: Block['kind'], apiMsg: string, text: string, ts: string, extra: Partial<Block> = {}): Block {
  return { role, kind, apiMsg, text, payload: null, toolName: null, toolCallId: null, isError: null, ts, ...extra };
}

function parsePatchPreview(patch: string): { file_path: string | null; old_string?: string; new_string?: string; patch: string } {
  const file_path = patchFilePath(patch);
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('***') || line.startsWith('@@')) continue;
    if (line.startsWith('-')) removed.push(line.slice(1));
    else if (line.startsWith('+')) added.push(line.slice(1));
  }
  return {
    file_path,
    ...(removed.length || added.length ? { old_string: removed.join('\n'), new_string: added.join('\n') } : {}),
    patch,
  };
}

function canonicalCodexTool(rawName: string, rawArgs: unknown): { name: string; input: unknown } {
  let parsed = rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{')) {
      try { parsed = JSON.parse(trimmed); } catch { parsed = rawArgs; }
    }
  }
  const a = obj(parsed);
  if (rawName === 'apply_patch') {
    const patchText = typeof parsed === 'string' ? parsed : str(a?.patch) ?? str(a?.input) ?? String(rawArgs ?? '');
    return { name: 'Edit', input: { ...parsePatchPreview(patchText), raw_tool: rawName } };
  }
  if (rawName === 'exec_command' || rawName === 'shell' || rawName === 'shell_command' || rawName === 'local_shell') {
    const cmd = str(a?.cmd) ?? str(a?.command)
      ?? (Array.isArray(a?.command) ? a.command.map(String).join(' ') : null)
      ?? (Array.isArray(a?.cmd) ? a.cmd.map(String).join(' ') : null)
      ?? (typeof parsed === 'string' ? parsed : '');
    return { name: 'Bash', input: { ...(a ?? {}), command: cmd, raw_tool: rawName } };
  }
  if (rawName === 'read_file' || rawName === 'view_file') {
    const fp = str(a?.file_path) ?? str(a?.path) ?? '';
    return { name: 'Read', input: { ...(a ?? {}), file_path: fp, raw_tool: rawName } };
  }
  if (rawName === 'write_file') {
    const fp = str(a?.file_path) ?? str(a?.path) ?? '';
    return { name: 'Write', input: { ...(a ?? {}), file_path: fp, raw_tool: rawName } };
  }
  if (rawName === 'spawn_agent') {
    return { name: 'Agent', input: { ...(a ?? {}), raw_tool: rawName } };
  }
  return { name: rawName, input: parsed ?? null };
}

function parseToolOutput(rawOutput: unknown): { text: string; isError: boolean } {
  // A custom tool may emit several text blocks, including the printed results
  // of nested commands. Their individual exits are not the outer tool status.
  if (Array.isArray(rawOutput)) {
    return { text: codexMessageText(rawOutput), isError: rawOutput.some((b) => obj(b)?.is_error === true) };
  }
  const s = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput ?? '');
  const trimmed = s.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = obj(JSON.parse(trimmed));
      if (parsed) {
        const meta = obj(parsed.metadata);
        const code = num(meta?.exit_code) ?? num(parsed.exit_code);
        const out = str(parsed.output) ?? str(parsed.error) ?? s;
        const failed = (code !== null && code !== 0) || Boolean(parsed.error) || /^error:/i.test(out.trim());
        return { text: out, isError: failed };
      }
    } catch { /* plain text output */ }
  }
  const exitMatch = /Process exited with code (\d+)/.exec(s);
  const exitErr = exitMatch ? Number(exitMatch[1]) !== 0 : false;
  const failed = exitErr || /^Exit code:\s*[1-9]\d*/m.test(s) || /^apply_patch verification failed/i.test(trimmed);
  return { text: s, isError: failed };
}

function codexMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  return list(content).map((item) => {
    const o = obj(item);
    if (!o) return '';
    if (typeof o.text === 'string') return o.text;
    return o.type ? `[${String(o.type)}]` : '';
  }).filter(Boolean).join('\n');
}

export interface CodexTranscriptResult extends TranscriptResult {
  sessionId: string | null;
  isSubagent: boolean;
}

export function readCodexTranscript(lines: readonly string[], fallback = new Date(0).toISOString()): CodexTranscriptResult {
  const records: CaptureRecord[] = [];
  const skipped: Record<string, number> = {};
  let malformed = 0;
  let sessionId: string | null = null;
  let title: string | null = null;
  let runtimeVersion: string | null = null;
  let startedAt: string | null = null;
  let isSubagent = false;
  let currentModel: string | null = null;
  let systemText = '';
  let tools: unknown[] = [];
  let promptHash: string | null = null;
  let promptEmitted = false;
  let msgIndex = 0;
  let commands = 0;
  let failedCommands = 0;
  let turnInput: InputRecord | undefined;
  let beforeFirstInput = 0;

  const pending: {
    blocks: Block[];
    startTs: string | null;
    endTs: string | null;
    usage: Usage | null;
    requestId: string | null;
    ttftUs: number | null;
    stop: string | null;
  } = {
    blocks: [],
    startTs: null,
    endTs: null,
    usage: null,
    requestId: null,
    ttftUs: null,
    stop: null,
  };

  function ensurePrompt(ts: string): string | null {
    if (!systemText && tools.length === 0) return promptHash;
    const h = sha256(`${systemText}\n${canonicalJson(tools)}`);
    if (!promptEmitted || h !== promptHash) {
      promptHash = h;
      promptEmitted = true;
      const rec: PromptRecord = { type: 'prompt', hash: h, system: systemText, tools, ts };
      records.push(rec);
    }
    return promptHash;
  }

  function flushPending(fallbackTs: string) {
    if (pending.blocks.length === 0) return;
    const startTs = pending.startTs ?? pending.blocks[0]!.ts ?? fallbackTs;
    const endTs = pending.endTs ?? pending.blocks.at(-1)!.ts ?? startTs;
    const hasToolUse = pending.blocks.some((b) => b.kind === 'tool_use');
    const call: CallRecord = {
      type: 'call',
      blocks: pending.blocks,
      requestId: pending.requestId,
      model: currentModel,
      startTs,
      endTs,
      timed: pending.startTs !== null && pending.endTs !== null && pending.endTs >= pending.startTs,
      ttftUs: pending.ttftUs,
      usage: pending.usage,
      stopReason: pending.stop ?? (hasToolUse ? 'tool_use' : 'end_turn'),
      promptHash: ensurePrompt(startTs),
      context: null,
    };
    records.push(call);
    pending.blocks = [];
    pending.startTs = null;
    pending.endTs = null;
    pending.usage = null;
    pending.requestId = null;
    pending.ttftUs = null;
    pending.stop = null;
  }

  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    let row: Raw | null = null;
    try {
      row = obj(JSON.parse(rawLine));
    } catch {
      malformed += 1;
      continue;
    }
    if (!row) {
      malformed += 1;
      continue;
    }
    const ts = str(row.timestamp) ?? startedAt ?? fallback;
    if (!startedAt && str(row.timestamp)) startedAt = str(row.timestamp);
    const type = str(row.type) ?? 'unknown';
    const payload = obj(row.payload) ?? {};

    if (type === 'session_meta') {
      sessionId = str(payload.session_id) ?? str(payload.id) ?? sessionId;
      runtimeVersion = str(payload.cli_version) ?? runtimeVersion;
      startedAt = str(payload.timestamp) ?? startedAt;
      if (typeof payload.base_instructions === 'string' && payload.base_instructions) {
        systemText = payload.base_instructions;
      } else if (obj(payload.base_instructions) && typeof obj(payload.base_instructions)!.text === 'string') {
        systemText = String(obj(payload.base_instructions)!.text);
      }
      const src = payload.source;
      if (src === 'subagent' || (obj(src) !== null && 'subagent' in obj(src)!)) isSubagent = true;
      continue;
    }

    if (type === 'turn_context') {
      currentModel = str(payload.model) ?? currentModel;
      continue;
    }

    if (type === 'token_usage_record') {
      currentModel = str(payload.model) ?? currentModel;
      pending.requestId = str(payload.response_id) ?? pending.requestId;
      const u = obj(payload.usage);
      if (u) {
        const totalIn = num(u.input_tokens);
        const cached = num(u.cached_input_tokens) ?? 0;
        const cacheWrite = num(u.cache_write_input_tokens) ?? 0;
        const uncached = totalIn === null ? null : Math.max(0, totalIn - cached);
        const out = num(u.output_tokens);
        const prev = pending.usage;
        pending.usage = {
          input: prev?.input != null && uncached != null ? prev.input + uncached : (uncached ?? prev?.input ?? null),
          output: prev?.output != null && out != null ? prev.output + out : (out ?? prev?.output ?? null),
          cacheRead: (prev?.cacheRead ?? 0) + cached,
          cacheWrite: (prev?.cacheWrite ?? 0) + cacheWrite,
        };
      }
      pending.endTs = ts;
      continue;
    }

    if (type === 'event_msg' || type === 'compacted') {
      const sub = type === 'compacted' ? type : str(payload.type) ?? '';
      const item = obj(payload.item);
      if (sub === 'item_completed' && item?.type === 'CommandExecution') {
        // Codex may complete several commands or resume a task between two
        // user messages. Its item ID is not the enclosing tool's call ID.
        const failed = item.status === 'failed' || (num(item.exit_code) ?? 0) !== 0;
        commands++;
        if (failed) failedCommands++;
        if (turnInput) {
          const stats = turnInput.commands ??= { total: 0, failed: 0 };
          stats.total++;
          if (failed) stats.failed++;
        } else if (failed) beforeFirstInput++;
        continue;
      }
      if (sub === 'task_started') {
        flushPending(ts);
        pending.startTs = ts;
        continue;
      }
      if (sub === 'task_complete') {
        const ttftMs = num(payload.time_to_first_token_ms);
        if (ttftMs !== null && ttftMs >= 0) pending.ttftUs = Math.round(ttftMs * 1000);
        pending.endTs = ts;
        flushPending(ts);
        const dur = num(payload.duration_ms);
        if (dur !== null && dur >= 0) records.push({ type: 'turn_end', ts, durationMs: dur });
        continue;
      }
      if (sub === 'context_compacted' || sub === 'compacted') {
        flushPending(ts);
        records.push({
          type: 'compaction',
          ts,
          trigger: str(payload.trigger) ?? 'auto',
          preTokens: num(payload.pre_tokens) ?? num(payload.tokens_before),
          postTokens: num(payload.post_tokens) ?? num(payload.tokens_after),
        });
        // Newer rollouts have a top-level compacted record. Its replacement
        // history repeats prior messages and may hold an opaque compaction item.
        const summary = str(payload.summary) ?? (type === 'compacted' ? str(payload.message) : null);
        if (summary) {
          records.push({
            type: 'input',
            block: makeBlock('user', 'summary', `codex-sum-${++msgIndex}`, summary, ts),
            opensTurn: false,
          });
        }
        continue;
      }
      skipped[`event_msg:${sub}`] = (skipped[`event_msg:${sub}`] ?? 0) + 1;
      continue;
    }

    if (type === 'response_item') {
      const sub = str(payload.type) ?? '';
      if (sub === 'additional_tools') {
        tools = list(payload.tools);
        continue;
      }
      if (sub === 'message') {
        const role = str(payload.role);
        const text = codexMessageText(payload.content);
        if (!text.trim()) continue;
        if (role === 'developer' || role === 'system') {
          if (!systemText && records.length === 0) {
            systemText = text;
          } else {
            flushPending(ts);
            records.push({
              type: 'input',
              block: makeBlock('user', 'attachment', `codex-dev-${++msgIndex}`, text, ts),
              opensTurn: false,
            });
          }
          continue;
        }
        if (role === 'user') {
          flushPending(ts);
          const isHarness = HARNESS_PREFIX.test(text) || PROJECT_INSTRUCTIONS.test(text);
          if (!isHarness && !title) {
            title = text.split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 120) ?? null;
          }
          const input: InputRecord = {
            type: 'input',
            block: makeBlock('user', isHarness ? 'attachment' : 'text', str(payload.id) ?? `codex-u-${++msgIndex}`, text, ts),
            opensTurn: !isHarness,
          };
          if (!isHarness) turnInput = input;
          records.push(input);
          pending.startTs = ts;
          continue;
        }
        if (role === 'assistant') {
          if (!pending.startTs) pending.startTs = ts;
          pending.endTs = ts;
          pending.blocks.push(makeBlock('assistant', 'text', str(payload.id) ?? `codex-a-${++msgIndex}`, text, ts));
          continue;
        }
      }
      if (sub === 'reasoning') {
        const summaryText = list(payload.summary)
          .map((s) => str(obj(s)?.text) ?? '')
          .filter(Boolean)
          .join('\n');
        if (summaryText) {
          if (!pending.startTs) pending.startTs = ts;
          pending.blocks.push(makeBlock('assistant', 'thinking', str(payload.id) ?? `codex-r-${++msgIndex}`, summaryText, ts));
        }
        continue;
      }
      if (sub === 'function_call' || sub === 'custom_tool_call') {
        const rawName = str(payload.name) ?? 'tool';
        const rawArgs = sub === 'function_call' ? payload.arguments : payload.input;
        const { name, input } = canonicalCodexTool(rawName, rawArgs);
        const callId = str(payload.call_id) ?? str(payload.id) ?? `codex-call-${++msgIndex}`;
        if (!pending.startTs) pending.startTs = ts;
        pending.endTs = ts;
        pending.blocks.push(makeBlock('assistant', 'tool_use', `codex-tc-${++msgIndex}`, `${name} ${canonicalJson(input)}`, ts, {
          payload: input,
          toolName: name,
          toolCallId: callId,
        }));
        continue;
      }
      if (sub === 'function_call_output' || sub === 'custom_tool_call_output') {
        // Tool outputs mark the end of the assistant call batch that issued those tool calls.
        flushPending(ts);
        const callId = str(payload.call_id) ?? str(payload.id);
        const { text, isError } = parseToolOutput(payload.output);
        records.push({
          type: 'input',
          block: makeBlock('tool', 'tool_result', `codex-tr-${++msgIndex}`, text, ts, {
            toolCallId: callId,
            isError: isError || payload.is_error === true || payload.status === 'failed',
          }),
          opensTurn: false,
        });
        pending.startTs = ts;
        continue;
      }
      skipped[`response_item:${sub}`] = (skipped[`response_item:${sub}`] ?? 0) + 1;
      continue;
    }

    skipped[type] = (skipped[type] ?? 0) + 1;
  }

  flushPending(startedAt ?? fallback);
  ensurePrompt(startedAt ?? fallback);

  return {
    records,
    sessionId,
    isSubagent,
    title,
    runtimeVersion,
    startedAt,
    skipped,
    malformed,
    unresolved: 0,
    hasRequestLog: false,
    ...(failedCommands ? { warnings: [
      `Codex reported ${failedCommands} failed ${failedCommands === 1 ? 'command' : 'commands'} out of ${commands.toLocaleString('en-US')}. One tool call can run several commands.`,
      ...(beforeFirstInput ? [`Command failures before the first user input have no turn link (${beforeFirstInput}).`] : []),
    ] } : {}),
  };
}

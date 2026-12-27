// Turns the capture records of one session into rows of the agent tables (spec 6.2). Pure: no I/O,
// and the same records always give the same rows. Mutation is confined to the accumulators of one
// call of normalise(); every row it returns is a fresh object.

import { argsHash, blockHash, canonicalJson } from './hash.ts';
import {
  type Block, type CallRecord, type CaptureRecord, type CompactionRecord, type ContextDelta, type ContextRow, type CtxChange, dorisTime, type ErrorRecord,
  type EventKind, type EventRow, type InputRecord, type MessageRow, type Normalised, type PromptRecord, type PromptRow, type SessionRecord,
} from './model.ts';
import { resourceOf } from './resource.ts';

/** Doris rejects a STRING value over this many bytes (string_type_length_soft_limit_bytes). */
export const TEXT_LIMIT = 10 * 1024 * 1024;
/** Bytes of a failed tool result kept in the event's error column. */
export const ERROR_LIMIT = 2000;

/** The longest prefix of `text` within `limit` UTF-8 bytes, never splitting a character. */
export function cutUtf8(text: string, limit: number): { text: string; cut: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= limit) return { text, cut: false };
  let end = limit;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), cut: true };
}

interface Range { from: number; to: number }
function extendRanges(ranges: Range[], m: number) {
  const last = ranges.at(-1);
  if (last && m === last.to + 1) last.to = m;
  else ranges.push({ from: m, to: m });
}

/** Message numbers as inclusive runs of consecutive numbers, in list order. */
export function toRanges(msgs: readonly number[]): Range[] {
  const ranges: Range[] = [];
  for (const m of msgs) extendRanges(ranges, m);
  return ranges;
}

function blankEvent(sid: string, seq: number, ts: string, turn: number, step: number, kind: EventKind, gapUs: number): EventRow {
  return {
    session_id: sid, seq, ts: dorisTime(ts), turn, step, kind, parent_seq: null, name: null, status: '', error: null,
    end_ts: null, duration_us: null, ttft_us: null, gap_us: gapUs, model: null, stop_reason: null, request_id: null, attempt: null,
    input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null,
    ctx_msgs: null, ctx_prefix: null, ctx_change: null, ctx_exact: null, prompt_hash: null,
    msg_seq: null, result_msg: null, tool_call_id: null, resource: null, args: null, args_hash: null,
    repeat_of: null, repeat_visible: null, trace_id: null, span_id: null, attrs: null,
  };
}

const commonPrefix = (a: readonly number[], b: readonly number[]): number => {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
};

interface Context {
  blocks: number[]; seen: Set<number>; ranges: Range[];
  prefix: number; change: CtxChange; exact: boolean; request: string | null;
}
interface Slot { position: number; blocks: number[]; complete: boolean }
interface RequestInput { size: number; slots: Slot[] }

function include(ctx: Context, m: number) {
  if (ctx.seen.has(m)) { ctx.exact = false; return; }
  ctx.seen.add(m);
  ctx.blocks.push(m);
  extendRanges(ctx.ranges, m);
}

export function normalise(session: SessionRecord, records: readonly CaptureRecord[]): Normalised {
  const sid = session.id;
  const messages = new Map<number, MessageRow>();
  const events = new Map<number, EventRow>();
  const contexts: ContextRow[] = [];
  const prompts = new Map<string, PromptRow>();
  const apiOrdinal = new Map<string, number>();
  const blocksOf = new Map<string, number[]>();
  const toolCalls = new Map<string, number>();
  const startMs = new Map<number, number>();
  const firstByArgs = new Map<string, number>();
  // A retained prefix counts API messages, including unknown ones. Store only
  // observed slots, with their original positions and the blocks available then.
  const requests = new Map<string, RequestInput>();
  const lastUse = new Map<string, ContextDelta>();
  for (const r of records) {
    if (r.type === 'call' && r.context?.base != null) lastUse.set(r.context.base, r.context);
  }
  const history: number[] = [];
  const n = { seq: 0, msg: 0, turn: 0, step: 0 };
  let lastEndMs: number | null = null;
  let turnInput: number | null = null;
  let lastCall: Context | null = null;
  let compactedSince = false;
  let lastCompaction: number | null = null;

  const gapUs = (ms: number) => (lastEndMs === null ? 0 : Math.max(0, Math.round((ms - lastEndMs) * 1000)));
  const ended = (ms: number) => { lastEndMs = lastEndMs === null ? ms : Math.max(lastEndMs, ms); };

  function addBlock(b: Block, eventSeq: number | null): number {
    if (!apiOrdinal.has(b.apiMsg)) apiOrdinal.set(b.apiMsg, apiOrdinal.size + 1);
    const hash = blockHash(b.role, b.kind, b.text, b.payload, b.toolCallId);
    // Sharing a block between requests is safe. Sharing it between occurrences loses
    // the second turn's event, timestamp and supervision target when the text repeats.
    const m = ++n.msg;
    const bytes = Buffer.byteLength(b.text, 'utf8');
    const cut = cutUtf8(b.text, TEXT_LIMIT);
    messages.set(m, {
      session_id: sid, msg_seq: m, ts: dorisTime(b.ts), content_hash: hash, msg_role: b.role, kind: b.kind,
      api_msg: apiOrdinal.get(b.apiMsg)!, event_seq: eventSeq, tool_name: b.toolName, tool_call_id: b.toolCallId,
      is_error: b.isError, bytes, tokens: Math.ceil(bytes / 4), truncated: cut.cut, text: cut.text, payload: b.payload ?? null,
    });
    const list = blocksOf.get(b.apiMsg);
    if (!list) blocksOf.set(b.apiMsg, [m]);
    else list.push(m);
    history.push(m);
    return m;
  }

  function contextOf(c: CallRecord): Context {
    const d = c.context;
    const base = d?.base == null ? undefined : requests.get(d.base);
    // For a full prefix of the immediately preceding request, only visit the
    // new messages. The rows written for earlier calls contain copied endpoints.
    const append = d ? base && d.base === lastCall?.request && d.keep === base.size : lastCall?.request === null;
    const reuse = append && !compactedSince ? lastCall : null;
    const ctx: Context = reuse
      ? { ...reuse, prefix: reuse.blocks.length, change: 'append', request: d?.request ?? null }
      : { blocks: [], seen: new Set(), ranges: [], prefix: 0, exact: true, request: d?.request ?? null,
          change: compactedSince ? 'compact' : !lastCall || d?.base === null ? 'fresh' : 'append' };
    if (!d) {
      for (let i = ctx.prefix; i < history.length; i++) include(ctx, history[i]!);
      ctx.exact = false;
    } else {
      readSlots(d, base, ctx, !!reuse);
    }
    if (!reuse && lastCall) {
      ctx.prefix = commonPrefix(lastCall.blocks, ctx.blocks);
      if (ctx.change === 'append' && ctx.prefix < lastCall.blocks.length) ctx.change = 'truncate';
    }
    return ctx;
  }

  function readSlots(d: ContextDelta, base: RequestInput | undefined, ctx: Context, extend: boolean) {
    const size = d.keep + d.tail.length;
    if (!Number.isSafeInteger(size) || d.keep < 0) throw new Error('invalid context prefix length');
    // Reuse the prefix on its last read. A long append-only conversation needs
    // just one live array. Copy only when another request still needs this base.
    const consume = d.base !== null && lastUse.get(d.base) === d;
    const slots = base ? (consume ? base.slots : base.slots.slice()) : [];
    if (consume && d.base !== null) requests.delete(d.base);
    while (slots.length && slots[slots.length - 1]!.position >= d.keep) slots.pop();
    const start = extend ? slots.length : 0;
    d.tail.forEach((keys, i) => {
      if (!keys) return;
      const slot: Slot = { position: d.keep + i, blocks: [], complete: true };
      for (const key of keys) {
        const run = blocksOf.get(key);
        if (!run) slot.complete = false;
        else for (const m of run) slot.blocks.push(m);
      }
      slots.push(slot);
    });
    if (lastUse.has(d.request)) requests.set(d.request, { size, slots });
    ctx.exact &&= d.exact && (d.base === null || base !== undefined) && slots.length === size;
    if (ctx.change === 'append' && base && d.keep < base.size) ctx.change = 'truncate';
    for (let i = start; i < slots.length; i++) {
      const slot = slots[i]!;
      if (!slot.complete) ctx.exact = false;
      for (const m of slot.blocks) include(ctx, m);
    }
  }

  function writeContext(seq: number, ts: string, ctx: Context): void {
    const time = dorisTime(ts);
    const write = (rel: 'in' | 'out') => (r: Range, pos: number) =>
      contexts.push({ session_id: sid, seq, rel, pos, ts: time, from_msg: r.from, to_msg: r.to });
    ctx.ranges.forEach(write('in'));
    if (ctx.change === 'append' || !lastCall) return;
    toRanges(lastCall.blocks.filter((m) => !ctx.seen.has(m))).forEach(write('out'));
  }

  function addToolCalls(c: CallRecord, llmSeq: number, msgs: number[], inCtx: Set<number>): void {
    c.blocks.forEach((b, i) => {
      if (b.kind !== 'tool_use' || !b.toolName) return;
      const seq = ++n.seq;
      const hash = argsHash(b.toolName, b.payload);
      const prior = firstByArgs.get(hash);
      if (prior === undefined) firstByArgs.set(hash, seq);
      const first = prior != null && prior < llmSeq ? prior : undefined;
      const earlier = first === undefined ? undefined : events.get(first);
      events.set(seq, {
        ...blankEvent(sid, seq, c.endTs, n.turn, n.step, 'tool_call', 0), parent_seq: llmSeq, name: b.toolName, tool_call_id: b.toolCallId,
        resource: resourceOf(b.toolName, b.payload), args: b.payload ?? null, args_hash: hash, repeat_of: first ?? null,
        repeat_visible: earlier ? earlier.result_msg !== null && inCtx.has(earlier.result_msg) : null, msg_seq: msgs[i] ?? null,
        trace_id: b.traceId ?? c.traceId ?? null, span_id: b.spanId ?? null,
      });
      startMs.set(seq, Date.parse(c.endTs));
      if (b.toolCallId) toolCalls.set(b.toolCallId, seq);
    });
  }

  function onCall(c: CallRecord): void {
    n.step += 1;
    const seq = ++n.seq;
    const begin = Date.parse(c.startTs);
    const end = Date.parse(c.endTs);
    const ctx = contextOf(c);
    writeContext(seq, c.startTs, ctx);
    const msgs = c.blocks.map((b) => addBlock(b, seq));
    // A call names the first text it wrote, or its first block when it wrote none.
    const said = msgs[c.blocks.findIndex((b) => b.kind === 'text')];
    events.set(seq, {
      ...blankEvent(sid, seq, c.startTs, n.turn, n.step, 'llm_call', gapUs(begin)), name: c.model, status: 'ok',
      end_ts: dorisTime(c.endTs), duration_us: c.timed === false || end < begin ? null : (end - begin) * 1000,
      ttft_us: c.ttftUs ?? null, model: c.model, stop_reason: c.stopReason,
      request_id: c.requestId, input_tokens: c.usage?.input ?? null, output_tokens: c.usage?.output ?? null,
      cache_read_tokens: c.usage?.cacheRead ?? null, cache_write_tokens: c.usage?.cacheWrite ?? null,
      ctx_msgs: ctx.blocks.length, ctx_prefix: ctx.prefix, ctx_change: ctx.change,
      ctx_exact: ctx.exact, prompt_hash: c.promptHash, msg_seq: said ?? msgs[0] ?? null,
      trace_id: c.traceId ?? null, span_id: c.spanId ?? null,
    });
    ended(end);
    lastCall = ctx;
    compactedSince = false;
    addToolCalls(c, seq, msgs, ctx.seen);
  }

  function onInput({ block: b, opensTurn, commands }: InputRecord): void {
    const at = Date.parse(b.ts);
    if (b.kind === 'tool_result' && b.toolCallId) {
      const callSeq = toolCalls.get(b.toolCallId);
      const call = callSeq === undefined ? undefined : events.get(callSeq);
      const m = addBlock({ ...b, toolName: call?.name ?? b.toolName }, callSeq ?? null);
      if (!call || callSeq === undefined) return;
      const start = startMs.get(callSeq);
      events.set(callSeq, {
        ...call, status: b.isError ? 'error' : 'ok', error: b.isError ? cutUtf8(b.text, ERROR_LIMIT).text : null,
        end_ts: dorisTime(b.ts), duration_us: start != null && at >= start ? (at - start) * 1000 : null, result_msg: m,
        trace_id: b.traceId ?? call.trace_id, span_id: b.spanId ?? call.span_id,
      });
      ended(at);
      return;
    }
    if (!opensTurn) {
      addBlock(b, b.kind === 'summary' ? lastCompaction : null);
      return;
    }
    n.turn += 1;
    const seq = ++n.seq;
    const m = addBlock(b, seq);
    if (commands && (!Number.isSafeInteger(commands.total) || !Number.isSafeInteger(commands.failed)
      || commands.failed < 0 || commands.failed > commands.total)) throw new Error('Invalid command counts');
    events.set(seq, { ...blankEvent(sid, seq, b.ts, n.turn, n.step, 'user_input', gapUs(at)), msg_seq: m,
      attrs: commands ? { command_count: commands.total, failed_commands: commands.failed } : null });
    turnInput = seq;
    ended(at);
  }

  function onCompaction(r: CompactionRecord): void {
    const seq = ++n.seq;
    const at = Date.parse(r.ts);
    events.set(seq, { ...blankEvent(sid, seq, r.ts, n.turn, n.step, 'compaction', gapUs(at)),
      attrs: { trigger: r.trigger, pre_tokens: r.preTokens, post_tokens: r.postTokens } });
    ended(at);
    compactedSince = true;
    lastCompaction = seq;
    history.length = 0;
  }

  function onError(r: ErrorRecord): void {
    const seq = ++n.seq;
    const at = Date.parse(r.ts);
    events.set(seq, { ...blankEvent(sid, seq, r.ts, n.turn, n.step, 'error', gapUs(at)), status: 'error', error: r.message,
      attempt: r.attempt, attrs: { max_attempts: r.maxAttempts, retry_in_ms: r.retryInMs } });
    ended(at);
  }

  function onPrompt(r: PromptRecord): void {
    if (prompts.has(r.hash)) return;
    const names = r.tools.map((x) => (x && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string' ? (x as { name: string }).name : ''));
    prompts.set(r.hash, { prompt_hash: r.hash, system_text: r.system, tools: r.tools, tool_names: names.filter(Boolean),
      bytes: Buffer.byteLength(r.system, 'utf8') + Buffer.byteLength(canonicalJson(r.tools), 'utf8'), first_seen: dorisTime(r.ts) });
  }

  for (const r of records) {
    if (r.type === 'input') onInput(r);
    else if (r.type === 'call') onCall(r);
    else if (r.type === 'compaction') onCompaction(r);
    else if (r.type === 'error') onError(r);
    else if (r.type === 'prompt') onPrompt(r);
    else if (r.type === 'turn_end' && turnInput !== null) {
      const e = events.get(turnInput)!;
      events.set(turnInput, { ...e, end_ts: dorisTime(r.ts), duration_us: r.durationMs * 1000 });
      ended(Date.parse(r.ts));
    }
  }

  return {
    session,
    messages: [...messages.values()],
    events: [...events.values()].sort((a, b) => a.seq - b.seq),
    contexts,
    prompts: [...prompts.values()],
    toolCallSeqs: new Map(toolCalls),
  };
}

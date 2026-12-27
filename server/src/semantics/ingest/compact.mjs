// Large Claude Code and Codex logs contain a second copy of many messages,
// tool responses and UI events. Read complete JSONL lines locally. Only omit
// data the corresponding adapters do not consume. Never truncate a turn.
import { canonicalJson } from '../trajectory/canonical.mjs';

const MIB = 1024 * 1024;
const CODEX_EVENTS = new Set(['task_started', 'task_complete', 'context_compacted', 'compacted', 'token_count']);
const CLAUDE_RECORDS = new Set(['user', 'assistant', 'system', 'attachment', 'api-request', 'api-request-blob', 'api-request-shape', 'ai-title', 'custom-title']);

// Split on LF bytes only. Unicode line separators are valid inside JSON strings.
// Cap a single source line even when it crosses several stream chunks.
async function* rowsOf(source) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts = [], bytes = 0, line = 1;
  function append(part) {
    bytes += part.length;
    if (bytes > 64 * MIB) throw new Error(`Line ${line} exceeds 64 MiB.`);
    if (part.length) parts.push(decoder.decode(part, { stream: true }));
  }
  function parse() {
    const text = parts.join('') + decoder.decode();
    parts = [];
    bytes = 0;
    if (!text.trim()) return null;
    let row;
    try { row = JSON.parse(text); } catch { /* report the line only */ }
    if (!row || Array.isArray(row) || typeof row !== 'object') {
      throw new Error(`Invalid JSON on line ${line}. Fix the line and try again.`);
    }
    return row;
  }
  for await (const chunk of source) {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      append(chunk.subarray(start, end));
      const row = parse();
      if (row) yield row;
      line++;
      start = end + 1;
    }
    append(chunk.subarray(start));
  }
  if (bytes) {
    const row = parse();
    if (row) yield row;
  }
}

// Pass one checks every line, including events which won't be sent. Knowing
// whether requests are logged determines how Claude attachments are interpreted.
export async function inspectJsonl(source) {
  let id, format;
  let requests = false;
  let sidechain = false;
  for await (const row of rowsOf(source)) {
    const found = row.type === 'session_meta' ? row.payload?.session_id ?? row.payload?.id : row.sessionId;
    if (found && id && found !== id) throw new Error('File contains more than one session ID. Split the transcript by session.');
    id ||= found;
    if (row.isSidechain === true) sidechain = true;
    if (row.type === 'api-request' && typeof row.id === 'string' && row.id) requests = true;
    const kind = row.type === 'response_item' || row.type === 'event_msg' ? 'codex-jsonl'
      : ['user', 'assistant'].includes(row.type) && row.message?.role ? 'claude-jsonl' : undefined;
    if (kind && format && kind !== format) throw new Error('Mixed transcript formats. Select one session at a time.');
    format ||= kind;
  }
  if (!format) throw new Error('No supported Claude Code or Codex conversation in this JSONL file.');
  return { id, format, sidechain, requests };
}

// The Claude adapter represents binary blocks by type, e.g. [image]. Retain
// the block, tool pairing, media type and surrounding text, never the base64.
function withoutMedia(items) {
  if (!Array.isArray(items)) return items;
  let changed = false;
  const next = items.map((item) => {
    if ((item?.type === 'image' || item?.type === 'document') && item.source?.type === 'base64') {
      changed = true;
      const { data, ...source } = item.source;
      return { ...item, source };
    }
    if (item?.type === 'tool_result') {
      const content = withoutMedia(item.content);
      if (content !== item.content) { changed = true; return { ...item, content }; }
    }
    return item;
  });
  return changed ? next : items;
}

function reduceClaude(row, requests) {
  if (!CLAUDE_RECORDS.has(row.type) || (requests && row.type === 'attachment')) {
    // Keep the earliest timestamp, session identity and runtime version.
    const { timestamp, version, sessionId, isSidechain } = row;
    return { type: 'session-owner', timestamp, version, sessionId, isSidechain };
  }
  const { toolUseResult, ...copy } = row;
  if (row.message?.content) copy.message = { ...row.message, content: withoutMedia(row.message.content) };
  return copy;
}

function reduceCodex({ type, timestamp, payload }) {
  const p = payload ?? {};
  if (type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'CommandExecution') {
    const { type: kind, status, exit_code } = p.item;
    return { type, timestamp, payload: { type: p.type, item: { type: kind, status, exit_code } } };
  }
  if (type === 'event_msg' && !CODEX_EVENTS.has(p.type)) return null;
  if (type === 'session_meta') {
    const { session_id, id, timestamp: start, cli_version, source, base_instructions } = p;
    return { type, timestamp, payload: { session_id, id, timestamp: start, cli_version, source, base_instructions } };
  }
  if (type === 'turn_context') return { type, timestamp, payload: { model: p.model } };
  if (type === 'compacted' || type === 'event_msg') {
    const { type: event, trigger, pre_tokens, post_tokens, tokens_before, tokens_after, summary, message,
      time_to_first_token_ms, duration_ms } = p;
    return { type, timestamp, payload: { type: event, trigger, pre_tokens, post_tokens, tokens_before, tokens_after,
      summary, message: type === 'compacted' ? message : undefined, time_to_first_token_ms, duration_ms } };
  }
  if (type === 'token_usage_record') {
    const { model, response_id, usage } = p;
    return { type, timestamp, payload: { model, response_id, usage } };
  }
  if (type !== 'response_item') return null;
  const { encrypted_content, ...rest } = p;
  const withoutImages = (items) => items.map((item) =>
    item?.type === 'input_image' ? { type: item.type, text: item.text } : item);
  if (p.type === 'message' && Array.isArray(p.content)) rest.content = withoutImages(p.content);
  if (Array.isArray(p.output)) rest.output = withoutImages(p.output);
  return { type, timestamp, payload: rest };
}

// Claude's request tails address both individual messages and groups by
// canonical content. Remap affected hashes after stripping media or secrets,
// including user runs and assistant blocks sorted by API block index.
function claudeLinks(sha256) {
  const apiMessageHash = (message) => sha256(canonicalJson(message));
  const replacements = new Map();
  const assistants = new Map();
  let users = [];
  const items = (v) => Array.isArray(v) ? v : typeof v === 'string' ? [{ type: 'text', text: v }] : [];
  const remember = (role, before, after) => {
    const oldId = apiMessageHash({ role, content: before });
    const newId = apiMessageHash({ role, content: after });
    if (oldId !== newId) replacements.set(oldId, newId);
  };
  const group = (role, records) => {
    if (!records.some((r) => r.changed)) return;
    remember(role, records.flatMap((r) => items(r.before)), records.flatMap((r) => items(r.after)));
  };
  function flush() {
    if (users.length > 1) group('user', users);
    users = [];
  }
  function add(row, clean, changed) {
    const before = row.message?.content;
    const after = clean.message?.content;
    if (row.type === 'user') {
      if (changed) {
        remember('user', before, after);
        if (typeof before === 'string') remember('user', items(before), items(after));
      }
      users.push({ before, after, changed });
    } else if (row.type === 'assistant' || row.type === 'system') {
      flush();
      if (row.type !== 'assistant' || !row.message?.id) return;
      const blocks = assistants.get(row.message.id) ?? [];
      blocks.push({ before, after, changed, index: row.apiBlockIndex ?? 0 });
      assistants.set(row.message.id, blocks);
    }
  }
  function finish() {
    flush();
    for (const blocks of assistants.values()) group('assistant', blocks.sort((a, b) => a.index - b.index));
    return replacements;
  }
  return { add, finish };
}

export async function projectJsonl(source, inspected, scrub, limit, sha256) {
  const utf8 = new TextEncoder();
  const codex = inspected.format === 'codex-jsonl';
  const links = inspected.requests && !codex ? claudeLinks(sha256) : null;
  const lines = [];
  const refs = [];
  let bytes = 0;
  let count = 0;
  let started = false;
  for await (const original of rowsOf(source)) {
    let row = codex ? reduceCodex(original) : reduceClaude(original, inspected.requests);
    if (!started && original.timestamp) {
      started = true;
      row ??= { type: 'world_state', timestamp: original.timestamp };
    }
    if (!row) continue;
    const clean = scrub ? scrub(row) : { value: row, count: 0 };
    count += clean.count;
    if (links) {
      links.add(original, clean.value, clean.count > 0 || original.message?.content !== row.message?.content);
      if (row.type === 'api-request' || row.type === 'api-request-blob') refs.push(lines.length);
    }
    const text = JSON.stringify(clean.value);
    bytes += utf8.encode(text).length + (lines.length ? 1 : 0);
    if (bytes > limit) throw new Error('Session still exceeds 64 MiB after removing redundant records. Nothing was split.');
    lines.push(text);
  }
  const changed = links?.finish();
  if (changed?.size) {
    for (const i of refs) {
      const row = JSON.parse(lines[i]);
      if (Array.isArray(row.tail)) row.tail = row.tail.map((key) => changed.get(key) ?? key);
      if (row.type === 'api-request-blob') row.hash = changed.get(row.hash) ?? row.hash;
      lines[i] = JSON.stringify(row);
    }
  }
  return { text: lines.join('\n'), count, bytes };
}

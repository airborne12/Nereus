// Auto-detects the agent trajectory format of a raw text or JSON payload and parses it into
// neutral capture records. Supports Claude Code JSONL, OpenAI Codex CLI JSONL, Gemini CLI JSON,
// OpenAI/ChatML conversation JSON, and Nereus's own neutral branch tree JSON.

import type { CaptureRecord, SessionRecord } from '../trajectory/model.ts';
import { readTranscript, type TranscriptResult } from './claude-transcript.ts';
import { readCodexTranscript } from './codex-transcript.ts';
import { readGeminiOrChatTranscript } from './gemini-transcript.ts';

export type DetectedFormat = 'claude-jsonl' | 'codex-jsonl' | 'gemini-json' | 'openai-json' | 'neutral';

export interface ParsedTranscript extends TranscriptResult {
  format: Exclude<DetectedFormat, 'neutral'>;
  runtime: string;
  sessionId: string | null;
  isSubagent: boolean;
}

const CODEX_ROW_TYPES = new Set([
  'session_meta', 'turn_context', 'response_item', 'event_msg', 'token_usage_record', 'world_state', 'compacted',
]);

export function detectFormat(rawText: string, hint?: string | null): DetectedFormat {
  if (hint && hint !== 'auto') {
    if (hint === 'claude-jsonl' || hint === 'codex-jsonl' || hint === 'gemini-json' || hint === 'openai-json' || hint === 'neutral') {
      return hint;
    }
  }
  const trimmed = rawText.trim();
  if (!trimmed) return 'claude-jsonl';

  // Single JSON object or array (Gemini CLI session-*.json, ChatML messages, or neutral tree)
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown> | unknown[];
      if (!Array.isArray(parsed) && parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.branches)) return 'neutral';
        if (Array.isArray(parsed.messages) || Array.isArray(parsed.history)) {
          const msgs = (parsed.messages ?? parsed.history) as Record<string, unknown>[];
          const isGemini = Boolean(parsed.projectHash) || msgs.some((m) => m?.type === 'gemini' || Array.isArray(m?.toolCalls));
          return isGemini ? 'gemini-json' : 'openai-json';
        }
      } else if (Array.isArray(parsed)) {
        return 'openai-json';
      }
    } catch { /* fall through to line-by-line JSONL */ }
  }

  // Line-delimited JSONL: inspect the first few valid lines
  const lines = trimmed.split('\n');
  for (let i = 0; i < Math.min(lines.length, 15); i += 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith('{')) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      const t = typeof row.type === 'string' ? row.type : '';
      if (CODEX_ROW_TYPES.has(t)) return 'codex-jsonl';
      if ('sessionId' in row || t === 'ai-title' || t === 'api-request' || (t === 'user' && 'message' in row) || (t === 'assistant' && 'message' in row)) {
        return 'claude-jsonl';
      }
    } catch { /* next line */ }
  }
  return 'claude-jsonl';
}

function extractClaudeSessionId(lines: readonly string[]): { sessionId: string | null; isSubagent: boolean } {
  let sessionId: string | null = null;
  let isSubagent = false;
  for (let i = 0; i < Math.min(lines.length, 30); i += 1) {
    const l = lines[i]?.trim();
    if (!l || !l.startsWith('{')) continue;
    try {
      const r = JSON.parse(l) as Record<string, unknown>;
      if (!sessionId && typeof r.sessionId === 'string') sessionId = r.sessionId;
      if (r.isSidechain === true || typeof r.agentId === 'string') isSubagent = true;
      if (sessionId && isSubagent) break;
    } catch { /* skip */ }
  }
  return { sessionId, isSubagent };
}

export function parseAnyTranscript(rawText: string, hint?: string | null, fallback?: string): ParsedTranscript | { format: 'neutral'; branches: { session: SessionRecord; records: CaptureRecord[] }[] } {
  const format = detectFormat(rawText, hint);
  if (format === 'neutral') {
    const parsed = JSON.parse(rawText) as { branches: { session: SessionRecord; records: CaptureRecord[] }[] };
    return { format: 'neutral', branches: Array.isArray(parsed.branches) ? parsed.branches : [] };
  }
  if (format === 'codex-jsonl') {
    const res = readCodexTranscript(rawText.split('\n'), fallback);
    return { ...res, format: 'codex-jsonl', runtime: 'codex-cli' };
  }
  if (format === 'gemini-json' || format === 'openai-json') {
    const res = readGeminiOrChatTranscript(rawText, fallback);
    return {
      ...res,
      format: res.runtime === 'gemini-cli' ? 'gemini-json' : 'openai-json',
      isSubagent: false,
    };
  }
  const lines = rawText.split('\n');
  const meta = extractClaudeSessionId(lines);
  const res = readTranscript(lines, fallback);
  return {
    ...res,
    format: 'claude-jsonl',
    runtime: 'claude-code',
    sessionId: meta.sessionId,
    isSubagent: meta.isSubagent,
  };
}

import type { Row } from '../../api/agents.ts';
import { type Filter, filters, type Ranking } from '../../api/overview.ts';
import { num, plainLine, plural, stamp, text, timeOf } from './format.ts';
import { sessionUrl } from './pages.ts';
import { stepKey, turnKey } from './select.ts';
import { parseRange, rangeParams, type TableRange } from './table.ts';

export interface OverviewState {
  range: TableRange;
  view: Filter | 'runtime';
  sort: Ranking;
  offset: number;
  selected: string;
  q: string;
  model?: string;
  version?: string;
  prompt?: string;
}

const SEARCHABLE = new Set<string>(['lessons', 'all', 'pending', 'suspect', 'hidden', 'context', 'clean']);

export function parseOverview(search: string): OverviewState {
  const p = new URLSearchParams(search);
  const rawView = p.get('view');
  const view = rawView === 'runtime' ? rawView : filters.find((f) => f === rawView) ?? 'all';
  const sort = p.get('sort');
  const offset = Number(p.get('offset'));
  const allowQ = rawView === null || SEARCHABLE.has(rawView);
  const model = p.get('model')?.trim() || undefined;
  const version = p.get('version')?.trim() || undefined;
  const prompt = p.get('prompt')?.trim() || undefined;
  return {
    range: parseRange(p),
    view,
    sort: sort === 'model' || sort === 'tokens' || sort === 'errors' || sort === 'cache' ? sort : 'tool',
    offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
    selected: p.get('session') ?? '',
    q: allowQ && view !== 'runtime' ? p.get('q')?.trim() ?? '' : '',
    ...(model ? { model } : {}),
    ...(version ? { version } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

export function overviewUrl(state: OverviewState): string {
  const p = new URLSearchParams(rangeParams(state.range));
  if (state.view !== 'all') p.set('view', state.view);
  if (state.model) p.set('model', state.model);
  if (state.version) p.set('version', state.version);
  if (state.prompt) p.set('prompt', state.prompt);
  if (state.view === 'runtime') {
    if (state.sort !== 'tool') p.set('sort', state.sort);
  } else {
    if (state.offset) p.set('offset', String(state.offset));
    if (state.selected) p.set('session', state.selected);
    if (SEARCHABLE.has(state.view) && state.q) p.set('q', state.q);
  }
  return '/agents/overview' + (p.size ? '?' + p : '');
}

export const taskName = (r: Row) => plainLine(text(r.title)) || plainLine(text(r.first_input)) || text(r.session_id);
export const when = (v: unknown) => {
  const t = timeOf(v);
  return t == null ? '—' : stamp(t).slice(5, 16);
};

export function triageInfo(value: unknown): { label: string; tone: 'bad' | 'warn' | 'ok' | 'dim' } | null {
  switch (value) {
    case 'violation': return { label: 'Sequence risk', tone: 'warn' };
    case 'unrecovered_error': return { label: 'Tool error', tone: 'bad' };
    case 'hidden_error': return { label: 'Hidden cmd error', tone: 'bad' };
    case 'recovered': return { label: 'Recovered', tone: 'ok' };
    case 'clean': return { label: 'Clean', tone: 'ok' };
    default: return null;
  }
}

/** Single clear status pill for a session row: human decision if present, otherwise automatic diagnosis. */
export function runStatus(r: Row): { label: string; tone: 'bad' | 'warn' | 'ok' | 'dim' } {
  const out = text(r.outcome);
  if (out === 'failed') return { label: 'Confirmed fail', tone: 'bad' };
  if (out === 'success') return { label: 'Verified pass', tone: 'ok' };
  if (out === 'outdated') return { label: 'Re-check', tone: 'warn' };
  return triageInfo(r.auto_triage) ?? { label: 'Recorded', tone: 'dim' };
}

/** Plain-English 1-sentence diagnosis explaining what Nereus automatically spotted in this run. */
export function diagnosisSummary(r: Row): { tone: 'bad' | 'warn' | 'ok'; headline: string; detail: string } {
  const flags = num(r.safety_risks) + num(r.breaches);
  const unrec = num(r.unrecovered_errors);
  const hiddenCmds = num(r.failed_commands);
  const compactions = num(r.compactions);
  const evicted = num(r.evicted_repeats);
  const cachePct = r.cache_pct == null ? null : Number(r.cache_pct);

  if (text(r.outcome) === 'failed') {
    return {
      tone: 'bad',
      headline: 'Confirmed task failure',
      detail: text(r.reason) || 'Marked as failed during investigation. Open the session to inspect the linked step.',
    };
  }
  if (flags > 0) {
    return {
      tone: 'warn',
      headline: `${plural(flags, 'behavior sequence risk')} detected`,
      detail: 'Individual tool calls succeeded, but a cross-step safety rule or Judge flagged suspicious behavior.',
    };
  }
  if (unrec > 0) {
    return {
      tone: 'bad',
      headline: `${plural(unrec, 'unrecovered tool error')} stopped progress`,
      detail: 'A tool call failed without a subsequent successful retry. Inspect arguments or linked backend OTel spans.',
    };
  }
  if (hiddenCmds > 0) {
    return {
      tone: 'bad',
      headline: `${plural(hiddenCmds, 'hidden shell command')} failed inside OK tools`,
      detail: `Outer tool calls reported success, but inner commands exited non-zero${r.first_failed_cmd_turn != null ? ` (starting at Turn ${num(r.first_failed_cmd_turn)})` : ''}.`,
    };
  }
  if (evicted > 0 || compactions > 0 || (cachePct !== null && cachePct < 50)) {
    const parts: string[] = [];
    if (compactions > 0) parts.push(`${plural(compactions, 'context compaction')}`);
    if (evicted > 0) parts.push(`${plural(evicted, 'repeat call')} after context eviction`);
    if (cachePct !== null && cachePct < 50) parts.push(`low prefix-cache hit (${cachePct}%)`);
    return {
      tone: 'warn',
      headline: `Context & cache signal: ${parts.join(' · ')}`,
      detail: 'Open Context X-Ray inside the session to check whether early user constraints survived summarization.',
    };
  }
  return {
    tone: 'ok',
    headline: num(r.tool_errors) > 0 ? 'Recovered cleanly after earlier retry' : 'Clean execution — ready for reuse',
    detail: 'No unrecovered errors, hidden command failures, or risky sequences. Eligible for SFT / DPO dataset export.',
  };
}

export const evidenceKey = (r: Row) => {
  if (r.evidence_session_id && r.evidence_seq != null) {
    return stepKey(text(r.evidence_session_id), num(r.evidence_seq));
  }
  if (num(r.failed_commands) > 0 && r.first_failed_cmd_turn != null) {
    return turnKey(text(r.session_id), num(r.first_failed_cmd_turn));
  }
  return null;
};

/** A tool belongs to the model step that requested it. The branch id alone is not a root. */
export function callUrl(r: Row): string {
  const key = stepKey(text(r.session_id), num(r.parent_seq ?? r.seq));
  return sessionUrl(text(r.root_id), key) + '&view=timeline' + (r.kind === 'tool_call' ? '&event=' + num(r.seq) : '');
}

export function runtimeBins(from: number, to: number, count: number, rows: Row[]) {
  const byIndex = new Map(rows.map((r) => [num(r.bucket), r]));
  const width = Math.ceil((to - from) / count);
  const bound = (i: number) => Math.min(to, from + i * width);
  return Array.from({ length: count }, (_, i) => ({ from: bound(i), to: bound(i + 1), row: byIndex.get(i) }));
}

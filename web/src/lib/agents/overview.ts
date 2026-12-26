import type { Row } from '../../api/agents.ts';
import { type Filter, filters, type Ranking } from '../../api/overview.ts';
import { num, plainLine, stamp, text, timeOf } from './format.ts';
import { sessionUrl } from './pages.ts';
import { stepKey } from './select.ts';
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

const SEARCHABLE = new Set<string>(['lessons', 'all', 'pending', 'suspect']);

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
    case 'violation': return { label: 'Auto · Flagged', tone: 'warn' };
    case 'unrecovered_error': return { label: 'Auto · Unrecovered error', tone: 'bad' };
    case 'recovered': return { label: 'Auto · Recovered', tone: 'ok' };
    case 'clean': return { label: 'Auto · Clean', tone: 'ok' };
    default: return null;
  }
}

export const evidenceKey = (r: Row) => r.evidence_session_id && r.evidence_seq != null
  ? stepKey(text(r.evidence_session_id), num(r.evidence_seq)) : null;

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

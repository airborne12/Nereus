import { useCallback, useMemo, useState } from 'react';
import type { Condition } from '../../lib/agents/table.ts';
import * as api from '../../api/overview.ts';
import { ExportDialog } from '../../components/agents/ExportDialog.tsx';
import { RangePicker } from '../../components/agents/RangePicker.tsx';
import { SqlDialog } from '../../components/agents/SqlDialog.tsx';
import { useRead } from '../../components/agents/useRead.ts';
import { Icon, type IconName } from '../../components/Icon.tsx';
import { duration, num, text } from '../../lib/agents/format.ts';
import { type OverviewState, overviewUrl, parseOverview } from '../../lib/agents/overview.ts';
import { SESSIONS } from '../../lib/agents/pages.ts';
import { defaultState, resolveRange, type TableRange } from '../../lib/agents/table.ts';
import type { Go } from '../../Root.tsx';
import { ImportMethods } from './ImportsPage.tsx';
import { ReviewQueue } from './ReviewQueue.tsx';
import { Runtime } from './Runtime.tsx';

const views: { view: OverviewState['view']; icon: IconName; label: string }[] = [
  { view: 'all', icon: 'search', label: 'Investigate' },
  { view: 'lessons', icon: 'book', label: 'Learn' },
  { view: 'runtime', icon: 'chart', label: 'Runtime' },
];

export function OverviewPage({ search, go }: { search: string; go: Go }) {
  const state = useMemo(() => parseOverview(search), [search]);
  const { view, sort, offset, selected, range, q, model, version, prompt } = state;
  const cohort = useMemo<api.CohortFilter>(() => ({ model, version, prompt }), [model, version, prompt]);
  const hasCohort = Boolean(model || version || prompt);
  const learn = view === 'lessons' || view === 'training';
  const active = learn ? 'lessons' : view === 'runtime' ? 'runtime' : 'all';
  const [now, setNow] = useState(Date.now);
  const [dialog, setDialog] = useState<'sql' | 'training' | null>(null);
  const { from, to } = resolveRange(range, now);
  const query = useCallback((signal: AbortSignal) => view === 'runtime'
    ? api.runtime(from, to, sort, signal, cohort)
    : api.overview(from, to, view, offset, q, signal, cohort), [view, from, to, sort, offset, q, cohort, now]);
  const { data, error } = useRead<api.Overview | api.Runtime>(query);
  const queue = data && 'counts' in data ? data : undefined;
  const current = queue?.sessions.find((r) => r.session_id === selected) ?? queue?.sessions[0];
  const id = text(current?.session_id);
  const readSignals = useMemo(() => !learn && id ? (signal: AbortSignal) => api.signals(id, signal) : null, [id, learn, now]);
  const signals = useRead(readSignals);

  function change(update: Partial<OverviewState>, replace = false) {
    go(overviewUrl({ ...state, offset: 0, selected: '', ...update }), { replace });
  }
  const open = (url: string) => go(url, { state: { from: overviewUrl({ ...state, selected: id }), label: 'Overview' } });
  const setRange = (range: TableRange) => { setNow(Date.now()); change({ range }); };
  const exportState = useMemo(() => {
    const conditions: Condition[] = [];
    if (model) conditions.push({ column: 'model', op: 'eq', value: model });
    if (prompt) conditions.push({ column: 'prompt_hash', op: 'contains', value: prompt });
    return { ...defaultState(SESSIONS), range, conditions };
  }, [range, model, prompt]);

  return (
    <div className="ov-page">
      <header className="ov-top">
        <div className="ov-topline">
          <h1>Agent trajectories</h1>
          <div className="ov-actions">
            {hasCohort && (
              <button
                type="button"
                className="btn small ov-cohort-active"
                title="Clear version/prompt cohort filter"
                onClick={() => change({ model: undefined, version: undefined, prompt: undefined })}
              >
                Cohort: {[model, version ? `v${version}` : '', prompt ? `#${prompt}` : ''].filter(Boolean).join(' · ')} ×
              </button>
            )}
            <RangePicker key={JSON.stringify(range)} range={range} onChange={setRange} />
            <button type="button" className="btn" title="Import" onClick={() => go('/agents/imports', { state: { from: window.location.pathname + search, label: 'Overview' } })}><Icon name="upload" /><span>Import</span></button>
            <button type="button" className="btn" aria-label="Refresh" title="Refresh" onClick={() => setNow(Date.now())}><Icon name="refresh" /></button>
            <button type="button" className="btn" disabled={!data} onClick={() => setDialog('sql')}><Icon name="code" />SQL</button>
          </div>
        </div>
        <nav className="ov-views" aria-label="Trajectory views">
          {views.map((v) => <button type="button" key={v.view} aria-current={active === v.view ? 'page' : undefined}
            onClick={() => change({ view: v.view, q: '' })}><Icon name={v.icon} />{v.label}</button>)}
          <span className="muted">{active === 'runtime' ? 'Calls by start time · includes sub-agents & OTel traces' : 'Task trees by last activity · automated triage + human calibration'}</span>
        </nav>
      </header>
      <div className="ov-body" key={active}>
        {error && <div className="error" role="alert">{error}</div>}
        {!data && !error && <p className="muted" role="status">Reading trajectories…</p>}
        {queue?.latest === null && <section className="imp-page ov-first" aria-label="Getting started">
          <h2>Inspect your first agent run</h2>
          <p>Follow a request through model replies and tool calls to see where it succeeded or went wrong.</p>
          <ImportMethods change={(channel) => open('/agents/imports?source=' + channel)} />
          <div className="ov-box ov-example">
            <div>
              <h3>Try a sample session</h3>
              <p>Preview a delivery assistant’s tool call without sharing any of your own files.</p>
            </div>
            <ol>
              <li><strong>Request</strong> When will order 1042 arrive?</li>
              <li><strong>Tool call</strong> <code>lookup_order</code></li>
              <li><strong>Response</strong> Your order is on the way and should arrive today.</li>
            </ol>
            <button className="btn primary" onClick={() => open('/agents/imports?sample=1')}>Preview sample <Icon name="chevron-right" /></button>
          </div>
        </section>}
        {queue && queue.latest !== null && view !== 'runtime' && <>
          {(queue.cohorts.length > 1 || hasCohort) && (
            <section className="ov-box ov-cohorts" aria-label="Version and prompt cohorts">
              <header className="ov-section">
                <h2>Version & prompt cohorts</h2>
                <span className="muted">Compare pass rate, suspect regressions and prefix-cache hit % across releases</span>
                {hasCohort && (
                  <button type="button" className="ov-link" onClick={() => change({ model: undefined, version: undefined, prompt: undefined })}>
                    Show all cohorts
                  </button>
                )}
              </header>
              <div className="ov-cohort-grid">
                {queue.cohorts.map((c) => {
                  const m = text(c.model);
                  const ver = text(c.runtime_version);
                  const ph = text(c.prompt_short);
                  const isSelected = model === m && (version ?? '') === ver && (prompt ?? '') === ph;
                  const total = Math.max(1, num(c.sessions));
                  const passPct = Math.round((100 * num(c.pass_like)) / total);
                  const suspect = num(c.suspect_failures);
                  const cache = c.cache_pct == null ? null : Number(c.cache_pct);
                  return (
                    <button
                      type="button"
                      key={`${m}|${ver}|${ph}`}
                      className={'ov-cohort-card' + (isSelected ? ' is-active' : '')}
                      aria-pressed={isSelected}
                      onClick={() => change(isSelected
                        ? { model: undefined, version: undefined, prompt: undefined }
                        : { model: m, version: ver || undefined, prompt: ph || undefined })}
                    >
                      <div className="ov-between">
                        <strong>{m}{ver ? ` · v${ver}` : ''}</strong>
                        {ph && <code>#{ph}</code>}
                      </div>
                      <div className="ov-cohort-stats">
                        <span><b>{num(c.sessions)}</b> runs</span>
                        <span className="ov-approved"><b>{passPct}%</b> clean/pass</span>
                        {suspect > 0 && <span className="ov-bad"><b>{suspect}</b> suspect</span>}
                        {cache !== null && (
                          <span className={cache < 50 ? 'ov-warn' : ''}>
                            <b>{cache}%</b> cache
                          </span>
                        )}
                        {c.p95_active_us != null && <span>p95 {duration(num(c.p95_active_us))}</span>}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}
          {learn
            ? <div className="ov-tools">
                <div className="ov-segment" aria-label="Learning material" role="group">
                  <button type="button" aria-pressed={view === 'lessons'} onClick={() => change({ view: 'lessons' })}>Lessons <b>{num(queue.counts.lessons)}</b></button>
                  <button type="button" aria-pressed={view === 'training'} onClick={() => change({ view: 'training' })}>Training set <b>{num(queue.counts.training)}</b></button>
                </div>
                {view === 'lessons' ? <form className="ov-search" key={q} onSubmit={(e) => {
                  e.preventDefault();
                  change({ q: String(new FormData(e.currentTarget).get('q')).trim() });
                }}>
                  <input type="search" name="q" aria-label="Find a lesson" placeholder="Search lessons, memories, tasks or reviews" maxLength={200} defaultValue={q} />
                  <button type="submit" className="btn"><Icon name="search" />Search</button>
                  {q && <button type="button" className="btn" onClick={() => change({ q: '' })}>Clear</button>}
                </form> : (
                  <div className="ov-actions">
                    {num(queue.counts.all) > 0 && (
                      <button type="button" className="btn" onClick={() => setDialog('training')}>
                        Dataset builder (RFT / DPO)
                      </button>
                    )}
                    <button className="btn primary" disabled={!num(queue.counts.training)} onClick={() => setDialog('training')}>
                      <Icon name="download" />Export training data
                    </button>
                  </div>
                )}
              </div>
            : <>
                <div className="ov-metrics" role="group" aria-label="Filter sessions">
                  {metrics.map(([key, label, note]) => <button type="button" key={key} className={'ov-metric ' + key} aria-pressed={view === key}
                    onClick={() => change({ view: key })}>
                    <span>{label}</span><strong>{num(queue.counts[key]).toLocaleString('en-US')}</strong>
                    <small>
                      {key === 'flags' ? num(queue.counts.scanned).toLocaleString('en-US') + ' scanned'
                        : key === 'pending' && num(queue.counts.suspect) > 0 ? `${num(queue.counts.suspect)} suspect / failed`
                        : note}
                    </small>
                  </button>)}
                </div>
                <div className="ov-tools">
                  <div className="ov-segment" role="group" aria-label="Automated triage filter">
                    <button type="button" aria-pressed={view === 'all'} onClick={() => change({ view: 'all' })}>All tasks</button>
                    <button type="button" aria-pressed={view === 'suspect'} onClick={() => change({ view: 'suspect' })}>
                      Suspect <span>& regressions </span><b>{num(queue.counts.suspect)}</b>
                    </button>
                    <button type="button" aria-pressed={view === 'clean'} onClick={() => change({ view: 'clean' })}>
                      Clean <span>& verified </span><b>{num(queue.counts.clean)}</b>
                    </button>
                  </div>
                  {(view === 'all' || view === 'pending' || view === 'suspect') && (
                    <form className="ov-search" key={view + ':' + q} onSubmit={(e) => {
                      e.preventDefault();
                      change({ q: String(new FormData(e.currentTarget).get('q')).trim() });
                    }}>
                      <input type="search" name="q" aria-label="Search tasks" placeholder="Filter tasks, prompts, models or outputs…" maxLength={200} defaultValue={q} />
                      <button type="submit" className="btn"><Icon name="search" />Filter</button>
                      {q && <button type="button" className="btn" onClick={() => change({ q: '' })}>Clear</button>}
                    </form>
                  )}
                </div>
              </>}
          <ReviewQueue queue={queue} view={view} offset={offset} query={q} current={current} signals={signals.data} signalError={signals.error}
            pick={(selected) => change({ selected, offset }, true)} page={(offset) => change({ offset })}
            open={open} reset={() => change({ view: q && learn ? 'lessons' : 'all', q: '' })} />
        </>}
        {data && 'totals' in data && <Runtime data={data} from={from} to={to} sort={sort} rank={(sort) => change({ sort })} zoom={setRange} open={open} />}
      </div>
      {data && dialog === 'sql' && <SqlDialog statements={[...data.sql, ...(signals.data?.sql ?? [])]} onClose={() => setDialog(null)} />}
      {dialog === 'training' && <ExportDialog trainingOnly def={SESSIONS} state={exportState} now={now} onClose={() => setDialog(null)} />}

    </div>
  );
}

const metrics = [
  ['all', 'All sessions', 'Main branches'],
  ['pending', 'Needs review', 'No clear outcome'],
  ['failed', 'Failed tasks', 'Reviewer confirmed'],
  ['success', 'Successful', 'Reviewer confirmed'],
  ['errors', 'Tool errors', 'Any failed call'],
  ['flags', 'Safety flags', ''],
] as const;

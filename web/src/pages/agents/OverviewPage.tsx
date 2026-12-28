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
  { view: 'all', icon: 'search', label: 'Diagnostics' },
  { view: 'runtime', icon: 'chart', label: 'Cost & Latency' },
  { view: 'lessons', icon: 'book', label: 'Datasets & Memory' },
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

  const tabNote = active === 'runtime'
    ? 'Prefix-cache hit %, token spend, p95 latency & correlated backend OTel spans'
    : learn
      ? 'Export auto-cleaned SFT / DPO datasets, track memory drift & expose verified lessons via MCP'
      : 'Spots hidden command failures, unsafe tool sequences & context compaction loss automatically';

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
                title="Clear model or version filter"
                onClick={() => change({ model: undefined, version: undefined, prompt: undefined })}
              >
                Release: {[model, version ? `v${version}` : '', prompt ? `#${prompt}` : ''].filter(Boolean).join(' · ')} ×
              </button>
            )}
            <RangePicker key={JSON.stringify(range)} range={range} onChange={setRange} />
            <button type="button" className="btn" title="Connect SDK, OTel or files" onClick={() => go('/agents/imports', { state: { from: window.location.pathname + search, label: 'Overview' } })}><Icon name="upload" /><span>Connect</span></button>
            <button type="button" className="btn" aria-label="Refresh" title="Refresh" onClick={() => setNow(Date.now())}><Icon name="refresh" /></button>
            <button type="button" className="btn" disabled={!data} onClick={() => setDialog('sql')}><Icon name="code" />SQL</button>
          </div>
        </div>
        <nav className="ov-views" aria-label="Trajectory views">
          {views.map((v) => <button type="button" key={v.view} aria-current={active === v.view ? 'page' : undefined}
            onClick={() => change({ view: v.view, q: '' })}><Icon name={v.icon} />{v.label}</button>)}
          <span className="muted">{tabNote}</span>
        </nav>
      </header>
      <div className="ov-body" key={active}>
        {error && <div className="error" role="alert">{error}</div>}
        {!data && !error && <p className="muted" role="status">Reading trajectories…</p>}
        {queue?.latest === null && <section className="imp-page ov-first" aria-label="Getting started">
          <h2>Connect your first agent</h2>
          <p>Instrument with a 1-line Python/JS SDK, point an existing OpenTelemetry exporter at Nereus, sync local Coding Agents, or inspect a file locally.</p>
          <ImportMethods change={(channel) => open('/agents/imports?source=' + channel)} />
          <div className="ov-box ov-example">
            <div>
              <h3>Try a sample session first</h3>
              <p>Inspect an order assistant’s tool calls and context window without uploading your own files.</p>
            </div>
            <ol>
              <li><strong>Request</strong> When will order 1042 arrive?</li>
              <li><strong>Tool call</strong> <code>lookup_order</code></li>
              <li><strong>Response</strong> Your order is on the way and should arrive today.</li>
            </ol>
            <button className="btn primary" onClick={() => open('/agents/imports?source=upload&sample=1')}>Preview sample <Icon name="chevron-right" /></button>
          </div>
        </section>}
        {queue && queue.latest !== null && view !== 'runtime' && <>
          {!learn && (
            <>
              <div className="ov-metrics ov-metrics-4" role="group" aria-label="Diagnostic summary cards">
                <button type="button" className="ov-metric all" aria-pressed={view === 'all'} onClick={() => change({ view: 'all' })}>
                  <span>All runs</span>
                  <strong>{num(queue.counts.all).toLocaleString('en-US')}</strong>
                  <small>{num(queue.counts.clean)} clean · {num(queue.counts.suspect)} need attention</small>
                </button>
                <button type="button" className={'ov-metric ' + (num(queue.counts.suspect) > 0 ? 'failed' : '')} aria-pressed={view === 'suspect'}
                  onClick={() => change({ view: 'suspect' })}>
                  <span>Needs attention</span>
                  <strong>{num(queue.counts.suspect).toLocaleString('en-US')}</strong>
                  <small>Tool errors, hidden failures or risks</small>
                </button>
                <button type="button" className={'ov-metric ' + (num(queue.counts.hidden) > 0 ? 'flags' : '')} aria-pressed={view === 'hidden'}
                  onClick={() => change({ view: 'hidden' })}>
                  <span>Hidden & sequence risks</span>
                  <strong>{num(queue.counts.hidden).toLocaleString('en-US')}</strong>
                  <small>Failed inner cmds or unsafe sequences</small>
                </button>
                <button type="button" className={'ov-metric ' + (num(queue.counts.context) > 0 ? 'flags' : '')} aria-pressed={view === 'context'}
                  onClick={() => change({ view: 'context' })}>
                  <span>Context & cache signals</span>
                  <strong>{num(queue.counts.context).toLocaleString('en-US')}</strong>
                  <small>Compactions, evicted repeats or &lt;50% cache</small>
                </button>
              </div>

              {(queue.cohorts.length > 1 || hasCohort) && (
                <section className="ov-box ov-cohorts" aria-label="Model and version comparison">
                  <header className="ov-section">
                    <div>
                      <h2>Release & model comparison</h2>
                      <span className="muted">Click a release to filter runs · compares clean rate, suspect issues & prefix-cache hit %</span>
                    </div>
                    {hasCohort && (
                      <button type="button" className="ov-link" onClick={() => change({ model: undefined, version: undefined, prompt: undefined })}>
                        Show all releases
                      </button>
                    )}
                  </header>
                  <div className="ov-cohort-grid">
                    {queue.cohorts.map((c) => {
                      const m = text(c.model);
                      const ver = text(c.runtime_version);
                      const ph = text(c.prompt_short);
                      const sameReleaseCount = queue.cohorts.filter((x) => text(x.model) === m && text(x.runtime_version) === ver).length;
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
                            {sameReleaseCount > 1 && ph && <code title="Distinct system prompt version">prompt #{ph}</code>}
                          </div>
                          <div className="ov-cohort-stats">
                            <span><b>{num(c.sessions)}</b> runs</span>
                            <span className="ov-approved"><b>{passPct}%</b> clean</span>
                            {suspect > 0 && <span className="ov-bad"><b>{suspect}</b> need check</span>}
                            {cache !== null && (
                              <span className={cache < 50 ? 'ov-warn' : ''}>
                                <b>{cache}%</b> cache hit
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

              <div className="ov-tools">
                <div className="ov-segment" role="group" aria-label="Quick view filter">
                  <button type="button" aria-pressed={view === 'all'} onClick={() => change({ view: 'all' })}>All</button>
                  <button type="button" aria-pressed={view === 'suspect'} onClick={() => change({ view: 'suspect' })}>
                    Attention <span>needed </span><b>{num(queue.counts.suspect)}</b>
                  </button>
                  <button type="button" aria-pressed={view === 'clean'} onClick={() => change({ view: 'clean' })}>
                    Clean <span>&amp; SFT-ready </span><b>{num(queue.counts.clean)}</b>
                  </button>
                </div>
                <form className="ov-search" key={view + ':' + q} onSubmit={(e) => {
                  e.preventDefault();
                  change({ q: String(new FormData(e.currentTarget).get('q')).trim() });
                }}>
                  <input type="search" name="q" aria-label="Search tasks" placeholder="Search tasks, prompts, models or outputs…" maxLength={200} defaultValue={q} />
                  <button type="submit" className="btn"><Icon name="search" />Search</button>
                  {q && <button type="button" className="btn" onClick={() => change({ q: '' })}>Clear</button>}
                </form>
                {num(queue.counts.clean) > 0 && (
                  <button type="button" className="btn" onClick={() => setDialog('training')}>
                    <Icon name="download" />Export SFT / DPO
                  </button>
                )}
              </div>
            </>
          )}
          {learn && (
            <div className="ov-tools">
              <div className="ov-segment" aria-label="Learning material" role="group">
                <button type="button" aria-pressed={view === 'lessons'} onClick={() => change({ view: 'lessons' })}>Saved lessons <b>{num(queue.counts.lessons)}</b></button>
                <button type="button" aria-pressed={view === 'training'} onClick={() => change({ view: 'training' })}>Approved runs <b>{num(queue.counts.training)}</b></button>
              </div>
              {view === 'lessons' ? <form className="ov-search" key={q} onSubmit={(e) => {
                e.preventDefault();
                change({ q: String(new FormData(e.currentTarget).get('q')).trim() });
              }}>
                <input type="search" name="q" aria-label="Find a lesson" placeholder="Search lessons, memories, tasks or reviews" maxLength={200} defaultValue={q} />
                <button type="submit" className="btn"><Icon name="search" />Search</button>
                {q && <button type="button" className="btn" onClick={() => change({ q: '' })}>Clear</button>}
              </form> : null}
              <div className="ov-actions">
                {num(queue.counts.all) > 0 && (
                  <button type="button" className="btn primary" onClick={() => setDialog('training')}>
                    <Icon name="download" />Dataset builder (SFT / RFT / DPO)
                  </button>
                )}
              </div>
            </div>
          )}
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

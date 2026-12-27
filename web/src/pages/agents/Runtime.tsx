import { useState } from 'react';
import type { Row } from '../../api/agents.ts';
import type { Ranking, Runtime as Data } from '../../api/overview.ts';
import { Icon } from '../../components/Icon.tsx';
import { elapsed, num, plural, stamp, text, tokens } from '../../lib/agents/format.ts';
import { callUrl, runtimeBins, taskName, when } from '../../lib/agents/overview.ts';

interface Props {
  data: Data;
  from: number;
  to: number;
  sort: Ranking;
  rank: (sort: Ranking) => void;
  zoom: (range: { from: number; to: number }) => void;
  open: (url: string) => void;
}

const label: Record<Ranking, string> = {
  tool: 'Tool latency · p95',
  model: 'Model latency · p95',
  tokens: 'Tokens',
  errors: 'Tool error rate',
  cache: 'Prefix cache hit',
};
const callsLabel: Record<Ranking, string> = {
  tool: 'Slowest tools',
  model: 'Slowest model requests',
  tokens: 'Largest model requests',
  errors: 'Latest tool errors',
  cache: 'Highest uncached-token requests',
};
const fmt = (v: unknown) => v == null ? '—' : tokens(num(v));
const metric = (r: Row, sort: Ranking) => {
  if (sort === 'errors') return num(r.completed) > 0 ? (num(r.errors) * 100) / num(r.completed) : null;
  if (sort === 'cache') return r.cache_hit_pct;
  return r[sort === 'tokens' ? sort : sort + '_p95'];
};
const format = (v: unknown, sort: Ranking) => v == null ? '—'
  : sort === 'tokens' ? fmt(v)
  : sort === 'errors' || sort === 'cache' ? Number(v).toFixed(1) + '%'
  : elapsed(v);

export function Runtime({ data, from, to, sort, rank, zoom, open }: Props) {
  const { totals: t, calls, tools = [] } = data;
  const [hover, setHover] = useState<number | null>(null);
  const bins = runtimeBins(from, to, data.buckets, data.trend);
  const max = sort === 'errors' || sort === 'cache' ? 100 : Math.max(1, ...data.trend.map((r) => num(metric(r, sort))));
  const selected = hover == null ? null : bins[hover];
  const count = { tool: 'timed_tools', model: 'timed', tokens: 'metered', errors: 'completed', cache: 'metered' }[sort];
  const caption = sort === 'tokens' ? 'Tokens processed' : label[sort];
  const summary = (b: typeof bins[number]) => `${stamp(b.from)} – ${stamp(b.to)} · ${format(metric(b.row ?? {}, sort), sort)} · ${plural(num(b.row?.[count]), 'call')}`;
  const cacheHit = t.cache_hit_pct == null ? null : Number(t.cache_hit_pct);
  const costUsd = t.cost_usd == null ? null : Number(t.cost_usd);

  return <>
    <div className="ov-metrics ov-stats" aria-label="Runtime metrics">
      {(['tool', 'model', 'tokens', 'errors'] as const).map((key) =>
        <button type="button" className="ov-metric" key={key} aria-pressed={sort === key} onClick={() => rank(key)}>
          <span>{label[key]}</span>
          <strong>{format(metric(t, key), key)}</strong>
          <small>{key === 'errors' ? `${num(t.errors)} of ${num(t.completed)} completed`
            : key === 'tool' ? `${num(t.timed_tools)} of ${plural(num(t.tools), 'call')} timed`
            : `${num(key === 'model' ? t.timed : t.metered)} of ${plural(num(t.requests), 'request')} ${key === 'model' ? 'timed' : 'metered'}`}</small>
        </button>)}
    </div>
    <div className="ov-charts">
      <section className="ov-box ov-trend">
        <div className="ov-between"><h2>{caption}</h2><small>Choose a bar to zoom in</small></div>
        <div className="ov-plot">
        <div className="ov-axis" aria-hidden="true"><span>{format(max, sort)}</span><span>{format(max / 2, sort)}</span><span>0</span></div>
        <div className="ov-hist" role="group" aria-label={caption} data-design-ignore="a bar is as wide as its time slot; the range picker does the same">
          {bins.map((b, i) => {
            const v = metric(b.row ?? {}, sort);
            return <button type="button" key={i} disabled={v == null || b.to <= b.from || b.to - b.from >= to - from}
              aria-label={summary(b)} onFocus={() => setHover(i)} onBlur={() => setHover(null)} onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)} onClick={() => zoom({ from: b.from, to: b.to })}>
              {v != null && <i style={{ height: Math.max(2, num(v) / max * 100) + '%' }} />}
            </button>;
          })}
        </div>
        </div>
        {selected ? <small>{summary(selected)}</small> : <div className="ov-between"><small>{stamp(from).slice(0, 16)}</small><small>{stamp(to).slice(0, 16)}</small></div>}
      </section>
      <section className="ov-box ov-usage">
        <div className="ov-between">
          <h2>Token & cache efficiency</h2>
          <button type="button" className="ov-link" aria-pressed={sort === 'cache'} onClick={() => rank(sort === 'cache' ? 'tool' : 'cache')}>
            {cacheHit == null ? 'Cache —' : `Cache hit ${cacheHit.toFixed(1)}%`}
          </button>
        </div>
        <div className="ov-cost-strip">
          <span>Est. cost <b>{costUsd == null ? '—' : `$${costUsd.toFixed(3)}`}</b></span>
          <span>TTFT p95 <b>{elapsed(t.ttft_p95)}</b></span>
        </div>
        {(['inputs', 'cached', 'written', 'outputs'] as const).map((key, i) =>
          <div className="ov-usage-row" key={key}>
            <span>{['New input', 'Cache read', 'Cache write', 'Output'][i]}</span>
            <span className="ov-track"><i style={{ width: Math.min(100, 100 * num(t[key]) / Math.max(1, num(t.tokens))) + '%', background: `var(--color-series-${i + 1})` }} /></span>
            <b title={text(t[key])}>{fmt(t[key])}</b>
          </div>)}
      </section>
    </div>
    {tools.length > 0 && (
      <section className="ov-box ov-tool-breakdown" aria-label="Tool reliability and latency">
        <header className="ov-section">
          <h2>Tool reliability & backend telemetry</h2>
          <span className="muted">Grouped across main and sub-agent sessions · click a tool to inspect all matching steps</span>
        </header>
        <div className="ov-tool-grid">
          {tools.map((tool) => {
            const name = text(tool.tool_name);
            const errPct = tool.error_pct == null ? 0 : Number(tool.error_pct);
            const traced = num(tool.traced_calls);
            return (
              <button
                type="button"
                key={name}
                className="ov-tool-card"
                onClick={() => open(`/agents/steps?f=${encodeURIComponent(`calls:contains:${name}`)}`)}
              >
                <div className="ov-between">
                  <strong>{name}</strong>
                  <span className="mono">{elapsed(tool.p95_us)} p95</span>
                </div>
                <div className="ov-row-meta">
                  <span>{plural(num(tool.calls), 'call')}</span>
                  <span className={errPct > 0 ? 'ov-bad' : 'ov-approved'}>{errPct.toFixed(1)}% error</span>
                  {traced > 0 && <span className="ag-otel-tag">{traced} OTel trace{traced === 1 ? '' : 's'}</span>}
                </div>
              </button>
            );
          })}
        </div>
      </section>
    )}
    <section className="ov-box ov-calls">
      <header className="ov-section"><h2>{callsLabel[sort]}</h2>
        <span className="muted">Up to 20 calls · select a call to inspect its timeline & backend traces</span></header>
      {calls.length === 0 && <div className="ov-empty"><h3>{sort === 'errors' ? 'No tool errors in this range' : 'No measured calls in this range'}</h3>
        <p>{sort === 'model' ? 'Model latency needs both the request and response timestamps.' : 'Choose another metric or a wider time range.'}</p></div>}
      {calls.map((r) => <button type="button" key={text(r.session_id) + ':' + text(r.seq)} className="ov-call" onClick={() => open(callUrl(r))}>
        <time>{when(r.ts)}</time>
        <div>
          <strong className="ov-clip" title={taskName(r)}>{taskName(r)}</strong>
          <small className="ov-clip" title={text(r.resource) || undefined}>
            {r.session_id !== r.root_id && (text(r.agent_name) || 'Sub-agent') + ' · '}Turn {text(r.turn)} · Step {text(r.step)}
            {r.resource ? ' · ' + text(r.resource) : ''}
            {text(r.trace_id) ? ` · trace:${text(r.trace_id).slice(0, 8)}` : ''}
          </small>
        </div>
        <span className="ov-clip">
          {text(r.name || r.model) || 'Model'}
          {r.status === 'error' && <span className="ov-bad"> · failed</span>}
          {sort === 'cache' && r.cache_pct != null && <span className="ov-warn"> · {Number(r.cache_pct)}% hit</span>}
        </span>
        <b>{sort === 'tokens' || sort === 'cache' ? fmt(sort === 'cache' ? r.uncached_tokens : r.tokens) : elapsed(r.duration_us)}</b>
        <Icon name="chevron-right" />
      </button>)}
    </section>
  </>;
}

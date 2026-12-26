import { useCallback, useEffect, useRef, useState } from 'react';
import type { Statement } from '../../api/agents.ts';
import { timeline } from '../../api/overview.ts';
import { elapsed, num, plural, text, timeOf } from '../../lib/agents/format.ts';
import type { Branch } from '../../lib/agents/lanes.ts';
import { stepKey, turnKey } from '../../lib/agents/select.ts';
import type { Go } from '../../Root.tsx';
import { TraceInline } from './TraceInline.tsx';
import { useRead } from './useRead.ts';

interface Props {
  branch: Branch;
  turn: number;
  focus: number;
  select: (key: string) => void;
  childAt: (seq: number) => Branch | null;
  setSql: (sql: Statement[]) => void;
  go?: Go;
}

/** Siblings are placed on a shared clock. A link requires the next request to include that tool result. */
export function TimelinePane({ branch, turn, focus, select, childAt, setSql, go }: Props) {
  const [offset, setOffset] = useState<number | null>(null);
  const selected = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLHeadingElement>(null);
  const { data, error } = useRead(useCallback((signal: AbortSignal) =>
    timeline(branch.sid, turn, offset ?? 0, offset == null ? focus : 0, signal), [branch.sid, turn, offset, focus]));
  useEffect(() => {
    setSql(data?.sql ?? []);
    if (!data) return;
    const anchor = selected.current ?? top.current;
    anchor?.scrollIntoView({ block: 'nearest' });
  }, [data, setSql]);

  const first = data?.events[0];
  const start = timeOf(first?.first_at) ?? 0;
  const span = Math.max(0, (timeOf(first?.last_at) ?? start) - start);
  const total = num(first?.total);
  const pos = num(first?.page_start);
  const llmUs = num(first?.llm_us);
  const toolWallUs = num(first?.tool_wall_us);
  const subagentWallUs = num(first?.subagent_wall_us);
  const extToolUs = Math.max(0, toolWallUs - subagentWallUs);
  const maxParallelExtUs = data?.events.reduce(
    (m, r) => (r.kind === 'tool_call' && text(r.name) !== 'Agent' ? Math.max(m, num(r.duration_us)) : m),
    0,
  ) ?? 0;
  const measuredWall = llmUs + extToolUs + subagentWallUs;
  const pct = (part: number) => (measuredWall > 0 ? Math.round((100 * part) / measuredWall) : 0);

  return <div className="ag-pane tl-pane">
    <h2 ref={top}>Turn {turn} · Timeline{branch.parent ? ' · ' + branch.name : ''}</h2>
    <p className="ag-pmeta">Bars share a clock. A diamond marks the last tool result included in the next request. Dashed links use inferred context.</p>
    {error && <div className="error" role="alert">{error}</div>}
    {!error && !data && <p className="muted">Reading calls…</p>}
    {data && !total && <p className="muted">No calls recorded in this turn.</p>}
    {data && total > 0 && <>
      {measuredWall > 0 && (
        <div className="tl-attrib" aria-label="Critical-path wait attribution">
          <div className="ov-between">
            <strong>Critical-path wait attribution</strong>
            <small>
              Model inference {elapsed(llmUs)} ({pct(llmUs)}%)
              {extToolUs === 0 && subagentWallUs > 0 && maxParallelExtUs > 0
                ? ` · Sub-agent bottleneck ${elapsed(subagentWallUs)} (${pct(subagentWallUs)}%, overlaps ${elapsed(maxParallelExtUs)} tool I/O)`
                : ` · Tool I/O ${elapsed(extToolUs)} (${pct(extToolUs)}%)${subagentWallUs > 0 ? ` · Sub-agent wait ${elapsed(subagentWallUs)} (${pct(subagentWallUs)}%)` : ''}`}
            </small>
          </div>
          <div className="tl-attrib-bar">
            {llmUs > 0 && <i className="is-llm" style={{ width: `${Math.max(3, pct(llmUs))}%` }} title={`Model inference ${elapsed(llmUs)}`} />}
            {extToolUs > 0 && <i className="is-tool" style={{ width: `${Math.max(3, pct(extToolUs))}%` }} title={`Tool I/O ${elapsed(extToolUs)}`} />}
            {subagentWallUs > 0 && <i className="is-sub" style={{ width: `${Math.max(3, pct(subagentWallUs))}%` }} title={`Sub-agent ${elapsed(subagentWallUs)}`} />}
          </div>
        </div>
      )}
      <div className="tl-legend"><span>Model</span><span>Tool</span><span>Failed tool</span><span>— Time unknown</span></div>
      <div className="tl-scale"><b>{plural(total, 'call')}</b><div className="ov-between"><span>0</span><span>{elapsed(span * 1000)}</span></div><span>Duration</span></div>
      {data.events.map((r) => {
        const seq = num(r.seq);
        const tool = r.kind === 'tool_call';
        const child = tool ? childAt(seq) : null;
        const left = 100 * ((timeOf(r.ts) ?? start) - start) / Math.max(1, span);
        const width = Math.min(100 - left, num(r.duration_us) / Math.max(1, span) / 10);
        const active = seq === focus;
        const traceId = text(r.trace_id);
        return <div key={seq} ref={active ? selected : null} className={'tl-row' + (active ? ' is-focus' : '')}>
          <button className={'tl-event ' + (tool ? r.status === 'error' ? 'bad' : 'tool' : 'model')}
            onClick={() => select(stepKey(branch.sid, num(r.parent_seq ?? seq)))} title={text(r.resource || r.name)}>
            <span className="ov-clip">{tool ? '↳ ' + text(r.name) : 'Step ' + text(r.step)}</span>
            <span className="tl-rail">
              <i className={r.duration_us == null ? 'unknown' : ''} style={{ left: left + '%', width: width + '%' }} />
            </span>
            <span>{elapsed(r.duration_us)}</span>
          </button>
          {(!tool && r.ttft_us != null) && (
            <div className="tl-link"><span>TTFT {elapsed(r.ttft_us)}</span></div>
          )}
          {tool && <div className="tl-link">
            {text(r.resource) && <span className="ov-clip" title={text(r.resource)}>{text(r.resource)}</span>}
            {child?.turns.length ? <button className="ov-link" onClick={() => select(turnKey(child.sid, child.turns[0]!.no))}>Open {child.name}</button> : null}
            {r.next_seq != null && <button className={'ov-link' + (num(r.exact_input) ? '' : ' inferred')}
              onClick={() => select(stepKey(branch.sid, num(r.next_seq)))}>
              {num(r.last_result) === 1 && '◆ Last result · '}→ Step {num(r.step) + 1}{!num(r.exact_input) && ' (inferred)'}
            </button>}
            {r.gap_to_previous_us != null && <span className="tl-tail">Finished {elapsed(r.gap_to_previous_us)} after the previous result · {num(r.siblings)} results {num(r.exact_input) ? 'in the next request' : 'inferred'}</span>}
            {traceId && <TraceInline traceId={traceId} go={go} />}
          </div>}
        </div>;
      })}
      {total > data.pageSize && <div className="tl-pages">
        <button className="btn" disabled={!pos} onClick={() => setOffset(Math.max(0, pos - data.pageSize))}>Previous</button>
        {pos + 1}–{pos + data.events.length} of {total}
        <button className="btn" disabled={pos + data.pageSize >= total} onClick={() => setOffset(pos + data.pageSize)}>Next</button>
      </div>}
    </>}
  </div>;
}

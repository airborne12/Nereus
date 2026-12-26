import { useCallback, useState } from 'react';
import type { Statement } from '../../api/agents.ts';
import { telemetry } from '../../api/overview.ts';
import { elapsed, num, text } from '../../lib/agents/format.ts';
import type { Go } from '../../Root.tsx';
import { useRead } from './useRead.ts';

interface Props {
  traceId: string;
  go?: Go;
  onSql?: (sql: Statement[]) => void;
}

/** Inline cross-layer drill-down from an agent event's trace_id into Doris `otel_traces` and `otel_logs`. */
export function TraceInline({ traceId, go, onSql }: Props) {
  const [open, setOpen] = useState(false);
  const query = useCallback((signal: AbortSignal) => {
    if (!open) return Promise.resolve(null);
    return telemetry([traceId], signal).then((res) => {
      onSql?.(res.sql);
      return res;
    });
  }, [open, traceId, onSql]);
  const { data, error } = useRead(open ? query : null);
  const searchUrl = `/search?source=traces&where=${encodeURIComponent(`trace_id:${traceId}`)}`;

  return (
    <div className="ag-otel" onClick={(e) => e.stopPropagation()}>
      <div className="ag-otel-bar">
        <span className="ag-otel-tag" title={`trace_id ${traceId}`}>OTel Trace · <code>{traceId.slice(0, 12)}…</code></span>
        <button type="button" className="ov-link" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide backend spans' : 'Inspect backend spans & logs'}
        </button>
        {go && (
          <button type="button" className="ov-link" onClick={() => go(searchUrl)}>
            Open Trace Search →
          </button>
        )}
      </div>
      {open && (
        <div className="ag-otel-body">
          {error && <div className="error" role="alert">{error}</div>}
          {!data && !error && <p className="muted small">Querying Doris otel_traces & otel_logs…</p>}
          {data && data.spans.length === 0 && data.logs.length === 0 && (
            <p className="muted small">No backend spans recorded in otel_traces for this trace ID.</p>
          )}
          {data && data.spans.length > 0 && (
            <div className="ag-otel-spans" role="region" aria-label="Backend trace spans">
              {data.spans.map((s) => {
                const bad = text(s.status_code).includes('ERROR');
                return (
                  <div key={text(s.span_id)} className={'ag-otel-span' + (bad ? ' is-bad' : '')}>
                    <b>{text(s.service_name)}</b>
                    <code>{text(s.span_name)}</code>
                    <span className="mono">{elapsed(s.duration)}</span>
                    {bad && <span className="ag-pill bad">{text(s.status_message) || 'ERROR'}</span>}
                  </div>
                );
              })}
            </div>
          )}
          {data && data.logs.length > 0 && (
            <div className="ag-otel-logs" role="region" aria-label="Correlated backend logs">
              {data.logs.map((l, i) => (
                <div key={i} className="ag-otel-log">
                  <span className={text(l.severity_text) === 'ERROR' ? 'ov-bad' : 'muted'}>[{text(l.severity_text)}]</span>
                  <b>{text(l.service_name)}</b>
                  <code>{text(l.body)}</code>
                </div>
              ))}
            </div>
          )}
          {data && data.spans.length > 0 && (
            <small className="muted">
              {num(data.spans.length)} span(s) across {new Set(data.spans.map((s) => text(s.service_name))).size} service(s) in the same Doris database
            </small>
          )}
        </div>
      )}
    </div>
  );
}

import { useCallback, useState } from 'react';
import type { Statement } from '../../api/agents.ts';
import { contextLoss } from '../../api/overview.ts';
import { num, text } from '../../lib/agents/format.ts';
import { cutKey, stepKey } from '../../lib/agents/select.ts';
import { useRead } from './useRead.ts';

interface Props {
  sessionId: string;
  select: (key: string) => void;
  onSql?: (sql: Statement[]) => void;
}

/** Paper 3.3.1 context reconstruction: locates dropped constraints across compactions and repeated calls after eviction. */
export function ContextLossPanel({ sessionId, select, onSql }: Props) {
  const [draft, setDraft] = useState('');
  const [term, setTerm] = useState('');
  const query = useCallback((signal: AbortSignal) => contextLoss(sessionId, term, signal).then((res) => {
    onSql?.(res.sql);
    return res;
  }), [sessionId, term, onSql]);
  const { data, error } = useRead(query);

  return (
    <section className="ag-io ag-amnesia" aria-label="Compaction amnesia diagnosis">
      <h3>
        <b>Context loss & amnesia check</b>
        <span>verify whether earlier constraints or tool outputs survived summarization</span>
      </h3>
      <form className="ag-amnesia-form" onSubmit={(e) => { e.preventDefault(); setTerm(draft.trim()); }}>
        <input
          type="search"
          aria-label="Search dropped context"
          placeholder="Search dropped constraint, header, path or token (e.g. X-Legacy-Token)…"
          value={draft}
          maxLength={200}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" className="btn small">Trace context</button>
        {term && <button type="button" className="btn small" onClick={() => { setDraft(''); setTerm(''); }}>Clear</button>}
      </form>
      {error && <div className="error" role="alert">{error}</div>}
      {!data && !error && <p className="muted small">Checking dropped context ranges…</p>}
      {data && data.repeats.length > 0 && (
        <div className="ag-amnesia-block">
          <h4>Repeated lookups caused by context eviction ({data.repeats.length})</h4>
          {data.repeats.map((r) => {
            const branch = text(r.session_id);
            return (
              <div key={`${branch}:${num(r.seq)}`} className="ag-amnesia-item">
                <div>
                  <code>{text(r.name)} {text(r.resource)}</code>
                  <span className="ag-pill warn">Result evicted</span>
                </div>
                <div className="ag-amnesia-links">
                  <button type="button" className="ov-link" onClick={() => select(stepKey(branch, num(r.prior_call_seq)))}>
                    First ran at Step {text(r.prior_step)}
                  </button>
                  {r.compaction_seq != null && (
                    <><span>→</span><button type="button" className="ov-link ov-warn" onClick={() => select(cutKey(branch, num(r.compaction_seq)))}>
                      Evicted at Compaction
                    </button></>
                  )}
                  <span>→</span>
                  <button type="button" className="ov-link" onClick={() => select(stepKey(branch, num(r.parent_seq)))}>
                    Re-queried at Step {text(r.step)}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {data && (
        <div className="ag-amnesia-block">
          <h4>{term ? `Dropped blocks matching “${term}” (${data.dropped.length})` : `Dropped user & tool messages (${data.dropped.length})`}</h4>
          {data.dropped.length === 0 && (
            <p className="muted small">{term ? `No dropped message matched “${term}”.` : 'No dropped context blocks recorded.'}</p>
          )}
          {data.dropped.slice(0, term ? 15 : 6).map((d) => {
            const branch = text(d.session_id);
            const kept = num(d.kept_in_summary) === 1;
            return (
              <div key={`${branch}:${num(d.msg_seq)}:${num(d.dropped_before_seq)}`} className="ag-amnesia-item">
                <div className="ov-between">
                  <span>
                    <b className="ag-role">{text(d.msg_role)}</b>
                    {d.origin_turn != null && <small> Turn {text(d.origin_turn)}{d.origin_step ? ` · Step ${text(d.origin_step)}` : ''}</small>}
                  </span>
                  {term && (
                    <span className={kept ? 'ag-pill ok' : 'ag-pill bad'}>
                      {kept ? 'Preserved in summary' : 'Lost in summary'}
                    </span>
                  )}
                </div>
                <p className="ov-snippet">{text(d.excerpt)}</p>
                <div className="ag-amnesia-links">
                  {d.origin_seq != null && d.origin_step != null && (
                    <button type="button" className="ov-link" onClick={() => select(stepKey(branch, num(d.origin_seq)))}>
                      Origin Step {text(d.origin_step)}
                    </button>
                  )}
                  {d.compaction_seq != null ? (
                    <button type="button" className="ov-link ov-warn" onClick={() => select(cutKey(branch, num(d.compaction_seq)))}>
                      Dropped at Compaction before Step {text(d.dropped_before_step)}
                    </button>
                  ) : (
                    <button type="button" className="ov-link ov-warn" onClick={() => select(stepKey(branch, num(d.dropped_before_seq)))}>
                      Truncated before Step {text(d.dropped_before_step)}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

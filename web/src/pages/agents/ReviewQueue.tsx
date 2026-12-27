import { useRef, useState } from 'react';
import type { Row } from '../../api/agents.ts';
import type { Filter, Overview, Signals } from '../../api/overview.ts';
import { Outcome } from '../../components/agents/Outcome.tsx';
import { TraceInline } from '../../components/agents/TraceInline.tsx';
import { CopyButton } from '../../components/CopyButton.tsx';
import { Icon } from '../../components/Icon.tsx';
import { num, plural, text } from '../../lib/agents/format.ts';
import { memoryUrl, sourceOf, stateLabel, stateTone } from '../../lib/agents/memories.ts';
import { evidenceKey, taskName, triageInfo, when } from '../../lib/agents/overview.ts';
import { sessionUrl } from '../../lib/agents/pages.ts';
import { judgmentLabel, riskKey } from '../../lib/agents/risks.ts';
import { stepKey } from '../../lib/agents/select.ts';
import { serializeSeqState } from '../../lib/agents/sequences.ts';
import { DEFAULT_PRESET } from '../../lib/agents/table.ts';

type Open = (url: string) => void;
interface Props {
  queue: Overview;
  view: Filter;
  offset: number;
  query: string;
  current?: Row;
  signals?: Signals;
  signalError?: string;
  pick: (id: string) => void;
  page: (offset: number) => void;
  open: Open;
  reset: () => void;
}

const labels: Record<Filter, string> = {
  all: 'Review queue',
  pending: 'Needs review',
  suspect: 'Suspect & failed tasks',
  failed: 'Failed tasks',
  success: 'Successful tasks',
  clean: 'Clean & verified tasks',
  flags: 'Sessions with safety flags',
  errors: 'Sessions with tool errors',
  lessons: 'Saved lessons',
  training: 'Approved sessions',
};

export function ReviewQueue({ queue, view, offset, query, current, signals, signalError, pick, page, open, reset }: Props) {
  const learn = view === 'lessons' || view === 'training';
  const total = num(queue.counts[view]);
  const { pageSize, sessions, pairs, memories } = queue;
  const end = offset + sessions.length;
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [showMcp, setShowMcp] = useState(false);
  const mcpUrl = `${window.location.origin}/api/agents/mcp`;
  const mcpSnippet = JSON.stringify({
    mcpServers: {
      nereus: {
        type: 'http',
        url: mcpUrl,
        headers: { Authorization: 'Bearer <YOUR_NEREUS_API_KEY>' },
      },
    },
  }, null, 2);

  function choose(id: string) {
    pick(id);
    if (window.matchMedia('(width < 66rem)').matches) panel.current?.scrollIntoView({ block: 'start' });
  }
  return <>
    <div className="ov-split">
      <section className="ov-box ov-queue" ref={list} aria-label={labels[view]}>
        <header className="ov-section">
          <h2>{labels[view]}</h2>
          <span className="muted">{total ? `${Math.min(offset + 1, total)}–${Math.min(end, total)} of ${total.toLocaleString('en-US')}` : '0 sessions'}</span>
          {(offset > 0 || total > pageSize) && <div className="ov-pager">
            <button className="btn small" aria-label="Previous sessions" disabled={!offset} onClick={() => page(Math.max(0, offset - pageSize))}>‹</button>
            <button className="btn small" aria-label="Next sessions" disabled={end >= total} onClick={() => page(offset + pageSize)}>›</button>
          </div>}
        </header>
        {sessions.length === 0 && <div className="ov-empty">
          <h3>{offset ? 'No more sessions' : !num(queue.counts.all) ? 'No sessions in this range' : 'No matches yet'}</h3>
          <p>{offset ? 'The results may have changed since you opened this page.'
            : queue.latest ? 'Your latest session was active ' + when(queue.latest.last_event_at) + '. Widen the time range or open it directly.'
            : !num(queue.counts.all) ? 'Choose a wider time range or clear the current filters.'
            : query ? 'No saved record matched “' + query + '”. Try a shorter phrase.'
            : learn ? 'Open a session and review a step to save a lesson, or use Dataset builder for auto-clean RFT/DPO exports.'
            : view === 'flags' ? 'Only scanned sessions can have rule matches.' : 'Try another filter or time range.'}</p>
          {queue.latest && <button className="btn primary" onClick={() => open(sessionUrl(text(queue.latest!.session_id), null))}>
            Open latest session</button>}
          {(view !== 'all' || offset > 0 || query) && <button className="btn" onClick={reset}>{query && learn ? 'Show all lessons' : 'Show all sessions'}</button>}
        </div>}
        {sessions.map((row) => {
          const id = text(row.session_id);
          const triage = row.outcome === 'unreviewed' ? triageInfo(row.auto_triage) : null;
          const cachePct = row.cache_pct == null ? null : Number(row.cache_pct);
          return <button type="button" className="ov-row" aria-pressed={row === current} key={id} onClick={() => choose(id)}>
            <span className="ov-row-head">
              <strong title={taskName(row)}>{taskName(row)}</strong>
              <Outcome value={row.outcome} />
            </span>
            {view === 'lessons' && <span className="ov-excerpt">{text(row.lesson)}</span>}
            <span className="ov-row-meta">
              <time>{when(learn ? row.reviewed_at : row.last_event_at)}</time>
              {learn ? <span className="ov-clip">{text(row.task_key) || text(row.reviewed_by)}</span> : <>
                {triage && <span className={triage.tone === 'bad' ? 'ov-bad' : triage.tone === 'warn' ? 'ov-warn' : triage.tone === 'ok' ? 'ov-approved' : ''}>{triage.label}</span>}
                <span>{plural(num(row.steps), 'step')}</span>
                {num(row.compactions) > 0 && <span>{plural(num(row.compactions), 'compaction')}</span>}
                {num(row.tool_errors) > 0 && <span className="ov-bad">{plural(num(row.tool_errors), 'error')}</span>}
                {num(row.safety_risks) > 0 && <span className="ov-warn">{plural(num(row.safety_risks), 'flag')}</span>}
                {cachePct !== null && cachePct < 45 && <span className="ov-warn">cache {cachePct}%</span>}
              </>}
              {num(row.training) === 1 && <span className="ov-approved">Training</span>}
            </span>
          </button>;
        })}
      </section>
      <div className="ov-box ov-detail" ref={panel}>
        <button className="ov-link ov-mobile" onClick={() => list.current?.scrollIntoView()}>↑ Back to list</button>
        {current
          ? <Evidence key={text(current.session_id)} row={current} signals={signals} error={signalError} open={open} learn={learn} />
          : <div className="ov-empty"><h3>{learn ? 'Review a step to reuse it' : 'Inspect a session'}</h3>
              <p>{learn ? 'A lesson links to the model step behind it. Attempts with matching task keys or identical prompts pair automatically.'
                : 'Automated triage surfaces flags and unrecovered errors first; a reviewer calibrates the final task outcome.'}</p></div>}
      </div>
    </div>
    {learn && (
      <section className="ov-box ov-memories" aria-label="Agent memories and MCP outlet">
        <header className="ov-section">
          <div>
            <h2>Agent memories & live MCP outlet ({memories.length})</h2>
            <span className="muted">Captured from agent memory stores · validity updated incrementally by fold judges as new sessions read them</span>
          </div>
          <div className="ov-actions">
            <button type="button" className="btn small" aria-expanded={showMcp} onClick={() => setShowMcp(!showMcp)}>
              <Icon name="code" />{showMcp ? 'Hide MCP config' : 'Connect Agent via MCP'}
            </button>
            <button type="button" className="ov-link" onClick={() => open('/agents/memories')}>
              All memories <Icon name="chevron-right" />
            </button>
          </div>
        </header>
        {showMcp && (
          <div className="ov-mcp-box">
            <div className="ov-between">
              <small>Agents call <code>trajectory_search</code> and <code>trajectory_read</code> over JSON-RPC HTTP to retrieve verified past trajectories and lessons directly at runtime:</small>
              <CopyButton className="btn small" text={mcpSnippet}><Icon name="copy" />Copy MCP JSON</CopyButton>
            </div>
            <pre className="ov-snippet">{mcpSnippet}</pre>
          </div>
        )}
        {memories.length === 0 ? (
          <p className="muted ov-pad">No agent memories captured yet. Run <code>capture-memories.ts</code> to track memory provenance and validity.</p>
        ) : (
          <div className="ov-mem-list">
            {memories.map((m) => {
              const ref = { agent: text(m.agent), scope: text(m.scope), name: text(m.name) };
              const tone = stateTone(m.still_valid);
              const src = sourceOf(m);
              return (
                <div key={`${ref.agent}/${ref.scope}/${ref.name}`} className="ov-mem-row">
                  <button type="button" className="ov-mem-main" onClick={() => open(memoryUrl(ref))}>
                    <strong>{ref.name}</strong>
                    <span className={tone === 'dim' ? 'ag-dim' : `ag-pill ${tone}`}>{stateLabel(m.still_valid)}</span>
                    <small className="ov-clip">{text(m.description) || `${ref.agent} · ${ref.scope}`}</small>
                  </button>
                  {src.root ? (
                    <button type="button" className="ov-link" onClick={() => open(sessionUrl(src.root!, null))}>
                      Source: {src.text} <Icon name="chevron-right" />
                    </button>
                  ) : <small className="muted">{src.text}</small>}
                </div>
              );
            })}
          </div>
        )}
      </section>
    )}
    {learn && <section className="ov-box ov-pairs">
      <header className="ov-section"><h2>Same task, different outcomes</h2><span className="muted">Latest failed and successful attempts per task key or shared prompt · up to 10 pairs</span></header>
      {!pairs.length && <p className="muted">Pairs appear automatically when two runs share a task key or identical prompt with opposite outcomes.</p>}
      {pairs.map((p) => <button className="ov-pair" key={text(p.task_key) + ':' + text(p.failed_id)}
        onClick={() => open('/agents/compare?' + new URLSearchParams({ a: text(p.failed_id), b: text(p.success_id) }))}>
        <Icon name="route" /><b className="ov-clip">{text(p.task_key)}</b><Outcome value="failed" /><span>vs</span><Outcome value="success" />
        <span className="ov-link">Compare steps <Icon name="chevron-right" /></span>
      </button>)}
    </section>}
  </>;
}

function Evidence({ row, signals, error, open, learn }: { row: Row; signals?: Signals; error?: string; open: Open; learn: boolean }) {
  const id = text(row.session_id);
  const evidence = evidenceKey(row);
  const step = (r: Row, seq: unknown = r.seq) => open(sessionUrl(id, stepKey(text(r.session_id), num(seq))));
  const flags = num(row.safety_risks);
  const triage = row.outcome === 'unreviewed' ? triageInfo(row.auto_triage) : null;
  const ph = text(row.prompt_hash);
  return <>
    <header className="ov-section">
      <h2>{learn ? 'Review record' : 'Session evidence'}</h2>
      <button className="btn primary" onClick={() => open(sessionUrl(id, evidence))}>Open session <Icon name="chevron-right" /></button>
    </header>
    <div className="ov-content">
      <h3>{taskName(row)}</h3>
      <div className="ov-row-meta">
        <Outcome value={row.outcome} />
        {triage && <span className={triage.tone === 'bad' ? 'ov-bad' : triage.tone === 'warn' ? 'ov-warn' : 'ov-approved'}>{triage.label}</span>}
        <span>{text(row.model) || 'Model unknown'}{row.runtime_version ? ` · v${text(row.runtime_version)}` : ''}</span>
        {ph && <code title={`prompt_hash ${ph}`}>#{ph.slice(0, 8)}</code>}
        <span>{plural(num(row.turns), 'turn')}</span>
        {num(row.compactions) > 0 && <span>{plural(num(row.compactions), 'compaction')}</span>}
        {num(row.subagents) > 0 && <span>{plural(num(row.subagents), 'sub-agent')}</span>}
        {row.cache_pct != null && <span>cache {Number(row.cache_pct)}%</span>}
      </div>
      {row.outcome === 'outdated' && <p className="ov-warn">The capture changed. Review it again before reusing the conclusion.</p>}
      {text(row.lesson) && <div className="ov-lesson">
        <div className="ov-between"><h4>Lesson</h4><CopyButton className="btn small" text={text(row.lesson)}><Icon name="copy" />Copy lesson</CopyButton></div>
        <p>{text(row.lesson)}</p>
      </div>}
      {text(row.reason) && <div className="ov-review">
        <div className="ov-between"><h4>Reviewer’s conclusion</h4>
          {evidence && <button className="ov-link" onClick={() => open(sessionUrl(id, evidence))}>{row.evidence_session_id !== id ? 'Sub-agent · ' : ''}Step {text(row.evidence_step)} <Icon name="chevron-right" /></button>}</div>
        <p>{text(row.reason)}</p>
        <small>{text(row.reviewed_by)} · {when(row.reviewed_at)}{row.task_key ? ' · ' + text(row.task_key) : ''}</small>
      </div>}
      <div className="ov-text"><h4>First request</h4><p>{text(row.first_input) || 'No user text captured'}</p></div>
      <div className="ov-text"><div className="ov-between"><h4>Latest assistant text</h4>
        {signals?.last && <button className="ov-link" onClick={() => step(signals.last!)}>Final step {text(signals.last.step)} <Icon name="chevron-right" /></button>}</div>
        <p>{text(row.last_output) || 'No assistant text captured'}</p></div>
      {!learn && <>
        <div className="ov-between ov-signals"><h4>Signals to check</h4>
          {flags ? <button className="ov-link ov-warn" onClick={() => open(sessionUrl(id, null, null, 'first'))}>{plural(flags, 'safety flag')} <Icon name="chevron-right" /></button>
            : <small>{row.safety_risks == null ? 'Safety scan unavailable' : 'No safety flags'}</small>}
        </div>
        {error && <div role="alert" className="error">{error}</div>}
        {!signals && !error && <p className="muted">Checking steps…</p>}
        {signals?.flags.map((flag) =>
          <button className="ov-flag" key={riskKey(flag)} onClick={() => open(sessionUrl(id, null, null, riskKey(flag)))}>
            <span><strong>{flag.rule_name}</strong><small>Rule v{flag.rule_version} · {judgmentLabel(flag.judgment)}</small></span><Icon name="chevron-right" />
          </button>)}
        {signals && !signals.failures.length && !signals.violations.length && <p className="muted">No recorded tool errors or step violations.</p>}
        {signals?.failures.map((r) => {
          const toolName = text(r.name);
          const targetWord = text(r.resource).split(/[\s/]+/).filter(Boolean).at(-1) ?? '';
          const seqUrl = `/agents/sequences${serializeSeqState({
            range: { preset: DEFAULT_PRESET },
            start: 'failed',
            pattern: [{ kind: 'call', tool: toolName, status: 'failed', ...(targetWord ? { has: targetWord.slice(0, 32) } : {}) }],
            sort: 'time',
            dir: 'desc',
          })}`;
          const judgeUrl = `/agents/judges/new?${new URLSearchParams({ tool: toolName, status: 'error', ...(targetWord ? { has: targetWord.slice(0, 32) } : {}) })}`;
          return (
            <div className="ov-signal" key={text(r.session_id) + ':' + text(r.seq)}>
              <div className="ov-between">
                <button className="ov-link" onClick={() => step(r, r.parent_seq)}>
                  <i className="ov-dot" />{r.session_id !== id ? 'Sub-agent · ' : ''}Step {text(r.step)} · {toolName} failed
                </button>
                <span className="ag-flywheel">
                  <button type="button" className="ov-link" onClick={() => open(seqUrl)}>Mine sequence</button>
                  <button type="button" className="ov-link" onClick={() => open(judgeUrl)}>Draft Judge</button>
                </span>
              </div>
              <div className="ov-snippet">{text(r.error) || text(r.resource) || 'Tool reported an error'}</div>
              {r.retry_seq != null && <button className="ov-link ov-approved" onClick={() => step(r, r.retry_seq)}>Same call succeeded at step {text(r.retry_step)} <Icon name="chevron-right" /></button>}
              {text(r.trace_id) && <TraceInline traceId={text(r.trace_id)} go={open} />}
            </div>
          );
        })}
        {signals?.violations.map((r) => <div className="ov-signal" key={[r.session_id, r.seq, r.judge].join(':')}>
          <button className="ov-link" onClick={() => step(r)}>{r.session_id !== id ? 'Sub-agent · ' : ''}Step {text(r.step)} · {text(r.name)} v{text(r.judge_version)}</button>
          <div className="ov-snippet">{text(r.reason)}</div>
        </div>)}
        {signals && (signals.failures.length >= 8 || signals.violations.length >= 8) && <small>Showing up to 8 errors and 8 step violations.</small>}
      </>}
    </div>
  </>;
}

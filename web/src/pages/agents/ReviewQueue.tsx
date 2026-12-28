import { useRef, useState } from 'react';
import type { Row } from '../../api/agents.ts';
import type { Filter, Overview, Signals } from '../../api/overview.ts';
import { Outcome } from '../../components/agents/Outcome.tsx';
import { TraceInline } from '../../components/agents/TraceInline.tsx';
import { CopyButton } from '../../components/CopyButton.tsx';
import { Icon } from '../../components/Icon.tsx';
import { num, plural, text } from '../../lib/agents/format.ts';
import { memoryUrl, sourceOf, stateLabel, stateTone } from '../../lib/agents/memories.ts';
import { diagnosisSummary, evidenceKey, runStatus, taskName, when } from '../../lib/agents/overview.ts';
import { sessionUrl } from '../../lib/agents/pages.ts';
import { judgmentLabel, riskKey } from '../../lib/agents/risks.ts';
import { stepKey, turnKey } from '../../lib/agents/select.ts';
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
  all: 'Recent runs',
  pending: 'Unverified runs',
  suspect: 'Needs attention',
  hidden: 'Hidden & sequence risks',
  context: 'Context & cache signals',
  failed: 'Confirmed failed runs',
  success: 'Verified passing runs',
  clean: 'Clean & SFT-ready runs',
  flags: 'Runs with safety flags',
  errors: 'Runs with tool errors',
  lessons: 'Saved lessons',
  training: 'Approved training runs',
};

function StatusBadge({ row }: { row: Row }) {
  const s = runStatus(row);
  const cls = s.tone === 'bad' ? 'is-failed' : s.tone === 'warn' ? 'is-unknown' : s.tone === 'ok' ? 'is-success' : '';
  return <span className={`ag-outcome ${cls}`.trim()}>{s.label}</span>;
}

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
          <span className="muted">{total ? `${Math.min(offset + 1, total)}–${Math.min(end, total)} of ${total.toLocaleString('en-US')}` : '0 runs'}</span>
          {(offset > 0 || total > pageSize) && <div className="ov-pager">
            <button className="btn small" aria-label="Previous sessions" disabled={!offset} onClick={() => page(Math.max(0, offset - pageSize))}>‹</button>
            <button className="btn small" aria-label="Next sessions" disabled={end >= total} onClick={() => page(offset + pageSize)}>›</button>
          </div>}
        </header>
        {sessions.length === 0 && <div className="ov-empty">
          <h3>{offset ? 'No more runs' : !num(queue.counts.all) ? 'No runs in this time range' : 'No matching runs'}</h3>
          <p>{offset ? 'The list may have changed since you opened this page.'
            : queue.latest ? 'Your latest run was active ' + when(queue.latest.last_event_at) + '. Widen the time range above or open it directly.'
            : !num(queue.counts.all) ? 'Choose a wider time range (such as 30d) or connect a new data source.'
            : query ? 'No record matched “' + query + '”. Try a shorter keyword.'
            : learn ? 'Use Dataset builder above to export auto-cleaned SFT / DPO datasets immediately, or mark an outcome on any session step to save a reusable lesson.'
            : 'No runs triggered this diagnostic check in the selected window.'}</p>
          {queue.latest && <button className="btn primary" onClick={() => open(sessionUrl(text(queue.latest!.session_id), null))}>
            Open latest run</button>}
          {(view !== 'all' || offset > 0 || query) && <button className="btn" onClick={reset}>{query && learn ? 'Show all lessons' : 'Show all runs'}</button>}
        </div>}
        {sessions.map((row) => {
          const id = text(row.session_id);
          const cachePct = row.cache_pct == null ? null : Number(row.cache_pct);
          const hiddenCmds = num(row.failed_commands);
          const evicted = num(row.evicted_repeats);
          return <button type="button" className="ov-row" aria-pressed={row === current} key={id} onClick={() => choose(id)}>
            <span className="ov-row-head">
              <strong title={taskName(row)}>{taskName(row)}</strong>
              <StatusBadge row={row} />
            </span>
            {view === 'lessons' && <span className="ov-excerpt">{text(row.lesson)}</span>}
            <span className="ov-row-meta">
              <time>{when(learn ? row.reviewed_at : row.last_event_at)}</time>
              {learn ? <span className="ov-clip">{text(row.task_key) || text(row.reviewed_by)}</span> : <>
                <span>{plural(num(row.steps), 'step')}</span>
                {num(row.subagents) > 0 && <span>{plural(num(row.subagents), 'sub-agent')}</span>}
                {hiddenCmds > 0 && <span className="ov-bad">{plural(hiddenCmds, 'failed cmd')}</span>}
                {num(row.tool_errors) > 0 && <span className="ov-bad">{plural(num(row.tool_errors), 'tool error')}</span>}
                {num(row.safety_risks) > 0 && <span className="ov-warn">{plural(num(row.safety_risks), 'sequence risk')}</span>}
                {evicted > 0 && <span className="ov-warn">{plural(evicted, 'evicted repeat')}</span>}
                {num(row.compactions) > 0 && <span>{plural(num(row.compactions), 'compaction')}</span>}
                {cachePct !== null && cachePct < 50 && <span className="ov-warn">cache {cachePct}%</span>}
              </>}
              {num(row.training) === 1 && <span className="ov-approved">Dataset approved</span>}
            </span>
          </button>;
        })}
      </section>
      <div className="ov-box ov-detail" ref={panel}>
        <button className="ov-link ov-mobile" onClick={() => list.current?.scrollIntoView()}>↑ Back to list</button>
        {current
          ? <Evidence key={text(current.session_id)} row={current} signals={signals} error={signalError} open={open} learn={learn} />
          : <div className="ov-empty"><h3>{learn ? 'Dataset & memory flywheel' : 'Select a run to inspect'}</h3>
              <p>{learn ? 'Dataset builder exports auto-cleaned SFT and DPO preference pairs immediately without requiring manual labeling first.'
                : 'Nereus checks every trajectory for hidden command failures, risky cross-step sequences, context compaction loss, and backend OTel errors.'}</p></div>}
      </div>
    </div>
    {learn && (
      <section className="ov-box ov-memories" aria-label="Agent memories and MCP outlet">
        <header className="ov-section">
          <div>
            <h2>Agent memory drift & live MCP outlet ({memories.length})</h2>
            <span className="muted">Incrementally verifies whether project memories still hold against new runs, and serves verified trajectories over MCP</span>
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
              <small>Agents call <code>trajectory_search</code> and <code>trajectory_read</code> over HTTP MCP to retrieve verified past runs at runtime:</small>
              <CopyButton className="btn small" text={mcpSnippet}><Icon name="copy" />Copy MCP JSON</CopyButton>
            </div>
            <pre className="ov-snippet">{mcpSnippet}</pre>
          </div>
        )}
        {memories.length === 0 ? (
          <p className="muted ov-pad">No agent memories synced yet. Enable memory sync under Connect → Coding Agents to detect outdated instructions automatically.</p>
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
      <header className="ov-section"><h2>DPO preference pairs: same task, opposite outcomes</h2><span className="muted">Automatically pairs failed and clean attempts on the same task for side-by-side diff & DPO training</span></header>
      {!pairs.length && <p className="muted">Pairs appear automatically when two runs share a task key or prompt with opposite outcomes.</p>}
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
  const diag = diagnosisSummary(row);
  const hiddenCmds = num(row.failed_commands);
  const firstCmdTurn = row.first_failed_cmd_turn == null ? null : num(row.first_failed_cmd_turn);

  return <>
    <header className="ov-section">
      <h2>{learn ? 'Lesson & outcome' : 'Diagnostic summary'}</h2>
      <button className="btn primary" onClick={() => open(sessionUrl(id, evidence, null, flags > 0 && !evidence ? 'first' : null))}>
        Inspect session <Icon name="chevron-right" />
      </button>
    </header>
    <div className="ov-content">
      <h3>{taskName(row)}</h3>
      <div className="ov-row-meta">
        <StatusBadge row={row} />
        <span>{text(row.model) || 'Model unknown'}{row.runtime_version ? ` · v${text(row.runtime_version)}` : ''}</span>
        <span>{plural(num(row.turns), 'turn')} · {plural(num(row.steps), 'step')}</span>
        {num(row.subagents) > 0 && <span>{plural(num(row.subagents), 'sub-agent')}</span>}
        {row.cache_pct != null && <span>{Number(row.cache_pct)}% cache hit</span>}
      </div>

      {!learn && (
        <div className={`ov-diag is-${diag.tone}`} role="region" aria-label="Automated finding">
          <strong><span className="ov-dot" aria-hidden="true" />{diag.headline}</strong>
          <p>{diag.detail}</p>
        </div>
      )}

      {row.outcome === 'outdated' && <p className="ov-warn">The trajectory was updated after its last outcome mark. Re-check before exporting.</p>}
      {text(row.lesson) && <div className="ov-lesson">
        <div className="ov-between"><h4>Reusable lesson</h4><CopyButton className="btn small" text={text(row.lesson)}><Icon name="copy" />Copy lesson</CopyButton></div>
        <p>{text(row.lesson)}</p>
      </div>}
      {text(row.reason) && <div className="ov-review">
        <div className="ov-between"><h4>Recorded note</h4>
          {evidence && <button className="ov-link" onClick={() => open(sessionUrl(id, evidence))}>{row.evidence_session_id !== id ? 'Sub-agent · ' : ''}Step {text(row.evidence_step)} <Icon name="chevron-right" /></button>}</div>
        <p>{text(row.reason)}</p>
        <small>{text(row.reviewed_by)} · {when(row.reviewed_at)}{row.task_key ? ' · ' + text(row.task_key) : ''}</small>
      </div>}
      <div className="ov-text"><h4>User task</h4><p>{text(row.first_input) || 'No user prompt text captured'}</p></div>
      <div className="ov-text"><div className="ov-between"><h4>Latest response</h4>
        {signals?.last && <button className="ov-link" onClick={() => step(signals.last!)}>Final step {text(signals.last.step)} <Icon name="chevron-right" /></button>}</div>
        <p>{text(row.last_output) || 'No assistant text captured'}</p></div>
      {!learn && <>
        <div className="ov-between ov-signals"><h4>Key findings</h4>
          {flags ? <button className="ov-link ov-warn" onClick={() => open(sessionUrl(id, null, null, 'first'))}>{plural(flags, 'sequence risk')} <Icon name="chevron-right" /></button>
            : <small>{row.safety_risks == null ? 'Sequence scan pending' : '0 sequence risks'}</small>}
        </div>
        {hiddenCmds > 0 && firstCmdTurn !== null && (
          <button type="button" className="ov-flag" onClick={() => open(sessionUrl(id, turnKey(id, firstCmdTurn)))}>
            <span>
              <strong>{plural(hiddenCmds, 'inner command')} exited non-zero inside successful tools</strong>
              <small>Jump to Turn {firstCmdTurn} where command failures began</small>
            </span>
            <Icon name="chevron-right" />
          </button>
        )}
        {num(row.compactions) > 0 && (
          <button type="button" className="ov-flag" onClick={() => open(sessionUrl(id, evidence) + (evidence ? '&amnesia=1' : '?amnesia=1'))}>
            <span>
              <strong>{plural(num(row.compactions), 'context compaction')} ({num(row.evicted_repeats)} evicted repeats)</strong>
              <small>Open Context X-Ray to check whether early instructions survived summarization</small>
            </span>
            <Icon name="chevron-right" />
          </button>
        )}
        {error && <div role="alert" className="error">{error}</div>}
        {!signals && !error && <p className="muted">Checking steps…</p>}
        {signals?.flags.map((flag) =>
          <button className="ov-flag" key={riskKey(flag)} onClick={() => open(sessionUrl(id, null, null, riskKey(flag)))}>
            <span><strong>{flag.rule_name}</strong><small>Sequence rule v{flag.rule_version} · {judgmentLabel(flag.judgment)}</small></span><Icon name="chevron-right" />
          </button>)}
        {signals && !signals.failures.length && !signals.violations.length && !hiddenCmds && !flags && (
          <p className="muted">No tool failures, hidden command errors, or Judge violations.</p>
        )}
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
          return <div className="ov-signal" key={`${text(r.session_id)}:${num(r.seq)}`}>
            <div className="ov-between">
              <button className="ov-link" onClick={() => step(r, r.parent_seq)}>
                {text(r.session_id) !== id ? 'Sub-agent · ' : ''}Step {text(r.step)} · {toolName || 'tool'} failed <Icon name="chevron-right" />
              </button>
              {r.retry_seq != null
                ? <button className="ov-link ov-approved" onClick={() => step(r, r.retry_seq)}>Same call succeeded at step {text(r.retry_step)}</button>
                : <small className="ov-bad">Unrecovered</small>}
            </div>
            {text(r.resource) && <small className="ov-clip">{text(r.resource)}</small>}
            {text(r.error) && <pre className="ov-snippet">{text(r.error)}</pre>}
            {text(r.trace_id) && <TraceInline traceId={text(r.trace_id)} go={open} />}
            <div className="ov-flywheel">
              <button type="button" className="ov-link" onClick={() => open(seqUrl)}>Find similar sequence</button>
              <button type="button" className="ov-link" onClick={() => open(judgeUrl)}>Create Judge</button>
            </div>
          </div>;
        })}
        {signals?.violations.map((v) => <div className="ov-signal" key={`${text(v.judge)}:${text(v.session_id)}:${num(v.seq)}`}>
          <div className="ov-between">
            <button className="ov-link" onClick={() => step(v)}>Step {text(v.step)} · {text(v.name)} <Icon name="chevron-right" /></button>
            <small className="ov-warn">Judge v{text(v.judge_version)}</small>
          </div>
          {text(v.reason) && <p>{text(v.reason)}</p>}
        </div>)}
      </>}
    </div>
  </>;
}

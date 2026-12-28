import { type ReactNode, useState } from 'react';
import type * as api from '../../api/agents.ts';
import { type Block, blockOf, inputView } from '../../lib/agents/chat.ts';
import { duration, elapsed, fileSize, num, plural, stamp, text, timeOf, tokens } from '../../lib/agents/format.ts';
import type { Branch, Turn } from '../../lib/agents/lanes.ts';
import { serializeSeqState, type Step as SeqStep } from '../../lib/agents/sequences.ts';
import { DEFAULT_PRESET } from '../../lib/agents/table.ts';
import type { Go } from '../../Root.tsx';
import { Section, Thread } from './Chat.tsx';
import { ContextLossPanel } from './ContextLossPanel.tsx';
import { TraceInline } from './TraceInline.tsx';

/** Folded messages open this many at a time. */
const PAGE = 100;

/** A selected turn: the user's input and the answer the turn ended with. Its steps stay on the left. */
export function TurnPane({ turn, answer, inner, open, onTwist }: { turn: Turn | undefined; answer: api.TurnAnswer; inner: boolean; open: boolean; onTwist: (() => void) | null }) {
  const blocks = answer.blocks.map(blockOf);
  const asked = blocks.filter((b) => b.role !== 'assistant');
  const answered = blocks.filter((b) => b.role === 'assistant');
  return (
    <>
      {turn && <p className="ag-pmeta">{turn.startedAt === null ? '' : `${stamp(turn.startedAt)} · `}{duration(turn.activeUs)} active</p>}
      {turn?.commands && turn.commands.failed > 0 && (
        <p className="ag-pmeta" role="note">
          <b className="warn"><span aria-hidden="true">● </span>{turn.commands.total === 1 ? '1 command' : `${turn.commands.failed} of ${plural(turn.commands.total, 'command')}`} failed</b>
          {' '}during this turn. Tool results are counted separately.
        </p>
      )}
      <Section title="Input" note={inner ? 'what the sub-agent was asked' : 'what the user asked'}>
        {asked.length ? <Thread blocks={asked} /> : <div className="ag-notice">This turn has no user input.</div>}
      </Section>
      <Section title="Output" note={inner ? 'what the sub-agent returned' : 'what the assistant answered'}>
        {turn && (
          <div className="ag-notice">
            {plural(turn.steps, 'step')}{turn.failedCalls > 0 && <> · <b className="bad">{turn.failedCalls} failed</b></>}
            {turn.compactions > 0 && <> · {plural(turn.compactions, 'compaction')}</>}
            {onTwist && turn.steps > 0 && <button type="button" className="ag-tmore" onClick={onTwist}>{open ? 'Hide its steps' : 'Show its steps'}</button>}
          </div>
        )}
        {answered.length ? <Thread blocks={answered} /> : <div className="ag-notice">The turn ended without an answer in words.</div>}
      </Section>
    </>
  );
}

interface StepProps {
  answer: api.StepAnswer;
  /** Input blocks read after the first page, latest first. */
  older: api.Row[];
  onOlder: () => void;
  loadingOlder: boolean;
  /** The sub-agent branch a call of this step started, by the call's sequence number. */
  childOf: (callSeq: number) => Branch | null;
  isOpen: (b: Branch) => boolean;
  onTwist: (b: Branch) => void;
  go?: Go;
  onSql?: (sql: api.Statement[]) => void;
}

/** A selected step: the request as the model saw it, the message it answered with, and what its calls returned. */
export function StepPane({ answer, older, onOlder, loadingOlder, childOf, isOpen, onTwist, go, onSql }: StepProps) {
  const [earlier, setEarlier] = useState(false);
  const e = answer.step;
  const read = [...answer.input, ...older].map(blockOf);
  const view = inputView(read, answer.inputTotal, answer.inputNew);
  const output = answer.output.map(blockOf);
  const said = output.filter((b) => b.role === 'assistant');
  const results = output.filter((b) => b.role === 'tool');
  const toolUs = results.reduce<number | null>((a, b) => b.call?.durationUs == null ? a : Math.max(a ?? 0, b.call.durationUs), null);
  const ctx = e.input_tokens == null ? null : num(e.input_tokens) + num(e.cache_read_tokens) + num(e.cache_write_tokens);
  const cachePct = ctx && ctx > 0 ? Math.round((100 * num(e.cache_read_tokens)) / ctx) : null;
  const ts = timeOf(e.ts);
  const showOlder = view.unread > 0 && (earlier || view.fresh.length < answer.inputNew);

  const extra = (b: Block): ReactNode => {
    const child = b.call ? childOf(b.call.seq) : null;
    const targetWord = b.call?.resource ? b.call.resource.split(/[\s/]+/).filter(Boolean).at(-1) ?? '' : '';
    const patternSteps: SeqStep[] | null = b.call ? [
      { kind: 'call', tool: b.call.name, ...(b.failed ? { status: 'failed' } : {}), ...(targetWord ? { has: targetWord.slice(0, 40) } : {}) },
    ] : null;
    const seqUrl = patternSteps
      ? `/agents/sequences${serializeSeqState({ range: { preset: DEFAULT_PRESET }, start: 'failed', pattern: patternSteps, sort: 'time', dir: 'desc' })}`
      : null;
    const judgeParams = b.call
      ? new URLSearchParams({
          tool: b.call.name,
          ...(targetWord ? { has: targetWord.slice(0, 40) } : {}),
          ...(b.failed ? { status: 'error' } : {}),
        }).toString()
      : '';

    return (
      <>
        {child && (
          <>
            <p className="ag-foot">{child.model} · {plural(child.turns.reduce((n, t) => n + t.steps, 0), 'step')} · {elapsed(b.call!.durationUs)}</p>
            <button type="button" className="ag-tmore" onClick={() => onTwist(child)}>{isOpen(child) ? 'Hide its steps' : 'Show its steps'}</button>
          </>
        )}
        {b.call && b.call.repeatOf !== null && (
          <p className="ag-foot warn">
            The same call was made before. {b.call.repeatVisible ? 'That result was still in the context.' : 'That result was no longer in the context (evicted by compaction/truncation).'}
          </p>
        )}
        {b.call?.traceId && <TraceInline traceId={b.call.traceId} go={go} onSql={onSql} />}
        {go && b.call && !child && (
          <div className="ag-flywheel">
            {seqUrl && <button type="button" className="ov-link" onClick={() => go(seqUrl)}>Mine similar sequence</button>}
            <button type="button" className="ov-link" onClick={() => go(`/agents/judges/new?${judgeParams}`)}>Draft Judge from call</button>
          </div>
        )}
      </>
    );
  };
  return (
    <>
      <p className="ag-pmeta">
        {ts === null ? '' : `${stamp(ts)} · `}model {elapsed(e.duration_us)}
        {e.ttft_us != null ? ` (TTFT ${elapsed(e.ttft_us)})` : ''}
        {toolUs != null ? ` · longest tool ${elapsed(toolUs)}` : ''} · {text(e.model)}
        {cachePct !== null ? ` · ${cachePct}% cache hit` : ''}
      </p>
      <Section title="Input" note={`what the model saw · ${ctx == null ? 'unknown token count' : tokens(ctx) + ' tokens'} in ${plural(answer.inputTotal, 'message')}`}>
        <div className="ag-ctx-bar" role="note" aria-label="Context window state">
          <span><b>Context window</b> {ctx == null ? `${plural(answer.inputTotal, 'message')}` : `${tokens(ctx)} tokens`}</span>
          {cachePct !== null && (
            <span className={cachePct < 50 ? 'ov-warn' : 'ov-approved'}>
              <b>Prefix cache</b> {cachePct}% hit
            </span>
          )}
          <span>
            <b>Window delta</b>{' '}
            {e.ctx_change === 'compact'
              ? 'Compacted before this step (summary replaced earlier history)'
              : e.ctx_change === 'truncate'
                ? `Truncated earlier history · +${answer.inputNew} new`
                : `+${answer.inputNew} new (${view.earlierTotal} reused from prior step)`}
          </span>
        </div>
        {answer.prompt && (
          <div className="ag-notice"><b className="ag-tag">System</b>
            System prompt and {plural((answer.prompt.tool_names as unknown[] | null)?.length ?? 0, 'tool definition')} · {fileSize(num(answer.prompt.bytes))}
          </div>
        )}
        {view.earlierTotal > 0 && (
          <button type="button" className="ag-fold" aria-expanded={earlier} onClick={() => setEarlier(!earlier)}>
            {earlier ? `Hide the ${plural(view.earlierTotal, 'earlier message')}` : `${plural(view.earlierTotal, 'earlier message')} reused from previous step`}
          </button>
        )}
        {showOlder && (
          <button type="button" className="ag-fold more" disabled={loadingOlder} onClick={onOlder}>
            {loadingOlder ? 'Reading…' : `Show ${Math.min(PAGE, view.unread)} older of ${view.unread.toLocaleString('en-US')}`}
          </button>
        )}
        {earlier && <Thread blocks={view.earlier} around={read} />}
        {earlier && view.earlier.length > 0 && view.fresh.length > 0 && <div className="ag-mark">New in this request</div>}
        <Thread blocks={view.fresh} around={read} />
      </Section>
      <Section title="Output" note={`what the model answered · ${e.output_tokens == null ? 'unknown token count' : tokens(num(e.output_tokens)) + ' tokens'} · ${elapsed(e.duration_us)}`}>
        {said.length ? <Thread blocks={said} /> : <div className="ag-notice">The model call returned nothing the page can show.</div>}
      </Section>
      {results.length > 0 && (
        <Section title="Tool results" note={`longest timed call · ${elapsed(toolUs)}`}><Thread blocks={results} around={output} extra={extra} agentName={(b) => (b.call ? childOf(b.call.seq)?.name : undefined)} /></Section>
      )}
    </>
  );
}

/** A selected compaction: the messages it replaced, the summary that stands in for them, and Paper 3.3.1 constraint loss search. */
export function CutPane({
  answer,
  sessionId,
  select,
  onSql,
}: {
  answer: api.CompactionAnswer;
  sessionId?: string;
  select?: (key: string) => void;
  onSql?: (sql: api.Statement[]) => void;
}) {
  const [shown, setShown] = useState(0);
  const gone = answer.replaced.map(blockOf);
  const summary = answer.summary.map(blockOf);
  const attrs = (answer.event.attrs ?? {}) as Record<string, unknown>;
  const ts = timeOf(answer.event.ts);
  const from = Math.max(0, gone.length - shown);
  return (
    <>
      <p className="ag-pmeta">{ts === null ? '' : `${stamp(ts)} · `}in turn {num(answer.event.turn)}{attrs.trigger ? ` · ${text(attrs.trigger)}` : ''}</p>
      <Section title="Replaced" note={`what the model saw before${attrs.pre_tokens ? ` · ${tokens(num(attrs.pre_tokens))} tokens` : ''}`}>
        {gone.length === 0 && <div className="ag-notice">No replaced messages are recorded for this compaction.</div>}
        {gone.length > 0 && (
          <button type="button" className="ag-fold" aria-expanded={shown > 0} onClick={() => setShown(shown > 0 ? 0 : PAGE)}>
            {shown > 0 ? `Hide the ${plural(gone.length, 'message')}` : `${plural(gone.length, 'message')} that later steps no longer see`}
          </button>
        )}
        {shown > 0 && from > 0 && (
          <button type="button" className="ag-fold more" onClick={() => setShown(shown + PAGE)}>Show {Math.min(PAGE, from)} older of {from.toLocaleString('en-US')}</button>
        )}
        {shown > 0 && <Thread blocks={gone.slice(from)} around={gone} />}
      </Section>
      <Section title="Summary" note={`what later steps see instead${attrs.post_tokens ? ` · ${tokens(num(attrs.post_tokens))} tokens` : ''}`}>
        {summary.length ? <Thread blocks={summary} /> : <div className="ag-notice">No summary is recorded for this compaction.</div>}
      </Section>
      {sessionId && select && <ContextLossPanel sessionId={sessionId} select={select} onSql={onSql} />}
    </>
  );
}

import { useState } from 'react';
import type { ExportFormat, Row } from '../../api/agents.ts';
import { previewText } from '../../lib/agents/export.ts';
import { num, text } from '../../lib/agents/format.ts';

interface Message {
  role: string;
  content: string;
  reasoning_content?: string;
  name?: string;
  tool_calls?: { name: string }[];
}

/** The mask comes from the same export as the messages. Never infer it from role labels here. */
export function TrainingPreview({ lines, format = 'training', redacted = false }: { lines: Row[]; format?: ExportFormat; redacted?: boolean }) {
  const [raw, setRaw] = useState(false);
  if (format === 'dpo') {
    return (
      <section className="ag-stmt train-preview" aria-label="Preview">
        <h4>
          <span>Preview</span><span className="muted">Paired chosen vs rejected continuations · up to 3 task pairs</span>
          <button type="button" className="ov-link" onClick={() => setRaw(!raw)}>{raw ? 'Show pairs' : 'Show JSONL'}</button>
        </h4>
        {raw ? <pre className="sql ag-preview" tabIndex={0}>{previewText(lines)}</pre> : (
          <div className="ag-preview train-parts" tabIndex={0}>
            {lines.map((line) => (
              <article key={text(line.task_key) + ':' + text(line.chosen_session_id)}>
                <div className="train-meta">
                  <strong>{text(line.task_key)}</strong>
                  <span>{text(line.pair_source) === 'reviewed' ? 'Reviewer-paired' : 'Auto-paired by prompt'}</span>
                  <span className="ov-approved">Chosen: {text(line.chosen_session_id)}</span>
                  <span className="ov-bad">Rejected: {text(line.rejected_session_id)}</span>
                  {line.redactions != null && <code>Redacted {num(line.redactions)}</code>}
                </div>
                <table aria-label="DPO preference pair preview">
                  <thead><tr><th>Branch</th><th>Messages</th><th>Sample</th></tr></thead>
                  <tbody>
                    <tr><td>prompt</td><td>{(line.prompt as Message[]).length} msg</td><td>{text((line.prompt as Message[]).at(-1)?.content).slice(0, 140)}</td></tr>
                    <tr><td className="ov-approved">chosen</td><td>{(line.chosen as Message[]).length} msg</td><td>{text((line.chosen as Message[]).at(-1)?.content).slice(0, 140)}</td></tr>
                    <tr><td className="ov-bad">rejected</td><td>{(line.rejected as Message[]).length} msg</td><td>{text((line.rejected as Message[]).at(-1)?.content).slice(0, 140)}</td></tr>
                  </tbody>
                </table>
              </article>
            ))}
          </div>
        )}
      </section>
    );
  }

  return <section className="ag-stmt train-preview" aria-label="Preview">
    <h4>
      <span>Preview</span><span className="muted">First 6 messages per part · up to 3 sessions</span>
      <button type="button" className="ov-link" onClick={() => setRaw(!raw)}>{raw ? 'Show messages' : 'Show JSONL'}</button>
    </h4>
    {raw ? <pre className="sql ag-preview" tabIndex={0}>{previewText(lines)}</pre> :
      <div className="ag-preview train-parts" tabIndex={0}>
        {lines.map((line) => {
          const review = (line.review ?? {}) as Row;
          const mask = (line.assistant_mask ?? []) as number[];
          return <article key={text(line.session_id) + ':' + text(line.part)}>
            <div className="train-meta">
              <strong>{text(review.task_key || line.session_id)}</strong>
              <span>Part {num(line.part)}</span>
              {line.kind === 'subagent' && <span className="ag-pill">Sub-agent · {text(line.agent_name)}</span>}
              <span className={line.context_exact ? '' : 'ov-warn'}>{line.context_exact ? 'Exact context' : 'Inferred context'}</span>
              {Boolean(line.truncated) && <strong className="ov-warn">Truncated source</strong>}
              {line.redactions != null && <span className="ov-approved">Redacted {num(line.redactions)}</span>}
              <code title={text(review.id)}>{review.curation === 'auto_clean' ? 'Auto-clean' : 'Review'} {text(review.id).slice(0, 8)}</code>
            </div>
            <table aria-label="Message roles and assistant mask">
              <thead><tr><th>Role</th><th>Message</th><th>Assistant mask</th></tr></thead>
              <tbody>{(line.messages as Message[]).map((m, i) => {
                const tools = m.tool_calls?.map((t) => t.name).join(', ') || m.name;
                return <tr key={i}>
                  <td>{m.role}</td>
                  <td>
                    {m.reasoning_content && <code className="train-think">[thinking] {m.reasoning_content.slice(0, 80)}{m.reasoning_content.length > 80 ? '…' : ''} </code>}
                    {tools && <code>{tools}</code>}
                    {m.content.slice(0, 160)}{m.content.length > 160 && '…'}
                  </td>
                  <td className={mask[i] ? 'ov-approved' : 'muted'}>{mask[i] ? '1 · Target' : '0 · Context'}</td>
                </tr>;
              })}</tbody>
            </table>
          </article>;
        })}
      </div>}
    <p className="muted small">
      Only recorded model outputs are targets. Injected examples remain context.{' '}
      {redacted ? 'Detected API keys, private keys and credential tokens are masked.' : 'Inputs and tool results are unredacted unless secret redaction is enabled.'}
    </p>
  </section>;
}

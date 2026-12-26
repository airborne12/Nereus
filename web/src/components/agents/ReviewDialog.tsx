import { type FormEvent, useCallback, useState } from 'react';
import type { Row } from '../../api/agents.ts';
import { history, type Outcome as Decision, saveReview } from '../../api/overview.ts';
import { num, text } from '../../lib/agents/format.ts';
import { evidenceKey, when } from '../../lib/agents/overview.ts';
import { parseSel } from '../../lib/agents/select.ts';
import { Modal } from '../Modal.tsx';
import { Outcome } from './Outcome.tsx';
import { SqlSection } from './SqlDialog.tsx';
import { useRead } from './useRead.ts';

interface Props {
  root: Row;
  admin: boolean;
  anchors: { key: string; label: string; preview?: string }[];
  onClose: () => void;
  onSave: (review: Row) => void;
  jump: (key: string) => void;
}

export function ReviewDialog({ root, admin, anchors, onClose, onSave, jump }: Props) {
  const id = text(root.session_id);
  const { data, error } = useRead(useCallback((signal: AbortSignal) => history(id, signal), [id]));
  const previous = evidenceKey(root);
  const [outcome, setOutcome] = useState<Decision>(root.outcome === 'success' || root.outcome === 'failed' ? root.outcome : 'unknown');
  const [reason, setReason] = useState(text(root.reason));
  const [lesson, setLesson] = useState(text(root.lesson));
  const [taskKey, setTaskKey] = useState(text(root.task_key));
  const [key, setKey] = useState(previous ?? (anchors.length === 1 ? anchors[0]!.key : ''));
  const [training, setTraining] = useState(num(root.training) === 1);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const evidence = parseSel(key);
  const preview = anchors.find((a) => a.key === key)?.preview;
  const missing = !evidence && (outcome !== 'unknown' || lesson.trim() !== '');
  const changed = data && (data.reviews[0]?.review_id ?? null) !== (root.review_id ?? null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !admin || changed || missing) return;
    setBusy(true);
    setProblem('');
    try {
      const result = await saveReview(id, {
        sourceVersion: text(root.source_version), previous: text(root.review_id) || null, outcome, taskKey,
        evidence: evidence?.kind === 'step' ? { session: evidence.sid, seq: evidence.seq } : null,
        reason, lesson, training: outcome === 'success' && training,
      });
      onSave(result.review);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return <Modal title={admin ? 'Review task' : 'Task review'} onClose={() => { if (!busy) onClose(); }}>
    {admin ? <form className="rv-form" onSubmit={save}>
      {text(root.first_input) && <div className="rv-input"><strong>First request</strong><p>{text(root.first_input)}</p></div>}
      {root.outcome === 'outdated' && <p className="ov-warn">The capture changed. Earlier reviews are kept below and no longer apply.</p>}
      <fieldset disabled={busy}>
        <legend>Task outcome</legend>
        {(['success', 'failed', 'unknown'] as const).map((k) => <label key={k}>
          <input type="radio" name="outcome" value={k} checked={outcome === k} onChange={() => { setOutcome(k); setTraining(false); }} />
          <Outcome value={k} />
        </label>)}
      </fieldset>
      <label>Evidence
        <select value={key} onChange={(e) => setKey(e.target.value)}>
          {previous && <option value={previous}>Saved evidence · {root.evidence_session_id === id ? 'Main' : 'Sub-agent'} · Step {text(root.evidence_step)}</option>}
          {anchors.filter((a) => a.key !== previous).map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
          <option value="">No step selected</option>
        </select>
      </label>
      {preview && <p className="rv-preview">{preview}</p>}
      {outcome === 'failed' && <span className="muted">Choose the earliest step that made completion impossible. Use Unclear if the evidence is inconclusive.</span>}
      {missing && <span className="ov-warn">Select a model step in the session to support a decision or a lesson.</span>}
      <label>Reason
        <textarea rows={3} required maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)}
          placeholder="Which result confirms success or explains where the task went wrong?" />
      </label>
      <label>Task key (optional)
        <input maxLength={64} placeholder="Use the same key to compare attempts" value={taskKey} onChange={(e) => setTaskKey(e.target.value)} />
      </label>
      <label>Reusable lesson (optional)
        <textarea rows={2} maxLength={2000} value={lesson} onChange={(e) => setLesson(e.target.value)} placeholder="What should another agent do when this happens again?" />
      </label>
      {outcome === 'success' && <div className="rv-training">
        <label><input type="checkbox" checked={training} onChange={(e) => setTraining(e.target.checked)} />Approve main conversation for training</label>
        <p className="muted">{root.safety_risks == null ? 'No safety scan recorded. ' : num(root.safety_risks) > 0 ? 'This session has safety flags. ' : ''}
          Check all messages and tool results for sensitive content. The export preserves them without redaction.</p>
      </div>}
      {(changed || problem) && <div className="error" role="alert">{problem || 'Another review was saved. Reload this session before editing.'}</div>}
      <div className="ag-dialog-foot">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className="btn primary" disabled={busy || missing || !reason.trim() || !data || changed}>{busy ? 'Saving…' : 'Save review'}</button>
      </div>
    </form> : <p className="muted">Admins can save decisions about this task.</p>}
    <section className="rv-history">
      <h3>Review history</h3>
      {error && <div role="alert" className="error">{error}</div>}
      {!data && !error && <p className="muted">Loading reviews…</p>}
      {data && !data.reviews.length && <p className="muted">No reviews yet.</p>}
      {data?.reviews.map((r, i) => {
        const link = evidenceKey(r);
        return <article key={text(r.review_id)}>
          <div className="ov-row-meta"><Outcome value={r.outcome} />
            <span>{text(r.reviewed_by)} · {when(r.reviewed_at)}</span>
            {num(r.same_source) === 0 ? <span>Earlier capture</span> : <>
              {i === 0 && <b>Current</b>}
              {link && <button type="button" className="ov-link" disabled={busy} onClick={() => jump(link)}>
                {r.evidence_session_id === id ? 'Main' : 'Sub-agent'} · Step {text(r.evidence_step)}</button>}
            </>}
          </div>
          <p>{text(r.reason)}</p>
          {text(r.lesson) && <p><b>Lesson</b> · {text(r.lesson)}</p>}
          <small>{text(r.task_key) && text(r.task_key) + ' · '}{num(r.training) ? 'Approved for training' : 'Excluded from training'}</small>
        </article>;
      })}
      {data && <details><summary>History SQL · latest 50 reviews</summary>{data.sql.map((s) => <SqlSection key={s.title} statement={s} />)}</details>}
    </section>
  </Modal>;
}

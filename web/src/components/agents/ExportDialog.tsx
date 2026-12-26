import { useEffect, useMemo, useState } from 'react';
import * as api from '../../api/agents.ts';
import { saveBlob } from '../../lib/browser.ts';
import { countsText, DPO, formatsOf, previewText, recordsOf, TRAINING } from '../../lib/agents/export.ts';
import { stamp } from '../../lib/agents/format.ts';
import { TrainingPreview } from './TrainingPreview.tsx';
import type { PageDef } from '../../lib/agents/pages.ts';
import { filterText, queryOf, type TableState } from '../../lib/agents/table.ts';
import { Modal } from '../Modal.tsx';
import { SqlSection } from './SqlDialog.tsx';

type Sized = { size: api.ExportSize } | { error: string };

interface Props {
  def: PageDef;
  state: TableState;
  /** The time the page's range was resolved at, so the file holds what the table shows. */
  now: number;
  trainingOnly?: boolean;
  onClose: () => void;
}

/** Export: every row that matches the page's filter, in one of the page's formats, with curation options, preview and SQL. */
export function ExportDialog({ def, state, now, trainingOnly, onClose }: Props) {
  const formats = useMemo(() => trainingOnly ? [TRAINING, DPO] : formatsOf(def.name), [def, trainingOnly]);
  const [format, setFormat] = useState<api.ExportFormat>(formats[0]!.id);
  const [curation, setCuration] = useState<'approved' | 'auto_clean'>('approved');
  const [thinking, setThinking] = useState(false);
  const [subagents, setSubagents] = useState(false);
  const [redact, setRedact] = useState(false);
  const [sized, setSized] = useState<Partial<Record<api.ExportFormat, Sized>>>({});
  const [showSql, setShowSql] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const query = useMemo(() => queryOf(state, now, 0), [state, now]);
  const opts = useMemo<api.ExportCurationOptions>(() => ({ curation, thinking, subagents, redact }), [curation, thinking, subagents, redact]);

  useEffect(() => {
    const ac = new AbortController();
    setSized({});
    for (const f of formats) {
      const fOpts = f.id === 'training' || f.id === 'dpo' ? opts : f.id === 'jsonl' ? { thinking, redact } : undefined;
      api.exportSize(def.name, query, f.id, ac.signal, fOpts).then(
        (size) => setSized((prev) => ({ ...prev, [f.id]: { size } })),
        (e: Error) => { if (!ac.signal.aborted) setSized((prev) => ({ ...prev, [f.id]: { error: e.message } })); },
      );
    }
    return () => ac.abort();
  }, [def, query, formats, opts, thinking, redact]);

  const chosen = sized[format];
  const size = chosen && 'size' in chosen ? chosen.size : null;
  const records = size ? recordsOf(format, size.size) : 0;
  const isDataset = format === 'training' || format === 'dpo';
  const download = async () => {
    setSaving(true);
    setError(null);
    try {
      const fOpts = isDataset ? opts : format === 'jsonl' ? { thinking, redact } : undefined;
      const file = await api.exportFile(def.name, query, format, undefined, fOpts);
      saveBlob(file.blob, file.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={trainingOnly ? 'Export training data' : 'Export'} onClose={onClose} wide>
      <p className="muted small ag-dialog-note">{trainingOnly ? 'Curated dataset builder in this range' : `Every ${def.noun} that matches`} · {filterText(def, state, stamp)}</p>
      <div className="ag-fmts" role="radiogroup" aria-label="Format">
        {formats.map((f) => {
          const s = sized[f.id];
          return (
            <label className="ag-fmt" key={f.id}>
              <input type="radio" name="ag-format" value={f.id} checked={format === f.id} onChange={() => { setFormat(f.id); setError(null); }} />
              <b>{f.name}</b><code>{f.type}</code><span>{f.about}</span>
              <em>{!s ? 'Counting…' : 'error' in s ? 'Not counted' : countsText(f.id, s.size.size)}</em>
            </label>
          );
        })}
      </div>
      {(isDataset || format === 'jsonl') && (
        <div className="train-controls" role="group" aria-label="Dataset curation controls">
          {isDataset && (
            <label className="train-select">
              <span>Curation source</span>
              <select aria-label="Curation source" value={curation} onChange={(e) => setCuration(e.target.value as 'approved' | 'auto_clean')}>
                <option value="approved">{format === 'dpo' ? 'Reviewer-paired tasks only' : 'Reviewer-approved only'}</option>
                <option value="auto_clean">{format === 'dpo' ? 'Reviewer + auto-paired by prompt' : 'Approved + auto-clean (0 errors, 0 flags, 0 violations)'}</option>
              </select>
            </label>
          )}
          <label><input type="checkbox" checked={thinking} onChange={(e) => setThinking(e.target.checked)} /> Include reasoning (<code>thinking</code>)</label>
          {format === 'training' && (
            <label><input type="checkbox" checked={subagents} onChange={(e) => setSubagents(e.target.checked)} /> Include sub-agents</label>
          )}
          <label><input type="checkbox" checked={redact} onChange={(e) => setRedact(e.target.checked)} /> Auto-redact secrets</label>
        </div>
      )}
      {chosen && 'error' in chosen && <div className="error">{chosen.error}</div>}
      {size && records === 0 && <p className="ag-empty">No {def.noun} matches the filter{curation === 'approved' && isDataset ? ' (try switching Curation source to Approved + auto-clean)' : ''}, so there is nothing to export.</p>}
      {size && records > 0 && (
        <>
          {isDataset && Array.isArray(size.preview) ? <TrainingPreview lines={size.preview} format={format} redacted={redact} /> :
            <section className="ag-stmt" aria-label="Preview">
              <h4><span>Preview</span><span className="muted">Showing the start of the file with long values shortened</span></h4>
              <pre className="sql ag-preview" tabIndex={0}>{previewText(size.preview)}</pre>
            </section>}
          <button type="button" className="ag-fold" aria-expanded={showSql} onClick={() => setShowSql(!showSql)}>
            {showSql ? 'Hide the SQL' : 'Show the SQL that reads this file'}
          </button>
          {showSql && size.sql.map((s, i) => <SqlSection key={`${i}:${s.title}`} statement={s} />)}
        </>
      )}
      {error && <div className="error" role="alert">{error}</div>}
      <div className="ag-dialog-foot">
        <button type="button" className="btn" onClick={onClose}>Close</button>
        <button type="button" className="btn primary" disabled={saving || !size || records === 0} onClick={download}>{saving ? 'Writing…' : 'Download'}</button>
      </div>
    </Modal>
  );
}

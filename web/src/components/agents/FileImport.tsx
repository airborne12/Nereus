import { useEffect, useRef, useState } from 'react';
import { orderSample } from '../../../../server/src/semantics/ingest/sample.mjs';
import * as api from '../../api/imports.ts';
import { ApiError } from '../../api/http.ts';
import { fileSize, plural, stamp } from '../../lib/agents/format.ts';
import { bundleFiles, scrubSecretsInBrowser, type QueuedBundle } from '../../lib/agents/import.ts';
import { newId } from '../../lib/browser.ts';
import { Icon } from '../Icon.tsx';

type Phase = 'local' | 'invalid' | 'checking' | 'ready' | 'unchanged' | 'conflict' | 'saving' | 'saved' | 'checkFailed' | 'saveFailed' | 'unconfirmed';
type Item = QueuedBundle & { phase: Phase; sampleService?: string; result?: api.IngestResponse; selected: boolean; error?: string };
const labels: Record<Phase, string> = {
  local: 'On device', invalid: 'Needs a fix', checking: 'Checking…', ready: 'Ready', unchanged: 'Already imported',
  conflict: 'ID in use', saving: 'Importing…', saved: 'Imported', checkFailed: 'Check failed', saveFailed: 'Import failed', unconfirmed: 'Unconfirmed',
};
const complete = (row: Item) => row.phase === 'unchanged' || row.phase === 'saved';
const checkable = (row: Item) => row.phase === 'local' || row.phase === 'checkFailed';

function example(): Item {
  const { serviceName, ...chat } = orderSample('upload', newId());
  const raw = JSON.stringify({ ...chat, startTime: new Date().toISOString() });
  return { key: newId(), sampleService: serviceName, fileName: 'order-status.json', raw, bytes: new Blob([raw]).size,
    subagents: [], masked: 0, phase: 'local', selected: false };
}

interface Props {
  admin: boolean;
  sample: boolean;
  open: (session: string) => void;
  onActivity: () => void;
}

function LocalPreview({ row }: { row: Item }) {
  const [expanded, setExpanded] = useState(false);
  const [branch, setBranch] = useState(-1);
  const [offset, setOffset] = useState(0);
  const { raw, ...metadata } = row.subagents[branch] ?? { raw: row.raw };
  const pageSize = 4000;
  return <details className="imp-inspect" onToggle={(e) => setExpanded(e.currentTarget.open)}>
    <summary>Inspect before sending</summary>
    {expanded && <>
      <p>Review the local content below. Masking can miss personal information and custom secrets.</p>
      {row.subagents.length > 0 && <select aria-label="Preview branch" value={branch}
        onChange={(e) => { setBranch(Number(e.target.value)); setOffset(0); }}>
        <option value={-1}>{row.fileName}</option>
        {row.subagents.map((sub, i) => <option key={sub.id} value={i}>{sub.id}</option>)}
      </select>}
      <pre>{branch >= 0 ? JSON.stringify(metadata) + '\n' : ''}{raw.slice(offset, offset + pageSize)}</pre>
      {raw.length > pageSize && <div className="imp-row">
        <button className="imp-link" disabled={!offset} onClick={() => setOffset(offset - pageSize)}>Previous</button>
        <small>Characters {offset + 1}–{Math.min(raw.length, offset + pageSize)} of {raw.length}</small>
        <button className="imp-link" disabled={offset + pageSize >= raw.length} onClick={() => setOffset(offset + pageSize)}>Next</button>
      </div>}
    </>}
  </details>;
}

export function FileImport({ admin, open, onActivity, sample }: Props) {
  const [rows, setRows] = useState<Item[]>(() => sample ? [example()] : []);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState('');
  const [reading, setReading] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const [mask, setMask] = useState(true);
  const [rules, setRules] = useState(true);
  const [format, setFormat] = useState('auto');
  const [service, setService] = useState('');
  const [environment, setEnvironment] = useState('');
  const serviceName = scrubSecretsInBrowser(service.trim());
  const files = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const job = useRef<AbortController | null>(null);
  const stop = useRef(false);
  useEffect(() => () => { job.current?.abort(); }, []);

  const add = async (entries: File[]) => {
    if (!entries.length || busy) return;
    const ac = new AbortController();
    job.current = ac;
    setReading(true);
    setBusy('Reading locally…');
    setError('');
    try {
      const items = await bundleFiles(entries, mask, {
        previous: rows, signal: ac.signal, progress: (n) => setBusy(`Preparing file locally · ${n}%`),
      });
      if (ac.signal.aborted) return;
      setRows((prev) => [...prev, ...items.map((x): Item => ({
        ...x, phase: x.problem ? 'invalid' : 'local', error: x.problem, selected: false,
      }))]);
    } catch (e) { if (!ac.signal.aborted) setError((e as Error).message); }
    finally { setBusy(''); setReading(false); }
  };
  const update = (key: string, patch: Partial<Item>) => {
    setRows((current) => current.map((row) => row.key === key ? { ...row, ...patch } : row));
  };

  const run = async (batch: Item[], checking: boolean) => {
    if (busy || !batch.length || (!checking && !admin)) return;
    const ac = new AbortController();
    job.current = ac;
    stop.current = false;
    setError('');
    for (const [index, row] of batch.entries()) {
      if (stop.current || ac.signal.aborted) break;
      setBusy(`${checking ? 'Checking' : 'Importing'} ${index + 1} of ${batch.length}`);
      update(row.key, { phase: checking ? 'checking' : 'saving', error: undefined });
      const replace = !checking && row.result?.status === 'conflict' && row.result.currentRevision;
      const rescan = !checking && row.result && ['unchanged', 'imported'].includes(row.result.status);
      const payload: api.IngestRequest = {
        channel: 'upload', fileName: row.fileName, raw: row.raw, subagents: row.subagents,
        setupId: checking ? undefined : newId(),
        serviceName: serviceName.text || row.sampleService, environment: environment || undefined,
        format, redact: mask, clientRedactions: row.masked, runRules: rules,
        ...(replace ? { force: true, expectedRevision: replace } : rescan ? { expectedRevision: row.result!.revision } : {}),
      };
      try {
        const result = checking ? await api.preview(payload, ac.signal) : await api.ingest(payload, row.result!, ac.signal);
        const phase: Phase = result.status === 'new' ? 'ready' : result.status === 'imported' ? 'saved' : result.status;
        const retryScan = admin && rules && result.risks == null;
        update(row.key, { phase, result, selected: phase === 'ready',
          ...(!retryScan && (phase === 'saved' || phase === 'unchanged') ? { raw: '', subagents: [] } : {}) });
      } catch (e) {
        if (ac.signal.aborted) return;
        const status = e instanceof ApiError ? e.status : 0;
        const phase: Phase = [400, 413, 415].includes(status) ? 'invalid' : checking || status === 409 ? 'checkFailed'
          : !status || status >= 500 ? 'unconfirmed' : 'saveFailed';
        const message = phase === 'unconfirmed'
          ? (status ? (e as Error).message + ' ' : '') + 'No receipt yet. Retry safely when connected.'
          : !status ? 'Could not reach Nereus. Check your connection and try again.' : (e as Error).message;
        update(row.key, { phase, selected: false, error: message });
        if (status === 401) break;
      }
    }
    if (ac.signal.aborted) return;
    if (!checking) onActivity();
    setStopping(false);
    setBusy('');
  };

  const local = rows.filter(checkable);
  const selected = rows.filter((r) => r.selected && (r.phase === 'ready' || r.phase === 'conflict'));
  const failed = rows.filter((r) => r.phase === 'saveFailed' || r.phase === 'unconfirmed');
  const duplicates = new Set(selected.map((r) => r.result?.session)).size !== selected.length;
  const saved = rows.filter((r) => r.phase === 'saved').length;
  const skipped = rows.filter((r) => r.phase === 'unchanged').length;
  const summary = [
    [rows.filter((r) => r.phase === 'local').length, 'on device'], [rows.filter((r) => r.phase === 'ready').length, 'ready'],
    [saved, 'imported'], [skipped, 'skipped'], [rows.filter((r) => r.phase === 'conflict').length, 'in conflict'],
    [rows.filter((r) => r.error).length, 'need attention'],
  ].filter(([count]) => count).map(([count, state]) => `${count} ${count === 1 && state === 'need attention' ? 'needs attention' : state}`).join(' · ');
  const hasFiles = rows.length > 0;
  const blocked = Boolean(busy);
  const closed = hasFiles && rows.every(complete);
  return (
    <section className="imp-card" aria-label="File import">
      <input ref={files} type="file" aria-label="Transcript files" multiple accept=".json,.jsonl" hidden
        onChange={(e) => { void add(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
      <input ref={folder} type="file" aria-label="Transcript folder" multiple {...{ webkitdirectory: '' }} hidden
        onChange={(e) => { void add(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
      {!admin && <p className="imp-readonly">Preview only. You can check files and open existing sessions. Ask an admin to save new data.</p>}
      <div className={`imp-file-head${hasFiles ? ' compact' : ''}`}>
        <div className={`imp-drop${drag ? ' dragging' : ''}`} onDragOver={(e) => { e.preventDefault(); if (!blocked) setDrag(true); }}
          onDragLeave={() => setDrag(false)} onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            void add(Array.from(e.dataTransfer.files));
          }}>
          <div className="imp-symbol"><Icon name="upload" /></div>
          <div>
            <h2>{hasFiles ? 'Add more transcripts' : 'Drop your transcripts here'}</h2>
            <p className="muted">JSON or JSONL · Large logs are compressed locally</p>
          </div>
          <div className="imp-row">
            <button className={`btn${hasFiles ? '' : ' primary'}`} disabled={blocked} onClick={() => files.current?.click()}>Choose files</button>
            <button className="btn" disabled={blocked} onClick={() => folder.current?.click()}>Choose folder</button>
          </div>
          {!hasFiles && !reading && <button className="imp-link" disabled={blocked} onClick={() => setRows([example()])}>Try a sample session</button>}
        </div>
        {!hasFiles && <aside className="imp-guide">
          <h3>Where to find your files</h3>
          <dl>
            <dt>Claude Code</dt><dd>~/.claude/projects/</dd>
            <dt>Codex CLI</dt><dd>~/.codex/sessions/</dd>
            <dt>Gemini CLI</dt><dd>~/.gemini/tmp/*/chats/</dd>
          </dl>
          <p>For Claude subagents, choose the project folder. OpenAI conversations with <code>messages</code> and Nereus <code>branches</code> also work.</p>
        </aside>}
      </div>
      {error && <p role="alert" className="imp-error">{error}</p>}
      {reading && <div className="imp-between imp-queue-head">
        <h3 role="status">{busy}</h3>
        <button className="btn" onClick={() => job.current?.abort()}>Cancel reading</button>
      </div>}
      {hasFiles && <>
        {!reading && <div className="imp-between imp-queue-head">
          <h3 aria-live="polite">{blocked ? busy : summary}</h3>
          <div className="imp-row">
            {blocked
              ? <button className="btn" disabled={stopping} onClick={() => { stop.current = true; setStopping(true); }}>Stop after current file</button>
              : <button className="imp-link" onClick={() => { setRows([]); setError(''); }}>{closed ? 'Start another import' : 'Clear list'}</button>}
          </div>
        </div>}
        <ul className="imp-files" aria-label="Session previews">
          {rows.map((row) => {
            const { fileName, key, phase, result: r } = row;
            const replace = phase === 'conflict' && r?.replaceable;
            const available = admin && (phase === 'ready' || replace);
            return <li key={key}>
              <div className="imp-file-select">{available
                ? <label><input type="checkbox" disabled={blocked} aria-label={`${replace ? 'Replace existing session with' : 'Import'} ${fileName}`}
                    checked={row.selected} onChange={(e) => update(key, { selected: e.target.checked })} /></label>
                : <Icon name={complete(row) ? 'route' : 'book'} />}</div>
              <div className="imp-detail">
                <strong>{fileName}</strong>
                <span className="muted">{fileSize(row.bytes)}{row.compact && row.preparedBytes != null &&
                  ` source · ${fileSize(row.preparedBytes)} prepared locally`}{r
                  ? ` · ${r.runtime} · ${plural(r.messages, 'message')} · ${plural(r.events, 'event')} · ${plural(r.branches, 'branch')}`
                  : row.subagents.length ? ` · ${plural(row.subagents.length, 'subagent')}` : ''}
                  {mask && ` · ${r?.redactions ?? row.masked} masked`}
                  {r?.risks != null && ` · ${plural(r.risks, 'risk')}`}
                </span>
                {r && <span className="imp-subline">{r.title && <>{r.title.slice(0, 120)} · </>}<code>{r.session}</code> · {stamp(Date.parse(r.startedAt))}</span>}
                {phase === 'conflict' && <span className="imp-alert">{replace
                  ? 'Select to replace the entire existing session, including its branches. Previous reviews will be outdated.'
                  : 'Another source owns this ID. Use a different session ID or ask an admin to review.'}</span>}
                {row.error && <span className="imp-error">{row.error}</span>}
                {row.compact && phase === 'local' && <span className="imp-subline">Removed duplicate records and omitted embedded media. Review the prepared text before sending.</span>}
                {phase === 'local' && <LocalPreview row={row} />}
                {r?.warnings.map((w) => <span className="imp-alert" key={w}>{w}</span>)}
              </div>
              <div className="imp-file-actions">
                <span className={`imp-status ${phase}`}>{labels[phase]}</span>
                {admin && rules && complete(row) && r?.risks == null && <button className="imp-link" disabled={blocked}
                  onClick={() => void run([row], false)}>Run risk scan</button>}
                {r && (complete(row) || phase === 'conflict') && <button className="imp-link" onClick={() => open(r.session)}>
                  {phase === 'conflict' ? 'View current' : 'Open session'} <span aria-hidden="true">→</span>
                </button>}
                {!complete(row) && <button className="icon-btn" aria-label={`Remove ${fileName}`} disabled={blocked}
                  onClick={() => setRows((prev) => prev.filter((x) => key !== x.key))}><Icon name="close" /></button>}
              </div>
            </li>;
          })}
        </ul>
      </>}
      {duplicates && <p className="imp-error" role="alert">Several selected files share a session ID. Choose one version per ID.</p>}
      <div className="imp-between imp-footer">
        <div className="imp-detail">
          {!closed && <p>{!hasFiles || local.length
            ? (mask ? 'Common secrets are masked on this device.' : 'Masking is off. Check files will send unmasked content.')
              + (hasFiles ? ' Check files sends data for validation without saving sessions.' : ' Files stay local until you check them.')
            : failed.length ? 'Retry only the uploads that could not be confirmed.'
            : !admin ? 'The check did not save any sessions.'
            : rows.some((r) => r.phase === 'ready' || r.phase === 'conflict') ? 'Review the selected sessions before saving.'
            : 'Remove invalid files or choose corrected copies.'}</p>}
          {!hasFiles && !reading ? <details>
            <summary>Import options</summary>
            <div className="imp-row imp-options">
              <select aria-label="Transcript format" value={format} onChange={(e) => setFormat(e.target.value)}>
                <option value="auto">Detect format automatically</option>
                <option value="claude-jsonl">Claude Code</option><option value="codex-jsonl">Codex CLI</option>
                <option value="gemini-json">Gemini CLI</option><option value="openai-json">OpenAI / ChatML</option>
                <option value="neutral">Nereus branches</option>
              </select>
              <label><input type="checkbox" checked={mask} onChange={(e) => setMask(e.target.checked)} />Mask common secrets</label>
              <label><input type="checkbox" checked={rules} onChange={(e) => setRules(e.target.checked)} />Scan for risks</label>
              <label>Service<input placeholder="Optional service name" maxLength={64} value={service} onChange={(e) => setService(e.target.value)} /></label>
              <label>Environment<select aria-label="File environment" value={environment} onChange={(e) => setEnvironment(e.target.value)}>
                <option value="">No label</option><option value="development">Development</option>
                <option value="staging">Staging</option><option value="production">Production</option>
              </select></label>
            </div>
            {serviceName.count > 0 && <p className="imp-alert">A credential was masked in the service name.</p>}
          </details> : !closed && <span className="muted">{[format === 'auto' ? 'Automatic format detection' : format,
            rules ? 'Risk scan on' : 'Risk scan off', serviceName.text, environment].filter(Boolean).join(' · ')}</span>}
          {closed && <span>Open any session above, even if its timestamps are outside your current filters.</span>}
        </div>
        {hasFiles && !blocked && <div className="imp-row">
          {local.length > 0 && <button className={selected.length || failed.length ? 'btn' : 'btn primary'} onClick={() => void run(local, true)}>
            {local.some((r) => r.phase === 'local') ? 'Check files' : 'Retry checks'}</button>}
          {failed.length > 0 && <button className={selected.length ? 'btn' : 'btn primary'} onClick={() => void run(failed, false)}>Retry uploads ({failed.length})</button>}
          {admin && selected.length > 0 && <button className="btn primary" disabled={duplicates} onClick={() => void run(selected, false)}>
            {selected.some((r) => r.phase === 'conflict') ? 'Import and replace' : 'Import'} {plural(selected.length, 'session')}</button>}
        </div>}
      </div>
    </section>
  );
}

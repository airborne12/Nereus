import { type DragEvent, useMemo, useRef, useState } from 'react';
import { createIngestKey, type IngestResponse, ingestTrajectory } from '../../api/overview.ts';
import { copyText } from '../../lib/browser.ts';
import { fileSize, plural } from '../../lib/agents/format.ts';
import { bundleFiles, type QueuedBundle, scrubSecretsInBrowser } from '../../lib/agents/import.ts';
import { sessionUrl } from '../../lib/agents/pages.ts';
import type { Go } from '../../Root.tsx';
import { Icon } from '../Icon.tsx';
import { Modal } from '../Modal.tsx';

type Tab = 'upload' | 'cli' | 'sdk';

interface CompletedItem extends IngestResponse {
  fileName: string;
  clientRedactions: number;
}

function CopySnippet({ label, code }: { label: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="imp-snippet">
      <div className="ov-between">
        <strong>{label}</strong>
        <button
          type="button"
          className="btn small"
          onClick={() => {
            void copyText(code).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          <Icon name="copy" />{copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre>{code}</pre>
    </div>
  );
}

interface Props {
  admin?: boolean;
  go: Go;
  onImported?: () => void;
  onClose: () => void;
}

export function ImportDialog({ admin, go, onImported, onClose }: Props) {
  const [tab, setTab] = useState<Tab>('upload');
  const [format, setFormat] = useState('auto');
  const [redact, setRedact] = useState(true);
  const [runRules, setRunRules] = useState(true);
  const [bundles, setBundles] = useState<QueuedBundle[]>([]);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<CompletedItem[]>([]);
  const [liveKey, setLiveKey] = useState<string>('');
  const [keyBusy, setKeyBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8090';
  const tokenText = liveKey || '<NEREUS_INGEST_KEY>';

  const addFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setError(null);
    const next = await bundleFiles([...fileList]);
    if (next.length === 0) {
      setError('Select .jsonl or .json agent transcript files (Claude Code, Codex CLI, Gemini CLI or Neutral JSON).');
      return;
    }
    setBundles((prev) => {
      const map = new Map(prev.map((b) => [b.key, b]));
      for (const b of next) map.set(b.key, b);
      return [...map.values()];
    });
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    void addFiles(e.dataTransfer.files);
  };

  const runImport = async () => {
    if (bundles.length === 0) return;
    setBusy(true);
    setError(null);
    const completed: CompletedItem[] = [];
    try {
      for (const b of bundles) {
        let clientRedactions = 0;
        let mainRaw = b.raw;
        if (redact) {
          const r = scrubSecretsInBrowser(mainRaw);
          mainRaw = r.text;
          clientRedactions += r.count;
        }
        const subagents = b.subagents.map((s) => {
          if (!redact) return s;
          const r = scrubSecretsInBrowser(s.raw);
          clientRedactions += r.count;
          return { ...s, raw: r.text };
        });
        const res = await ingestTrajectory({
          format,
          fileName: b.fileName,
          raw: mainRaw,
          ...(subagents.length ? { subagents } : {}),
          redact,
          runRules,
          force: true,
        });
        completed.push({ ...res, fileName: b.fileName, clientRedactions });
      }
      setResults((prev) => [...completed, ...prev]);
      setBundles([]);
      onImported?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      if (completed.length > 0) {
        setResults((prev) => [...completed, ...prev]);
        onImported?.();
      }
    } finally {
      setBusy(false);
    }
  };

  const issueKey = async () => {
    setKeyBusy(true);
    setError(null);
    try {
      const created = await createIngestKey(`shipper-${new Date().toISOString().slice(0, 10)}`);
      setLiveKey(created.key);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setKeyBusy(false);
    }
  };

  const cliOneShot = useMemo(() => [
    `curl -fsSL ${origin}/sdk/nereus-ship.mjs -o nereus-ship.mjs`,
    `node nereus-ship.mjs --url ${origin} --key ${tokenText} --auto --since 7d --redact`,
  ].join('\n'), [origin, tokenText]);

  const cliWatch = useMemo(() =>
    `node nereus-ship.mjs --url ${origin} --key ${tokenText} --auto --redact --watch 5`, [origin, tokenText]);

  const claudeHook = useMemo(() => JSON.stringify({
    hooks: {
      Stop: [{
        hooks: [{
          type: 'command',
          command: `node ~/.local/bin/nereus-ship.mjs --url ${origin} --key ${tokenText} --hook --redact`,
        }],
      }],
    },
  }, null, 2), [origin, tokenText]);

  const sdkSnippet = useMemo(() => [
    `curl -X POST ${origin}/api/ingest/agents \\`,
    `  -H "Authorization: Bearer ${tokenText}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{`,
    `    "format": "auto",`,
    `    "sessionId": "prod-checkout-agent-01",`,
    `    "redact": true,`,
    `    "raw": "{\\"model\\":\\"gpt-5.4\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"Refund order #8821\\"},{\\"role\\":\\"assistant\\",\\"reasoning_content\\":\\"Checking order ledger first\\",\\"tool_calls\\":[{\\"id\\":\\"call_1\\",\\"function\\":{\\"name\\":\\"lookup_order\\",\\"arguments\\":\\"{\\\\\\"id\\\\\\":8821}\\"}}],\\"trace_id\\":\\"7f4a9c12e8b34d56a01928374655abcd\\"},{\\"role\\":\\"tool\\",\\"tool_call_id\\":\\"call_1\\",\\"content\\":\\"{\\\\\\"cents\\\\\\":249}\\" },{\\"role\\":\\"assistant\\",\\"content\\":\\"Refunded 249 cents.\\"}]}"`,
    `  }'`,
  ].join('\n'), [origin, tokenText]);

  return (
    <Modal title="Import trajectories & memories" onClose={onClose} wide>
      <div className="imp-tabs" role="tablist" aria-label="Import method">
        <button type="button" role="tab" aria-selected={tab === 'upload'} onClick={() => setTab('upload')}>
          Upload files (.jsonl / .json)
        </button>
        <button type="button" role="tab" aria-selected={tab === 'cli'} onClick={() => setTab('cli')}>
          Local CLI &amp; Live Watch
        </button>
        <button type="button" role="tab" aria-selected={tab === 'sdk'} onClick={() => setTab('sdk')}>
          Production HTTP / OTel Push
        </button>
      </div>

      {error && <div className="error" role="alert">{error}</div>}

      {tab === 'upload' && (
        <div className="imp-panel">
          <p className="muted small">
            Auto-detects <b>Claude Code</b> (<code>.jsonl</code> + <code>agent-*.jsonl</code> sub-agents),{' '}
            <b>OpenAI Codex CLI</b> (<code>rollout-*.jsonl</code>), <b>Gemini CLI</b> (<code>session-*.json</code>),{' '}
            <b>OpenAI / ChatML</b> messages and <b>Nereus Neutral</b> trees.
          </p>

          <div
            className={'imp-drop' + (dragging ? ' is-drag' : '')}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            <input
              ref={inputRef}
              type="file"
              aria-label="Transcript files"
              accept=".jsonl,.json,application/json,text/plain"
              multiple
              hidden
              onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }}
            />
            <Icon name="upload" size={22} />
            <div>
              <strong>Drop transcript files here</strong>
              <span className="muted small">or pick one or more <code>.jsonl</code> / <code>.json</code> files (include <code>agent-*.jsonl</code> &amp; <code>.meta.json</code> to bundle sub-agents)</span>
            </div>
            <button type="button" className="btn" onClick={() => inputRef.current?.click()}>
              Choose files
            </button>
          </div>

          <div className="train-controls" role="group" aria-label="Import controls">
            <label className="train-select">
              <span>Transcript format</span>
              <select aria-label="Transcript format" value={format} onChange={(e) => setFormat(e.target.value)}>
                <option value="auto">Auto-detect format</option>
                <option value="claude-jsonl">Claude Code (.jsonl)</option>
                <option value="codex-jsonl">OpenAI Codex CLI (.jsonl)</option>
                <option value="gemini-json">Gemini CLI (.json)</option>
                <option value="openai-json">OpenAI / ChatML (.json)</option>
                <option value="neutral">Nereus Neutral branches (.json)</option>
              </select>
            </label>
            <label className="train-check">
              <input type="checkbox" checked={redact} onChange={(e) => setRedact(e.target.checked)} />
              <span>Scrub secrets in browser before upload</span>
            </label>
            <label className="train-check">
              <input type="checkbox" checked={runRules} onChange={(e) => setRunRules(e.target.checked)} />
              <span>Scan sequence safety rules immediately</span>
            </label>
          </div>

          {bundles.length > 0 && (
            <div className="imp-queue" aria-label="Queued transcripts">
              <div className="ov-between">
                <strong>Ready to import ({plural(bundles.length, 'session tree')})</strong>
                <button type="button" className="ov-link" onClick={() => setBundles([])}>Clear queue</button>
              </div>
              <ul>
                {bundles.map((b) => (
                  <li key={b.key}>
                    <code>{b.fileName}</code>
                    <span className="muted small">
                      {fileSize(b.bytes)}
                      {b.subagents.length > 0 ? ` · +${plural(b.subagents.length, 'sub-agent')}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {results.length > 0 && (
            <div className="imp-results" role="region" aria-label="Imported sessions">
              <strong>Imported in this session ({results.length})</strong>
              <table className="imp-table">
                <thead>
                  <tr>
                    <th>Session</th>
                    <th>Harness</th>
                    <th>Imported data</th>
                    <th>Safety</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {results.map((r, i) => (
                    <tr key={`${r.session}-${i}`}>
                      <td>
                        <strong>{r.title || r.session}</strong>
                        <small className="muted"><code>{r.session}</code></small>
                      </td>
                      <td><code>{r.runtime || r.format}</code></td>
                      <td>
                        {plural(r.branches, 'branch')} · {plural(r.events, 'event')} · {plural(r.messages, 'message')}
                        {(r.clientRedactions + (r.redactions ?? 0)) > 0 && (
                          <span className="ag-pill ok">Scrubbed {r.clientRedactions + (r.redactions ?? 0)}</span>
                        )}
                      </td>
                      <td>
                        {r.risks == null ? <span className="muted">Not scanned</span>
                          : r.risks > 0 ? <span className="ag-pill bad">{plural(r.risks, 'risk')}</span>
                          : <span className="ag-pill ok">0 risks</span>}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="ov-link"
                          onClick={() => { onClose(); go(sessionUrl(r.session, null)); }}
                        >
                          Open session →
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>Close</button>
            <button type="button" className="btn primary" disabled={busy || bundles.length === 0} onClick={runImport}>
              <Icon name="upload" />
              {busy ? 'Importing…' : bundles.length > 0 ? `Import ${plural(bundles.length, 'session')}` : 'Import'}
            </button>
          </div>
        </div>
      )}

      {tab === 'cli' && (
        <div className="imp-panel">
          <div className="ov-between imp-keybar">
            <div>
              <strong>Zero-dependency shipper CLI (<code>nereus-ship.mjs</code>)</strong>
              <p className="muted small">
                Syncs <code>~/.claude/projects</code>, <code>~/.codex/sessions</code>, <code>~/.gemini</code> and agent memories over HTTP using pre-flight cursor checks (no direct Doris/Postgres ports required).
              </p>
            </div>
            {admin && (
              <button type="button" className="btn primary small" disabled={keyBusy} onClick={issueKey}>
                {keyBusy ? 'Creating…' : liveKey ? 'Regenerate key' : 'Generate ingestion key'}
              </button>
            )}
          </div>
          {liveKey && (
            <div className="ag-notice">
              Ingestion key created and filled into the commands below: <code>{liveKey}</code> (copy now; write-only token).
            </div>
          )}
          <CopySnippet label="1. Download & sync recent local sessions + memories (past 7 days, client-side redacted)" code={cliOneShot} />
          <CopySnippet label="2. Continuous live watch daemon (streams updates every 5s as you code)" code={cliWatch} />
          <CopySnippet label="3. Optional: Claude Code Stop hook (~/.claude/settings.json)" code={claudeHook} />
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>Close</button>
          </div>
        </div>
      )}

      {tab === 'sdk' && (
        <div className="imp-panel">
          <div className="ov-between imp-keybar">
            <div>
              <strong>Stream from custom Python / TypeScript / LangGraph agents</strong>
              <p className="muted small">
                POST <code>/api/ingest/agents</code> accepts ChatML/OpenAI messages or Nereus Neutral trees. Attach <code>trace_id</code> to correlate tool calls with backend <code>otel_traces</code> and <code>otel_logs</code> in the same Doris database.
              </p>
            </div>
            {admin && !liveKey && (
              <button type="button" className="btn small" disabled={keyBusy} onClick={issueKey}>
                {keyBusy ? 'Creating…' : 'Generate ingestion key'}
              </button>
            )}
          </div>
          <CopySnippet label="HTTP POST /api/ingest/agents (with OTel trace_id correlation & reasoning chain)" code={sdkSnippet} />
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>Close</button>
          </div>
        </div>
      )}
    </Modal>
  );
}

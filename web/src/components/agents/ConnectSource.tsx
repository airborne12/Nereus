import { useEffect, useState } from 'react';
import { sampleId } from '../../../../server/src/semantics/ingest/sample.mjs';
import { createAgentKey, recent, type Receipt } from '../../api/imports.ts';
import { application, clients, type Client, type Connection, type Language, secretPrompt, workstation } from '../../lib/agents/connections.ts';
import { stamp } from '../../lib/agents/format.ts';
import { copyText } from '../../lib/browser.ts';
import { Icon } from '../Icon.tsx';

function Copy({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState('Copy');
  useEffect(() => {
    if (state === 'Copy') return;
    const id = window.setTimeout(() => setState('Copy'), 2200);
    return () => window.clearTimeout(id);
  }, [state]);
  return <button className="btn small" aria-label={`Copy ${label}`} onClick={() => {
    void copyText(text).then(() => setState('Copied'), () => setState('Select and copy'));
  }}><Icon name="copy" /><span aria-live="polite">{state}</span></button>;
}

function Snippet({ label, code }: { label: string; code: string }) {
  return <div className="imp-snippet" role="group" aria-label={label}>
    <div className="imp-between"><span>{label}</span><Copy key={code} text={code} label={label} /></div>
    <pre tabIndex={0}><code>{code}</code></pre>
  </div>;
}

function Credential({ admin, channel }: { admin: boolean; channel: 'cli' | 'http' }) {
  const [name, setName] = useState(channel === 'cli' ? 'Developer workstation' : 'Agent service');
  const [key, setKey] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const create = async () => {
    setCreating(true);
    setError('');
    try { setKey((await createAgentKey(name.trim())).key); }
    catch (e) { setError((e as Error).message); }
    finally { setCreating(false); }
  };
  return <section className="imp-step">
    <h3>Use a private Agent key</h3>
    <p>{admin ? 'Use an existing Agent key or create one for this source.' : 'Ask a team admin for a private Agent key.'} Browser SDK keys cannot send trajectories.</p>
    {admin && (key ? <div className="imp-credential">
      <p>Save this key now. You cannot retrieve it after leaving setup.</p>
      <div className="imp-row">
        <code data-testid="agent-key">{revealed ? key : '••••••••••••••••'}</code>
        <button className="btn small" onClick={() => setRevealed(!revealed)}>{revealed ? 'Hide key' : 'Reveal key'}</button>
        <Copy text={key} label="Agent key" />
        <button className="imp-link" onClick={() => { setKey(''); setRevealed(false); }}>Dismiss</button>
      </div>
    </div> : <form className="imp-row" onSubmit={(e) => { e.preventDefault(); void create(); }}>
      <input aria-label="Agent key name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder="Key name" required />
      <button type="submit" className="btn" disabled={creating || !name.trim()}><Icon name="plus" />{creating ? 'Creating…' : 'Create Agent key'}</button>
    </form>)}
    {error && <p role="alert" className="imp-error">{error}</p>}
    <p>Set <code>NEREUS_INGEST_KEY</code> in your environment or paste it at the hidden terminal prompt below.</p>
    <Snippet label="Bash or Zsh" code={secretPrompt} />
  </section>;
}

function CliSteps({ config, showMemoryHint }: { config: Connection; showMemoryHint: boolean }) {
  const [client, setClient] = useState<Client>('claude');
  const [since, setSince] = useState('24h');
  const [watch, setWatch] = useState(false);
  const [memory, setMemory] = useState(false);
  const commands = workstation(config, client, since, memory, watch);
  return <>
    <section className="imp-step">
      <h3>Send a sample from your terminal</h3>
      <p>Requires Node.js 20 or newer. The sample writes a synthetic order lookup without reading local transcripts.</p>
      <Snippet label="Download the CLI and send a sample" code={commands.install + ' &&\n' + commands.sample} />
      <details>
        <summary>Test credentials without sending a sample</summary>
        <Snippet label="Download and check access" code={commands.install + ' &&\n' + commands.check} />
      </details>
    </section>
    <section className="imp-step">
      <h3>Choose what to sync</h3>
      <div className="imp-row imp-options">
        <label>Client<select aria-label="Client" value={client} onChange={(e) => { setClient(e.target.value as Client); setMemory(false); }}>
          {Object.entries(clients).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label>Modified within<select aria-label="Modified within" value={since} onChange={(e) => setSince(e.target.value)}>
          <option value="1h">Last hour</option><option value="24h">Last 24 hours</option>
          <option value="7d">Last 7 days</option><option value="30d">Last 30 days</option>
        </select></label>
      </div>
      <div className="imp-row imp-options">
        <label><input type="checkbox" checked={watch} onChange={(e) => setWatch(e.target.checked)} />Watch every 30 seconds</label>
        {client !== 'codex' && <label><input type="checkbox" checked={memory} onChange={(e) => setMemory(e.target.checked)} />Include memory stores</label>}
      </div>
      {showMemoryHint && !memory && <p>{client === 'codex' ? 'Choose Claude Code or Gemini CLI to sync memory.' : 'To sync memory, select Include memory stores and review the local preview first.'}</p>}
      {memory && <p className="imp-alert">Sends complete memory snapshots from the selected clients across all projects, regardless of date. Missing entries can be marked removed.</p>}
      <p>Check the file list first. Common secrets are masked locally. Repeated runs update changed sessions owned by this key.</p>
      <Snippet label="Preview locally" code={commands.dry} />
      <Snippet label={watch ? 'Start continuous sync' : 'Sync once'} code={commands.send} />
      {watch && <p>Keep this process running. Press Ctrl+C to stop.</p>}
    </section>
  </>;
}

function AppSteps({ config }: { config: Connection }) {
  const [language, setLanguage] = useState<Language>('curl');
  return <>
    <section className="imp-step">
      <h3>Send a sample request</h3>
      <p>Run this in a trusted backend or terminal. Repeating the same request will skip the existing session.</p>
      <div className="imp-switch" role="group" aria-label="Example language">
        {(['curl', 'Python', 'Node.js'] as const).map((l) => <button key={l} aria-pressed={l === language} onClick={() => setLanguage(l)}>{l}</button>)}
      </div>
      <Snippet label="POST /api/ingest/agents" code={application(config, language)} />
    </section>
    <section className="imp-step">
      <h3>Connect your application</h3>
      <p>Send a complete conversation after each run. Use a unique <code>sessionId</code> per run across environments and reuse it for retries.
        Replace <code>serviceName</code>, <code>title</code> and <code>messages</code> with your own values.</p>
      <p>Include ISO <code>timestamp</code> values, <code>model</code>, <code>usage</code> and <code>tool_calls</code> where available.
        Attach a real <code>trace_id</code> to assistant messages to link backend telemetry. Send OTLP spans separately through your collector.</p>
      <details>
        <summary>Validation, limits and updates</summary>
        <p>POST the same JSON to <code>/api/ingest/agents/validate</code> for a preview without saving. The limit is 32 MiB over the wire and 64 MiB after gzip expansion.</p>
        <p>For a changed session, review the preview first. If <code>replaceable</code> is true, set <code>force</code> to true and send <code>currentRevision</code> as <code>expectedRevision</code>. A stale write returns HTTP 409.</p>
      </details>
    </section>
  </>;
}

export const guidance: Record<string, string> = {
  scan_pending: 'Saved. Retry the same request to finish the risk scan.',
  invalid_input: 'Review the response for the invalid field or line, then send the corrected data.',
  storage: 'Ask an admin to check the import tables and Stream Load endpoint, then retry.',
  size_limit: 'Use gzip or split into smaller sessions.',
  conflict: 'Check the latest session before replacing, or use a different ID.',
  memory_partial: 'Some memory stores were busy or could not be saved. Retry the sync.',
};

interface Props {
  admin: boolean;
  channel: 'cli' | 'http';
  showMemoryHint: boolean;
  setupId: string;
  open: (id: string) => void;
  onActivity: () => void;
}

function Receiver({ channel, setupId, open, onActivity, environment }: Props & { environment: string }) {
  const [items, setItems] = useState<Receipt[]>([]);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    const ac = new AbortController();
    let timeout = 0;
    let last: string | undefined;
    let attempts = 0;
    const check = async () => {
      try {
        const { items } = await recent({ channel, setupId, environment }, ac.signal);
        if (ac.signal.aborted) return;
        setItems(items);
        setError('');
        if (items[0] && last !== items[0].id) { last = items[0].id; onActivity(); }
      } catch (e) { if (!ac.signal.aborted) setError((e as Error).message); }
      if (ac.signal.aborted) return;
      if (++attempts < 200) timeout = window.setTimeout(check, 3000);
      else setPaused(true);
    };
    setPaused(false);
    void check();
    return () => { ac.abort(); window.clearTimeout(timeout); };
  }, [channel, setupId, tick, onActivity, environment]);
  const last = items[0];
  const session = items.find((r) => r.session);
  const sample = session?.session === sampleId(channel, setupId, environment);
  const failed = last?.status === 'rejected' || last?.status === 'failed';
  const verified = items.some((r) => r.status === 'verified');
  const title = error ? 'Status unavailable' : failed ? 'Last request failed'
    : session ? sample ? 'Sample received' : 'Session received'
    : verified ? 'Access verified' : 'Waiting for a session';
  return <aside className="imp-receiver imp-card" aria-label="Connection status">
    <div className="imp-between"><strong>Connection status</strong>
      <button className="icon-btn" aria-label="Refresh status" title="Refresh status" onClick={() => setTick((x) => x + 1)}><Icon name="refresh" /></button></div>
    <div aria-live="polite">
      <div className={`imp-indicator ${failed || error ? 'bad' : session ? 'ok' : ''}`}>{title}</div>
      {error && <p className="imp-error">{error}</p>}
      {last?.reason && <p className="imp-alert">{guidance[last.reason]}</p>}
      {session?.session ? <>
        <p><code>{session.session}</code><br />{session.messages} messages · {session.events} events<br />{stamp(Date.parse(session.receivedAt))}</p>
        {sample && <p>Open <code>lookup_order</code> to check the request for order 1042 and the delivery status it returned.</p>}
        <button className="btn primary" onClick={() => open(session.session!)}>Open session <Icon name="chevron-right" /></button>
      </> : <p>{verified ? 'The key works. Send a sample to verify storage.' : 'Run the example on this page. Only requests from this setup will appear here.'}</p>}
      {paused && <p>Automatic checks paused. Refresh to check again.</p>}
    </div>
    <details>
      <summary>Nothing arriving?</summary>
      <p>Check the server URL and the response in your terminal. HTTP 401 means the key is missing, revoked or for the browser SDK.</p>
      <p>Keep the example’s setup ID for this check. Other requests appear in Recent activity.</p>
    </details>
  </aside>;
}

export function ConnectSource(props: Props) {
  const { channel, admin, setupId, showMemoryHint } = props;
  const [environment, setEnvironment] = useState(channel === 'cli' ? 'development' : 'staging');
  const origin = window.location.origin;
  const config = { setupId, environment, origin };
  return <div className="imp-setup">
    <div className="imp-card imp-steps">
      <div className="imp-between imp-settings">
        <h2>{channel === 'cli' ? 'Workstation setup' : 'HTTP API setup'}</h2>
        <label>Environment<select aria-label="Environment" value={environment} onChange={(e) => setEnvironment(e.target.value)}>
          <option value="development">Development</option><option value="staging">Staging</option><option value="production">Production</option>
        </select></label>
      </div>
      {location.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
        && <p className="imp-alert">This host uses HTTP. Use HTTPS before sending credentials or private data.</p>}
      <Credential admin={admin} channel={channel} />
      {channel === 'cli' ? <CliSteps config={config} showMemoryHint={showMemoryHint} /> : <AppSteps config={config} />}
    </div>
    <Receiver key={environment} {...props} environment={environment} />
  </div>;
}

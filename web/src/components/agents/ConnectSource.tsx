import { useEffect, useState } from 'react';
import { sampleId } from '../../../../server/src/semantics/ingest/sample.mjs';
import { createAgentKey, recent, type Receipt } from '../../api/imports.ts';
import {
  application, buildSampleOtlpPayload, clients, type Client, type Connection, type Language,
  otlpEnvSnippet, otlpFrameworkSnippet, type OtlpFramework, sdkInstall, type SdkLanguage,
  sdkSnippet, secretPrompt, workstation,
} from '../../lib/agents/connections.ts';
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

function Credential({ admin, channel, onKeyCreated }: { admin: boolean; channel: 'sdk' | 'otlp' | 'cli'; onKeyCreated?: (k: string) => void }) {
  const defaultName = channel === 'cli' ? 'Developer workstation' : channel === 'otlp' ? 'OTel collector / service' : 'Agent SDK service';
  const [name, setName] = useState(defaultName);
  const [key, setKey] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const create = async () => {
    setCreating(true);
    setError('');
    try {
      const created = (await createAgentKey(name.trim())).key;
      setKey(created);
      onKeyCreated?.(created);
    } catch (e) { setError((e as Error).message); }
    finally { setCreating(false); }
  };
  return <section className="imp-step">
    <h3>Create an Agent key</h3>
    <p>{admin ? 'Create a dedicated Agent key for this service or workstation.' : 'Ask a team admin for a private Agent key.'} Browser RUM keys cannot write agent trajectories.</p>
    {admin && (key ? <div className="imp-credential">
      <p>Save this key now. You cannot view it again after leaving this page.</p>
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
    <p>Export <code>NEREUS_API_KEY</code> in your service or shell environment:</p>
    <Snippet label="Export key in Bash or Zsh" code={secretPrompt} />
  </section>;
}

function LiveTestButton({
  admin,
  channel,
  config,
  createdKey,
  onSent,
}: {
  admin: boolean;
  channel: 'sdk' | 'otlp';
  config: Connection;
  createdKey: string;
  onSent: () => void;
}) {
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState('');
  const [sentId, setSentId] = useState('');

  if (!admin) return null;

  const sendSample = async () => {
    setSending(true);
    setErr('');
    try {
      const sample = buildSampleOtlpPayload(channel, config.setupId, config.environment);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Nereus-Environment': config.environment,
        'X-Nereus-Setup-Id': config.setupId,
      };
      if (channel === 'sdk') headers['X-Nereus-SDK'] = 'browser-verify/0.2.0';
      if (createdKey) headers.Authorization = `Bearer ${createdKey}`;
      const res = await fetch('/api/otlp/v1/traces', {
        method: 'POST',
        headers,
        body: JSON.stringify(sample.body),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      setSentId(sample.sessionId);
      onSent();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="imp-row">
      <button type="button" className="btn" disabled={sending} onClick={() => void sendSample()}>
        <Icon name="route" />
        {sending ? 'Sending OTLP sample…' : sentId ? 'Resend sample trace' : 'Send sample trace now'}
      </button>
      {sentId && <small>Verified pipeline with <code>{sentId}</code> — open it on the right.</small>}
      {err && <small role="alert" className="imp-error">{err}</small>}
    </div>
  );
}

function SdkSteps({ admin, config, createdKey, onSent }: { admin: boolean; config: Connection; createdKey: string; onSent: () => void }) {
  const [lang, setLang] = useState<SdkLanguage>('Python');
  const [rawLang, setRawLang] = useState<Language>('curl');
  return <>
    <section className="imp-step">
      <h3>Install the SDK & wrap your client in 1 line</h3>
      <p>The SDK captures full context windows, prefix-cache hits, tool results, compactions and active OpenTelemetry <code>trace_id</code>s asynchronously in the background.</p>
      <div className="imp-switch" role="group" aria-label="SDK language">
        {(['Python', 'Node.js'] as const).map((l) => (
          <button type="button" key={l} aria-pressed={l === lang} onClick={() => setLang(l)}>{l}</button>
        ))}
      </div>
      <Snippet label={`Install (${lang})`} code={sdkInstall(config, lang)} />
      <Snippet label={`${lang} · 1-line client wrapper + @observe`} code={sdkSnippet(config, lang)} />
      <LiveTestButton admin={admin} channel="sdk" config={config} createdKey={createdKey} onSent={onSent} />
    </section>
    <section className="imp-step">
      <h3>Advanced: Compaction markers & custom REST</h3>
      <p>If your custom agent summarizes or truncates history, call <code>{lang === 'Python' ? 'nereus.record_compaction(pre_tokens=..., post_tokens=...)' : 'recordCompaction({ preTokens, postTokens })'}</code> so Context X-Ray pinpoints dropped constraints.</p>
      <details>
        <summary>Using Go, Java, Rust or direct HTTP JSON?</summary>
        <p>Either point any standard OpenTelemetry SDK at <code>{config.origin}/api/otlp</code> (see the OpenTelemetry tab), or POST a session snapshot directly:</p>
        <div className="imp-switch" role="group" aria-label="Example language">
          {(['curl', 'Python', 'Node.js'] as const).map((l) => (
            <button type="button" key={l} aria-pressed={l === rawLang} onClick={() => setRawLang(l)}>{l}</button>
          ))}
        </div>
        <Snippet label="POST /api/ingest/agents" code={application(config, rawLang)} />
      </details>
    </section>
  </>;
}

function OtlpSteps({ admin, config, createdKey, onSent }: { admin: boolean; config: Connection; createdKey: string; onSent: () => void }) {
  const [fw, setFw] = useState<OtlpFramework>('OpenLLMetry');
  return <>
    <section className="imp-step">
      <h3>Point your OTLP exporter at Nereus</h3>
      <p>Nereus natively accepts OTLP/HTTP (both Protobuf and JSON) at <code>/api/otlp/v1/traces</code>. Backend microservice spans and GenAI spans land in the same Doris database automatically.</p>
      <Snippet label="Standard OpenTelemetry environment variables" code={otlpEnvSnippet(config)} />
      <LiveTestButton admin={admin} channel="otlp" config={config} createdKey={createdKey} onSent={onSent} />
    </section>
    <section className="imp-step">
      <h3>Compatible GenAI instrumentations</h3>
      <p>Works out of the box with OTel <code>gen_ai.*</code> semantic conventions, OpenLLMetry, OpenInference (Phoenix / LangGraph), Vercel AI SDK, and Claude Code native telemetry:</p>
      <div className="imp-switch" role="group" aria-label="OpenTelemetry framework">
        {(['OpenLLMetry', 'OpenInference', 'Vercel AI SDK', 'Claude Code'] as const).map((item) => (
          <button type="button" key={item} aria-pressed={item === fw} onClick={() => setFw(item)}>{item}</button>
        ))}
      </div>
      <Snippet label={`${fw} setup`} code={otlpFrameworkSnippet(config, fw)} />
    </section>
  </>;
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
  channel: 'sdk' | 'otlp' | 'cli';
  showMemoryHint: boolean;
  setupId: string;
  open: (id: string) => void;
  onActivity: () => void;
}

function Receiver({ channel, setupId, open, onActivity, environment, bump }: Props & { environment: string; bump: number }) {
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
        // Match by setupId across sdk / otlp / http / cli so any verification snippet for this setup lights up immediately.
        const { items } = await recent({ setupId, environment }, ac.signal);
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
  }, [channel, setupId, tick, bump, onActivity, environment]);
  const last = items[0];
  const session = items.find((r) => r.session);
  const expectedSample = channel === 'cli'
    ? sampleId('cli', setupId, environment)
    : `sample-${channel}-${environment}-${setupId}`.slice(0, 128);
  const sample = session?.session === expectedSample || session?.session === sampleId('http', setupId, environment);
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
        {sample && <p>Open <code>lookup_order</code> to verify tool arguments, prefix-cache tokens and the reconstructed context window.</p>}
        <button className="btn primary" onClick={() => open(session.session!)}>Open session <Icon name="chevron-right" /></button>
      </> : <p>{verified ? 'The key works. Send a sample trace to verify storage.' : 'Run the snippet or click Send sample trace now to verify end-to-end ingestion.'}</p>}
      {paused && <p>Automatic checks paused. Refresh to check again.</p>}
    </div>
    <details>
      <summary>Nothing arriving?</summary>
      <p>Check the server URL and <code>Authorization: Bearer &lt;key&gt;</code>. HTTP 401 means the key is missing, revoked or a browser RUM key.</p>
      <p>Requests without this page’s setup ID appear below in Recent activity.</p>
    </details>
  </aside>;
}

const titles: Record<Props['channel'], string> = {
  sdk: 'Python & Node.js SDK setup',
  otlp: 'OpenTelemetry (OTLP) setup',
  cli: 'Coding Agents CLI sync',
};

export function ConnectSource(props: Props) {
  const { channel, admin, setupId, showMemoryHint } = props;
  const [environment, setEnvironment] = useState(channel === 'cli' ? 'development' : 'staging');
  const [createdKey, setCreatedKey] = useState('');
  const [bump, setBump] = useState(0);
  const origin = window.location.origin;
  const config = { setupId, environment, origin };
  return <div className="imp-setup">
    <div className="imp-card imp-steps">
      <div className="imp-between imp-settings">
        <h2>{titles[channel]}</h2>
        <label>Environment<select aria-label="Environment" value={environment} onChange={(e) => setEnvironment(e.target.value)}>
          <option value="development">Development</option><option value="staging">Staging</option><option value="production">Production</option>
        </select></label>
      </div>
      {location.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
        && <p className="imp-alert">This host uses HTTP. Use HTTPS before sending credentials or private data.</p>}
      <Credential admin={admin} channel={channel} onKeyCreated={setCreatedKey} />
      {channel === 'sdk' && <SdkSteps admin={admin} config={config} createdKey={createdKey} onSent={() => setBump((n) => n + 1)} />}
      {channel === 'otlp' && <OtlpSteps admin={admin} config={config} createdKey={createdKey} onSent={() => setBump((n) => n + 1)} />}
      {channel === 'cli' && <CliSteps config={config} showMemoryHint={showMemoryHint} />}
    </div>
    <Receiver key={environment} {...props} environment={environment} bump={bump} />
  </div>;
}

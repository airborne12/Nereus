import { useCallback, useState } from 'react';
import { type Channel, recent, type Receipt } from '../../api/imports.ts';
import { ConnectSource, guidance } from '../../components/agents/ConnectSource.tsx';
import { FileImport } from '../../components/agents/FileImport.tsx';
import { useRead } from '../../components/agents/useRead.ts';
import { Icon, type IconName } from '../../components/Icon.tsx';
import { plural, stamp } from '../../lib/agents/format.ts';
import { sessionUrl } from '../../lib/agents/pages.ts';
import { newId } from '../../lib/browser.ts';
import type { Go } from '../../Root.tsx';

type VisibleChannel = 'sdk' | 'otlp' | 'cli' | 'upload';

const methods: { id: VisibleChannel; title: string; short: string; detail: string; icon: IconName }[] = [
  { id: 'sdk', title: 'Python & JS SDK', short: 'SDK', detail: '1-line OpenAI, Anthropic & @observe', icon: 'code' },
  { id: 'otlp', title: 'OpenTelemetry', short: 'OTel', detail: 'OTLP/HTTP · OpenLLMetry & Phoenix', icon: 'sitemap' },
  { id: 'cli', title: 'Coding Agents', short: 'CLI', detail: 'Claude Code, Codex or Gemini sync', icon: 'laptop' },
  { id: 'upload', title: 'Upload files', short: 'Files', detail: 'Inspect JSONL locally or try sample', icon: 'upload' },
];

const names: Record<Channel, string> = {
  sdk: 'Python / JS SDK',
  otlp: 'OpenTelemetry',
  cli: 'Coding Agents CLI',
  upload: 'File upload',
  http: 'HTTP API',
};

export function ImportMethods({ channel, change }: { channel?: Channel; change: (id: VisibleChannel) => void }) {
  const active: VisibleChannel | undefined = channel === 'http' ? 'sdk' : channel;
  return <nav className="imp-methods" aria-label="Import method">
    {methods.map((m) => <button key={m.id} aria-label={m.title} title={m.title}
      aria-current={m.id === active ? 'page' : undefined} onClick={() => change(m.id)}>
      <span className="imp-symbol"><Icon name={m.icon} /></span>
      <span><strong className="imp-short">{m.short}</strong><strong className="imp-full">{m.title}</strong><small>{m.detail}</small></span>
    </button>)}
  </nav>;
}

const statuses: Record<Receipt['status'], string> = {
  imported: 'Imported', unchanged: 'Unchanged', verified: 'Verified', memories: 'Synced', rejected: 'Rejected', failed: 'Failed',
};

function Activity({ version, open, reload }: { version: number; open: (id: string) => void; reload: () => void }) {
  const [filter, setFilter] = useState<Channel | ''>('');
  const [keyId, setKeyId] = useState('');
  const [attention, setAttention] = useState(false);
  const [limit, setLimit] = useState(6);
  const read = useCallback((signal: AbortSignal) => recent({ channel: filter || undefined, keyId: keyId || undefined,
    attention: attention ? 1 : undefined }, signal), [filter, keyId, attention, version]);
  const { data, error } = useRead(read);
  const sources = new Map(data?.sources?.map((s) => [s.id, s]));
  const source = sources.get(keyId);
  return <section className="imp-history imp-card" aria-label="Recent activity">
    <header className="imp-between">
      <h2>Recent activity</h2>
      <div className="imp-row">
        <span className="muted">Latest 50 · 30 days</span>
        <label><input type="checkbox" checked={attention} onChange={(e) => { setAttention(e.target.checked); setLimit(6); }} />Needs attention</label>
        {(sources.size > 0 || keyId) && <select aria-label="Filter by Agent key" value={keyId}
          onChange={(e) => { setKeyId(e.target.value); setLimit(6); }}>
          <option value="">All keys</option>
          {data?.sources?.map((s) => <option key={s.id} value={s.id}>{s.name} · #{s.id}{s.revoked ? ' (revoked)' : ''}</option>)}
        </select>}
        <select aria-label="Filter activity" value={filter} onChange={(e) => { setFilter(e.target.value as Channel | ''); setLimit(6); }}>
          <option value="">All sources</option>
          {methods.map(({ id }) => <option key={id} value={id}>{names[id]}</option>)}
          <option value="http">{names.http}</option>
        </select>
        <button className="icon-btn" aria-label="Refresh activity" title="Refresh activity" onClick={reload}><Icon name="refresh" /></button>
      </div>
    </header>
    {source && <p className="imp-source-state">{source.name} · {source.revoked ? 'Revoked' : 'Active key'} · {source.lastSessionAt
      ? 'Last session received ' + stamp(Date.parse(source.lastSessionAt)) : 'No session received in the last 30 days'}</p>}
    {error && <p role="alert" className="imp-error">{error}</p>}
    {!data && !error && <p className="imp-empty">Reading import history…</p>}
    {data && (data.items.length ? <>
      <div className="imp-grid imp-grid-header"><span>Received</span><span>Source</span><span>Session</span><span>Details</span><span>Status</span></div>
      <ul>{data.items.slice(0, limit).map((r) => <li className="imp-grid" key={r.id}>
        <time dateTime={r.receivedAt}>{stamp(Date.parse(r.receivedAt))}</time>
        <span className="imp-truncate">{names[r.channel] ?? r.channel}{r.environment && <small title={r.environment}>{r.environment}</small>}
          {r.keyId && <small title={(sources.get(r.keyId)?.name ?? 'Agent key') + ' · #' + r.keyId}>{sources.get(r.keyId)?.name ?? '#' + r.keyId}</small>}</span>
        <span className="imp-truncate">{r.session
          ? <button className="imp-link" title={r.session} onClick={() => open(r.session!)}>{r.session}</button>
          : r.status === 'verified' ? 'Access check' : r.status === 'memories' ? 'Memory sync' : 'No session saved'}</span>
        <span>{r.reason ? guidance[r.reason] : r.messages != null ? plural(r.messages, 'message') + ' · ' + plural(r.events ?? 0, 'event')
          : r.status === 'verified' ? 'Key accepted' : 'Snapshot received'}
          {!!r.redactions && <small>{r.redactions} masked</small>}</span>
        <span className={`imp-status ${r.status}`}>{statuses[r.status]}</span>
      </li>)}</ul>
      {data.items.length > limit && <button className="imp-link imp-more" onClick={() => setLimit((n) => n + 12)}>Show more</button>}
    </> : <div className="imp-empty"><Icon name="route" /><span>{attention || keyId || filter
      ? 'No activity matches these filters.' : 'No recent activity. Connect an SDK, OpenTelemetry exporter or file above to inspect your first trajectory.'}</span>
      {(attention || keyId || filter) && <button className="imp-link" onClick={() => { setAttention(false); setKeyId(''); setFilter(''); }}>Clear filters</button>}</div>)}
  </section>;
}

export function ImportsPage({ search, go, admin }: { search: string; go: Go; admin: boolean }) {
  const params = new URLSearchParams(search);
  const rawSource = params.get('source');
  const channel: VisibleChannel = rawSource === 'http'
    ? 'sdk'
    : methods.find((m) => m.id === rawSource)?.id ?? (params.get('sample') === '1' ? 'upload' : 'sdk');
  const [setup] = useState(newId);
  const [version, setVersion] = useState(0);
  const onActivity = useCallback(() => setVersion((n) => n + 1), []);
  const origin = window.history.state;
  const open = (id: string) => go(sessionUrl(id, null), { state: { label: 'Data sources', from: location.pathname + search, parent: origin } });
  const change = (id: VisibleChannel) => go(`/agents/imports?source=${id}`, { replace: true, state: origin });
  return <div className="imp-page">
    <div className="imp-content">
      <header className="imp-between imp-heading">
        <div>
          {origin?.from?.startsWith('/agents/') && origin.label &&
            <button className="imp-link" onClick={() => go(origin.from, { state: origin.parent })}>← {origin.label}</button>}
          <h1>Data sources</h1>
          <p>Instrument apps in 1 line with the Nereus SDK, stream standard OpenTelemetry GenAI spans, or sync local Coding Agents.</p>
        </div>
        {admin && <button className="btn" onClick={() => go('/team')}><Icon name="settings" />Manage keys</button>}
      </header>
      <ImportMethods channel={channel} change={change} />
      <div hidden={channel !== 'upload'}><FileImport admin={admin} open={open} onActivity={onActivity} sample={params.get('sample') === '1'} /></div>
      {channel !== 'upload' && <ConnectSource key={channel} admin={admin} channel={channel} open={open}
        setupId={setup} showMemoryHint={params.get('memories') === '1'} onActivity={onActivity} />}
      <Activity version={version} open={open} reload={onActivity} />
    </div>
  </div>;
}

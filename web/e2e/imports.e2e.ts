// Customer journey against the built app and disposable Doris/PostgreSQL databases.
// Files are synthetic. The hosted CLI and all three code samples run exactly as copied.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { chromium, type Browser, type Page, type Request, type Route } from 'playwright';
import { startDemo } from '../../server/demo/trajectories.ts';

const exec = promisify(execFile);
const shots = process.env.SHOTS;
const errors: string[] = [];
const tmp = mkdtempSync(join(tmpdir(), 'nereus-first-import-'));
let demo: Awaited<ReturnType<typeof startDemo>>;
let browser: Browser;
let page: Page;

async function login(member = false) {
  const ctx = await browser.newContext({
    viewport: member ? { width: 390, height: 844 } : { width: 1440, height: 940 },
    timezoneId: 'UTC', colorScheme: member ? 'dark' : 'light',
  });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: demo.url });
  const auth = await ctx.request.post(demo.url + '/api/auth/login',
    { data: { email: (member ? 'member' : 'admin') + '@example.com', password: 'examplesecret' } });
  assert.equal(auth.ok(), true);
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  p.setDefaultTimeout(16000);
  await p.goto(demo.url + (member ? '/agents/imports' : '/'));
  if (!member) {
    const first = p.getByRole('button', { name: /Upload files/ });
    await first.waitFor();
    if (shots) await p.screenshot({ path: shots + '/imports-empty.png' });
    await first.click();
  }
  await p.getByRole('heading', { name: 'Data sources' }).waitFor();
  return p;
}

before(async () => {
  if (shots) mkdirSync(shots, { recursive: true });
  demo = await startDemo(Date.now(), 0, undefined, { empty: true });
  await demo.store.setup('admin@example.com', 'Ada Admin', 'examplesecret');
  await demo.store.createUser('member@example.com', 'Max Member', 'examplesecret', 'member');
  browser = await chromium.launch();
  page = await login();
});

after(async () => {
  try { await browser?.close(); } finally { await demo?.stop(); rmSync(tmp, { recursive: true, force: true }); }
  assert.deepEqual(errors, []);
});

const shot = async (name: string, p = page) => {
  await p.mouse.move(1, 1);
  assert.equal(await p.locator('.imp-page').evaluate((e) => e.scrollWidth <= e.clientWidth), true, name);
  if (shots) await p.screenshot({ path: `${shots}/imports-${name}.png` });
};
const button = (name: string | RegExp, p = page) => p.getByRole('button', { name, exact: typeof name === 'string' });
const file = (name: string, raw: string) => ({ name, mimeType: 'application/json', buffer: Buffer.from(raw) });
const chat = (id: string, user: string) => file(id + '.json', JSON.stringify({
  sessionId: id, startTime: '2026-10-10T13:00:00.000Z',
  messages: [{ role: 'user', content: user }, { role: 'assistant', content: 'Order is being delivered.' }],
}));

test('upload checks stay local until consent, recover a lost response and open an old session after reload', async () => {
  await page.getByText(/No recent activity/).waitFor();
  await shot('start');
  const panel = page.getByRole('region', { name: 'File import' });
  const writes: string[] = [];
  const sent: string[] = [];
  const monitor = (r: Request) => {
    if (r.url().includes('/api/ingest/agents')) sent.push(r.postData() ?? '');
  };
  page.on('request', monitor);
  const loseReplies = async (route: Route) => {
    const id = JSON.parse(route.request().postDataJSON().raw).sessionId;
    writes.push(id);
    if (writes.length <= 2) {
      const reply = await route.fetch();
      assert.equal(reply.status(), 200);
      await route.abort('failed'); // network loss after a real commit
    } else await route.continue();
  };
  await page.route('**/api/ingest/agents', loseReplies);
  // The first lookup is also offline. The second upload can be verified without a retry.
  await page.route(/\/api\/agents\/imports\?.*setupId=/, (route) => route.abort('failed'), { times: 1 });
  await panel.getByLabel('Transcript files').setInputFiles([
    chat('parcel-102', 'Check parcel 102. password=private-demo-account'),
    file('broken.jsonl', '{"type":"session_meta"}\nnot json'),
    chat('parcel-104', 'Can I change the delivery address?'),
  ]);
  await panel.getByText(/Invalid JSON on line 2/).waitFor();
  const first = panel.locator('li').filter({ hasText: 'parcel-102.json' });
  await first.getByText('Inspect before sending').click();
  await first.locator('pre').waitFor();
  assert.match(await first.locator('pre').innerText(), /password=\[REDACTED\]/);
  assert.doesNotMatch(await first.innerText(), /private-demo-account/);
  await shot('local');
  assert.equal(sent.length, 0);
  await button('Check files').click();
  await button('Import 2 sessions').waitFor();
  assert.equal(writes.length, 0);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((s) => !s.includes('private-demo-account') && !s.includes('not json')));
  await shot('preview');
  await button('Import 2 sessions').click();
  await button('Retry uploads (1)').waitFor();
  await first.getByText('Unconfirmed').waitFor();
  await panel.getByText(/Confirmed by the server receipt/).waitFor();
  assert.deepEqual(writes, ['parcel-102', 'parcel-104']);
  await shot('recovery');
  await button('Retry uploads (1)').click();
  await panel.getByText('Already imported').waitFor();
  assert.deepEqual(writes, ['parcel-102', 'parcel-104', 'parcel-102']);
  await page.unroute('**/api/ingest/agents', loseReplies);
  page.off('request', monitor);
  await page.reload();
  const history = page.getByRole('region', { name: 'Recent activity' });
  await history.getByText('Unchanged').waitFor();
  await shot('activity');
  await history.getByRole('button', { name: 'parcel-102' }).first().click();
  await page.getByRole('heading', { name: /Check parcel 102/ }).waitFor();
  assert.equal(await page.getByText(/private-demo-account/).count(), 0);
  await page.goto(demo.url + '/agents/overview?from=1577836800000&to=1577923200000');
  await button('Open latest run').click();
  await page.getByRole('heading', { name: /Check parcel 102|change the delivery address/ }).waitFor();
});

test('duplicates skip and changed content requires a specific confirmation', async () => {
  await page.goto(demo.url + '/agents/imports?source=upload');
  const panel = page.getByRole('region', { name: 'File import' });
  await panel.getByLabel('Transcript files').setInputFiles([chat('parcel-104', 'Can I change the delivery address?'),
    chat('parcel-102', 'Check the updated delivery window')]);
  await button('Check files').click();
  await panel.getByText('Already imported').waitFor();
  const confirm = panel.getByLabel('Replace existing session with parcel-102.json');
  await confirm.waitFor();
  assert.equal(await confirm.isChecked(), false);
  assert.equal(await button(/Import and replace/).count(), 0);
  await shot('conflict');
  await confirm.check();
  await button('Import and replace 1 session').click();
  await panel.getByText('Imported', { exact: true }).waitFor();
  await panel.locator('li').filter({ hasText: 'parcel-102.json' }).getByRole('button', { name: 'Open session' }).click();
  await page.getByRole('heading', { name: /updated delivery window/ }).waitFor();
});

test('a labeled file can be found using the same filters as production traffic', async () => {
  await page.goto(demo.url + '/agents/imports?source=upload');
  const panel = page.getByRole('region', { name: 'File import' });
  await panel.getByText('Import options').click();
  await panel.getByLabel('Service', { exact: true }).fill('warehouse-check');
  await panel.getByLabel('File environment').selectOption('staging');
  await panel.getByLabel('Transcript files').setInputFiles(chat('delivery-source-103', 'What time will the driver arrive?'));
  await button('Check files').click();
  await panel.getByText(/warehouse-check · staging/).waitFor();
  await button('Import 1 session').click();
  await panel.getByText('Imported', { exact: true }).waitFor();
  const api = await page.request.get(demo.url +
    '/api/agents/sessions?from=2026-10-09T00:00:00Z&to=2026-10-11T00:00:00Z&f=service_name:eq:warehouse-check&f=environment:eq:staging');
  const result = await api.json();
  assert.equal(result.total, 1);
  assert.equal(result.rows[0].session_id, 'delivery-source-103');
  await button('Open session').click();
  await page.getByText(/warehouse-check · staging/).waitFor();
});

async function verifyOrder(detail: Page, capture = false) {
  await detail.getByText('When will order 1042 arrive?', { exact: true }).first().waitFor();
  await detail.getByText('Your order is on the way and should arrive today.', { exact: true }).first().waitFor();
  await detail.getByText(/nereus-example/).first().waitFor();
  if (capture && shots) await detail.screenshot({ path: shots + '/imports-session.png' });
  await detail.getByRole('treeitem').filter({ hasText: 'lookup_order' }).first().click();
  await detail.getByRole('heading', { name: /^Step 1/ }).waitFor();
  await detail.getByText(/out for delivery/i).first().waitFor();
  const args = detail.locator('.ag-arguments');
  if (await args.count()) await args.first().locator('summary').click();
  assert.match(await detail.locator('.ag-says').allInnerTexts().then((parts) => parts.join(' ')), /order_id[^\d]*1042/);
  if (capture && shots) await detail.screenshot({ path: shots + '/imports-tool.png' });
}

async function verifyReceiver() {
  const id = await page.locator('.imp-receiver code').first().innerText();
  const detail = await page.context().newPage();
  try {
    detail.setDefaultTimeout(10000);
    await detail.goto(demo.url + '/agents/sessions/' + encodeURIComponent(id));
    await verifyOrder(detail, id.startsWith('sample-http-'));
  } finally { await detail.close(); }
}

test('the built-in sample explains a complete tool call and memory sync needs an explicit choice', async () => {
  await page.goto(demo.url + '/agents/imports?sample=1');
  await button('Check files').click();
  await button('Import 1 session').click();
  await button('Open session').click();
  await verifyOrder(page);
  await page.goto(demo.url + '/agents/imports?source=cli&memories=1');
  const memory = page.getByLabel('Include memory stores');
  await memory.waitFor();
  assert.equal(await memory.isChecked(), false);
  assert.doesNotMatch(await copy('Sync once'), /--memories/);
  await memory.check();
  assert.match(await copy('Preview locally'), /--memories .*--dry-run/);
  assert.match(await copy('Sync once'), /--memories/);
  await page.getByLabel('Client', { exact: true }).selectOption('codex');
  assert.doesNotMatch(await copy('Sync once'), /--memories/);
});

async function copy(label: string) {
  const copyButton = button('Copy ' + label);
  await copyButton.click();
  await copyButton.getByText('Copied', { exact: true }).waitFor();
  return page.evaluate(() => navigator.clipboard.readText());
}

test('run the downloaded CLI and every HTTP quickstart, never embed the key or count unrelated activity', async () => {
  await page.goto(demo.url + '/agents/imports?source=cli');
  await page.getByText('Waiting for a session').waitFor();
  await shot('cli');
  await button('Create Agent key').click();
  await button('Reveal key').waitFor();
  const key = await copy('Agent key');
  assert.ok(key.startsWith('nereus_agent_'));
  assert.ok(!(await page.locator('body').innerText()).includes(key));
  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, NEREUS_INGEST_KEY: key, NEREUS_URL: demo.url };
  const run = async (cmd: string, args: string[]) => {
    assert.ok(args.every((a) => !a.includes(key)));
    return (await exec(cmd, args, { cwd: tmp, env, timeout: 45000 })).stdout;
  };
  const unrelated = await fetch(demo.url + '/api/ingest/agents', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ setupId: randomUUID(), channel: 'cli', environment: 'development',
      sessionId: 'different-customer-run', messages: [{ role: 'user', content: 'Independent test' }] }),
  });
  assert.equal(unrelated.status, 200);
  const next = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/agents/imports' && new URL(r.url()).searchParams.has('setupId'));
  await button('Refresh status').click();
  await next;
  await page.getByText('Waiting for a session').waitFor();
  assert.equal(await page.locator('.imp-receiver .primary').count(), 0);
  await page.getByText('Test credentials without sending a sample').click();
  assert.match(await run('bash', ['-ec', await copy('Download and check access')]), /\[verified\]/);
  await page.getByText('Access verified').waitFor();
  assert.equal(await page.locator('.imp-receiver .primary').count(), 0);
  assert.match(await run('bash', ['-ec', await copy('Download the CLI and send a sample')]), /sample-cli-/);
  await page.getByText('Sample received').waitFor();
  assert.match(await page.locator('.imp-receiver').innerText(), /sample-cli-/);
  await verifyReceiver();
  await page.getByLabel('Client', { exact: true }).selectOption('codex');
  const dry = await copy('Preview locally');
  assert.match(dry, /--source codex/);
  assert.doesNotMatch(dry, /--memories|--auto/);
  assert.match(await run('bash', ['-ec', dry]), /No network requests/);
  await button(/Python & JS SDK/).click();
  await page.getByText('Waiting for a session').waitFor();
  await button('Send sample trace now').click();
  await page.getByText('Sample received').waitFor();
  assert.match(await page.locator('.imp-receiver').innerText(), /sample-sdk-/);
  await shot('sdk');
  await verifyReceiver();
  await button(/OpenTelemetry/).click();
  await button('Send sample trace now').click();
  await page.getByText('Sample received').waitFor();
  assert.match(await page.locator('.imp-receiver').innerText(), /sample-otlp-/);
  await button('OpenInference').click();
  await page.getByText(/OpenAIInstrumentor/).waitFor();
  await button(/Python & JS SDK/).click();
  await page.getByText('Using Go, Java, Rust or direct HTTP JSON?').click();
  const received = await run('bash', ['-ec', await copy('POST /api/ingest/agents')]);
  assert.equal(JSON.parse(received).status, 'imported');
  await button('Python').last().click();
  assert.match(await run('python3', ['-c', await copy('POST /api/ingest/agents')]), /unchanged/);
  await button('Node.js').last().click();
  assert.match(await run(process.execPath, ['--input-type=module', '-e', await copy('POST /api/ingest/agents')]), /unchanged/);
  // The published guide is also a client. Use its complete order-tool example verbatim.
  const guide = readFileSync(new URL('../../docs/agent-import.md', import.meta.url), 'utf8');
  const curl = guide.split('```bash\n').map((s) => s.split('\n```')[0]!).find((s) => s.startsWith("printf 'Authorization:"));
  assert.ok(curl?.includes('"lookup_order"'));
  const saved = JSON.parse(await run('bash', ['-ec', curl!]));
  assert.equal(saved.status, 'imported');
  assert.equal(saved.messages, 4);
  assert.equal(JSON.parse(await run('bash', ['-ec', curl!])).status, 'unchanged');
  const detail = await page.context().newPage();
  try {
    await detail.goto(demo.url + '/agents/sessions/' + saved.session);
    await detail.getByText(/lookup_order/).first().waitFor({ timeout: 12000 });
  } finally { await detail.close(); }
  const history = page.getByRole('region', { name: 'Recent activity' });
  await history.getByLabel('Filter by Agent key').selectOption({ index: 1 });
  await history.getByText(/Last session received/).waitFor();
  await history.getByLabel('Needs attention').check();
  await history.getByText('No activity matches these filters.').waitFor();
  await button('Clear filters').click();
  await page.getByLabel('Environment', { exact: true }).selectOption('production');
  await page.getByText('Waiting for a session').waitFor();
  await button('Manage keys').click();
  await page.getByText('Agent · private').waitFor();
  await button('Rotate Agent key Developer workstation').click();
  await button('Replace secret').click();
  const replacement = await page.getByTestId('rotated-agent-key').innerText();
  assert.ok(replacement.startsWith('nereus_agent_') && replacement !== key);
  assert.equal(await page.locator('pre').filter({ hasText: replacement }).count(), 0);
  await button('Revoke ingestion key Developer workstation').click();
  await page.getByText('revoked', { exact: true }).waitFor();
  const revoked = await fetch(demo.url + '/api/ingest/agents/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + replacement }, body: '{}',
  });
  assert.equal(revoked.status, 401);
});

test('a member can preview the sample on a phone without write or key management actions', async () => {
  const phone = await login(true);
  try {
    assert.equal(await button('Manage keys', phone).count(), 0);
    assert.equal(await phone.getByLabel('Filter by Agent key').count(), 0);
    await shot('mobile', phone);
    await button(/Upload files/, phone).click();
    await button('Try a sample session', phone).click();
    await button('Check files', phone).click();
    await phone.getByRole('region', { name: 'File import' }).getByText('Ready', { exact: true }).waitFor();
    await phone.getByText(/Preview only/).waitFor();
    assert.equal(await button('Import 1 session', phone).count(), 0);
    await shot('mobile-preview', phone);
    await button(/Coding Agents/, phone).click();
    assert.equal(await button('Create Agent key', phone).count(), 0);
    await phone.getByText(/Ask a team admin/).waitFor();
    await shot('mobile-cli', phone);
  } finally { await phone.context().close(); }
});

test('a large local file can be canceled, checked and saved compressed, then opens at the first user request', async () => {
  const path = join(tmp, 'large.jsonl');
  const row = (type: string, payload: object) => JSON.stringify({ timestamp: '2026-12-27T01:00:00Z', type, payload }) + '\n';
  writeFileSync(path, row('session_meta', { id: 'large-browser' }));
  const extra = row('world_state', { data: 'x'.repeat(1024 * 1024) });
  for (let i = 0; i < 33; i++) appendFileSync(path, extra);
  appendFileSync(path, [
    row('response_item', { type: 'message', role: 'assistant', content: 'A previous step' }),
    row('response_item', { type: 'message', role: 'user', content: 'Look up the shipment' }),
    row('response_item', { type: 'custom_tool_call', call_id: 'one', name: 'exec', input: 'order(1042)' }),
    row('event_msg', { type: 'item_completed', item: { type: 'CommandExecution', exit_code: 1 } }),
    row('response_item', { type: 'custom_tool_call_output', call_id: 'one',
      output: [{ type: 'input_text', text: 'Delivery notes ' + 'x'.repeat(1024 * 1024) }] }),
    row('response_item', { type: 'message', role: 'assistant', content: 'Delivery today.' }),
  ].join(''));
  await page.goto(demo.url + '/agents/imports?source=upload');
  const panel = page.getByRole('region', { name: 'File import' });
  const field = panel.getByLabel('Transcript files');
  const requests: string[] = [];
  const track = (r: Request) => {
    if (r.url().includes('/api/ingest/agents')) requests.push(r.headers()['content-encoding'] ?? 'plain');
  };
  page.on('request', track);
  try {
    await field.setInputFiles(path);
    await button('Cancel reading').click();
    await button('Try a sample session').waitFor();
    await field.setInputFiles(path);
    await panel.getByText(/prepared locally/).waitFor();
    assert.equal(requests.length, 0);
    await shot('large-local');
    await button('Check files').click();
    await panel.getByText(/1 failed command/).waitFor();
    await button('Import 1 session').click();
    await panel.getByText('Imported', { exact: true }).waitFor();
    assert.deepEqual(requests, ['gzip', 'gzip']);
    await shot('large-saved');
    await button('Open session').click();
    await page.getByRole('region', { name: 'Input' }).getByText('Look up the shipment', { exact: true }).waitFor();
    const zero = page.locator('.ag-trow[data-key="t:large-browser:0"]');
    assert.equal(await zero.getAttribute('aria-selected'), 'false');
    await zero.click();
    await page.getByRole('heading', { name: 'Turn 0' }).waitFor();
    await button('1 failed command').click();
    await page.getByRole('heading', { name: 'Turn 1' }).waitFor();
    await page.getByRole('note').filter({ hasText: '1 command failed during this turn' }).waitFor();
    assert.equal(await button(/failed call/).count(), 0);
    assert.equal(await page.locator('.ag-spage').evaluate((e) => e.scrollWidth <= e.clientWidth), true);
    if (shots) await page.screenshot({ path: `${shots}/imports-command-turn.png` });
  } finally { page.off('request', track); }
});

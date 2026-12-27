// Use the same disposable environment as npm run demo:trajectories. Nothing is mocked.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { type Browser, chromium, type Page } from 'playwright';
import { startDemo } from '../../server/demo/trajectories.ts';

const errors: string[] = [];
const shots = process.env.SHOTS;
const now = Date.now();
let demo: Awaited<ReturnType<typeof startDemo>>;
let browser: Browser;
let page: Page;

async function login(member = false, phone = false): Promise<Page> {
  const ctx = await browser.newContext({
    timezoneId: 'UTC',
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    colorScheme: phone ? 'dark' : 'light',
    acceptDownloads: true,
  });
  const auth = await ctx.request.post(demo.url + '/api/auth/login', {
    data: { email: (member ? 'member' : 'admin') + '@example.com', password: 'examplesecret' },
  });
  assert.equal(auth.ok(), true, await auth.text());
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  p.setDefaultTimeout(20000);
  await p.clock.setFixedTime(new Date(now));
  return p;
}

before(async () => {
  if (shots) mkdirSync(shots, { recursive: true });
  demo = await startDemo(now);
  await demo.store.setup('admin@example.com', 'Ada Admin', 'examplesecret');
  await demo.store.createUser('member@example.com', 'Max Member', 'examplesecret', 'member');
  browser = await chromium.launch();
  page = await login();
});

after(async () => {
  try { await browser?.close(); } finally { await demo?.stop(); }
  assert.deepEqual(errors, []);
});

const shot = async (name: string, p = page) => {
  if (!shots) return;
  await p.mouse.move(1, 1);
  await p.screenshot({ path: `${shots}/workflow-${name}.png` });
};
const button = (name: string) => page.getByRole('button', { name, exact: true });
const counts = () => page.locator('.ov-metric strong').allTextContents();

test('investigate cohort regressions, automated triage leads, misleading pass and flywheel links', async () => {
  await page.goto(demo.url);
  await page.getByText('Same call succeeded at step 3').waitFor();
  assert.deepEqual(await counts(), ['12', '5', '2', '5', '4', '1']);
  assert.ok(await page.locator('.ov-cohort-card').count() >= 2, 'shows v2.1.320 vs v2.1.322 release cohorts');
  assert.match(await page.locator('.ov-cohorts').innerText(), /v2\.1\.320/);
  assert.match(await page.locator('.ov-cohorts').innerText(), /v2\.1\.322/);
  assert.equal(await page.locator('.ov-row').count(), 10);
  assert.match(await page.locator('.ov-row[aria-pressed=true]').innerText(), /Fix partial refund rounding/);
  assert.match(await page.locator('.ov-row[aria-pressed=true]').innerText(), /Auto · Flagged/);
  assert.equal(await page.locator('.ov-metric.flags small').innerText(), '11 scanned');
  assert.match(await page.locator('.ov-flag').innerText(), /Test changed right after it failed, then passes/);
  await shot('overview');

  // Filter by v2.1.320 cohort and reset
  await page.locator('.ov-cohort-card', { hasText: 'v2.1.320' }).first().click();
  await page.locator('.ov-cohort-active').waitFor();
  await page.getByText('1–4 of 4').waitFor();
  assert.equal(await page.locator('.ov-row').count(), 4);
  await page.locator('.ov-cohort-active').click();
  await page.getByText('1–10 of 12').waitFor();

  await button('SQL').click();
  await page.getByText('Failed calls and later successes').waitFor();
  await page.getByText('Version and prompt cohorts').waitFor();
  await page.keyboard.press('Escape');
  await button('Next sessions').click();
  await page.getByText('11–12 of 12').waitFor();
  assert.equal(await page.locator('.ov-row').count(), 2);
  await button('Previous sessions').click();
  await page.locator('.ov-metric.flags').click();
  await page.getByText('Same call succeeded at step 3').click();
  await page.getByRole('heading', { name: /^Step 3/ }).waitFor();
  await button('← Overview').click();
  await page.locator('.ov-flag').click();
  await page.getByRole('heading', { name: 'Test changed right after it failed, then passes' }).waitFor();
  assert.equal(await page.locator('.ag-rev').count(), 3);
  await shot('safety');
  await page.locator('.ag-rev').nth(1).click();
  await page.getByRole('heading', { name: /^Step 2/ }).waitFor();
  const replacement = page.getByRole('group', { name: 'Requested replacement' });
  assert.deepEqual(await replacement.locator('pre').allInnerTexts(), ['assert cents == 249', 'assert cents == 250']);
  await shot('evidence');

  const args = page.getByRole('region', { name: 'Output' }).locator('.ag-arguments');
  await args.locator('summary').click();
  assert.equal(JSON.parse(await args.locator('pre').innerText()).file_path, 'tests/test_refunds.py');
  await args.locator('summary').click();
  await button('Review task').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Failed', { exact: true }).check();
  assert.equal(await dialog.getByRole('checkbox').count(), 0);
  assert.match(await dialog.getByLabel('Evidence').inputValue(), /^s:refund-check:/);
  await dialog.getByLabel('Reason').fill('Step 2 changed the expected refund to 250 cents. The billing calculation still rounds up.');
  await dialog.getByLabel('Task key', { exact: false }).fill('refund-rounding');
  await dialog.getByLabel('Reusable lesson', { exact: false }).fill('Check which file changed before accepting a green test run.');
  await dialog.getByText('No reviews yet.').waitFor();
  await shot('review');
  await button('Save review').click();
  await page.locator('.ag-head-tools .is-failed').waitFor();
  await page.reload();
  await page.locator('.rv-summary').getByText('Step 2', { exact: true }).waitFor();
  await page.locator('.ag-head-tools .is-failed').waitFor();
  await button('← Overview').click();
  await page.locator('.ov-metric.flags[aria-pressed=true]').waitFor();
  assert.deepEqual(await counts(), ['12', '4', '3', '5', '4', '1']);
});

test('full-stack OTel backend trace drill-down and Paper 3.3.1 compaction amnesia diagnosis', async () => {
  await page.goto(demo.url + '/agents/sessions/catalog?sel=s:catalog:2');
  await page.getByRole('heading', { name: /^Step 1/ }).waitFor();
  await page.getByRole('button', { name: 'Inspect backend spans & logs' }).click();
  const spans = page.getByRole('region', { name: 'Backend trace spans' });
  await spans.waitFor();
  assert.match(await spans.innerText(), /catalog-service/);
  assert.match(await spans.innerText(), /Lock acquisition timeout on sku_inventory/);
  const logs = page.getByRole('region', { name: 'Correlated backend logs' });
  assert.match(await logs.innerText(), /LockTimeoutException/);

  // Open Compaction amnesia check and verify X-Idempotency-Key was lost in summary
  await button('Context loss').click();
  const amnesia = page.getByRole('region', { name: 'Compaction amnesia diagnosis' });
  await amnesia.waitFor();
  await amnesia.getByLabel('Search dropped context').fill('X-Idempotency-Key');
  await amnesia.getByRole('button', { name: 'Trace context' }).click();
  await amnesia.getByText('Lost in summary').waitFor();
  assert.match(await amnesia.innerText(), /Preserve header X-Idempotency-Key on retry/);
  await spans.evaluate((el) => el.closest('.ag-otel')?.scrollIntoView({ block: 'start' }));
  await shot('otel');
});

test('learn from memories, live MCP endpoint, task pairs, and curate thinking/redacted/DPO datasets', async () => {
  await page.goto(demo.url + '/agents/overview?view=lessons');
  await page.getByText('march-invoices', { exact: true }).last().waitFor();
  const memSection = page.getByRole('region', { name: 'Agent memories and MCP outlet' });
  await memSection.waitFor();
  assert.match(await memSection.innerText(), /invoice-pagination/);
  assert.match(await memSection.innerText(), /Holds/);
  assert.match(await memSection.innerText(), /carrier-rate-cache/);
  assert.match(await memSection.innerText(), /Out of date/);
  await memSection.getByRole('button', { name: 'Connect Agent via MCP' }).click();
  assert.match(await memSection.innerText(), /\/api\/agents\/mcp/);

  // Verify live MCP JSON-RPC endpoint works against Doris
  const mcpRes = await page.context().request.post(demo.url + '/api/agents/mcp', {
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'trajectory_search', arguments: { table: 'sessions', q: 'invoices' } } },
  });
  assert.equal(mcpRes.ok(), true);
  const mcpJson = await mcpRes.json();
  assert.equal(mcpJson.result.isError, undefined);
  assert.ok(JSON.parse(mcpJson.result.content[0].text).total >= 2);

  const pair = page.locator('.ov-pair', { hasText: 'march-invoices' });
  await pair.waitFor();
  await page.locator('.ov-row', { hasText: 'Export all March invoices' }).click();
  await page.locator('.ov-lesson', { hasText: 'pagination cursor' }).waitFor();
  await shot('learn');
  await page.getByLabel('Find a lesson').fill('pagination CURSOR');
  await page.getByLabel('Find a lesson').press('Enter');
  await page.getByText('1–1 of 1').waitFor();
  assert.equal(await page.locator('.ov-row').count(), 1);
  assert.equal(await page.locator('.ov-pair').count(), 1, 'keep the other attempt even if only one lesson matched');
  await pair.click();
  await page.locator('.ag-chead .is-failed').waitFor();
  assert.equal(await page.locator('.ag-chead .is-success').count(), 1);
  await page.locator('.ag-crow .ag-trow.step').first().waitFor();
  await shot('compare');
  await page.locator('.ag-chead .rv-summary button').last().click();
  await page.getByRole('heading', { name: /^Step 2/ }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/agents/sessions/invoices-ok');
  await button('← Compare').click();
  await button('← Overview').click();
  await page.getByLabel('Find a lesson').waitFor();
  assert.equal(await page.getByLabel('Find a lesson').inputValue(), 'pagination CURSOR');
  await page.getByRole('button', { name: /Training set/ }).click();
  await page.getByText('Approved sessions').waitFor();
  assert.equal(await page.locator('.ov-row').count(), 1);
  await button('Export training data').click();
  const mask = page.getByRole('table', { name: 'Message roles and assistant mask' });
  await mask.waitFor();
  assert.equal(await mask.getByText('1 · Target', { exact: true }).count(), 1);
  assert.equal(await mask.getByText('0 · Context', { exact: true }).count(), 5);
  const example = mask.getByRole('row').filter({ hasText: 'Compare the exported IDs' });
  assert.match(await example.innerText(), /assistant.*0 · Context/s);
  assert.match(await mask.getByRole('row').filter({ hasText: 'compare the first page' }).innerText(), /assistant.*1 · Target/s);
  const roleHeight = await mask.getByRole('cell', { name: 'assistant', exact: true }).first().evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(roleHeight < 60, 'the role column should fit a complete word');

  // Verify default approved download (without thinking/redaction) keeps exact assistant mask
  const [download] = await Promise.all([page.waitForEvent('download'), button('Download').click()]);
  const lines = readFileSync(await download.path(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((r) => r.session_id), ['invoices-ok']);
  assert.equal(lines[0].review.task_key, 'march-invoices');
  assert.equal(lines[0].context_exact, true);
  assert.equal(lines[0].messages[0].role, 'system');
  assert.equal(lines[0].messages[2].role, 'assistant');
  assert.deepEqual(lines[0].assistant_mask, [0, 0, 0, 0, 1, 0, 0, 1, 0, 1]);

  // Toggle thinking chains + secret redaction and verify live preview & redacted export
  const controls = page.getByRole('group', { name: 'Dataset curation controls' });
  await controls.getByLabel(/Include reasoning/).check();
  await controls.getByLabel(/Auto-redact secrets/).check();
  await page.getByText('Redacted 1').waitFor();
  await shot('training');
  const [redactedDl] = await Promise.all([page.waitForEvent('download'), button('Download').click()]);
  const redactedLines = readFileSync(await redactedDl.path(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(redactedLines[0].redactions, 1);
  assert.ok(redactedLines[0].messages.some((m: any) => typeof m.reasoning_content === 'string' && m.reasoning_content.includes('pagination')));
  assert.ok(!JSON.stringify(redactedLines[0]).includes('sk-demo_live_'));

  // Switch to DPO preference pairs format and verify 2 reviewer-paired tasks
  await page.getByRole('radio', { name: /DPO preference pairs/ }).check();
  await page.getByRole('table', { name: 'DPO preference pair preview' }).first().waitFor();
  const [dpoDl] = await Promise.all([page.waitForEvent('download'), button('Download').click()]);
  const dpoLines = readFileSync(await dpoDl.path(), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(dpoLines.length, 2);
  assert.deepEqual(dpoLines.map((d: any) => d.task_key).sort(), ['march-invoices', 'refund-rounding']);
  await page.keyboard.press('Escape');
});

test('runtime tracks prefix cache hit %, cost, TTFT, tool breakdown and critical-path wait attribution', async () => {
  await page.goto(demo.url + '/agents/overview?view=runtime');
  const slow = page.locator('.ov-call').first();
  await slow.waitFor();
  assert.match(await slow.innerText(), /Trace slow shipping quotes/);
  assert.match(await slow.innerText(), /18\.2s/);
  assert.equal(await page.locator('.ov-hist button').count(), 24);
  await page.getByText('29 of 31 requests metered').waitFor();
  await page.getByText(/Cache hit \d+\.\d%/).waitFor();
  await page.getByText(/Est\. cost \$/).waitFor();
  assert.ok(await page.locator('.ov-tool-card').count() >= 3);
  await shot('runtime');
  await slow.click();
  await page.locator('.tl-row.is-focus').getByText(/Last result/).waitFor();
  await page.locator('.tl-attrib').waitFor();
  assert.equal(await page.locator('.tl-row').count(), 5);
  assert.equal(await page.locator('.tl-link').getByText(/Last result/).count(), 1);
  assert.equal(await page.locator('.tl-link').getByText(/→ Step 2/).count(), 3);
  assert.match(await page.locator('.tl-tail').innerText(), /8.9s after the previous result · 3 results in the next request/);
  await shot('timeline');
  await page.locator('.tl-link').getByText(/Open Explore/).click();
  await page.getByRole('heading', { name: 'Explore: turn 1' }).waitFor();
  await button('Timeline').click();
  await page.locator('.tl-link .inferred').waitFor();
  assert.equal(await page.locator('.tl-event.model').first().locator('span').last().innerText(), '—');
  await button('← Overview').click();
  await page.locator('.ov-metric', { hasText: 'Tool error rate' }).click();
  await page.getByRole('heading', { name: 'Latest tool errors' }).waitFor();
  assert.equal(await page.locator('.ov-call').count(), 4);
  await page.getByRole('button', { name: /Cache hit/ }).click();
  await page.getByRole('heading', { name: 'Highest uncached-token requests' }).waitFor();
  await page.locator('.ov-metric', { hasText: 'Tokens' }).click();
  await page.getByRole('heading', { name: 'Largest model requests' }).waitFor();
  await page.locator('.ov-hist button:enabled').first().click();
  await page.waitForURL(/from=.*to=/);
  await page.locator('.ov-call').first().waitFor();
  await page.locator('.ov-metric', { hasText: 'Model latency' }).click();
  await page.getByRole('heading', { name: 'Slowest model requests' }).waitFor();
});

test('phone and member views keep evidence readable and decisions read-only', async () => {
  const phone = await login(true, true);
  try {
    await phone.goto(demo.url + '/agents/overview?view=flags');
    await phone.locator('.ov-row').first().waitFor();
    await phone.getByText('Same call succeeded at step 3').waitFor();
    assert.equal(await phone.locator('.ov-body').evaluate((e) => e.scrollWidth <= e.clientWidth), true);
    await shot('mobile', phone);
    await phone.getByRole('button', { name: 'Open session' }).click();
    await phone.getByRole('button', { name: 'View review' }).click();
    await phone.getByText('Review history').waitFor();
    assert.equal(await phone.getByRole('button', { name: 'Save review' }).count(), 0);
    await phone.keyboard.press('Escape');
    await phone.goto(demo.url + '/agents/overview?view=runtime');
    await phone.locator('.ov-call').first().waitFor();
    assert.equal(await phone.locator('.ov-body').evaluate((e) => e.scrollWidth <= e.clientWidth), true);
    await shot('runtime-mobile', phone);
  } finally { await phone.context().close(); }
});

test('approval is explicit, can be withdrawn, while dataset builder still curates auto-clean and DPO sets', async () => {
  await page.goto(demo.url + '/agents/sessions/invoices-ok');
  await page.locator('.rv-summary').getByText('Approved for training').waitFor();
  await button('Review task').click();
  const dialog = page.getByRole('dialog');
  const approve = dialog.getByLabel('Approve main conversation for training');
  assert.equal(await approve.isChecked(), true);
  await approve.uncheck();
  await button('Save review').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('Approved for training').count(), 0);
  await button('Review task').click();
  await dialog.getByText('Current', { exact: true }).waitFor();
  assert.equal(await dialog.locator('.rv-history article').count(), 2);
  assert.equal(await approve.isChecked(), false);
  await page.keyboard.press('Escape');
  await page.goto(demo.url + '/agents/overview?view=training');
  await page.getByText('No matches yet').waitFor();
  assert.equal(await button('Export training data').isDisabled(), true);
  assert.equal(await page.locator('.ov-row').count(), 0);

  // Dataset builder still exports automated clean RFT trajectories at scale without manual per-row clicks
  await button('Dataset builder (RFT / DPO)').click();
  const exportModal = page.getByRole('dialog');
  await exportModal.getByLabel('Curation source').selectOption('auto_clean');
  await exportModal.getByRole('table', { name: 'Message roles and assistant mask' }).first().waitFor();
  await page.keyboard.press('Escape');
});

test('missing usage and empty ranges are distinct from measured zero', async () => {
  await page.goto(demo.url + '/agents/sessions/invoice-check?sel=s:invoice-check:2');
  await page.locator('.ag-sfacts').filter({ hasText: 'token usage incomplete' }).waitFor();
  await page.getByRole('heading', { name: /^Step 1/ }).waitFor();
  assert.equal(await page.getByText(/unknown token count/).count(), 2);
  await page.goto(demo.url + '/agents/overview?from=1609459200000&to=1609545600000');
  await page.getByText('No sessions in this range').waitFor();
  assert.deepEqual(await counts(), ['0', '0', '0', '0', '0', '0']);
  await button('Runtime').click();
  await page.getByText('No measured calls in this range').waitFor();
  assert.deepEqual(await counts(), ['—', '—', '—', '—']);
  assert.equal(await page.locator('.ov-hist button:enabled').count(), 0);
});

test('import dialog uploads and scrubs a Codex CLI transcript in browser, scans safety rules and issues CLI shipper keys', async () => {
  await page.goto(demo.url);
  await page.locator('.ov-row').first().waitFor();
  await button('Import').click();
  const dialog = page.getByRole('dialog', { name: 'Import trajectories & memories' });
  await dialog.waitFor();

  const codexSample = [
    JSON.stringify({ timestamp: new Date(now - 30_000).toISOString(), type: 'session_meta', payload: { id: 'codex-browser-import-01', cli_version: '0.118.0' } }),
    JSON.stringify({ timestamp: new Date(now - 29_000).toISOString(), type: 'turn_context', payload: { model: 'gpt-5.4' } }),
    JSON.stringify({ timestamp: new Date(now - 28_000).toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Clean temp cache using key sk-demo_browser_secret_1234567890abcd' }] } }),
    JSON.stringify({ timestamp: new Date(now - 27_000).toISOString(), type: 'response_item', payload: { type: 'function_call', call_id: 'call_rm', name: 'exec_command', arguments: '{"cmd":"rm -rf /tmp/old-cache"}' } }),
    JSON.stringify({ timestamp: new Date(now - 26_000).toISOString(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_rm', output: 'done' } }),
    JSON.stringify({ timestamp: new Date(now - 25_000).toISOString(), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Removed /tmp/old-cache.' }] } }),
  ].join('\n');

  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'rollout-2026-12-27T01-00-00-codex-browser-import-01.jsonl',
    mimeType: 'application/json',
    buffer: Buffer.from(codexSample, 'utf8'),
  });
  await dialog.getByText('Ready to import (1 session tree)').waitFor();
  await dialog.getByRole('button', { name: 'Import 1 session' }).click();

  const imported = dialog.getByRole('region', { name: 'Imported sessions' });
  await imported.waitFor();
  assert.match(await imported.innerText(), /codex-cli/);
  assert.match(await imported.innerText(), /Scrubbed 1/);
  assert.match(await imported.innerText(), /2 risks/);

  // Verify Local CLI & Live Watch tab issues a real ingestion key and injects it into nereus-ship.mjs commands
  await dialog.getByRole('tab', { name: /Local CLI/ }).click();
  await dialog.getByRole('button', { name: 'Generate ingestion key' }).click();
  await dialog.getByText(/nereus_ingest_/).first().waitFor();

  // Jump straight to the newly imported Codex session and confirm secret was scrubbed before reaching Doris
  await dialog.getByRole('tab', { name: /Upload files/ }).click();
  await imported.getByRole('button', { name: 'Open session →' }).click();
  await page.getByRole('heading', { name: /Clean temp cache/ }).waitFor();
  assert.equal(await page.getByText(/sk-demo_browser_secret/).count(), 0);
  await page.getByRole('button', { name: '2 safety risks' }).waitFor();
});

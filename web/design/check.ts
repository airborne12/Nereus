// Render the pages of the UI, take screenshots and run the design check on them (DESIGN.md, section 12).
//   npm run design:check                                      every page of a temporary demo; needs what the browser tests need
//   npm run design:check -- /search /alerts --widths 390,672  some pages, with the options of visual-check.mjs
//   NEREUS_URL=http://localhost:5173 NEREUS_EMAIL=… NEREUS_PASSWORD=… npm run design:check    a server that already runs
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PAGES = [
  '/agents/overview', '/agents/overview?view=lessons', '/agents/overview?view=runtime',
  '/agents/sessions', '/agents/sessions/refund-check', '/agents/sessions/refund-check?view=timeline',
  '/agents/imports', '/agents/imports?source=otlp', '/agents/imports?source=cli', '/agents/imports?source=upload',
  '/agents/compare?a=invoices-short&b=invoices-ok', '/agents/steps', '/agents/messages', '/agents/risks',
  '/agents/sequences', '/agents/judges', '/agents/judges/new', '/agents/memories',
  '/search?source=logs&t=7d', '/search?source=traces&t=7d', '/search/list', '/chart', '/alerts',
  '/sessions', '/service-map', '/dashboards/list', '/team',
];
const CHECK = fileURLToPath(new URL('../../.claude/skills/frontend-design-spec/scripts/visual-check.mjs', import.meta.url));

/** Sign in and return the session cookie as name=value. */
async function signIn(base: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ email, password }),
  });
  const cookie = res.headers.getSetCookie()[0]?.split(';')[0];
  if (!res.ok || !cookie) throw new Error(`Cannot sign in at ${base}: HTTP ${res.status}`);
  return cookie;
}

async function run(base: string, email: string, password: string): Promise<number> {
  const cookie = await signIn(base, email, password);
  const args = process.argv.slice(2);
  const first = args.findIndex((a) => a.startsWith('--'));
  const options = first < 0 ? [] : args.slice(first);
  const pages = first < 0 ? args : args.slice(0, first);
  const urls = (pages.length ? pages : PAGES).map((p) => base + p);
  const child = spawn(process.execPath, [CHECK, ...urls, '--cookie', cookie, ...options], { stdio: 'inherit' });
  return new Promise((done) => child.once('exit', (code) => done(code ?? 2)));
}

const { NEREUS_URL, NEREUS_EMAIL = '', NEREUS_PASSWORD = '' } = process.env;
if (NEREUS_URL) {
  process.exitCode = await run(NEREUS_URL.replace(/\/$/, ''), NEREUS_EMAIL, NEREUS_PASSWORD);
} else {
  const { startDemo } = await import('../../server/demo/trajectories.ts');
  const demo = await startDemo();
  try {
    await demo.store.setup('admin@example.com', 'Ada Admin', 'examplesecret');
    process.exitCode = await run(demo.url, 'admin@example.com', 'examplesecret');
  } finally {
    await demo.stop();
  }
}

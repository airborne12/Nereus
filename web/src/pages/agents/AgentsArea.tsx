import { memoryPath } from '../../lib/agents/memories.ts';
import { MEMORIES, MESSAGES, RISKS, SESSIONS, STEPS } from '../../lib/agents/pages.ts';
import type { Go } from '../../Root.tsx';
import { ComparePage } from './ComparePage.tsx';
import { ImportsPage } from './ImportsPage.tsx';
import { JudgeForm } from './JudgeForm.tsx';
import { JudgePage } from './JudgePage.tsx';
import { JudgesPage } from './JudgesPage.tsx';
import { MemoryPage } from './MemoryPage.tsx';
import { OverviewPage } from './OverviewPage.tsx';
import { SequencesPage } from './SequencesPage.tsx';
import { SessionPage } from './SessionPage.tsx';
import { TablePage } from './TablePage.tsx';

/** Admins can publish reviews and run judges. The server enforces these permissions. */
export function AgentsArea({ path, search, go, admin }: { path: string; search: string; go: Go; admin: boolean }) {
  const session = /^\/agents\/sessions\/([^/]+)$/.exec(path);
  if (session) {
    let id = session[1]!;
    try { id = decodeURIComponent(id); } catch { /* shown as written; the API refuses a bad id */ }
    return <SessionPage key={id} id={id} search={search} go={go} admin={admin} />;
  }
  if (path === '/agents/imports') return <ImportsPage search={search} go={go} admin={admin} />;
  if (path === '/agents/compare') return <ComparePage key={search} search={search} go={go} />;
  if (path === '/agents/sequences') return <SequencesPage search={search} go={go} />;
  if (path === '/agents/judges') return <JudgesPage go={go} admin={admin} />;
  if (path === '/agents/judges/new') return <JudgeForm go={go} admin={admin} />;
  const judge = /^\/agents\/judges\/([^/]+)$/.exec(path);
  if (judge) {
    let id = judge[1]!;
    try { id = decodeURIComponent(id); } catch { /* shown as written; the API answers 404 */ }
    return <JudgePage key={id} id={id} search={search} go={go} admin={admin} />;
  }
  const memory = memoryPath(path);
  if (memory) return <MemoryPage key={path} memoryRef={memory} go={go} />;
  const def = [SESSIONS, STEPS, MESSAGES, RISKS, MEMORIES].find((page) => path === `/agents/${page.name}`);
  if (!def) return <OverviewPage go={go} search={search} />;
  return <TablePage key={def.name} def={def} search={search} go={go} />;
}

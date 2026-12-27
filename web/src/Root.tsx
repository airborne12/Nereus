import { useCallback, useEffect, useRef, useState } from 'react';
import * as api from './api.ts';
import { AppShell, type Favorites, type Page } from './components/AppShell.tsx';
import { LoginPage } from './components/LoginPage.tsx';
import { SettingsPage } from './components/SettingsPage.tsx';
import { AgentsArea } from './pages/agents/AgentsArea.tsx';
import { AlertsPage } from './pages/AlertsPage.tsx';
import { ChartExplorerPage } from './pages/ChartExplorerPage.tsx';
import { DashboardPage, DashboardsPage } from './pages/DashboardsPage.tsx';
import { SavedSearchesPage } from './pages/SavedSearchesPage.tsx';
import { ServiceMapPage } from './pages/ServiceMapPage.tsx';
import { SessionsPage } from './pages/SessionsPage.tsx';
import { SearchPage } from './SearchPage.tsx';

type Auth = { state: 'loading' } | { state: 'setup' } | { state: 'login' } | { state: 'in'; user: api.User };

/** The offline demo has no agent data yet, so it leaves the area out and opens on Search. */
const AGENTS = import.meta.env.MODE !== 'demo';
const HOME: Page = AGENTS ? 'agent-overview' : 'search';

export const PATHS: Record<Page, string> = {
  'agent-overview': '/agents/overview', 'agent-imports': '/agents/imports',
  'agent-sessions': '/agents/sessions', 'agent-steps': '/agents/steps', 'agent-messages': '/agents/messages', 'agent-risks': '/agents/risks', 'agent-sequences': '/agents/sequences', 'agent-judges': '/agents/judges', 'agent-memories': '/agents/memories',
  search: '/search', saved: '/search/list', chart: '/chart', alerts: '/alerts', sessions: '/sessions',
  'service-map': '/service-map', dashboards: '/dashboards/list', settings: '/team',
};

function route(path: string): { page: Page; dashboard: number | null } {
  const d = /^\/dashboards\/(\d+)$/.exec(path);
  if (d) return { page: 'dashboards', dashboard: Number(d[1]) };
  // A session and a comparison are opened from the Sessions page and stay under it.
  if (/^\/agents\/(sessions\/[^/]+|compare)$/.test(path)) return { page: 'agent-sessions', dashboard: null };
  // A judge and the form of a new one stay under Judges.
  if (/^\/agents\/judges\/[^/]+$/.test(path)) return { page: 'agent-judges', dashboard: null };
  // A memory stays under Memories.
  if (/^\/agents\/memories\/[^/]+\/[^/]+\/[^/]+$/.test(path)) return { page: 'agent-memories', dashboard: null };
  const hit = (Object.entries(PATHS) as [Page, string][]).find(([, p]) => p === path);
  return { page: hit ? hit[0] : HOME, dashboard: null };
}

/** How a page moves to another address: a new history entry, or the current one replaced. */
export type Go = (url: string, opts?: { replace?: boolean; state?: unknown }) => void;

/** Setup, login, or the app with its navigation, depending on the session and the path. */
export function Root() {
  const [auth, setAuth] = useState<Auth>({ state: 'loading' });
  const [loc, setLoc] = useState(() => ({ path: window.location.pathname, search: window.location.search }));
  const [favorites, setFavorites] = useState<Favorites>({ searches: [], dashboards: [] });
  const lastSearch = useRef(route(window.location.pathname).page === 'search' ? window.location.search : '');

  const refresh = useCallback(() => {
    api.auth.status().then(
      (s) => setAuth(s.setupRequired ? { state: 'setup' } : s.user ? { state: 'in', user: s.user } : { state: 'login' }),
      () => setAuth({ state: 'login' }),
    );
  }, []);
  useEffect(refresh, [refresh]);
  // A 401 while signed in means the session ended (expired, logged out elsewhere, disabled).
  useEffect(() => api.setUnauthorizedHandler(() => setAuth((a) => (a.state === 'in' ? { state: 'login' } : a))), []);
  useEffect(() => {
    const onPop = () => setLoc({ path: window.location.pathname, search: window.location.search });
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const loadFavorites = useCallback(() => {
    Promise.all([api.content.searches(), api.content.dashboards()]).then(([s, d]) => setFavorites({
      searches: s.items.filter((x) => x.favorite).map((x) => ({ id: x.id, name: x.name, alertState: x.alertState })),
      dashboards: d.items.filter((x) => x.favorite).map((x) => ({ id: x.id, name: x.name, alertState: null })),
    }), () => {});
  }, []);
  useEffect(() => { if (auth.state === 'in') loadFavorites(); }, [auth.state, loadFavorites]);

  const { page, dashboard } = route(loc.path);
  const go: Go = (url, opts) => {
    if (page === 'search') lastSearch.current = window.location.search;
    if (opts?.replace) window.history.replaceState(opts.state ?? window.history.state, '', url);
    else window.history.pushState(opts?.state ?? null, '', url);
    const u = new URL(url, window.location.origin);
    setLoc({ path: u.pathname, search: u.search });
  };
  // The nav's Search item returns to the last search (query, filters, time range).
  const navigate = (p: Page) => go(p === 'search' ? `${PATHS.search}${lastSearch.current}` : PATHS[p]);

  if (auth.state === 'loading') return <div className="empty">Loading…</div>;
  if (auth.state === 'setup' || auth.state === 'login') {
    return <LoginPage key={auth.state} mode={auth.state} onDone={(user) => setAuth({ state: 'in', user })} />;
  }
  let body;
  if (page.startsWith('agent-')) body = <AgentsArea path={loc.path} search={loc.search} go={go} admin={auth.user.role === 'admin'} />;
  else if (page === 'search') body = <SearchPage key={loc.search.includes('saved=') ? loc.search : 'search'} go={go} onChanged={loadFavorites} />;
  else if (page === 'saved') body = <SavedSearchesPage go={go} onChanged={loadFavorites} />;
  else if (page === 'alerts') body = <AlertsPage go={go} />;
  else if (page === 'chart') body = <ChartExplorerPage key={loc.search} go={go} />;
  else if (page === 'dashboards' && dashboard !== null) body = <DashboardPage key={dashboard} id={dashboard} go={go} onChanged={loadFavorites} />;
  else if (page === 'dashboards') body = <DashboardsPage go={go} onChanged={loadFavorites} />;
  else if (page === 'service-map') body = <ServiceMapPage go={go} />;
  else if (page === 'sessions') body = <SessionsPage key={loc.search} go={go} />;
  else body = <SettingsPage me={auth.user} />;
  return (
    <AppShell page={page} user={auth.user} favorites={favorites} agents={AGENTS} onHome={() => navigate(HOME)} onNavigate={navigate} onOpen={go}
      onLogout={() => api.auth.logout().finally(() => setAuth({ state: 'login' }))}>
      {body}
    </AppShell>
  );
}

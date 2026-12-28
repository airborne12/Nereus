import { type ReactNode, useEffect, useState } from 'react';
import type * as api from '../api.ts';
import { Icon, type IconName } from './Icon.tsx';

export type Page = 'agent-overview' | 'agent-imports' | 'agent-sessions' | 'agent-steps' | 'agent-messages' | 'agent-risks' | 'agent-sequences' | 'agent-judges' | 'agent-memories'
  | 'search' | 'saved' | 'chart' | 'alerts' | 'sessions' | 'service-map' | 'dashboards' | 'settings';

/** Advanced granular views under Sessions; only expanded in the sidebar when active. */
const AGENT_SUBS: { page: Page; label: string }[] = [
  { page: 'agent-steps', label: 'Steps' },
  { page: 'agent-messages', label: 'Messages' },
  { page: 'agent-risks', label: 'Risks' },
];

interface NavItem { page: Page; label: string; icon: IconName; beta?: boolean }

const AGENT_CORE: NavItem[] = [
  { page: 'agent-overview', label: 'Overview', icon: 'overview' },
  { page: 'agent-sessions', label: 'Sessions', icon: 'route' },
  { page: 'agent-imports', label: 'Data sources', icon: 'upload' },
];

const AGENT_EVOLVE: NavItem[] = [
  { page: 'agent-sequences', label: 'Sequences', icon: 'sequence' },
  { page: 'agent-judges', label: 'Judges', icon: 'judge' },
  { page: 'agent-memories', label: 'Memories', icon: 'memory' },
];

const ITEMS: NavItem[] = [
  { page: 'search', label: 'Search', icon: 'table' },
  { page: 'saved', label: 'Saved searches', icon: 'floppy' },
  { page: 'chart', label: 'Chart explorer', icon: 'chart' },
  { page: 'alerts', label: 'Alerts', icon: 'bell' },
  { page: 'sessions', label: 'Client sessions', icon: 'laptop' },
  { page: 'service-map', label: 'Service map', icon: 'sitemap', beta: true },
  { page: 'dashboards', label: 'Dashboards', icon: 'grid' },
];

function readCollapsed(): boolean {
  try {
    return localStorage.getItem('nereus.navCollapsed') === '1';
  } catch {
    return false;
  }
}

export interface Favorites {
  searches: { id: number; name: string; alertState: string | null }[];
  dashboards: { id: number; name: string; alertState: string | null }[];
}

interface Props {
  page: Page;
  user: api.User;
  favorites: Favorites;
  /** Whether the Agent trajectories area is offered. */
  agents: boolean;
  onHome: () => void;
  onNavigate: (p: Page) => void;
  onOpen: (url: string) => void;
  onLogout: () => void;
  children: ReactNode;
}

/** Left navigation (collapsible to icons) and the page beside it. */
export function AppShell({ page, user, favorites, agents, onHome, onNavigate, onOpen, onLogout, children }: Props) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [menu, setMenu] = useState(false);
  const isSystemPage = !page.startsWith('agent-') && page !== 'settings';
  const [showSystem, setShowSystem] = useState(() => !agents || isSystemPage);
  const [showFav, setShowFav] = useState<Record<string, boolean>>({ saved: true, dashboards: true });

  useEffect(() => {
    if (isSystemPage) setShowSystem(true);
  }, [isSystemPage]);

  useEffect(() => {
    try {
      localStorage.setItem('nereus.navCollapsed', collapsed ? '1' : '0');
    } catch { /* private mode */ }
  }, [collapsed]);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const subActive = AGENT_SUBS.some((s) => s.page === page);

  const item = (it: NavItem) => {
    const active = page === it.page || (it.page === 'agent-sessions' && subActive && collapsed);
    return (
      <button type="button" className={`nav-item${active ? ' active' : ''}`} title={it.label}
        aria-label={it.label} aria-current={page === it.page ? 'page' : undefined} onClick={() => onNavigate(it.page)}>
        <Icon name={it.icon} />
        {!collapsed && <span>{it.label}</span>}
        {!collapsed && it.beta && <span className="badge">Beta</span>}
      </button>
    );
  };

  return (
    <div className={`shell${collapsed ? ' nav-collapsed' : ''}`}>
      <nav className="nav" aria-label="Main">
        <div className="nav-head">
          <button type="button" className="logo" onClick={onHome} aria-label="Nereus home">
            <span className="logo-mark">◆</span>{!collapsed && <span className="logo-text">Nereus</span>}
          </button>
          {!collapsed && <span className="tz" title={`Showing time in ${tz}`}>{tz.split('/').at(-1)}</span>}
        </div>
        <div className="nav-scroll">
          {agents && <>
            {!collapsed && <div className="nav-section">Agent workspace</div>}
            <ul className="nav-items" aria-label="Agent trajectories">
              {AGENT_CORE.map((it) => (
                <li key={it.page}>
                  {item(it)}
                  {!collapsed && it.page === 'agent-sessions' && (page === 'agent-sessions' || subActive) && (
                    <ul className="nav-subs">
                      {AGENT_SUBS.map((s) => (
                        <li key={s.page}>
                          <button type="button" className={page === s.page ? 'active' : ''} aria-current={page === s.page ? 'page' : undefined}
                            onClick={() => onNavigate(s.page)}>{s.label}</button>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
            {!collapsed && <div className="nav-section">Guardrails & memory</div>}
            <ul className="nav-items" aria-label="Guardrails and memory">
              {AGENT_EVOLVE.map((it) => <li key={it.page}>{item(it)}</li>)}
            </ul>
            {!collapsed ? (
              <button
                type="button"
                className="nav-section nav-section-toggle"
                aria-expanded={showSystem}
                onClick={() => setShowSystem(!showSystem)}
              >
                <span>System telemetry</span>
                <Icon name={showSystem ? 'chevron-down' : 'chevron-right'} />
              </button>
            ) : null}
          </>}
          {(!agents || showSystem || collapsed) && (
            <ul className="nav-items" aria-label="System telemetry">
              {ITEMS.map((it) => {
                const favList = it.page === 'saved' ? favorites.searches : it.page === 'dashboards' ? favorites.dashboards : null;
                const hasFavs = Boolean(favList && favList.length > 0);
                return (
                  <li key={it.page}>
                    <div className="nav-row">
                      {item(it)}
                      {!collapsed && hasFavs && (
                        <button type="button" className="fav-toggle" aria-label={`${showFav[it.page] ? 'Hide' : 'Show'} favorite ${it.label.toLowerCase()}`}
                          title={showFav[it.page] ? 'Hide favorites' : 'Show favorites'} onClick={() => setShowFav({ ...showFav, [it.page]: !showFav[it.page] })}>
                          <Icon name={showFav[it.page] ? 'chevron-down' : 'chevron-right'} />
                        </button>
                      )}
                    </div>
                    {!collapsed && hasFavs && showFav[it.page] && (
                      <ul className="nav-favs" aria-label={`Favorite ${it.label.toLowerCase()}`}>
                        {favList!.map((f) => (
                          <li key={f.id}>
                            <button type="button" onClick={() => onOpen(it.page === 'saved' ? `/search?saved=${f.id}` : `/dashboards/${f.id}`)}>
                              {f.alertState === 'ALERT' && <span className="lvl-error">●</span>}<span>{f.name}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="nav-foot">
          <button type="button" className={`nav-item${page === 'settings' ? ' active' : ''}`} title="Team settings"
            aria-label="Team settings" onClick={() => onNavigate('settings')}>
            <Icon name="settings" />{!collapsed && <span>Team settings</span>}
          </button>
          <div className="user-menu-wrap">
            <button type="button" className="nav-item user" aria-label="User menu" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
              <span className="avatar">{(user.name || user.email).slice(0, 1).toUpperCase()}</span>
              {!collapsed && <span className="user-name"><strong>{user.name || user.email}</strong><small>{user.email}</small></span>}
            </button>
            {menu && (
              <div className="menu" role="menu">
                <button type="button" role="menuitem" onClick={() => { setMenu(false); onNavigate('settings'); }}>Team settings</button>
                <hr />
                <button type="button" role="menuitem" className="danger" onClick={() => { setMenu(false); onLogout(); }}>Logout</button>
              </div>
            )}
          </div>
          <button type="button" className="nav-item collapse" title="Collapse/expand navigation" aria-label="Collapse/expand navigation"
            onClick={() => setCollapsed(!collapsed)}>
            <Icon name={collapsed ? 'expand' : 'collapse'} />
          </button>
        </div>
      </nav>
      <div className="page">{children}</div>
    </div>
  );
}

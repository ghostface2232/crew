import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal, flushSync } from 'react-dom';
import {
  bundleIcon, AlertFilled, AlertRegular, ArrowCircleDownRegular, ArrowClockwiseRegular,
  ArrowRight16Filled, ClockFilled, ClockRegular, ErrorCircleRegular, FlashFilled, FlashRegular,
  FolderRegular, GridFilled, GridRegular, IconsRegular, LockClosedKeyRegular, PanelLeftRegular, SearchRegular, SettingsRegular,
  PinOffRegular, PinRegular, StackFilled, StackRegular, WifiOffRegular,
} from '@fluentui/react-icons';
import type { FluentIcon } from '@fluentui/react-icons';
import { board } from './store.ts';
import { drafts, request } from './api.ts';
import type { ProjectSettings } from './types.ts';
import { formatDate, longDay } from './dates.ts';
import { detailFromFragment, eventsIn, isComposeKey, knownProjects, ownsSession, projectNames, projectOf, searchShortcut, waitsOnUser } from './model.ts';
import { AskHost, ClockProvider, ContextMenu, CopyMenu, Icon, tNodes, LeavingContext, PANEL_EXIT_MS, RollingNumber, SHEET_EXIT_MS, useClock, useLanguage, useLinger, useStableItems } from './ui.tsx';
import appIcon from './icons/CrewAppIcon.png';
import { Activity, History, Workspace } from './Overview.tsx';
import { NeedsYou } from './NeedsYou.tsx';
import { JobDrawer, SessionDrawer } from './JobDrawer.tsx';
import { Settings } from './Settings.tsx';
import { composerKey, StartComposer } from './Composer.tsx';
import { LeadPanel } from './LeadPanel.tsx';
import { captureLayout, dropLayout, playLayout } from './flip.ts';
import { Palette } from './Palette.tsx';
import { Onboarding } from './Onboarding.tsx';
import { NavList, PageTabs, ProjectIconPicker, ProjectPeek, useFold } from './Shell.tsx';
import type { NavItem } from './Shell.tsx';
import { projectIcon } from './projectIcons.ts';
import { Notifier } from './notify.ts';
import { desktop, useAppUpdate } from './desktop.ts';
import { followSetting, t, translated } from './i18n.ts';

export type Page = 'overview' | 'needs' | 'activity' | 'history';
const GridNavIcon = bundleIcon(GridFilled, GridRegular);
const AlertNavIcon = bundleIcon(AlertFilled, AlertRegular);
const FlashNavIcon = bundleIcon(FlashFilled, FlashRegular);
const ClockNavIcon = bundleIcon(ClockFilled, ClockRegular);
const StackNavIcon = bundleIcon(StackFilled, StackRegular);
export const PAGES = translated((): [Page, string, FluentIcon][] => [
  ['overview', t('Overview'), GridNavIcon],
  ['needs', t('Needs You'), AlertNavIcon],
  ['activity', t('Activity'), FlashNavIcon],
  ['history', t('History'), ClockNavIcon],
]);
const TITLES = translated((): Record<Page, string> => ({ overview: t('Overview'), needs: t('Needs You'), activity: t('Activity'), history: t('History') }));

/** Where the board is: a project, or every one (''), and a page within it, as in the app. */
export interface View { project: string; page: Page }
const isPage = (value: string | null): value is Page => PAGES().some(([id]) => id === value);
function storedView(): View {
  try {
    const page = localStorage.getItem('crew.page');
    if (isPage(page)) return { project: localStorage.getItem('crew.scope') ?? '', page };
    // Earlier boards kept one selection: a page, or `project:<path>` for a project's overview; before that, `crew.project`.
    const old = localStorage.getItem('crew.selection') ?? '';
    if (old.startsWith('project:')) return { project: old.slice(8), page: 'overview' };
    return { project: old ? '' : localStorage.getItem('crew.project') ?? '', page: isPage(old) ? old : 'overview' };
  } catch {
    return { project: '', page: 'overview' };
  }
}
/** The page is measured before each update renders, and the measure dropped if none did. */
const subscribe = (listener: () => void) => board.subscribe(() => {
  captureLayout();
  listener();
  queueMicrotask(dropLayout);
});
/** The URL fragment names the open job or session detail panel. */
const detailFromHash = () => detailFromFragment(location.hash);
const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

export function App() {
  const state = useSyncExternalStore(subscribe, board.getSnapshot);
  // Each update the daemon sends rearranges the page with motion, as the app's does (flip.ts).
  useLayoutEffect(playLayout);
  const shown = useLanguage();
  const search = searchShortcut(navigator.platform);
  const [view, setView] = useState(storedView);
  const [settings, setSettings] = useState<boolean | 'about'>(false);
  const update = useAppUpdate();
  const composer = useRef<HTMLTextAreaElement>(null);
  const [palette, setPalette] = useState<{ origin?: DOMRect } | null>(null);
  const [welcome, setWelcome] = useState(false);
  const [detail, setDetail] = useState(detailFromHash);
  const { project, page } = view;
  const { jobs, claude, missions, leads, openedProjects } = state;
  const known = useMemo(() => knownProjects({ jobs, claude, missions, leads, openedProjects }), [jobs, claude, missions, leads, openedProjects]);
  const projects = useStableItems(project && !known.includes(project) ? [...known, project].sort() : known);
  const names = useMemo(() => projectNames(projects), [projects]);
  const waitingJobs = useMemo(() => jobs.filter(waitsOnUser)
    .sort((a, b) => (a.waiting?.since ?? 0) - (b.waiting?.since ?? 0)), [jobs]);
  const waitingSessions = useMemo(() => claude.filter((session) => session.state === 'waiting' && !ownsSession({ leads }, session.id)), [claude, leads]);
  const waitingLeads = useMemo(() => (leads ?? []).filter((lead) => lead.approvals.length > 0), [leads]);
  // The tab title counts every project's requests; the page and its tabs count only those in view.
  const approvals = (items: typeof waitingLeads) => items.reduce((sum, lead) => sum + lead.approvals.length, 0);
  const allPending = waitingJobs.length + waitingSessions.length + approvals(waitingLeads);
  const scopedJobs = useMemo(() => project ? waitingJobs.filter((job) => projectOf(job) === project) : waitingJobs, [waitingJobs, project]);
  const scopedSessions = useMemo(() => project ? waitingSessions.filter((session) => projectOf(session) === project) : waitingSessions, [waitingSessions, project]);
  const scopedLeads = useMemo(() => project ? waitingLeads.filter((lead) => projectOf(lead) === project) : waitingLeads, [waitingLeads, project]);
  const pending = scopedJobs.length + scopedSessions.length + approvals(scopedLeads);
  const events = useMemo(() => eventsIn(project, state), [project, state.events, jobs, claude, state.missions]);
  const activityJobs = useMemo(() => project ? jobs.filter((job) => projectOf(job) === project) : jobs, [jobs, project]);
  const activityMissions = useMemo(() => project ? missions.filter((mission) => projectOf(mission) === project) : missions, [missions, project]);
  const live = state.connection === 'live';
  const connectionWord = live ? t('Live') : state.connection === 'lost' ? t('Reconnecting…') : t('Connecting…');
  // Narrow windows keep the sidebar folded away until its button brings it out over the page.
  const [drawer, setDrawer] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const [barFold, narrow, barRef] = useFold(shown);
  const folded = narrow && !drawer;
  useEffect(() => {
    if (!narrow) setDrawer(false);
  }, [narrow]);
  /** Folds the drawer away and gives focus back to its button, which would otherwise fall to the page as the drawer turns inert. */
  const fold = useCallback(() => {
    if (!drawer) return;
    // Committed at once, so the page behind is no longer inert and its button takes focus now, before a dialog
    // opened next records where to return focus.
    flushSync(() => setDrawer(false));
    toggle.current?.focus();
  }, [drawer]);
  useEffect(() => {
    if (!drawer) return;
    sidebar.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const escape = (event: KeyboardEvent) => {
      // A dialog opened over the page handles its own Escape.
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return;
      flushSync(() => setDrawer(false));
      toggle.current?.focus();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [drawer]);

  useEffect(() => {
    document.title = allPending ? `(${allPending}) Crew` : 'Crew';
  }, [allPending]);
  useEffect(() => followSetting(state.language), [state.language]);
  useEffect(() => {
    document.documentElement.lang = shown;
  }, [shown]);
  useEffect(() => {
    const change = () => setDetail(detailFromHash());
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  /** Moves to a project, a page, or both; what is left out stays as it is. */
  const go = useCallback((next: Partial<View>) => {
    setView((view) => {
      const moved = { ...view, ...next };
      return moved.project === view.project && moved.page === view.page ? view : moved;
    });
    fold();
  }, [fold]);
  // Saved from the first render too, so an earlier board's selection is carried over once. The default view needs no
  // entry, so a board that was never moved off it leaves nothing in the browser.
  useEffect(() => {
    try {
      // An earlier board's keys are read once; left behind, they would bring back an old view once this one is the default.
      localStorage.removeItem('crew.selection');
      localStorage.removeItem('crew.project');
      if (!project && page === 'overview') {
        localStorage.removeItem('crew.page');
        localStorage.removeItem('crew.scope');
      } else {
        localStorage.setItem('crew.page', page);
        localStorage.setItem('crew.scope', project);
      }
    } catch {
      /* Embedded panes may disable storage. */
    }
  }, [project, page]);
  const selectPage = useCallback((id: string) => go({ page: id as Page }), [go]);
  const show = useCallback((value: string) => {
    setDetail(value);
    history.replaceState(null, '', value ? `#${encodeURIComponent(value)}` : location.pathname + location.search);
  }, []);
  const currentDetail = useRef(detail);
  // The project may be another by the time a lead has started.
  const currentProject = useRef(project);
  useLayoutEffect(() => {
    currentDetail.current = detail;
    currentProject.current = project;
  }, [detail, project]);
  /** A row opens its panel, or closes it when it is the one already open, as the app's rows do. */
  const openJob = useCallback((id: string) => show(currentDetail.current === id ? '' : id), [show]);
  const showSession = useCallback((id: string) => show(`session:${id}`), [show]);
  const openSession = useCallback((id: string) => show(currentDetail.current === `session:${id}` ? '' : `session:${id}`), [show]);
  const openLead = useCallback((id: string) => show(currentDetail.current === `lead:${id}` ? '' : `lead:${id}`), [show]);
  const closeDetail = useCallback(() => show(''), [show]);
  // A closed panel stays up while it slides out; a different one replaces it at once.
  const [panel, panelLeaving] = useLinger(detail, PANEL_EXIT_MS);
  // Settings stay up while they settle out, as the panel does.
  const [shownSettings, settingsLeaving] = useLinger(settings === true ? 'open' : settings || '', SHEET_EXIT_MS);
  const [shownWelcome, welcomeLeaving] = useLinger(welcome ? 'open' : '', SHEET_EXIT_MS);
  /** What the composer started, with its own project behind it, as the app goes there. */
  const openStarted = (id: string, root: string) => {
    if (currentProject.current !== root) go({ project: root, page: 'overview' });
    show(id);
  };
  /** Brings the composer out from any page, with a task to add to what is already typed there. */
  const compose = useCallback((draft?: string) => {
    const key = composerKey(project);
    const held = drafts.get(key).trim();
    if (draft && !held.includes(draft)) drafts.set(key, held ? `${held}\n\n${draft}` : draft);
    flushSync(() => go({ page: 'overview' }));
    const field = composer.current;
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(field.value.length, field.value.length);
  }, [project, go]);
  const openPalette = () => setPalette({ origin: searchButton.current?.getBoundingClientRect() });
  const openSettings = useCallback(() => {
    // First, so the settings dialog returns focus to the drawer's button when it closes.
    fold();
    setSettings(true);
  }, [fold]);
  const openAbout = useCallback(() => {
    fold();
    setSettings('about');
  }, [fold]);
  const openWelcome = useCallback(() => {
    fold();
    setWelcome(true);
  }, [fold]);
  const paletteActions = useMemo(() => ({ go, openJob: show, openSession: showSession, openLead: (id: string) => show(`lead:${id}`), compose: () => compose(), settings: openSettings, welcome: openWelcome }), [go, show, showSession, compose, openSettings, openWelcome]);
  // The desktop app greets a new user once, on a first install; it owes no guide after an update.
  useEffect(() => {
    void desktop?.welcome?.pending().then((pending) => pending && setWelcome(true), () => {});
  }, []);
  const closePalette = useCallback(() => setPalette(null), []);
  // Notifications for requests that arrive while the board is in the background, as the app sends them.
  const notifier = useRef<Notifier>(null);
  notifier.current ??= new Notifier();
  notifier.current.onOpen = (id) => id && show(id);
  useEffect(() => board.connect(undefined, notifier.current!), []);
  // Shortcuts that stay clear of the browser's: ⌘K or / to search, N for a new task, 1–4 for the pages.
  const keys = useRef<(event: KeyboardEvent) => void>(null);
  keys.current = (event) => {
    if (event.defaultPrevented || state.connection === 'unauthorized') return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      // An open palette closes itself on ⌘K, shrinking back; another modal keeps the key.
      if (!palette && !document.querySelector('dialog[open]:modal')) openPalette();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || typing(event.target) || document.querySelector('dialog[open]:modal')) return;
    if (event.key === '/') {
      event.preventDefault();
      openPalette();
    } else if (isComposeKey(event)) {
      event.preventDefault();
      compose();
    } else if (/^[1-4]$/.test(event.key)) {
      go({ page: PAGES()[Number(event.key) - 1][0] });
    }
  };
  useEffect(() => {
    const listener = (event: KeyboardEvent) => keys.current?.(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);
  const scope = useMemo(() => ({ state, project, names, selected: detail, openJob, openSession, openLead }), [state, project, names, detail, openJob, openSession, openLead]);
  const pageItems = useMemo(() => PAGES().map(([id, label, icon]) => ({ id, label, icon, count: id === 'needs' ? pending : undefined })), [pending, shown]);
  if (state.connection === 'unauthorized') {
    return (
      <main className="sign-in" aria-labelledby="sign-in-title">
        <span className="sign-in-mark"><Icon icon={LockClosedKeyRegular} size={36} /></span>
        <h1 className="title" id="sign-in-title">{t('The board is not signed in')}</h1>
        <p className="secondary">
          {t('A browser tab stays signed in only while it is open, so a reload signs it out.')}{' '}
          {tNodes('Run {command} in a terminal, or choose {action} in the Crew app.', { command: <code>crew board</code>, action: <strong>{t('Open Web Board')}</strong> })}
        </p>
        <button className="prominent" onClick={board.retry}>
          <Icon icon={ArrowClockwiseRegular} />
          {t('Retry')}
        </button>
      </main>
    );
  }
  // Absent from a daemon that cannot start leads.
  const composes = page === 'overview' && Boolean(state.leadHosts);
  const title = project ? (names.get(project) ?? project) : TITLES()[page];
  return (
    <ClockProvider skew={state.clockSkew}>
      <div className="app" data-narrow={narrow || undefined}>
        <aside className="sidebar" id="sidebar" aria-label={t('Sidebar')} ref={sidebar} data-open={drawer || undefined} inert={folded}>
          <div className="brand">
            <img className="brand-mark" src={appIcon} alt="" />
            <span className="brand-name">Crew</span>
          </div>
          <ProjectNav projects={projects} names={names} project={project} state={state} go={go} />
          <div className="sidebar-foot">
            {update?.installError ? (
              <button className="sidebar-item sidebar-update" data-state="failed" id="update-failed" title={update.installError} disabled={!Object.keys(state.roles).length} onClick={openAbout}>
                <Icon icon={ErrorCircleRegular} />
                <span>{t('Update failed')}</span>
              </button>
            ) : (update?.state === 'ready' || update?.state === 'installing') && (
              <button
                className="sidebar-item sidebar-update"
                id="install-update"
                disabled={update.state === 'installing'}
                title={t('Restart Crew to install version {version}', { version: update.latest ?? '' })}
                onClick={() => void desktop?.update.install()}
              >
                <Icon icon={ArrowCircleDownRegular} />
                <span>
                  {update.state === 'ready' ? t('Update Now')
                    : update.waiting ? (update.waiting === 1 ? t('1 job left…') : t('{count} jobs left…', { count: update.waiting }))
                    : update.waiting === 0 ? t('Waiting…') : t('Updating…')}
                </span>
                <span className="sidebar-update-version">{update.latest}</span>
              </button>
            )}
            <div className="sidebar-foot-row">
              <button className="sidebar-item" id="open-settings" disabled={!Object.keys(state.roles).length} onClick={openSettings}>
                <Icon icon={SettingsRegular} />
                <span>{t('Settings')}</span>
              </button>
              {/* Only a light: green live, orange while lost. The word is its tooltip, and the page's banner says a lost one in full. */}
              <p className="connection" role="status" data-state={state.connection} title={connectionWord}>
                <i aria-hidden="true" />
                <span>{connectionWord}</span>
              </p>
            </div>
          </div>
        </aside>
        {drawer && <div className="sidebar-scrim" aria-hidden="true" onClick={fold} />}
        {/* While the drawer is out over it, the page is out of reach, so Tab stays in the drawer. */}
        <div className="workspace" inert={drawer} data-panel={(panel && !panelLeaving) || undefined}>
          <header className="topbar">
            <button
              className="icon topbar-sidebar"
              ref={toggle}
              aria-label={drawer ? t('Hide sidebar') : t('Show sidebar')}
              title={drawer ? t('Hide sidebar') : t('Show sidebar')}
              aria-expanded={drawer}
              aria-controls="sidebar"
              onClick={() => setDrawer(!drawer)}
            >
              <Icon icon={PanelLeftRegular} />
            </button>
            <div className="topbar-bar" ref={barRef} data-fold={barFold || undefined}>
              <PageTabs label={t('Pages')} items={pageItems} current={page} onSelect={selectPage} />
              <button
                className="search-pill"
                ref={searchButton}
                onClick={openPalette}
                title={search.title}
                aria-label={t('Search')}
                aria-keyshortcuts={search.aria}
                data-hidden={palette ? '' : undefined}
              >
                <Icon icon={SearchRegular} />
                <span className="search-label">{t('Search')}</span>
              </button>
            </div>
          </header>
          <main className="page" data-composer={composes || undefined} key={`${project}\n${page}`}>
            {state.connection === 'lost' && (
              <div className="banner" role="alert" data-flip="banner">
                <Icon icon={WifiOffRegular} />
                <span>{t('Lost the connection to Crew. Reconnecting…')}</span>
                <button onClick={board.retry}>{t('Retry')}</button>
              </div>
            )}
            <header className="page-head">
              <div className="page-head-copy">
                {project ? (
                  <CopyMenu text={project} label={t('Copy Path')}>
                    <p className="eyebrow path" title={project}><Icon icon={FolderRegular} size={12} />{project}</p>
                  </CopyMenu>
                ) : (
                  <p className="eyebrow">{page === 'overview' ? <Today /> : eyebrow(page)}</p>
                )}
                <h1 className="page-title">{title}</h1>
              </div>
              {pending > 0 && page !== 'needs' && (
                <button
                  className="attention"
                  // The count already shows in the badge; the name still says it in full.
                  aria-label={pending === 1 ? t('1 request needs your attention') : t('{count} requests need your attention', { count: pending })}
                  onClick={() => go({ page: 'needs' })}
                >
                  <span className="attention-count"><RollingNumber value={pending} /></span>
                  <span>{t('Needs You')}</span>
                  <Icon icon={ArrowRight16Filled} />
                </button>
              )}
            </header>
            {page === 'needs' ? (
              <NeedsYou jobs={scopedJobs} sessions={scopedSessions} leads={scopedLeads} pending={pending} projectName={(path) => (project ? undefined : names.get(path) ?? path)} openJob={openJob} openSession={openSession} openLead={openLead} />
            ) : page === 'activity' ? (
              <Activity events={events} jobs={activityJobs} missions={activityMissions} openJob={openJob} />
            ) : page === 'history' ? (
              <History {...scope} />
            ) : (
              <Workspace {...scope} startWork={compose} openPage={selectPage} />
            )}
          </main>
          {composes && <StartComposer key={project} state={state} project={project} names={names} projects={projects} field={composer} open={openStarted} />}
        </div>
        <LeavingContext value={welcomeLeaving}>
          {shownWelcome && <Onboarding close={() => setWelcome(false)} />}
        </LeavingContext>
        {palette && (
          <Palette
            state={state}
            names={names}
            projects={projects}
            origin={palette.origin}
            close={closePalette}
            actions={paletteActions}
          />
        )}
        <LeavingContext value={panelLeaving}>
          {panel.startsWith('session:') ? (
            <SessionDrawer key={panel} id={panel.slice(8)} state={state} close={closeDetail} />
          ) : panel.startsWith('lead:') ? (
            <LeadPanel key={panel} id={panel.slice(5)} state={state} close={closeDetail} openJob={show} />
          ) : (
            panel && <JobDrawer key={panel} id={panel} state={state} close={closeDetail} />
          )}
        </LeavingContext>
        <LeavingContext value={settingsLeaving}>
          {shownSettings && <Settings state={state} update={update} close={() => setSettings(false)} initial={shownSettings === 'about' ? shownSettings : undefined} />}
        </LeavingContext>
        <AskHost />
      </div>
    </ClockProvider>
  );
}

/** Today's date from the clock, so a board left open overnight moves on to the new day. */
function Today() {
  const day = useClock((now) => new Date(now).setHours(0, 0, 0, 0));
  return formatDate(longDay, new Date(day));
}
function eyebrow(page: Exclude<Page, 'overview'>) {
  return page === 'needs' ? t('Requests from your agents') : page === 'activity' ? t('Everything the crew did') : t('Finished work');
}

/** The project list, with a preview of each beside the sidebar while the pointer rests on it. */
function ProjectNav({ projects, names, project, state, go }: {
  projects: string[];
  names: Map<string, string>;
  project: string;
  state: ReturnType<typeof board.getSnapshot>;
  go: (next: Partial<View>) => void;
}) {
  const [peek, setPeek] = useState<{ dir: string; top: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hover = matchMedia('(hover: hover)').matches;
  const { jobs, claude, leads } = state;
  const dots = useMemo(() => {
    const dots = new Map<string, 'waiting' | 'working'>();
    for (const item of [...jobs, ...claude, ...leads ?? []]) {
      const dir = projectOf(item);
      if ('kind' in item ? waitsOnUser(item) : item.state === 'waiting') dots.set(dir, 'waiting');
      else if ((item.state === 'running' || item.state === 'working') && !dots.has(dir)) dots.set(dir, 'working');
    }
    return dots;
  }, [jobs, claude, leads]);
  // Pinned projects in the order they were pinned, as in the app. The sort is stable, so two pinned in the same
  // millisecond keep the list's order.
  const pinTime = (dir: string) => state.projects?.[dir]?.pinned;
  const pinned = projects.filter((dir) => pinTime(dir) !== undefined).sort((a, b) => pinTime(a)! - pinTime(b)!);
  // No tooltip: the preview beside the list shows the path, and a tooltip would cover it.
  const row = (dir: string, group?: string): NavItem =>
    ({ id: dir, label: names.get(dir) ?? dir, icon: projectIcon(state.projects?.[dir]?.icon), dot: dots.get(dir), menu: true, group });
  const items = useStableItems<NavItem>([
    { id: '', label: t('All projects'), icon: StackNavIcon, dot: undefined },
    ...pinned.map((dir) => row(dir, t('Pinned'))),
    // Pinned projects leave the list below, so each project is in one place.
    ...projects.filter((dir) => !pinned.includes(dir)).map((dir) => row(dir, t('Projects'))),
  ], (a, b) => a.id === b.id && a.label === b.label && a.dot === b.dot && a.icon === b.icon && a.group === b.group);
  // A project's context menu, and the icon picker it opens, each beside the project's row.
  const [menu, setMenu] = useState<{ dir: string; row: HTMLElement; at: { x: number; y: number } } | null>(null);
  const [picker, setPicker] = useState<{ dir: string; row: HTMLElement } | null>(null);
  const [pinError, setPinError] = useState('');
  // Settings that arrive after a failed save, from this board or another client, are news enough to drop its error.
  useEffect(() => setPinError(''), [state.projects]);
  const openMenu = useCallback((dir: string, row: HTMLElement, at?: { x: number; y: number }) => {
    clearTimeout(timer.current);
    setPeek(null);
    setPicker(null);
    setPinError('');
    const box = row.getBoundingClientRect();
    const point = at ?? { x: box.left + 24, y: box.bottom + 4 };
    // Room below for the menu's two items.
    setMenu({ dir, row, at: { x: Math.min(point.x, innerWidth - 200), y: Math.min(point.y, innerHeight - 78) } });
  }, []);
  const pin = async (dir: string, on: boolean) => {
    try {
      // A newer state from the stream, such as the app's pin, wins over this save's older answer.
      const revision = board.getProjectsRevision();
      const saved = await request<{ projects: Record<string, ProjectSettings> }>('/api/project-settings', { project: dir, changes: { pinned: on } });
      if (board.getProjectsRevision() === revision) board.receive('projects', saved.projects);
    } catch (error) {
      setPinError(t('Not saved: {error}', { error: (error as Error).message }));
    }
  };
  const closePicker = useCallback((refocus: boolean) => {
    if (refocus) picker?.row.focus({ preventScroll: true });
    setPicker(null);
  }, [picker]);
  /** Another project keeps the page, so its requests, activity or history are one click away. */
  const selectProject = useCallback((id: string) => {
    setPeek(null);
    go({ project: id });
  }, [go]);
  const hoverProject = useCallback((id: string, element: HTMLElement | null) => {
    clearTimeout(timer.current);
    // The menu and the picker sit where the preview would.
    if (!hover || menu || picker) return;
    // A short rest before the first preview, none while moving between projects.
    const open = () => setPeek(id && element ? { dir: id, top: element.getBoundingClientRect().top } : null);
    if (!id) timer.current = setTimeout(open, 120);
    else if (peek) open();
    else timer.current = setTimeout(open, 260);
  }, [hover, peek, menu, picker]);
  useEffect(() => () => clearTimeout(timer.current), []);
  // A project that leaves the list takes its menu and picker with it.
  if (menu && !projects.includes(menu.dir)) setMenu(null);
  if (picker && !projects.includes(picker.dir)) setPicker(null);
  const unpins = menu !== null && pinned.includes(menu.dir);
  return (
    <>
      <NavList
        label={t('Projects')}
        items={items}
        current={project}
        held={picker?.dir ?? menu?.dir}
        onSelect={selectProject}
        onHover={hoverProject}
        onMenu={openMenu}
      />
      {pinError && <p className="action-message" data-tone="failed" role="alert">{pinError}</p>}
      {peek && <ProjectPeek dir={peek.dir} name={names.get(peek.dir) ?? peek.dir} top={peek.top} state={state} />}
      {/* Outside the sidebar: as a drawer on narrow windows it is transformed and clips, so fixed children would sit in it. */}
      {menu && createPortal(
        <ContextMenu at={menu.at} label={names.get(menu.dir) ?? menu.dir} onClose={() => setMenu(null)}>
          <button
            role="menuitem"
            onClick={() => {
              setMenu(null);
              // Back to the row, as Escape leaves it; the list keeps it there when the row changes group.
              menu.row.focus({ preventScroll: true });
              void pin(menu.dir, !unpins);
            }}
          >
            <Icon icon={unpins ? PinOffRegular : PinRegular} />
            {unpins ? t('Unpin Project') : t('Pin Project')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setMenu(null);
              setPicker({ dir: menu.dir, row: menu.row });
            }}
          >
            <Icon icon={IconsRegular} />
            {t('Change Icon…')}
          </button>
        </ContextMenu>,
        document.body,
      )}
      {picker && createPortal(
        <ProjectIconPicker
          key={picker.dir}
          dir={picker.dir}
          name={names.get(picker.dir) ?? picker.dir}
          stored={state.projects?.[picker.dir]?.icon}
          anchor={picker.row}
          close={closePicker}
        />,
        document.body,
      )}
    </>
  );
}

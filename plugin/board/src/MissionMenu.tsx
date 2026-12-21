import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode, RefObject } from 'react';
import {
  ChatRegular, CheckmarkCircleRegular, CheckmarkRegular, ChevronRightRegular, DismissCircleRegular,
  MoreHorizontalRegular, OptionsRegular,
} from '@fluentui/react-icons';
import { actions, request } from './api.ts';
import { t, translated } from './i18n.ts';
import { board } from './store.ts';
import type { AppLead, JobSummary, Mission, PresetName } from './types.ts';
import { Icon, useAction } from './ui.tsx';

const PRESETS = translated((): [PresetName | null, string][] => [[null, t('Default')], ['economy', t('Economy')], ['balanced', t('Balanced')], ['best', t('Best')]]);
type Anchor = { x: number; y: number } | 'button';

/** Both levels live in the top layer so the card's clipping and the page's scrolling cannot cut them off. */
function Popup({ label, trigger, at, close, children }: {
  label: string;
  trigger: RefObject<HTMLButtonElement | null>;
  at?: Anchor;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const items = () => [...ref.current!.querySelectorAll<HTMLButtonElement>(':scope > button:enabled')];
  useLayoutEffect(() => {
    const popup = ref.current!;
    popup.showPopover();
    const width = popup.offsetWidth;
    const height = popup.offsetHeight;
    let x, y;
    if (at && at !== 'button') {
      x = at.x;
      y = at.y;
    } else {
      const rect = trigger.current!.getBoundingClientRect();
      if (at === 'button') {
        x = rect.right - width;
        y = rect.bottom + height + 14 > innerHeight ? rect.top - height - 6 : rect.bottom + 6;
      } else {
        x = rect.right + width + 12 <= innerWidth ? rect.right + 4 : rect.left - width - 4;
        y = rect.top - 5;
      }
    }
    popup.style.left = `${Math.max(8, Math.min(x, innerWidth - width - 8))}px`;
    popup.style.top = `${Math.max(8, Math.min(y, innerHeight - height - 8))}px`;
    (items()[0] ?? popup).focus({ preventScroll: true });
    return () => popup.hidePopover();
  }, [at, trigger]);
  return (
    <div
      className="menu-list mission-menu"
      role="menu"
      aria-label={label}
      popover="manual"
      tabIndex={-1}
      ref={ref}
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || (!at && event.key === 'ArrowLeft')) {
          close();
          trigger.current?.focus({ preventScroll: true });
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const list = items();
          const index = list.indexOf(document.activeElement as HTMLButtonElement);
          list[(index + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
        } else return;
        event.stopPropagation();
        event.preventDefault();
      }}
    >
      {children}
    </div>
  );
}

export function MissionMenu({ mission, actionKey, jobs, appLead, leadModel, projectName, openLead, expanded, card }: {
  mission: Mission;
  actionKey: string;
  jobs: JobSummary[];
  appLead?: AppLead;
  leadModel?: string;
  projectName?: string;
  openLead: (id: string) => void;
  expanded: boolean;
  card: RefObject<HTMLElement | null>;
}) {
  const [at, setAt] = useState<Anchor | null>(null);
  const [submenu, setSubmenu] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const presetButton = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const close = () => {
    setAt(null);
    setSubmenu(false);
  };
  const tokens = jobs.reduce((sum, job) => sum + (job.tokens ?? 0), 0);
  const tasks = mission.tasks?.filter((task) => task.state !== 'dropped') ?? [];
  // As in the app: a done mission with nothing to show or do offers no menu at all.
  const hasMenu = mission.state !== 'done' || Boolean(appLead || mission.preset || tasks.length || tokens > 0 || projectName);
  const offered = useRef(hasMenu);
  offered.current = hasMenu;
  useEffect(() => {
    const element = card.current!;
    const context = (event: MouseEvent) => {
      // Links and text keep the browser's own menu, for opening a pull request or copying a note.
      const target = event.target as Element;
      if (!offered.current || target.closest('a, .selectable') || !document.getSelection()?.isCollapsed) return;
      event.preventDefault();
      setSubmenu(false);
      setAt({ x: event.clientX, y: event.clientY });
    };
    element.addEventListener('contextmenu', context);
    return () => element.removeEventListener('contextmenu', context);
  }, [card]);
  useEffect(() => {
    if (!at) return;
    const away = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('scroll', away, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('scroll', away, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
    };
  }, [at]);

  // Keyed by state as in the app: once a mission is abandoned, Mark Done takes a fresh lock.
  const action = useAction(actionKey);
  const live = useSyncExternalStore(board.subscribe, () => board.getSnapshot().connection === 'live');
  const locked = action.pending || action.accepted || !live;
  const presets = useSyncExternalStore(board.subscribe, () => Boolean(board.getSnapshot().roleInfo));
  const active = mission.state === 'active';
  const update = (body: object, done: string, once = true) => void actions.run(actionKey, () => request(`/api/missions/${mission.id}`, body), { done, once });
  const markDone = () => update({ done: true, ...(mission.state === 'abandoned' ? { reopen: true } : {}), outcome: 'Marked done on the board.' }, t('Marked done'));
  const stopTracking = () => update({ abandoned: true, outcome: 'Dismissed on the board.' }, t('Dismissed'));
  const model = [leadModel, mission.preset && PRESETS().find(([preset]) => preset === mission.preset)?.[1]].filter(Boolean).join(' · ');
  const facts = [
    tokens > 0 ? t('{count} tokens', { count: tokens.toLocaleString() }) : null,
    tasks.length ? t('{done}/{total} tasks', { done: tasks.filter((task) => task.state === 'done').length, total: tasks.length }) : null,
    projectName,
  ].filter(Boolean).join(' · ');
  const label = t('Mission options');
  return (
    <div
      className="mission-menu-root"
      ref={root}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if ((event.target as Element).closest('[role^="menuitem"]:not([aria-haspopup])')) {
          close();
          button.current?.focus({ preventScroll: true });
        }
      }}
    >
      {expanded && hasMenu && (
        <button ref={button} className="icon mission-options" title={label} aria-label={label} aria-haspopup="menu" aria-expanded={!!at}
          onClick={() => at ? close() : setAt('button')}>
          <Icon icon={MoreHorizontalRegular} />
        </button>
      )}
      {at && (
        <Popup label={label} trigger={button} at={at} close={close}>
          {model && <p className="menu-label" role="presentation">{model}</p>}
          {facts && <p className="menu-label" role="presentation">{facts}</p>}
          {(model || facts) && (appLead || mission.state !== 'done') && <hr />}
          {appLead && (
            <button role="menuitem" onClick={() => openLead(appLead.id)}>
              <Icon icon={ChatRegular} />
              {t('Open Conversation')}
            </button>
          )}
          {appLead && mission.state !== 'done' && <hr />}
          {mission.state !== 'done' && (
            <button role="menuitem" disabled={locked} onClick={markDone}>
              <Icon icon={CheckmarkCircleRegular} />
              {t('Mark Done')}
            </button>
          )}
          {active && (
            <button role="menuitem" disabled={locked} title={t('Stops tracking without marking done. Its jobs keep running.')} onClick={stopTracking}>
              <Icon icon={DismissCircleRegular} />
              {t('Stop Tracking')}
            </button>
          )}
          {active && presets && (
            <>
              <hr />
              <button
                ref={presetButton}
                role="menuitem"
                disabled={locked}
                aria-haspopup="menu"
                aria-expanded={submenu}
                onClick={() => setSubmenu(true)}
                onKeyDown={(event) => { if (event.key === 'ArrowRight') setSubmenu(true); }}
              >
                <Icon icon={OptionsRegular} />
                {t('Model Preset')}
                <Icon icon={ChevronRightRegular} className="preset-arrow" />
              </button>
              {submenu && (
                <Popup label={t('Model Preset')} trigger={presetButton} close={() => setSubmenu(false)}>
                  {PRESETS().map(([preset, name]) => (
                    <button
                      key={name}
                      role="menuitemradio"
                      aria-checked={(mission.preset ?? null) === preset}
                      disabled={locked}
                      title={t('Applies to new jobs only. Running jobs keep theirs.')}
                      onClick={() => update({ preset }, '', false)}
                    >
                      <Icon icon={CheckmarkRegular} />
                      {name}
                    </button>
                  ))}
                </Popup>
              )}
            </>
          )}
        </Popup>
      )}
    </div>
  );
}

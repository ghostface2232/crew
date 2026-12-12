import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import {
  AddRegular, ArrowUp16Filled, Checkmark16Regular, ChevronDown12Regular, Dismiss12Regular, ErrorCircleRegular,
  FolderOpenRegular, FolderRegular, ImageAddRegular, NotebookAddRegular, QuestionCircleRegular, StackRegular,
} from '@fluentui/react-icons';
import type { FluentIcon } from '@fluentui/react-icons';
import type { AppLead, BoardJob, LeadChoice, LeadHost, Snapshot } from './types.ts';
import { request, requestOnce } from './api.ts';
import { choiceDetail, effortName, isComposing, NAMES, projectOf } from './model.ts';
import { board } from './store.ts';
import { desktop } from './desktop.ts';
import { AgentMark, Icon, Segmented, useDraft } from './ui.tsx';
import { t } from './i18n.ts';
import styles from './Composer.module.css';

interface ImageItem { name: string; type: string; data: string }
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMAGES = 4;
/** The daemon takes a body of 20 MB, and base64 makes a file a third larger. */
const MAX_IMAGE_BYTES = 14_000_000;
const HOSTS: LeadHost[] = ['codex', 'claude'];
/** What the text becomes: a lead's task, a question for a read-only worker, or a line of the shared instructions. */
type Mode = 'lead' | 'question' | 'instructions';
/** Images wait with their draft while another project is in view. */
const attached = new Map<string, ImageItem[]>();
export const composerKey = (project: string) => `compose:${project}`;

const readImage = (file: File) => new Promise<ImageItem>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve({ name: file.name, type: file.type, data: String(reader.result).split(',')[1] ?? '' });
  reader.onerror = () => reject(reader.error ?? new Error(t('Could not read {name}.', { name: file.name })));
  reader.readAsDataURL(file);
});

/**
 * The one place a task starts from: a line at the foot of the Overview that opens up on focus. Sending starts a lead,
 * which opens in its panel.
 */
export function StartComposer({ state, project, names, projects, field, open }: {
  state: Snapshot;
  /** The project in view, or '' for all of them, where one is picked here. */
  project: string;
  names: Map<string, string>;
  projects: string[];
  field: RefObject<HTMLTextAreaElement | null>;
  /** Opens what was started, in its project's page. */
  open: (detail: string, project: string) => void;
}) {
  const key = composerKey(project);
  const [text, setText] = useDraft(key);
  const [images, setImagesState] = useState(() => attached.get(key) ?? []);
  const setImages = (next: ImageItem[]) => {
    attached.set(key, next);
    setImagesState(next);
  };
  const [mode, setMode] = useState<Mode>('lead');
  const [chosen, setChosen] = useState('');
  const [picked, setPicked] = useState<LeadChoice | null>(null);
  const [menu, setMenu] = useState<'' | 'add' | 'project' | 'lead'>('');
  const [focused, setFocused] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const live = state.connection === 'live';
  const target = project || chosen;
  const choice = picked ?? state.leadDefault ?? null;
  const ready = choice && state.leadHosts?.[choice.host]?.available ? choice : null;
  const expanded = focused || menu !== '' || mode !== 'lead' || Boolean(text.trim()) || images.length > 0 || Boolean(error);
  const canSend = live && !sending && Boolean(text.trim());

  useEffect(() => {
    if (!menu) return;
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setMenu('');
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [menu]);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(timer);
  }, [saved]);

  const focusField = () => field.current?.focus({ preventScroll: true });
  const addImages = async (list: File[]) => {
    if (mode !== 'lead') return;
    const taken = list.filter((file) => IMAGE_TYPES.includes(file.type));
    if (!taken.length) {
      if (list.length) setError(t('Only PNG, JPEG, GIF, and WebP images can be added.'));
      return;
    }
    try {
      const next = [...images, ...await Promise.all(taken.map(readImage))];
      if (next.length > MAX_IMAGES) return setError(t('Up to {count} images can be added.', { count: MAX_IMAGES }));
      if (next.reduce((sum, image) => sum + image.data.length * 0.75, 0) > MAX_IMAGE_BYTES) return setError(t('These images are too large to send together.'));
      setError('');
      setImages(next);
      focusField();
    } catch (cause) {
      setError((cause as Error).message);
    }
  };
  /** The choice is kept as the default as soon as it is made, for every board and app. */
  const choose = async (next: LeadChoice) => {
    setPicked(next);
    try {
      board.receive('leadDefault', await request<LeadChoice>('/api/lead-default', next));
      // A pick made while this one was being saved stands.
      setPicked((current) => (current === next ? null : current));
      setError('');
    } catch (cause) {
      setError((cause as Error).message);
    }
  };
  const openFolder = async () => {
    setMenu('');
    try {
      const opened = await desktop!.openProject!();
      if (opened) setChosen(opened);
    } catch (cause) {
      setError((cause as Error).message);
    }
    focusField();
  };
  const send = async () => {
    if (!canSend) return;
    const task = text.trim();
    // What is still missing opens instead: instructions may be for every project, anything else needs one.
    if (!target && mode !== 'instructions') return setMenu('project');
    if (mode === 'lead' && !ready) return setMenu('lead');
    setSending(true);
    setError('');
    try {
      if (mode === 'instructions') {
        await request('/api/instructions', { append: task, project: target || null });
        setSaved(true);
      } else if (mode === 'question') {
        const job = await request<BoardJob>('/api/jobs', { kind: 'delegate', ask: true, task, cwd: target });
        open(job.id, projectOf(job));
      } else {
        const lead = await requestOnce<AppLead>('/api/leads', { project: target, ...ready, text: task, ...(images.length ? { images } : {}) });
        board.receive('lead', lead);
        open(`lead:${lead.id}`, projectOf(lead));
      }
      setText('');
      setImages([]);
      setMode('lead');
      field.current?.blur();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSending(false);
    }
  };
  const pickMode = (next: Mode) => {
    setMode(next);
    setMenu('');
    focusField();
  };
  const toggle = (next: typeof menu) => setMenu(menu === next ? '' : next);
  const targetName = target ? names.get(target) ?? target.split(/[\\/]/).filter(Boolean).at(-1) ?? target
    : mode === 'instructions' ? t('Every Project') : t('Choose Project');
  const modeName = mode === 'question' ? t('Quick Question') : t('Add to Instructions');
  return (
    <div
      ref={root}
      className={styles.float}
      role="group"
      aria-label={t('New task')}
      // A press here keeps an open panel open, as a press on a row does.
      data-opens-panel=""
      data-idle={!expanded || undefined}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (root.current?.contains(event.relatedTarget as Node | null)) return;
        setFocused(false);
        // Leaving the window blurs the field too, and the menu should still be there on return.
        if (event.relatedTarget) setMenu('');
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || isComposing(event.nativeEvent)) return;
        // Keeps the Escape from also closing the panel beside the composer.
        event.preventDefault();
        if (menu) {
          setMenu('');
          focusField();
        } else (document.activeElement as HTMLElement | null)?.blur();
      }}
    >
      {saved && <p className={styles.saved} role="status"><Icon icon={Checkmark16Regular} />{t('Added to the instructions')}</p>}
      <div
        className={styles.box}
        // A press on a control leaves the focus where it is: moving it would open the line up and slide the control
        // out from under the press. A press on the box itself goes to the field.
        onMouseDown={(event) => {
          if ((event.target as Element).closest('textarea')) return;
          event.preventDefault();
          if (!(event.target as Element).closest('button, [role="menu"], [role="dialog"]')) focusField();
        }}
        onDragOver={(event) => event.dataTransfer.types.includes('Files') && event.preventDefault()}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          void addImages([...event.dataTransfer.files]);
        }}
      >
        {images.length > 0 && (
          <ul className={styles.images} aria-label={t('Images')}>
            {images.map((image, index) => (
              <li key={`${index}:${image.name}`}>
                <img src={`data:${image.type};base64,${image.data}`} alt={image.name} title={image.name} />
                <button type="button" aria-label={t('Remove {name}', { name: image.name })} title={t('Remove')} onClick={() => setImages(images.filter((_, at) => at !== index))}>
                  <Icon icon={Dismiss12Regular} size={10} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <textarea
          ref={field}
          className={styles.field}
          rows={1}
          aria-label={t('Task for the crew')}
          aria-keyshortcuts="N"
          placeholder={mode === 'question' ? t('What would you like to know?') : mode === 'instructions' ? t('What should be remembered?') : t('Give the crew a task')}
          value={text}
          disabled={sending}
          onChange={(event) => setText(event.target.value)}
          onFocus={() => setMenu('')}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || isComposing(event.nativeEvent)) return;
            event.preventDefault();
            void send();
          }}
          onPaste={(event) => {
            if (!event.clipboardData.files.length) return;
            event.preventDefault();
            void addImages([...event.clipboardData.files]);
          }}
        />
        <div className={styles.bar}>
          <Popup label={t('Add')} open={menu === 'add'} toggle={() => toggle('add')} trigger={<Icon icon={AddRegular} size={16} />} className={styles.add}>
            <Item icon={ImageAddRegular} disabled={mode !== 'lead' || images.length >= MAX_IMAGES} onClick={() => { setMenu(''); files.current?.click(); }}>{t('Add Images…')}</Item>
            <hr />
            {/* Neither carries images, so with some attached the text is a task. */}
            <Item icon={QuestionCircleRegular} disabled={images.length > 0} onClick={() => pickMode('question')}>{t('Quick Question')}</Item>
            <Item icon={NotebookAddRegular} disabled={images.length > 0} onClick={() => pickMode('instructions')}>{t('Add to Instructions')}</Item>
          </Popup>
          {project ? (
            <span className={styles.chip} data-fixed="" title={project}><Icon icon={FolderRegular} size={15} /><b>{targetName}</b></span>
          ) : (
            <Popup
              label={t('Project')}
              open={menu === 'project'}
              toggle={() => toggle('project')}
              trigger={<><Icon icon={FolderRegular} size={15} /><b>{targetName}</b><Icon icon={ChevronDown12Regular} size={10} /></>}
            >
              {mode === 'instructions' && <Item icon={StackRegular} checked={!chosen} onClick={() => { setChosen(''); setMenu(''); focusField(); }}>{t('Every Project')}</Item>}
              {projects.map((dir) => (
                <Item key={dir} icon={FolderRegular} checked={dir === chosen} title={dir} onClick={() => { setChosen(dir); setMenu(''); focusField(); }}>{names.get(dir) ?? dir}</Item>
              ))}
              {desktop?.openProject ? (
                <>
                  {projects.length > 0 && <hr />}
                  <Item icon={FolderOpenRegular} onClick={() => void openFolder()}>{t('Open Folder…')}</Item>
                </>
              ) : !projects.length && <p className="menu-label">{t('No projects yet')}</p>}
            </Popup>
          )}
          <span className={styles.grow} />
          {mode === 'lead' ? (
            <Popup
              label={t('Lead')}
              dialog
              end
              open={menu === 'lead'}
              toggle={() => toggle('lead')}
              trigger={<>
                {ready ? <><AgentMark agent={ready.host} size={14} /><b>{NAMES[ready.host]}</b><span className={styles.detail}>{choiceDetail(ready, state)}</span></> : <b>{t('Choose Lead')}</b>}
                <Icon icon={ChevronDown12Regular} size={10} />
              </>}
            >
              <LeadPicker choice={ready} state={state} choose={choose} />
            </Popup>
          ) : (
            <button type="button" className={styles.chip} title={t('Remove')} aria-label={t('Remove {name}', { name: modeName })} onClick={() => pickMode('lead')}>
              <Icon icon={mode === 'question' ? QuestionCircleRegular : NotebookAddRegular} size={15} />
              <b>{modeName}</b>
              <Icon icon={Dismiss12Regular} size={10} />
            </button>
          )}
          <button type="button" className={`prominent ${styles.send}`} aria-label={t('Send')} title={t('Send')} disabled={!canSend} onClick={() => void send()}>
            {sending ? <i className="spinner" aria-label={t('Sending')} /> : <Icon icon={ArrowUp16Filled} size={14} />}
          </button>
        </div>
        {error && <p className={`error ${styles.error}`} role="alert"><Icon icon={ErrorCircleRegular} />{error}</p>}
      </div>
      <input
        ref={files}
        type="file"
        hidden
        multiple
        accept={IMAGE_TYPES.join()}
        onChange={(event) => {
          const list = [...event.target.files ?? []];
          // Cleared, so the same file can be chosen again.
          event.target.value = '';
          void addImages(list);
        }}
      />
    </div>
  );
}

/** A chip whose menu opens above it. Arrows move through a menu's items; a dialog holds controls of its own. */
function Popup({ label, open, toggle, trigger, dialog = false, end = false, className = styles.chip, children }: {
  label: string;
  open: boolean;
  toggle: () => void;
  trigger: ReactNode;
  dialog?: boolean;
  end?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const items = () => [...(list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
  useEffect(() => {
    if (open) (list.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? items()[0])?.focus({ preventScroll: true });
  }, [open]);
  return (
    <div className={styles.popup}>
      <button type="button" className={className} aria-label={label} title={label} aria-haspopup={dialog ? 'dialog' : 'menu'} aria-expanded={open} onClick={toggle}>
        {trigger}
      </button>
      {open && (
        <div
          ref={list}
          className={`menu-list ${styles.up}`}
          role={dialog ? 'dialog' : 'menu'}
          aria-label={label}
          data-end={end || undefined}
          onKeyDown={(event) => {
            const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
            if (dialog || !step) return;
            event.preventDefault();
            const all = items();
            all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length]?.focus();
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

function Item({ icon, checked, disabled, title, onClick, children }: { icon: FluentIcon; checked?: boolean; disabled?: boolean; title?: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" role={checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={checked} disabled={disabled} title={title} onClick={onClick}>
      <Icon icon={icon} />
      <span>{children}</span>
      {checked && <Icon icon={Checkmark16Regular} className={styles.check} />}
    </button>
  );
}

/** Who leads, on which model, how hard it thinks. Nothing is picked for a new user, since the choice decides whose usage a task spends. */
function LeadPicker({ choice, state, choose }: { choice: LeadChoice | null; state: Snapshot; choose: (next: LeadChoice) => void }) {
  const models = choice ? state.leadHosts?.[choice.host]?.models ?? [] : [];
  const model = models.find((item) => item.id === choice?.model);
  // The host's default model is not named, so it is offered only the efforts every model takes.
  const efforts = model ? model.efforts ?? [] : (models[0]?.efforts ?? []).filter((effort) => models.every((item) => item.efforts?.includes(effort)));
  const pickModel = (id?: string) => {
    const accepts = models.find((item) => item.id === id)?.efforts;
    const effort = choice!.effort && (!accepts || accepts.includes(choice!.effort)) ? choice!.effort : undefined;
    choose({ host: choice!.host, ...(id ? { model: id } : {}), ...(effort ? { effort } : {}) });
  };
  return (
    <div className={styles.picker}>
      <p className="menu-label">{t('Lead')}</p>
      <Segmented<LeadHost | ''>
        label={t('Lead')}
        value={choice?.host ?? ''}
        options={HOSTS.map((host) => [host, NAMES[host]])}
        disabled={HOSTS.filter((host) => !state.leadHosts?.[host]?.available)}
        onChange={(host) => host && host !== choice?.host && choose({ host })}
      />
      {choice && (
        <>
          <p className="menu-label">{t('Model')}</p>
          <div className={styles.models} role="radiogroup" aria-label={t('Model')}>
            {[{ id: undefined, name: t('Default model') }, ...models].map((item) => (
              <button key={item.id ?? ''} type="button" role="radio" aria-checked={item.id === choice.model} onClick={() => pickModel(item.id)}>
                <span>{item.name}</span>
                {item.id === choice.model && <Icon icon={Checkmark16Regular} className={styles.check} />}
              </button>
            ))}
          </div>
          {efforts.length > 0 && (
            <>
              <p className="menu-label">{t('Effort')}</p>
              <Segmented
                label={t('Effort')}
                value={choice.effort ?? ''}
                options={[['', t('Default')], ...efforts.map((effort): [string, string] => [effort, effortName(effort)])]}
                onChange={(effort) => choose({ host: choice.host, ...(choice.model ? { model: choice.model } : {}), ...(effort ? { effort } : {}) })}
              />
            </>
          )}
        </>
      )}
    </div>
  );
}

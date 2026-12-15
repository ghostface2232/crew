import { jobSummary } from '../../bridge/job-summary.ts';
import type { AppLead, BoardJob, JobSummary, LeadChoice, LeadEntry, BoardPull, BoardState, ClaudeSession, CrewEvent, Mission, ProjectSettings, Snapshot } from './types.ts';
import { onUnauthorized, stream } from './api.ts';
import { waitsOnUser } from './model.ts';
import type { Notifier } from './notify.ts';

const replace = <T extends { id: string }>(items: T[], next: T) =>
  items.some((item) => item.id === next.id)
    ? items.map((item) => (item.id === next.id ? next : item))
    : [...items, next];
export function mergeEvents(events: CrewEvent[], incoming: CrewEvent[], limit = 400) {
  if (
    incoming.length === 1 && Number.isSafeInteger(limit) && limit > 0 &&
    incoming[0].seq > (events.at(-1)?.seq ?? -Infinity) &&
    events.every((event, index) => index === 0 || event.seq > events[index - 1].seq)
  ) {
    const merged = events.slice(Math.max(0, events.length + 1 - limit));
    merged.push(incoming[0]);
    return merged;
  }
  return [...new Map([...events, ...incoming].map((event) => [event.seq, event])).values()]
    .sort((a, b) => a.seq - b.seq)
    .slice(-limit);
}

function notificationsChanged(type: string, value: unknown, previous: Snapshot) {
  if (type === 'state') return true;
  if (type === 'job') {
    const job = value as JobSummary;
    const old = previous.jobs.find((item) => item.id === job.id);
    return !old || old.state !== job.state || old.turns !== job.turns || old.waiting?.id !== job.waiting?.id ||
      waitsOnUser(old) !== waitsOnUser(job);
  }
  if (type === 'claude') {
    const { session, removed } = value as { session: ClaudeSession; removed: boolean };
    const old = previous.claude.find((item) => item.id === session.id);
    if (removed) return old?.state === 'waiting';
    return (old?.state === 'waiting') !== (session.state === 'waiting') ||
      (session.state === 'waiting' && (old?.waitingId ?? old?.waitingFor ?? '') !== (session.waitingId ?? session.waitingFor ?? ''));
  }
  if (type === 'lead') {
    const lead = value as AppLead;
    const old = previous.leads?.find((item) => item.id === lead.id);
    return lead.approvals.map((item) => item.id).join() !== (old?.approvals ?? []).map((item) => item.id).join();
  }
  return false;
}

/** How many entries of one lead are kept, streamed or shown, as the daemon does; a panel opened later fetches the rest. */
const LEAD_LOG = 200;
/**
 * The newest entries by their place in the conversation; one sent again replaces its earlier copy. A message still
 * queued or an approval still undecided stays however old it is, as the daemon keeps it.
 */
export function mergeEntries(held: LeadEntry[], incoming: LeadEntry[]) {
  const merged = [...new Map([...held, ...incoming].map((entry) => [entry.seq, entry])).values()].sort((a, b) => a.seq - b.seq);
  let extra = merged.length - LEAD_LOG;
  return merged.filter((entry) => extra <= 0
    || (entry.kind === 'user' && entry.queued) || (entry.kind === 'approval' && !entry.decision)
    || extra-- <= 0);
}

/** One transport, independent of React. Snapshots replace history after a daemon restart. */
export class BoardStore {
  private listeners = new Set<() => void>();
  private cancelNotification?: () => void;
  private snapshot: Snapshot = {
    now: 0,
    jobs: [],
    missions: [],
    claude: [],
    agents: {} as BoardState['agents'],
    roles: {} as BoardState['roles'],
    limits: {},
    events: [],
    connection: 'connecting',
    revision: 0,
    clockSkew: 0,
  };
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.clearNotification();
    };
  };
  private clearNotification() {
    this.cancelNotification?.();
    this.cancelNotification = undefined;
  }
  private notify = () => {
    this.clearNotification();
    this.listeners.forEach((listener) => listener());
  };
  private scheduleNotification = () => {
    const doc = typeof document === 'undefined' ? undefined : document;
    const reschedule = () => {
      this.clearNotification();
      this.scheduleNotification();
    };
    const cancel = doc?.hidden || typeof requestAnimationFrame !== 'function'
      ? (() => {
          const timer = setTimeout(this.notify, 0);
          return () => clearTimeout(timer);
        })()
      : (() => {
          const frame = requestAnimationFrame(this.notify);
          return () => cancelAnimationFrame(frame);
        })();
    doc?.addEventListener('visibilitychange', reschedule);
    this.cancelNotification = () => {
      doc?.removeEventListener('visibilitychange', reschedule);
      cancel();
    };
  };
  private presetRevision = 0;
  getPresetRevision = () => this.presetRevision;
  private budgetRevision = 0;
  getBudgetRevision = () => this.budgetRevision;
  private projectsRevision = 0;
  getProjectsRevision = () => this.projectsRevision;

  private update(patch: Partial<Snapshot>, base: Partial<Snapshot> = this.snapshot) {
    if ('preset' in patch) this.presetRevision++;
    if ('turnTokenBudget' in patch) this.budgetRevision++;
    if ('projects' in patch) this.projectsRevision++;
    this.snapshot = { ...base, ...patch } as Snapshot;
    if (patch.connection !== undefined) this.notify();
    else if (this.listeners.size && !this.cancelNotification) this.scheduleNotification();
  }
  receive(type: string, value: unknown) {
    const current = this.snapshot;
    switch (type) {
      case 'state': {
        const state = value as BoardState;
        // A whole state replaces every daemon field, so one this daemon leaves out does not keep the last connection's value.
        // The optional fields named here count as changed for a save that started before it.
        this.update({
          ...state,
          messages: state.messages ?? [],
          jobs: state.jobs ?? [],
          missions: state.missions ?? [],
          claude: state.claude ?? [],
          agents: state.agents ?? {},
          roles: state.roles ?? {},
          limits: state.limits ?? {},
          events: state.events ?? [],
          preset: state.preset,
          turnTokenBudget: state.turnTokenBudget,
          projects: state.projects,
          connection: 'live',
          leadLog: current.leadLog,
          pickedLead: current.pickedLead,
          revision: current.revision + 1,
          clockSkew: state.now - Date.now(),
        }, {});
        break;
      }
      case 'job':
        this.update({ jobs: replace(current.jobs, value as JobSummary) });
        break;
      case 'mission':
        this.update({ missions: replace(current.missions, value as Mission) });
        break;
      case 'lead':
        this.update({ leads: replace(current.leads ?? [], value as AppLead) });
        break;
      case 'leadEntry': {
        const { id, entry } = value as { id: string; entry: LeadEntry };
        // In order of arrival: an old entry sent again has changed, so it outlasts those that came before it.
        const log = [...(current.leadLog?.[id] ?? []).filter((item) => item.seq !== entry.seq), entry];
        this.update({ leadLog: { ...current.leadLog, [id]: log.slice(-LEAD_LOG) } });
        break;
      }
      case 'leadDefault':
        this.update({ leadDefault: value as BoardState['leadDefault'] });
        break;
      case 'leadHosts':
        this.update({ leadHosts: value as BoardState['leadHosts'] });
        break;
      case 'openedProjects':
        this.update({ openedProjects: value as string[] });
        break;
      case 'pull':
        this.update({ pulls: replace(current.pulls ?? [], value as BoardPull) });
        break;
      case 'peerMessage': {
        const messages = current.messages ?? [];
        this.update({ messages: replace(messages, value as typeof messages[number]).slice(-200) });
        break;
      }
      case 'claude': {
        const { session, removed } = value as { session: ClaudeSession; removed: boolean };
        this.update({
          claude: removed ? current.claude.filter((s) => s.id !== session.id) : replace(current.claude, session),
        });
        break;
      }
      case 'agents':
        this.update({ agents: value as BoardState['agents'] });
        break;
      case 'roles':
        this.update({ roles: value as BoardState['roles'] });
        break;
      case 'roleSettings':
        this.update({ roleSettings: value as BoardState['roleSettings'] });
        break;
      case 'usage':
        this.update({ usage: value as BoardState['usage'] });
        break;
      case 'preset': {
        const { preset, presets } = value as Pick<BoardState, 'preset' | 'presets'>;
        this.update({ preset, presets });
        break;
      }
      case 'modelScores':
        this.update({ modelScores: value as BoardState['modelScores'] });
        break;
      case 'peerRatings':
        this.update({ peerRatings: value as boolean });
        break;
      case 'progressCards':
        this.update({ progressCards: value as boolean });
        break;
      case 'turnTokenBudget':
        this.update({ turnTokenBudget: value as BoardState['turnTokenBudget'] });
        break;
      case 'projects':
        this.update({ projects: value as Record<string, ProjectSettings> });
        break;
      case 'language':
        this.update({ language: (value as Pick<BoardState, 'language'>).language });
        break;
      case 'limits':
        this.update({ limits: { ...current.limits, ...(value as BoardState['limits']) } });
        break;
      case 'event':
        this.update({ events: mergeEvents(current.events, [value as CrewEvent]) });
        break;
    }
  }
  /** A job from an HTTP reply, which the stream may have overtaken while the request was out. */
  receiveReply(job: BoardJob) {
    const held = this.snapshot.jobs.find((item) => item.id === job.id);
    if (!held || job.seq > held.seq) this.receive('job', jobSummary(job));
  }
  /** Likewise for a lead: every change to one moves `activeAt`, and the stream brings each change too. */
  receiveLead({ entries: _, ...lead }: AppLead & { entries?: LeadEntry[] }) {
    const held = this.snapshot.leads?.find((item) => item.id === lead.id);
    if (!held || lead.activeAt > held.activeAt) this.receive('lead', lead);
  }
  /** Drops the streamed entries that a conversation asked for after them has replaced. */
  settleLog(id: string, before: LeadEntry[] = []) {
    const { leadLog } = this.snapshot;
    if (before.length && leadLog?.[id]) this.update({ leadLog: { ...leadLog, [id]: leadLog[id].filter((entry) => !before.includes(entry)) } });
  }
  private leadSave: Promise<unknown> = Promise.resolve();
  private leadPick = 0;
  /**
   * Keeps a pick as the default for every board and app. It shows at once, and one save runs at a time, so that of two
   * quick picks the later one is kept. One that cannot be saved gives way to the default again.
   */
  async pickLead(choice: LeadChoice, save: (choice: LeadChoice) => Promise<LeadChoice>) {
    const pick = ++this.leadPick;
    this.update({ pickedLead: choice });
    // Not a frame later, when a control the pick was dragged to would already have let go of it.
    this.notify();
    const saved = this.leadSave.then(() => save(choice));
    this.leadSave = saved.catch(() => {});
    const settled = () => (pick === this.leadPick ? { pickedLead: undefined } : {});
    try {
      this.update({ leadDefault: await saved, ...settled() });
    } catch (error) {
      this.update(settled());
      throw error;
    }
  }
  private reconnect?: () => void;
  retry = () => this.reconnect?.();
  signOut = () => this.update({ connection: 'unauthorized' });
  connect(read = stream, notifier?: Pick<Notifier, 'update'>) {
    let generation = 0;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      generation++;
      controller?.abort();
      clearTimeout(timer);
    };
    const unsubscribe = onUnauthorized(() => {
      stop();
      this.signOut();
    });
    const open = async () => {
      const current = ++generation;
      const connection = (controller = new AbortController());
      try {
        // The stream opens with the whole state, so each connection replaces what the one before it left.
        await read('/api/stream', (type, data) => {
          if (current !== generation || connection.signal.aborted) return;
          try {
            const previous = this.snapshot;
            const value: unknown = JSON.parse(data);
            this.receive(type, value);
            if (notifier && this.snapshot.connection === 'live' && notificationsChanged(type, value, previous)) {
              notifier.update(this.snapshot, document.hasFocus());
            }
          } catch {
            // A frame that cannot be applied leaves the snapshot unknown: drop this connection, so the next one's
            // whole state replaces it.
            connection.abort();
          }
        }, connection.signal);
      } catch {
        // An outage. A refused credential has already signed the board out and stopped this connection.
      }
      if (current !== generation) return;
      this.update({ connection: 'lost' });
      timer = setTimeout(() => void open(), 3000);
    };
    this.reconnect = () => {
      stop();
      this.update({ connection: 'connecting' });
      void open();
    };
    if (this.snapshot.connection !== 'unauthorized') void open();
    return () => {
      stop();
      unsubscribe();
      this.reconnect = undefined;
    };
  }
}
export const board = new BoardStore();

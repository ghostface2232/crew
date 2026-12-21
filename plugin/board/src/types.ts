import type { JobSummary } from '../../bridge/job-summary.ts';
export type { JobSummary };
import type { Job, CrewEvent } from '../../bridge/jobs.ts';
import type { ClaudeSession } from '../../bridge/claude.ts';
import type { Mission } from '../../bridge/missions.ts';
import type { Config, Preset, PresetName, ProjectSettings, RoleInfo, RoleSettings, Worker, WorkerAgent } from '../../bridge/config.ts';
import type { ModelChoice } from '../../bridge/tiers.ts';
import type { Usage } from '../../bridge/usage.ts';
import type { ModelScore } from '../../bridge/notes.ts';
import type { PullWatch } from '../../bridge/pulls.ts';

/** `outcomeContradiction` is what the daemon observed against a declared "done"; an older daemon sends none. */
export type BoardJob = Omit<Job, 'prompt' | 'instructions' | 'evidence'> & Partial<Pick<Job, 'prompt' | 'instructions'>> & {
  outcomeContradiction?: string;
  /** Each file with the seal its address needs; see evidenceSeal in the bridge. */
  evidence?: (NonNullable<Job['evidence']>[number] & { sig?: string })[];
};
export type { CrewEvent, ClaudeSession, Mission, WorkerAgent, Usage, Preset, PresetName, ModelScore, ProjectSettings };
export type Roles = Config['roles'];
/** An older daemon sends no models; the settings then take a typed model and effort. */
export type Agents = Record<WorkerAgent, Worker & { enabled: boolean; models?: ModelChoice[] }>;
export type BoardPull = Omit<PullWatch, 'news' | 'newsSeq' | 'reviews'>;
/** A lead the daemon runs, started from the composer (docs/app-leads.md). */
export interface AppLead {
  id: string;
  requestId: string;
  project: string;
  root: string;
  host: LeadHost;
  /** As the user chose; absent means the host's own default. */
  model?: string;
  effort?: string;
  /** As the host reports. */
  resolvedModel?: string;
  resolvedEffort?: string;
  session: string | null;
  title: string;
  state: 'starting' | 'working' | 'waiting' | 'idle' | 'stopped' | 'failed';
  phase: string;
  latest: string;
  error?: string;
  approvals: LeadApproval[];
  startedAt: number;
  activeAt: number;
  turns: number;
}
export type LeadHost = 'codex' | 'claude';
export interface LeadApproval { id: string; tool: string; detail: string; reason?: string; at: number; canAllowForLead: boolean }
export type LeadEntry = { seq: number; at: number } & (
  | { kind: 'user'; text: string; images?: number; queued?: boolean }
  | { kind: 'lead'; text: string }
  | { kind: 'crew'; text: string; jobs: string[] }
  | { kind: 'approval'; approvalId: string; tool: string; detail: string; decision?: 'approved' | 'denied' | 'allowed' | 'expired' }
  | { kind: 'error'; text: string }
);
export interface LeadChoice { host: LeadHost; model?: string; effort?: string }
export interface BoardState {
  now: number;
  messages?: { id: string; from: string; to: string; projects: string[]; text: string; at: number; workerDelivery?: 'sending' | 'accepted' | 'failed' }[];
  jobs: JobSummary[];
  /** Absent, with the three after it, from a daemon that cannot start leads. */
  leads?: AppLead[];
  /** Null until the user has chosen. */
  leadDefault?: LeadChoice | null;
  leadHosts?: Record<LeadHost, { available: boolean; models: ModelChoice[]; defaultModel?: string; defaultEffort?: string }>;
  /** Folders added with Open Folder, which may have no work yet. */
  openedProjects?: string[];
  missions: Mission[];
  pulls?: BoardPull[];
  claude: ClaudeSession[];
  agents: Agents;
  roles: Roles;
  /** The roles as the user wrote them, and what each role is; absent from a daemon that predates the role registry. */
  roleSettings?: RoleSettings;
  roleInfo?: RoleInfo[];
  /** A window's `minutes` is null when Codex does not say how long it is. */
  limits: { codex?: { windows?: { usedPercent: number; minutes: number | null }[] } | null };
  events: CrewEvent[];
  /** Absent from a daemon that predates AgentGauge support. */
  usage?: Usage;
  /** The preset in effect, or null when none is set. */
  preset?: PresetName | null;
  presets?: Record<PresetName, Preset>;
  /** Whether the lead and the workers rate each other's work; absent from a daemon that predates peer ratings. */
  peerRatings?: boolean;
  /** Whether a lead's chat shows mission progress as a card; absent from a daemon that predates the setting. */
  progressCards?: boolean;
  /** The interface language, or null to follow the browser; absent from a daemon that predates the setting. */
  language?: Config['language'];
  /** Each model's score from its review notes; absent from a daemon that predates model notes. */
  modelScores?: ModelScore[];
  /** Each project's switches by its canonical path; absent from a daemon that predates them. */
  projects?: Record<string, ProjectSettings>;
  /** The user's cap on a worker turn's tokens, or null to set it by difficulty; absent from a daemon that predates it. */
  turnTokenBudget?: Config['turnTokenBudget'];
}
/** GET /api/issues: open issues of a project's repository that are the user's to start, mine first. */
export interface IssueList {
  project: string;
  repo: string | null;
  issues: { number: number; title: string; url: string; assignees: string[]; labels: string[]; updatedAt: string }[];
  checkedAt: number | null;
  error?: string;
}
export type Connection = 'connecting' | 'live' | 'lost' | 'unauthorized';
export interface Snapshot extends BoardState {
  /** Entries the stream sent since it connected, by lead; an open panel lays them over what it fetched. */
  leadLog?: Record<string, LeadEntry[]>;
  /** A lead picked here and not yet saved as the default. */
  pickedLead?: LeadChoice;
  connection: Connection;
  revision: number;
  clockSkew: number;
}

/** Where the desktop app's updater stands, as its window sees it. */
export interface AppUpdate {
  /** The running app's version. */
  current: string;
  /**
   * `unsupported` outside an installed copy. `idle` is up to date or not yet checked; `available` waits for the user to
   * be away before downloading; `ready` holds a verified installer that runs when the user chooses.
   */
  state: 'unsupported' | 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing';
  /** The release on offer, from `available` on. */
  latest?: string;
  /** Its release page. */
  page?: string;
  /** Download progress from 0 to 1. */
  progress?: number;
  /** When the last check finished, in epoch milliseconds. */
  checkedAt?: number;
  /** Why the last check, download or install failed. */
  error?: string;
  /** Why the install Crew restarted for did not go through, until the user has seen it in Settings. */
  installError?: string;
  /**
   * While installing: the running jobs the install waits for, 0 while it waits on a daemon that has not answered.
   * The install can be called off while this is set; it is absent once the daemon is being stopped.
   */
  waiting?: number;
}
/** What the desktop app's preload script gives the board; absent in a browser. */
export interface DesktopBridge {
  update: {
    state(): Promise<AppUpdate>;
    /** Checks now and, when a release is on offer, downloads it at once. */
    check(): Promise<void>;
    install(): Promise<void>;
    /** Stops an install that is still waiting for jobs. */
    cancel(): Promise<void>;
    /** Clears `installError` once Settings has shown it. Absent in an app older than this board. */
    seen?(): Promise<void>;
    subscribe(listener: (update: AppUpdate) => void): () => void;
  };
  /** The first-run guide, owed only on a first install. Absent in an app older than this board. */
  welcome?: {
    pending(): Promise<boolean>;
    done(): Promise<void>;
  };
  /** Opening the app in the tray at sign-in. Absent in an app older than this board. */
  login?: {
    /** Whether Windows will open Crew at sign-in; null where this copy cannot (not the installed app). */
    state(): Promise<boolean | null>;
    /** Turns it on or off, and answers what Windows then says. */
    set(open: boolean): Promise<boolean>;
  };
  /** Asks for a folder and adds it as a project; null when the user cancels. Absent in an app older than this board. */
  openProject?(): Promise<string | null>;
}

/** What Crew needs and whether each is in place (`GET /api/setup`). The plugins, `crew` command and Codex hooks can be installed here, and Crew's Codex hooks trusted. */
export interface SetupState {
  items: { id: string; label: string; ok: boolean; detail: string; summary?: string; repairable?: boolean; trustable?: boolean }[];
  /** A desktop app's built copy, which registers its own plugin. */
  packaged: boolean;
  registering: boolean;
  registration?: { ok: boolean; detail: string };
}

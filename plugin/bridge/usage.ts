import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LEAD, roleInfo, WORKERS, workersFor } from './config.ts';
import type { Config, Role, WorkerAgent } from './config.ts';
import type { Agent } from './jobs.ts';
import { clip } from './text.ts';

/**
 * Usage as measured by AgentGauge, and the routing it implies (research/agentgauge-integration.md; current behavior in docs/usage-and-presets.md).
 * Crew only reads AgentGauge's cache and history files; it never polls a provider itself.
 */

export type UsageStatus = 'ok' | 'tight' | 'exhausted' | 'stale' | 'unknown';

export interface UsageWindow {
  /** Stable within a provider, e.g. "fiveHour", "weekly", "claude-weekly-scoped-fable". */
  key: string;
  kind: string;
  /** Model or family the window is scoped to; null for the account-wide window. */
  group: string | null;
  /** 0 to 1. */
  usedRatio: number;
  /** Epoch ms, or null when the provider reports none. */
  resetTime: number | null;
  durationSec: number | null;
  /** Epoch ms at which the window runs out at the recent pace, when that is before the reset. */
  projectedExhaustion: number | null;
  status: UsageStatus;
}

export interface ProviderUsage {
  agent: Agent;
  plan: string | null;
  /** Epoch ms of AgentGauge's reading; null when there is none. */
  capturedAt: number | null;
  /** The tightest applicable window decides this: account-wide, or the configured model family. */
  status: UsageStatus;
  /** One short sentence saying why, shown as a tooltip and returned to the lead. */
  reason: string;
  windows: UsageWindow[];
  /** Window keys used for status and reset advice; absent on older readings. */
  decidingKeys?: string[];
}

export interface Usage {
  generatedAt: number;
  /** "none" when AgentGauge's files are absent or unreadable; every provider is then "unknown". */
  source: 'agentgauge' | 'none';
  providers: ProviderUsage[];
}

/** What the lead is about to hand out. "lead" asks whether the lead itself should keep going. */
export type RouteKind = Role | 'lead';

export interface RouteDecision {
  kind: RouteKind;
  /** Who should do it. The leading agent means the lead does the work itself. */
  assignee: Agent;
  reason: string;
  /** Who to turn to next if the assignee fails. */
  fallback: Agent[];
  /** The work goes ahead without its usual cross-check, and the result should say so. */
  degraded: boolean;
  /** Epoch ms after which deferred work should be tried again; null when nothing is deferred. */
  deferUntil: number | null;
  /** For a role: every holder the user gave it, default first, with its usage, so the lead can pick one for the job. */
  holders?: { agent: Agent; status: UsageStatus }[];
}

// --- Reading AgentGauge ----------------------------------------------------


const AGENTS: Agent[] = ['claude', 'codex', 'antigravity'];
/** AgentGauge stretches its polling to 30 minutes when the user is away; a reading older than this is not acted on. */
export const STALE_MS = 45 * 60_000;
/**
 * Tight at 15% left, and ok again only at 30%, so routing does not flap. Judged by what is left, not by the
 * projection: the recent pace was found to misjudge how fast a window is actually used.
 */
const TIGHT_REMAINING = 0.15;
const OK_REMAINING = 0.3;
const PROJECTION_SPAN_MS = 90 * 60_000;
const MIN_SPAN_MS = 30 * 60_000;
const CYCLE_SLACK_MS = 5 * 60_000;
/** A reported limit stands until AgentGauge reads the agent again and finds room, or this long at most. */
const REPORT_MS = 5 * 60 * 60_000;

/** Where AgentGauge keeps its files on this platform; null where this version cannot read them. */
export function agentGaugeDir(): string | null {
  if (process.env.CREW_AGENTGAUGE_DIR) return process.env.CREW_AGENTGAUGE_DIR;
  // Gauge is the Windows build of AgentGauge, with its files under roaming app data.
  if (process.platform === 'win32') return process.env.APPDATA ? path.join(process.env.APPDATA, 'Gauge') : null;
  return process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'AgentGauge') : null;
}

export interface Sample {
  at: number;
  usedRatio: number;
  resetTime: number | null;
}

/**
 * When the window runs out at the pace of the samples, by a least-squares fit, or null when it does not
 * before `resetTime`. `enough` is false when the samples cannot support a projection at all: fewer than
 * three, or spanning under 30 minutes. Samples from before the window last reset are ignored.
 */
export function projectExhaustion(samples: Sample[], resetTime: number | null): { enough: boolean; at: number | null } {
  // A provider's reset time wobbles by seconds between readings of one cycle; a new cycle moves it by hours.
  const sameCycle = (s: Sample) => (s.resetTime === null || resetTime === null ? s.resetTime === resetTime : Math.abs(s.resetTime - resetTime) <= CYCLE_SLACK_MS);
  const cycle = samples.filter(sameCycle).sort((a, b) => a.at - b.at);
  if (cycle.length < 3 || cycle[cycle.length - 1].at - cycle[0].at < MIN_SPAN_MS) return { enough: false, at: null };
  const meanT = cycle.reduce((sum, s) => sum + s.at, 0) / cycle.length;
  const meanU = cycle.reduce((sum, s) => sum + s.usedRatio, 0) / cycle.length;
  const slope = cycle.reduce((sum, s) => sum + (s.at - meanT) * (s.usedRatio - meanU), 0) / cycle.reduce((sum, s) => sum + (s.at - meanT) ** 2, 0);
  if (!(slope > 0) || resetTime === null) return { enough: true, at: null };
  const at = meanT + (1 - meanU) / slope;
  return { enough: true, at: at < resetTime ? Math.round(at) : null };
}

interface RawWindow extends Omit<UsageWindow, 'projectedExhaustion' | 'status'> {}
export interface RawProvider {
  agent: Agent;
  plan: string | null;
  capturedAt: number | null;
  windows: RawWindow[];
}

const time = (value: unknown): number | null => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** The macOS cache (version 1) or Windows Gauge cache (version 4). Other shapes yield null: unknown, never a guess. */
export function parseCache(text: string): RawProvider[] | null {
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (doc?.Version === 4 && Array.isArray(doc.Tools)) {
    const providers: RawProvider[] = [];
    for (const tool of doc.Tools) {
      const agent = typeof tool?.ToolName === 'string' ? tool.ToolName.toLowerCase() : null;
      if (!AGENTS.includes(agent) || !Array.isArray(tool.Windows) || tool.IsSignedOut === true) continue;
      providers.push({
        agent,
        plan: typeof tool.Plan === 'string' ? tool.Plan : null,
        capturedAt: time(tool.CapturedAt),
        windows: tool.Windows
          .filter((w: any) => typeof w?.Type === 'string' && Number.isFinite(w.UsedRatio))
          .map((w: any) => ({
            key: typeof w.Id === 'string' ? w.Id : w.Type,
            kind: w.Type.charAt(0).toLowerCase() + w.Type.slice(1),
            group: typeof w.GroupLabel === 'string' ? w.GroupLabel : null,
            usedRatio: Math.min(Math.max(w.UsedRatio, 0), 1),
            resetTime: time(w.ResetTime),
            durationSec: Number.isFinite(w.DurationSeconds) ? w.DurationSeconds : null,
          })),
      });
    }
    return providers;
  }
  if (doc?.version !== 1 || !Array.isArray(doc.snapshots)) return null;
  const providers: RawProvider[] = [];
  for (const snapshot of doc.snapshots) {
    if (!AGENTS.includes(snapshot?.tool) || !Array.isArray(snapshot.windows)) continue;
    providers.push({
      agent: snapshot.tool,
      plan: typeof snapshot.plan === 'string' ? snapshot.plan : null,
      capturedAt: time(snapshot.capturedAt),
      windows: snapshot.windows
        .filter((w: any) => typeof w?.type === 'string' && Number.isFinite(w.usedRatio))
        .map((w: any) => ({
          key: typeof w.providerID === 'string' ? w.providerID : w.type,
          kind: w.type,
          group: typeof w.groupLabel === 'string' ? w.groupLabel : null,
          usedRatio: Math.min(Math.max(w.usedRatio, 0), 1),
          resetTime: time(w.resetTime),
          durationSec: Number.isFinite(w.duration) ? w.duration : null,
        })),
    });
  }
  return providers;
}

const SEVERITY: Record<UsageStatus, number> = { unknown: 0, stale: 0, ok: 1, tight: 2, exhausted: 3 };
const worst = (statuses: UsageStatus[]): UsageStatus => statuses.reduce((a, b) => (SEVERITY[b] > SEVERITY[a] ? b : a), 'ok' as UsageStatus);
const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;
const windowName = (w: Pick<UsageWindow, 'kind' | 'group'>) =>
  `${w.group ? `${w.group} ` : ''}${({ fiveHour: '5-hour', weekly: 'weekly', billingCycle: 'billing-cycle' } as Record<string, string>)[w.kind] ?? w.kind} window`;

/** Match the complete family name, not just a shared vendor word; slash-separated labels name alternatives. */
function applicable<T extends Pick<UsageWindow, 'group'>>(windows: T[], model?: string, includeFamilies = false): T[] {
  const wide = windows.filter((w) => w.group === null);
  const words = model?.toLowerCase().split(/[^a-z0-9]+/);
  // Without a known model, no family is known to apply; an unused family must not exhaust the account.
  if (wide.length && (!includeFamilies || !words)) return wide;
  const scoped = windows.filter((w) => w.group !== null);
  const matches = words ? scoped.filter((w) => w.group!.toLowerCase().split('/').some((family) => {
    const familyWords = family.split(/[^a-z0-9]+/).filter(Boolean);
    return familyWords.length > 0 && familyWords.every((word) => words.includes(word));
  })) : [];
  // Antigravity can exhaust a family while the account-wide window still has room.
  return [...wide, ...(matches.length ? matches : scoped)];
}

export type SampleReader = (agent: Agent, key: string, since: number) => Sample[];

/**
 * Turns AgentGauge's files into classified usage. It holds what classification needs between readings:
 * the previous status of each window for the hysteresis, and limits reported by failed jobs.
 */
export class UsageTracker {
  private previous = new Map<string, UsageStatus>();
  private reported = new Map<Agent, { at: number; detail: string }>();
  /** The model each agent's jobs run on, where the user configured one; it picks the windows that apply. */
  models: Partial<Record<Agent, string>> = {};

  /** A job failed on this agent's usage limit; it is exhausted now, whatever the last reading says. */
  reportLimit(agent: Agent, detail: string, at: number): void {
    this.reported.set(agent, { at, detail });
  }

  classify(raw: RawProvider[] | null, samples: SampleReader, now: number): Usage {
    const providers = AGENTS.map((agent) => this.provider(agent, raw?.find((p) => p.agent === agent), samples, now));
    return { generatedAt: now, source: raw ? 'agentgauge' : 'none', providers };
  }

  private provider(agent: Agent, raw: RawProvider | undefined, samples: SampleReader, now: number): ProviderUsage {
    const report = this.reported.get(agent);
    // A reading taken after the report that shows room means the limit has lifted.
    // An empty reading shows nothing, so it lifts nothing.
    const room = applicable(raw?.windows ?? [], this.models[agent], agent === 'antigravity');
    const lifted = report && (now - report.at > REPORT_MS || Boolean(raw?.capturedAt && raw.capturedAt > report.at && room.length && room.every((w) => w.usedRatio < 0.999)));
    if (lifted) this.reported.delete(agent);
    const limited = report && !lifted ? report : null;

    const windows: UsageWindow[] = (raw?.windows ?? []).map((w) => {
      const projection = projectExhaustion(samples(agent, w.key, now - PROJECTION_SPAN_MS), w.resetTime);
      const id = `${agent}:${w.key}`;
      let status: UsageStatus;
      // The projection is shown on the boards, but the status follows what is left.
      if (w.usedRatio >= 0.999) status = 'exhausted';
      else {
        // Rounded so 85% used counts as 15% left: 1 - 0.85 is 0.15000000000000002 in floating point.
        const remaining = Math.round((1 - w.usedRatio) * 1e6) / 1e6;
        status = remaining <= TIGHT_REMAINING ? 'tight' : remaining >= OK_REMAINING ? 'ok' : this.previous.get(id) === 'tight' ? 'tight' : 'ok';
      }
      this.previous.set(id, status);
      return { ...w, projectedExhaustion: projection.at, status };
    });

    const deciding = applicable(windows, this.models[agent], agent === 'antigravity');
    const base = { decidingKeys: deciding.map((w) => w.key), agent, plan: raw?.plan ?? null, capturedAt: raw?.capturedAt ?? null, windows };
    if (limited) return { ...base, status: 'exhausted', reason: `A job hit the usage limit: ${clip(limited.detail.split('\n')[0], 160)}` };
    if (!raw || raw.capturedAt === null) return { ...base, status: 'unknown', reason: 'AgentGauge has no reading for this agent.' };
    if (now - raw.capturedAt > STALE_MS) return { ...base, status: 'stale', reason: `AgentGauge's last reading is ${Math.round((now - raw.capturedAt) / 60_000)} minutes old.` };
    if (!windows.length) return { ...base, status: 'unknown', reason: 'AgentGauge reported no usage windows for this agent.' };

    const status = worst(deciding.map((w) => w.status));
    const tightest = deciding.filter((w) => w.status === status).sort((a, b) => b.usedRatio - a.usedRatio)[0];
    const reason = status === 'ok'
      ? `${percent(tightest.usedRatio)} of the ${windowName(tightest)} used.`
      : status === 'exhausted'
        ? `The ${windowName(tightest)} is used up.`
        : `${percent(1 - tightest.usedRatio)} of the ${windowName(tightest)} is left.`;
    return { ...base, status, reason };
  }
}

/** Reads the history database read-only. Returns no samples when it is absent or cannot be opened. */
export async function openHistory(dir: string): Promise<{ read: SampleReader; close(): void } | null> {
  const file = path.join(dir, 'usage-history.db');
  if (!fs.existsSync(file)) return null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    // Windows Gauge writes PascalCase tool names and Type-named keys; agent supplements use macOS casing.
    const query = db.prepare('SELECT captured_at AS at, used_ratio AS usedRatio, reset_time AS resetTime FROM samples WHERE tool = ? COLLATE NOCASE AND window_key = ? COLLATE NOCASE AND captured_at >= ? ORDER BY captured_at');
    return {
      read: (agent, key, since) => {
        try {
          return (query.all(agent, key, since) as any[]).map((row) => ({ at: Number(row.at), usedRatio: Number(row.usedRatio), resetTime: row.resetTime === null ? null : Number(row.resetTime) }));
        } catch {
          return [];
        }
      },
      close: () => db.close(),
    };
  } catch {
    return null;
  }
}

/** Keeps the latest classified usage, re-read when AgentGauge writes its cache and re-judged as time passes. */
export class UsageMonitor {
  private tracker = new UsageTracker();
  private history: Awaited<ReturnType<typeof openHistory>> = null;
  private latest: Usage;
  private dir: string | null;
  private onChange: (usage: Usage) => void;
  private timer: NodeJS.Timeout | null = null;
  private live = new Map<Agent, RawProvider>();

  constructor(dir: string | null, onChange: (usage: Usage) => void) {
    this.dir = dir;
    this.onChange = onChange;
    this.latest = this.tracker.classify(null, () => [], Date.now());
  }

  async start(): Promise<void> {
    // Statuses change with the clock alone: a reading goes stale, a reported limit lapses. That holds
    // without AgentGauge too, for what the agents report of themselves.
    this.timer = setInterval(() => this.refresh(), 60_000);
    this.timer.unref();
    if (!this.dir) return;
    this.history = await openHistory(this.dir);
    this.refresh();
    fs.watchFile(path.join(this.dir, 'usage-cache.json'), { interval: 5000 }, () => this.refresh());
  }

  /** Tells the classifier which model each agent runs, from the user's config. */
  setModels(models: Partial<Record<Agent, string>>): void {
    this.tracker.models = models;
    this.refresh();
  }

  current(): Usage {
    return this.latest;
  }

  reportLimit(agent: Agent, detail: string): void {
    this.tracker.reportLimit(agent, detail, Date.now());
    this.refresh();
  }

  /**
   * A reading an agent gave of itself while working, such as Codex's rate limits. It stands in for
   * AgentGauge's when it is the newer of the two, which it is while the user is away and AgentGauge polls slowly.
   */
  supplement(provider: RawProvider): void {
    this.live.set(provider.agent, provider);
    this.refresh();
  }

  refresh(): void {
    let raw: ReturnType<typeof parseCache> = null;
    if (this.dir) {
      try {
        raw = parseCache(fs.readFileSync(path.join(this.dir, 'usage-cache.json'), 'utf8'));
      } catch {
        raw = null;
      }
    }
    if (this.live.size) {
      const merged = new Map((raw ?? []).map((p) => [p.agent, p]));
      for (const [agent, own] of this.live) if ((own.capturedAt ?? 0) > (merged.get(agent)?.capturedAt ?? 0)) merged.set(agent, own);
      raw = [...merged.values()];
    }
    const next = this.tracker.classify(raw, this.history?.read ?? (() => []), Date.now());
    const same = JSON.stringify({ ...next, generatedAt: 0 }) === JSON.stringify({ ...this.latest, generatedAt: 0 });
    this.latest = next;
    if (!same) this.onChange(next);
  }

  stop(): void {
    if (this.dir) fs.unwatchFile(path.join(this.dir, 'usage-cache.json'));
    if (this.timer) clearInterval(this.timer);
    this.history?.close();
  }
}

// --- Routing ---------------------------------------------------------------

const name = (agent: Agent) => (agent === 'claude' ? 'Claude' : WORKERS[agent].name);

function routingReading(provider: ProviderUsage, now: number) {
  const windows = provider.windows.filter((w) => !provider.decidingKeys || provider.decidingKeys.includes(w.key));
  const limiting = windows.filter((w) => w.status === provider.status);
  const fresh = provider.capturedAt !== null && now - provider.capturedAt <= STALE_MS &&
    provider.status !== 'stale' && provider.status !== 'unknown';
  const soon = limiting.filter((w) => fresh && w.status === 'tight' && w.resetTime !== null && w.resetTime > now &&
    w.resetTime - now <= Math.max(15 * 60_000, 0.1 * (w.durationSec ?? 0) * 1000));
  const blocking = limiting.filter((w) => !soon.includes(w));
  const times = blocking.flatMap((w) => w.resetTime === null ? [] : [w.resetTime]);
  const reset = times.length ? Math.max(...times) : null;
  const status = soon.length && !blocking.length ? 'ok' : provider.status;
  let reason = provider.reason;
  if (soon.length && blocking.length) {
    const tightest = blocking.reduce((a, b) => a.usedRatio >= b.usedRatio ? a : b);
    reason = `${percent(1 - tightest.usedRatio)} of the ${windowName(tightest)} is left.`;
  }
  const longest = Math.max(...windows.map((w) => w.durationSec ?? 0));
  const belowLine = fresh && longest > 0 && windows.some((w) =>
    w.durationSec === longest && w.resetTime !== null && w.usedRatio > 1 - 0.5 * (w.resetTime - now) / (longest * 1000));
  // Every exhausted window must have a future reset before a cross-check can be promised for that time.
  const canWait = fresh && status === 'exhausted' && times.length === blocking.length && times.every((t) => t > now);
  return {
    status, reason, reset, belowLine,
    soon: soon.map((w) => `${name(provider.agent)}'s ${windowName(w)} resets soon at ${new Date(w.resetTime!).toISOString()}.`).join(' '),
    wait: canWait && reset !== null && reset - now <= 30 * 60_000 ? reset : null,
  };
}

/**
 * Who should take a piece of work, from the role table and current usage (research/agentgauge-integration.md section 8.2; current rules in docs/usage-and-presets.md).
 * It only ever answers with the role's holder or the lead: it never gives an agent a role the user
 * did not assign. A stale or unknown reading changes nothing, so the default roles are followed.
 */
export function route(kind: RouteKind, usage: Usage, roles: Config['roles'], disabled: WorkerAgent[] = [], lead: Agent = LEAD): RouteDecision {
  // The agent leading this session. A role it holds is its own work, and it as an assignee or fallback means the lead;
  // every other agent, Claude too under a Codex lead, is a worker judged by its own usage.
  const you = lead;
  const of = (agent: Agent) => usage.providers.find((p) => p.agent === agent);
  const now = Date.now();
  const readings = new Map(usage.providers.map((p) => [p.agent, routingReading(p, now)]));
  const label = name;
  const status = (agent: Agent): UsageStatus => readings.get(agent)?.status ?? 'unknown';
  const short = (agent: Agent) => status(agent) === 'tight' || status(agent) === 'exhausted';
  const resets = (agent: Agent) => readings.get(agent)?.reset ?? null;
  const withResets = (reason: string, agents: Agent[]) =>
    [reason, ...[...new Set(agents)].map((agent) => readings.get(agent)?.soon)].filter(Boolean).join(' ');
  const plain = (assignee: Agent, reason: string, fallback: Agent[] = []): RouteDecision => ({ kind, assignee, reason, fallback, degraded: false, deferUntil: null });
  const why = (agent: Agent) => `${label(agent)} is ${status(agent)}: ${readings.get(agent)?.reason ?? 'no reading.'}`;
  /** Said when the holder keeps the work: with no usable reading, that is the assignment and not a finding. */
  const keeps = (agent: Agent) => (status(agent) === 'ok' ? `${label(agent)} holds the role and has room.` : `${label(agent)} holds the role. Its usage is not known (${of(agent)?.reason ?? 'no reading.'}), so the assignment is followed.`);

  if (kind === 'lead') {
    // The engineer is the first worker holding implementation: the lead's own agent may hold it too, and cannot hand work to itself.
    const engineer = workersFor('delegate', roles.delegate, disabled, you)[0];
    if (status(you) === 'exhausted') {
      // Antigravity holding implementation does not count: only the other agent that can lead carries the work on.
      const engineerHasRoom = (engineer === 'codex' || engineer === LEAD) && status(engineer) === 'ok';
      const reason = `${why(you)} ${engineerHasRoom ? `Finish the step you are on, tell the user that ${label(you)} is out of usage and when it resets, and say what is left.` : 'No other agent can lead; stop and tell the user.'}`;
      return { kind, assignee: you, reason: withResets(reason, engineerHasRoom ? [engineer] : []), fallback: [], degraded: true, deferUntil: resets(you) };
    }
    if (status(you) === 'tight') {
      if (!engineer) return plain(you, `${why(you)} Keep to planning and merge decisions, and give more implementation to subagents.`);
      return plain(you, withResets(`${why(you)} Keep to planning and merge decisions, and hand more implementation to ${label(engineer)}.`, [engineer]), short(engineer) ? [] : [engineer]);
    }
    const reason = status(you) === 'ok' ? `${label(you)} has room; lead as usual.` : `${label(you)}'s usage is not known (${of(you)?.reason ?? 'no reading.'}); lead as usual.`;
    return plain(you, withResets(reason, [you]));
  }

  // The role's preferred worker first, the lead last.
  const holders = [...workersFor(kind, roles[kind], [], you), ...roles[kind].agents.filter((agent) => agent === you || (agent !== LEAD && roleInfo(kind).unable?.includes(agent)))];
  const listed = holders.map((agent) => ({ agent, status: status(agent) }));
  // A holder that cannot do this kind of work is never suggested: a disabled agent, or one that cannot run the app for verify.
  // Exclude the lead from worker selection so cross-checks stay independent.
  const usable: Agent[] = workersFor(kind, roles[kind], disabled, you);
  if (!usable.length && roles[kind].agents.includes(you)) usable.push(you);
  const able = (agent: Agent) => usable.includes(agent);
  // Preserve the slots of holders with no reading, and compare only holders with the same usable status.
  for (const tier of ['ok', 'tight'] as const) {
    const slots = usable.flatMap((agent, i) => status(agent) === tier ? [i] : []);
    const ranked = slots.map((i) => usable[i]).sort((a, b) => Number(readings.get(a)!.belowLine) - Number(readings.get(b)!.belowLine));
    slots.forEach((slot, i) => { usable[slot] = ranked[i]; });
  }
  if ((kind === 'delegate' || kind === 'refactor' || kind === 'release' || kind === 'fix') && roles[kind].agents.includes(you)) {
    const spare = usable.filter((agent) => agent !== you && status(agent) !== 'exhausted');
    const roomy = spare.find((agent) => !short(agent));
    // A handed-off piece keeps the lead and the other workers as alternatives.
    const handTo = (agent: Agent, what: string) =>
      ({ ...plain(agent, withResets(`${why(you)} Hand ${what} to ${label(agent)}.`, [you, agent]), [you, ...spare.filter((other) => other !== agent)]), holders: listed });
    if (short(you) && roomy) return handTo(roomy, kind === 'fix' ? 'the fix' : 'this piece');
    // An exhausted lead hands the piece over even to a tight worker.
    if (status(you) === 'exhausted' && spare.length) return handTo(spare[0], kind === 'fix' ? 'the fix' : 'this piece');
    if (kind === 'fix') {
      const share = spare.length ? `Decide whether to fix it yourself or share it with ${spare.map(label).join(' or ')}; when there is a lot to fix, consider sharing it first.` : 'Fix the findings yourself.';
      return { ...plain(you, withResets(share, [you, ...spare]), spare), holders: listed };
    }
    if (spare.length) {
      const own = kind === 'release' ? 'prepare it yourself (publishing or deploying nothing)' : 'do it yourself';
      // Note tight workers, and advise keeping a cross-reviewer's remaining usage for review.
      const tight = spare.filter(short);
      const notes = tight.map((agent) => `${why(agent)}${roles.review.agents.includes(agent) ? ` Keep what ${label(agent)} has left for the cross-review.` : ''}`);
      const reason = withResets([`For each piece, choose whether to hand it to ${spare.map(label).join(' or ')}, ${own}, or use a subagent.`, ...notes].join(' '), [you, ...spare]);
      return { ...plain(you, reason, spare), holders: listed };
    }
  }
  if (!usable.length) {
    const who = holders.map(name).join(' and ');
    return { kind, assignee: you, reason: `${who} cannot take ${kind} work now (disabled, or unable to run the app). Do it yourself, and say that the cross-check was skipped.`, fallback: [], degraded: true, deferUntil: null, holders: listed };
  }
  const crossCheck = kind === 'review' || kind === 'verify' || kind === 'debate';
  // A tight holder comes before an exhausted one, so a holder with usage left is judged by its own policy.
  const holder = usable.find((agent) => !short(agent))
    ?? usable.find((agent) => status(agent) !== 'exhausted')
    ?? usable[0];
  const moved = holder === holders[0] ? '' : !able(holders[0]) ? `${label(holders[0])} cannot take ${kind} work now. `
    : readings.get(holders[0])?.belowLine && status(holders[0]) === status(holder)
      ? `${label(holders[0])} has less than half the even-spend quota left in its longest window. ` : `${why(holders[0])} `;
  const decision = decide(holder);
  const others = usable.filter((agent) => agent !== decision.assignee && status(agent) !== 'exhausted');
  return { ...decision, reason: withResets(moved + decision.reason, [holders[0], holder, decision.assignee]), fallback: [...new Set([...decision.fallback, ...others])], holders: listed };

  function decide(holder: Agent): RouteDecision {
  const wait = readings.get(holder)?.wait;
  if (wait != null && crossCheck) {
    return { kind, assignee: holder, reason: `${why(holder)} Run the ${kind} after the reset at ${new Date(wait).toISOString()} to keep the cross-check.`, fallback: [], degraded: false, deferUntil: wait };
  }
  if (holder === you) return plain(you, `${label(you)} holds the role: do the work yourself, or in a subagent.`);
  // Each role names its policy, so a new role never falls through to another's.
  const policy: Record<Role, 'build' | 'review' | 'debate' | 'polish'> = { delegate: 'build', refactor: 'build', release: 'build', fix: 'build', review: 'review', verify: 'review', debate: 'debate', polish: 'polish' };
  switch (policy[kind as Role]) {
    case 'build': {
      // The lead taking over keeps the role's scope: release work stays preparation.
      const yourself = kind === 'release' ? 'Prepare the release yourself, and publish or deploy nothing.' : kind === 'fix' ? 'Fix the findings yourself.' : 'Do this piece yourself, in a subagent if it is large.';
      if (status(holder) === 'exhausted') return plain(you, `${why(holder)} ${yourself}`);
      if (status(holder) === 'tight' && !short(you)) {
        return plain(you, `${why(holder)} Take this work yourself or in subagents${roles.review.agents.includes(holder) ? `, and keep what ${label(holder)} has left for the cross-review` : ''}.`, [holder]);
      }
      if (short(holder)) return plain(holder, `${why(holder)} ${label(you)} is short too, so the assignment is followed.`, [you]);
      return plain(holder, short(you) ? `${why(you)} Hand ${label(holder)} as much of this work as separates cleanly.` : keeps(holder), [you]);
    }
    case 'review': {
      if (status(holder) === 'exhausted') {
        const instead = kind === 'verify' ? 'Run the app in your own self-review instead' : 'Run the self-review a second time with the review focus';
        return { kind, assignee: you, reason: `${why(holder)} ${instead}, and say that the cross-review was skipped.`, fallback: [], degraded: true, deferUntil: resets(holder) };
      }
      return plain(holder, status(holder) === 'tight' ? `${why(holder)} The cross-review still goes to it; keep it to one round.` : keeps(holder), [you]);
    }
    case 'debate': {
      // Deciding alone loses the independent challenge a debate is for, so it is degraded rather than reassigned.
      if (status(holder) === 'exhausted') {
        return { kind, assignee: you, reason: `${why(holder)} Decide yourself, and say that the debate was skipped.`, fallback: [], degraded: true, deferUntil: resets(holder) };
      }
      return plain(holder, status(holder) === 'tight' ? `${why(holder)} Keep the debate to one or two rounds.` : keeps(holder), [you]);
    }
    case 'polish':
      // Polish is not a merge gate, so it can wait for the reset.
      if (short(holder)) {
        return { kind, assignee: holder, reason: `${why(holder)} Polish can wait until its usage resets; make an urgent wording fix yourself.`, fallback: [you], degraded: false, deferUntil: resets(holder) };
      }
      return plain(holder, keeps(holder));
    }
  }
}

/** One line per agent, for the lead's status output. */
export function describeUsage(usage: Usage): string[] {
  if (usage.source === 'none') return [];
  return usage.providers.map((p) => {
    const wide = p.windows.filter((w) => w.group === null);
    const shown = (wide.length ? wide : p.windows).map((w) => `${percent(w.usedRatio)} of the ${windowName(w)} used`).join(', ');
    return `${name(p.agent)}: ${p.status}${shown ? ` — ${shown}` : ''}${p.status === 'ok' ? '' : `. ${p.reason}`}`;
  });
}

/** Codex's own rate limits, as its app-server reports them, in the shape of an AgentGauge reading. */
export function fromCodexLimits(limits: { plan: string | null; windows: { minutes: number | null; usedPercent: number; resetsAt: number | null }[] }, now: number): RawProvider {
  return {
    agent: 'codex',
    plan: limits.plan,
    capturedAt: now,
    windows: limits.windows.filter((w) => Number.isFinite(w.usedPercent)).map((w) => {
      // The two windows Codex has; the keys match AgentGauge's so the history still applies.
      const kind = w.minutes !== null && w.minutes <= 300 ? 'fiveHour' : 'weekly';
      // Codex reports the reset in seconds.
      const resetTime = w.resetsAt === null ? null : w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt;
      return { key: kind, kind, group: null, usedRatio: Math.min(Math.max(w.usedPercent / 100, 0), 1), resetTime, durationSec: w.minutes === null ? null : w.minutes * 60 };
    }),
  };
}

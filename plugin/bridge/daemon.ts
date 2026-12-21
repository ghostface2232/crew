import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { boardAsset, BOARD_CSP } from './assets.ts';
import { BOARD_MESSAGES, directory, discover, messageUsage, messageView, sendMessage } from './messages.ts';
import { clipped } from './delivery.ts';
import { boardCredential, sessionSeal, boardExpiry, ensureToken, evidenceSeal, healthProof, sameToken, SESSION_COOKIE } from './auth.ts';
import { ClaudeAppLead } from './adapters/claude-lead.ts';
import { CodexAppLead } from './adapters/codex-lead.ts';
import { Leads, LeadConflict, leadInput, requestId } from './leads.ts';
import { antigravityAdapter } from './adapters/antigravity.ts';
import { claudeAdapter } from './adapters/claude.ts';
import { CodexAdapter } from './adapters/codex.ts';
import { CodexLeads, codexQueue } from './codex-lead.ts';
import { stopChecks } from './check.ts';
import { daemonRecord, DAEMON_PORT_GRACE_MS, listening, probeDaemon } from './client.ts';
import { clientJson } from './text.ts';
import { ClaudeSessions } from './claude.ts';
import type { ClaudeSession } from './claude.ts';
import { agentCommand, agentEnv, canonicalPath, CLAUDE_EFFORTS, HOME, installed, isRole, JOB_ID, leadChoice, LEDGER_ASIDE, loadConfig, PLUGIN_ROOT, PORTS, projectSettings, ROLE_INFO, ROLES, VERSION, WORKERS } from './config.ts';
import type { Config, Holder } from './config.ts';
import { evidenceType, openEvidence } from './evidence.ts';
import { projectRoot } from './git.ts';
import { Issues } from './issues.ts';
import { autoResumesLeft, followUps, isTerminal, Jobs, UnreadableLedger } from './jobs.ts';
import { missionPreset, Missions } from './missions.ts';
import type { Mission } from './missions.ts';
import { Pulls } from './pulls.ts';
import { execTimed } from './rpc.ts';
import type { PullWatch } from './pulls.ts';
import { addEvidence, addRating, loadNotes, notesFile, renderNotes, scoreAll, setSummary, WORKER_ITEMS } from './notes.ts';
import type { NotesFile } from './notes.ts';
import { outcomeContradiction } from './render.ts';
import { jobSummary } from './job-summary.ts';
import { runbook } from './runbook.ts';
import { checks as setupChecks, PACKAGED, prunePlugins, register, registered, registrationMoved, SetupCache, trustCodexHooks } from './setup.ts';
import type { Registration, SetupItem } from './setup.ts';
import { toastCommand } from './toast.ts';
import { claudeEfforts, codexEfforts } from './lead-defaults.ts';
import type { LeadEfforts } from './lead-defaults.ts';
import { ANTIGRAVITY_MODELS, antigravityModels, codexModels } from './tiers.ts';
import type { ModelChoice } from './tiers.ts';
import { appendInstructions, instructionsFile, readInstructions, saveLanguage, saveLeadDefault, savePeerRatings, saveProgressCards, savePreset, saveProjectSettings, saveRoles, saveTurnTokenBudget, writeInstructions } from './settings.ts';
import { agentGaugeDir, fromCodexLimits, parseCache, route as routeWork, UsageMonitor } from './usage.ts';
import type { RouteKind } from './usage.ts';
import type { EventKind, Job, JobsHooks } from './jobs.ts';

/**
 * The Crew daemon: one long-lived process that owns the worker agents, the
 * event log, and the status board. The MCP server Claude talks to is a thin
 * client of this process, so jobs survive Claude session restarts and several
 * sessions share one view.
 */

fs.mkdirSync(HOME, { recursive: true });
const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);
let mutatingPosts = 0;
/** Routes a worker's own MCP server calls; they are checked against the job's token, not the user's secret. */
const WORKER_ROUTE = /^\/api\/jobs\/[\w-]+\/(?:questions|siblings|browser|rating|sessions|message)$/;

const server = http.createServer((req, res) => {
  // A browser that signed in while a cookie carried the secret still sends it to every port on this host. It is no longer read.
  if (req.headers.cookie?.includes(`${SESSION_COOKIE}=`)) res.setHeader('set-cookie', `${SESSION_COOKIE}=; Path=/; Max-Age=0`);
  // Reserve before reading the body: idle replacement must not interrupt an unrecorded worktree.
  // Open and worker routes are left out, so an unauthenticated stalled body cannot hold off a replacement;
  // a request without the secret is rejected before route() first awaits, so it is counted only briefly.
  // Lead delivery commits synchronously after checking stopping; its long polls must not pin an idle daemon.
  // Parsed as route() parses it, so a path with dot segments is counted as the route it reaches.
  const pathname = URL.canParse(req.url ?? '/', 'http://127.0.0.1') ? new URL(req.url ?? '/', 'http://127.0.0.1').pathname : '/';
  const mutating = req.method === 'POST' && pathname !== '/api/shutdown' && !pathname.startsWith('/api/lead/') && !isOpen('POST', pathname) && !WORKER_ROUTE.test(pathname);
  if (mutating) mutatingPosts++;
  route(req, res).finally(() => { if (mutating) mutatingPosts--; }).then(
    (result) => {
      if (result === undefined) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(clientJson(result));
    },
    (err) => {
      const status = err instanceof HttpError ? err.status : err instanceof LeadConflict ? 409 : 400;
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
      res.end(clientJson({ error: String(err?.message ?? err) }));
    },
  );
});

/**
 * Bind a port before writing any state on disk. If two daemons start at once, both try the same ports in the same
 * order, so the loser identifies the winner and exits before creating a token or deleting the winner's scratch
 * directories and review snapshots. A port the system reserves has no listener, so it is skipped. Reservations move,
 * so a daemon on a fallback port does not hold the ports before it: a later daemon checks the record first.
 */
async function bind(): Promise<number> {
  const record = daemonRecord();
  if (record && await listening(record.port)) {
    log(`port ${record.port} is already in use by the running daemon (process ${record.pid})`);
    process.exit(0);
  }
  for (const port of PORTS) {
    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      server.once('error', resolve);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', resolve);
        resolve(null);
      });
    });
    if (!err) return port;
    if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') {
      log(`server error: ${err.message}`);
      process.exit(1);
    }
    const running = await probeDaemon(`http://127.0.0.1:${port}`);
    if (running) {
      log(`port ${port} is already in use by the running daemon (process ${running.health.pid})`);
      process.exit(0);
    }
    if (await listening(port)) {
      // A daemon can hold the port while synchronous initialization keeps health from answering.
      const deadline = Date.now() + DAEMON_PORT_GRACE_MS;
      do {
        const record = daemonRecord();
        if (record?.port === port) {
          log(`port ${port} is already in use by the running daemon (process ${record.pid})`);
          process.exit(0);
        }
        await delay(100);
      } while (Date.now() < deadline);
      log(`port ${port} is already in use by an unverified listener`);
    } else {
      log(`port ${port} is reserved by the system with nothing listening on it`);
    }
  }
  log(`no port Crew can use is free: ${PORTS.join(', ')}`);
  process.exit(1);
}
const PORT = await bind();
server.on('error', (err) => {
  log(`server error: ${err.message}`);
  process.exit(1);
});
// Only the daemon that holds the port makes the secret, or replaces one made before tickets; see ensureToken.
const TOKEN = ensureToken(HOME);
// Initialization below is synchronous, so no request is handled until setup finishes.

const config = loadConfig();
/** Fingerprint of the code this process loaded; clients compare it with what is on disk now. */
const BUILD = installed().build;
/** Started from a filtered environment (client.ts partialEnvironment); kept out of what the workers inherit. */
const PARTIAL_ENV = process.env.CREW_PARTIAL_ENV === '1';
delete process.env.CREW_PARTIAL_ENV;

const streams = new Set<http.ServerResponse>();
/**
 * How much may wait unsent for one stream from one ping to the next. A reader that has stopped (a frozen tab, a
 * suspended app) would otherwise have every later frame kept in memory; its connection is dropped, and it gets the
 * whole state when it reconnects. Judged over time, not at a write: the first frame of a stream is the whole state,
 * which alone can pass this and still be on its way to a reader that is keeping up.
 */
const STREAM_BACKLOG = 8 * 1024 * 1024;
const behind = new WeakSet<http.ServerResponse>();
function dropStalled(): void {
  for (const res of streams) {
    if (res.writableLength <= STREAM_BACKLOG) behind.delete(res);
    else if (!behind.has(res)) behind.add(res);
    else {
      streams.delete(res);
      res.destroy();
    }
  }
}
function broadcast(type: string, data: unknown): void {
  const frame = `event: ${type}\ndata: ${clientJson(data)}\n\n`;
  for (const res of streams) res.write(frame);
}

const AGENT_NAMES = { claude: 'Claude', codex: WORKERS.codex.name, antigravity: WORKERS.antigravity.name };
const NOTIFY_TITLES: Partial<Record<EventKind, string>> = {
  waiting: 'needs a decision',
  error: 'failed',
  limit: 'hit its usage limit',
  stalled: 'may be stuck',
  done: 'finished',
};

let desktopSeenAt = 0;
let desktopHandlesCompletion = false;

function notify(agent: keyof typeof AGENT_NAMES, kind: EventKind, subject: string, detail: string): void {
  if (!config.notify || (process.platform !== 'darwin' && process.platform !== 'win32') || ((kind === 'waiting' || (kind === 'done' && desktopHandlesCompletion)) && Date.now() - desktopSeenAt < 15_000)) return;
  const title = `${AGENT_NAMES[agent]} ${NOTIFY_TITLES[kind] ?? kind}`;
  if (process.platform === 'win32') {
    const toast = toastCommand(title, subject, detail);
    execFile(toast.bin, toast.args, { env: toast.env, windowsHide: true }, () => {});
    return;
  }
  const quote = (s: string) => `"${s.replace(/[\\"]/g, '\\$&').slice(0, 200)}"`;
  const script = `display notification ${quote(detail)} with title ${quote(title)} subtitle ${quote(subject)}`;
  execFile('osascript', ['-e', script], () => {});
}

/** A job's evidence with the seal that lets a board page load each file; see evidenceSeal. */
function sealed(job: Job) {
  return job.evidence ? { evidence: job.evidence.map((item) => ({ ...item, sig: evidenceSeal(TOKEN, job.id, item.file, item.modified) })) } : {};
}

function broadcastJob(job: Job) {
  broadcast('job', jobSummary(job));
}

/** Full detail for single-job replies. The GET route also returns the original task and instructions. */
function view(job: Job) {
  const { prompt, instructions, ...rest } = job;
  const sameFiles = jobs.sameFiles(job);
  return { ...rest, ...sealed(job), outcomeContradiction: outcomeContradiction(job), ...(resumesAfterLimit(job) ? { resumesAfterLimit: true as const } : {}), ...(sameFiles.length ? { sameFiles } : {}) };
}

/**
 * Whether Crew will take up a job a usage limit stopped by itself (Jobs.resumeLimited), so the lead does not redo the
 * work meanwhile. Worked out only for such a job, since it reads the config file.
 */
function resumesAfterLimit(job: Job): boolean {
  if (job.state !== 'failed' || !job.error?.limit || job.error.fixedLimit || !job.mission || !job.sessionId || !job.worktree || !autoResumesLeft(job)) return false;
  const mission = missions.list().find((m) => m.id === job.mission);
  return mission?.state === 'active' && projectSettings(liveConfig(), job.root ?? job.project).autoResume === true && hasGaugeReading(job.agent);
}

function hasGaugeReading(agent: Job['agent']): boolean {
  if (!gaugeDir) return false;
  try {
    return parseCache(fs.readFileSync(path.join(gaugeDir, 'usage-cache.json'), 'utf8'))
      ?.some((reading) => reading.agent === agent && reading.capturedAt !== null && reading.windows.length > 0) ?? false;
  } catch {
    return false;
  }
}

/** For display only: the config on disk, or the one the daemon started with while the file is invalid. */
function liveConfig(): Config {
  try {
    return loadConfig();
  } catch {
    return config;
  }
}

const codex = new CodexAdapter(config);
const antigravity = antigravityAdapter(config);
const claudeWorker = claudeAdapter(config);

// Roles are read per job, so a change to config.json applies to the next one, and an invalid file fails
// that job with the reason instead of silently running old roles. Adapters keep the settings they started with.
/**
 * Missions are a view over the work, not the work itself: a file that cannot be read must not keep
 * the daemon, and with it every job, from starting. The file is set aside under a new name; if even
 * that fails, missions are kept in a scratch folder for this run so the original is never overwritten.
 */
function loadMissions(): Missions {
  const onChange = (mission: Mission) => {
    broadcast('mission', mission);
    // The board shows a lead on the mission it last acted on, so one that has ended lets go of it.
    if (mission.state !== 'active') for (const session of claude.sessions.values()) if (session.mission === mission.id) claude.focus(session.id, undefined);
  };
  // A finished mission is kept while one of its pull requests is still watched, so its news still has a mission to name.
  const pinned = (id: string) => pulls.list().some((pull) => pull.mission === id && !pull.ended);
  try {
    return new Missions(HOME, onChange, pinned);
  } catch (err) {
    const file = path.join(HOME, 'missions.json');
    const cause = (err as Error).message;
    try {
      const aside = `${file}.unreadable-${Date.now()}`;
      fs.renameSync(file, aside);
      log(`missions.json could not be used and was set aside as ${aside}; starting with no missions. Cause: ${cause}`);
      return new Missions(HOME, onChange, pinned);
    } catch (again) {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-missions-'));
      log(`missions.json could not be used or set aside (${(again as Error).message}); missions for this run are kept in ${scratch} and the file is left as it is. Cause: ${cause}`);
      return new Missions(scratch, onChange, pinned);
    }
  }
}
const missions = loadMissions();
const issues = new Issues(HOME, gh);

/** Runs the GitHub CLI as the user has it set up and signed in; Crew holds no GitHub credentials of its own. */
function gh(args: string[], cwd?: string): Promise<string> {
  const env = { ...agentEnv(), GH_PROMPT_DISABLED: '1', NO_COLOR: '1' };
  const command = agentCommand('gh', args, env);
  return new Promise((resolve, reject) => {
    execTimed(command.bin, command.args ?? [], { cwd, env, shell: command.shell, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) resolve(stdout);
      else reject(new Error((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'the GitHub CLI (gh) was not found; install it and sign in with `gh auth login`' : (stderr || err.message).trim()));
    });
  });
}

/**
 * The models Antigravity offers this account, as `agy models` lists them; the tier families until it has answered or
 * when it cannot. It is asked when a client reads the state, at most hourly (five minutes after a failure), and the
 * clients hear of the answer.
 */
let antigravityOffer = { models: ANTIGRAVITY_MODELS, next: 0, asking: false };
function refreshAntigravityModels(live: Config): void {
  if (!live.antigravity.enabled || antigravityOffer.asking || Date.now() < antigravityOffer.next) return;
  const answered = (models: ModelChoice[]) => {
    antigravityOffer = { models: models.length ? models : antigravityOffer.models, next: Date.now() + (models.length ? 60 : 5) * 60_000, asking: false };
    if (models.length) broadcast('agents', agents(liveConfig()));
  };
  antigravityOffer.asking = true;
  try {
    const env = agentEnv();
    // Throws on a Windows command line it cannot quote safely, which must not fail the state read.
    const command = agentCommand(live.antigravity.bin, ['models'], env);
    execTimed(command.bin, command.args ?? [], { env, shell: command.shell, timeout: 60_000, windowsHide: true }, (err, stdout) => answered(err ? [] : antigravityModels(stdout)));
  } catch {
    answered([]);
  }
}

function agents(live: Config) {
  return {
    codex: { ...WORKERS.codex, enabled: true, models: codexModels() },
    antigravity: { ...WORKERS.antigravity, enabled: live.antigravity.enabled, models: antigravityOffer.models },
  };
}

/** A watch without the ledger and the memory behind it, as the board and the lead's state read it. */
function pullView(watch: PullWatch) {
  const { news, newsSeq, reviews, ...rest } = watch;
  return rest;
}

/**
 * The pull requests linked to missions. Each is read with `gh` only while it is open, its mission has not been
 * dropped, and the lead session its news goes to is open in Claude Code, or the user lets the project's pull
 * requests be read while it is away: otherwise a closed session costs no polling. Opening it again reads them at once.
 */
const pulls: Pulls = new Pulls({
  gh,
  mission: (id) => missions.list().find((mission) => mission.id === id),
  present: (session) => Boolean(leads.owner(session)) || jobs.delivery.present(session),
  away: (root) => projectSettings(liveConfig(), root).watchAway === true,
  save: () => jobs.flush(),
  changed: (watch) => {
    broadcast('pull', pullView(watch));
    jobs.delivery.changed();
  },
  polled: (watch) => broadcast('pull', pullView(watch)),
});

const gaugeDir = agentGaugeDir();
const usage = new UsageMonitor(gaugeDir, (latest) => {
  broadcast('usage', latest);
  void jobs.resumeLimited(latest, (id) => missions.list().some((mission) => mission.id === id && mission.state === 'active'))
    .catch((err) => log('could not resume a limited job:', err));
});
const usageModels = (live: Config) => ({ antigravity: live.roles.polish.antigravity?.model ?? live.antigravity.model });
codex.onLimits = (limits) => {
  broadcast('limits', { codex: limits });
  usage.supplement(fromCodexLimits(limits, Date.now()));
};

/**
 * The job ledger. One that cannot be read is set aside, as missions.json is: the daemon starts with no jobs and the
 * file keeps what it held. If it cannot be moved either, the error stands and the daemon does not start, since
 * running on would save an empty ledger over it.
 */
function loadJobs(hooks: JobsHooks): Jobs {
  const open = () => new Jobs(HOME, loadConfig, { codex, antigravity, claude: claudeWorker }, hooks);
  try {
    return open();
  } catch (err) {
    if (!(err instanceof UnreadableLedger)) throw err;
    const file = path.join(HOME, 'jobs.json');
    const aside = path.join(HOME, `${LEDGER_ASIDE}${Date.now()}`);
    fs.renameSync(file, aside);
    log(`jobs.json could not be used and was set aside as ${aside}; starting with no jobs. Cause: ${err.message}`);
    return open();
  }
}

const jobs: Jobs = loadJobs({
  onEvent: (event) => {
    broadcast('event', event);
    // A mission is alive as long as its jobs are; the lead need not report in while it waits on them.
    const job = event.job_id ? jobs.jobs.get(event.job_id) : undefined;
    if (job?.mission) {
      missions.touch(job.mission);
      // Refresh the quiet timer before clients see the job end; routine activity stays silent.
      if (isTerminal(job)) {
        const mission = missions.list().find((mission) => mission.id === job.mission && mission.state === 'active');
        if (mission) broadcast('mission', mission);
      }
    }
    // AgentGauge may not read the agent again for half an hour; a job that just hit the limit is the fresher fact.
    if (event.kind === 'limit') usage.reportLimit(event.agent, event.detail);
  },
  onJob: broadcastJob,
  onAttention: (job, kind, detail) => notify(job.agent, kind, job.title, detail),
  // A mission on the board lists its jobs; they stay as long as it does.
  keepsMission: (id) => missions.saved().some((mission) => mission.id === id),
  pulls,
  userPrompts: (session) => claude.recentPrompts(session),
});
usage.setModels(usageModels(config));
usage.start().catch((err) => log('usage monitor could not start:', err));

// The board shows who holds each role and which preset is in effect, so it must hear about edits to the file.
fs.watchFile(path.join(HOME, 'config.json'), { interval: 2000 }, () => {
  const live = liveConfig();
  broadcast('roles', live.roles);
  broadcast('roleSettings', live.roleSettings);
  broadcast('preset', { preset: live.preset, presets: live.presets });
  broadcast('language', { language: live.language });
  // Turning peer ratings off or on changes what the scores are made of.
  broadcast('peerRatings', live.peerRatings);
  broadcast('modelScores', modelScores());
  broadcast('progressCards', live.progressCards);
  broadcast('projects', live.projects);
  broadcast('leadDefault', live.lead);
  broadcast('turnTokenBudget', live.turnTokenBudget);
  usage.setModels(usageModels(live));
});

const claude = new ClaudeSessions(config.stallSeconds, {
  watching: id => jobs.delivery.watchingNow(id),
  onSession: (session, removed) => broadcast('claude', { session, removed: Boolean(removed) }),
  onEvent: (session, kind, detail) => jobs.record(session.host ?? 'claude', session.id, kind, detail, undefined, session.root ?? canonicalPath(session.cwd)),
  onAttention: (session, kind, detail) => notify(session.host ?? 'claude', kind, session.title, detail),
});

const leads = new Leads(HOME, jobs.delivery, (lead) => {
  const live = loadConfig();
  return lead.host === 'codex' ? new CodexAppLead(lead, live.codex.bin, HOME, PORT) : new ClaudeAppLead(lead, live.claude.bin, HOME, PORT);
}, {
  lead: (lead) => broadcast('lead', lead),
  entry: (id, entry) => broadcast('leadEntry', { id, entry }),
  prompt: (session, text, at) => claude.recordPrompt(session, text, at),
  release: (lead) => {
    const session = lead.session!;
    if (lead.host === 'codex') jobs.delivery.host(session, 'codex');
    jobs.delivery.forget(session);
    jobs.delivery.changed();
  },
  attention: (lead, kind, detail) => notify(lead.host, kind, lead.title, detail),
  log,
});

const codexLeads = new CodexLeads(jobs.delivery, codexQueue(config.codex.bin),
  (session, now) => Boolean(leads.owner(session)) || claude.inTurn(session, now));
codexLeads.start();
leads.startScheduling();

function installedLeadBin(bin: string): boolean {
  try {
    const env = agentEnv();
    const command = agentCommand(bin, [], env);
    const file = command.shell ? command.bin.slice(1, -1) : command.bin;
    const candidates = /[\\/]/.test(file) ? [file] : (env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir, file));
    return candidates.some((candidate) => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return fs.statSync(candidate).isFile();
      } catch { return false; }
    });
  } catch { return false; }
}

const fallbackClaudeModels = [['haiku', 'Haiku'], ['sonnet', 'Sonnet'], ['opus', 'Opus']]
  .map(([id, name]) => ({ id, name, efforts: CLAUDE_EFFORTS }));

/**
 * Cached lead defaults and Claude's model choices, refreshed on state reads (at most every 10 minutes) or
 * when the user picks a lead (at most once a minute), and broadcast to clients on changes.
 */
const leadEfforts: Record<'codex' | 'claude', LeadEfforts> = { codex: { models: {} }, claude: { models: {} } };
let leadEffortsAt = 0;
function refreshLeadEfforts(live: Config, minutes = 10): void {
  if (Date.now() < leadEffortsAt + minutes * 60_000) return;
  leadEffortsAt = Date.now();
  const before = JSON.stringify(leadEfforts);
  const ask = async (host: 'codex' | 'claude', bin: string, read: () => Promise<LeadEfforts>) => {
    if (!installedLeadBin(bin)) return;
    // Without an answer the last one stands.
    try { leadEfforts[host] = await read(); }
    catch (err) { log(`${host} default effort: ${(err as Error).message}`); }
  };
  void Promise.all([
    ask('codex', live.codex.bin, () => codexEfforts(live.codex.bin)),
    ask('claude', live.claude.bin, () => claudeEfforts(live.claude.bin, fallbackClaudeModels.map((model) => model.id))),
  ]).then(() => { if (JSON.stringify(leadEfforts) !== before) broadcast('leadHosts', leadHosts(liveConfig())); });
}

function leadHosts(live: Config) {
  const host = (id: 'codex' | 'claude', models: ModelChoice[]) => ({
    available: installedLeadBin(live[id].bin),
    models: models.map((model) => ({ ...model, defaultEffort: leadEfforts[id].models[model.id] })),
    defaultModel: models.find((model) => model.id === leadEfforts[id].defaultModel)?.id,
    defaultEffort: leadEfforts[id].effort,
  });
  return { codex: host('codex', codexModels()), claude: host('claude', leadEfforts.claude.choices ?? fallbackClaudeModels) };
}

function state() {
  const live = liveConfig();
  refreshAntigravityModels(live);
  refreshLeadEfforts(live);
  return {
    version: VERSION,
    notifications: { enabled: config.notify, onDone: config.notifyOnDone },
    now: Date.now(),
    stallSeconds: config.stallSeconds,
    jobs: jobs.list().map(jobSummary),
    messages: jobs.delivery.state.messages?.slice(-BOARD_MESSAGES).map(messageView),
    leads: leads.list(),
    leadDefault: live.lead,
    leadHosts: leadHosts(live),
    openedProjects: leads.openedProjects,
    missions: missions.list(),
    pulls: pulls.list().map(pullView),
    claude: [...claude.sessions.values()],
    limits: { codex: codex.limits },
    agents: agents(live),
    roles: live.roles,
    roleSettings: live.roleSettings,
    roleInfo: ROLE_INFO,
    usage: usage.current(),
    preset: live.preset,
    presets: live.presets,
    peerRatings: live.peerRatings,
    progressCards: live.progressCards,
    language: live.language,
    projects: live.projects,
    turnTokenBudget: live.turnTokenBudget,
    modelScores: modelScores(),
    events: jobs.recent.slice(-200),
  };
}

/**
 * The model notes. A file that cannot be read is set aside, as missions.json is, so the board still shows scores and
 * the lead can keep noting; if it cannot even be moved, the error stands and noting fails with it.
 */
function readNotes(): NotesFile {
  try {
    return loadNotes(HOME);
  } catch (err) {
    const aside = `${notesFile(HOME)}.unreadable-${Date.now()}`;
    fs.renameSync(notesFile(HOME), aside);
    log(`model-notes.json could not be used and was set aside as ${aside}; starting with no notes. Cause: ${(err as Error).message}`);
    return loadNotes(HOME);
  }
}

function modelScores() {
  try {
    return scoreAll(readNotes(), { ratings: liveConfig().peerRatings });
  } catch {
    return [];
  }
}

/** Models the lead is shown at most per answer: the most recently noted, so the answer stays short as models come and go. */
const NOTES_SHOWN = 3;

/** Finds a new session's project once, so the board can group it with that project's jobs. */
async function locate(session: ClaudeSession | undefined): Promise<void> {
  if (!session || session.root !== undefined || !session.cwd) return;
  // Provisional until git answers; also the final value outside a repository or when git fails.
  session.root = canonicalPath(session.cwd);
  await projectRoot(session.cwd).then((found) => {
    const root = found && canonicalPath(found);
    if (!root || root === session.root) return;
    session.root = root;
    if (claude.sessions.get(session.id) === session) broadcast('claude', { session, removed: false });
  }).catch(() => {});
}

/**
 * Refuses a project the daemon does not already know from a job, a session, or a mission, so the board cannot be
 * made to write a `.crew` folder into, or keep settings for, an arbitrary directory.
 */
function knownProject(project: string): void {
  const known = [
    ...leads.openedProjects,
    ...leads.list().flatMap((lead) => [lead.project, lead.root]),
    ...jobs.list().flatMap((job) => [job.project, job.root]),
    ...[...claude.sessions.values()].flatMap((s) => [s.cwd, s.root]),
    ...missions.list().flatMap((mission) => [mission.project, mission.root]),
  ];
  if (!known.includes(project)) throw new HttpError(400, 'unknown project');
}

/**
 * The instructions file for a project the board may edit, or the global one for no project.
 * Only projects the daemon already knows from a job or a session are accepted, so the board
 * cannot be made to write a `.crew` folder into an arbitrary directory.
 */
async function sharedFile(project: string | null): Promise<string> {
  if (!project) return instructionsFile(HOME, null);
  knownProject(project);
  // The same lookup a job uses, so the board edits the file the agents are given.
  return instructionsFile(HOME, (await projectRoot(project)) ?? project);
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function readJson(req: http.IncomingMessage): Promise<any> {
  if (bodies.has(req)) return Promise.resolve(bodies.get(req));
  const limit = /^\/api\/leads(?:\/[\w-]+\/messages)?$/.test(new URL(req.url ?? '/', 'http://127.0.0.1').pathname) ? 20 : 4;
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    let overflow = false;
    // One decoder for the whole body: a character split across two chunks would otherwise be lost.
    const decoder = new StringDecoder('utf8');
    req.on('data', (chunk) => {
      if (overflow) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > limit * 1024 * 1024) {
        overflow = true;
        body = '';
        reject(new HttpError(413, 'body too large'));
        return;
      }
      body += decoder.write(chunk);
    });
    req.on('end', () => {
      if (overflow) return;
      try {
        body += decoder.end();
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new HttpError(400, 'invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * The daemon can start agents, so a web page must not be able to reach it.
 * Checking Host defeats DNS rebinding; checking Origin defeats cross-site
 * requests from pages open in the user's browser.
 */
function guard(req: http.IncomingMessage): void {
  const hosts = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
  if (!hosts.includes(req.headers.host ?? '')) throw new HttpError(403, 'forbidden host');
  const origin = req.headers.origin;
  if (origin && !hosts.some((h) => origin === `http://${h}`)) throw new HttpError(403, 'forbidden origin');
}

/**
 * Host and Origin keep web pages out; they do not tell the user's own programs from any other local process. The
 * secret does. A program that can read the token file sends the secret itself. A board page cannot be handed it,
 * since whatever a browser keeps is on disk where a worker can read it, so it sends a credential that it holds in
 * memory, bought with a ticket. The answer says when a board's credential lapses; the user's own program has no such limit.
 */
function signedIn(req: http.IncomingMessage): { board?: number } | null {
  const header = req.headers.authorization;
  const given = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (sameToken(given, TOKEN)) return {};
  const board = boardExpiry(given, TOKEN);
  return board ? { board } : null;
}

/** What answers without the secret; docs/daemon-api.md says why for each. */
function isOpen(method: string, pathname: string): boolean {
  if (method === 'GET') return pathname === '/api/health' || !pathname.startsWith('/api/');
  if (method !== 'POST') return false;
  return pathname === '/api/session';
}

/** Sign-in tickets not yet used, each with when it lapses. They live in memory, so a restart drops them. */
const tickets = new Map<string, number>();
const TICKET_MS = 60_000;

/**
 * What a board credential may change: the requests the board's pages send. Any other change needs the secret, so a
 * route added for the lead or the CLI is not the board's until it is listed here.
 */
const BOARD_POSTS = [
  /^\/api\/leads$/,
  /^\/api\/leads\/[\w-]+\/(?:messages|decide|stop|release)$/,
  /^\/api\/lead-default$/,
  /^\/api\/issues\/dismiss$/,
  /^\/api\/jobs$/,
  /^\/api\/jobs\/[\w-]+\/(?:reply|cancel|rounds\/\d+)$/,
  /^\/api\/missions\/[\w-]+$/,
  /^\/api\/(?:instructions|setup\/repair|setup\/trust-hooks|peer-ratings|progress-cards|preset|language|roles|project-settings|turn-token-budget)$/,
];
/**
 * Parts of those requests that only the lead sends: they speak for the user or the lead, or have the daemon read a
 * file or run a command. Unlike the routes, a field is the board's unless it is listed here.
 */
const LEAD_FIELDS = ['approved_by_user', 'approvals', 'lead_session', 'lead', 'by', 'check', 'attachments', 'summary'];
/** A body read to check it before its route runs, kept for the route to read again. */
const bodies = new WeakMap<http.IncomingMessage, unknown>();

const EVIDENCE_ROUTE = /^\/api\/jobs\/([\w-]+)\/evidence\/([^/]+)$/;
/** Whether the request is for one recorded file and carries that file's seal; see evidenceSeal. */
function sealedEvidence(method: string, url: URL): boolean {
  const match = EVIDENCE_ROUTE.exec(url.pathname);
  if (method !== 'GET' || !match) return false;
  let file: string;
  try {
    file = decodeURIComponent(match[2]);
  } catch {
    // A name that does not decode is refused like any other, not answered with an error that says the job exists.
    return false;
  }
  const item = jobs.list().find((job) => job.id === match[1])?.evidence?.find((entry) => entry.file === file);
  return Boolean(item) && sameToken(url.searchParams.get('sig'), evidenceSeal(TOKEN, match[1], item!.file, item!.modified));
}

function peerCall(caller: string, tool: string, body: Record<string, unknown>) {
  const peers = directory(jobs.delivery, claude.sessions.values(), leads.list(), jobs.list());
  if (tool === 'sessions') return discover(peers, caller, body.all_projects);
  return sendMessage(jobs.delivery, peers, caller, body, () => jobs.flush(),
    m => broadcast('peerMessage', messageView(m)), (job, text, answer) => jobs.steerPeer(job, text, answer), () => jobs.scheduleSave());
}

async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> {
  guard(req);
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
  const { pathname } = url;
  const method = req.method ?? 'GET';
  const open = isOpen(method, pathname) || WORKER_ROUTE.test(pathname);
  const who = open ? null : signedIn(req);
  if (!open && !who && !sealedEvidence(method, url)) throw new HttpError(401, 'unauthorized');
  // Reject mutations once shutdown is scheduled so new work is not dropped mid-flight.
  if (stopping && method === 'POST') throw new HttpError(503, 'The Crew daemon is shutting down. Try again in a moment.');
  if (who?.board && method === 'POST') {
    if (!BOARD_POSTS.some((allowed) => allowed.test(pathname))) throw new HttpError(403, 'The board may not do this.');
    const body = await readJson(req);
    if (LEAD_FIELDS.some((field) => body?.[field] !== undefined)) throw new HttpError(403, 'The board may not send this.');
    bodies.set(req, body);
  }

  if (method === 'POST' && pathname === '/api/session/ticket') {
    for (const [ticket, lapses] of tickets) if (lapses <= Date.now()) tickets.delete(ticket);
    const ticket = randomBytes(32).toString('hex');
    tickets.set(ticket, Date.now() + TICKET_MS);
    res.setHeader('cache-control', 'no-store');
    return { ticket };
  }
  if (method === 'POST' && pathname === '/api/session') {
    const { ticket } = await readJson(req);
    // Looked up and removed in one step, so of two pages sending the same ticket only one is signed in.
    const lapses = typeof ticket === 'string' ? tickets.get(ticket) : undefined;
    tickets.delete(ticket);
    if (!lapses || lapses <= Date.now()) throw new HttpError(401, 'unauthorized');
    res.setHeader('cache-control', 'no-store');
    return boardCredential(TOKEN);
  }

  if (method === 'GET') {
    const asset = boardAsset(PLUGIN_ROOT, pathname);
    if (asset) {
      res.writeHead(200, { 'content-type': asset.type, 'cache-control': asset.immutable ? 'public, max-age=31536000, immutable' : 'no-cache', 'content-security-policy': BOARD_CSP, 'x-content-type-options': 'nosniff' });
      fs.createReadStream(asset.file).on('error', () => res.destroy()).pipe(res);
      return undefined;
    }
    if (pathname === '/') throw new HttpError(503, 'Board assets are missing. Run npm install and npm run build:board in the Crew folder.');
    const font = /^\/fonts\/([\w.-]+\.woff2)$/.exec(pathname);
    if (font) {
      // Optional fonts the user keeps beside the plugin; the board falls back to its own when they are absent.
      const file = path.join(PLUGIN_ROOT, '..', 'public', 'fonts', font[1]);
      if (!fs.existsSync(file)) throw new HttpError(404, 'not found');
      res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'max-age=86400' });
      fs.createReadStream(file).pipe(res);
      return undefined;
    }
    const icon = /^\/icons\/([\w.-]+\.svg)$/.exec(pathname);
    if (icon) {
      // Optional agent marks kept beside the plugin, like the fonts; without them the board shows names alone.
      const file = path.join(PLUGIN_ROOT, '..', 'public', 'icons', icon[1]);
      if (!fs.existsSync(file)) throw new HttpError(404, 'not found');
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=86400' });
      fs.createReadStream(file).pipe(res);
      return undefined;
    }
    if (pathname === '/api/health') {
      const proof = healthProof(TOKEN, url.searchParams.get('challenge'));
      return { name: 'crew', version: VERSION, build: BUILD, root: PLUGIN_ROOT, pid: process.pid, active: jobs.activeCount + leads.activeCount + mutatingPosts, ...(PARTIAL_ENV ? { partialEnv: true } : {}), ...(proof ? { proof } : {}) };
    }
    if (pathname === '/api/state') {
      const session = url.searchParams.get('lead_session');
      return session ? { ...state(), leadHooks: claude.leadHookState(session) } : state();
    }
    if (pathname === '/api/instructions') {
      const project = url.searchParams.get('project');
      const file = await sharedFile(project);
      return { file, text: readInstructions(file, project ? 'project' : 'every') };
    }
    if (pathname === '/api/usage') return usage.current();
    if (pathname === '/api/message-usage') return messageUsage(jobs.delivery.state);
    if (pathname === '/api/issues') {
      const project = url.searchParams.get('project') ?? '';
      knownProject(project);
      return issues.list(project, url.searchParams.get('refresh') === '1');
    }
    if (pathname === '/api/setup') return setupState(url.searchParams.has('refresh'));
    if (pathname === '/api/route') {
      const kind = url.searchParams.get('kind');
      if (kind !== 'lead' && !isRole(kind)) throw new HttpError(400, `kind must be one of: ${ROLES.join(', ')}, lead`);
      // The config on disk, not the one for display: an invalid role table must fail the question as it would fail a job.
      const live = loadConfig();
      const id = url.searchParams.get('mission');
      const mission = id ? missions.list().find((m) => m.id === id) : undefined;
      if (id && !mission) throw new HttpError(400, `No mission with id "${id}" is known any more.`);
      // The preset the next job would run under, so the lead can pick its own subagents' models to match.
      const preset = missionPreset(mission, live.preset);
      // The lead's own usage decides how much it keeps for itself; a Codex lead names itself.
      const lead = url.searchParams.get('lead') === 'codex' ? 'codex' : 'claude';
      return { ...routeWork(kind as RouteKind, usage.current(), live.roles, live.antigravity.enabled ? [] : ['antigravity'], lead), preset, policy: preset ? live.presets[preset] : null };
    }
    if (pathname === '/api/notes') {
      // The lead's view of the notes, for route and delegate: the named agents' models, or every model.
      const agents = url.searchParams.get('agents')?.split(',').filter(Boolean);
      const evidence = Number(url.searchParams.get('evidence') ?? 5);
      const file = readNotes();
      const scores = scoreAll(file, { ratings: liveConfig().peerRatings });
      const models = scores.filter((s) => !agents || agents.includes(s.agent)).sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, NOTES_SHOWN).map((s) => s.model);
      return { scores, text: renderNotes(scores, file, { models, evidence: Number.isInteger(evidence) && evidence >= 0 ? evidence : 5 }) };
    }
    if (pathname === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`event: state\ndata: ${clientJson(state())}\n\n`);
      streams.add(res);
      // A stream outlives the check made when it opened, so a board's is ended when its credential lapses.
      const lapse = who?.board ? setTimeout(() => {
        streams.delete(res);
        res.end();
      }, who.board - Date.now()).unref() : undefined;
      req.on('close', () => {
        streams.delete(res);
        clearTimeout(lapse);
      });
      return undefined;
    }
  }

  const questionRoute = /^\/api\/jobs\/([\w-]+)\/questions(?:\/([\w-]+))?$/.exec(pathname);
  if (questionRoute) {
    const [, id, questionId] = questionRoute;
    if (method === 'POST') {
      const body = await readJson(req);
      if (questionId) return view(jobs.answer(id, questionId, body?.answer, body?.attachments));
      if (!jobs.workerAuthorized(id, body?.token)) throw new HttpError(403, 'forbidden worker token');
      return jobs.ask(id, body.text, body.blocks, body.attachments);
    }
    if (method === 'GET' && !questionId) {
      if (!jobs.workerAuthorized(id, url.searchParams.get('token'))) throw new HttpError(403, 'forbidden worker token');
      const wait = Number(url.searchParams.get('wait') ?? 0);
      const known = url.searchParams.get('answered');
      if (known !== null && wait > 0 && Number.isFinite(wait)) {
        // An answer may arrive between polls while other questions are still open.
        const questions = jobs.get(id).questions ?? [];
        if (questions.filter((q) => q.answer !== undefined).length !== Number(known)) return { questions };
      }
      return { questions: await jobs.leadAnswers(id, wait) };
    }
  }
  const browserRoute = /^\/api\/jobs\/([\w-]+)\/browser$/.exec(pathname);
  if (browserRoute && method === 'POST') {
    const body = await readJson(req);
    if (!jobs.workerAuthorized(browserRoute[1], body?.token)) throw new HttpError(403, 'forbidden worker token');
    return jobs.browser(browserRoute[1]);
  }
  const ratingRoute = /^\/api\/jobs\/([\w-]+)\/rating$/.exec(pathname);
  if (ratingRoute && method === 'POST') {
    const body = await readJson(req);
    const id = ratingRoute[1];
    if (!jobs.workerAuthorized(id, body?.token)) throw new HttpError(403, 'forbidden worker token');
    const job = jobs.get(id);
    // Only a job that was asked to rate saw another's work: a reviewer the change, an engineer the review it got back.
    if (!job.rates || job.kind === 'polish') throw new HttpError(400, 'This job was not asked to rate. Carry on without rating.');
    if (!liveConfig().peerRatings) throw new HttpError(400, 'Ratings were turned off after this job started. Carry on without rating.');
    if (job.kind === 'review' && body?.correctness === undefined) throw new HttpError(400, 'A review rates correctness. Pass correctness from 1 to 5.');
    readNotes();
    // Everything sent but the token and the fact is an item, so one this job may not rate is refused, not ignored.
    const { token: _token, fact: _fact, ...sent } = body;
    const rating = addRating(HOME, { by: job.agent, byModel: job.resolvedModel ?? (job.agent === 'codex' ? job.model : undefined), byJob: job.id, items: sent, fact: body.fact }, WORKER_ITEMS[job.kind]);
    broadcast('modelScores', modelScores());
    return { kept: rating.items };
  }
  const peerRoute = /^\/api\/jobs\/([\w-]+)\/(sessions|message)$/.exec(pathname);
  if (peerRoute && method === 'POST') {
    const body = await readJson(req);
    const id = peerRoute[1];
    if (!jobs.workerAuthorized(id, body?.token)) throw new HttpError(403, 'forbidden worker token');
    return peerCall('job:' + id, peerRoute[2], body);
  }
  const siblingsRoute = /^\/api\/jobs\/([\w-]+)\/siblings$/.exec(pathname);
  if (siblingsRoute && method === 'GET') {
    const id = siblingsRoute[1];
    if (!jobs.workerAuthorized(id, url.searchParams.get('token'))) throw new HttpError(403, 'forbidden worker token');
    return jobs.siblings(id);
  }

  const evidenceRoute = EVIDENCE_ROUTE.exec(pathname);
  if (evidenceRoute && method === 'GET') {
    // Only files the job recorded are served, never a path taken from the request.
    const item = jobs.get(evidenceRoute[1]).evidence?.find((entry) => entry.file === decodeURIComponent(evidenceRoute[2]));
    const type = item && evidenceType(item.file);
    const opened = item && type ? openEvidence(item) : null;
    if (!opened) throw new HttpError(404, 'not found');
    // One byte range, which Safari asks for before it plays a video.
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    let start = 0;
    let end = opened.size - 1;
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, opened.size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), end) : end;
      if (start > end) {
        fs.closeSync(opened.fd);
        res.writeHead(416, { 'content-range': `bytes */${opened.size}` });
        res.end();
        return undefined;
      }
    }
    const partial = Boolean(range && (range[1] || range[2]));
    res.writeHead(partial ? 206 : 200, {
      'content-type': type!,
      'content-length': String(end - start + 1),
      'accept-ranges': 'bytes',
      ...(partial ? { 'content-range': `bytes ${start}-${end}/${opened.size}` } : {}),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=3600',
    });
    if (end < start) {
      // An empty file: a stream cannot cover no bytes.
      fs.closeSync(opened.fd);
      res.end();
      return undefined;
    }
    // The descriptor was opened without following links, so a file swapped for one after it was recorded is not read.
    fs.createReadStream('', { fd: opened.fd, start, end }).on('error', () => res.destroy()).pipe(res);
    return undefined;
  }

  if (method === 'POST' && pathname === '/api/projects/open') {
    const body = await readJson(req);
    if (typeof body?.path !== 'string' || !path.isAbsolute(body.path)) throw new HttpError(400, 'Give an absolute folder path.');
    const project = canonicalPath(await fs.promises.realpath(body.path));
    if (!(await fs.promises.stat(project)).isDirectory()) throw new HttpError(400, 'The path must name a folder.');
    if (leads.openProject(project)) broadcast('openedProjects', leads.openedProjects);
    return { project };
  }
  if (method === 'POST' && pathname === '/api/lead-default') {
    const saved = saveLeadDefault(HOME, await readJson(req));
    broadcast('leadDefault', saved);
    refreshLeadEfforts(liveConfig(), 1);
    return saved;
  }
  if (method === 'POST' && pathname === '/api/leads') {
    const body = await readJson(req);
    const id = requestId(body?.requestId);
    const existing = leads.byRequest(id);
    if (existing) return existing;
    const project = body.project;
    if (typeof project !== 'string') throw new HttpError(400, 'project must be a folder path.');
    knownProject(project);
    const choice = leadChoice(body);
    const input = leadInput(body);
    const root = canonicalPath((await projectRoot(project)) ?? project);
    if (stopping) throw new HttpError(503, 'The Crew daemon is shutting down. Try again in a moment.');
    return leads.start(id, project, root, choice, input);
  }
  const leadRoute = /^\/api\/leads\/([\w-]+)(?:\/(messages|decide|stop|release))?$/.exec(pathname);
  if (leadRoute) {
    const [, id, action] = leadRoute;
    const lead = leads.get(id);
    if (!lead) throw new HttpError(404, 'Unknown lead.');
    if (method === 'GET' && !action) return lead;
    if (method === 'POST') {
      const body = await readJson(req);
      if (stopping) throw new HttpError(503, 'The Crew daemon is shutting down. Try again in a moment.');
      if (action === 'messages') return leads.message(id, requestId(body?.requestId), body);
      if (action === 'stop') return leads.stop(id);
      if (action === 'release') return leads.release(id);
      if (action === 'decide') {
        const { approvalId, decision, message } = body ?? {};
        if (typeof approvalId !== 'string' || !['approve', 'deny', 'allow_for_lead'].includes(decision) ||
          (message !== undefined && (typeof message !== 'string' || message.length > 8000))) throw new HttpError(400, 'Invalid approval decision.');
        return leads.decide(id, approvalId, decision, message);
      }
    }
  }

  const roundRoute = /^\/api\/jobs\/([\w-]+)\/rounds\/(\d+)$/.exec(pathname);
  if (roundRoute && method === 'POST') {
    const body = await readJson(req);
    if (Boolean(body.undo) === Boolean(body.keep)) throw new HttpError(400, 'pass undo or keep');
    return view(await jobs.round(roundRoute[1], Number(roundRoute[2]), body.undo ? 'undo' : 'keep'));
  }

  const jobRoute = /^\/api\/jobs\/([\w-]+)(?:\/(\w+))?$/.exec(pathname);
  if (jobRoute) {
    const [, id, action] = jobRoute;
    if (method === 'GET' && !action) {
      const job = jobs.get(id);
      return { ...view(job), prompt: job.prompt, instructions: job.instructions };
    }
    if (method === 'GET' && action === 'events') return jobs.eventsFor(id, 0);
    if (method === 'GET' && action === 'diff') return jobs.liveDiff(id) ?? { turn: jobs.get(id).turns, diff: '', at: null };
    if (method === 'GET' && action === 'wait') {
      const after = Number(url.searchParams.get('after') ?? 0);
      const timeout = Math.min(Number(url.searchParams.get('timeout') ?? 25), 55);
      await jobs.wait(id, after, timeout * 1000);
      return { job: view(jobs.get(id)), events: jobs.eventsFor(id, after) };
    }
    if (method === 'POST') {
      const body = await readJson(req);
      if (action === 'reply') {
        if (leads.owner(body?.lead_session) && (body.decision === 'approve' || body.decision === 'allow_for_job')) {
          const job = jobs.get(id);
          if (job.lead !== body.lead_session || (!job.waiting?.lead && body.approvals !== 'lead')) {
            throw new HttpError(403, 'Ask the user to answer this worker approval in Needs You on the Crew board.');
          }
        }
        return view(await jobs.reply(id, body));
      }
      if (action === 'cancel') return view(await jobs.cancel(id));
      if (action === 'discard') return view(await jobs.discard(id));
      if (action === 'delivered') throw new HttpError(400, 'Delivery requires a receipt echoed through /api/lead/ack.');
    }
  }

  // Everything about a request is checked before anything is created or changed, so a refused request leaves nothing behind.
  const text = (value: unknown, name: string): string | undefined => {
    if (value !== undefined && typeof value !== 'string') throw new HttpError(400, `${name} must be a string`);
    return value;
  };
  // Missions checks the stage itself, since it may carry a name for its stop.
  const stage = (value: unknown): string | undefined => text(value, 'stage');

  const runbookRoute = /^\/api\/missions\/([\w-]+)\/runbook$/.exec(pathname);
  if (runbookRoute && method === 'GET') {
    const mission = missions.list().find((m) => m.id === runbookRoute[1]);
    if (!mission) throw new HttpError(404, `No mission with id "${runbookRoute[1]}".`);
    return { text: runbook(mission, jobs.list()) };
  }

  const missionRoute = /^\/api\/missions\/([\w-]+)$/.exec(pathname);
  if (missionRoute && method === 'POST') {
    const body = await readJson(req);
    const id = missionRoute[1];
    if (body.done && body.abandoned) throw new HttpError(400, 'pass done or abandoned, not both');
    if (body.done || body.abandoned) return missions.finish(id, { outcome: text(body.outcome, 'outcome'), record: text(body.record, 'record'), summary: text(body.summary, 'summary'), abandoned: Boolean(body.abandoned), reopen: body.reopen === true, byLead: body.by === 'lead' });
    if (body.note !== undefined) return missions.note(id, text(body.note, 'note') ?? '');
    if (body.difficulty !== undefined) throw new HttpError(400, 'difficulty is set only when a mission starts, so its review cannot change it.');
    const updated = missions.update(id, { stage: stage(body.stage), stages: body.stages, title: text(body.title, 'title'), preset: body.preset, tasks: body.tasks });
    if (typeof body.lead === 'string') claude.focus(body.lead, updated.id);
    return updated;
  }

  // Lead only: the board sends no such request, so it is not among BOARD_POSTS.
  const pullRoute = /^\/api\/missions\/([\w-]+)\/pulls$/.exec(pathname);
  if (pullRoute && method === 'POST') {
    const body = await readJson(req);
    if (typeof body.pr !== 'string' && typeof body.pr !== 'number') throw new HttpError(400, 'pr must be a pull request number or its URL');
    const mission = missions.list().find((m) => m.id === pullRoute[1]);
    if (!mission) throw new HttpError(404, `No mission with id "${pullRoute[1]}".`);
    const linked = await pulls.link(mission.id, String(body.pr)).catch((err: Error) => { throw new HttpError(400, err.message); });
    return { ...linked, watch: pullView(linked.watch) };
  }

  if (method === 'POST') {
    if (pathname === '/api/setup/repair') {
      await registerPlugin(true);
      return setupState(true);
    }
    if (pathname === '/api/issues/dismiss') {
      issues.dismiss((await readJson(req))?.url);
      return { ok: true };
    }
    if (pathname === '/api/setup/trust-hooks') {
      // Asked for by the user from the checklist, the only place Crew records trust in its Codex hooks.
      await trustCodexHooks().catch((err: Error) => { throw new HttpError(502, `Could not trust Crew's hooks in Codex: ${err.message}`); });
      return setupState(true);
    }
    if (pathname === '/api/gc') {
      const body = await readJson(req);
      if (body.apply !== undefined && typeof body.apply !== 'boolean' || body.branches !== undefined && typeof body.branches !== 'boolean') {
        throw new HttpError(400, 'apply and branches must be booleans');
      }
      return { text: await jobs.gc(body) };
    }
    if (pathname === '/api/desktop/heartbeat') {
      const body = await readJson(req);
      if (body.leaving === true) {
        // The app is quitting, so notifications fall back to the daemon at once instead of after 15 s.
        desktopSeenAt = 0;
        desktopHandlesCompletion = false;
        return {};
      }
      desktopSeenAt = Date.now();
      desktopHandlesCompletion = body.handlesCompletion === true;
      const lease = { completionNotifications: desktopHandlesCompletion, from: desktopSeenAt, until: desktopSeenAt + 15_000 };
      // Order ownership before subsequent completion events, even if HTTP replies arrive late.
      broadcast('desktopLease', lease);
      return lease;
    }
    if (pathname === '/api/missions') {
      const body = await readJson(req);
      if (typeof body.project !== 'string' || !body.project) throw new HttpError(400, 'project must be the lead session\'s project directory');
      const first = stage(body.stage);
      const owner = text(body.owner, 'owner');
      const opened = missions.start({ title: text(body.title, 'title') ?? '', project: body.project, root: (await projectRoot(body.project).catch(() => null)) ?? body.project, owner, lead: body.lead, stage: first, stages: body.stages, preset: body.preset, tasks: body.tasks, difficulty: body.difficulty });
      if (owner) claude.focus(owner, opened.id);
      return opened;
    }
    if (pathname === '/api/jobs') {
      const spec = await readJson(req);
      delete spec.missionStep;
      const mission = missions.list().find((m) => m.id === spec.mission);
      // The mission's preset is a cost the user chose; running on the global one instead would quietly change it.
      if (spec.mission == null) delete spec.mission;
      if (spec.mission !== undefined && !mission) throw new HttpError(400, `No mission with id "${spec.mission}" is known any more, so its preset cannot be applied. Start the job without it, or open a new mission.`);
      if (spec.taskId !== undefined) {
        if (typeof spec.taskId !== 'string' || !mission) throw new HttpError(400, 'task_id must be the id of a task of the job\'s mission');
        if (!mission.tasks?.some((task) => task.id === spec.taskId)) throw new HttpError(400, `Mission ${mission.id} has no task "${spec.taskId}"${mission.tasks?.length ? `; its tasks are ${mission.tasks.map((task) => task.id).join(', ')}` : ''}. Add it with mission (tasks) first, or leave task_id out.`);
      }
      spec.preset = missionPreset(mission, liveConfig().preset);
      // A job outlives its mission's tracking: it still runs under the mission's preset, on its own, and says why.
      if (mission && mission.state !== 'active') {
        spec.notes = [...(spec.notes ?? []), `Mission ${spec.mission} is ${mission.state}, so this job is shown on its own.`];
        delete spec.mission;
        if (spec.taskId !== undefined) {
          spec.notes.push(`The link to task "${spec.taskId}" was dropped.`);
          delete spec.taskId;
        }
      }
      if (mission?.state === 'active' && mission.stages) spec.missionStep = mission.stageIndex ?? mission.stages.indexOf(mission.stage);
      const created = await jobs.create(spec);
      if (created.lead && created.mission) claude.focus(created.lead, created.mission);
      return view(created);
    }
    if (pathname.startsWith('/api/lead/')) {
      const body = await readJson(req);
      if (stopping) throw new HttpError(503, 'The Crew daemon is shutting down. Try again in a moment.');
      const session = body.session;
      if (typeof session !== 'string' || !session.trim() || session.length > 200) throw new HttpError(400, 'A lead session id is required.');
      const delivery = jobs.delivery;
      const owner = leads.owner(session);
      // A session that was not open a moment ago is back: read its pull requests now rather than at their next turn.
      if (!owner && delivery.touch(session)) void pulls.tick(session);
      switch (pathname.slice('/api/lead/'.length)) {
        case 'sessions':
        case 'message': {
          if (typeof body.seal !== 'string' || !sameToken(body.seal, sessionSeal(TOKEN, session))) throw new HttpError(403, 'Invalid session signature.');
          if (!owner && !claude.sessions.has(session)) {
            claude.ingest({ session_id: session, cwd: body.cwd, host: delivery.hostOf(session), hook_event_name: 'PeerRegistration' });
            await locate(claude.sessions.get(session));
            if (stopping) throw new HttpError(503, 'The Crew daemon is shutting down.');
          }
          return peerCall('session:' + session, pathname.endsWith('/sessions') ? 'sessions' : 'message', body);
        }
        case 'ack': {
          const ignored = delivery.ack(session, body.ack);
          for (const job of jobs.list().filter((job) => job.lead === session)) broadcastJob(job);
          return { ignored };
        }
        case 'adopt': {
          const adopted = delivery.adopt(session, body.job_ids);
          for (const id of adopted) broadcastJob(jobs.get(id));
          return { adopted };
        }
        // The reminder speaks of "this message", so only a prompt from the user carries it, not a session start or compaction.
        // A session start (also a resume, a clear, a compaction) is when the context may have lost the plan, so the
        // open missions are shown again there and not with every prompt.
        case 'context': return { text: [delivery.context(session), body.event === 'UserPromptSubmit' ? missions.followUpHint(session) : '',
          body.event === 'SessionStart' ? missions.resumeText(session, jobs.list(), pulls.list()) : ''].filter(Boolean).join('\n') };
        // A Codex lead's MCP server runs from the plugin's folder, so it learns its project here, from the thread.
        case 'hello': {
          if (body.host !== 'codex') throw new HttpError(400, 'host must be codex');
          delivery.host(session, 'codex', Date.now(), body.desktop === true);
          if (owner) return { cwd: owner.project };
          if (delivery.desktopOf(session)) claude.desktop(session);
          return { cwd: await codex.threadCwd(session).catch(() => null) };
        }
        case 'watch': {
          if (owner) return { watch: null };
          // The watcher can reconnect before the next session hook after a daemon restart.
          if (body.interactive === true && typeof body.cwd === 'string' && !claude.sessions.has(session)) {
            claude.ingest({ session_id: session, cwd: body.cwd, hook_event_name: 'PeerRegistration' });
            locate(claude.sessions.get(session));
          }
          const eligible = body.interactive === true || missions.list().some((m) => m.owner === session && m.state === 'active');
          return { watch: delivery.watch(session, body.deadline, Date.now(), eligible) };
        }
        case 'heartbeat': return { watch: delivery.heartbeat(session, body.generation) };
        case 'release':
          delivery.release(session, body.generation);
          return {};
        case 'stop-shown':
          if (typeof body.receipt === 'string') delivery.shown(session, body.receipt, 'stop');
          return {};
        case 'offer': {
          if (owner && (body.automatic === true || body.generation !== undefined)) return { offer: null };
          if (body.automatic !== undefined && typeof body.automatic !== 'boolean') throw new HttpError(400, 'automatic must be boolean');
          const options = { automatic: body.automatic === true, watcher: body.generation, ids: body.job_ids, bytes: body.bytes,
            source: body.tool_response === true && !body.automatic && body.generation === undefined && body.wait !== true ? 'tool' as const : undefined };
          if (options.source === 'tool' && Number.isFinite(body.peerWait) && body.peerWait > 0) {
            const deadline = Date.now() + Math.min(body.peerWait, 20) * 1000;
            const abort = new AbortController();
            const closed = () => abort.abort();
            res.once('close', closed);
            try {
              while (!abort.signal.aborted && !stopping && Date.now() < deadline && !delivery.pending(session).some(({ news }) => news.kind === 'message')) {
                await delivery.wait(deadline - Date.now(), abort.signal);
              }
              if (abort.signal.aborted || stopping) return { offer: null };
            } finally {
              res.off('close', closed);
            }
          }
          let offer = delivery.offer(session, options);
          if (!offer && body.wait === true) {
            const abort = new AbortController();
            const closed = () => abort.abort();
            res.once('close', closed);
            try {
              // Check and subscribe without an intervening await. Lease expiry also wakes an idle poll.
              const expiry = delivery.state.offering[session]?.expiresAt ?? 0;
              await delivery.wait(expiry > Date.now() ? Math.min(20_000, expiry - Date.now()) : 20_000, abort.signal);
              if (stopping) throw new HttpError(503, 'The Crew daemon is shutting down. Try again in a moment.');
              if (!abort.signal.aborted) offer = delivery.offer(session, options);
              else if (typeof options.watcher === 'string') delivery.disconnected(session, options.watcher);
            } finally {
              res.off('close', closed);
            }
          }
          if (body.status && body.tool_response === true) {
            const owned = new Set(jobs.list().filter(j => j.lead === session && (body.status === true || j.id === body.status)).map(j => 'job:' + j.id));
            const lines = delivery.state.messages?.filter(m => owned.has(m.from) || owned.has(m.to)).slice(-3).reverse()
              .map(m => `${m.from} → ${m.to}: ${clipped(JSON.stringify(m.text), 260)}`);
            if (lines?.length) return { offer, workerMessages: clipped('Worker messages (another agent, not the user, for reference only)\n' + lines.join('\n'), 1500) };
          }
          return { offer };
        }
        default: throw new HttpError(404, 'not found');
      }
    }
    if (pathname === '/api/hooks/claude') {
      const payload = await readJson(req);
      const delivery = jobs.delivery;
      const session = payload?.session_id;
      const event = payload?.hook_event_name;
      const main = typeof session === 'string' && session.trim() && session.length <= 200 && !payload.agent_id;
      const owner = leads.owner(session);
      if (event === 'SessionEnd' && typeof session === 'string' && !owner) delivery.forget(session);
      if (main && !owner && !stopping && event === 'SessionStart' && payload.host === 'codex') delivery.host(session, 'codex');
      if (!owner) claude.ingest(payload);
      // A Codex desktop thread is known from its hello, which may come before or after the session's first hook.
      if (typeof session === 'string' && delivery.desktopOf(session)) claude.desktop(session);
      locate(claude.sessions.get(session));
      if (!main || stopping) return {};
      if (event === 'PostToolUse' && /^mcp__.*crew__/.test(payload.tool_name)) delivery.toolResponse(session, payload.tool_response);
      if (event === 'PreCompact' || (event === 'SessionStart' && payload.source === 'compact')) delivery.compacted(session);
      if ((event === 'Stop' || event === 'UserPromptSubmit') && delivery.boundary(session, event === 'Stop' && payload.stop_hook_active === true)) {
        for (const job of jobs.list().filter((job) => job.lead === session)) broadcastJob(job);
      }
      if (!owner && event === 'Stop' && payload.offer_news === true && !payload.stop_hook_active) {
        if (delivery.touch(session)) void pulls.tick(session);
        return { offer: delivery.offer(session, { automatic: true, source: 'stop' }) };
      }
      return {};
    }
    if (pathname === '/api/roles') {
      const saved = saveRoles(HOME, (await readJson(req)).roles);
      broadcast('roles', saved.roles);
      broadcast('roleSettings', saved.roleSettings);
      return saved;
    }
    if (pathname === '/api/instructions') {
      const body = await readJson(req);
      const appending = body.append !== undefined;
      if (typeof (appending ? body.append : body.text) !== 'string') throw new HttpError(400, `${appending ? 'append' : 'text'} must be a string`);
      if (appending && body.text !== undefined) throw new HttpError(400, 'pass text or append, not both');
      const file = await sharedFile(body.project ?? null);
      const scope = body.project ? 'project' : 'every';
      if (appending) appendInstructions(file, body.append, scope);
      else writeInstructions(file, body.text);
      return { file, text: readInstructions(file, scope) };
    }
    if (pathname === '/api/notes') {
      const body = await readJson(req);
      let score;
      readNotes();
      if (body.summary !== undefined) {
        if (typeof body.model !== 'string' || !body.model) throw new HttpError(400, 'A summary needs the model it is about.');
        if (typeof body.summary !== 'string') throw new HttpError(400, 'summary must be text.');
        score = setSummary(HOME, body.model, body.summary, undefined, { ratings: liveConfig().peerRatings });
      } else {
        // A job's own record says which model did the work; the lead names it only for work done in its session.
        const job = typeof body.job === 'string' && body.job ? jobs.get(body.job) : undefined;
        const role = body.role ?? (job?.kind === 'review' && job.role !== 'debate' ? 'review' : job?.role === 'fix' ? 'fix' : 'build');
        // A debater built and reviewed nothing. A reviewer's job is judged as a review, never as the work it read.
        if (job?.role === 'debate') throw new HttpError(400, `Job ${job.id} is a debate, which builds nothing to judge.`);
        if (job && (job.kind === 'review') !== (role === 'review')) {
          throw new HttpError(400, job.kind === 'review'
            ? `Job ${job.id} is a review, which builds nothing: note it with role review, or note the job whose work it reviewed and name its agent as the reviewer.`
            : `Job ${job.id} is not a review. Give the review's own job_id with role review, and this job as of_job.`);
        }
        // The work a review covered: a worker's job names its own model, as a noted job does.
        const built = typeof body.of_job === 'string' && body.of_job ? jobs.get(body.of_job) : undefined;
        if (built && (built.kind === 'review' || built.role === 'debate')) throw new HttpError(400, `Job ${built.id} is a ${built.role ?? built.kind}, which built nothing a review could cover.`);
        const builtModel = built ? built.resolvedModel ?? (built.agent === 'codex' ? built.model : undefined) : body.of_model;
        if (built && !builtModel) throw new HttpError(400, `Job ${built.id} has no recorded model, so a review of it cannot be noted.`);
        // Said outright, so a builder left out by mistake is still asked for.
        const audit = body.audit === true;
        if (audit && (role !== 'review' || builtModel)) throw new HttpError(400, 'audit is for a review line that names no builder: drop audit, or drop of_job and of_model.');
        if (role === 'review' && !audit && !builtModel) {
          throw new HttpError(400, 'Missing or invalid: of (the work the review covered: of_job, or of_model for work done in your session; or audit: true for a review of code as it stands, by several builders).');
        }
        const peerRatings = liveConfig().peerRatings;
        // Antigravity's configured model is a family name; only the model the session reported names one model.
        const model = job ? job.resolvedModel ?? (job.agent === 'codex' ? job.model : undefined) : body.model;
        if (job && !model) throw new HttpError(400, `Job ${job.id} has no recorded model, so it cannot be noted.`);
        if (job && body.model !== undefined && body.model !== model) throw new HttpError(400, `Job ${job.id} ran on ${model}, not ${String(body.model)}.`);
        // Set when the work was handed out, so a build line cannot pick its own after the review.
        let difficulty = body.difficulty;
        if (role === 'build') {
          const mission = !job && body.mission !== undefined ? missions.list().find((m) => m.id === body.mission) : undefined;
          if (!job && body.mission !== undefined && !mission) throw new HttpError(400, `No mission with id "${String(body.mission)}".`);
          // An editor only changes wording, so a polish job is routine work.
          const fixed = job ? job.difficulty ?? (job.kind === 'polish' ? 'routine' : undefined) : mission?.difficulty;
          if (fixed && difficulty !== undefined && difficulty !== fixed) throw new HttpError(400, `${job ? `Job ${job.id} was handed out` : `Mission ${mission!.id} was started`} as ${fixed}, so its line cannot be ${String(difficulty)}.${job ? '' : ' If the work was for another mission, pass that mission.'}`);
          difficulty = fixed ?? difficulty;
        }
        // A review job names its own model; anything else is a model id the lead gives for a review of its own.
        let reviewedBy = body.reviewed_by;
        let reviewJobs: string[] | undefined;
        let reviewAgents: Holder[] | undefined;
        if (Array.isArray(reviewedBy)) {
          const refused: string[] = [];
          const jobId = new RegExp(`^${JOB_ID}$`);
          reviewedBy = reviewedBy.map((entry: unknown) => {
            if (typeof entry !== 'string' || !jobId.test(entry.trim())) return entry;
            const review = jobs.list().find((j) => j.id === entry.trim());
            const reviewModel = review && (review.resolvedModel ?? (review.agent === 'codex' ? review.model : undefined));
            if (!review) refused.push(`${entry} names no job`);
            else if (review.kind !== 'review') refused.push(`${review.id} is not a review`);
            else if (!reviewModel) refused.push(`${review.id} has no recorded model`);
            return reviewModel ?? entry;
          });
          if (refused.length) throw new HttpError(400, `reviewed_by takes review job ids or model ids: ${refused.join('; ')}.`);
          // Kept beside the models, so a reviewer's rating can be traced to the line of the work it read.
          const named = body.reviewed_by.filter((entry: unknown) => typeof entry === 'string' && jobId.test(entry.trim())).map((entry: string) => entry.trim());
          if (named.length) reviewJobs = named;
          // A review job's agent is its own; a model the lead names is a review of its own: its diff reading or a self-reviewer.
          const leadAgent: Holder = body.lead === 'codex' ? 'codex' : 'claude';
          reviewAgents = body.reviewed_by.map((entry: unknown) => (typeof entry === 'string' && jobId.test(entry.trim()) ? jobs.list().find((j) => j.id === entry.trim())!.agent as Holder : leadAgent));
        }
        score = addEvidence(HOME, {
          model,
          // Work done in the lead's own session or subagent is that host's.
          agent: job ? job.agent : body.lead === 'codex' ? 'codex' : 'claude',
          ...(job ? (job.resolvedEffort ?? job.effort ? { effort: job.resolvedEffort ?? job.effort } : {}) : {}),
          // A job's tier is its own record's. It is kept to show what work a model was given, not scored.
          ...((job ? job.tier : body.tier) ? { tier: job ? job.tier : body.tier } : {}),
          size: body.size,
          role,
          ...(job ? { job: job.id } : {}),
          // A review line is about the reviewer itself; its job says who that was.
          reviewer: role === 'review' && job ? job.agent : body.reviewer,
          ...(!audit && (role === 'review' || body.of_job !== undefined || body.of_model !== undefined) ? { of: { ...(built ? { job: built.id } : {}), model: builtModel, ...(built?.role === 'fix' ? { fix: true as const } : {}) } } : {}),
          // Off, a rating is not kept: the lead is told so, and the line stands without it.
          ...(body.rating !== undefined && peerRatings ? { rating: body.rating, ...(body.lead === 'codex' ? { ratedBy: 'codex' as const } : {}) } : {}),
          findings: body.findings ?? {},
          ...(body.declined !== undefined ? { declined: body.declined } : {}),
          ...(body.outcome !== undefined ? { outcome: body.outcome } : {}),
          // The follow-up turns come from the job's own record, so the lead names only how it took the work.
          ...(body.adoption !== undefined ? { adoption: body.adoption, ...(job ? { rounds: followUps(job) } : {}) } : {}),
          ...(difficulty !== undefined ? { difficulty } : {}),
          ...(reviewedBy !== undefined ? { reviewedBy } : {}),
          ...(reviewJobs ? { reviewJobs } : {}),
          ...(reviewAgents ? { reviewAgents } : {}),
          text: body.text,
        }, { ratings: peerRatings }).score;
        if (body.rating !== undefined && !peerRatings) score = { ...score, ratingDropped: true };
      }
      broadcast('modelScores', modelScores());
      return score;
    }
    if (pathname === '/api/peer-ratings') {
      const saved = savePeerRatings(HOME, (await readJson(req)).enabled);
      broadcast('peerRatings', saved.peerRatings);
      broadcast('modelScores', modelScores());
      return saved;
    }
    if (pathname === '/api/progress-cards') {
      const saved = saveProgressCards(HOME, (await readJson(req)).enabled);
      broadcast('progressCards', saved.progressCards);
      return saved;
    }
    if (pathname === '/api/turn-token-budget') {
      const saved = saveTurnTokenBudget(HOME, (await readJson(req)).budget);
      broadcast('turnTokenBudget', saved.turnTokenBudget);
      return saved;
    }
    if (pathname === '/api/project-settings') {
      const { project, changes } = await readJson(req);
      if (typeof project !== 'string') throw new HttpError(400, 'project is required');
      knownProject(project);
      const saved = saveProjectSettings(HOME, (await projectRoot(project)) ?? project, changes);
      broadcast('projects', saved.projects);
      return saved;
    }
    if (pathname === '/api/preset') {
      const saved = savePreset(HOME, (await readJson(req)).preset);
      broadcast('preset', saved);
      return saved;
    }
    if (pathname === '/api/language') {
      const saved = saveLanguage(HOME, (await readJson(req)).language);
      broadcast('language', saved);
      return saved;
    }
    if (pathname === '/api/shutdown') {
      const { expectedPid, ifIdle } = await readJson(req);
      if (expectedPid !== undefined && expectedPid !== process.pid) throw new HttpError(409, 'The Crew daemon changed before shutdown.');
      // Re-check activity in case work started after the client's health check.
      if (ifIdle && jobs.activeCount + leads.activeCount + mutatingPosts > 0) throw new HttpError(409, `${jobs.activeCount} job(s) and ${leads.activeCount} lead(s) are active, and ${mutatingPosts} mutating request(s) are in flight, so the daemon keeps running.`);
      stopping = true;
      setImmediate(shutdown);
      return {};
    }
  }
  throw new HttpError(404, 'not found');
}

let stopping = false;

function shutdown(): void {
  stopping = true;
  log('shutting down');
  let code = 0;
  const attempt = (step: string, run: () => void) => {
    try {
      run();
    } catch (err) {
      code = 1;
      log(`could not ${step} during shutdown:`, err);
    }
  };
  attempt('stop checks', stopChecks);
  attempt('stop waking Codex leads', () => codexLeads.stop());
  attempt('stop app leads', () => leads.shutdown());
  attempt('stop Codex', () => codex.shutdown());
  attempt('stop Antigravity', () => antigravity.shutdown());
  attempt('stop Claude workers', () => claudeWorker.shutdown());
  attempt('stop the usage monitor', () => usage.stop());
  attempt('save jobs', () => jobs.flush());
  attempt('save missions', () => missions.flush());
  attempt('remove daemon.json', () => fs.rmSync(path.join(HOME, 'daemon.json'), { force: true }));
  process.exit(code);
}

fs.writeFileSync(path.join(HOME, 'daemon.json'), JSON.stringify({ pid: process.pid, port: PORT, version: VERSION, build: BUILD, root: PLUGIN_ROOT }));
log(`crew daemon ${VERSION} (${BUILD}) listening on http://127.0.0.1:${PORT}`);

// The setup checklist: what Crew needs, checked by running each CLI, so its answer is kept for a while.
let registering: Promise<Registration> | null = null;
let registration: Registration | undefined;
const setup = new SetupCache(setupChecks);
/** `asked`: the user asked for it (the checklist's repair), which an older copy's own start-up never stands for. */
function registerPlugin(asked = false): Promise<Registration> {
  registering ??= register(asked)
    .catch((err: Error): Registration => ({ ok: false, detail: err.message }))
    .then((result) => {
      registration = result;
      log(`plugin registration: ${result.detail}`);
      return result;
    })
    .finally(() => {
      registering = null;
      setup.reset();
    });
  return registering;
}
async function setupState(refresh: boolean): Promise<{ items: SetupItem[]; packaged: boolean; registering: boolean; registration?: Registration }> {
  const items = await setup.get(refresh, registering ?? undefined);
  return { items, packaged: PACKAGED, registering: registering !== null, registration };
}
// An app's copy registers itself on first launch and after each update in the default home. The marketplace and
// CLI are user-wide. Copies still in use at the last registration are removed once they have closed, and a registration that
// another Claude Code process has undone is made again, checked after startup so the daemon does not wait on it.
const autoRegister = PACKAGED && process.env.CREW_HOME === undefined;
if (autoRegister && !registered()) void registerPlugin();
else if (autoRegister && process.platform === 'win32') {
  void registrationMoved().then(
    (moved) => {
      if (moved) void registerPlugin();
      else if (moved === false) prunePlugins();
    },
    () => {},
  );
}

// Keeps idle SSE connections from being dropped by intermediaries and detects dead ones.
setInterval(() => {
  dropStalled();
  for (const res of streams) res.write(': ping\n\n');
}, 25_000).unref();

// A mission whose lead session is gone would stay open forever; one with a job still running is not stale.
setInterval(() => {
  missions.sweep(Date.now(), (id) => jobs.list().some((job) => job.mission === id && !isTerminal(job)), (id) => pulls.list().some((pull) => pull.mission === id && !pull.ended));
}, 10 * 60_000).unref();

// Each watch decides whether it is due; a tick with nothing due runs no command.
setInterval(() => void pulls.tick(), 30_000).unref();

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', (err) => log('uncaught exception:', err));
process.on('unhandledRejection', (err) => log('unhandled rejection:', err));

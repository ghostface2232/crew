import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, job, lead, TEST_CREDENTIAL, TEST_TICKET } from './fixtures.ts';
import { jobSummary } from '../../plugin/bridge/job-summary.ts';
import { boardAsset, BOARD_CSP } from '../../plugin/bridge/assets.ts';
import { resolveConfig } from '../../plugin/bridge/config.ts';
import type { LeadEntry } from '../../plugin/board/src/types.ts';

let state = fixture();
let entries: Record<string, LeadEntry[]> = {};
let instructions = 'Prefer minimal changes.\n';
let requests: { route: string; body: unknown }[] = [];
// Off, the server answers a page that sends nothing, as the daemon answers the desktop app's signed requests.
let requireSession = false;
// Whether the credential still holds; off stands for one that lapsed or a secret that was replaced.
let credentialHolds = true;
let traffic: { route: string; method: string }[] = [];
const streams = new Set<http.ServerResponse>();
const send = (type: string, data: unknown) => {
  if (type === 'job') data = jobSummary(data as ReturnType<typeof job>);
  if (type === 'state') data = { ...state, jobs: state.jobs.map(jobSummary) };
  for (const stream of streams) stream.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
};
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://127.0.0.1');
  let body: any = {};
  if (req.method === 'POST') {
    let text = '';
    for await (const chunk of req) text += chunk;
    body = JSON.parse(text || '{}');
  }
  const json = (data: unknown, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  if (url.pathname === '/__reset') {
    state = fixture();
    entries = {};
    instructions = 'Prefer minimal changes.\n';
    requests = [];
    traffic = [];
    requireSession = body.auth === true;
    credentialHolds = true;
    send('state', state);
    return json({});
  }
  if (url.pathname === '/__requests') return json(requests);
  if (url.pathname === '/__traffic') return json(traffic);
  if (url.pathname === '/__auth') {
    if (body.required !== undefined) requireSession = body.required;
    if (body.holds !== undefined) credentialHolds = body.holds;
    return json({});
  }
  if (url.pathname === '/__push') {
    if (body.type === 'job')
      state.jobs = state.jobs.map((job) => (job.id === body.data.id ? { ...job, ...body.data } : job));
    if (body.type === 'state') state = body.data;
    if (body.type === 'lead') state.leads = [...(state.leads ?? []).filter((item) => item.id !== body.data.id), body.data];
    if (body.type === 'leadEntry') entries[body.data.id] = [...(entries[body.data.id] ?? []).filter((entry) => entry.seq !== body.data.entry.seq), body.data.entry];
    if (body.type === 'usage') state.usage = body.data;
    if (body.type === 'preset' || body.type === 'language') Object.assign(state, body.data);
    if (body.type === 'disconnect') {
      for (const stream of streams) stream.end();
      return json({});
    }
    send(body.type, body.type === 'job' ? state.jobs.find((job) => job.id === body.data.id) : body.data);
    return json({});
  }
  if (url.pathname.startsWith('/api/')) traffic.push({ route: url.pathname, method: req.method! });
  if (url.pathname === '/api/session' && req.method === 'POST') {
    if (body.ticket !== TEST_TICKET) return json({ error: 'unauthorized' }, 401);
    return json({ credential: TEST_CREDENTIAL });
  }
  if (requireSession && url.pathname.startsWith('/api/') && !(credentialHolds && req.headers.authorization === `Bearer ${TEST_CREDENTIAL}`)) {
    return json({ error: 'unauthorized' }, 401);
  }
  if (url.pathname === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    streams.add(res);
    res.write(`event: state\ndata: ${JSON.stringify({ ...state, jobs: state.jobs.map(jobSummary) })}\n\n`);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
    res.on('close', () => { clearInterval(heartbeat); streams.delete(res); });
    return;
  }
  if (url.pathname === '/api/state') return json({ ...state, jobs: state.jobs.map(jobSummary) });
  if (req.method === 'POST') requests.push({ route: url.pathname, body });
  if (url.pathname === '/api/instructions') {
    if (req.method === 'POST') instructions = body.append != null
      ? `${instructions.trimEnd()}\n\n${body.append.trim()}\n` : body.text.trimEnd() + '\n';
    return json({
      text: instructions,
      file: `${body.project ?? url.searchParams.get('project') ?? '/global'}/.crew/instructions.md`,
    });
  }
  if (url.pathname === '/api/preset') {
    state.preset = body.preset;
    const result = { preset: state.preset, presets: state.presets };
    send('preset', result);
    return json(result);
  }
  if (url.pathname === '/api/turn-token-budget') {
    state.turnTokenBudget = body.budget;
    send('turnTokenBudget', state.turnTokenBudget);
    return json({ turnTokenBudget: state.turnTokenBudget });
  }
  if (url.pathname === '/api/progress-cards') {
    state.progressCards = body.enabled;
    send('progressCards', state.progressCards);
    return json({ progressCards: state.progressCards });
  }
  if (url.pathname === '/api/project-settings') {
    // As the daemon stores them: null and off are the defaults, so they drop out.
    const settings: Record<string, unknown> = { ...state.projects?.[body.project] };
    const projects: Record<string, unknown> = { ...state.projects };
    for (const [key, value] of Object.entries(body.changes)) {
      if (value === null || value === false) delete settings[key];
      // A pin is stored as the time of the first one, kept until the project is unpinned.
      else if (key === 'pinned') settings[key] ??= Date.now();
      else settings[key] = value;
    }
    if (Object.keys(settings).length) projects[body.project] = settings;
    else delete projects[body.project];
    state.projects = projects as typeof state.projects;
    send('projects', state.projects);
    return json({ projects: state.projects });
  }
  if (url.pathname === '/api/language') {
    state.language = body.language ?? null;
    send('language', { language: state.language });
    return json({ language: state.language });
  }
  if (url.pathname === '/api/lead-default') {
    state.leadDefault = body;
    send('leadDefault', body);
    return json(body);
  }
  if (url.pathname === '/api/leads' && req.method === 'POST') {
    const started = lead({ requestId: body.requestId, project: body.project, root: body.project, host: body.host, model: body.model, effort: body.effort, resolvedModel: undefined, title: body.text.split('\n')[0] });
    state.leads = [...state.leads ?? [], started];
    entries[started.id] = [{ seq: 1, at: state.now, kind: 'user', text: body.text, ...(body.images ? { images: body.images.length } : {}) }];
    send('lead', started);
    return json(started);
  }
  const leadMatch = /^\/api\/leads\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname);
  if (leadMatch) {
    const found = state.leads?.find((item) => item.id === leadMatch[1]);
    if (!found) return json({ error: 'Lead not found' }, 404);
    const log = entries[found.id] ??= [];
    if (req.method === 'GET') return json({ ...found, entries: log });
    if (leadMatch[2] === 'messages') {
      const entry: LeadEntry = { seq: (log.at(-1)?.seq ?? 0) + 1, at: state.now, kind: 'user', text: body.text };
      log.push(entry);
      found.state = 'working';
      send('leadEntry', { id: found.id, entry });
    }
    if (leadMatch[2] === 'decide') found.approvals = found.approvals.filter((item) => item.id !== body.approvalId);
    if (leadMatch[2] === 'stop') Object.assign(found, { state: 'idle', approvals: [] });
    if (leadMatch[2] === 'release') found.state = 'stopped';
    send('lead', found);
    return json(leadMatch[2] === 'release' ? { lead: found, command: `claude --resume ${found.session}` } : found);
  }
  const missionMatch = /^\/api\/missions\/([^/]+)$/.exec(url.pathname);
  if (missionMatch) {
    const mission = state.missions.find((mission) => mission.id === missionMatch[1]);
    if (!mission) return json({ error: 'Mission not found' }, 404);
    if (body.note) {
      if (mission.state !== 'active') return json({ error: 'Mission is not active' }, 409);
      mission.notes = [...mission.notes ?? [], { text: body.note, at: state.now }];
    }
    if (body.preset === null) delete mission.preset;
    else if (body.preset) mission.preset = body.preset;
    if (body.abandoned) mission.state = 'abandoned';
    if (body.done) mission.state = 'done';
    if (body.done || body.abandoned) {
      mission.endedAt = mission.updatedAt = state.now;
      mission.outcome = body.outcome ?? '';
    }
    send('mission', mission);
    return json(mission);
  }
  const roundMatch = /^\/api\/jobs\/([^/]+)\/rounds\/(\d+)$/.exec(url.pathname);
  if (roundMatch) {
    const found = state.jobs.find((job) => job.id === roundMatch[1]);
    const round = found?.rounds?.find((round) => round.turn === Number(roundMatch[2]));
    if (!found || !round) return json({ error: 'Round not found' }, 404);
    if (!found.worktree || found.state === 'running' || found.state === 'waiting')
      return json({ error: 'Round cannot be changed while running or without a worktree.' }, 409);
    round.state = body.undo ? 'undone' : 'kept';
    send('job', found);
    return json(found);
  }
  if (url.pathname === '/api/roles') {
    // The board sends its table without blank fields, as the daemon would store it.
    const resolved = resolveConfig({ roles: body.roles });
    state.roles = resolved.roles;
    state.roleSettings = resolved.roleSettings;
    send('roles', state.roles);
    send('roleSettings', state.roleSettings);
    return json({ roles: state.roles, roleSettings: state.roleSettings });
  }
  if (url.pathname === '/api/jobs' && req.method === 'POST') {
    const created = job({ id: 'cx-direct', mission: undefined, title: body.task, kind: body.kind,
      ask: body.ask, cwd: body.cwd, project: body.cwd, root: body.cwd, rounds: [], worktree: body.ask ? null : job().worktree });
    state.jobs.push(created);
    send('job', created);
    return json(created);
  }
  const evidence = /^\/api\/jobs\/([^/]+)\/evidence\/([^/]+)$/.exec(url.pathname);
  if (evidence) {
    const item = state.jobs.find((found) => found.id === evidence[1])?.evidence?.find((entry) => entry.file === decodeURIComponent(evidence[2]));
    if (!item) return json({ error: 'not found' }, 404);
    res.writeHead(200, { 'content-type': 'image/png' });
    fs.createReadStream(path.resolve('test/e2e/board.spec.ts-snapshots/board-390-darwin.png')).pipe(res);
    return;
  }
  const match = /^\/api\/jobs\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname);
  if (match) {
    const found = state.jobs.find((job) => job.id === match[1]);
    if (!found) return json({ error: 'Job not found' }, 404);
    if (match[2] === 'events') return json(state.events.filter((event) => event.job_id === found.id));
    if (req.method === 'GET') return json({ ...found, prompt: 'Inspect the existing implementation first. <task>' });
    if (match[2] === 'cancel') {
      found.state = 'cancelled';
      found.endedAt = state.now;
      send('job', found);
    }
    return json(found);
  }
  const asset = boardAsset(path.resolve(process.env.CREW_E2E_PLUGIN ?? 'plugin'), url.pathname);
  if (asset) {
    res.writeHead(200, { 'content-type': asset.type, 'content-security-policy': BOARD_CSP });
    fs.createReadStream(asset.file).pipe(res);
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(Number(process.env.CREW_E2E_PORT ?? 47755), '127.0.0.1', () => console.log('Fixture board ready'));

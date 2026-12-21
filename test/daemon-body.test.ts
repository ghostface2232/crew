import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { healthProof } from '../plugin/bridge/auth.ts';
import { canonicalPath, CLAUDE_EFFORTS, projectSettings, resolveConfig } from '../plugin/bridge/config.ts';
import { projectRoot } from '../plugin/bridge/git.ts';
import { autoResumesLeft } from '../plugin/bridge/jobs.ts';
import type { Job } from '../plugin/bridge/jobs.ts';
import type { LeadEfforts } from '../plugin/bridge/lead-defaults.ts';
import { saveProjectSettings } from '../plugin/bridge/settings.ts';
import { parseCache } from '../plugin/bridge/usage.ts';
import { job as fixtureJob, NOW } from './e2e/fixtures.ts';
import { BOARD_MESSAGES, messageView } from '../plugin/bridge/messages.ts';
import { jobSummary } from '../plugin/bridge/job-summary.ts';
import { clientJson } from '../plugin/bridge/text.ts';

const source = fs.readFileSync(new URL('../plugin/bridge/daemon.ts', import.meta.url), 'utf8');

test('lead hosts broadcast probed model choices, defaults, and efforts', async () => {
  const config = resolveConfig({});
  const probe = Promise.withResolvers<LeadEfforts>();
  const event = Promise.withResolvers<unknown>();
  let codexChoices = [{ id: 'sol', name: 'Sol', efforts: ['medium', 'high'] }];
  const start = source.indexOf('const fallbackClaudeModels');
  const { leadHosts, refreshLeadEfforts } = vm.runInNewContext(stripTypeScriptTypes(source.slice(start, source.indexOf('function state()', start)))
    + '; ({ leadHosts, refreshLeadEfforts })', {
    CLAUDE_EFFORTS, installedLeadBin: () => true, codexModels: () => codexChoices,
    codexEfforts: async () => ({ defaultModel: 'sol', effort: 'medium', models: { sol: 'medium' } }),
    claudeEfforts: (_bin: string, ids: string[]) => {
      assert.deepEqual(Array.from(ids), ['haiku', 'sonnet', 'opus']);
      return probe.promise;
    },
    liveConfig: () => config,
    broadcast: (kind: string, value: unknown) => event.resolve([kind, JSON.parse(JSON.stringify(value))]),
  });
  refreshLeadEfforts(config);
  assert.equal(leadHosts(config).codex.defaultModel, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(leadHosts(config).claude.models)), [
    { id: 'haiku', name: 'Haiku', efforts: CLAUDE_EFFORTS },
    { id: 'sonnet', name: 'Sonnet', efforts: CLAUDE_EFFORTS },
    { id: 'opus', name: 'Opus', efforts: CLAUDE_EFFORTS },
  ]);
  const choices = [{ id: 'fable', name: 'Fable 5.2', efforts: ['high', 'max'] }];
  probe.resolve({ defaultModel: 'fable', models: {}, choices });
  assert.deepEqual(await event.promise, ['leadHosts', {
    codex: { available: true, models: [{ ...codexChoices[0], defaultEffort: 'medium' }], defaultModel: 'sol', defaultEffort: 'medium' },
    claude: { available: true, models: choices, defaultModel: 'fable' },
  }]);
  codexChoices = [];
  assert.equal(leadHosts(config).codex.defaultModel, undefined);
});

test('state and phase broadcasts carry job summaries independent of history length', (t) => {
  const jobs = Array.from({ length: 64 }, (_, index) => {
    const job = fixtureJob({ id: `cx-${index}`, turns: 6, state: 'done', endedAt: NOW });
    for (let turn = 1; turn <= job.turns; turn++) {
      const files = Array.from({ length: 8 }, (_, n) => `src/board/feature-${index}/component-${n}.ts`);
      job.report = ['## Outcome', 'done', '## Changes', ...files.map((file) => `- ${file} now reads the saved selection for this project.`),
        '## Verification', 'Typecheck and the focused board tests passed.'].join('\n');
      (job.exchange ??= []).push({ turn, from: 'lead', text: 'Keep the selected project when the board reconnects.', at: NOW },
        { turn, from: 'worker', text: job.report, at: NOW });
      (job.receipts ??= []).push({ turn, at: NOW, head: 'abc123', check: { command: 'npm test', exit: 0,
        output: files.map((file) => `PASS ${file} restores project state`).join('\n'), timedOut: false, ms: 450, sandboxed: true } });
      (job.news ??= []).push({ seq: turn, eventSeq: turn, kind: 'done', reason: 'The worker finished its turn.', acked: turn < 6, offers: 1 });
      job.rounds!.push({ ...job.rounds![0], turn, files });
    }
    return job;
  });
  const config = resolveConfig({});
  const events: [string, unknown][] = [];
  const messages = Array.from({ length: BOARD_MESSAGES + 1 }, (_, i) => ({
    id: `msg-${i}`, text: 'Which file?', news: [{ acked: false }], lead: 'recipient',
  }));
  const context = vm.createContext({
    BOARD_MESSAGES, messageView,
    jobs: { list: () => jobs, recent: [], delivery: { state: { messages } } },
    missions: { list: () => [] }, pulls: { list: () => [] }, pullView: () => {},
    liveConfig: () => config, config, refreshAntigravityModels: () => {}, claude: { sessions: new Map() },
    leads: { list: () => [], openedProjects: [] }, refreshLeadEfforts: () => {}, leadHosts: () => ({}),
    VERSION: '', ROLE_INFO: [], codex: {}, agents: () => ({}), usage: { current: () => ({}) }, modelScores: () => [],
    jobSummary, broadcast: (kind: string, value: unknown) => events.push([kind, value]),
    loadJobs: (hooks: object) => hooks,
  });
  const load = (start: string, end: string, expression: string) =>
    vm.runInContext(stripTypeScriptTypes(source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)))) + expression, context);
  const state = load('function state()', '\n/**', '; state()');
  assert.equal(state.messages.length, BOARD_MESSAGES);
  assert.equal(state.messages[0].id, 'msg-1');
  assert.equal(state.messages[0].news, undefined);
  assert.equal(state.messages[0].lead, undefined);
  const before = Buffer.byteLength(JSON.stringify(jobs));
  const after = Buffer.byteLength(JSON.stringify(state.jobs));
  t.diagnostic(`64 jobs: ${before} bytes before, ${after} bytes after`);
  assert.ok(after * 10 <= before);
  assert.deepEqual(state.jobs[0].receipts, [{ check: { exit: 0, skipped: undefined } }]);
  assert.deepEqual(state.jobs[0].news, [{ acked: false }]);
  assert.equal(state.jobs[0].exchange, undefined);
  const previous = JSON.stringify(state.jobs[0]);
  jobs[0].exchange!.push(...jobs[0].exchange!);
  jobs[0].rounds!.push(...jobs[0].rounds!);
  jobs[0].receipts!.push(...jobs[0].receipts!);
  jobs[0].news!.push(...jobs[0].news!);
  assert.equal(JSON.stringify(jobSummary(jobs[0])), previous);
  load('function broadcastJob(', '\n/**', '');
  const hooks = load('const jobs: Jobs = loadJobs(', 'usage.setModels', '; jobs');
  jobs[0].phase = 'Checking the final diff';
  hooks.onJob(jobs[0]);
  assert.deepEqual(events, [['job', { ...state.jobs[0], phase: jobs[0].phase }]]);
});

function bindHarness(occupied: number[], record: () => { port: number; pid: number } | null) {
  const tried: number[] = [];
  const probes: string[] = [];
  let now = 0;
  const server = Object.assign(new EventEmitter(), {
    listen(this: EventEmitter, port: number, _host: string, ready: () => void) {
      tried.push(port);
      if (occupied.includes(port)) this.emit('error', Object.assign(new Error('in use'), { code: 'EADDRINUSE' }));
      else ready();
    },
  });
  const start = source.indexOf('async function bind(');
  const bind = vm.runInNewContext(stripTypeScriptTypes(source.slice(start, source.indexOf('\nconst PORT =', start))) + '; bind', {
    server, PORTS: [1, 2, 3], daemonRecord: record, DAEMON_PORT_GRACE_MS: 10_000,
    probeDaemon: async (origin: string) => { probes.push(origin); return null; },
    listening: async (port: number) => occupied.includes(port), log: () => {},
    Date: { now: () => now }, delay: async (ms: number) => { now += ms; },
    process: { exit: (code: number) => { throw new Error(`exit ${code}`); } },
  }) as () => Promise<number>;
  return { bind, tried, probes, elapsed: () => now };
}

test('daemon bind exits for a live recorded fallback listener without waiting for health', async () => {
  const h = bindHarness([2], () => ({ port: 2, pid: 12345 }));
  await assert.rejects(h.bind(), { message: 'exit 0' });
  assert.deepEqual(h.tried, []);
  assert.deepEqual(h.probes, []);
});

test('daemon bind waits for a starting listener to record its port and exits', async () => {
  let reads = 0;
  const h = bindHarness([1], () => ++reads >= 4 ? { port: 1, pid: 12345 } : null);
  await assert.rejects(h.bind(), { message: 'exit 0' });
  assert.deepEqual(h.tried, [1]);
  assert.deepEqual(h.probes, ['http://127.0.0.1:1']);
  assert.ok(h.elapsed() > 0 && h.elapsed() < 10_000);
});

test('daemon bind skips occupied ports after the record grace period', async () => {
  const { bind, tried, elapsed } = bindHarness([1, 2], () => null);
  assert.equal(await bind(), 3);
  assert.deepEqual(tried, [1, 2, 3]);
  assert.equal(elapsed(), 20_000);
});

function reader(overrides: Record<string, unknown> = {}) {
  const start = source.indexOf('function readJson(');
  let parses = 0;
  const context = vm.createContext({
    Buffer, StringDecoder, URL, PORT: 0, stopping: false, guard: () => {}, signedIn: () => false, sameToken: () => false, TOKEN: '',
    WORKER_ROUTE: /^\/api\/jobs\/[\w-]+\/(?:questions|siblings|browser)$/,
    claude: { ingest: () => {}, sessions: new Map() }, leads: { owner: () => undefined, activeCount: 0 }, locate: () => {},
    JSON: { parse: (body: string) => { parses++; return JSON.parse(body); } },
    HttpError: class extends Error {
      status: number;
      constructor(status: number, message: string) { super(message); this.status = status; }
    },
    ...overrides,
  });
  const readJson = vm.runInContext(stripTypeScriptTypes(source.slice(start, source.indexOf('\n/**', start))) + '; readJson', context) as (req: EventEmitter) => Promise<unknown>;
  const routes = source.slice(source.indexOf('function isOpen('), source.indexOf('\nlet stopping = false;'));
  const route = vm.runInContext(stripTypeScriptTypes(routes) + '; route', context) as (req: EventEmitter, res: object) => Promise<unknown>;
  const post = (url: string, body: object) => {
    const req = Object.assign(new EventEmitter(), { method: 'POST', url });
    const result = route(req, {});
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
    return result;
  };
  return { readJson, route, post, parses: () => parses };
}

test('open health proves possession of the token for valid challenges only', async () => {
  const token = 'a'.repeat(64);
  const h = reader({
    TOKEN: token, healthProof, VERSION: '0.12.0', BUILD: 'build', PLUGIN_ROOT: 'root', process,
    jobs: { activeCount: 2 }, mutatingPosts: 1, PARTIAL_ENV: true,
    boardAsset: () => null,
  });
  const get = (query: string) => h.route(Object.assign(new EventEmitter(), { method: 'GET', url: '/api/health' + query }), {});
  const plain = { name: 'crew', version: '0.12.0', build: 'build', root: 'root', pid: process.pid, active: 3, partialEnv: true };
  for (const challenge of ['aB'.repeat(16), 'f'.repeat(128)]) {
    const proof = createHmac('sha256', token).update('crew-health:' + challenge).digest('hex');
    assert.deepEqual({ ...await get('?challenge=' + challenge) as object }, { ...plain, proof });
  }
  for (const query of ['', '?challenge=' + 'a'.repeat(31), '?challenge=' + 'f'.repeat(129), '?challenge=' + 'z'.repeat(32)]) {
    assert.deepEqual({ ...await get(query) as object }, plain);
  }
});

test('oversized JSON stops reading chunks and never parses at end', async (t) => {
  const h = reader();
  const req = new EventEmitter();
  const result = h.readJson(req);
  const rejected = assert.rejects(result, { status: 413, message: 'body too large' });
  req.emit('data', Buffer.alloc(4 * 1024 * 1024, ' '));
  req.emit('data', Buffer.from('x'));
  const further = Buffer.alloc(1024);
  const decode = t.mock.method(further, 'toString');
  for (let i = 0; i < 10; i++) req.emit('data', further);
  req.emit('end');
  await rejected;
  assert.equal(decode.mock.callCount(), 0);
  assert.equal(h.parses(), 0);
});

test('JSON limit counts bytes, including non-ASCII input', async () => {
  const h = reader();
  const req = new EventEmitter();
  const rejected = assert.rejects(h.readJson(req), { status: 413 });
  req.emit('data', Buffer.from(JSON.stringify('가'.repeat(2 * 1024 * 1024))));
  req.emit('end');
  await rejected;
  assert.equal(h.parses(), 0);
});

test('JSON exactly at the body limit is accepted', async () => {
  const h = reader();
  const req = new EventEmitter();
  const result = h.readJson(req);
  req.emit('data', Buffer.from('"' + 'a'.repeat(4 * 1024 * 1024 - 2) + '"'));
  req.emit('end');
  assert.equal((await result as string).length, 4 * 1024 * 1024 - 2);
});

test('a route open without the secret rejects an oversized upload before it ends', async () => {
  const h = reader();
  const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/api/session' });
  const rejected = assert.rejects(h.route(req, {}), { status: 413, message: 'body too large' });
  req.emit('data', Buffer.alloc(4 * 1024 * 1024));
  req.emit('data', Buffer.from('x'));
  await rejected;
  req.emit('end');
  assert.equal(h.parses(), 0);
});

test('a character split across two chunks of a body is read whole', async () => {
  const h = reader();
  const req = new EventEmitter();
  const result = h.readJson(req);
  const body = Buffer.from(JSON.stringify({ task: '한글 지시문' }));
  // Cut inside the three bytes of the first Hangul syllable.
  const cut = body.indexOf(Buffer.from('한')) + 1;
  req.emit('data', body.subarray(0, cut));
  req.emit('data', body.subarray(cut));
  req.emit('end');
  assert.deepEqual(await result, { task: '한글 지시문' });
});

test('an incomplete UTF-8 sequence after valid JSON makes the body malformed', async () => {
  const h = reader();
  const req = new EventEmitter();
  const rejected = assert.rejects(h.readJson(req), { status: 400, message: 'invalid JSON' });
  req.emit('data', Buffer.from('{}'));
  req.emit('data', Buffer.from([0xe2]));
  req.emit('end');
  await rejected;
});

test('an event stream whose reader has stopped is dropped once it is behind at two pings running, and a reading one is kept', async (t) => {
  const source = fs.readFileSync(new URL('../plugin/bridge/daemon.ts', import.meta.url), 'utf8');
  const slice = source.slice(source.indexOf('const streams = new Set'), source.indexOf('\nconst AGENT_NAMES'));
  const { streams, broadcast, dropStalled } = vm.runInNewContext(stripTypeScriptTypes(slice) + '; ({ streams, broadcast, dropStalled })', { clientJson }) as
    { streams: Set<http.ServerResponse>; broadcast: (type: string, data: unknown) => void; dropStalled: () => void };
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': open\n\n');
    streams.add(res);
    req.on('close', () => streams.delete(res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const connect = (reads: boolean) => new Promise<net.Socket>((resolve) => {
    const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1', () => {
      socket.write('GET /api/stream HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n');
      socket.on('error', () => {});
      if (reads) socket.resume();
      resolve(socket);
    });
    t.after(() => socket.destroy());
  });
  const opened = async (count: number) => {
    while (streams.size < count) await new Promise((resolve) => setImmediate(resolve));
  };
  const stalled = await connect(false);
  await opened(1);
  const [stalledStream] = streams;
  const reading = await connect(true);
  await opened(2);

  // 16 MiB in all: what the system buffers for a socket is a small part of it, and the rest waits in the daemon.
  const data = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 16; i++) {
    broadcast('job', data);
    // Lets the reading stream drain, as a live board does between events.
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Behind at one ping is not yet stalled: a whole state on its way to a reader that keeps up looks the same.
  dropStalled();
  assert.deepEqual([stalledStream.destroyed, streams.size], [false, 2]);
  // A reader that caught up in between is not counted as behind from before.
  const [, readingStream] = streams;
  assert.ok(readingStream.writableLength <= 8 * 1024 * 1024);
  dropStalled();
  assert.equal(stalledStream.destroyed, true);
  assert.equal(streams.size, 1);
  assert.equal(reading.destroyed, false);
  // The dropped client sees its connection end, which is what makes it reconnect.
  const closed = new Promise((resolve) => stalled.once('close', resolve));
  stalled.resume();
  await closed;
});

test('an auto-resume promise requires an AgentGauge window reading for that agent', (t) => {
  const gaugeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-gauge-'));
  t.after(() => fs.rmSync(gaugeDir, { recursive: true, force: true }));
  const job = {
    state: 'failed', error: { limit: true }, mission: 'mission', sessionId: 'thread',
    worktree: {}, project: gaugeDir, agent: 'codex',
  } as Job;
  const config = resolveConfig({ projects: { [canonicalPath(gaugeDir)]: { autoResume: true } } });
  const resumes = vm.runInNewContext(stripTypeScriptTypes(source.slice(source.indexOf('function resumesAfterLimit('),
    source.indexOf('/** For display only'))) + '; resumesAfterLimit', {
    gaugeDir, fs, path, parseCache, projectSettings, autoResumesLeft,
    liveConfig: () => config, missions: { list: () => [{ id: 'mission', state: 'active' }] },
    // The app-server supplement can supply a reading even with an empty AgentGauge cache.
    usage: { current: () => ({ source: 'agentgauge', providers: [{ agent: 'codex', capturedAt: Date.now(), status: 'exhausted' }] }) },
  }) as (job: Job) => boolean;
  assert.equal(resumes(job), false);
  const writeReading = (tool: string) => fs.writeFileSync(path.join(gaugeDir, 'usage-cache.json'), JSON.stringify({
    version: 1, snapshots: [{ tool, capturedAt: new Date().toISOString(), windows: [{ type: 'weekly', usedRatio: 1 }] }],
  }));
  writeReading('claude');
  assert.equal(resumes(job), false);
  writeReading('codex');
  assert.equal(resumes(job), true);
  job.error!.fixedLimit = true;
  assert.equal(resumes(job), false);
});

test('first session events use the canonical cwd until the session root is known', () => {
  const start = source.indexOf('const claude = new ClaudeSessions(');
  const hook = vm.runInNewContext(stripTypeScriptTypes(source.slice(start, source.indexOf('const leads =', start)))
    + '; claude.onEvent', {
    config: {},
    ClaudeSessions: class { constructor(_seconds: unknown, hooks: object) { Object.assign(this, hooks); } },
    jobs: { record: (...args: unknown[]) => args[5] },
    canonicalPath: (cwd: string) => canonicalPath(cwd, 'win32'),
  }) as (session: { cwd: string; id: string; root?: string }, kind: string, detail: string) => string;
  assert.equal(hook({ id: 's', cwd: 'c:/repo/sub' }, 'done', 'finished'), 'C:\\repo\\sub');
  assert.equal(hook({ id: 's', cwd: 'c:/repo/sub', root: 'C:\\repo' }, 'done', 'finished'), 'C:\\repo');
});

test('a project setting sent from a session subfolder is saved at its repository root', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-project-settings-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  const sub = path.join(repo, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const h = reader({ signedIn: () => ({}), HOME: home, projectRoot, saveProjectSettings,
    knownProject: (project: string) => assert.equal(project, sub), broadcast: () => {} });
  await h.post('/api/project-settings', { project: sub, changes: { autoResume: true } });
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(saved.projects, { [canonicalPath(repo)]: { autoResume: true } });
});

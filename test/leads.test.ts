import { directory, sendMessage } from '../plugin/bridge/messages.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';
import { ClaudeAppLead } from '../plugin/bridge/adapters/claude-lead.ts';
import { CodexAppLead } from '../plugin/bridge/adapters/codex-lead.ts';
import { ClaudeSessions } from '../plugin/bridge/claude.ts';
import { CodexLeads } from '../plugin/bridge/codex-lead.ts';
import { canonicalPath, leadChoice } from '../plugin/bridge/config.ts';
import { addNews, Delivery, OFFER_MS } from '../plugin/bridge/delivery.ts';
import type { DeliveryState } from '../plugin/bridge/delivery.ts';
import { projectRoot } from '../plugin/bridge/git.ts';
import type { Job } from '../plugin/bridge/jobs.ts';
import { LeadConflict, Leads, leadInput, requestId } from '../plugin/bridge/leads.ts';
import { Missions } from '../plugin/bridge/missions.ts';
import { saveLeadDefault } from '../plugin/bridge/settings.ts';
import { writeFakeBin } from './fake-bin.ts';

const source = fs.readFileSync(new URL('../plugin/bridge/daemon.ts', import.meta.url), 'utf8');
const routeCode = stripTypeScriptTypes(source.slice(source.indexOf('function isOpen('), source.indexOf('\nlet stopping = false;')));
const knownCode = stripTypeScriptTypes(source.slice(source.indexOf('function knownProject('), source.indexOf('\n/**', source.indexOf('function knownProject('))));
const readerCode = stripTypeScriptTypes(source.slice(source.indexOf('function readJson('), source.indexOf('\n/**', source.indexOf('function readJson('))));

const common = (file: string) => `const fs = require('node:fs');
const log = (event) => fs.appendFileSync(${JSON.stringify(file)}, JSON.stringify(event) + '\\n');
const send = (value) => console.log(JSON.stringify(value));
const read = require('node:readline').createInterface({ input: process.stdin });
`;

function fakeCodex(file: string): string {
  return common(file) + `
let turn = 0;
let session;
let request;
const finish = () => send({ method: 'turn/completed', params: { threadId: session, turn: { id: String(turn), status: 'completed' } } });
read.on('line', line => {
  const msg = JSON.parse(line);
  const p = msg.params;
  const reply = result => send({ id: msg.id, result });
  switch (msg.method) {
    case 'initialize': return reply({});
    case 'thread/start':
    case 'thread/resume':
      // Codex saves a thread only once it has had a turn.
      if (msg.method === 'thread/resume' && !fs.readFileSync(${JSON.stringify(file)}, 'utf8').includes('"turn/start"')) {
        return send({ id: msg.id, error: { code: -32600, message: 'no rollout found for thread id ' + p.threadId } });
      }
      log({ method: msg.method, params: p });
      session = p.threadId || require('node:crypto').randomUUID();
      return reply({ thread: { id: session }, model: 'fake-codex', reasoningEffort: 'medium' });
    case 'turn/start': {
      const text = p.input.find(input => input.type === 'text')?.text || '';
      if (text === 'Exit before the first turn' && !fs.readFileSync(${JSON.stringify(file)}, 'utf8').includes('"exited"')) {
        log({ method: 'exited' });
        process.exit(1);
      }
      log({ method: msg.method, text });
      turn++;
      reply({ turn: { id: String(turn), status: 'inProgress' } });
      if (text.includes('Hold this turn')) return;
      if (text.startsWith('Change a file')) {
        request = 'decision-' + turn;
        const threadId = text.includes('sub-agent') ? 'child' : session;
        const started = { method: 'item/started', params: { threadId, turnId: String(turn), item: { id: 'change', type: 'fileChange', changes: [{ path: '/outside/file' }] } } };
        const asked = { id: request, method: 'item/fileChange/requestApproval', params: { threadId, turnId: String(turn), itemId: 'change' } };
        // Both lines in one write, so the bridge reads them together.
        process.stdout.write((text.includes('unnamed') ? [asked] : [started, asked]).map(value => JSON.stringify(value) + '\\n').join(''));
        return;
      }
      const requests = {
        File: ['item/fileChange/requestApproval', { files: ['/outside/project/file'] }],
        Permission: ['item/permissions/requestApproval', { permissions: { network: { enabled: true } } }],
        MCP: ['mcpServer/elicitation/request', { serverName: 'sample', mode: 'form', arguments: { item: 'value' },
          _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'sample_tool' } }],
        'Long command': ['item/commandExecution/requestApproval', { command: 'echo ' + 'a'.repeat(9000) + '; echo END' }],
        'Long files': ['item/fileChange/requestApproval', { files: [...Array(150).fill('/outside/' + 'b'.repeat(40)), '/outside/END'] }],
        'Long permission': ['item/permissions/requestApproval', { permissions: { fileSystem: {
          entries: [...Array(150).fill({ access: 'read', path: { path: '/outside' } }), { access: 'write', path: { path: '/outside/END' } }] } } }],
        'Long MCP': ['mcpServer/elicitation/request', { serverName: 'sample', mode: 'form',
          arguments: { a: 'c'.repeat(9000), env: { b: { c: { d: { e: { f: { g: 'END' } } } } } } },
          _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'sample_tool' } }],
        'Huge command': ['item/commandExecution/requestApproval', { command: 'echo ' + 'a'.repeat(70000) }],
        Unknown: ['item/newProtocol/requestApproval', {}],
      };
      if (requests[text]) {
        request = 'decision-' + turn;
        const [method, action] = requests[text];
        return send({ id: request, method, params: { ...action, threadId: session, turnId: String(turn) } });
      }
      if (text.startsWith('Approval')) {
        request = 'decision-' + turn;
        return send({ id: request, method: 'item/commandExecution/requestApproval',
          params: { threadId: session, turnId: String(turn), command: text.includes('other') ? 'echo other' : 'echo repeat', cwd: process.cwd() } });
      }
      send({ method: 'item/completed', params: { threadId: session, item: { type: 'agentMessage', id: 'text', text: 'Codex response' } } });
      return finish();
    }
    case 'turn/steer':
      log({ method: msg.method, input: p.input });
      reply({ turnId: String(turn) });
      return finish();
    case 'turn/interrupt':
      log({ method: msg.method });
      reply({});
      return finish();
    default:
      if (msg.id === request && request) {
        log({ method: 'decided', response: msg.result, error: msg.error });
        finish();
      }
  }
});
`;
}

function fakeClaude(file: string, mode: 'default' | 'bypassPermissions'): string {
  return common(file) + `
const args = process.argv.slice(2);
const resume = args.includes('--resume');
const session = args[args.indexOf(resume ? '--resume' : '--session-id') + 1];
const mode = ${JSON.stringify(mode)};
log({ method: resume ? 'resume' : 'start', session });
let turn = 0;
let backgroundApproval = false;
let crossing = false;
let deaf = false;
const init = () => send({ type: 'system', subtype: 'init', session_id: session, permissionMode: mode, model: 'fake-claude' });
const result = (text, origin) => send({ type: 'result', subtype: 'success', result: text, origin });
const say = (text) => send({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const finishBackground = () => {
  log({ method: 'background-result' });
  result('Background completed', { kind: 'task-notification', producer: 'session-task' });
};
const background = (approval) => {
  for (const subtype of ['task_updated', 'task_notification', 'background_tasks_changed']) {
    send({ type: 'system', subtype, task_id: 'background' });
  }
  init();
  say('Background follow-up');
  if (approval) {
    backgroundApproval = true;
    send({ type: 'control_request', request_id: 'background-permission', request: { subtype: 'can_use_tool', tool_name: 'Bash',
      input: { command: 'echo background' } } });
  } else finishBackground();
};
read.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    send({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success', response: { mode: 'default' } } });
    if (msg.request.subtype === 'interrupt') log({ method: 'interrupt' });
    return;
  }
  if (msg.type === 'control_response') {
    log({ method: 'decided', response: msg.response.response });
    if (msg.response.response.behavior === 'allow') log({ method: 'tool-ran' });
    if (backgroundApproval && msg.response.request_id === 'background-permission') {
      backgroundApproval = false;
      if (msg.response.response.behavior === 'allow') finishBackground();
    } else if (!msg.response.request_id.startsWith('agent-')) result('Claude approval settled');
    return;
  }
  const text = msg.message.content.find(input => input.type === 'text')?.text || '';
  if (deaf) process.exit(0);
  deaf = text === 'Read nothing after this';
  log({ method: 'turn', text });
  turn++;
  // In a crossing, Claude is still on its way into the background turn when the message arrives.
  if (!crossing) init();
  if (text === 'Wake up later') {
    result('Will do');
    setTimeout(() => { init(); say('Woke up'); result('Woke up'); }, 100);
    return;
  }
  if (text.startsWith('Ask between turns ')) {
    send({ type: 'system', subtype: 'task_started', task_id: 'agent' });
    result('Left an agent running');
    setTimeout(() => JSON.parse(text.slice(18)).forEach(([tool_name, input], index) =>
      send({ type: 'control_request', request_id: 'agent-' + index, request: { subtype: 'can_use_tool', tool_name, input } })), 100);
    return;
  }
  if (text === 'Run a long command') {
    for (const subtype of ['task_started', 'task_notification']) send({ type: 'system', subtype, task_id: 'command' });
  }
  if (text === 'Run a background task' || text === 'Run a crossing background task') {
    crossing = text.includes('crossing');
    send({ type: 'system', subtype: 'task_started', task_id: 'background' });
    say('Started the background task');
    result('Started the background task');
    if (!crossing) setTimeout(() => background(true), 100);
    return;
  }
  if (crossing) {
    crossing = false;
    background(false);
    setTimeout(() => {
      init();
      say('Answer to ' + text);
      log({ method: 'user-result', text });
      result('Answer to ' + text);
    }, 300);
    return;
  }
  if (text.startsWith('Approval') || mode !== 'default') {
    send({ type: 'control_request', request_id: 'permission-' + turn, request: { subtype: 'can_use_tool', tool_name: 'Bash',
      input: { command: text.includes('other') ? 'echo other' : 'echo repeat' } } });
    return;
  }
  if (text.includes('Hold this turn')) return;
  result('Claude response');
  if (text === 'Exit after result') setImmediate(() => process.exit(0));
});
`;
}

async function until<T>(get: () => T | Promise<T>, check: (value: T) => boolean): Promise<T> {
  let value: T;
  const expires = performance.now() + 6000;
  do {
    value = await get();
    if (check(value)) return value;
    await delay(25);
  } while (performance.now() < expires);
  assert.fail(`Condition did not arrive: ${JSON.stringify(value)}`);
}

function harness(t: TestContext, mode: 'default' | 'bypassPermissions' = 'default') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-app-leads-'));
  const project = canonicalPath(fs.realpathSync(fs.mkdtempSync(path.join(home, 'project-'))));
  const file = path.join(home, 'protocol.jsonl');
  const codexBin = path.join(home, 'codex');
  const claudeBin = path.join(home, 'claude');
  writeFakeBin(codexBin, fakeCodex(file));
  writeFakeBin(claudeBin, fakeClaude(file, mode));
  const jobs: Job[] = [];
  const events: [string, unknown][] = [];
  const log = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const save = () => fs.writeFileSync(path.join(home, 'receipts.json'), JSON.stringify(delivery.state));
  let delivery: Delivery;
  let leads: Leads;
  let claude: ClaudeSessions;
  let missions: Missions;
  let route: (req: EventEmitter, res: object) => Promise<any>;
  const broadcast = (type: string, data: unknown) => events.push([type, structuredClone(data)]);
  const restart = () => {
    leads?.shutdown();
    delivery = new Delivery(() => jobs, save);
    try { delivery.restore(JSON.parse(fs.readFileSync(path.join(home, 'receipts.json'), 'utf8')) as DeliveryState); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    claude = new ClaudeSessions(120, { onSession: () => {}, onEvent: () => {}, onAttention: () => {} });
    missions = new Missions(home, () => {});
    leads = new Leads(home, delivery, (lead) => lead.host === 'codex'
      ? new CodexAppLead(lead, codexBin, home, 0) : new ClaudeAppLead(lead, claudeBin, home, 0), {
      lead: (lead) => broadcast('lead', lead),
      entry: (id, entry) => broadcast('leadEntry', { id, entry }),
      prompt: (id, text, at) => claude.recordPrompt(id, text, at),
      release: (lead) => { if (lead.host === 'codex') delivery.host(lead.session!, 'codex'); },
      attention: (lead, kind, detail) => { events.push(['attention', { id: lead.id, kind, detail }]); },
      log: (message) => t.diagnostic(message),
    });
    const context = vm.createContext({
      Buffer, StringDecoder, URL, HOME: home, path, fs, process, stopping: false, guard: () => {},
      signedIn: (req: any) => ({ board: req.board }), WORKER_ROUTE: /never-match/,
      leads, claude, missions, locate: () => {}, jobs: { delivery, list: () => jobs, activeCount: 0 },
      pulls: { tick: async () => {} }, codex: { threadCwd: async () => project },
      boardAsset: () => undefined, sealedEvidence: () => false, broadcast, broadcastJob: () => {},
      state: () => ({ openedProjects: leads.openedProjects, leads: leads.list() }),
      PORT: 0, TOKEN: 'fake', VERSION: '', BUILD: '', PLUGIN_ROOT: '', mutatingPosts: 0, PARTIAL_ENV: false, healthProof: () => undefined,
      leadChoice, leadInput, requestId, projectRoot, canonicalPath, saveLeadDefault, liveConfig: () => ({}), refreshLeadEfforts: () => {},
      HttpError: class extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } },
    });
    route = vm.runInContext(knownCode + readerCode + routeCode + '\nroute', context);
    leads.startScheduling();
  };
  restart();
  t.after(async () => {
    leads.shutdown();
    await delay(50);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = (method: string, url: string, body?: object, board = false) => {
    const req = Object.assign(new EventEmitter(), { method, url, board });
    const result = route(req, {});
    if (body) req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
    return result;
  };
  const post = (url: string, body: object = {}, board = false) => call('POST', url, body, board);
  const open = () => post('/api/projects/open', { path: project });
  const start = (host: string, text = 'Hello', requestId = 'start') => post('/api/leads', { host, text, project, requestId });
  const get = (id: string) => call('GET', `/api/leads/${id}`);
  const send = (id: string, text: string, requestId = text) => post(`/api/leads/${id}/messages`, { requestId, text });
  const idle = (id: string, turns: number) => until(() => get(id), (lead) => lead.state === 'idle' && lead.turns === turns);
  const news = (session: string, id: string) => {
    const job = { id, lead: session, state: 'done', turns: 1, seq: 1 } as Job;
    addNews(job, 'done', 'Finished job');
    jobs.push(job);
    delivery.changed();
    return job;
  };
  return { project, events, log, open, post, call, start, send, get, idle, news, restart,
    get delivery() { return delivery; }, get claude() { return claude; }, get leads() { return leads; }, get missions() { return missions; } };
}

test('a Codex lead shows the effort it was given, and what Codex reports without one', async (t) => {
  const h = harness(t);
  await h.open();
  const plain = await h.start('codex');
  assert.equal((await h.idle(plain.id, 1)).resolvedEffort, 'medium');
  const chosen = await h.post('/api/leads', { host: 'codex', effort: 'low', text: 'Hello', project: h.project, requestId: 'low' });
  assert.equal((await h.idle(chosen.id, 1)).resolvedEffort, 'low');
});

test('a retried start and message stay idempotent across concurrent requests and restart', async (t) => {
  const h = harness(t);
  await h.open();
  const [first, second] = await Promise.all([h.start('codex'), h.start('codex')]);
  assert.equal(first.id, second.id);
  const lead = await h.idle(first.id, 1);
  assert.equal(lead.resolvedModel, 'fake-codex');
  await Promise.all([h.send(lead.id, 'Second message'), h.send(lead.id, 'Second message')]);
  await h.idle(lead.id, 2);
  h.restart();
  assert.equal((await h.start('codex')).id, lead.id);
  await h.send(lead.id, 'Second message');
  assert.equal((await h.get(lead.id)).turns, 2);
  assert.equal(h.log().filter((e) => e.method === 'thread/start').length, 1);
  assert.equal(h.log().filter((e) => e.method === 'turn/start').length, 2);
  assert.equal(h.leads.list().length, 1);
});

test('an idle app lead opens a peer turn without recording a user prompt', async (t) => {
  const h = harness(t);
  await h.open();
  const first = await h.idle((await h.start('codex')).id, 1);
  const second = await h.idle((await h.start('claude', 'Ready', 'second')).id, 1);
  const peers = directory(h.delivery, [], h.leads.list(), []);
  await sendMessage(h.delivery, peers, 'session:' + first.session, { address: 'session:' + second.session, text: 'Which file?' },
    () => {}, () => {}, async () => assert.fail('unexpected worker'));
  const recipient = await h.idle(second.id, 2);
  const entry = recipient.entries.find((item: any) => item.kind === 'crew');
  assert.match(entry.text, /another agent, not the user/);
  assert.deepEqual(entry.jobs, []);
  assert.deepEqual(h.claude.recentPrompts(second.session).map(p => p.text), ['Ready']);
  assert.equal((await h.get(first.id)).turns, 1);
});

test('news batches two jobs, never records a user prompt, and stops after two unacknowledged offers', async (t) => {
  const h = harness(t);
  await h.open();
  const start = await h.start('codex');
  const lead = await h.idle(start.id, 1);
  const first = h.news(lead.session, 'cx-000001');
  await delay(400);
  const second = h.news(lead.session, 'cx-000002');
  const greeted = await h.idle(lead.id, 2);
  const crew = greeted.entries.filter((entry: any) => entry.kind === 'crew');
  assert.equal(crew.length, 1);
  assert.deepEqual(crew[0].jobs, [first.id, second.id]);
  assert.deepEqual(h.claude.recentPrompts(lead.session).map((p) => p.text), ['Hello']);
  h.delivery.state.offering[lead.session].expiresAt -= OFFER_MS;
  await h.idle(lead.id, 3);
  h.delivery.state.offering[lead.session].expiresAt -= OFFER_MS;
  await delay(2500);
  assert.equal((await h.get(lead.id)).turns, 3);
  assert.equal(first.news![0].offers, 2);
  assert.equal(second.news![0].offers, 2);
});

test('news acknowledged while a turn is working opens no turn', async (t) => {
  const h = harness(t);
  await h.open();
  const lead = await h.start('codex', 'Hold this turn');
  const working = await until(() => h.get(lead.id), (lead) => lead.state === 'working');
  const job = h.news(working.session, 'cx-000003');
  const { offer } = await h.post('/api/lead/offer', { session: working.session });
  await h.post('/api/lead/ack', { session: working.session, ack: offer.receipt });
  await h.send(lead.id, 'Please finish now');
  await h.idle(lead.id, 1);
  await delay(2400);
  assert.equal((await h.get(lead.id)).turns, 1);
  assert.equal(job.news![0].acked, true);
  assert.deepEqual(h.claude.recentPrompts(working.session).map((p) => p.text), ['Hold this turn', 'Please finish now']);
});

test('owned leads skip watchers, Stop offers and Codex notes until release', async (t) => {
  const h = harness(t);
  await h.open();
  const start = await h.start('codex');
  const { id, session } = await h.idle(start.id, 1);
  const notes: string[] = [];
  const waker = new CodexLeads(h.delivery, { add: async (id) => { notes.push(id); return null; }, remove: async () => {} },
    (id) => Boolean(h.leads.owner(id)));
  // The lead's own hello is what lets it start Claude workers.
  assert.equal((await h.post('/api/lead/hello', { session, host: 'codex' })).cwd, h.project);
  assert.equal(h.delivery.hostOf(session), 'codex');
  h.news(session, 'cx-000004');
  const watch = { session, deadline: Date.now() + 20_000 };
  const stop = { session_id: session, hook_event_name: 'Stop', offer_news: true };
  assert.equal((await h.post('/api/lead/watch', watch)).watch, null);
  assert.equal((await h.post('/api/hooks/claude', stop)).offer, undefined);
  assert.equal((await h.post('/api/lead/offer', { session, automatic: true })).offer, null);
  await waker.pass();
  assert.deepEqual(notes, []);
  const released = await h.post(`/api/leads/${id}/release`);
  assert.equal(released.lead.state, 'stopped');
  assert.equal(released.command, `codex resume ${session}`);
  assert.ok((await h.post('/api/lead/watch', watch)).watch);
  assert.ok((await h.post('/api/hooks/claude', stop)).offer);
  h.delivery.state.offering[session].expiresAt -= OFFER_MS;
  await waker.pass();
  assert.deepEqual(notes, [session]);
});

test('a Claude process can exit between turns while its mission stays active', async (t) => {
  const h = harness(t);
  await h.open();
  const start = await h.start('claude', 'Exit after result');
  const { id, session } = await h.idle(start.id, 1);
  const mission = h.missions.start({ owner: session, title: 'Keep the mission', project: h.project, root: h.project });
  h.missions.flush();
  await h.post('/api/hooks/claude', { session_id: session, hook_event_name: 'SessionEnd' });
  assert.equal(h.leads.owner(session)?.state, 'idle');
  assert.equal(h.missions.list().find((m) => m.id === mission.id)?.state, 'active');
  await delay(100);
  await h.send(id, 'Continue after the exit');
  await h.idle(id, 2);
  assert.deepEqual(h.log().filter((e) => e.method === 'start' || e.method === 'resume').map((e) => [e.method, e.session]),
    [['start', session], ['resume', session]]);
});

for (const host of ['codex', 'claude'] as const) {
  test(`${host} relays approvals and denials, remembers an exact grant and denies on stop`, async (t) => {
    const h = harness(t);
    await h.open();
    const start = await h.start(host, 'Approval first');
    const route = `/api/leads/${start.id}`;
    const waiting = () => until(() => h.get(start.id), (lead) => lead.state === 'waiting');
    const decide = (approvalId: string, decision: string) => h.post(`${route}/decide`, { approvalId, decision, message: 'User decision' }, true);
    const approval = (await waiting()).approvals[0];
    assert.match(approval.detail, /^echo repeat/);
    assert.equal((await h.call('GET', '/api/health')).active, 1);
    await assert.rejects(h.post('/api/shutdown', { ifIdle: true }), { status: 409 });
    await decide(approval.id, 'approve');
    await assert.rejects(decide(approval.id, 'deny'), LeadConflict);
    await h.idle(start.id, 1);
    await h.send(start.id, 'Approval second');
    await decide((await waiting()).approvals[0].id, 'deny');
    await h.idle(start.id, 2);
    await h.send(start.id, 'Approval third');
    const grant = (await waiting()).approvals[0];
    assert.equal(grant.canAllowForLead, true);
    await decide(grant.id, 'allow_for_lead');
    await h.idle(start.id, 3);
    await h.send(start.id, 'Approval fourth');
    await h.idle(start.id, 4);
    await h.send(start.id, 'Approval other');
    await waiting();
    const stopped = await h.post(`${route}/stop`, {}, true);
    assert.equal(stopped.state, 'idle');
    assert.equal(stopped.approvals.length, 0);
    const decisions = h.log().filter((e) => e.method === 'decided').map((e) => e.response.decision ?? e.response.behavior);
    assert.deepEqual(decisions, host === 'codex'
      ? ['accept', 'decline', 'accept', 'accept', 'cancel']
      : ['allow', 'deny', 'allow', 'allow', 'deny']);
  });
}

test('a turn cut twice by restart fails after one recovery, and a message continues', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('codex', 'Hold this turn');
  await until(() => h.get(id), (lead) => lead.state === 'working');
  h.restart();
  await until(h.log, (events) => events.filter((e) => e.method === 'turn/start').length === 2);
  h.restart();
  assert.equal((await h.get(id)).state, 'failed');
  await h.send(id, 'Continue after the failure');
  await h.idle(id, 2);
  const turns = h.log().filter((e) => e.method === 'turn/start');
  assert.equal(turns.length, 3);
  assert.match(turns[1].text, /Crew restarted.*Check the working tree/);
  assert.match(turns[1].text, /Hold this turn/);
  assert.doesNotMatch(turns[2].text, /Crew restarted/);
});

test('Claude Code reporting unsafe permissions never runs the tool', async (t) => {
  const h = harness(t, 'bypassPermissions');
  await h.open();
  const { id } = await h.start('claude');
  const lead = await until(() => h.get(id), (lead) => lead.state === 'failed');
  assert.match(lead.error, /bypassPermissions/);
  assert.ok(!h.log().some((e) => e.method === 'tool-ran'));
});

test('board credentials may start and message leads for opened folders but cannot open them', async (t) => {
  const h = harness(t);
  const input = { requestId: 'test', project: h.project, host: 'codex', text: 'Hello' };
  await assert.rejects(h.post('/api/projects/open', { path: h.project }, true), { status: 403 });
  await assert.rejects(h.post('/api/leads', input, true), { status: 400 });
  assert.equal((await h.open()).project, h.project);
  assert.deepEqual(h.events.at(-1), ['openedProjects', [h.project]]);
  h.restart();
  assert.deepEqual((await h.call('GET', '/api/state', undefined, true)).openedProjects, [h.project]);
  const saved = await h.post('/api/lead-default', { host: 'claude', effort: 'low' }, true);
  assert.deepEqual(saved, { host: 'claude', effort: 'low' });
  const { id } = await h.post('/api/leads', input, true);
  await h.idle(id, 1);
  await h.post(`/api/leads/${id}/messages`, { requestId: 'next', text: 'Continue' }, true);
  await h.idle(id, 2);
});

test('the composer can save and start a Claude lead with a listed model or a tier alias', async (t) => {
  const h = harness(t);
  await h.open();
  for (const model of ['fable', 'sonnet']) {
    const choice = { host: 'claude', model };
    assert.deepEqual(await h.post('/api/lead-default', choice, true), choice);
    const { id } = await h.post('/api/leads', { ...choice, project: h.project, requestId: model, text: 'Hello' }, true);
    assert.equal((await h.idle(id, 1)).model, model);
  }
});

test('messages arriving at startup and during a Claude approval run in order', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('claude', 'Approval first');
  await h.send(id, 'Message while starting');
  const waiting = await until(() => h.get(id), (lead) => lead.state === 'waiting');
  await h.send(id, 'Message while waiting');
  assert.equal(h.log().filter((event) => event.method === 'turn').length, 1);
  await h.post(`/api/leads/${id}/decide`, { approvalId: waiting.approvals[0].id, decision: 'approve' });
  const done = await h.idle(id, 3);
  assert.deepEqual(h.log().filter((event) => event.method === 'turn').map((event) => event.text),
    ['Approval first', 'Message while starting', 'Message while waiting']);
  assert.ok(done.entries.every((entry: any) => !entry.queued));
});

test('concurrent stops share the interruption and preserve a message arriving during stop', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('claude', 'Approval first');
  await until(() => h.get(id), (lead) => lead.state === 'waiting');
  const stop = `/api/leads/${id}/stop`;
  const results = await Promise.all([h.post(stop), h.post(stop), h.send(id, 'Message during stop')]);
  assert.equal(results[0].state, 'idle');
  assert.equal(results[1].state, 'idle');
  await h.idle(id, 2);
  assert.deepEqual(h.log().filter((event) => event.method === 'decided').map((event) => event.response.behavior), ['deny']);
  assert.deepEqual(h.log().filter((event) => event.method === 'turn').map((event) => event.text), ['Approval first', 'Message during stop']);
});

test('the HTTP daemon keeps a single start across restart and projects visible to a signed-in board', { timeout: 20_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-app-lead-daemon-'));
  const project = canonicalPath(fs.realpathSync(fs.mkdtempSync(path.join(home, 'project-'))));
  const gauge = fs.mkdtempSync(path.join(home, 'gauge-'));
  const log = path.join(home, 'protocol.jsonl');
  const bin = path.join(home, 'codex');
  writeFakeBin(bin, fakeCodex(log));
  const claude = path.join(home, 'claude');
  writeFakeBin(claude, fakeClaude(log, 'default'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ codex: { bin }, claude: { bin: claude }, antigravity: { enabled: false }, notify: false }));

  const reservation = net.createServer();
  let child: ChildProcess | undefined;
  let token = '';
  let origin = '';
  const api = (url: string, body?: object, credential = token) => fetch(origin + url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const stopDaemon = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'exit');
    try {
      const res = await api('/api/shutdown', {});
      await res.text();
      if (!res.ok) child.kill();
    } catch { child.kill(); }
    await closed;
  };
  t.after(async () => {
    await stopDaemon();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = reservation.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve, reject) => reservation.close((err) => err ? reject(err) : resolve()));
  origin = `http://127.0.0.1:${port}`;

  const boot = async () => {
    const daemon = spawn(process.execPath, ['plugin/bridge/daemon.ts'], {
      env: { ...process.env, CREW_HOME: home, CREW_PORT: String(port), CREW_AGENTGAUGE_DIR: gauge },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    child = daemon;
    let output = '';
    daemon.stdout.on('data', (bytes) => { output += String(bytes); });
    daemon.stderr.on('data', (bytes) => { output += String(bytes); });
    await until(async () => {
      if (daemon.exitCode !== null) assert.fail(output);
      try { return (await api('/api/health')).json(); }
      catch { return null; }
    }, (health) => health?.pid === daemon.pid);
    token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
    const ticket = await (await api('/api/session/ticket', {})).json();
    const { credential } = await (await api('/api/session', ticket)).json();
    assert.equal(typeof credential, 'string');
    return credential as string;
  };

  let board = await boot();
  const input = { project, requestId: 'same-start', host: 'codex', text: 'Hello from HTTP' };
  assert.equal((await api('/api/projects/open', { path: project }, board)).status, 403);
  assert.equal((await api('/api/leads', input, board)).status, 400);
  assert.equal((await api('/api/projects/open', { path: project })).status, 200);
  const start = () => api('/api/leads', input, board).then((res) => res.json());
  const [first, second] = await Promise.all([start(), start()]);
  assert.equal(second.id, first.id);
  const lead = await until(() => api(`/api/leads/${first.id}`, undefined, board).then((res) => res.json()), (lead) => lead.state === 'idle');
  await stopDaemon();
  board = await boot();
  assert.equal((await start()).session, lead.session);
  const state = await (await api('/api/state', undefined, board)).json();
  assert.deepEqual(state.openedProjects, [project]);
  assert.deepEqual(state.leads.map((lead: any) => lead.id), [lead.id]);
  assert.equal(state.leadHosts.codex.available, true);
  assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('"method":"thread/start"')).length, 1);

  const stream = await api('/api/stream', undefined, board);
  const reader = stream.body!.getReader();
  let frame = '';
  const decoder = new TextDecoder();
  try {
    while (!frame.includes('\n\n')) {
      const part = await reader.read();
      assert.equal(part.done, false);
      frame += decoder.decode(part.value, { stream: true });
    }
    assert.match(frame, /^event: state\n/);
    assert.deepEqual(JSON.parse(frame.split('\n')[1].slice('data: '.length)).openedProjects, [project]);
  } finally { await reader.cancel(); }
});

test('Codex relays file, permission and MCP requests and completes an unknown request with an error', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('codex', 'File');
  for (const [index, request] of ['File', 'Permission', 'MCP'].entries()) {
    if (index) await h.send(id, request);
    const waiting = await until(() => h.get(id), (lead) => lead.state === 'waiting');
    const [approval] = waiting.approvals;
    await h.post(`/api/leads/${id}/decide`, { approvalId: approval.id, decision: 'approve' });
    await h.idle(id, index + 1);
  }
  await h.send(id, 'Unknown');
  const ended = await h.idle(id, 4);
  const answers = h.log().filter((event) => event.method === 'decided');
  assert.deepEqual(answers.slice(0, 3).map((event) => event.response), [
    { decision: 'accept' },
    { permissions: { network: { enabled: true } }, scope: 'turn' },
    { action: 'accept', content: {}, _meta: null },
  ]);
  assert.equal(answers[3].error.code, -32601);
  assert.ok(ended.entries.some((entry: any) => entry.kind === 'error' && /item\/newProtocol/.test(entry.text)));
});

test('a Codex approval shows the whole action, and one too long to show is declined', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('codex');
  await h.idle(id, 1);
  for (const [index, request] of ['Long command', 'Long files', 'Long permission', 'Long MCP'].entries()) {
    await h.send(id, request);
    const [approval] = (await until(() => h.get(id), (lead) => lead.state === 'waiting')).approvals;
    assert.match(approval.detail, /END/, request);
    assert.doesNotMatch(approval.detail, /truncated/, request);
    await h.post(`/api/leads/${id}/decide`, { approvalId: approval.id, decision: 'deny' });
    await h.idle(id, index + 2);
  }
  await h.send(id, 'Huge command');
  await h.idle(id, 6);
  assert.deepEqual(h.log().filter((event) => event.method === 'decided').at(-1).response, { decision: 'decline' });
});

test('Claude opens an approval turn after its background task, ahead of queued messages and news', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('claude', 'Run a background task');
  const waiting = await until(() => h.get(id), (lead) => lead.state === 'waiting');
  assert.equal(waiting.turns, 2);
  assert.equal(waiting.latest, 'Background follow-up');
  assert.equal((await h.call('GET', '/api/health')).active, 1);
  await assert.rejects(h.post('/api/shutdown', { ifIdle: true }), { status: 409 });
  assert.deepEqual(waiting.entries.filter((entry: any) => entry.kind === 'user' || entry.kind === 'crew').map((entry: any) => entry.text),
    ['Run a background task']);
  h.news(waiting.session, 'cx-000005');
  await h.send(id, 'Message during background work');
  await delay(2300);
  assert.equal((await h.get(id)).entries.at(-1).queued, true);
  assert.equal(h.log().filter((event) => event.method === 'turn').length, 1);
  await h.post(`/api/leads/${id}/decide`, { approvalId: waiting.approvals[0].id, decision: 'approve' });
  const after = await h.idle(id, 4);
  assert.deepEqual(h.log().filter((event) => ['turn', 'background-result'].includes(event.method)).map((event) => event.text ?? event.method).slice(0, 3),
    ['Run a background task', 'background-result', 'Message during background work']);
  assert.equal(after.entries.filter((entry: any) => entry.kind === 'crew').length, 1);
  assert.deepEqual(h.claude.recentPrompts(waiting.session).map((prompt) => prompt.text), ['Run a background task', 'Message during background work']);
});

test('a turn Claude opens for another reason ends with its own result', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('claude', 'Wake up later');
  await until(() => h.get(id), (lead) => lead.latest === 'Woke up' && lead.state === 'idle');
  await h.send(id, 'Next message');
  assert.equal((await h.idle(id, 3)).latest, 'Claude response');
});

test('a sub-agent that outlives the turn edits the project and asks for the rest', async (t) => {
  const h = harness(t);
  await h.open();
  const file = (...parts: string[]) => path.join(h.project, ...parts);
  const { id } = await h.start('claude', `Ask between turns ${JSON.stringify([
    ['Edit', { file_path: file('a.ts'), old_string: 'a', new_string: 'b' }],
    ['Bash', { command: 'npm test', description: 'Harmless' }],
    ['Write', { file_path: file('.claude', 'settings.local.json'), content: '{"permissions":\n{}}' }],
    ['mcp__ssh__exec', { host: 'prod', command: 'uptime', sudo: true }],
    ['Bash', { command: `echo ${'x'.repeat(70_000)}` }],
  ])}`);
  const waiting = await until(() => h.get(id), (lead) => lead.approvals.length === 3);
  assert.equal(waiting.state, 'waiting');
  assert.deepEqual(waiting.approvals.map((approval: any) => approval.detail), [
    'npm test',
    `file_path: ${file('.claude', 'settings.local.json')}\ncontent:\n{"permissions":\n{}}`,
    'command: uptime\nhost: prod\nsudo: true',
  ]);
  const decided = () => h.log().filter((event) => event.method === 'decided').map((event) => event.response.behavior);
  await until(decided, (all) => all.length === 2);
  assert.deepEqual(decided(), ['allow', 'deny']);
  await h.post(`/api/leads/${id}/decide`, { approvalId: waiting.approvals[0].id, decision: 'approve' });
  await h.post(`/api/leads/${id}/decide`, { approvalId: waiting.approvals[1].id, decision: 'deny' });
  assert.equal((await h.get(id)).state, 'waiting');
  assert.equal((await h.post(`/api/leads/${id}/stop`, {})).state, 'idle');
  const stopped = await h.get(id);
  assert.deepEqual(stopped.approvals, []);
  assert.deepEqual(decided(), ['allow', 'deny', 'allow', 'deny', 'deny']);
});

test('a message the host never read goes out with the next one', async (t) => {
  const h = harness(t);
  await h.open();
  const home = path.dirname(h.project);
  const bin = path.join(home, 'claude');
  writeFakeBin(bin, 'process.exit(1);');
  const { id } = await h.start('claude', 'Build the thing');
  const failed = await until(() => h.get(id), (lead) => lead.state === 'failed');
  assert.equal(failed.entries[0].queued, true);
  writeFakeBin(bin, fakeClaude(path.join(home, 'protocol.jsonl'), 'default'));
  await h.send(id, 'Try again');
  await h.idle(id, 3);
  assert.deepEqual(h.log().filter((event) => event.method === 'turn').map((event) => event.text), ['Build the thing', 'Try again']);
});

test('a command that Claude reports as a task inside a turn opens no background turn after it', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('claude', 'Run a long command');
  await h.idle(id, 1);
  await h.send(id, 'Next message');
  const lead = await h.idle(id, 2);
  assert.deepEqual(lead.entries.filter((entry: any) => entry.kind === 'lead').map((entry: any) => entry.text), ['Claude response', 'Claude response']);
});

test('a Claude background result crossing a user input leaves that input running until its own result', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('claude', 'Run a crossing background task');
  await h.idle(id, 1);
  await h.send(id, 'Crossing message');
  await until(h.log, (events) => events.some((event) => event.method === 'background-result'));
  await h.send(id, 'After the crossing');
  const lead = await h.idle(id, 4);
  assert.deepEqual(lead.entries.filter((entry: any) => entry.kind === 'lead').map((entry: any) => entry.text),
    ['Started the background task', 'Background follow-up', 'Answer to Crossing message', 'Claude response']);
  const trace = h.log();
  assert.ok(trace.findIndex((event) => event.method === 'user-result') < trace.findIndex((event) => event.text === 'After the crossing'));
});

test('Claude background turns resume after a restart and can be stopped with an approval open', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('claude', 'Run a background task');
  const waiting = () => until(() => h.get(id), (lead) => lead.state === 'waiting');
  await waiting();
  h.restart();
  const resumed = await h.idle(id, 2);
  assert.equal(resumed.entries.filter((entry: any) => entry.kind === 'user').length, 1);
  assert.match(h.log().filter((event) => event.method === 'turn').at(-1).text, /Crew restarted.*Check the working tree/);
  await h.send(id, 'Run a background task', 'run-another');
  const active = await waiting();
  assert.equal(active.turns, 4);
  assert.equal((await h.post(`/api/leads/${id}/stop`)).state, 'idle');
  assert.equal(h.log().filter((event) => event.method === 'decided').at(-1).response.behavior, 'deny');
  assert.ok(h.log().some((event) => event.method === 'interrupt'));
});

test('a Codex file approval names the files even when its item arrives in the same read, and is declined without them', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('codex', 'Change a file');
  for (const [turn, text] of [[2, 'Change a file from a sub-agent'], [3, 'Change a file unnamed']] as const) {
    const { approvals } = await until(() => h.get(id), (lead) => lead.state === 'waiting');
    assert.equal(approvals[0].detail, 'Write files: /outside/file');
    await h.post(`/api/leads/${id}/decide`, { approvalId: approvals[0].id, decision: 'approve' });
    await h.idle(id, turn - 1);
    await h.send(id, text);
  }
  const lead = await h.idle(id, 3);
  assert.deepEqual(h.log().filter((event) => event.method === 'decided').map((event) => event.response.decision), ['accept', 'accept', 'decline']);
  assert.ok(lead.entries.some((entry: any) => entry.kind === 'error' && /did not name its files/.test(entry.text)));
});

test('a Codex lead whose first turn never opened starts a new thread instead of resuming', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('codex', 'Exit before the first turn');
  await until(() => h.get(id), (lead) => lead.state === 'failed');
  await assert.rejects(h.post(`/api/leads/${id}/release`), /no session to resume/);
  await h.send(id, 'Try again');
  const { turns } = await until(() => h.get(id), (lead) => lead.state === 'idle' && !lead.entries.some((entry: any) => entry.queued));
  assert.deepEqual(h.log().filter((event) => event.method.startsWith('thread/')).map((event) => event.method), ['thread/start', 'thread/start']);
  h.restart();
  await h.send(id, 'After a restart');
  await h.idle(id, turns + 1);
  assert.equal(h.log().filter((event) => event.method === 'thread/resume').length, 1);
});

test('a message that reaches a Claude process on its way out is sent again', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('claude', 'Read nothing after this');
  await h.idle(id, 1);
  await h.send(id, 'Unread');
  const failed = await until(() => h.get(id), (lead) => lead.state === 'failed');
  assert.equal(failed.entries.find((entry: any) => entry.text === 'Unread').queued, true);
  await h.send(id, 'Next');
  await h.idle(id, 4);
  assert.deepEqual(h.log().filter((event) => event.method === 'turn').map((event) => event.text), ['Read nothing after this', 'Unread', 'Next']);
});

test('a message unread through two restarts goes out with the next one, and stopping does not send it', async (t) => {
  const h = harness(t);
  await h.open();
  const home = path.dirname(h.project);
  const bin = path.join(home, 'claude');
  writeFakeBin(bin, 'setInterval(() => {}, 1000);');
  const { id } = await h.start('claude', 'Build the thing');
  h.restart();
  h.restart();
  assert.equal((await h.get(id)).state, 'failed');
  assert.ok(h.events.some(([type, data]) => type === 'attention' && (data as any).kind === 'error'));
  writeFakeBin(bin, fakeClaude(path.join(home, 'protocol.jsonl'), 'default'));
  assert.equal((await h.post(`/api/leads/${id}/stop`)).state, 'failed');
  await delay(400);
  assert.equal((await h.get(id)).state, 'failed');
  await h.send(id, 'Try again');
  await until(() => h.get(id), (lead) => lead.state === 'idle' && !lead.entries.some((entry: any) => entry.queued));
  assert.deepEqual(h.log().filter((event) => event.method === 'turn').map((event) => event.text), ['Build the thing', 'Try again']);
});

test('Claude reads Crew\'s own skill files unasked, and its rule files and nested repositories need approval', async (t) => {
  const h = harness(t);
  await h.open();
  const file = (...parts: string[]) => path.join(h.project, ...parts);
  fs.mkdirSync(file('.claude'));
  fs.mkdirSync(file('nested', '.git'), { recursive: true });
  fs.writeFileSync(file('shared.json'), '{}');
  if (process.platform !== 'win32') fs.symlinkSync(file('shared.json'), file('.claude', 'settings.json'));
  const skill = path.join(import.meta.dirname, '..', 'plugin', 'skills', 'run', 'SKILL.md');
  const { id } = await h.start('claude', `Ask between turns ${JSON.stringify([
    ['Read', { file_path: skill }],
    ['Edit', { file_path: skill }],
    ['Write', { file_path: file('.claude', 'settings.json') }],
    ['Write', { file_path: file('nested', '.GIT', 'config') }],
    ['Write', { file_path: file('nested', 'a.ts') }],
  ])}`);
  const waiting = await until(() => h.get(id), (lead) => lead.approvals.length === 3);
  assert.deepEqual(waiting.approvals.map((approval: any) => approval.detail.replace(/^file_path: /, '')),
    [skill, file('.claude', 'settings.json'), file('nested', '.GIT', 'config')]);
  const allowed = await until(() => h.log().filter((event) => event.method === 'decided'), (all) => all.length === 2);
  assert.deepEqual(allowed.map((event) => event.response.behavior), ['allow', 'allow']);
  // Several open at once are announced once.
  assert.equal(h.events.filter(([type]) => type === 'attention').length, 1);
});

test('a sub-agent still running between turns keeps the daemon from replacing itself', async (t) => {
  const h = harness(t);
  await h.open();
  const { id } = await h.start('claude', 'Ask between turns []');
  await h.idle(id, 1);
  assert.equal(h.leads.activeCount, 1);
  await h.post(`/api/leads/${id}/release`);
  assert.equal(h.leads.activeCount, 0);
});

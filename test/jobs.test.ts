import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { canonicalPath, resolveConfig } from '../plugin/bridge/config.ts';
import type { Config } from '../plugin/bridge/config.ts';
import { leadContext } from '../plugin/bridge/instructions.ts';
import { autoResumesLeft, followUps, jobRole, Jobs, outOfScope, parseOutcome } from '../plugin/bridge/jobs.ts';
import type { Adapter, CrewEvent, Job, JobCtl, JobSpec, Probe, ReviewTarget } from '../plugin/bridge/jobs.ts';
import { describe, needsLead, outcomeContradiction } from '../plugin/bridge/render.ts';
import { tierModel } from '../plugin/bridge/tiers.ts';
import type { Usage, UsageStatus } from '../plugin/bridge/usage.ts';
import { checkLine, runCheck, windowsSandboxArgs } from '../plugin/bridge/check.ts';

/** Where the bridge can hold a check to the worker's limits: macOS's sandbox-exec, or Codex's sandbox on Windows. */
const checkProbe = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-check-probe-')));
const SANDBOXED = await runCheck('true', checkProbe, checkProbe, [])
  .then((result) => !result.skipped)
  .finally(() => fs.rmSync(checkProbe, { recursive: true, force: true }));

const config = resolveConfig({ notify: false, codex: { bin: 'codex', approvalPolicy: 'never', approvalsReviewer: 'auto_review' } });

function tempRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-test-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  // Tests block a branch with a loose `refs/heads/<branch>.lock`, which only the files backend has, whatever the
  // user's init.defaultRefFormat is.
  git('-c', 'init.defaultRefFormat=files', 'init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  // Checked-out files must match what the tests wrote, whatever the user's autocrlf setting is.
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  return dir;
}

/** Adapter whose behavior each test scripts through `onStart`. */
function harness(onStart: (ctl: JobCtl) => void, readConfig: () => Config = () => config) {
  const calls: string[] = [];
  const adapter: Adapter = {
    start: async (ctl) => {
      ctl.session('session-1');
      onStart(ctl);
    },
    reply: async (ctl, message) => {
      calls.push(`reply:${message}`);
      ctl.done('second report');
    },
    answer: async (ctl, approve, _message, opts) => {
      calls.push(`answer:${approve}${opts?.forJob ? ':forJob' : ''}`);
      ctl.resumed();
      ctl.done('after decision');
    },
    cancel: async () => {
      calls.push('cancel');
    },
    shutdown: () => {},
  };
  const events: CrewEvent[] = [];
  const attention: string[] = [];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-'));
  const jobs = new Jobs(home, readConfig, { codex: adapter, antigravity: adapter, claude: adapter }, {
    onEvent: (e) => events.push(e),
    onJob: () => {},
    onAttention: (_job, kind) => attention.push(kind),
  });
  return { adapter, jobs, calls, events, attention, home };
}

function acknowledge(jobs: Jobs, job: Job): void {
  job.lead = 'test-lead';
  const offer = jobs.delivery.offer(job.lead, { ids: [job.id] });
  if (offer) jobs.delivery.ack(job.lead, offer.receipt);
}

async function settled(jobs: Jobs, job: Job): Promise<Job> {
  while (job.state === 'running') await jobs.wait(job.id, job.seq, 2000);
  return job;
}

test('a turn budget interrupts once, reports a resumable failure, and starts fresh after reply', async (t) => {
  const repo = tempRepo();
  let worker!: JobCtl;
  const h = harness((ctl) => { worker = ctl; });
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  const job = await h.jobs.create({ kind: 'delegate', cwd: repo, task: 'edit', difficulty: 'routine' });
  h.adapter.cancel = async () => { h.calls.push('cancel'); worker.cancelled(); };
  const total = 60_000_002;
  worker.tokens(total, { input: total, cachedInput: 0, output: 0 });
  worker.done('late completion');
  await settled(h.jobs, job);
  assert.deepEqual(h.calls, ['cancel']);
  assert.deepEqual([job.state, job.error?.budget, job.error?.limit, job.sessionId], ['failed', true, false, 'session-1']);
  assert.match(job.error!.message, /token cap of 60000000.*60000002/);
  assert.deepEqual(job.news!.map((n) => n.kind), ['failed']);
  assert.ok(fs.existsSync(job.worktree!.path));
  h.adapter.reply = async (ctl) => { worker = ctl; };
  await h.jobs.reply(job.id, { message: 'continue' });
  worker.tokens(total + 2, { input: total + 2, cachedInput: 0, output: 0 });
  assert.equal(job.tokenUse?.turn, 2);
  assert.equal(job.state, 'running');
  job.turnStartedAt = Date.now() - 121 * 60_000;
  (h.jobs as any).checkStalls();
  await settled(h.jobs, job);
  assert.match(job.error!.message, /wall-clock cap of 120 minutes.*72\d\d seconds/);
  assert.equal(job.turns, 2);
});

test("the user's turn token budget replaces the difficulty's cap within one sweep, and unlimited sets none", async (t) => {
  let worker!: JobCtl;
  let budget: Config['turnTokenBudget'] = 5_000_000;
  const h = harness((ctl) => { worker = ctl; }, () => ({ ...config, turnTokenBudget: budget }));
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
  h.adapter.cancel = async () => { h.calls.push('cancel'); worker.cancelled(); };
  const job = await h.jobs.create({ kind: 'delegate', cwd: h.home, isolation: 'in_place', task: 'edit', difficulty: 'hard' });
  budget = 'unlimited';
  (h.jobs as any).checkStalls();
  worker.tokens(500_000_000, { input: 500_000_000, cachedInput: 0, output: 0 });
  assert.deepEqual([job.state, h.calls], ['running', []]);
  // Lowered below what the running turn already used, the cap stops it at the next sweep.
  budget = 1_000_000;
  (h.jobs as any).checkStalls();
  await settled(h.jobs, job);
  assert.deepEqual(h.calls, ['cancel']);
  assert.match(job.error!.message, /token cap of 1000000 reached \(500000000 tokens observed\)/);
});

for (const raised of [5_000_000, 'unlimited'] as const) {
  test(`a pending budget stop is dropped when the token cap becomes ${raised}`, async (t) => {
    let worker!: JobCtl;
    let budget: Config['turnTokenBudget'] = 1_000_000;
    const h = harness((ctl) => { worker = ctl; }, () => ({ ...config, turnTokenBudget: budget }));
    t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
    const job = await h.jobs.create({ kind: 'delegate', cwd: h.home, isolation: 'in_place', task: 'edit' });
    h.adapter.cancel = async () => { h.calls.push('cancel'); throw new Error('interrupt unconfirmed'); };
    worker.tokens(2_000_000, { input: 2_000_000, cachedInput: 0, output: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    budget = raised;
    (h.jobs as any).checkStalls();
    assert.deepEqual(h.calls, ['cancel']);
    assert.equal((h.jobs as any).budgetStops.has(job.id), false);
    assert.equal(job.state, 'running');
  });
}

test('a long gap between sweeps pauses the wall-clock budget', async (t) => {
  const h = harness(() => {});
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await h.jobs.create({ kind: 'delegate', cwd: h.home, isolation: 'in_place', task: 'edit' });
  let now = job.createdAt;
  t.mock.method(Date, 'now', () => now);
  job.turnStartedAt = now - 179 * 60_000;
  (h.jobs as any).checkStalls();
  now += 12 * 60 * 60_000;
  (h.jobs as any).checkStalls();
  assert.deepEqual(h.calls, []);
  for (let i = 0; i < 3; i++) {
    now += 15_000;
    (h.jobs as any).checkStalls();
  }
  await settled(h.jobs, job);
  assert.equal(job.error?.budget, true);
  assert.match(job.error!.message, /10800 seconds observed/);
});

test('the turn budget pauses for user decisions and resumes with the remaining running time', async (t) => {
  let worker!: JobCtl;
  const h = harness((ctl) => { worker = ctl; });
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await h.jobs.create({ kind: 'delegate', cwd: h.home, isolation: 'in_place', task: 'edit' });
  let now = job.createdAt;
  t.mock.method(Date, 'now', () => now);
  const minute = 60_000;
  for (let elapsed = 0; elapsed < 30 * minute; elapsed += 15_000) {
    now += 15_000;
    worker.activity();
    (h.jobs as any).checkStalls();
  }
  worker.waiting('approval', 'Run the check?');
  const approval = job.waiting!.id;
  now += 12 * 60 * minute;
  (h.jobs as any).checkStalls();
  assert.deepEqual(h.calls, []);
  assert.equal(job.waiting?.id, approval);

  // Adapters can present the next queued request without resuming in between.
  h.adapter.answer = async (ctl) => ctl.waiting('question', 'Which file?');
  await h.jobs.reply(job.id, { request_id: approval, decision: 'approve' });
  now += 10 * minute;
  h.adapter.answer = async (ctl) => ctl.resumed();
  await h.jobs.reply(job.id, { request_id: job.waiting!.id, message: 'app.js' });
  (h.jobs as any).checkStalls();
  for (let elapsed = 0; elapsed < 150 * minute - 1; elapsed += 15_000) {
    now += Math.min(15_000, 150 * minute - 1 - elapsed);
    worker.activity();
    (h.jobs as any).checkStalls();
  }
  assert.deepEqual(h.calls, []);
  assert.equal(job.state, 'running');

  now += 1;
  (h.jobs as any).checkStalls();
  assert.deepEqual(h.calls, ['cancel']);
  await settled(h.jobs, job);
  assert.equal(job.error?.budget, true);
  assert.match(job.error!.message, /wall-clock cap of 180 minutes reached \(10800 seconds observed\)/);

  h.adapter.reply = async (ctl) => { worker = ctl; };
  await h.jobs.reply(job.id, { message: 'continue' });
  now += 180 * minute;
  worker.done('finished');
  await settled(h.jobs, job);
  assert.deepEqual([job.state, job.error, job.report], ['done', null, 'finished']);
});

test('a worker finishing after its last token update keeps its report and result', async (t) => {
  let worker!: JobCtl;
  const h = harness((ctl) => { worker = ctl; });
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await h.jobs.create({ kind: 'delegate', cwd: h.home, isolation: 'in_place', task: 'edit' });
  worker.touched(path.join(job.cwd, 'app.js'));
  worker.tokens(80_000_001, { input: 80_000_001, cachedInput: 0, output: 0 });
  worker.done('finished');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([job.state, job.error, job.report, job.result?.files], ['done', null, 'finished', ['app.js']]);
  assert.deepEqual(job.news!.map((n) => n.kind), ['done']);
});

for (const waiting of [false, true]) {
  test(`manual cancel settles a pending budget stop while ${waiting ? 'waiting' : 'running'}`, async (t) => {
    let worker!: JobCtl;
    const h = harness((ctl) => { worker = ctl; });
    t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
    const job = await h.jobs.create({ kind: 'delegate', cwd: h.home, isolation: 'in_place', task: 'edit' });
    h.adapter.cancel = async () => { throw new Error('interrupt unconfirmed'); };
    worker.tokens(80_000_001, { input: 80_000_001, cachedInput: 0, output: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    if (waiting) worker.waiting('approval', 'Run?');
    h.adapter.cancel = async (ctl) => { if (!waiting) ctl.cancelled(); };
    await h.jobs.cancel(job.id);
    assert.deepEqual([job.state, job.error?.budget, job.waiting], ['failed', true, null]);
    assert.equal(job.news!.filter((n) => n.kind === 'failed').length, 1);
  });
}

test('a budget stop starts removal of a review snapshot', async (t) => {
  const repo = tempRepo();
  let worker!: JobCtl;
  const h = harness((ctl) => { worker = ctl; });
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  const job = await h.jobs.create({ kind: 'review', cwd: repo, runsApp: true, review: { target: { type: 'commit', sha: 'HEAD' }, mode: 'adversarial' } });
  const snapshot = job.worktree!.path;
  const released: string[] = [];
  h.adapter.release = async (ctl) => { released.push(ctl.job.worktree!.path); };
  worker.tokens(80_000_001, { input: 80_000_001, cachedInput: 0, output: 0 });
  await settled(h.jobs, job);
  await (h.jobs as any).snapshots.get(job.id);
  assert.equal(job.error?.budget, true);
  assert.deepEqual(released, [snapshot]);
});

test('a failed include hint leaves the worker and its worktree available', async (t) => {
  const repo = tempRepo();
  const h = harness(() => {});
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
  fs.writeFileSync(path.join(repo, '.env'), '');
  fs.writeFileSync(path.join(h.home, 'worktree-preflight'), 'not a directory');
  const job = await h.jobs.create({ kind: 'delegate', cwd: repo, task: 'edit' });
  assert.deepEqual([job.state, job.sessionId, fs.existsSync(job.worktree!.path)], ['running', 'session-1', true]);
  await h.jobs.cancel(job.id);
});

test('concurrent base checks share one run and a later run reads current includes', async (t) => {
  const repo = tempRepo();
  const h = harness(() => {});
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), '.env\n');
  const env = path.join(repo, '.env');
  fs.writeFileSync(env, '0');
  let runs = 0;
  (h.jobs as any).runJobCheck = async (command: string, cwd: string) => {
    runs++;
    return { command, exit: Number(fs.readFileSync(path.join(cwd, '.env'), 'utf8')), timedOut: false, ms: 1, output: '', sandboxed: true };
  };
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const compare = () => (h.jobs as any).compareBase(repo, sha, 'read env', false, 'codex', new AbortController().signal);
  const first = await Promise.all([compare(), compare()]);
  assert.deepEqual(first.map((base) => base.exit), [0, 0]);
  assert.equal(runs, 1);
  fs.writeFileSync(env, '1');
  assert.equal((await compare()).exit, 1);
  assert.equal(runs, 2);
});

test('bridge compares checks on detached bases and sends at most one automatic fix before publishing', async (t) => {
  const repo = tempRepo();
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  fs.mkdirSync(path.join(repo, 'node_modules'));
  let refuse = false;
  const h = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'app.js'), 'broken\n');
    if (refuse) ctl.refused('edit elsewhere', 'outside the workspace');
    ctl.done('first report');
  });
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  const bases: string[] = [];
  (h.jobs as any).runJobCheck = async (command: string, cwd: string, network: boolean, codex: string) => {
    const broken = fs.readFileSync(path.join(cwd, 'app.js'), 'utf8') === 'broken\n';
    if (broken && command === 'rewrite') fs.writeFileSync(path.join(cwd, 'app.js'), 'generated\n');
    if (!broken) {
      bases.push(cwd);
      assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' }).trim(), 'HEAD');
      assert.equal(network, false);
      assert.equal(codex, config.codex.bin);
      if (command === 'unavailable') throw new Error('test sandbox unavailable');
    }
    return { command, exit: broken || command === 'always fails' ? 1 : 0, timedOut: false, ms: 15, output: broken ? 'job assertion' : 'base assertion', sandboxed: true };
  };
  const create = (check: string) => h.jobs.create({ kind: 'delegate', cwd: repo, check, task: 'edit' }).then((job) => settled(h.jobs, job));
  const inherited = await create('always fails');
  assert.equal(inherited.turns, 1);
  assert.equal(inherited.receipts![0].base!.exit, 1);
  assert.equal(inherited.receipts![0].base!.output, 'base assertion');
  assert.match(describe(inherited), /also fails on the base commit \(exit 1\)\. Compare the failures\./);
  assert.match(describe(inherited), /base check output \(end\):\n  base assertion/);
  assert.match(describe(inherited), /check output \(end\):\n  job assertion/);
  assert.doesNotMatch(describe(inherited), /predates/);
  assert.match(inherited.notes.join('\n'), /node_modules.*\.worktreeinclude/);
  refuse = true;
  const declined = await create('regression');
  assert.equal(declined.turns, 1);
  assert.match(describe(declined), /passes on the base commit/);
  assert.doesNotMatch(declined.notes.join('\n'), /list them in .worktreeinclude/);
  refuse = false;
  const stale = await create('rewrite');
  assert.match(stale.receipts![0].stale!, /changed app.js/);
  assert.deepEqual([stale.turns, stale.receipts![0].base?.exit, stale.autoFixTurn], [1, 0, undefined]);
  const send = h.adapter.reply;
  h.adapter.reply = async (ctl, message) => {
    const saved = JSON.parse(fs.readFileSync(path.join(h.home, 'jobs.json'), 'utf8')).jobs.find((job: Job) => job.id === ctl.job.id);
    assert.deepEqual([saved.turns, saved.autoFixTurn], [2, 2]);
    await send(ctl, message);
  };
  const fix = await create('regression');
  assert.deepEqual(fix.receipts!.map((r) => [r.turn, r.base?.exit]), [[1, 0], [2, 0]]);
  assert.equal(fix.autoFixTurn, 2);
  assert.equal(followUps(fix), 0);
  assert.deepEqual(fix.news!.map((n) => n.kind), ['done']);
  assert.match(fix.news![0].reason, /automatic fix turn 2/i);
  assert.equal(h.jobs.eventsFor(fix.id, 0).find((e) => e.kind === 'done')!.detail, fix.news![0].reason);
  assert.equal(h.calls.length, 1);
  assert.match(h.calls[0], /without weakening the check[^]*regression[^]*job assertion/);
  const unavailable = await create('unavailable');
  assert.equal(unavailable.turns, 1);
  assert.match(describe(unavailable), /Base check unavailable: test sandbox unavailable/);
  assert.equal(bases.length, 6);
  for (const cwd of bases) assert.ok(!fs.existsSync(cwd));
  assert.doesNotMatch(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }), /detached/);
});

test('a fresh usage window cannot resume a job stopped by a spend cap', async (t) => {
  const repo = tempRepo();
  const h = harness((ctl) => ctl.fail('project spend cap', { limit: true, fixedLimit: true }),
    () => ({ ...config, projects: { [canonicalPath(repo)]: { autoResume: true } } }));
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  const job = await h.jobs.create({ kind: 'delegate', cwd: repo, mission: 'm', task: 'edit' });
  await h.jobs.resumeLimited({ generatedAt: Date.now(), source: 'agentgauge', providers: [
    { agent: job.agent, reason: '', capturedAt: job.endedAt! + 1, status: 'ok', plan: null, windows: [] },
  ] }, () => true);
  await settled(h.jobs, job);
  assert.deepEqual([job.state, job.turns, job.error?.limit, job.error?.fixedLimit], ['failed', 1, true, true]);
  assert.deepEqual(h.calls, []);
});

test('a fresh usage reading resumes only a limited job in an opted-in active mission', async (t) => {
  const repo = tempRepo();
  let enabled = false;
  const h = harness((ctl) => ctl.fail('out of usage', { limit: true }), () => ({ ...config, projects: { [canonicalPath(repo)]: { autoResume: enabled } } }));
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  const project = path.join(repo, 'subfolder');
  fs.mkdirSync(project);
  const job = await h.jobs.create({ kind: 'delegate', cwd: project, project, mission: 'm', task: 'edit' });
  assert.notEqual(job.project, job.root);
  const read = (status: UsageStatus, capturedAt = job.endedAt! + 1): Usage => ({ generatedAt: Date.now(), source: 'agentgauge',
    providers: [{ agent: job.agent, reason: '', capturedAt, status, plan: null, windows: [] }] });
  await h.jobs.resumeLimited(read('ok'), () => true);
  enabled = true;
  await h.jobs.resumeLimited(read('ok'), () => false);
  let active = true;
  const closing = h.jobs.resumeLimited(read('ok'), () => active);
  active = false;
  await closing;
  for (const status of ['exhausted', 'stale', 'unknown'] as const) await h.jobs.resumeLimited(read(status), () => true);
  await h.jobs.resumeLimited(read('ok', job.endedAt!), () => true);
  job.state = 'cancelled';
  await h.jobs.resumeLimited(read('ok'), () => true);
  job.state = 'failed';
  job.error!.limit = false;
  await h.jobs.resumeLimited(read('ok'), () => true);
  job.error!.limit = true;
  delete job.mission;
  await h.jobs.resumeLimited(read('ok'), () => true);
  job.mission = 'm';
  const worktree = job.worktree!;
  job.worktree = { ...worktree, path: path.join(repo, 'missing') };
  await h.jobs.resumeLimited(read('ok'), () => true);
  job.worktree = worktree;
  job.sessionId = null;
  await h.jobs.resumeLimited(read('ok'), () => true);
  job.sessionId = 'session-1';
  assert.equal(job.turns, 1);
  const send = h.adapter.reply;
  h.adapter.reply = async (ctl, message) => {
    const saved = JSON.parse(fs.readFileSync(path.join(h.home, 'jobs.json'), 'utf8')).jobs.find((item: Job) => item.id === job.id);
    assert.deepEqual([saved.state, saved.autoResumes], ['running', 1]);
    await send(ctl, message);
  };
  const fresh = read('tight');
  await Promise.all([1, 2].map(() => h.jobs.resumeLimited(fresh, () => true)));
  await settled(h.jobs, job);
  await h.jobs.resumeLimited(fresh, () => true);
  assert.deepEqual(h.calls, ['reply:Your usage limit has reset; continue where you stopped.']);
  assert.equal(job.turns, 2);
  assert.equal(followUps(job), 0);
});

test('three automatic usage resumes leave further retries to the lead', async (t) => {
  const repo = tempRepo();
  const limited = (ctl: JobCtl) => ctl.fail('still out of model usage', { limit: true });
  const h = harness(limited, () => ({ ...config, projects: { [canonicalPath(repo)]: { autoResume: true } } }));
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  h.adapter.reply = async (ctl) => limited(ctl);
  const job = await h.jobs.create({ kind: 'delegate', cwd: repo, mission: 'm', task: 'edit' });
  for (let i = 0; i < 5; i++) {
    await h.jobs.resumeLimited({ generatedAt: Date.now(), source: 'agentgauge', providers: [
      { agent: job.agent, reason: '', capturedAt: job.endedAt! + 1, status: 'ok', plan: null, windows: [] },
    ] }, () => true);
  }
  assert.deepEqual([job.state, job.autoResumes, job.turns], ['failed', 3, 4]);
  assert.equal(autoResumesLeft(job), false, 'the lead is no longer told Crew will resume it');
  assert.equal(job.notes.filter((note) => /3 automatic resumes/i.test(note)).length, 1);
  await h.jobs.reply(job.id, { message: 'try manually' });
  assert.equal(job.turns, 5);
});

test('parses the first word under the Outcome heading', () => {
  assert.equal(parseOutcome('## Outcome\n\npartial — tests not run\n\n## Result\nEdited a file.'), 'partial');
  assert.equal(parseOutcome('## OUTCOME ##\r\n  **DONE**\r\n'), 'done');
  assert.equal(parseOutcome('## Outcome\n blocked\n'), 'blocked');
  for (const declaration of ['`done`', '*done*', '_done_', '- done']) {
    assert.equal(parseOutcome(`## Outcome\n${declaration}\n`), 'done', declaration);
  }
  assert.equal(parseOutcome('## Outcome: done'), 'done');
  assert.equal(parseOutcome('## Outcome: `partial` ##\r\n'), 'partial');
  assert.equal(parseOutcome('## Result\ndone'), undefined);
  assert.equal(parseOutcome('## Outcome\nsucceeded\ndone'), undefined);
  assert.equal(parseOutcome('## Outcome\n\n## Result\ndone'), undefined);
  assert.equal(parseOutcome('### Outcome\ndone'), undefined);
  assert.equal(parseOutcome('## Outcome: unknown\n\ndone'), undefined);
  assert.equal(parseOutcome('## Outcome\n*done'), undefined);
});

test('ignores Outcome headings inside backtick and tilde fences', () => {
  for (const fence of ['`', '~']) {
    const example = `  ${fence.repeat(4)}markdown\r\n## Outcome\r\ndone\r\n${fence.repeat(3)}\r\n## Outcome: done\r\n ${fence.repeat(5)}\r\n`;
    assert.equal(parseOutcome(example), undefined);
    assert.equal(parseOutcome(`${example}\n## Outcome\nblocked`), 'blocked');
    assert.equal(parseOutcome(`${fence.repeat(3)}\n## Outcome: done`), undefined);
  }
});

test('records and renders the worker outcome beside the bridge observations', async (t) => {
  for (const [report, outcome, line, observation] of [
    ['## Outcome\nblocked\n\n## Open points\nMissing access.', 'blocked', 'blocked — see Open points in the report'],
    ['## Outcome\npartial — tests not run', 'partial', 'partial — see Open points in the report'],
    ['## Result\nFinished', undefined, 'not declared — read the report before treating this as finished'],
    ['## Outcome\ndone', 'done', 'done'],
    ['## Outcome\ndone', 'done', 'done as declared, but the bridge check failed', 'check'],
    ['## Outcome\ndone', 'done', 'done as declared, but no files changed after an action was refused or declined', 'declined'],
    ['## Outcome\ndone', 'done', 'done', 'refused'],
  ] as const) {
    const { jobs, home } = harness((ctl) => {
      if (observation === 'check') {
        ctl.job.receipts = [{ turn: ctl.job.turns, head: null, at: Date.now(), check: { command: 'exit 1', exit: 1, timedOut: false, output: '', ms: 0, sandboxed: true } }];
      } else if (observation === 'declined') {
        ctl.note('The user declined an action.', { declined: true });
      } else if (observation === 'refused') {
        ctl.touched(path.join(ctl.job.cwd, 'app.js'));
        ctl.refused('run a command', 'outside the task');
        ctl.job.receipts = [{ turn: ctl.job.turns, head: null, at: Date.now(), check: { command: 'exit 0', exit: 0, timedOut: false, output: '', ms: 0, sandboxed: true } }];
      }
      ctl.done(report);
    });
    t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
    const job = await settled(jobs, await jobs.create({ kind: 'delegate', task: 'edit', cwd: home, isolation: 'in_place' }));
    assert.equal(job.state, 'done');
    assert.equal(job.outcome, outcome);
    assert.equal(describe(job).split('\n').find((text) => text.startsWith('outcome: ')), `outcome: ${line}`);
    assert.equal(outcomeContradiction(job), line.startsWith('done as declared, but ') ? line.slice('done as declared, but '.length) : undefined);
    if (observation === 'declined') assert.match(describe(job), /changes: none — an action was refused or declined/);
    // A job from before outcomes existed was never asked for one, so it is not reported as undeclared.
    if (!outcome) {
      assert.equal(job.outcomeAsked, true);
      delete job.outcomeAsked;
      assert.equal(describe(job).split('\n').some((text) => text.startsWith('outcome: ')), false);
    }
  }
  // Earlier turns' changes stay in the result, so only this turn's own round counts against a declined request.
  const base = { state: 'done', outcome: 'done', kind: 'delegate', turns: 2, declinedTurn: 2, worktree: { path: '/w', branch: 'b', base: 'x' }, result: { files: ['first'], stat: '1 file' } };
  assert.equal(outcomeContradiction({ ...base, rounds: [{ turn: 1 }] } as any), 'no files changed after an action was refused or declined');
  assert.equal(outcomeContradiction({ ...base, rounds: [{ turn: 1 }, { turn: 2 }] } as any), undefined);
});

test('a saved outcome clears at the start of the next turn and is set from its report', async (t) => {
  const { jobs, home, adapter } = harness((ctl) => ctl.done('## Outcome\nblocked'));
  let restored: Jobs | undefined;
  t.after(() => { jobs.flush(); restored?.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', task: 'edit', cwd: home, isolation: 'in_place' }));
  jobs.flush();
  restored = new Jobs(home, () => config, { codex: adapter, antigravity: adapter }, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} });
  const saved = restored.get(job.id);
  assert.equal(saved.outcome, 'blocked');
  adapter.reply = async (ctl) => {
    assert.equal(ctl.job.outcome, undefined);
    assert.doesNotMatch(describe(ctl.job), /^outcome:/m);
    ctl.done('## Outcome\npartial');
  };
  await restored.reply(job.id, { message: 'try again' });
  await settled(restored, saved);
  assert.equal(saved.outcome, 'partial');
});

test('a delegate job keeps the difficulty it was handed out with, and only a delegate job takes one', async (t) => {
  const { jobs, home } = harness((ctl) => ctl.done('done'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', task: 'edit', cwd: home, isolation: 'in_place', difficulty: 'hard' }));
  assert.equal(job.difficulty, 'hard');
  const plain = await settled(jobs, await jobs.create({ kind: 'delegate', task: 'edit', cwd: home, isolation: 'in_place' }));
  assert.equal(plain.difficulty, undefined);
  for (const spec of [
    { kind: 'delegate', task: 'edit', cwd: home, isolation: 'in_place', difficulty: 'easy' },
    { kind: 'review', cwd: home, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' }, difficulty: 'hard' },
    { kind: 'delegate', task: 'Why?', cwd: home, ask: true, difficulty: 'routine' },
  ] as JobSpec[]) await assert.rejects(jobs.create(spec), /difficulty is for work handed out with delegate, and one of: routine, standard, hard/);
  jobs.flush();
  // Kept across a restart; a value that is no difficulty counts as none.
  const file = path.join(home, 'jobs.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.jobs.find((j: Job) => j.id === plain.id).difficulty = 'easy';
  fs.writeFileSync(file, JSON.stringify(saved));
  const restored = new Jobs(home, () => config, {} as never, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} });
  assert.equal(restored.get(job.id).difficulty, 'hard');
  assert.equal(restored.get(plain.id).difficulty, undefined);
});

test('reviews, debates and questions do not record an outcome', async (t) => {
  const cwd = tempRepo();
  const { jobs, home } = harness((ctl) => ctl.done('## Outcome\ndone'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }); });
  const specs: JobSpec[] = [
    { cwd, kind: 'review', review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } },
    { cwd, kind: 'delegate', task: 'What changed?', ask: true },
    { cwd, kind: 'delegate', task: 'Argue the plan.', debate: { rounds: 2 } },
  ];
  for (const spec of specs) {
    const job = await settled(jobs, await jobs.create(spec));
    assert.equal(job.state, 'done');
    assert.equal(job.outcome, undefined);
    assert.doesNotMatch(describe(job), /^outcome:/m);
  }
});

for (const operation of ['reply', 'sync', 'round'] as const) test(`incomplete cleanup prevents ${operation} from resuming work`, async (t) => {
  const repo = tempRepo();
  const { jobs, home, calls } = harness((ctl) => {
    fs.appendFileSync(path.join(ctl.job.cwd, 'README.md'), 'changed\n');
    ctl.done('done');
  });
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'edit' }));
  const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: job.cwd, encoding: 'utf8' });
  job.cleanupPending = [`directory ${job.cwd}`];
  await assert.rejects(operation === 'round' ? jobs.round(job.id, 1, 'undo')
    : jobs.reply(job.id, { message: 'again', sync: operation === 'sync' }), /cleanup.*crew gc/i);
  assert.equal(job.state, 'done');
  assert.equal(calls.length, 0);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: job.cwd, encoding: 'utf8' }), before);
});

test('delegate runs in a worktree and commits the result on its branch', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'new.js'), 'export const y = 2;\n');
    ctl.done('built it');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'Add y' }));

  assert.equal(job.state, 'done');
  assert.equal(job.report, 'built it');
  assert.deepEqual(job.result?.files, ['new.js']);
  assert.ok(job.result?.commit);
  assert.equal(job.worktree?.branch, `crew-${job.id}`);
  // The main tree is untouched until the lead merges.
  assert.equal(fs.existsSync(path.join(repo, 'new.js')), false);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo }).toString(), '');

  // Outside the repository, so tools that walk the repo never see the copy.
  const worktree = job.worktree!.path;
  assert.equal(worktree.startsWith(repo), false);
  await jobs.discard(job.id);
  assert.equal(fs.existsSync(worktree), false);
});

test('gitignored files listed in .worktreeinclude are copied into the worktree, and stay out of the commit', async () => {
  const repo = tempRepo();
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.env\n');
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), '# deps and secrets\nnode_modules/\n.env\nnotes.txt\n');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'ignore'], { cwd: repo });
  fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(repo, '.env'), 'KEY=1\n');
  // Listed but not gitignored: copying it would put it in the worker's commit.
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'scratch\n');

  let seen: string[] = [];
  const { jobs } = harness((ctl) => {
    seen = ['node_modules/pkg/index.js', '.env', 'notes.txt'].filter((f) => fs.existsSync(path.join(ctl.job.cwd, f)));
    ctl.done('ok');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  assert.deepEqual(seen, ['node_modules/pkg/index.js', '.env']);
  assert.deepEqual(job.result?.files, []);
  assert.match(job.notes.join(' '), /(?:Copied|Shared read-only) from \.worktreeinclude: .*node_modules/);
});

test('a copy from .worktreeinclude stays out of the commit when the job\'s base does not ignore it', async () => {
  const repo = tempRepo();
  // Ignored in the main tree only: the rule is not committed yet, so the worktree's base does not have it.
  fs.writeFileSync(path.join(repo, '.gitignore'), 'local/settings.json\n');
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), 'local/settings.json\n');
  fs.mkdirSync(path.join(repo, 'local'));
  fs.writeFileSync(path.join(repo, 'local/settings.json'), '{}\n');
  const { jobs } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'local/work.txt'), 'w\n');
    ctl.done('ok');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  assert.deepEqual(job.worktree?.copied, ['local/settings.json']);
  assert.deepEqual(job.result?.files, ['local/work.txt']);
  assert.equal(execFileSync('git', ['show', '--format=', '--name-only', job.worktree!.branch], { cwd: repo, encoding: 'utf8' }).trim(), 'local/work.txt');
});

test('a copied include stays out of the commit after its ignore rule is removed', async (t) => {
  const repo = tempRepo();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), '.env\n');
  git('add', '.gitignore', '.worktreeinclude');
  git('commit', '-qm', 'ignore local includes');
  fs.writeFileSync(path.join(repo, '.env'), 'KEY=sample\n');
  const { jobs, home } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, '.gitignore'), '# ignore rule removed\n');
    ctl.done('updated ignore rules');
  });
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'update ignore rules' }));
  assert.equal(job.state, 'done');
  assert.equal(git('show', '--format=', '--name-only', job.worktree!.branch), '.gitignore');
  assert.deepEqual(job.worktree!.copied, ['.env']);
  assert.equal(fs.readFileSync(path.join(job.cwd, '.env'), 'utf8'), 'KEY=sample\n');
});

test('a new job never takes the id of one on record, so a failed start removes only its own', async (t) => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => ctl.done('ok'));
  const real = crypto.randomBytes;
  let ids = 0;
  // The first two ids drawn are the same.
  t.mock.method(crypto, 'randomBytes', (size: number, ...rest: []) => size === 3 && ids++ < 2 ? Buffer.from([1, 2, 3]) : real(size, ...rest));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const first = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const second = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'y' }));
  assert.equal(first.id, 'cx-010203');
  assert.notEqual(second.id, first.id);
  assert.deepEqual(jobs.list().map((job) => job.id).sort(), [first.id, second.id].sort());
});

test('a review of files as they stand audits the code: no diff, no rating of anyone\'s work, no built-in review', async () => {
  const repo = tempRepo();
  const prompts: string[] = [];
  const { jobs, adapter, home } = harness((ctl) => {
    prompts.push(ctl.job.prompt);
    ctl.done('ok');
  }, () => resolveConfig({ notify: false, roles: { review: { agents: ['codex', 'antigravity'] } } }));
  const audit = (paths: unknown, spec: Partial<JobSpec> = {}) => jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'files', paths: paths as string[] }, mode: 'adversarial' }, ...spec });
  await assert.rejects(audit([]), /needs paths: 1 to 50 files or directories/);
  await assert.rejects(audit('README.md'), /needs paths/);
  await assert.rejects(audit(['../elsewhere']), /is not inside/);
  await assert.rejects(audit([path.join(repo, 'README.md')]), /is not inside/);
  await assert.rejects(audit(['missing.js']), /missing\.js does not exist/);
  await assert.rejects(audit(['app.js'], { review: { target: { type: 'files', paths: ['app.js'] }, mode: 'standard' } }), /reads a change, and files as they stand are not one/);
  assert.equal(jobs.list().length, 0);

  const job = await settled(jobs, await audit(['app.js', 'README.md']));
  assert.match(prompts[0], /as they stand, in the working tree:\n- `app\.js`\n- `README\.md`\nThis is an audit of the code/);
  assert.match(describe(job), /reviewed \(turn 1\): app\.js, README\.md as they stand/);
  // The same reviewer is asked to rate a change it reviews, but not code that is no one job's work.
  assert.equal(job.rates, undefined);
  assert.equal((await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }))).rates, true);

  // A reviewer that cannot run git is handed no diff, at the start or on a follow-up.
  const read = await settled(jobs, await audit(['app.js'], { agent: 'antigravity' }));
  assert.match(read.notes.join(' '), /read the files and could not run tests or checks/);
  assert.doesNotMatch(prompts.at(-1)!, /diff is saved/);
  let told = '';
  adapter.reply = async (ctl, message) => {
    told = message;
    ctl.done('again');
  };
  await jobs.reply(read.id, { message: 'and the tests?' });
  await settled(jobs, read);
  assert.equal(told.startsWith('and the tests?'), true);
  assert.doesNotMatch(told, /review diff has been refreshed/);
  assert.equal(fs.existsSync(path.join(home, 'reviews')), false);

  // One that runs the app starts at its snapshot's root, so paths given from a subdirectory are named from there,
  // and the same name at the root is not taken for them.
  fs.mkdirSync(path.join(repo, 'pkg'));
  fs.writeFileSync(path.join(repo, 'pkg', 'app.js'), 'export const y = 2;\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n');
  fs.mkdirSync(path.join(repo, 'dist'));
  fs.writeFileSync(path.join(repo, 'dist', 'out.js'), 'built\n');
  adapter.start = async (ctl) => {
    prompts.push(ctl.job.prompt);
    assert.equal(fs.readFileSync(path.join(ctl.job.cwd, 'pkg', 'app.js'), 'utf8'), 'export const y = 2;\n', 'the uncommitted file is in the snapshot');
    ctl.session('s');
    ctl.done('ok');
  };
  const ran = await settled(jobs, await jobs.create({ kind: 'review', cwd: path.join(repo, 'pkg'), runsApp: true, review: { target: { type: 'files', paths: ['./app.js'] }, mode: 'adversarial' } }));
  assert.match(prompts.at(-1)!, /- `pkg\/app\.js`\n/);
  assert.deepEqual(ran.reviewTarget, { type: 'files', paths: ['pkg/app.js'] });
  // settled() precedes snapshot cleanup. Removing the last worktree can delete .git/worktrees during the next add.
  await jobs['snapshots'].get(ran.id);
  assert.equal(ran.worktree, null);
  // A path Git ignores is not carried into the snapshot unless .worktreeinclude lists it: said before the job starts.
  const before = jobs.list().length;
  await assert.rejects(audit(['dist/out.js'], { runsApp: true }), /dist\/out\.js is not in the snapshot[^]*\.worktreeinclude/);
  assert.equal(jobs.list().length, before);
  assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' }).trim().split('\n').length, 1);
});

test('an edit the worker reports outside its worktree is listed as out of scope', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => {
    ctl.touched(path.join(ctl.job.cwd, 'README.md'));
    ctl.touched(path.join(repo, 'app.js'));
    ctl.done('done');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'] }));
  assert.deepEqual(job.result?.outOfScope, [path.join(repo, 'app.js')]);
});

test('a job belongs to the project of the session that started it', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => ctl.done('ok'));
  const review = { target: { type: 'uncommittedChanges' as const }, mode: 'adversarial' as const };
  const own = await jobs.create({ kind: 'review', cwd: repo, project: '/work/site', review });
  const fallback = await jobs.create({ kind: 'review', cwd: repo, review });
  assert.equal(own.project, canonicalPath('/work/site'));
  // Git prints forward slashes on Windows; the key is canonical either way.
  assert.equal(fallback.project, canonicalPath(repo));
});

test('jobs persist the mission occurrence captured when they were requested', async (t) => {
  const repo = tempRepo();
  const { jobs, home } = harness((ctl) => ctl.done('ok'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  const review = { target: { type: 'uncommittedChanges' as const }, mode: 'adversarial' as const };
  const first = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review, mission: 'm', missionStep: 1 }));
  const second = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review, mission: 'm', missionStep: 3 }));
  assert.equal(first.missionStep, 1);
  assert.equal(second.missionStep, 3);
  jobs.flush();
  const loaded = new Jobs(home, () => config, {} as never, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} });
  assert.equal(loaded.get(first.id).missionStep, 1);
  assert.equal(loaded.get(second.id).missionStep, 3);
});

test('a file under a nested target directory is in scope, in a worktree or in place', async () => {
  const repo = tempRepo();
  const write = (ctl: JobCtl) => {
    const file = path.join(ctl.job.cwd, 'docs', 'guide', 'a.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'Hello.\n');
    ctl.touched(file);
    ctl.done('polished');
  };
  const { jobs } = harness(write);
  const job = await settled(jobs, await jobs.create({ kind: 'polish', cwd: repo, targets: ['docs/guide'] }));
  assert.deepEqual(job.targets, ['docs/guide']);
  assert.deepEqual(job.result?.files, ['docs/guide/a.md']);
  assert.deepEqual(job.result?.outOfScope, []);

  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-in-place-'));
  const inPlace = await settled(jobs, await jobs.create({ kind: 'polish', cwd: plain, isolation: 'in_place', targets: ['docs/guide'] }));
  assert.deepEqual(inPlace.result?.files, ['docs/guide/a.md']);
  assert.deepEqual(inPlace.result?.outOfScope, []);
});

test('a result names other branches that change the same files', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'shared.js'), `export const by = '${ctl.job.title}';\n`);
    fs.writeFileSync(path.join(ctl.job.cwd, `${ctl.job.title}.js`), 'export {};\n');
    ctl.done('done');
  });
  const a = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, title: 'a', task: 'a' }));
  const b = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, title: 'b', task: 'b' }));
  assert.deepEqual(jobs.sameFiles(b), [{ job: a.id, branch: a.worktree!.branch, files: ['shared.js'] }]);
  assert.deepEqual(jobs.sameFiles(a), [{ job: b.id, branch: b.worktree!.branch, files: ['shared.js'] }]);
  assert.match(describe({ ...b, sameFiles: jobs.sameFiles(b) }), new RegExp(`^SAME FILES as ${a.id} \\(branch ${a.worktree!.branch}\\): shared\\.js — `, 'm'));
  // Once a branch is discarded, nothing of it can be copied over the other.
  await jobs.discard(a.id);
  assert.deepEqual(jobs.sameFiles(b), []);
});

test('a target saved with backslashes still covers the files under it', () => {
  assert.deepEqual(outOfScope(['docs/guide/a.md', 'src/b.ts'], [['docs', 'guide'].join(path.sep)]), ['src/b.ts']);
});

test('polish reports files changed outside the allowed targets', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'README.md'), 'Hello.\n');
    fs.writeFileSync(path.join(ctl.job.cwd, 'app.js'), 'export const x = 2;\n');
    ctl.done('polished');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'] }));
  assert.deepEqual(job.result?.outOfScope, ['app.js']);
  assert.match(describe(job), /^OUT OF SCOPE — changed but not in the allowed targets: app\.js$/m);
  job.result!.outOfScope = Array.from({ length: 12 }, (_, i) => `f${i}.js`);
  assert.match(describe(job), /^OUT OF SCOPE — .*: f0\.js, .*f9\.js, and 2 more$/m);
});

test('a waiting job resumes on a decision and reports the limit kind on failure', async () => {
  const repo = tempRepo();
  const waiting = harness((ctl) => ctl.waiting('approval', 'run: npm install'));
  const job = await waiting.jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } });
  await waiting.jobs.wait(job.id, 0, 2000);
  assert.equal(job.state, 'waiting');
  assert.deepEqual(waiting.attention, ['waiting']);
  await waiting.jobs.reply(job.id, { decision: 'approve', request_id: job.waiting!.id });
  await settled(waiting.jobs, job);
  assert.equal(job.state, 'done');
  assert.deepEqual(waiting.calls, ['answer:true']);
  // Answered on the board, nothing says the lead passed it on.
  assert.ok(!waiting.jobs.eventsFor(job.id, 0).some((e) => e.detail.startsWith('The lead passed on')));

  // Crew cannot tell whether an approval the lead passes on came from the user, so the job's activity says it did.
  const relayed = harness((ctl) => ctl.waiting('approval', 'run: npm install'));
  const viaLead = await relayed.jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } });
  await relayed.jobs.wait(viaLead.id, 0, 2000);
  await relayed.jobs.reply(viaLead.id, { decision: 'approve', request_id: viaLead.waiting!.id, lead_session: 'lead' });
  await settled(relayed.jobs, viaLead);
  assert.ok(relayed.jobs.eventsFor(viaLead.id, 0).some((e) => e.kind === 'progress' && e.detail === 'The lead passed on an approval: run: npm install'));

  const plain = harness((ctl) => ctl.waiting('approval', 'run: npm install'));
  const unscoped = await plain.jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } });
  await plain.jobs.wait(unscoped.id, 0, 2000);
  await assert.rejects(plain.jobs.reply(unscoped.id, { request_id: unscoped.waiting!.id }), /waiting for approval[^]*"decline" with a message/);
  await assert.rejects(plain.jobs.reply(unscoped.id, { decision: 'allow_for_job', request_id: unscoped.waiting!.id }), /cannot be allowed for the whole job[^]*"decline" with a message/);
  assert.deepEqual(plain.calls, []);
  const scoped = harness((ctl) => ctl.waiting('approval', 'Use the tool cua_repl.click', 'Computer Use using "App"'));
  const tool = await scoped.jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } });
  await scoped.jobs.wait(tool.id, 0, 2000);
  assert.equal(tool.waiting?.grant, 'Computer Use using "App"');
  await scoped.jobs.reply(tool.id, { decision: 'allow_for_job', request_id: tool.waiting!.id });
  await settled(scoped.jobs, tool);
  assert.deepEqual(scoped.calls, ['answer:true:forJob']);

  const limited = harness((ctl) => ctl.fail('usage limit reached', { limit: true }));
  const failed = await settled(limited.jobs, await limited.jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }));
  assert.equal(failed.state, 'failed');
  assert.equal(limited.events.at(-1)?.kind, 'limit');
  assert.match(describe(failed), /Run your self-reviewer again with the review focus, and tell the user the cross-review was skipped/);
});

test('a finished job can be continued, and only echoed receipts acknowledge it', async () => {
  const repo = tempRepo();
  const { jobs, calls } = harness((ctl) => ctl.done('first report'));
  const job = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }));
  acknowledge(jobs, job);
  assert.equal(job.ackedSeq, job.newsSeq);

  await jobs.reply(job.id, { message: 'also check the tests' });
  await settled(jobs, job);
  assert.deepEqual(calls, ['reply:also check the tests']);
  assert.equal(job.report, 'second report');
  assert.equal(job.turns, 2);
});

for (const type of ['uncommittedChanges', 'baseBranch', 'commit'] as const) {
  test(`Antigravity refreshes ${type} review diffs on reply, including after a restart`, async () => {
    const repo = tempRepo();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo }).toString().trim();
    git('branch', 'review-base');
    fs.writeFileSync(path.join(repo, 'README.md'), 'first change\n');
    if (type !== 'uncommittedChanges') {
      git('commit', '-qam', 'first change');
    }
    const target: ReviewTarget = type === 'baseBranch' ? { type, branch: 'review-base' }
      : type === 'commit' ? { type, sha: git('rev-parse', 'HEAD') } : { type };
    const reviewConfig = resolveConfig({ roles: { review: { agent: 'antigravity' } } });
    let worker!: JobCtl;
    const h = harness((ctl) => { worker = ctl; }, () => reviewConfig);
    const job = await h.jobs.create({ kind: 'review', cwd: repo, review: { target, mode: 'adversarial' } });
    const firstFile = path.join(h.home, 'reviews', `${job.id}.diff`);
    assert.match(fs.readFileSync(firstFile, 'utf8'), /\+first change/);
    let previousFile = firstFile;
    let expected = 'second change';
    h.adapter.reply = async (ctl, message) => {
      assert.match(message, /^Review again\.\n\n/);
      const file = /refreshed at `([^`]+)`/.exec(message)?.[1];
      assert.ok(file, message);
      assert.notEqual(file, previousFile);
      // Give cleanup from the previous turn a chance to run before reading the new artifact.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const diff = fs.readFileSync(file, 'utf8');
      assert.ok(diff.includes(`+${type === 'commit' ? 'first change' : expected}`), diff);
      if (type === 'commit') assert.ok(!diff.includes(expected), diff);
      previousFile = file;
      ctl.done('reviewed');
    };
    fs.writeFileSync(path.join(repo, 'README.md'), `${expected}\n`);
    if (type !== 'uncommittedChanges') git('commit', '-qam', expected);
    worker.done('first report');
    await h.jobs.reply(job.id, { message: 'Review again.' });
    assert.equal(job.state, 'done');
    h.jobs.flush();

    // The saved job keeps its original target and agent even if role assignments change.
    const restored = new Jobs(h.home, () => config, { codex: h.adapter, antigravity: h.adapter }, {
      onEvent: () => {}, onJob: () => {}, onAttention: () => {},
    });
    assert.deepEqual(restored.get(job.id).reviewTarget, target);
    assert.equal(restored.get(job.id).agent, 'antigravity');
    expected = 'third change';
    fs.writeFileSync(path.join(repo, 'README.md'), `${expected}\n`);
    if (type !== 'uncommittedChanges') git('commit', '-qam', expected);
    await restored.reply(job.id, { message: 'Review again.' });
    assert.equal(restored.get(job.id).state, 'done');
    assert.equal(restored.get(job.id).turns, 3);
    restored.flush();
  });
}

test('an unavailable review target fails before sending a follow-up, and old jobs require a new review', async () => {
  const repo = tempRepo();
  execFileSync('git', ['branch', 'review-base'], { cwd: repo });
  const h = harness((ctl) => ctl.done('reviewed'), () => resolveConfig({ roles: { review: { agent: 'antigravity' } } }));
  const job = await h.jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'baseBranch', branch: 'review-base' }, mode: 'adversarial' } });
  execFileSync('git', ['branch', '-D', 'review-base'], { cwd: repo });
  await h.jobs.reply(job.id, { message: 'Review again.' });
  assert.equal(job.state, 'failed');
  assert.match(job.error!.message, /git diff:/);
  assert.deepEqual(h.calls, []);

  delete job.reviewTarget;
  h.jobs.flush();
  const restored = new Jobs(h.home, () => config, { codex: h.adapter, antigravity: h.adapter }, {
    onEvent: () => {}, onJob: () => {}, onAttention: () => {},
  });
  await assert.rejects(restored.reply(job.id, { message: 'Review again.' }), /Start a new review instead/);
  assert.equal(restored.get(job.id).state, 'failed');
  assert.deepEqual(h.calls, []);
});

test('preparing a review diff rejects overlapping replies and cancellation prevents the follow-up', async () => {
  const repo = tempRepo();
  const h = harness((ctl) => ctl.done('reviewed'), () => resolveConfig({ roles: { review: { agent: 'antigravity' } } }));
  const job = await h.jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } });
  const pending = h.jobs.reply(job.id, { message: 'Review again.' });
  await assert.rejects(h.jobs.reply(job.id, { message: 'Another review.' }), /preparing its review diff/);
  await h.jobs.cancel(job.id);
  await pending;
  assert.equal(job.state, 'cancelled');
  assert.deepEqual(h.calls, ['cancel']);
  assert.equal(fs.existsSync(path.join(h.home, 'reviews', `${job.id}-2.diff`)), false);
});

test('cancel refuses a finished job while a follow-up sync is preparing', async (t) => {
  const repo = tempRepo();
  const { jobs, home, calls } = harness((ctl) => ctl.done('built'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'build' }));
  const merging = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { execFile } = childProcess;
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], options: object, callback: (err: Error | null, stdout: string, stderr: string) => void) => {
    return execFile(file, args, options, (err, stdout, stderr) => {
      if (!args.includes('merge')) callback(err, stdout, stderr);
      else {
        merging.resolve();
        void release.promise.then(() => callback(err, stdout, stderr));
      }
    });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const pending = jobs.reply(job.id, { message: 'continue', sync: true });
  try {
    await Promise.race([merging.promise, pending.then(() => assert.fail('Follow-up finished before sync reached Git'))]);
    await assert.rejects(jobs.cancel(job.id), /being brought up to date/);
  } finally {
    release.resolve();
    await pending;
    await settled(jobs, job);
  }
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^reply:continue\n/);
});

test('a worktree job can be continued as soon as its result is published', async () => {
  const repo = tempRepo();
  let worker!: JobCtl;
  const { jobs, calls } = harness((ctl) => { worker = ctl; });
  const job = await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' });
  const published = jobs.wait(job.id, job.seq, 2000);
  worker.done('first report');
  await published;
  assert.equal(job.state, 'done');
  await jobs.reply(job.id, { message: 'follow up' });
  await settled(jobs, job);
  assert.deepEqual(calls, ['reply:follow up']);
});

test('jobs left running by a previous bridge are restored as failed but resumable', async () => {
  const repo = tempRepo();
  const first = harness((ctl) => ctl.diff('pending diff'));
  const job = await first.jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } });
  await first.jobs.wait(job.id, 0, 100);
  assert.ok(job.liveDiff);
  first.jobs.flush();
  // As saved by a bridge from before jobs recorded their project.
  const file = path.join(first.home, 'jobs.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete saved.jobs[0].project;
  fs.writeFileSync(file, JSON.stringify(saved));

  const second = new Jobs(first.home, () => config, {} as never, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} });
  const restored = second.get(job.id);
  assert.equal(restored.state, 'failed');
  assert.equal(restored.liveDiff, undefined);
  assert.equal(second.liveDiff(job.id), null);
  assert.equal(restored.sessionId, 'session-1');
  assert.equal(restored.project, canonicalPath(repo));
});

test('saved jobs get canonical project and root keys when they load', async () => {
  const repo = tempRepo();
  const first = harness(() => {});
  const job = await first.jobs.create({ kind: 'review', cwd: repo, project: `${repo}/sub/..`, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } });
  assert.equal(job.project, canonicalPath(repo));
  await first.jobs.wait(job.id, 0, 100);
  first.jobs.flush();
  const file = path.join(first.home, 'jobs.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.jobs[0].project = `${repo}/`;
  saved.jobs[0].root = `${repo}/`;
  fs.writeFileSync(file, JSON.stringify(saved));
  const second = new Jobs(first.home, () => config, {} as never, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} });
  assert.equal(second.get(job.id).project, canonicalPath(repo));
  assert.equal(second.get(job.id).root, canonicalPath(repo));
});

test('the history limit does not hide old worktrees or undelivered jobs after a restart', async () => {
  const repo = tempRepo();
  const first = harness((ctl) => ctl.done('ok'));
  const job = await settled(first.jobs, await first.jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const worktree = job.worktree!;
  acknowledge(first.jobs, job);
  first.jobs.jobs.set('unread', { ...job, id: 'unread', worktree: null, delivered: 0, ackedSeq: 0, news: job.news!.map((news) => ({ ...news, acked: false })) });
  for (let i = 0; i < 201; i++) {
    const id = `history-${i}`;
    first.jobs.jobs.set(id, { ...job, id, worktree: null, createdAt: job.createdAt + i + 1, endedAt: 1 });
  }
  first.jobs.flush();
  const second = new Jobs(first.home, () => config, {} as never, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} });
  assert.equal(second.list().length, 202);
  assert.deepEqual(first.jobs.list().map((job) => job.id), second.list().map((job) => job.id));
  assert.ok(second.get('unread').seq > second.get('unread').delivered);
  await second.discard(job.id);
  assert.equal(fs.existsSync(worktree.path), false);
  assert.equal(execFileSync('git', ['branch', '--list', worktree.branch], { cwd: repo }).toString(), '');
});

test('an approval from before a restart cannot settle a new request after synchronous recovery', async () => {
  const repo = tempRepo();
  let worker!: JobCtl;
  const first = harness((ctl) => { worker = ctl; });
  const job = await first.jobs.create({ kind: 'delegate', cwd: repo, isolation: 'in_place', task: 'x' });
  first.jobs.flush();
  worker.progress('checking');
  worker.waiting('approval', 'echo before restart');
  const stale = job.waiting!;
  const adapter = { ...first.adapter, reply: async (ctl: JobCtl) => ctl.waiting('approval', 'echo after restart') };
  const second = new Jobs(first.home, () => config, { codex: adapter, antigravity: adapter }, {
    onEvent: () => {}, onJob: () => {}, onAttention: () => {},
  });
  const resumed = await second.reply(job.id, { message: 'continue' });
  assert.ok(resumed.seq > job.seq);
  await assert.rejects(second.reply(job.id, { decision: 'approve', request_id: stale.id }), /no longer pending/);
  assert.equal(resumed.state, 'waiting');
  await second.reply(job.id, { decision: 'deny', request_id: resumed.waiting!.id });
  assert.deepEqual(first.calls, ['answer:false']);
  first.jobs.flush();
  second.flush();
});

test('discard can resume after worktree removal succeeds and branch removal fails', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => ctl.done('ok'));
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const worktree = job.worktree!;
  const lock = path.join(repo, '.git', 'refs', 'heads', `${worktree.branch}.lock`);
  fs.writeFileSync(lock, '');
  try {
    await assert.rejects(jobs.discard(job.id), /git branch/);
    assert.equal(fs.existsSync(worktree.path), false);
    assert.equal(job.worktree, worktree);
  } finally {
    fs.unlinkSync(lock);
  }
  await jobs.discard(job.id);
  assert.equal(job.worktree, null);
  assert.equal(execFileSync('git', ['branch', '--list', worktree.branch], { cwd: repo }).toString(), '');
});

test('a worktree can be created when the repository already has a branch named crew', async () => {
  const repo = tempRepo();
  execFileSync('git', ['branch', 'crew'], { cwd: repo });
  const { jobs } = harness((ctl) => ctl.done('ok'));
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  assert.equal(job.state, 'done');
});

test('the bridge commit works without a git identity and ignores signing settings', async () => {
  const repo = tempRepo();
  execFileSync('git', ['config', '--unset', 'user.name'], { cwd: repo });
  execFileSync('git', ['config', '--unset', 'user.email'], { cwd: repo });
  // Signing would need a key and a passphrase prompt; with useConfigOnly, git refuses to guess an identity.
  execFileSync('git', ['config', 'commit.gpgsign', 'true'], { cwd: repo });
  const env = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.useConfigOnly', GIT_CONFIG_VALUE_0: 'true' };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    const { jobs } = harness((ctl) => {
      fs.writeFileSync(path.join(ctl.job.cwd, 'new.js'), 'export const y = 2;\n');
      ctl.done('ok');
    });
    const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
    assert.equal(job.state, 'done', job.error?.message);
    assert.ok(job.result?.commit);
    const author = execFileSync('git', ['log', '-1', '--format=%an <%ae>', job.worktree!.branch], { cwd: repo }).toString().trim();
    assert.equal(author, 'Crew <crew@localhost>');
    await jobs.round(job.id, 1, 'undo');
    assert.deepEqual(job.result!.files, []);
    await jobs.round(job.id, 1, 'keep');
    assert.deepEqual(job.result!.files, ['new.js']);
    await jobs.discard(job.id);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('delegate outside a git repository explains how to proceed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-plain-'));
  const { jobs } = harness(() => {});
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: dir, task: 'x' }), /in_place/);
});

test('a job with a skill that is not installed is refused before anything is created', async () => {
  const repo = tempRepo();
  const { jobs, home } = harness(() => {});
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: repo, task: 'x', skills: ['no-such-skill'] }), /Unknown skill\(s\): no-such-skill/);
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: repo, task: 'x', skills: 'better-ui' as any }), /skills must be a list/);
  assert.equal(fs.existsSync(path.join(home, 'worktrees')), false);
});

test('outOfScope accepts exact files, directories, and globs', () => {
  const files = ['docs/a.md', 'src/ui/strings.ts', 'src/core/logic.ts'];
  assert.deepEqual(outOfScope(files, ['docs', 'src/ui/strings.ts']), ['src/core/logic.ts']);
  assert.deepEqual(outOfScope(files, ['**/*.md', 'src/ui/']), ['src/core/logic.ts']);
  assert.deepEqual(outOfScope(files, []), []);
});

test('each role goes to the agent the role table names, with the model set for that role, and edits apply to the next job', async () => {
  const repo = tempRepo();
  let current = config;
  const { jobs } = harness((ctl) => ctl.done('ok'), () => current);

  const before = await settled(jobs, await jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'] }));
  assert.equal(before.agent, 'antigravity');
  assert.match(before.id, /^ag-/);

  current = resolveConfig({ roles: { polish: { agent: 'codex', model: 'small', effort: 'low' }, review: { agent: 'antigravity' } } });
  const polish = await settled(jobs, await jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'] }));
  assert.equal(polish.agent, 'codex');
  assert.match(polish.id, /^cx-/);
  assert.equal(polish.model, 'small');
  assert.equal(polish.effort, 'low');
  assert.match(polish.instructions, /Role: UX writing/);

  // A per-job override wins over the role's model.
  const override = await settled(jobs, await jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'], model: 'large' }));
  assert.equal(override.model, 'large');

  // Only Codex has a native review mode, so another reviewer gets the prompted review.
  const review = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'standard' } }));
  assert.equal(review.agent, 'antigravity');
  assert.equal(review.nativeReview, null);
  assert.equal(review.sandbox, 'read-only');
});

test('a role assigned to a disabled or unknown agent fails with the reason, and an unreadable config fails the job', async () => {
  const repo = tempRepo();
  let read = (): Config => resolveConfig({ antigravity: { bin: 'agy', enabled: false }, roles: { delegate: { agent: 'antigravity' } } });
  const { jobs } = harness((ctl) => ctl.done('ok'), () => read());
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }), /delegate is assigned to Antigravity, which is disabled/);

  assert.throws(() => resolveConfig({ roles: { review: { agent: 'cursor' as never } } }), /roles\.review\.agent is "cursor"; use one of: codex, antigravity/);
  // Unset roles keep their defaults, and roles added later follow their parents.
  assert.deepEqual(resolveConfig({ roles: { polish: { antigravity: { model: 'm' } } } }).roles, {
    delegate: { agents: ['codex', 'claude'] }, refactor: { agents: ['codex', 'claude'] }, release: { agents: ['codex', 'claude'] }, debate: { agents: ['codex', 'claude'] },
    review: { agents: ['codex', 'claude'] }, verify: { agents: ['codex', 'claude'] }, fix: { agents: ['codex', 'claude'] }, polish: { agents: ['antigravity'], antigravity: { model: 'm' } },
  });

  // A table that is not exactly right must not quietly fall back to the defaults.
  const bad = (roles: unknown) => () => resolveConfig({ roles: roles as never });
  assert.throws(bad('codex'), /roles must be an object/);
  assert.throws(bad({ delegate: 'antigravity' }), /roles\.delegate must be an object/);
  assert.throws(bad({ delegate: null }), /roles\.delegate must be an object/);
  assert.throws(bad({ reviewer: { agent: 'codex' } }), /roles\.reviewer is not a role; use one of: delegate, refactor, release, debate, review, verify, fix, polish/);
  assert.throws(bad({ review: { agent: 'codex', model: 5 } }), /roles\.review\.model must be a string/);
  assert.throws(bad({ review: { agnt: 'codex' } }), /roles\.review\.agnt is not a setting/);

  read = () => {
    throw new Error('Invalid config.json: bad');
  };
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }), /Invalid config\.json/);
  assert.equal(jobs.list().length, 0);
});

test('shared instructions reach every worker after its role, global then project, and name their sources', async () => {
  const repo = tempRepo();
  const { jobs, home } = harness((ctl) => ctl.done('ok'));

  const none = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }));
  assert.ok(!none.instructions.includes('Shared instructions'));
  assert.deepEqual(none.shared, []);

  const globalFile = path.join(home, 'instructions.md');
  const projectFile = path.join(repo, '.crew', 'instructions.md');
  fs.writeFileSync(globalFile, 'Prefer small diffs.\n');
  fs.mkdirSync(path.dirname(projectFile));
  // Not committed: the worktree does not contain it, yet the job must still be given it.
  fs.writeFileSync(projectFile, '\nUse tabs in this repository.\n');

  for (const spec of [
    { kind: 'delegate' as const, cwd: repo, task: 'x' },
    { kind: 'review' as const, cwd: repo, review: { target: { type: 'uncommittedChanges' as const }, mode: 'adversarial' as const } },
    { kind: 'polish' as const, cwd: repo, targets: ['README.md'] },
  ]) {
    const job = await settled(jobs, await jobs.create(spec));
    const text = job.instructions;
    const order = ['# Role:', '# Shared instructions', 'do not widen what the role allows', '## From the user, for every project\nPrefer small diffs.', '## From this repository (`.crew/instructions.md`)\nUse tabs in this repository.'].map((part) => text.indexOf(part));
    assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), `${spec.kind}: ${text}`);
    assert.deepEqual(job.shared, [globalFile, projectFile]);
    assert.deepEqual(job.sharedScopes, ['every', 'project']);
    // The assignment itself is unchanged; instructions travel on their own channel.
    assert.ok(!job.prompt.includes('Prefer small diffs'));
  }

  // An empty file is the same as none.
  fs.writeFileSync(globalFile, '  \n');
  const projectOnly = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  assert.deepEqual(projectOnly.shared, [projectFile]);
  assert.ok(!projectOnly.instructions.includes('for every project'));

  // A job started inside a linked worktree is given the main tree's file, which the worktree does not contain.
  const wt = path.join(home, 'wt');
  execFileSync('git', ['worktree', 'add', '-q', wt], { cwd: repo });
  const fromWorktree = await settled(jobs, await jobs.create({ kind: 'review', cwd: wt, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }));
  assert.deepEqual(fromWorktree.shared, [projectFile]);
  // So is one started from a subdirectory.
  fs.mkdirSync(path.join(repo, 'sub'));
  const fromSub = await settled(jobs, await jobs.create({ kind: 'review', cwd: path.join(repo, 'sub'), review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }));
  assert.deepEqual(fromSub.shared, [projectFile]);
});

test('instructions that exist but cannot be read fail the job before anything is created', async () => {
  const repo = tempRepo();
  const { jobs, home } = harness((ctl) => ctl.done('ok'));
  fs.mkdirSync(path.join(home, 'instructions.md'));
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }), /Could not read .*instructions\.md/);
  assert.equal(jobs.list().length, 0);
  assert.equal(execFileSync('git', ['branch', '--list', 'crew-*'], { cwd: repo }).toString(), '');

  // A `.crew` that is a file holds no instructions; that is "none", not an error.
  fs.rmdirSync(path.join(home, 'instructions.md'));
  fs.writeFileSync(path.join(repo, '.crew'), 'not a directory');
  assert.deepEqual((await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }))).shared, []);
});

test('a Claude session is given each shared file whole, or told where it is, never a cut-off copy', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-project-'));
  assert.equal(leadContext(home, project), '');

  const globalFile = path.join(home, 'instructions.md');
  const projectFile = path.join(project, '.crew', 'instructions.md');
  fs.mkdirSync(path.dirname(projectFile));
  fs.writeFileSync(globalFile, 'Prefer small diffs.');
  const short = leadContext(home, project);
  assert.ok(short.includes('## From the user, for every project\nPrefer small diffs.') && short.includes('apply to this session too'), short);

  // Only the part that does not fit is replaced by its path; the short one still arrives whole.
  fs.writeFileSync(projectFile, 'x'.repeat(9_500));
  const mixed = leadContext(home, project);
  assert.ok(mixed.length < 9_000 && mixed.includes('Prefer small diffs.') && mixed.includes(`Too long to include here. The complete text is in ${projectFile}`) && !mixed.includes('xxxx'), mixed);
  fs.writeFileSync(projectFile, 'y'.repeat(8_000));
  assert.ok(leadContext(home, project).includes('y'.repeat(8_000)));

  // With the home directory as the project, the one file is given once.
  const asHome = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-user-'));
  fs.mkdirSync(path.join(asHome, '.crew'));
  fs.writeFileSync(path.join(asHome, '.crew', 'instructions.md'), 'ONCE');
  assert.equal(leadContext(path.join(asHome, '.crew'), asHome).match(/ONCE/g)?.length, 1);

  fs.rmSync(globalFile);
  fs.mkdirSync(globalFile);
  assert.match(leadContext(home, project), /could not load the shared instructions for this session\. Could not read .*instructions\.md/);
});

test('the session hook prints context for the event it was called for, from the main tree, and reports its own failures', () => {
  const repo = tempRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-'));
  fs.mkdirSync(path.join(repo, '.crew'));
  fs.writeFileSync(path.join(repo, '.crew', 'instructions.md'), 'Use tabs.');
  const wt = path.join(home, 'wt');
  execFileSync('git', ['worktree', 'add', '-q', wt], { cwd: repo });
  const hook = (stdin: string, env: Record<string, string> = {}) => {
    const out = execFileSync(process.execPath, [path.resolve('plugin/bridge/context.ts')], { input: stdin, env: { ...process.env, CREW_HOME: home, ...env } }).toString();
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };

  const session = hook(JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact', cwd: wt }));
  assert.equal(session.hookEventName, 'SessionStart');
  assert.ok(session.additionalContext.includes('Use tabs.'));
  assert.equal(hook(JSON.stringify({ hook_event_name: 'SubagentStart', cwd: path.join(repo, '.crew') })).hookEventName, 'SubagentStart');
  for (const agent_type of ['general-purpose', 'crew:self-reviewer']) assert.ok(hook(JSON.stringify({ hook_event_name: 'SubagentStart', agent_type, cwd: repo })).additionalContext.includes('Use tabs.'));
  // A subagent that only reads and reports goes without them.
  for (const agent_type of ['Explore', 'Plan']) assert.equal(hook(JSON.stringify({ hook_event_name: 'SubagentStart', agent_type, cwd: repo })), null);

  // Outside a repository, the session's project directory is used rather than wherever the cwd has moved to.
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-plain-'));
  fs.mkdirSync(path.join(plain, '.crew'));
  fs.mkdirSync(path.join(plain, 'sub'));
  fs.writeFileSync(path.join(plain, '.crew', 'instructions.md'), 'No repo here.');
  assert.ok(hook(JSON.stringify({ hook_event_name: 'SessionStart', cwd: path.join(plain, 'sub') }), { CLAUDE_PROJECT_DIR: plain }).additionalContext.includes('No repo here.'));

  // Nothing to say is silence; a broken call is said, with a valid event name.
  assert.equal(hook(JSON.stringify({ hook_event_name: 'SessionStart', cwd: os.tmpdir() }), { CLAUDE_PROJECT_DIR: os.tmpdir() }), null);
  const broken = hook('not json');
  assert.equal(broken.hookEventName, 'SessionStart');
  assert.match(broken.additionalContext, /could not load the shared instructions/);
});

test('a job carries its mission and starting notes, and is kept with a mission that is still kept', async () => {
  const repo = tempRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-'));
  const adapter: Adapter = { start: async (ctl) => ctl.done('ok'), reply: async () => {}, answer: async () => {}, cancel: async () => {}, shutdown: () => {} };
  const kept = new Set(['m-kept']);
  const make = () => new Jobs(home, () => config, { codex: adapter, antigravity: adapter }, { onEvent: () => {}, onJob: () => {}, onAttention: () => {}, keepsMission: (id) => kept.has(id) });
  const jobs = make();
  const review = { target: { type: 'uncommittedChanges' as const }, mode: 'adversarial' as const };

  const first = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review, mission: 'm-kept', notes: ['started under a mission'] }));
  assert.equal(first.mission, 'm-kept');
  assert.deepEqual(first.notes, ['started under a mission']);
  const dropped = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review, mission: 'm-gone' }));
  // Notes that are not a list of strings must not stop the job.
  const odd = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review, notes: 'not a list' as never }));
  assert.deepEqual(odd.notes, []);
  // Ended long ago, so only the history limit and the mission decide.
  for (const job of [first, dropped, odd]) { acknowledge(jobs, job); job.endedAt = 1; }

  // Push both past the history limit with newer finished jobs, copied from one with no mission rather than run one by one.
  for (let i = 0; i < 201; i++) {
    const id = `history-${i}`;
    jobs.jobs.set(id, { ...odd, id, createdAt: odd.createdAt + i + 1 });
  }
  jobs.flush();
  const reloaded = make();
  assert.ok(reloaded.jobs.has(first.id), 'the job of a kept mission survives the history limit');
  assert.deepEqual(jobs.list().map((job) => job.id), reloaded.list().map((job) => job.id));
  assert.ok(!reloaded.jobs.has(dropped.id));
});

test('a job that runs alone is refused while others are active, and holds off every other start until it ends', async () => {
  const repo = tempRepo();
  const running: JobCtl[] = [];
  const { jobs } = harness((ctl) => { running.push(ctl); });
  const review = { target: { type: 'uncommittedChanges' as const }, mode: 'adversarial' as const };
  const start = (exclusive?: boolean) => jobs.create({ kind: 'delegate', cwd: repo, task: 'measure', exclusive });
  const until = async (job: Job, state: Job['state']) => { while (job.state !== state) await jobs.wait(job.id, job.seq, 1000); };

  // Only an engineer can measure; the refusal comes before anything is created.
  await assert.rejects(jobs.create({ kind: 'review', cwd: repo, review, exclusive: true }), /A review job cannot run alone/);
  await assert.rejects(jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'], exclusive: true }), /A polish job cannot run alone/);
  assert.equal(jobs.list().length, 0);

  const ordinary = await start();
  await assert.rejects(start(true), new RegExp(`cannot start while 1 other job\\(s\\) are active: ${ordinary.id} \\(running\\)\\. Wait for a running job with wait`));
  // One that waits on the user will not end by waiting, and the refusal says so.
  running[0].waiting('approval', 'run tests?');
  await assert.rejects(start(true), new RegExp(`${ordinary.id} \\(waiting on the user\\)`));
  running[0].resumed();
  running[0].done('ok');
  await until(ordinary, 'done');

  // A start that fails gives its place back.
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: path.join(repo, 'missing'), task: 'x' }), /cwd does not exist/);

  // Two starts at once: the check happens before either is registered, yet only one gets through.
  const both = await Promise.allSettled([start(true), start()]);
  assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected']);
  const alone = (both[0] as PromiseFulfilledResult<Job>).value;
  assert.equal(alone.exclusive, true);
  assert.match(alone.instructions, /# Measurement\nThis job has the machine to itself/);
  assert.match(String((both[1] as PromiseRejectedResult).reason), /must run alone is starting right now\. Try again in a moment/);

  await assert.rejects(start(), new RegExp(`Job ${alone.id} \\(running\\) is measuring and has the machine to itself`));
  // A follow-up to a finished job would set its worker running again, so it waits too.
  await assert.rejects(jobs.reply(ordinary.id, { message: 'one more thing' }), /is measuring and has the machine to itself/);
  assert.equal(ordinary.state, 'done');

  running.at(-1)!.done('measured');
  await until(alone, 'done');
  const after = await start();
  assert.equal(after.exclusive, undefined);
  assert.ok(!after.instructions.includes('# Measurement'));
  // And the measuring job cannot take another turn while something else is active.
  await assert.rejects(jobs.reply(alone.id, { message: 'measure again' }), /cannot start while 1 other job/);
});

test('every worker that runs commands is given the shared-machine rules, and a review is told to stay static in its instructions', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => ctl.done('ok'));
  const target = { type: 'uncommittedChanges' as const };

  const delegate = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const polish = await settled(jobs, await jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'] }));
  const prompted = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review: { target, mode: 'adversarial' } }));
  // Codex's built-in review is sent no prompt, so what it must know has to be in the instructions.
  const native = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review: { target, mode: 'standard' } }));
  assert.ok(native.nativeReview);
  for (const job of [delegate, prompted, native]) {
    const text = job.instructions;
    // After the role, so the role still comes first, and saying that the role still decides.
    assert.ok(text.indexOf('# Role:') === 0 && text.indexOf('# This machine is shared') > 0, job.kind);
    // A reviewer that only reads starts nothing, so it is told to run checks that end by themselves instead.
    assert.equal(text.includes('Run only commands that end by themselves'), job.kind === 'review', job.kind);
    assert.equal(text.includes('Have the system pick a free port'), job.kind === 'delegate', job.kind);
    assert.ok(!job.prompt.includes('This machine is shared'));
  }

  // A reviewer that cannot run commands is not told to run checks.
  const reader = resolveConfig({ roles: { review: { agent: 'antigravity' } } });
  const other = harness((ctl) => ctl.done('ok'), () => reader);
  const handed = await settled(other.jobs, await other.jobs.create({ kind: 'review', cwd: repo, review: { target, mode: 'adversarial' } }));
  assert.match(handed.instructions, /# Static review\nReview by reading\. You cannot run anything in this role/);
  assert.ok(!handed.instructions.includes('Run only commands that end by themselves'));
  // Nor told how to share the machine: it can start nothing on it. The same holds for the default editor, Antigravity.
  assert.ok(!handed.instructions.includes('# This machine is shared'));
  assert.equal(polish.agent, 'antigravity');
  assert.ok(polish.instructions.startsWith('# Role:') && !polish.instructions.includes('# This machine is shared'));
});

test('a review that runs the app gets a snapshot of the change and leaves nothing behind', async () => {
  const repo = tempRepo();
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 2;\n');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, 'lib', 'new.js'), 'export const y = 3;\n');
  // The user's own diff settings must not change the patch the snapshot is built from.
  execFileSync('git', ['config', 'diff.noprefix', 'true'], { cwd: repo });
  const seen: Record<string, string> = {};
  const gone = async (job: Job) => {
    for (let tries = 0; job.worktree; tries++) {
      assert.ok(tries < 300, 'the snapshot was not removed');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const { jobs, adapter, calls } = harness((ctl) => {
    seen.cwd = ctl.job.cwd;
    seen.app = fs.readFileSync(path.join(ctl.job.cwd, 'app.js'), 'utf8');
    seen.untracked = fs.readFileSync(path.join(ctl.job.cwd, 'lib', 'new.js'), 'utf8');
    // Whatever the reviewer writes stays in the snapshot.
    fs.writeFileSync(path.join(ctl.job.cwd, 'scratch.txt'), 'x');
    ctl.done('reviewed');
  });
  const review = { target: { type: 'uncommittedChanges' as const }, mode: 'adversarial' as const };
  const job = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review, runsApp: true }));

  assert.notEqual(seen.cwd, repo);
  assert.equal(seen.app, 'export const x = 2;\n');
  assert.equal(seen.untracked, 'export const y = 3;\n');
  assert.equal(job.sandbox, 'workspace-write');
  assert.equal(job.result, null);
  assert.match(job.instructions, /# Running the app\n[^]*snapshot of the change/);
  assert.ok(!job.instructions.includes('Run only commands that end by themselves'));
  await gone(job);
  assert.ok(!fs.existsSync(seen.cwd));
  assert.ok(!fs.existsSync(path.join(repo, 'scratch.txt')));
  assert.equal(execFileSync('git', ['branch', '--list', 'crew-*'], { cwd: repo, encoding: 'utf8' }), '');

  // A follow-up reviews the change as it is then, in a new snapshot.
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 4;\n');
  adapter.reply = async (ctl, message) => {
    calls.push(message);
    seen.again = fs.readFileSync(path.join(ctl.job.cwd, 'app.js'), 'utf8');
    ctl.done('reviewed again');
  };
  await jobs.reply(job.id, { message: 'look again' });
  assert.match(calls[0], /look again\n\nThe snapshot has been refreshed/);
  assert.equal(seen.again, 'export const x = 4;\n');
  await settled(jobs, job);
  await gone(job);
  assert.ok(!fs.existsSync(seen.cwd));
});

test('only a job that can run commands may run the app', async () => {
  const repo = tempRepo();
  const review = { target: { type: 'uncommittedChanges' as const }, mode: 'adversarial' as const };
  const { jobs } = harness((ctl) => ctl.done('ok'));
  await assert.rejects(jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'], runsApp: true }), /A polish job cannot run the app/);
  const delegate = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x', runsApp: true }));
  assert.equal(delegate.runsApp, true);
  assert.match(delegate.instructions, /# Running the app/);

  const reader = resolveConfig({ roles: { review: { agent: 'antigravity' } } });
  const other = harness((ctl) => ctl.done('ok'), () => reader);
  await assert.rejects(other.jobs.create({ kind: 'review', cwd: repo, review, runsApp: true }), /cannot run commands as a reviewer/);
});

test('a refused action goes back to the reviewer once, then to the user', async () => {
  const repo = tempRepo();
  const refuse = (ctl: JobCtl) => ctl.refused('rm -rf ~/cache', 'outside the workspace');
  const { jobs, adapter, calls } = harness((ctl) => {
    refuse(ctl);
    ctl.done('could not clean the cache');
  });
  const reviewers: boolean[] = [];
  adapter.reply = async (ctl, message) => {
    calls.push(message);
    reviewers.push(Boolean(ctl.job.asksUser));
    if (reviewers.length < 3) refuse(ctl);
    ctl.done('again');
  };
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'clean up' }));
  assert.deepEqual(job.refusals, [{ action: 'rm -rf ~/cache', reason: 'outside the workspace', turn: 1 }]);
  assert.match(describe(job), /REFUSED by Codex's automatic reviewer:\n  rm -rf ~\/cache\n  reason: outside the workspace\n.*without asking them again/);
  await assert.rejects(jobs.reply(job.id, { approved_by_user: ' ' }), /must quote what the user said/);

  await jobs.reply(job.id, { approved_by_user: 'delete the cache too' });
  await settled(jobs, job);
  assert.match(calls[0], /As the lead relays it: "delete the cache too"\n\nRun the refused action again, exactly as before:\nrm -rf ~\/cache$/);
  assert.match(describe(job), /no messages of the user were recorded for your session/);
  assert.match(describe(job), /already sent back once/);

  await jobs.reply(job.id, { approved_by_user: 'delete the cache too', message: 'Then report.' });
  await settled(jobs, job);
  assert.match(calls[1], /Then report\.$/);
  // An ordinary follow-up is the automatic reviewer's again.
  await jobs.reply(job.id, { message: 'thanks' });
  await settled(jobs, job);
  assert.deepEqual(reviewers, [false, true, false]);
  // Nothing was refused in that last turn, so there is nothing to send back.
  await assert.rejects(jobs.reply(job.id, { approved_by_user: 'delete the cache too' }), /Nothing was refused in the last turn/);

  // A different action refused later starts with the automatic reviewer again.
  adapter.reply = async (ctl) => {
    ctl.refused('curl https://example.com', 'network');
    ctl.done('blocked');
  };
  await jobs.reply(job.id, { message: 'fetch the page' });
  await settled(jobs, job);
  assert.match(describe(job), /without asking them again/);
  // A retry turn that fails before the worker acts keeps the refusal, and the next retry is the user's.
  adapter.reply = async (ctl) => {
    reviewers.push(Boolean(ctl.job.asksUser));
    ctl.fail('server exited');
  };
  await jobs.reply(job.id, { approved_by_user: 'fetch it' });
  assert.equal(job.state, 'failed');
  assert.match(describe(job), /REFUSED[^]*curl https:\/\/example\.com[^]*already sent back once/);
  await jobs.reply(job.id, { approved_by_user: 'fetch it' });
  assert.deepEqual(reviewers.slice(3), [false, true]);
});

test('a relayed approval carries the user\'s own recorded words, and a translated quote is never refused', async () => {
  const repo = tempRepo();
  const { adapter } = harness((ctl) => {
    ctl.refused('rm -rf ~/cache', 'outside the workspace');
    ctl.done('could not clean the cache');
  });
  const sent: string[] = [];
  adapter.reply = async (ctl, message) => {
    sent.push(message);
    ctl.refused('rm -rf ~/cache', 'outside the workspace');
    ctl.done('again');
  };
  const prompts: Record<string, { text: string; at: number }[]> = { lead: [{ text: '캐시도 지워 줘.\n그리고 보고해.', at: 1 }] };
  const jobs = new Jobs(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-')), () => config, { codex: adapter, antigravity: adapter }, {
    onEvent: () => {},
    onJob: () => {},
    onAttention: () => {},
    userPrompts: (session) => prompts[session] ?? [],
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'clean up' }));

  // The lead translated the user's Korean: the retry still goes out, with the user's words verbatim beside it.
  await jobs.reply(job.id, { approved_by_user: 'Delete the cache too', lead_session: 'lead' });
  await settled(jobs, job);
  assert.match(sent[0], /As the lead relays it: "Delete the cache too"/);
  assert.match(sent[0], /recorded by Crew verbatim[^]*\n- 캐시도 지워 줘\.\n  그리고 보고해\.\n\nRun the refused action again/);
  assert.deepEqual(job.approvals?.map(({ turn, matched, recorded }) => ({ turn, matched, recorded })), [{ turn: 2, matched: false, recorded: 1 }]);
  assert.match(describe(job), /translation or paraphrase/);

  // Spacing, case and punctuation do not matter for the match.
  await jobs.reply(job.id, { approved_by_user: '캐시도 지워 줘', lead_session: 'lead' });
  await settled(jobs, job);
  assert.equal(job.approvals?.at(-1)?.matched, true);
  assert.match(describe(job), /your quote matches one/);
});

test('a job\'s model comes from the lead\'s model, then the user\'s configuration, then the default tier, and never sets its effort', async () => {
  const repo = tempRepo();
  let current = resolveConfig({});
  const { jobs } = harness((ctl) => ctl.done('ok'), () => current);
  const start = (spec: Partial<JobSpec>) => jobs.create({ kind: 'delegate', cwd: repo, task: 't', isolation: 'in_place', ...spec });

  const plain = await start({});
  assert.deepEqual([plain.tier, plain.model, plain.effort], ['standard', tierModel('codex', 'standard'), 'medium']);
  // A family name stands for its tier, and leaves the effort where it was.
  const hard = await start({ model: 'Astra' });
  assert.deepEqual([hard.tier, hard.model, hard.effort], ['frontier', tierModel('codex', 'frontier'), 'medium']);
  const question = await jobs.create({ kind: 'delegate', cwd: repo, task: 'where is x?', ask: true });
  assert.equal(question.tier, 'light');
  const named = await start({ model: 'exact', effort: 'high' });
  assert.deepEqual([named.tier, named.model, named.effort], [undefined, 'exact', 'high']);
  // Another agent's family is refused, naming this agent's.
  await assert.rejects(start({ model: 'neon' }), /neon is Antigravity's model family; Codex offers luna, terra, sol, astra\. Name one of those, or pass agent: "antigravity"/);
  // Under a Claude lead, agent claude starts no worker, so it is not offered.
  await assert.rejects(start({ model: 'opus' }), /opus is Claude's model family; Codex offers luna, terra, sol, astra\. Name one of those\.$/);

  // A model the user configured is kept unless the lead names a model for this job.
  current = resolveConfig({ roles: { delegate: { model: 'mine', effort: 'high' } } });
  const configured = await start({});
  assert.deepEqual([configured.tier, configured.model, configured.effort], [undefined, 'mine', 'high']);
  const tiered = await start({ model: 'terra' });
  // The role's effort is the user's choice and holds whatever model the lead names.
  assert.deepEqual([tiered.tier, tiered.model, tiered.effort], ['light', tierModel('codex', 'light') ?? 'mine', 'high']);

  // Antigravity gets the family; its session resolves it to an exact model.
  current = resolveConfig({ roles: { polish: { agent: 'antigravity' } } });
  const polish = await jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'], isolation: 'in_place' });
  assert.deepEqual([polish.tier, polish.model, polish.effort], ['standard', 'hydrogen', undefined]);
  const literary = await jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'], isolation: 'in_place', model: 'neon' });
  assert.equal(literary.model, 'neon');

  // The economy preset caps the model at the standard tier, even one named outright; effort stays the lead's.
  current = resolveConfig({ preset: 'economy', roles: { polish: { agent: 'antigravity' } } });
  const cheap = await start({});
  assert.deepEqual([cheap.tier, cheap.model, cheap.effort], ['standard', tierModel('codex', 'standard'), 'low']);
  // A model alone keeps the preset's effort; only an effort the lead names replaces it.
  assert.equal((await start({ model: 'terra' })).effort, 'low');
  const lowered = await start({ model: 'astra', effort: 'high' });
  assert.deepEqual([lowered.tier, lowered.model, lowered.effort], ['standard', tierModel('codex', 'standard'), 'high']);
  assert.match(lowered.notes.join('\n'), /astra was asked for, but the economy preset caps Codex at Sol, so this job runs/);
  const astra = await start({ model: 'gpt-6-astra' });
  assert.deepEqual([astra.tier, astra.model], ['standard', tierModel('codex', 'standard')]);
  assert.match(astra.notes.join('\n'), /gpt-6-astra was asked for/);
  // A model Crew cannot rank passes the cap, and the lead is told.
  const other = await start({ model: 'some-unknown-model' });
  assert.deepEqual([other.tier, other.model], [undefined, 'some-unknown-model']);
  assert.match(other.notes.join('\n'), /Crew cannot rank some-unknown-model, so the economy preset's cap at Sol was not applied to it/);
  assert.doesNotMatch(cheap.notes.join('\n'), /asked for|cannot rank/);
  // A model set on the role is the user's own choice and overrides the preset, its cap included; a model the lead names is still capped.
  current = resolveConfig({ preset: 'economy', roles: { delegate: { agents: ['codex'], codex: { model: 'gpt-6-astra' } } } });
  const own = await start({});
  assert.deepEqual([own.tier, own.model, own.effort], [undefined, 'gpt-6-astra', 'low']);
  assert.deepEqual([(await start({ model: 'astra' })).tier, (await start({ model: 'astra' })).model], ['standard', tierModel('codex', 'standard')]);
  current = resolveConfig({ preset: 'economy', roles: { polish: { agent: 'antigravity' } } });
  const argon = await jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'], isolation: 'in_place', model: 'gemini-4-argon' });
  assert.deepEqual([argon.tier, argon.model], ['standard', 'hydrogen']);
  const neon = await jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'], isolation: 'in_place', model: 'gemini-4-neon' });
  assert.deepEqual([neon.tier, neon.model], ['standard', 'hydrogen']);
});

test('each job goes to its role\'s holder, gets the role\'s brief, and refuses a role its options contradict', async (t) => {
  const repo = tempRepo();
  const roles = resolveConfig({ notify: false, codex: config.codex, roles: { refactor: { agent: 'antigravity' }, review: { agent: 'antigravity' }, verify: { agent: 'codex' }, fix: { agents: ['codex'] } } });
  const { jobs, home } = harness((ctl) => ctl.done('ok'), () => roles);
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const review = { target: { type: 'uncommittedChanges' as const }, mode: 'adversarial' as const };

  const refactor = await jobs.create({ kind: 'delegate', role: 'refactor', cwd: repo, task: 'split it', isolation: 'in_place' });
  assert.deepEqual([refactor.role, refactor.agent], ['refactor', 'antigravity']);
  assert.match(refactor.instructions, /# Role: supporting engineer[^]*# This job: refactoring/);
  const release = await jobs.create({ kind: 'delegate', role: 'release', cwd: repo, task: 'cut 1.2', isolation: 'in_place' });
  assert.deepEqual([release.role, release.agent], ['release', 'codex']);
  assert.match(release.instructions, /# This job: release preparation[^]*Do not push, tag, publish/);
  const fix = await jobs.create({ kind: 'delegate', role: 'fix', cwd: repo, task: 'fix the two findings', isolation: 'in_place' });
  assert.deepEqual([fix.role, fix.agent], ['fix', 'codex']);
  assert.match(fix.instructions, /# Role: supporting engineer[^]*# This job: fixing review findings[^]*Do not hide a symptom/);
  // A review that runs the app is the verify role, so it can go to an agent that runs commands while static review does not.
  const verify = await jobs.create({ kind: 'review', cwd: repo, review, runsApp: true });
  assert.deepEqual([verify.role, verify.agent], ['verify', 'codex']);
  const staticReview = await jobs.create({ kind: 'review', cwd: repo, review });
  assert.deepEqual([staticReview.role, staticReview.agent], ['review', 'antigravity']);
  // A role alone is enough: the board sends no kind.
  const fromBoard = await jobs.create({ role: 'refactor', cwd: repo, task: 'x', isolation: 'in_place' } as JobSpec);
  assert.deepEqual([fromBoard.kind, fromBoard.agent], ['delegate', 'antigravity']);
  // The app review's snapshot is removed after its turn and then saves; on Windows that can outlast the test and write into a removed home.
  await settled(jobs, verify);
  for (let tries = 0; verify.worktree && !verify.notes.some((note) => note.includes('Could not remove the review snapshot')); tries++) {
    assert.ok(tries < 1000, 'snapshot removal did not finish');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  await assert.rejects(jobs.create({ kind: 'review', role: 'refactor', cwd: repo, review }), /refactor role runs as a delegate job, not review/);
  await assert.rejects(jobs.create({ kind: 'review', role: 'review', cwd: repo, review, runsApp: true }), /is the verify role/);
  await assert.rejects(jobs.create({ kind: 'review', role: 'verify', cwd: repo, review, runsApp: false }), /verify role runs the app/);
  await assert.rejects(jobs.create({ kind: 'delegate', role: 'debate', cwd: repo, task: 'x' }), /needs debate rounds/);
  await assert.rejects(jobs.create({ kind: 'delegate', role: 'release', cwd: repo, task: 'x', ask: true }), /cannot be a question/);
  await assert.rejects(jobs.create({ kind: 'delegate', role: 'fix', cwd: repo, task: 'x', ask: true }), /cannot be a question/);
  await assert.rejects(jobs.create({ kind: 'delegate', role: 'deploy' as never, cwd: repo, task: 'x' }), /role must be one of/);
  await assert.rejects(jobs.create({ kind: 'delegate', role: 'delegate', cwd: repo, task: 'x', debate: { rounds: 2 } }), /A debate is the debate role, not delegate/);
  await assert.rejects(jobs.create({ kind: 'deploy' as never, cwd: repo, task: 'x' }), /kind must be one of: delegate, review, polish/);

  // Verify on an agent that cannot run commands is refused, never moved to another agent.
  const stuck = resolveConfig({ notify: false, codex: config.codex, roles: { review: { agent: 'antigravity' } } });
  const other = harness((ctl) => ctl.done('ok'), () => stuck);
  t.after(() => { other.jobs.flush(); fs.rmSync(other.home, { recursive: true, force: true, maxRetries: 5 }); });
  await assert.rejects(other.jobs.create({ kind: 'review', cwd: repo, review, runsApp: true }), /verify is assigned to Antigravity, which cannot run commands as a reviewer/);

  // Jobs saved before roles were recorded get theirs from what they were.
  assert.equal(jobRole({ kind: 'delegate', debate: { rounds: 2 } }), 'debate');
  assert.equal(jobRole({ kind: 'review', runsApp: true }), 'verify');
  assert.equal(jobRole({ kind: 'polish' }), 'polish');
});

test('the lead picks one of a role\'s holders per job, and a role Claude holds starts no worker', async (t) => {
  const repo = tempRepo();
  const held = resolveConfig({ notify: false, codex: config.codex, roles: { delegate: { agent: 'codex', also: ['antigravity', 'claude'] }, polish: { agent: 'claude' } } });
  const { jobs, home } = harness((ctl) => ctl.done('ok'), () => held);
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  assert.equal((await jobs.create({ kind: 'delegate', cwd: repo, task: 'x', isolation: 'in_place' })).agent, 'codex');
  assert.equal((await jobs.create({ kind: 'delegate', cwd: repo, task: 'x', isolation: 'in_place', agent: 'antigravity' })).agent, 'antigravity');
  const notHeld = resolveConfig({ notify: false, codex: config.codex });
  const plain = harness((ctl) => ctl.done('ok'), () => notHeld);
  t.after(() => { plain.jobs.flush(); fs.rmSync(plain.home, { recursive: true, force: true, maxRetries: 5 }); });
  await assert.rejects(plain.jobs.create({ kind: 'delegate', cwd: repo, task: 'x', isolation: 'in_place', agent: 'antigravity' }), /antigravity does not hold delegate; its holders are: codex/);
  await assert.rejects(jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'], isolation: 'in_place' }), /polish is held by Claude, which runs no worker here: start it from a lead session/);
  // A Codex lead starts a Claude worker for a role Claude holds, named or not; a Claude Code lead does not.
  const codexLead = '019d0000-0000-7000-8000-000000000001';
  const claudeLead = '019d0000-0000-7000-8000-000000000002';
  jobs.delivery.host(codexLead, 'codex');
  const polish = { kind: 'polish' as const, cwd: repo, targets: ['README.md'], isolation: 'in_place' as const };
  const worker = await jobs.create({ ...polish, agent: 'claude', lead: codexLead });
  assert.equal(worker.agent, 'claude');
  assert.match(worker.id, /^cl-/);
  assert.equal((await jobs.create({ ...polish, lead: codexLead })).agent, 'claude');
  await assert.rejects(jobs.create({ ...polish, agent: 'claude', lead: claudeLead }), /held by Claude, which runs no worker here/);
  // A Codex lead starts no Codex worker, named or the default, and its default skips to the next worker that holds the role.
  const delegate = { kind: 'delegate' as const, cwd: repo, task: 'x', isolation: 'in_place' as const };
  await assert.rejects(jobs.create({ ...delegate, agent: 'codex', lead: codexLead }), /held by Codex, the lead's own agent, which starts no Codex worker/);
  assert.equal((await jobs.create({ ...delegate, lead: codexLead })).agent, 'antigravity');
  assert.equal((await jobs.create({ ...delegate, lead: claudeLead })).agent, 'codex');
  // By default Claude builds too, so a Codex lead's job goes to a Claude worker, and a board-started one to Codex.
  plain.jobs.delivery.host(codexLead, 'codex');
  assert.equal((await plain.jobs.create({ ...delegate, lead: codexLead })).agent, 'claude');
  assert.equal((await plain.jobs.create(delegate)).agent, 'codex');
  // Held by Codex alone, the role is the Codex lead's own work, while a board-started job still goes to Codex.
  const codexOnly = resolveConfig({ notify: false, codex: config.codex, roles: { delegate: { agents: ['codex'] } } });
  const alone = harness((ctl) => ctl.done('ok'), () => codexOnly);
  t.after(() => { alone.jobs.flush(); fs.rmSync(alone.home, { recursive: true, force: true, maxRetries: 5 }); });
  alone.jobs.delivery.host(codexLead, 'codex');
  await assert.rejects(alone.jobs.create({ ...delegate, lead: codexLead }), /held by Codex, the lead's own agent/);
  assert.equal((await alone.jobs.create(delegate)).agent, 'codex');
});

test('a Claude worker uses job, role, preset, and global settings in order', async (t) => {
  const repo = tempRepo();
  let current = resolveConfig({
    notify: false,
    claude: { bin: 'claude', model: 'haiku', effort: 'xhigh' },
    roles: { delegate: { claude: { model: 'opus', effort: 'max' } } },
    preset: 'economy',
    presets: { economy: { claude: { model: 'opus' } } },
  });
  const { jobs, home } = harness((ctl) => ctl.done('ok'), () => current);
  t.after(() => {
    jobs.flush();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const lead = '019d0000-0000-7000-8000-000000000001';
  jobs.delivery.host(lead, 'codex');
  const start = async (spec: Partial<JobSpec> = {}) => {
    const job = await settled(jobs, await jobs.create({ kind: 'delegate', lead, cwd: repo, task: 'x', isolation: 'in_place', ...spec }));
    assert.equal(job.agent, 'claude');
    return [job.model, job.effort, job.tier];
  };
  assert.deepEqual(await start({ model: 'haiku', effort: 'medium' }), ['haiku', 'medium', 'light']);
  assert.deepEqual(await start(), ['opus', 'max', undefined]);
  current = { ...current, roles: resolveConfig({}).roles };
  assert.deepEqual(await start(), ['sonnet', 'low', 'standard']);
  assert.deepEqual(await start({ model: 'opus' }), ['sonnet', 'low', 'standard']);
  assert.deepEqual(await start({ preset: null }), ['haiku', 'xhigh', undefined]);
});

test('a job runs under the preset it was given and keeps it, capping its tier by that preset', async (t) => {
  const repo = tempRepo();
  const best = resolveConfig({ notify: false, codex: config.codex, preset: 'best' });
  const { jobs, home } = harness((ctl) => ctl.done('ok'), () => best);
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const global = await jobs.create({ kind: 'delegate', cwd: repo, task: 'x', isolation: 'in_place' });
  assert.deepEqual([global.preset, global.effort], ['best', 'high']);
  const economy = await jobs.create({ kind: 'delegate', cwd: repo, task: 'x', isolation: 'in_place', model: 'astra', preset: 'economy' });
  assert.deepEqual([economy.preset, economy.effort, economy.tier], ['economy', 'low', 'standard']);
  const none = await jobs.create({ kind: 'delegate', cwd: repo, task: 'x', isolation: 'in_place', preset: null });
  assert.deepEqual([none.preset, none.effort], [null, 'medium']);
  assert.match(describe(economy), /preset: economy/);
});

test('a debate runs read-only for its rounds, keeps the conversation, and ends with a conclusion', async () => {
  const repo = tempRepo();
  const { jobs, adapter, calls } = harness((ctl) => ctl.done('1. disagree: the hook can be lost'));
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: repo, task: 't', debate: { rounds: 0 } }), /A debate takes 1 to 6 rounds/);
  await assert.rejects(jobs.create({ kind: 'review', cwd: repo, task: 't', debate: { rounds: 2 }, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }), /debate role runs as a delegate job, not review/);
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'Should wakes be batched?\n\n# The lead\'s position\nYes.', debate: { rounds: 2 } }));
  assert.equal(job.ask, true);
  assert.equal(job.sandbox, 'read-only');
  assert.equal(job.worktree, null);
  assert.match(job.instructions, /Role: design debater/);
  assert.match(job.prompt, /# Debate\nShould wakes be batched\?[^]*round 1 of 2/);
  assert.match(describe(job), /debate, round 1 of 2/);

  adapter.reply = async (ctl, message) => { calls.push(message); ctl.done('Conclusion: send each wake on its own.'); };
  await jobs.reply(job.id, { message: 'The hook cannot be lost if the Stop hook re-arms it.' });
  await settled(jobs, job);
  assert.match(calls.at(-1)!, /re-arms it\.\n\nThis is the final round \(2 of 2\)\. Answer, then close with your Conclusion\.$/);
  assert.deepEqual(job.exchange?.map(({ turn, from }) => `${turn}:${from}`), ['1:lead', '1:worker', '2:lead', '2:worker']);
  assert.equal(job.exchange?.[2].text, 'The hook cannot be lost if the Stop hook re-arms it.');
  await assert.rejects(jobs.reply(job.id, { message: 'one more' }), /has had its 2 round\(s\)/);
});

test('the bridge runs the lead\'s check after each turn and marks it stale when the branch moves', { skip: !SANDBOXED }, async () => {
  const repo = tempRepo();
  const { jobs, adapter } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'app.js'), 'export const x = 2;\n');
    ctl.done('changed x');
  });
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: repo, task: 't', check: '  ' }), /check must be a shell command/);
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: repo, task: 't', check: 'true', isolation: 'in_place' }), /only a delegate job with a worktree/);
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'bump x', check: 'grep -q "x = 2" app.js && echo checked' }));
  const first = job.receipts?.at(-1);
  assert.equal(first?.turn, 1);
  assert.ok(job.result?.commit && first?.head?.startsWith(job.result.commit));
  assert.equal(first?.check?.exit, 0);
  assert.equal(first?.check?.output, 'checked');
  assert.equal(first?.check?.sandboxed, SANDBOXED);
  assert.match(describe(job), /check by the bridge \(turn 1 at [0-9a-f]{8}\): `grep -q "x = 2" app\.js && echo checked` passed/);

  // Undoing the round leaves the check describing a tree that is gone.
  await jobs.round(job.id, 1, 'undo');
  assert.equal(job.receipts?.at(-1)?.stale, 'round 1 undone');
  assert.match(describe(job), /no longer current: round 1 undone since/);

  // The next turn is checked again, and a failure shows the end of its output.
  adapter.reply = async (ctl) => ctl.done('## Outcome\ndone\n\n## Result\nNothing changed.');
  await jobs.reply(job.id, { message: 'check again' });
  await settled(jobs, job);
  const second = job.receipts?.at(-1);
  assert.equal(second?.turn, 2);
  assert.equal(second?.stale, undefined);
  assert.equal(second?.check?.exit, 1);
  assert.match(describe(job), /failed \(exit 1\)/);
  assert.match(describe(job), /^outcome: done as declared, but the bridge check failed$/m);

  // A check that rewrites tracked files passed on a tree the commit does not hold.
  job.check = 'echo "export const x = 9;" > app.js';
  await jobs.reply(job.id, { message: 'once more' });
  await settled(jobs, job);
  assert.equal(job.receipts?.at(-1)?.check?.exit, 0);
  assert.equal(job.receipts?.at(-1)?.stale, 'the check itself changed app.js');
});

test('a check that rewrites a copied file marks the receipt stale only once the worktree tracks that file', { skip: !SANDBOXED }, async () => {
  const repo = tempRepo();
  // Ignored in the main tree only, so the copy is untracked in the worktree without being ignored there.
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), '.env\n');
  fs.writeFileSync(path.join(repo, '.env'), 'KEY=1\n');
  const { jobs, adapter } = harness((ctl) => ctl.done('ok'));
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x', check: 'echo more >> .env' }));
  assert.deepEqual(job.worktree?.copied, ['.env']);
  assert.equal(job.receipts?.at(-1)?.check?.exit, 0);
  assert.equal(job.receipts?.at(-1)?.stale, undefined);

  // As after a sync that brought in a commit tracking it: the file is now part of what the commit holds.
  execFileSync('git', ['add', '-f', '.env'], { cwd: job.worktree!.path });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-qm', 'the lead tracks it'], { cwd: job.worktree!.path });
  adapter.reply = async (ctl) => ctl.done('ok');
  await jobs.reply(job.id, { message: 'again' });
  await settled(jobs, job);
  assert.equal(job.receipts?.at(-1)?.check?.exit, 0);
  assert.equal(job.receipts?.at(-1)?.stale, 'the check itself changed .env');
});

test('a check cannot rewrite .git, reach outside sockets, or outlive its run, and stops when cancelled', { skip: !SANDBOXED }, async () => {
  const repo = tempRepo();
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-check-tmp-')));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-outside-')));
  const marker = path.join(tmp, 'late');
  try {
    // The bridge runs git here after the check; a .git it could rewrite would run commands outside the sandbox.
    const git = await runCheck('echo "gitdir: ./.evil" > .git/HEAD.lock && echo wrote', repo, tmp, []);
    assert.notEqual(git.exit, 0);
    assert.doesNotMatch(git.output, /wrote/);
    if (process.platform === 'darwin') {
      const socket = await runCheck(`/usr/bin/nc -U ${JSON.stringify(path.join(outside, 'agent.sock'))} < /dev/null; echo "nc=$?"`, repo, tmp, []);
      assert.match(socket.output, /Operation not permitted|nc=1/);
    }
    // A process the check leaves behind is stopped with it.
    await runCheck(`(sleep 3; touch ${JSON.stringify(marker)}) & echo started`, repo, tmp, []);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    assert.equal(fs.existsSync(marker), false);
    const stop = new AbortController();
    const running = runCheck('sleep 30', repo, tmp, [], { signal: stop.signal });
    stop.abort();
    const cancelled = await running;
    assert.equal(cancelled.exit, null);
    assert.match(cancelled.output, /stopped: the job was cancelled/);
    assert.ok(cancelled.ms < 10_000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Codex\'s Windows sandbox gets the macOS limits as literal TOML, or nothing for a path it cannot quote', () => {
  const args = windowsSandboxArgs('C:\\wt', 'C:\\tmp\\c', ['C:\\home\\.crew\\token'], false)!;
  assert.deepEqual(args.slice(0, 3), ['sandbox', '-c', "default_permissions='crew_check'"]);
  const rules = path.win32.join('C:\\wt', '.git');
  assert.equal(args[4], `permissions.crew_check.filesystem={':root'='read','C:\\wt'='write','C:\\tmp\\c'='write','${rules}'='read','C:\\home\\.crew\\token'='deny'}`);
  assert.equal(args[6], 'permissions.crew_check.network.enabled=false');
  assert.equal(windowsSandboxArgs('C:\\wt', 'C:\\tmp\\c', [], true)![6], 'permissions.crew_check.network.enabled=true');
  assert.equal(windowsSandboxArgs("C:\\it's", 'C:\\tmp', [], false), null);
});

test('a check without the network reaches local servers and its own sockets, and nothing else', { skip: !SANDBOXED || process.platform !== 'darwin' }, async (t) => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-check-net-')));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-outside-')));
  const tmp = path.join(cwd, 'tmp');
  fs.mkdirSync(tmp);
  const servers: net.Server[] = [];
  t.after(() => {
    for (const server of servers) server.close();
    for (const dir of [cwd, outside]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const serve = async (where: number | string) => {
    const server = net.createServer((socket) => socket.end('hi'));
    servers.push(server);
    await new Promise<void>((resolve) => (typeof where === 'number' ? server.listen(where, '127.0.0.1', resolve) : server.listen(where, resolve)));
    return server;
  };
  const port = ((await serve(0)).address() as net.AddressInfo).port;
  await serve(path.join(outside, 's'));
  await serve(path.join(tmp, 's'));
  const connect = (target: string) => runCheck(
    `node -e "const s = require('node:net').connect(${target}); s.setTimeout(2000, () => { console.log('TIMEOUT'); s.destroy(); }); s.on('error', (e) => console.log('ERR', e.code)); s.on('data', (d) => console.log('OK', String(d)));"`,
    cwd, tmp, []).then((result) => result.output);
  assert.equal(await connect(`${port}, '127.0.0.1'`), 'OK hi');
  assert.equal(await connect(`'${path.join(tmp, 's')}'`), 'OK hi');
  // 192.0.2.0/24 is reserved for documentation: refused here, and unreachable if the rule were missing.
  assert.equal(await connect(`80, '192.0.2.1'`), 'ERR EPERM');
  assert.equal(await connect(`'${path.join(outside, 's')}'`), 'ERR EPERM');
});

test('a check ends at its own limit when the daemon that started it is killed, and its own wait is not held up', { skip: !SANDBOXED || process.platform !== 'darwin' }, async (t) => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-check-orphan-')));
  const tmp = path.join(cwd, 'tmp');
  fs.mkdirSync(tmp);
  const listener = net.createServer();
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => { listener.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const port = (listener.address() as net.AddressInfo).port;
  // A watchdog whose sleep the command itself ends does not take the check with it.
  const spared = await runCheck('sleep 0.2; kill $(pgrep -g 0 -x sleep); sleep 0.5; echo survived', cwd, tmp, [], { timeoutMs: 5000, graceMs: 20_000 });
  assert.deepEqual([spared.exit, spared.output.split('\n').at(-1)], [0, 'survived']);
  // The command's own jobs and `wait` see nothing of the watchdog: it returns at once, well inside the limit.
  const waited = await runCheck('(sleep 0.2; echo first) & (sleep 0.1; echo second) & wait; echo waited', cwd, tmp, [], { timeoutMs: 5000, graceMs: 20_000 });
  assert.deepEqual([waited.exit, waited.timedOut, waited.output.split('\n').at(-1)], [0, false, 'waited']);
  assert.ok(waited.ms < 3000, `took ${waited.ms} ms`);
  // A daemon that is killed takes its timer with it; the check holds a socket until something ends it.
  const connected = new Promise<net.Socket>((resolve) => listener.once('connection', resolve));
  const hold = `node -e "const s = require('node:net').connect(${port}, '127.0.0.1'); s.setTimeout(25000, () => s.destroy()); s.resume()"`;
  const daemon = spawn(process.execPath, ['--input-type=module', '-e',
    `import { runCheck } from ${JSON.stringify(new URL('../plugin/bridge/check.ts', import.meta.url).href)};
     await runCheck(${JSON.stringify(hold)}, ${JSON.stringify(cwd)}, ${JSON.stringify(tmp)}, [], { timeoutMs: 3000, graceMs: 500 });`], { stdio: 'ignore' });
  // If the check never connects, its daemon ends it at the timeout and exits: a failure here, not a wait without end.
  const socket = await Promise.race([connected, new Promise<never>((_resolve, reject) => daemon.once('exit', () => reject(new Error('the check ended before it connected'))))]);
  const closed = new Promise<number>((resolve) => socket.once('close', () => resolve(Date.now())));
  socket.on('error', () => {});
  const killed = Date.now();
  daemon.kill('SIGKILL');
  const ended = await Promise.race([closed, new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))]);
  socket.destroy();
  assert.ok(ended !== null, 'the check outlived its limit');
  // It was the limit that ended it, not the daemon's death: the group is its own.
  assert.ok(ended - killed > 500, `ended ${ended - killed} ms after the kill`);
});

test('on Windows a check ends with the daemon that started it when the daemon is killed', { skip: !SANDBOXED || process.platform !== 'win32' }, async (t) => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-check-orphan-')));
  const tmp = path.join(cwd, 'tmp');
  fs.mkdirSync(tmp);
  const listener = net.createServer();
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => { listener.close(); fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  const port = (listener.address() as net.AddressInfo).port;
  const connected = new Promise<net.Socket>((resolve) => listener.once('connection', resolve));
  const hold = `node -e "const s = require('node:net').connect(${port}, '127.0.0.1'); s.setTimeout(25000, () => s.destroy()); s.resume()"`;
  // Detached, as the plugin and the app start the daemon. Its own timer is far off, so only its death can end the check.
  const daemon = spawn(process.execPath, ['--input-type=module', '-e',
    `import { runCheck } from ${JSON.stringify(new URL('../plugin/bridge/check.ts', import.meta.url).href)};
     await runCheck(${JSON.stringify(hold)}, ${JSON.stringify(cwd)}, ${JSON.stringify(tmp)}, [], { timeoutMs: 60_000 });`], { stdio: 'ignore', detached: true, windowsHide: true });
  const socket = await Promise.race([connected, new Promise<never>((_resolve, reject) => daemon.once('exit', () => reject(new Error('the check ended before it connected'))))]);
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  socket.on('error', () => {});
  daemon.kill('SIGKILL');
  // Node holds a child it does not detach, the job host here, in a job object that kills it when the daemon's handle
  // closes; the host's own job, nested in that one, takes the rest of the check.
  const ended = await Promise.race([closed.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), 8000))]);
  socket.destroy();
  assert.ok(ended, 'the check outlived the daemon');
});

test('a check is not run where the worker\'s limits cannot be applied', async () => {
  const result = await runCheck('true', os.tmpdir(), os.tmpdir(), [], { platform: 'linux' });
  assert.equal(result.exit, null);
  assert.match(checkLine(result), /^`true` not run: only macOS and Windows can hold the check to the worker's limits/);
});

test('a review records what it read at the start of each turn', async () => {
  const repo = tempRepo();
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 3;\n');
  const { jobs } = harness((ctl) => ctl.done('looks fine'));
  const job = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }));
  const receipt = job.receipts?.at(-1);
  assert.equal(receipt?.reviewed?.target, 'uncommitted changes');
  assert.match(receipt?.reviewed?.diff ?? '', /^[0-9a-f]{12}$/);
  assert.equal(receipt?.head, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim());
  assert.match(describe(job), /reviewed \(turn 1\): uncommitted changes at [0-9a-f]{8}, diff [0-9a-f]{12}/);
});

test('a follow-up sent while a job is being discarded is refused, not started in a removed worktree', async () => {
  const repo = tempRepo();
  const { jobs, calls } = harness((ctl) => ctl.done('built'));
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const discard = jobs.discard(job.id);
  await assert.rejects(jobs.reply(job.id, { message: 'one more thing' }), /is being discarded/);
  await discard;
  assert.equal(job.state, 'done');
  assert.equal(job.worktree, null);
  assert.deepEqual(calls, []);
});

for (const kind of ['delegate', 'polish'] as const) {
  test(`${kind} records each changing turn, and undo and keep recompute the branch result`, async () => {
    const repo = tempRepo();
    const { jobs, adapter, events, home } = harness((ctl) => {
      fs.writeFileSync(path.join(ctl.job.cwd, 'new.js'), 'export const y = 2;\n');
      ctl.done('first');
    });
    const job = await settled(jobs, await jobs.create({ kind, cwd: repo, task: 'x', targets: kind === 'polish' ? ['new.js'] : undefined }));
    const first = structuredClone(job.rounds![0]);
    assert.equal(first.turn, 1);
    assert.equal(first.commit, job.result!.commit);
    assert.deepEqual(first.files, ['new.js']);
    assert.match(first.stat, /1 file changed, 1 insertion/);
    assert.equal(first.state, 'kept');
    assert.ok(first.at >= job.createdAt && first.at <= Date.now());

    adapter.reply = async (ctl) => {
      fs.writeFileSync(path.join(ctl.job.cwd, 'README.md'), 'second turn\n');
      ctl.done('second');
    };
    await jobs.reply(job.id, { message: 'again' });
    await settled(jobs, job);
    assert.deepEqual(job.rounds!.map((round) => round.turn), [1, 2]);
    assert.deepEqual(job.rounds![0], first);
    assert.deepEqual(job.rounds![1].files, ['README.md']);
    assert.match(job.rounds![1].stat, /1 file changed, 1 insertion\(\+\), 1 deletion/);
    assert.deepEqual(job.result!.files, ['README.md', 'new.js']);
    assert.deepEqual(job.result!.outOfScope, kind === 'polish' ? ['README.md'] : []);

    adapter.reply = async (ctl) => ctl.done('no changes');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: job.cwd, encoding: 'utf8' });
    await jobs.reply(job.id, { message: 'check once more' });
    await settled(jobs, job);
    assert.equal(job.turns, 3);
    assert.equal(job.rounds!.length, 2);
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: job.cwd, encoding: 'utf8' }), head);

    const seq = job.seq;
    assert.equal(await jobs.round(job.id, 2, 'undo'), job);
    assert.equal(fs.readFileSync(path.join(job.cwd, 'README.md'), 'utf8'), 'hello\n');
    assert.deepEqual(job.result!.files, ['new.js']);
    assert.match(job.result!.stat, /1 file changed, 1 insertion/);
    assert.deepEqual(job.result!.outOfScope, []);
    assert.equal(job.rounds![1].state, 'undone');
    assert.equal(job.rounds![1].revert, job.result!.commit);
    assert.equal(job.seq, seq + 1);
    assert.equal(events.at(-1)!.kind, 'progress');
    assert.equal(events.at(-1)!.job_id, job.id);
    assert.equal(events.at(-1)!.detail, 'round 2 undone');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'jobs.json'), 'utf8')).jobs[0].rounds, job.rounds);

    await jobs.round(job.id, 2, 'keep');
    assert.equal(fs.readFileSync(path.join(job.cwd, 'README.md'), 'utf8'), 'second turn\n');
    assert.equal(job.rounds![1].state, 'kept');
    assert.ok(!('revert' in job.rounds![1]));
    assert.deepEqual(job.result!.files, ['README.md', 'new.js']);
    assert.match(job.result!.stat, /2 files changed/);
    assert.deepEqual(job.result!.outOfScope, kind === 'polish' ? ['README.md'] : []);
    assert.equal(job.result!.commit, execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: job.cwd, encoding: 'utf8' }).trim());
    assert.equal(events.at(-1)!.detail, 'round 2 kept');

    await jobs.round(job.id, 1, 'undo');
    const sent: string[] = [];
    adapter.reply = async (ctl, message) => {
      sent.push(message);
      assert.equal(fs.existsSync(path.join(ctl.job.cwd, 'new.js')), false);
      fs.writeFileSync(path.join(ctl.job.cwd, 'later.js'), 'later\n');
      ctl.done('continued after undo');
    };
    await jobs.reply(job.id, { message: 'continue' });
    await settled(jobs, job);
    assert.deepEqual(job.rounds!.map((round) => [round.turn, round.state]), [[1, 'undone'], [2, 'kept'], [4, 'kept']]);
    assert.deepEqual(job.rounds![2].files, ['later.js']);
    assert.deepEqual(job.result!.files, ['README.md', 'later.js']);
    // Round 2 was undone and kept again before this turn, so only round 1 is news to the worker.
    assert.match(sent[0], /^continue\n\nThe changes you made in turn 1 \(new\.js\) were undone/);
    assert.doesNotMatch(sent[0], /turn 2|restored/);
    assert.equal(job.rounds![0].toldWorker, 'undone');

    adapter.reply = async (ctl, message) => {
      sent.push(message);
      ctl.done('no changes');
    };
    await jobs.reply(job.id, { message: 'and now?' });
    await settled(jobs, job);
    assert.equal(sent[1], 'and now?');

    await jobs.round(job.id, 1, 'keep');
    await jobs.reply(job.id, { message: 'last' });
    await settled(jobs, job);
    assert.match(sent[2], /The changes you made in turn 1 \(new\.js\), undone earlier, were restored/);
    assert.ok(!('toldWorker' in job.rounds![0]));
    await jobs.discard(job.id);
  });
}

test('round refusals leave the job and worktree unchanged', async () => {
  const repo = tempRepo();
  const { jobs, adapter, events } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'README.md'), 'first\n');
    ctl.done('changed');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const snapshot = () => ({
    job: structuredClone(job), events: events.length,
    head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: job.cwd, encoding: 'utf8' }),
    status: execFileSync('git', ['status', '--porcelain'], { cwd: job.cwd, encoding: 'utf8' }),
    file: fs.readFileSync(path.join(job.cwd, 'README.md'), 'utf8'),
  });
  const refuses = async (id: string, turn: number, action: 'undo' | 'keep', reason: RegExp) => {
    const before = snapshot();
    await assert.rejects(jobs.round(id, turn, action), reason);
    assert.deepEqual(snapshot(), before);
  };
  await refuses('missing', 1, 'undo', /No job with id/);
  await refuses(job.id, 99, 'undo', /no round for turn 99/);
  await refuses(job.id, 1, 'keep', /already kept/);
  await jobs.round(job.id, 1, 'undo');
  await refuses(job.id, 1, 'undo', /already undone/);
  await jobs.round(job.id, 1, 'keep');

  let worker!: JobCtl;
  adapter.reply = async (ctl) => { worker = ctl; };
  await jobs.reply(job.id, { message: 'continue' });
  await refuses(job.id, 1, 'undo', /still running/);
  worker.waiting('question', 'what next?');
  await refuses(job.id, 1, 'undo', /still waiting/);
  worker.resumed();
  worker.done('done');
  await settled(jobs, job);

  fs.writeFileSync(path.join(job.cwd, 'README.md'), 'uncommitted\n');
  await refuses(job.id, 1, 'undo', /uncommitted changes/);
  fs.writeFileSync(path.join(job.cwd, 'README.md'), 'first\n');

  const tree = job.worktree!;
  // A removed directory can leave the saved worktree record behind.
  execFileSync('git', ['worktree', 'remove', '--force', tree.path], { cwd: repo });
  const beforeMissing = structuredClone(job);
  await assert.rejects(jobs.round(job.id, 1, 'undo'), /worktree is gone or discarded/);
  assert.deepEqual(job, beforeMissing);
  await jobs.discard(job.id);
  const beforeDiscarded = structuredClone(job);
  await assert.rejects(jobs.round(job.id, 1, 'undo'), /worktree is gone or discarded/);
  assert.deepEqual(job, beforeDiscarded);
});

for (const action of ['undo', 'keep'] as const) {
  test(`a conflicting round ${action} aborts without changing the worktree or job`, async () => {
    const repo = tempRepo();
    const { jobs, adapter, events } = harness((ctl) => {
      fs.writeFileSync(path.join(ctl.job.cwd, 'README.md'), 'first\n');
      fs.writeFileSync(path.join(ctl.job.cwd, 'new.js'), 'first\n');
      ctl.done('first');
    });
    const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
    if (action === 'keep') await jobs.round(job.id, 1, 'undo');
    adapter.reply = async (ctl) => {
      fs.writeFileSync(path.join(ctl.job.cwd, 'README.md'), 'conflicting later edit\n');
      ctl.done('second');
    };
    await jobs.reply(job.id, { message: 'replace the same line' });
    await settled(jobs, job);
    const before = structuredClone(job);
    const count = events.length;
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: job.cwd, encoding: 'utf8' });
    await assert.rejects(jobs.round(job.id, 1, action), /conflicted files: README\.md/);
    assert.deepEqual(job, before);
    assert.equal(events.length, count);
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: job.cwd, encoding: 'utf8' }), head);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: job.cwd, encoding: 'utf8' }), '');
    assert.equal(fs.readFileSync(path.join(job.cwd, 'README.md'), 'utf8'), 'conflicting later edit\n');
    assert.equal(fs.existsSync(path.join(job.cwd, 'new.js')), action === 'undo');
    if (action === 'undo') assert.equal(fs.readFileSync(path.join(job.cwd, 'new.js'), 'utf8'), 'first\n');
    const revertHead = execFileSync('git', ['rev-parse', '--git-path', 'REVERT_HEAD'], { cwd: job.cwd, encoding: 'utf8' }).trim();
    assert.equal(fs.existsSync(path.resolve(job.cwd, revertHead)), false);
    await jobs.discard(job.id);
  });
}

test('round operations exclude concurrent changes, follow-ups and discard', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'README.md'), 'changed\n');
    ctl.done('done');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const active = [jobs.activeCount];
  const pending = jobs.round(job.id, 1, 'undo');
  active.push(jobs.activeCount);
  await assert.rejects(jobs.round(job.id, 1, 'undo'), /already changing a round/);
  await assert.rejects(jobs.reply(job.id, { message: 'again' }), /changing a round/);
  await assert.rejects(jobs.discard(job.id), /changing a round/);
  await pending;
  active.push(jobs.activeCount);
  const keeping = jobs.round(job.id, 1, 'keep');
  active.push(jobs.activeCount);
  await keeping;
  active.push(jobs.activeCount);
  const discarding = jobs.discard(job.id);
  active.push(jobs.activeCount);
  await assert.rejects(jobs.round(job.id, 1, 'undo'), /being discarded/);
  await discarding;
  active.push(jobs.activeCount);
  assert.deepEqual(active, [0, 1, 0, 1, 0, 1, 0]);
});

test('in-place and review jobs never record rounds', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'README.md'), 'changed\n');
    ctl.touched(path.join(ctl.job.cwd, 'README.md'));
    ctl.done('done');
  });
  const inPlace = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x', isolation: 'in_place' }));
  assert.equal(inPlace.rounds, undefined);
  assert.match(inPlace.result!.stat, /edited in place/);
  for (const runsApp of [false, true]) {
    const review = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, runsApp, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }));
    assert.equal(review.rounds, undefined);
    assert.equal(review.result, null);
    await jobs.discard(review.id);
  }
});

for (const agent of ['codex', 'antigravity'] as const) {
  test(`an ask uses the delegate assignment for ${agent}, runs read-only in cwd and returns only its answer`, async () => {
    const repo = tempRepo();
    const cwd = path.join(repo, 'sub');
    fs.mkdirSync(cwd);
    const assigned = resolveConfig({ roles: { delegate: { agent, model: 'question-model', effort: 'high' } } });
    const { jobs, home } = harness((ctl) => {
      assert.equal(ctl.job.cwd, cwd);
      assert.equal(ctl.job.sandbox, 'read-only');
      assert.equal(ctl.job.worktree, null);
      ctl.done('The answer.');
    }, () => assigned);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' });
    const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd, task: 'How does it work?', ask: true }));
    assert.equal(job.ask, true);
    assert.equal(job.agent, agent);
    assert.equal(job.model, 'question-model');
    // A role written before agents set effort for Codex only.
    assert.equal(job.effort, agent === 'codex' ? 'high' : undefined);
    assert.equal(job.nativeReview, null);
    assert.equal(job.report, 'The answer.');
    assert.equal(job.result, null);
    assert.equal(job.rounds, undefined);
    assert.match(job.instructions, /^# Role: question responder/);
    assert.match(job.instructions, /Change nothing in the repository or anywhere else\. If you were given a directory of your own, checks may write there and only there/);
    assert.match(job.instructions, /Answer in your final message/);
    // Antigravity cannot run commands in a question, so it has nothing to start on the shared machine.
    if (agent === 'codex') assert.match(job.instructions, /# This machine is shared/);
    else assert.doesNotMatch(job.instructions, /# This machine is shared/);
    assert.equal(job.prompt, '# Question\nHow does it work?');
    assert.equal(fs.existsSync(path.join(home, 'worktrees')), false);
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }), head);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }), '');
    await jobs.reply(job.id, { message: 'Explain further.' });
    await settled(jobs, job);
    assert.equal(job.sandbox, 'read-only');
    assert.equal(job.cwd, cwd);
    assert.equal(job.worktree, null);
    assert.equal(job.result, null);
    assert.equal(job.rounds, undefined);
  });
}

test('ask jobs require a question and refuse every conflicting option before starting', async () => {
  const repo = tempRepo();
  const { jobs, home } = harness(() => assert.fail('invalid ask must not start'));
  const spec: JobSpec = { kind: 'delegate', cwd: repo, task: 'Question?', ask: true };
  for (const kind of ['review', 'polish'] as const) {
    await assert.rejects(jobs.create({ ...spec, kind }), /ask job must use kind "delegate"/);
  }
  for (const task of [undefined, '', '  \n']) {
    await assert.rejects(jobs.create({ ...spec, task }), /ask job requires a task/);
  }
  const options: Partial<JobSpec>[] = [{ exclusive: true }, { runsApp: true }, { targets: [] }, { targets: ['README.md'] }, { base: 'HEAD' }, { isolation: 'worktree' }];
  for (const option of options) {
    await assert.rejects(jobs.create({ ...spec, ...option }), /ask job cannot use/);
  }
  assert.equal(jobs.list().length, 0);
  assert.equal(fs.existsSync(path.join(home, 'worktrees')), false);
  assert.equal(execFileSync('git', ['branch', '--list', 'crew-*'], { cwd: repo, encoding: 'utf8' }), '');
});

test('ask jobs also work outside git with explicit in-place isolation', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-question-'));
  const { jobs } = harness((ctl) => ctl.done('answer'));
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd, task: 'Question?', ask: true, isolation: 'in_place' }));
  assert.equal(job.repo, null);
  assert.equal(job.cwd, cwd);
  assert.equal(job.sandbox, 'read-only');
  assert.equal(job.worktree, null);
  assert.equal(job.result, null);
  assert.equal(job.rounds, undefined);
});

test('saved worktree jobs without rounds load and gain rounds on their next changing turn', async () => {
  const repo = tempRepo();
  const first = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'old.js'), 'old\n');
    ctl.done('old bridge');
  });
  const job = await settled(first.jobs, await first.jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  first.jobs.flush();
  const file = path.join(first.home, 'jobs.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete saved.jobs[0].rounds;
  fs.writeFileSync(file, JSON.stringify(saved));
  first.adapter.reply = async (ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'new.js'), 'new\n');
    ctl.done('new bridge');
  };
  const restored = new Jobs(first.home, () => config, { codex: first.adapter, antigravity: first.adapter }, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} });
  const loaded = restored.get(job.id);
  assert.equal(loaded.rounds, undefined);
  await assert.rejects(restored.round(job.id, 1, 'undo'), /no round for turn 1/);
  await restored.reply(job.id, { message: 'next' });
  await settled(restored, loaded);
  assert.equal(loaded.rounds!.length, 1);
  assert.equal(loaded.rounds![0].turn, 2);
  assert.deepEqual(loaded.rounds![0].files, ['new.js']);
  assert.deepEqual(loaded.result!.files, ['new.js', 'old.js']);
  await restored.round(job.id, 2, 'undo');
  assert.deepEqual(loaded.result!.files, ['old.js']);
  await restored.discard(job.id);
});

test('a round changed just before the bridge stopped is recovered from the branch', async () => {
  const repo = tempRepo();
  const first = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'a.js'), 'a\n');
    ctl.done('done');
  });
  const job = await settled(first.jobs, await first.jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  first.jobs.flush();
  const saved = fs.readFileSync(path.join(first.home, 'jobs.json'), 'utf8');
  await first.jobs.round(job.id, 1, 'undo');
  // The revert is on the branch, but the saved job still says the round is kept.
  fs.writeFileSync(path.join(first.home, 'jobs.json'), saved);

  const restored = new Jobs(first.home, () => config, { codex: first.adapter, antigravity: first.adapter }, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} });
  const loaded = restored.get(job.id);
  assert.equal(loaded.rounds![0].state, 'kept');
  await assert.rejects(restored.round(job.id, 1, 'undo'), /already undone/);
  assert.equal(loaded.rounds![0].state, 'undone');
  assert.deepEqual(loaded.result!.files, []);
  await restored.round(job.id, 1, 'keep');
  assert.equal(fs.readFileSync(path.join(loaded.cwd, 'a.js'), 'utf8'), 'a\n');
  assert.deepEqual([loaded.rounds![0].state, loaded.rounds![0].revert], ['kept', undefined]);
  // Undone, kept, and undone again replays to the latest revert.
  await restored.round(job.id, 1, 'undo');
  fs.writeFileSync(path.join(first.home, 'jobs.json'), saved);
  const again = new Jobs(first.home, () => config, { codex: first.adapter, antigravity: first.adapter }, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} });
  await again.round(job.id, 1, 'keep');
  assert.equal(fs.readFileSync(path.join(loaded.cwd, 'a.js'), 'utf8'), 'a\n');
  await again.discard(job.id);
});

test('a round is not changed through a link or on another branch', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'a.js'), 'a\n');
    ctl.done('done');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const tree = job.worktree!.path;
  const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' });

  execFileSync('git', ['switch', '--quiet', '--detach'], { cwd: tree });
  await assert.rejects(jobs.round(job.id, 1, 'undo'), /is not on crew-/);
  execFileSync('git', ['switch', '--quiet', job.worktree!.branch], { cwd: tree });

  // The worktree directory replaced by a link to the main repository, as after a merge.
  const before = head();
  fs.renameSync(tree, `${tree}.moved`);
  fs.symlinkSync(repo, tree);
  await assert.rejects(jobs.round(job.id, 1, 'undo'), /now a link to somewhere else/);
  assert.equal(head(), before);
  assert.equal(job.rounds![0].state, 'kept');
  fs.rmSync(tree);
  fs.renameSync(`${tree}.moved`, tree);
  await jobs.round(job.id, 1, 'undo');
  await jobs.discard(job.id);
});

test('a read-only Codex job gets a scratch directory for the turn, and Antigravity none', async () => {
  const repo = tempRepo();
  let worker!: JobCtl;
  const { jobs, home, adapter } = harness((ctl) => { worker = ctl; });
  const review = await jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } });
  const scratch = path.join(home, 'scratch', review.id);
  assert.equal(review.scratch, scratch);
  assert.ok(fs.statSync(scratch).isDirectory());
  assert.ok(review.instructions.includes(`one directory of your own: \`${scratch}\``));
  fs.writeFileSync(path.join(scratch, 'cache'), 'x');
  worker.done('reviewed');
  await settled(jobs, review);
  // Moved aside at once, so a follow-up that starts immediately cannot inherit it or lose its own to a late removal.
  assert.equal(fs.existsSync(scratch), false);

  // A follow-up turn gets it back, empty.
  adapter.reply = async (ctl) => { worker = ctl; };
  await jobs.reply(review.id, { message: 'look again' });
  assert.deepEqual(fs.readdirSync(scratch), []);
  worker.done('again');
  await settled(jobs, review);

  const ask = await jobs.create({ kind: 'delegate', ask: true, cwd: repo, task: 'why?' });
  assert.equal(ask.scratch, path.join(home, 'scratch', ask.id));
  worker.done('because');
  await settled(jobs, ask);

  // Writable jobs also get a per-turn temp directory.
  const build = await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' });
  assert.equal(build.scratch, path.join(home, 'scratch', build.id));
  assert.ok(build.instructions.includes('# Temporary files'));
  assert.ok(!build.instructions.includes('Your sandbox is read-only'));
  worker.done('built');
  await settled(jobs, build);
  await jobs.discard(build.id);

  const other = harness((ctl) => ctl.done('read'), () => resolveConfig({ notify: false, roles: { review: { agent: 'antigravity' } } }));
  const handed = await settled(other.jobs, await other.jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }));
  assert.equal(handed.scratch, undefined);
});

test('a job whose worktree was removed takes no further turn', async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'a.js'), 'a\n');
    ctl.session('s-1');
    ctl.done('done');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  await jobs.discard(job.id);
  const before = structuredClone(job);
  await assert.rejects(jobs.reply(job.id, { message: 'one more thing' }), /worktree was removed, so it cannot take another turn/);
  assert.deepEqual(job, before);
});

test('Finder metadata does not count as uncommitted work', async () => {
  const repo = tempRepo();
  fs.writeFileSync(path.join(repo, '.DS_Store'), 'x');
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.writeFileSync(path.join(repo, 'sub', '.DS_Store'), 'x');
  const { jobs } = harness((ctl) => ctl.done('done'));
  const clean = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  assert.ok(!clean.notes.some((note) => note.includes('uncommitted path')));
  fs.writeFileSync(path.join(repo, 'real.js'), 'x');
  const dirty = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  assert.ok(dirty.notes.some((note) => note.startsWith('1 uncommitted path(s)')));
  await jobs.discard(clean.id);
  await jobs.discard(dirty.id);
});

test('a follow-up can first bring the worker up to date with the lead, without claiming what the lead changed', async () => {
  const repo = tempRepo();
  const commit = (file: string, text: string) => {
    fs.writeFileSync(path.join(repo, file), text);
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', file], { cwd: repo });
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  };
  const { jobs, adapter } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'worker.js'), 'w\n');
    ctl.session('s-1');
    ctl.done('first');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const ancestor = job.worktree!.base;
  const head = commit('lead.js', 'l\n');

  let told = '';
  adapter.reply = async (ctl, message) => {
    told = message;
    assert.equal(fs.readFileSync(path.join(ctl.job.cwd, 'lead.js'), 'utf8'), 'l\n');
    fs.writeFileSync(path.join(ctl.job.cwd, 'worker.js'), 'w2\n');
    ctl.done('second');
  };
  await jobs.reply(job.id, { message: 'use the new file', sync: true });
  await settled(jobs, job);
  assert.match(told, new RegExp(`commits up to \`${head.slice(0, 8)}\``));
  assert.equal(job.worktree!.base, head);
  // The lead's file is in the worktree but is not the worker's change.
  assert.deepEqual(job.result!.files, ['worker.js']);
  assert.deepEqual(job.rounds!.map((round) => [round.turn, round.files]), [[1, ['worker.js']], [2, ['worker.js']]]);

  await jobs.reply(job.id, { message: 'sync an older commit', sync: ancestor });
  await settled(jobs, job);
  assert.equal(job.worktree!.base, head);
  assert.deepEqual(job.result!.files, ['worker.js']);

  // A merge that conflicts leaves the base and result alone but still delivers the message.
  const conflicting = commit('worker.js', 'lead version\n');
  const before = structuredClone(job);
  await jobs.reply(job.id, { message: 'again', sync: true });
  assert.deepEqual(job.result, before.result);
  await settled(jobs, job);
  assert.ok(told.startsWith('again\n\n'));
  assert.ok(told.includes(conflicting.slice(0, 8)));
  assert.match(told, /conflicted files: worker\.js/);
  assert.equal(job.worktree!.base, before.worktree!.base);
  assert.equal(job.roundsBase, before.roundsBase);
  assert.equal(job.state, 'done');
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: job.cwd, encoding: 'utf8' }), '');

  const review = await settled(jobs, await jobs.create({ kind: 'review', cwd: repo, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } }));
  await assert.rejects(jobs.reply(review.id, { message: 'x', sync: true }), /no worktree of its own/);
  // A worktree moved to another branch is not merged into, even before the job has any round.
  adapter.start = async (ctl) => { ctl.session('s-2'); ctl.done('nothing changed'); };
  const idle = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'y' }));
  assert.equal(idle.rounds, undefined);
  execFileSync('git', ['checkout', '-q', '-b', 'personal-wip'], { cwd: idle.cwd });
  await assert.rejects(jobs.reply(idle.id, { message: 'x', sync: true }), new RegExp(`worktree is not on ${idle.worktree!.branch}`));
  assert.equal(idle.state, 'done');
  // A sync is for the gap between turns: it is refused while the worker is editing, not dropped without a word.
  let live!: JobCtl;
  adapter.reply = async (ctl) => { live = ctl; };
  await jobs.reply(job.id, { message: 'start' });
  await assert.rejects(jobs.reply(job.id, { message: 'and this', sync: true }), /sync brings a finished job up to date/);
  live.done('third');
  await settled(jobs, job);
  await jobs.discard(job.id);
});

test('a conflicting sync still delivers the follow-up and leaves the worktree and base unchanged', async (t) => {
  const repo = tempRepo();
  const { jobs, adapter, home } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'app.js'), 'export const x = 2;\n');
    ctl.done('first');
  });
  t.after(() => {
    jobs.flush();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'change x' }));
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 3;\n');
  execFileSync('git', ['commit', '-qam', 'lead changes x'], { cwd: repo });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim().slice(0, 8);
  const before = structuredClone(job);
  const workerHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: job.cwd, encoding: 'utf8' });
  let worker!: JobCtl;
  let told = '';
  adapter.reply = async (ctl, message) => { worker = ctl; told = message; };

  adapter.start = async (ctl) => { ctl.session('alone'); };
  const alone = await jobs.create({ kind: 'delegate', cwd: home, isolation: 'in_place', task: 'measure', exclusive: true });
  await assert.rejects(jobs.reply(job.id, { message: 'not accepted', sync: true }), /has the machine to itself/);
  assert.deepEqual(job.notes, before.notes);
  assert.equal(job.turns, 1);
  await jobs.cancel(alone.id);

  await jobs.reply(job.id, { message: 'take the lead change into account', sync: true });

  assert.ok(told.startsWith('take the lead change into account\n\n'));
  assert.match(told, /could NOT be brought up to date/);
  assert.ok(told.includes(head));
  assert.match(told, /conflicted files: app\.js/);
  assert.match(told, /worktree is unchanged/);
  assert.ok(told.includes(`git diff HEAD...${head} -- <file>`));
  assert.ok(told.includes(`git show ${head}:<file>`));
  assert.match(told, /so your change will merge/);
  assert.equal(job.state, 'running');
  assert.equal(job.turns, 2);
  assert.equal(job.worktree!.base, before.worktree!.base);
  assert.equal(job.roundsBase, before.roundsBase);
  assert.deepEqual(job.result, before.result);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: job.cwd, encoding: 'utf8' }), workerHead);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: job.cwd, encoding: 'utf8' }), '');
  assert.throws(() => execFileSync('git', ['rev-parse', '--verify', 'MERGE_HEAD'], { cwd: job.cwd, stdio: 'pipe' }));
  assert.equal(fs.readFileSync(path.join(job.cwd, 'app.js'), 'utf8'), 'export const x = 2;\n');
  const note = `Could not be brought up to date with ${head} before turn 2; conflicted files: app.js. The message was sent without it.`;
  assert.ok(job.notes.includes(note));
  worker.done('second');
  await settled(jobs, job);
  assert.equal(job.state, 'done');
  assert.ok(describe(job).includes(note));
  await jobs.discard(job.id);
});

test('sync failures without conflicted files still refuse the follow-up', async (t) => {
  const repo = tempRepo();
  const { jobs, calls, home } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'worker.js'), 'w\n');
    ctl.done('first');
  });
  t.after(() => {
    jobs.flush();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const before = structuredClone(job);
  await assert.rejects(jobs.reply(job.id, { message: 'again', sync: 'refs/heads/missing' }), /rev-parse/);
  assert.deepEqual(job, before);

  fs.writeFileSync(path.join(job.cwd, 'worker.js'), 'uncommitted\n');
  await assert.rejects(jobs.reply(job.id, { message: 'again', sync: true }), /uncommitted changes/);
  assert.equal(fs.readFileSync(path.join(job.cwd, 'worker.js'), 'utf8'), 'uncommitted\n');
  assert.deepEqual(job, before);
  execFileSync('git', ['restore', 'worker.js'], { cwd: job.cwd });

  fs.writeFileSync(path.join(repo, 'lead.js'), 'l\n');
  execFileSync('git', ['add', 'lead.js'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'lead'], { cwd: repo });
  execFileSync('git', ['config', 'merge.ff', 'only'], { cwd: repo });
  await assert.rejects(jobs.reply(job.id, { message: 'again', sync: true }), /Could not merge/);
  assert.deepEqual(job, before);
  assert.deepEqual(calls, []);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: job.cwd, encoding: 'utf8' }), '');
  await jobs.discard(job.id);
});

test('a sync holds the worktree against round changes and discard, and rounds survive a moved base', async () => {
  const repo = tempRepo();
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
  const { jobs, adapter } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'worker.js'), 'w\n');
    ctl.session('s-1');
    ctl.done('first');
  });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  const started = job.worktree!.base;
  await jobs.round(job.id, 1, 'undo');
  // The lead takes the worker's branch as it is, undo included, and commits something of its own.
  git(repo, 'merge', '-q', '--no-edit', job.worktree!.branch);
  fs.writeFileSync(path.join(repo, 'lead.js'), 'l\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'lead');

  let worker!: JobCtl;
  adapter.reply = async (ctl) => { worker = ctl; };
  const syncing = jobs.reply(job.id, { message: 'carry on', sync: true });
  await assert.rejects(jobs.round(job.id, 1, 'keep'), /being brought up to date/);
  await assert.rejects(jobs.discard(job.id), /still running|being brought up to date/);
  await syncing;
  worker.done('second');
  await settled(jobs, job);

  assert.equal(job.roundsBase, started);
  assert.notEqual(job.worktree!.base, started);
  // The undo is behind the new base now, and is still found.
  assert.equal(job.rounds![0].state, 'undone');
  await assert.rejects(jobs.round(job.id, 1, 'undo'), /already undone/);
  await jobs.round(job.id, 1, 'keep');
  assert.equal(fs.readFileSync(path.join(job.cwd, 'worker.js'), 'utf8'), 'w\n');
  await jobs.discard(job.id);
});

test('a job says what its tokens are made of and what the latest turn added', async () => {
  const repo = tempRepo();
  let worker!: JobCtl;
  const { jobs, adapter } = harness((ctl) => { worker = ctl; ctl.session('s-1'); });
  const job = await jobs.create({ kind: 'delegate', cwd: repo, task: 'x' });
  worker.tokens(1000, { input: 900, cachedInput: 600, output: 100 });
  assert.deepEqual(job.tokenUse, { input: 900, cachedInput: 600, output: 100, turn: 1000 });
  const { describe } = await import('../plugin/bridge/render.ts');
  assert.match(describe(job), /tokens: 1,000 \(input 900, of which 600 cached; output 100\)/);
  worker.done('first');
  await settled(jobs, job);

  adapter.reply = async (ctl) => { worker = ctl; };
  await jobs.reply(job.id, { message: 'more' });
  worker.tokens(1400, { input: 1250, cachedInput: 900, output: 150 });
  assert.equal(job.tokenUse!.turn, 400);
  worker.done('second');
  await settled(jobs, job);
  assert.match(describe(job), /output 150; this turn 400\)/);
  // An agent that reports only a total keeps working as before.
  worker.tokens(1500);
  assert.equal(job.tokens, 1500);
  await jobs.discard(job.id);
});

test('a job still being set up counts as active, so the daemon is not replaced under it', async (t) => {
  const repo = tempRepo();
  const { jobs, home } = harness((ctl) => ctl.done('ok'));
  t.after(() => {
    jobs.flush();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const creating = jobs.create({ kind: 'delegate', cwd: repo, task: 'x' });
  // The worktree is not made yet and the job has no id, but stopping now would lose it.
  assert.equal(jobs.list().length, 0);
  assert.equal(jobs.activeCount, 1);
  const job = await settled(jobs, await creating);
  assert.equal(jobs.activeCount, 0);
  // So does a finished job while it is merged up to date for its next turn.
  const replying = jobs.reply(job.id, { message: 'continue', sync: true });
  assert.equal(job.state, 'done');
  assert.equal(jobs.activeCount, 1);
  await settled(jobs, await replying);
  assert.equal(jobs.activeCount, 0);
  await jobs.discard(job.id);
});

test('Windows worktree removal recovers from a failed git removal and preserves linked targets', async (t) => {
  const childProcess = (await import('node:child_process')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { createWorktree, removeWorktree } = await import('../plugin/bridge/git.ts');
  const repo = tempRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-remove-'));
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const wt = await createWorktree(repo, 'cx-123abc', 'HEAD', home);
  const admin = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: wt.path, encoding: 'utf8' }).trim();
  const outside = path.join(repo, 'node_modules', '.bin');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'tool'), 'keep me');
  const link = path.join(wt.path, 'node_modules');
  fs.symlinkSync(path.dirname(outside), link, 'junction');
  const execFile = childProcess.execFile;
  let failures = 0;
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], options: object, callback: (err: Error | null, stdout: string, stderr: string) => void) => {
    if (file === 'attrib') return execFile(process.execPath, ['-e', ''], options, callback);
    if (file === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
      failures++;
      assert.equal(fs.existsSync(link), false, 'links must be detached before Git deletes the tree');
      return execFile(process.execPath, ['-e', 'process.stderr.write("Permission denied"); process.exit(1)'], options, callback);
    }
    assert.ok(!(file === 'git' && args[0] === 'worktree' && args[1] === 'prune'));
    return execFile(file, args, options, callback);
  });
  const fsPromises = (await import('node:fs/promises')).default;
  const rm = fsPromises.rm;
  let removals = 0;
  let adminRemovals = 0;
  t.mock.method(fsPromises, 'rm', (dir: string, options: Parameters<typeof rm>[1]) => {
    assert.deepEqual(options, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (dir === admin) {
      assert.equal(fs.existsSync(wt.path), false);
      // A successful removal can leave metadata behind, and open handles can reject the next attempt.
      if (++adminRemovals === 1) return Promise.resolve();
      if (adminRemovals === 2) return Promise.reject(Object.assign(new Error('still busy'), { code: 'EBUSY' }));
    } else {
      assert.equal(dir, wt.path);
      removals++;
    }
    return rm(dir, options);
  });
  syncBuiltinESMExports();
  await removeWorktree(repo, wt, 'cx-123abc', home, 'win32');
  assert.equal(failures, 1);
  assert.equal(removals, 1);
  assert.equal(adminRemovals, 3);
  assert.equal(fs.existsSync(wt.path), false);
  assert.equal(execFileSync('git', ['branch', '--list', wt.branch], { cwd: repo, encoding: 'utf8' }), '');
  assert.equal(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }).includes(wt.path), false);
  assert.equal(fs.readFileSync(path.join(outside, 'tool'), 'utf8'), 'keep me');
});

test('a review follow-up retries removal of its previous snapshot', async (t) => {
  const repo = tempRepo();
  let worker!: JobCtl;
  const { jobs, home, calls } = harness((ctl) => { worker = ctl; });
  t.after(() => {
    jobs.flush();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const job = await jobs.create({ kind: 'review', cwd: repo, runsApp: true, review: { target: { type: 'uncommittedChanges' }, mode: 'adversarial' } });
  const lock = path.join(repo, '.git', 'refs', 'heads', `${job.worktree!.branch}.lock`);
  fs.writeFileSync(lock, '');
  worker.done('reviewed');
  await settled(jobs, job);
  for (let tries = 0; !job.notes.some((note) => note.includes('Could not remove the review snapshot')); tries++) {
    assert.ok(tries < 300, 'snapshot removal did not fail');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(job.worktree);
  fs.unlinkSync(lock);
  if (process.platform === 'win32') {
    // Windows records the leftovers and asks for crew gc before a follow-up, instead of retrying on reply.
    await assert.rejects(jobs.reply(job.id, { message: 'review again' }), /incomplete cleanup/);
    await jobs.gc({ apply: true, branches: true });
    assert.equal(job.worktree, null);
    assert.equal(job.cleanupPending, undefined);
    return;
  }
  await jobs.reply(job.id, { message: 'review again' });
  assert.ok(calls.some((call) => call.includes('The snapshot has been refreshed')));
  assert.equal(job.error, null);
  await settled(jobs, job);
  for (let tries = 0; job.worktree; tries++) {
    assert.ok(tries < 300, 'snapshot removal did not recover');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
});

for (const replaceRoot of [false, true]) {
  test(`scratch cleanup preserves external targets when ${replaceRoot ? 'the scratch root is a link' : 'scratch contains a link'}`, async (t) => {
    const repo = tempRepo();
    let worker!: JobCtl;
    const { jobs, home } = harness((ctl) => { worker = ctl; });
    t.after(() => {
      jobs.flush();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
      fs.rmSync(repo, { recursive: true, force: true });
    });
    const outside = path.join(repo, 'node_modules', '.bin');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'tool'), 'keep');
    const job = await jobs.create({ kind: 'delegate', ask: true, cwd: repo, task: 'read' });
    if (replaceRoot) fs.rmdirSync(job.scratch!);
    fs.symlinkSync(path.dirname(outside), replaceRoot ? job.scratch! : path.join(job.scratch!, 'node_modules'), 'junction');
    const unlinks = t.mock.method(fs.promises, 'unlink');
    worker.done('read');
    await settled(jobs, job);
    const scratchHome = path.join(home, 'scratch');
    for (let tries = 0; fs.readdirSync(scratchHome).length; tries++) {
      assert.ok(tries < 300, 'scratch cleanup did not finish');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(unlinks.mock.callCount() > 0, 'scratch links must be explicitly detached');
    assert.equal(fs.readFileSync(path.join(outside, 'tool'), 'utf8'), 'keep');
  });
}

test('worktree safety checks run before detaching links or deleting files', async (t) => {
  const { createWorktree, removeWorktree } = await import('../plugin/bridge/git.ts');
  const repo = tempRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-remove-safety-'));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const wt = await createWorktree(repo, 'cx-123abc', 'HEAD', home);
  const link = path.join(wt.path, 'outside');
  fs.symlinkSync(repo, link, 'junction');
  await assert.rejects(removeWorktree(repo, wt, 'cx-000000', home), /Refusing to remove/);
  await assert.rejects(removeWorktree(repo, { ...wt, path: repo }, 'cx-123abc', home), /Refusing to remove/);
  execFileSync('git', ['switch', '--quiet', '--detach'], { cwd: wt.path });
  await assert.rejects(removeWorktree(repo, wt, 'cx-123abc', home), /different branch/);
  execFileSync('git', ['switch', '--quiet', wt.branch], { cwd: wt.path });
  const metadata = path.join(wt.path, '.git');
  fs.renameSync(metadata, `${metadata}.saved`);
  fs.symlinkSync(`${metadata}.saved`, metadata);
  await assert.rejects(removeWorktree(repo, wt, 'cx-123abc', home), /no longer a linked worktree/);
  fs.unlinkSync(metadata);
  fs.renameSync(`${metadata}.saved`, metadata);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'hello\n');
  await removeWorktree(repo, wt, 'cx-123abc', home);
  assert.equal(fs.existsSync(wt.path), false);
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'hello\n');
});

test('result uses kept commits after a no-change follow-up and omits an unknown cherry-pick', async (t) => {
  const repo = tempRepo();
  const h = harness((ctl) => {
    fs.appendFileSync(path.join(ctl.job.cwd, 'README.md'), 'improved\n');
    ctl.done('edited');
  });
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  const job = await settled(h.jobs, await h.jobs.create({ kind: 'polish', cwd: repo, targets: ['README.md'] }));
  const first = job.result!.commit!;
  await h.jobs.reply(job.id, { message: 'check again' });
  await settled(h.jobs, job);
  assert.equal(job.result!.commit, null);
  assert.ok(job.result!.files.length);
  assert.match(describe(job), new RegExp(`or cherry-pick ${first}\\)`));
  job.rounds!.push({ ...job.rounds![0], turn: 3, commit: 'kept-second' }, { ...job.rounds![0], turn: 4, commit: 'undone-third', state: 'undone' });
  assert.match(describe(job), new RegExp(`or cherry-pick ${first} kept-second\\)`));
  assert.doesNotMatch(describe(job), /undone-third|null/);
  delete job.rounds;
  assert.doesNotMatch(describe(job), /cherry-pick/);
});

test('only the latest turn refusal qualifies a no-change result, including repeated notes', async (t) => {
  const h = harness((ctl) => { ctl.note('The bridge refused an action.', { declined: true }); ctl.done('no changes'); });
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await settled(h.jobs, await h.jobs.create({ kind: 'polish', cwd: h.home, isolation: 'in_place', targets: ['README.md'] }));
  assert.match(describe(job), /changes: none — .*refused or declined.*notes below/);
  await h.jobs.reply(job.id, { message: 'again' });
  await settled(h.jobs, job);
  assert.doesNotMatch(describe(job), /changes: .*refused or declined/);
  h.adapter.reply = async (ctl) => { ctl.note('The bridge refused an action.', { declined: true }); ctl.done('stopped'); };
  await h.jobs.reply(job.id, { message: 'again' });
  await settled(h.jobs, job);
  assert.match(describe(job), /changes: none — .*refused or declined/);
  h.adapter.reply = async (ctl) => { ctl.refused('edit', 'denied'); ctl.done('stopped'); };
  await h.jobs.reply(job.id, { message: 'again' });
  await settled(h.jobs, job);
  assert.match(describe(job), /changes: none — .*refusals\/notes below/);
});


test('read-only jobs reject explicitly named plugins before starting', async (t) => {
  const h = harness((ctl) => ctl.done('done'));
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
  const review = { target: { type: 'uncommittedChanges' as const }, mode: 'adversarial' as const };
  for (const plugins of [['browser'], ['computer-use']]) {
    await assert.rejects(h.jobs.create({ kind: 'review', cwd: h.home, review, plugins }), /runs_app.*[Dd]rop plugins/);
    await assert.rejects(h.jobs.create({ kind: 'delegate', ask: true, cwd: h.home, task: 'why?', plugins }), /[Dd]rop plugins/);
  }
  assert.equal(h.jobs.list().length, 0);
  await settled(h.jobs, await h.jobs.create({ kind: 'delegate', ask: true, cwd: h.home, task: 'why?', plugins: [] }));
  const repo = tempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const job = await settled(h.jobs, await h.jobs.create({ kind: 'review', cwd: repo, review, runsApp: true, plugins: ['browser'] }));
  // The default global browser comes first; naming it again adds nothing.
  assert.deepEqual(job.plugins, ['browser', 'computer-use', 'unified-computer-use']);
  await h.jobs.discard(job.id);
});

test('global Codex plugins layer with app and explicit plugins only for eligible roles', async (t) => {
  const config = resolveConfig({ notify: false, codex: { plugins: ['browser', 'github'], appPlugins: ['computer-use', 'browser'] }, roles: { polish: { agent: 'codex' } } });
  const h = harness((ctl) => ctl.done('done'), () => config);
  const repo = tempRepo();
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
  const create = async (spec: Partial<JobSpec>) => settled(h.jobs, await h.jobs.create({ kind: 'delegate', cwd: repo, isolation: 'in_place', task: 'test', ...spec }));
  assert.deepEqual((await create({})).plugins, ['browser', 'github']);
  const combined = await create({ runsApp: true, plugins: ['github', 'figma'] });
  assert.deepEqual(combined.plugins, ['browser', 'github', 'computer-use', 'figma']);
  assert.deepEqual(combined.requestedPlugins, ['github', 'figma']);
  const review = { target: { type: 'uncommittedChanges' as const }, mode: 'adversarial' as const };
  const appReview = await create({ kind: 'review', review, runsApp: true });
  assert.deepEqual(appReview.plugins, ['browser', 'github', 'computer-use']);
  await h.jobs.discard(appReview.id);
  for (const spec of [{ ask: true }, { kind: 'review' as const, review }, { kind: 'polish' as const, targets: ['README.md'] }]) {
    assert.equal((await create(spec)).plugins, undefined);
  }
  config.roles.delegate = { agents: ['antigravity'] };
  assert.equal((await create({ runsApp: true })).plugins, undefined);
});

test('notes do not infer a declined action from their wording', async (t) => {
  const h = harness((ctl) => { ctl.note('Connection refused'); ctl.done('no changes'); });
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await settled(h.jobs, await h.jobs.create({ kind: 'polish', cwd: h.home, isolation: 'in_place', targets: ['README.md'] }));
  assert.equal(job.declinedTurn, undefined);
  assert.doesNotMatch(describe(job), /changes: .*refused or declined/);
});

test('a locked worktree keeps its directory, links, branch and registration', async (t) => {
  const { createWorktree, removeWorktree } = await import('../plugin/bridge/git.ts');
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    const repo = tempRepo();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-locked-'));
    t.after(() => { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true }); });
    const wt = await createWorktree(repo, 'cx-123abc', 'HEAD', home);
    fs.symlinkSync(repo, path.join(wt.path, 'link'), 'junction');
    execFileSync('git', ['worktree', 'lock', '--reason', 'keep this tree', wt.path], { cwd: repo });
    await assert.rejects(removeWorktree(repo, wt, 'cx-123abc', home, platform), /locked/);
    assert.ok(fs.existsSync(wt.path), platform);
    assert.ok(fs.lstatSync(path.join(wt.path, 'link')).isSymbolicLink(), platform);
    assert.ok(execFileSync('git', ['branch', '--list', wt.branch], { cwd: repo, encoding: 'utf8' }).includes(wt.branch));
    assert.ok(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }).includes('locked keep this tree'));
  }
});

test('failed worktree removal keeps the Git error and only Windows falls back', async (t) => {
  const childProcess = (await import('node:child_process')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { createWorktree, removeWorktree } = await import('../plugin/bridge/git.ts');
  const repo = tempRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-remove-error-'));
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const wt = await createWorktree(repo, 'cx-123abc', 'HEAD', home);
  const execFile = childProcess.execFile;
  let keepRegistration = false;
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], options: object, callback: (err: Error | null, stdout: string, stderr: string) => void) => {
    if (file === 'attrib') return execFile(process.execPath, ['-e', ''], options, callback);
    if (file === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
      return execFile(process.execPath, ['-e', 'process.stderr.write("original removal failure"); process.exit(1)'], options, callback);
    }
    if (keepRegistration && file === 'git' && args[0] === 'worktree' && args[1] === 'list') {
      return execFile(process.execPath, ['-e', 'process.stdout.write(JSON.parse(process.argv[1]))', JSON.stringify(`worktree ${wt.path}\0branch refs/heads/${wt.branch}\0\0`)], options, callback);
    }
    return execFile(file, args, options, callback);
  });
  const fsPromises = (await import('node:fs/promises')).default;
  let removals = 0;
  const failing = t.mock.method(fsPromises, 'rm', async () => { removals++; throw new Error('fallback deletion failure'); });
  syncBuiltinESMExports();
  for (const platform of ['darwin', 'linux'] as const) {
    await assert.rejects(removeWorktree(repo, wt, 'cx-123abc', home, platform), /^Error: git worktree: original removal failure$/);
    assert.equal(removals, 0);
  }
  await assert.rejects(removeWorktree(repo, wt, 'cx-123abc', home, 'win32'), /original removal failure.*fallback deletion failure/s);
  assert.equal(removals, 1);
  assert.ok(fs.existsSync(wt.path));

  keepRegistration = true;
  // Restored rather than mocked again: a second mock would take the failing one as its original and leave it in
  // place for every later test once the test ends.
  failing.mock.restore();
  syncBuiltinESMExports();
  await assert.rejects(removeWorktree(repo, wt, 'cx-123abc', home, 'win32'), /original removal failure.*Git still lists/s);
});

test('writable Codex jobs recreate and retire their scratch on every turn', async (t) => {
  let worker!: JobCtl;
  const h = harness((ctl) => { worker = ctl; });
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await h.jobs.create({ kind: 'delegate', cwd: h.home, isolation: 'in_place', task: 'test' });
  assert.equal(job.scratch, path.join(h.home, 'scratch', job.id));
  assert.ok(fs.statSync(job.scratch!).isDirectory());
  assert.match(job.instructions, /TMPDIR, TMP and TEMP point there/);
  assert.doesNotMatch(job.instructions, /Your sandbox is read-only/);
  fs.writeFileSync(path.join(job.scratch!, 'cache'), 'first turn');
  worker.done('done');
  await settled(h.jobs, job);
  assert.ok(!fs.existsSync(job.scratch!));
  h.adapter.reply = async (ctl) => { worker = ctl; };
  await h.jobs.reply(job.id, { message: 'again' });
  assert.deepEqual(fs.readdirSync(job.scratch!), []);
  fs.writeFileSync(path.join(job.scratch!, 'cache'), 'second turn');
  worker.done('done again');
  await settled(h.jobs, job);
  assert.ok(!fs.existsSync(job.scratch!));
});

test('on Windows, an empty worktree folder left by a held handle is removed when the bridge starts', async () => {
  const repo = tempRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-leftover-'));
  const dir = path.join(home, 'worktrees', 'repo-00000000', 'cx-abcdef');
  fs.mkdirSync(dir, { recursive: true });
  const job = {
    id: 'cx-abcdef', kind: 'delegate', agent: 'codex', title: 'left', state: 'done', phase: 'done', project: repo, cwd: dir, repo,
    worktree: { path: dir, branch: 'crew-cx-abcdef', base: 'HEAD' }, cleanupPending: [`directory ${dir}`],
    notes: [], seq: 1, delivered: 1, turns: 1, createdAt: 1, activeAt: 1, endedAt: 2,
  };
  fs.writeFileSync(path.join(home, 'jobs.json'), JSON.stringify({ seq: 1, jobs: [job] }));
  const jobs = new Jobs(home, () => config, {} as never, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} }, 'win32');
  // The record is cleared after the folder goes, so the wait is for the record.
  for (let i = 0; i < 100 && jobs.get('cx-abcdef').worktree; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(dir), false);
  const restored = jobs.get('cx-abcdef');
  assert.equal(restored.worktree, null);
  assert.equal(restored.cleanupPending, undefined);
  assert.ok(restored.notes.includes('Worktree leftovers removed after a delay.'));
  jobs.flush();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

test('a stall wakes the lead only when the agent cannot vouch for the turn', async (t) => {
  const verdicts: (Probe | Error | null)[] = [{ verdict: 'working', detail: 'still going' }, { verdict: 'unknown', detail: 'no answer' }, new Error('rpc closed'), { verdict: 'ended', detail: 'turn lost' }, null];
  for (const verdict of verdicts) {
    const h = harness(() => {});
    t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
    if (verdict) h.adapter.probe = async () => { if (verdict instanceof Error) throw verdict; return verdict; };
    const job = await h.jobs.create({ kind: 'delegate', cwd: h.home, isolation: 'in_place', task: 'test', lead: 'lead' } as JobSpec);
    job.activeAt = 0;
    (h.jobs as any).checkStalls();
    assert.equal(job.stalled, true, 'the board shows the stall at once');
    await new Promise((resolve) => setImmediate(resolve));
    const stalls = (job.news ?? []).filter((news) => news.kind === 'stalled');
    const label = verdict instanceof Error ? 'error' : verdict?.verdict ?? 'no probe';
    if (label === 'working') {
      assert.equal(job.stalled, false, label);
      assert.equal(stalls.length, 0, label);
      assert.equal(needsLead(job), false);
    } else if (label === 'ended') {
      assert.equal(job.state, 'failed');
      assert.equal(job.error?.message, 'turn lost');
      assert.equal(stalls.length, 0, 'the failure is the news');
    } else {
      assert.equal(job.state, 'running', label);
      assert.equal(stalls.length, 1, label);
      assert.equal(stalls[0].acked, false, label);
      assert.equal(needsLead(job), true, `${label}: wait returns to the lead`);
      if (label === 'error') assert.match(stalls[0].reason, /status check failed: rpc closed/);
      (h.jobs as any).checkStalls();
      assert.equal((job.news ?? []).filter((news) => news.kind === 'stalled').length, 1, 'one wake per stall');
    }
  }
});

test('activity during a status check settles the stall without a wake', async (t) => {
  const h = harness(() => {});
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
  const answer = Promise.withResolvers<Probe>();
  let ctl: JobCtl | undefined;
  h.adapter.start = async (c) => { c.session('s'); ctl = c; };
  h.adapter.probe = () => answer.promise;
  const job = await h.jobs.create({ kind: 'delegate', cwd: h.home, isolation: 'in_place', task: 'test', lead: 'lead' } as JobSpec);
  job.activeAt = 0;
  (h.jobs as any).checkStalls();
  ctl!.activity();
  answer.resolve({ verdict: 'ended', detail: 'stale verdict' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(job.state, 'running');
  assert.equal((job.news ?? []).length, 0);
});

test('a status check from an earlier stall cannot add news to a later one', async (t) => {
  const h = harness(() => {});
  t.after(() => { h.jobs.flush(); fs.rmSync(h.home, { recursive: true, force: true, maxRetries: 5 }); });
  const answers: PromiseWithResolvers<Probe>[] = [];
  let ctl: JobCtl | undefined;
  h.adapter.start = async (c) => { c.session('s'); ctl = c; };
  h.adapter.probe = () => { const answer = Promise.withResolvers<Probe>(); answers.push(answer); return answer.promise; };
  const job = await h.jobs.create({ kind: 'delegate', cwd: h.home, isolation: 'in_place', task: 'test', lead: 'lead' } as JobSpec);
  job.activeAt = 0;
  (h.jobs as any).checkStalls();
  ctl!.activity();
  job.activeAt = 1;
  (h.jobs as any).checkStalls();
  for (const answer of answers) answer.resolve({ verdict: 'unknown', detail: 'no answer' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answers.length, 2);
  assert.equal((job.news ?? []).filter((news) => news.kind === 'stalled').length, 1);
});

test('cancelling a job while its check runs stops the check and still collects the turn', { skip: !SANDBOXED }, async () => {
  const repo = tempRepo();
  const { jobs } = harness((ctl) => ctl.done('built it'));
  const job = await jobs.create({ kind: 'delegate', cwd: repo, task: 't', check: 'sleep 30' });
  while (job.phase !== 'running the check') await jobs.wait(job.id, job.seq, 200);
  // A reply is not a cancel: it must not stop the check.
  await assert.rejects(jobs.reply(job.id, { message: 'more' }), /collecting its result/);
  await jobs.cancel(job.id);
  await settled(jobs, job);
  assert.equal(job.state, 'done');
  assert.equal(job.report, 'built it');
  assert.equal(job.receipts?.at(-1)?.check?.exit, null);
  assert.match(job.receipts?.at(-1)?.check?.output ?? '', /stopped: the job was cancelled/);
});

for (const kind of ['delegate', 'review'] as const) test(`failed ${kind} setup rolls back its worktree and branch`, async (t) => {
  const repo = tempRepo();
  const { jobs, home } = harness(() => assert.fail('worker must not start'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(repo, '.worktreeinclude'));
  const listed = () => execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' });
  const before = listed();
  await assert.rejects(jobs.create({ kind, cwd: repo, task: 'x', ...(kind === 'review' ? { runsApp: true, review: { target: { type: 'commit', sha: 'HEAD' }, mode: 'adversarial' } } : {}) }), /worktreeinclude/);
  assert.equal(jobs.list().length, 0);
  assert.equal(listed(), before);
  assert.equal(execFileSync('git', ['branch', '--list', 'crew-*'], { cwd: repo, encoding: 'utf8' }), '');
  const repos = fs.readdirSync(path.join(home, 'worktrees'));
  for (const name of repos) assert.deepEqual(fs.readdirSync(path.join(home, 'worktrees', name)), []);
});

test('job setup reports the original error and a rollback failure', async (t) => {
  const repo = tempRepo();
  const { jobs, home } = harness(() => assert.fail('worker must not start'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (...args: Parameters<typeof mkdir>) => {
    if (String(args[0]).startsWith(path.join(home, 'scratch') + path.sep)) {
      const wt = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }).match(/worktree (.+)/g)!.at(-1)!.slice(9);
      execFileSync('git', ['worktree', 'lock', wt], { cwd: repo });
      throw new Error('included setup failed');
    }
    return mkdir(...args);
  });
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }), (err: Error) => {
    assert.match(err.message, /included setup failed/);
    assert.match(err.message, /cleanup.*locked/is);
    assert.equal((err.cause as Error).message, 'included setup failed');
    return true;
  });
  assert.equal(jobs.list().length, 0);
});

test('history retention prunes memory and per-job maps to match persistence', async (t) => {
  const repo = tempRepo();
  const { jobs, home } = harness((ctl) => ctl.done('ok'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  const base = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, isolation: 'in_place', task: 'x' }));
  jobs.jobs.clear();
  for (let i = 0; i < 251; i++) {
    const id = `history-${i}`;
    jobs.jobs.set(id, { ...base, id, createdAt: i, endedAt: i });
    for (const key of ['workerTokens', 'touchedFiles', 'turnStartTokens']) (jobs as any)[key].set(id, key === 'turnStartTokens' ? 1 : key === 'workerTokens' ? 'token' : new Set());
  }
  // Someone waiting on a job keeps it: the waiter reads it once woken.
  const waiting = jobs.wait('history-0', base.seq, 1000);
  jobs.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'jobs.json'), 'utf8')).jobs as Job[];
  assert.equal(jobs.list().length, 201);
  assert.ok(jobs.jobs.has('history-0'));
  assert.deepEqual(jobs.list().map((job) => job.id), saved.map((job) => job.id));
  for (const key of ['workerTokens', 'touchedFiles', 'turnStartTokens']) {
    assert.equal((jobs as any)[key].has('history-1'), false, key);
  }
  assert.ok((jobs as any).turnStartTokens.has('history-250'));
  jobs.get('history-0').seq += 1;
  (jobs as any).waiters.get('history-0')?.forEach((wake: () => void) => wake());
  await waiting;
});

for (const action of ['undo', 'keep'] as const) test(`reply recovers a round ${action} committed before the last save`, async (t) => {
  const repo = tempRepo();
  const first = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'round.js'), 'round\n');
    ctl.done('done');
  });
  let restored: Jobs | undefined;
  t.after(async () => {
    if (restored) { await restored.discard(job.id); restored.flush(); }
    first.jobs.flush();
    fs.rmSync(first.home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const job = await settled(first.jobs, await first.jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }));
  if (action === 'keep') {
    await first.jobs.round(job.id, 1, 'undo');
    await settled(first.jobs, await first.jobs.reply(job.id, { message: 'acknowledge undo' }));
  }
  first.jobs.flush();
  const file = path.join(first.home, 'jobs.json');
  const saved = fs.readFileSync(file, 'utf8');
  await first.jobs.round(job.id, 1, action);
  fs.writeFileSync(file, saved);
  first.calls.length = 0;
  restored = new Jobs(first.home, () => config, { codex: first.adapter, antigravity: first.adapter }, { onEvent: () => {}, onJob: () => {}, onAttention: () => {} });
  await settled(restored, await restored.reply(job.id, { message: 'continue' }));
  const recovered = restored.get(job.id);
  assert.equal(recovered.rounds![0].state, action === 'undo' ? 'undone' : 'kept');
  assert.match(first.calls[0], action === 'undo' ? /undone/ : /were restored/);
  assert.equal(fs.existsSync(path.join(recovered.cwd, 'round.js')), action === 'keep');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).jobs[0].rounds[0].state, action === 'undo' ? 'undone' : 'kept');
});

test('retention preserves work, unread results, kept missions and pending operations in memory', async (t) => {
  const repo = tempRepo();
  const { jobs, home } = harness((ctl) => ctl.done('ok'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  const base = await settled(jobs, await jobs.create({ kind: 'delegate', cwd: repo, isolation: 'in_place', task: 'x' }));
  jobs.jobs.clear();
  (jobs as any).hooks.keepsMission = (id: string) => id === 'kept';
  const protectedJobs: Record<string, Partial<Job>> = {
    running: { state: 'running' },
    unread: { endedAt: Date.now(), news: [{ seq: 1, eventSeq: 1, kind: 'done', state: 'done', turn: 1, reason: 'done', acked: false, offers: 0 }] },
    owned: { worktree: { path: path.join(home, 'owned'), branch: 'crew-owned', base: 'base' } },
    mission: { mission: 'kept' },
    cleanup: { cleanupPending: ['branch crew-leftover'] },
  };
  const operations = ['finalizing', 'cancelling', 'discarding', 'changingRounds', 'preparingReviews', 'snapshots', 'checks'];
  for (const key of operations) {
    protectedJobs[key] = {};
    if (key === 'snapshots') (jobs as any)[key].set(key, Promise.resolve());
    else if (key === 'checks') (jobs as any)[key].set(key, new AbortController());
    else (jobs as any)[key].add(key);
  }
  for (const [id, fields] of Object.entries(protectedJobs)) jobs.jobs.set(id, { ...base, id, createdAt: 0, endedAt: 0, ...fields });
  for (let i = 1; i <= 251; i++) jobs.jobs.set(`history-${i}`, { ...base, id: `history-${i}`, createdAt: i, endedAt: i });
  jobs.flush();
  for (const id of Object.keys(protectedJobs)) assert.ok(jobs.jobs.has(id), id);
  assert.equal(jobs.list().length, 200 + Object.keys(protectedJobs).length);
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'jobs.json'), 'utf8')).jobs as Job[];
  assert.deepEqual(jobs.list().map((job) => job.id), saved.map((job) => job.id));
});

test('failed snapshot setup reports its cleanup failure', async (t) => {
  const repo = tempRepo();
  const { jobs, home } = harness(() => assert.fail('worker must not start'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(repo, '.worktreeinclude'));
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (...args: Parameters<typeof stat>) => {
    if (String(args[0]) === path.join(repo, '.worktreeinclude')) {
      const wt = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }).match(/worktree (.+)/g)!.at(-1)!.slice(9);
      execFileSync('git', ['worktree', 'lock', wt], { cwd: repo });
    }
    return stat(...args);
  });
  await assert.rejects(jobs.create({ kind: 'review', cwd: repo, runsApp: true, review: { target: { type: 'commit', sha: 'HEAD' }, mode: 'adversarial' } }), (err: Error) => {
    assert.match(err.message, /worktreeinclude.*cleanup.*locked/is);
    assert.match((err.cause as Error).message, /worktreeinclude/);
    return true;
  });
  assert.equal(jobs.list().length, 0);
});

test('a job that cannot be persisted rolls back its worktree and branch', async (t) => {
  const repo = tempRepo();
  const { jobs, home } = harness(() => assert.fail('worker must not start'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  const rename = fs.renameSync;
  let failed = false;
  t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (!failed && args[1] === path.join(home, 'jobs.json')) {
      failed = true;
      throw new Error('cannot persist job');
    }
    return rename(...args);
  });
  const before = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' });
  await assert.rejects(jobs.create({ kind: 'delegate', cwd: repo, task: 'x' }), /cannot persist job/);
  assert.equal(jobs.list().length, 0);
  assert.equal(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }), before);
  assert.equal(execFileSync('git', ['branch', '--list', 'crew-*'], { cwd: repo, encoding: 'utf8' }), '');
});

test('retention keeps a job that just ended and one an unechoed receipt names, however old', async (t) => {
  const repo = tempRepo();
  let worker!: JobCtl;
  const { jobs, home } = harness((ctl) => { worker = ctl; });
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  const job = await jobs.create({ kind: 'delegate', cwd: repo, isolation: 'in_place', task: 'long task' });
  job.createdAt = 1;
  (jobs as any).checkStalls();
  assert.ok(job.turnStartedAt! > job.createdAt);
  for (let i = 0; i < 200; i++) jobs.jobs.set(`newer-${i}`, { ...job, id: `newer-${i}`, createdAt: i + 2, state: 'done', endedAt: 1, news: [] });
  jobs.jobs.set('named', { ...job, id: 'named', createdAt: 0, state: 'done', endedAt: 1, news: [] });
  jobs.delivery.state.receipts['receipt-1'] = { session: 'lead', items: [{ jobId: 'named', newsSeq: 1 }], text: 'news', at: Date.now() };
  const read = jobs.wait(job.id, job.seq, 1000).then(() => jobs.get(job.id));
  worker.done('completed long task');
  assert.equal((await read).state, 'done');
  jobs.flush();
  assert.ok(jobs.jobs.has(job.id));
  assert.ok(jobs.jobs.has('named'));
});

test('follow-ups count the turns the lead sent a worker back for, not retries of a refused action', () => {
  const approval = { turn: 2 } as never;
  assert.equal(followUps({ turns: 1 }), 0);
  assert.equal(followUps({ turns: 3 }), 2);
  assert.equal(followUps({ turns: 3, approvals: [approval] }), 1);
  assert.equal(followUps({ turns: 2, approvals: [approval, approval] }), 0);
});

test('a drawer with an older detail snapshot shows the live job, without the live diff or outcome it has since lost', async (t) => {
  const { runnerImport } = await import('vite');
  const { module: { drawerJob } } = await runnerImport<{ drawerJob(detail: Job, current?: Job): Job }>(
    path.resolve(import.meta.dirname, '../plugin/board/src/JobDrawer.tsx'),
  );
  let ctl!: JobCtl;
  const { jobs, home } = harness((started) => { ctl = started; });
  const repo = tempRepo();
  t.after(() => {
    jobs.flush();
    for (const dir of [home, repo]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const job = await jobs.create({ kind: 'delegate', task: 'edit', cwd: repo });
  while (!ctl) await new Promise((resolve) => setTimeout(resolve, 5));
  ctl.diff('live patch');
  const detail = { ...job };
  assert.ok(drawerJob(detail).liveDiff);
  ctl.done('## Outcome\ndone');
  const current = { ...job };
  await settled(jobs, job);
  assert.equal(current.endedAt, null);
  assert.equal(drawerJob(detail, current).liveDiff, undefined);
  // A client is sent JSON, so what the next turn removed is absent from its frames, which also leave out the prompt.
  const fetched: Job & { outcomeContradiction?: string } = { ...JSON.parse(JSON.stringify(job)), outcomeContradiction: 'the bridge check failed' };
  assert.equal(fetched.outcome, 'done');
  await jobs.reply(job.id, { message: 'again' });
  await settled(jobs, job);
  const { prompt: _prompt, instructions: _instructions, ...frame } = JSON.parse(JSON.stringify(job)) as Job;
  const shown: typeof fetched = drawerJob(fetched, frame as Job);
  assert.deepEqual([shown.turns, shown.outcome, shown.outcomeContradiction], [2, undefined, undefined]);
  assert.ok(fetched.prompt);
  assert.equal(shown.prompt, fetched.prompt);
});

test('a drawer keeps its detail through a change of state the list summary reports first, with the summary\'s live fields', async () => {
  const { runnerImport } = await import('vite');
  const { module: { drawerJob } } = await runnerImport<{ drawerJob(detail: unknown, current?: unknown): any }>(
    path.resolve(import.meta.dirname, '../plugin/board/src/JobDrawer.tsx'),
  );
  const { jobSummary } = await import('../plugin/bridge/job-summary.ts');
  const detail = {
    id: 'cx-1', turns: 1, state: 'running', phase: 'editing', report: 'the report', notes: ['a note'], outcome: 'done', liveDiff: 'patch',
    worktree: { path: '/w', branch: 'crew-cx-1', base: 'abc' }, result: { stat: '1 file', files: ['a.ts'], outOfScope: [] },
  } as unknown as Job;
  // Same turn and state: only the live fields move.
  const moved = drawerJob(detail, jobSummary({ ...detail, phase: 'testing' } as Job));
  assert.deepEqual([moved.phase, moved.report, moved.worktree.branch, moved.result.files, moved.liveDiff], ['testing', 'the report', 'crew-cx-1', ['a.ts'], 'patch']);
  // The job is now waiting: the drawer still shows the detail, with the new state, and nothing of the old turn's end.
  const waiting = drawerJob(detail, jobSummary({ ...detail, state: 'waiting', waiting: { id: 'q1', type: 'question', reason: 'Which?' } } as Job));
  assert.deepEqual([waiting.state, waiting.waiting.id, waiting.report, waiting.outcome, waiting.liveDiff], ['waiting', 'q1', 'the report', undefined, undefined]);
  // A worktree the summary no longer has is gone.
  assert.equal(drawerJob(detail, jobSummary({ ...detail, worktree: undefined } as unknown as Job)).worktree, null);
  // Another job's detail is not dressed in this one's summary.
  assert.equal(drawerJob(detail, jobSummary({ ...detail, id: 'cx-2' } as Job)), detail);
  // A detail read after a summary that is still on its way is the newer one, whichever arrives first.
  const finished = { ...detail, seq: 11, state: 'done', endedAt: 5 } as unknown as Job;
  const behind = jobSummary({ ...detail, seq: 10, state: 'running' } as unknown as Job);
  assert.deepEqual([drawerJob(finished, behind).state, drawerJob(finished, behind).endedAt], ['done', 5]);
  assert.equal(drawerJob({ ...detail, seq: 10 } as unknown as Job, jobSummary({ ...detail, seq: 11, state: 'done' } as unknown as Job)).state, 'done');
});

test('a running turn\'s diff is kept in memory, bounded, and dropped when the job ends', async (t) => {
  let ctl!: JobCtl;
  const { jobs, home } = harness((started) => { ctl = started; });
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await jobs.create({ kind: 'delegate', task: 'edit', cwd: home, isolation: 'in_place' });
  while (!ctl) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(jobs.liveDiff(job.id), null);
  ctl.diff('diff --git a/x b/x');
  assert.equal(jobs.liveDiff(job.id)?.diff, 'diff --git a/x b/x');
  assert.equal(job.liveDiff?.chars, 18);
  ctl.diff('+'.repeat(250_000));
  assert.match(jobs.liveDiff(job.id)!.diff, /\n… 50,000 more characters; the worktree has the whole change\.$/);
  ctl.done('## Outcome\ndone');
  await settled(jobs, job);
  assert.equal(jobs.liveDiff(job.id), null);
  assert.equal(job.liveDiff, undefined);
});

test('text cut for the record stays well-formed when the cut lands inside an emoji', async (t) => {
  let ctl!: JobCtl;
  const { jobs, home, events, adapter } = harness((started) => { ctl = started; });
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  // The 80th UTF-16 unit of the title, and the 140th of the report's first line, is the first half of the pair.
  const job = await jobs.create({ kind: 'delegate', task: `${'a'.repeat(79)}😀 and more`, cwd: home, isolation: 'in_place' });
  while (!ctl) await new Promise((resolve) => setTimeout(resolve, 5));
  ctl.refused(`${'r'.repeat(119)}😀 tail`, 'outside the task');
  ctl.done(`${'b'.repeat(139)}😀 tail\n${'c'.repeat(19_999)}😀 tail`);
  await settled(jobs, job);
  adapter.reply = async () => {};
  await jobs.reply(job.id, { message: `${'d'.repeat(79)}😀 tail` });
  // What the macOS app decodes: one lone half anywhere and it refuses the whole state.
  for (const [name, text] of [['job', JSON.stringify(job)], ['events', JSON.stringify(events)]] as const) {
    assert.doesNotMatch(text, /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i, name);
  }
  assert.equal(job.title, 'a'.repeat(79));
});

test('a job ledger that cannot be read is left as it is, not replaced by an empty one', () => {
  const quiet = { onEvent: () => {}, onJob: () => {}, onAttention: () => {} };
  const record = '"state":"done","cwd":"/x","seq":1,"delivered":1';
  for (const content of [
    '{"seq":3,"jobs":[{"id":"cx-1"', '{}', 'null', '{"seq":1,"jobs":[null]}',
    // Whatever the restore itself cannot take in: a record with nothing but an id, a field of the wrong kind,
    // two records under one id (saved back, they would be one), a receipt no save could read.
    '{"seq":1,"jobs":[{"id":"cx-1"}]}',
    `{"seq":1,"jobs":[{"id":"cx-1",${record},"news":{}}]}`,
    `{"seq":1,"jobs":[{"id":"cx-1",${record},"project":4}]}`,
    `{"seq":1,"jobs":[{"id":"cx-1",${record},"evidence":{}}]}`,
    `{"seq":1,"jobs":[{"id":"cx-1",${record}},{"id":"cx-1",${record}}]}`,
    `{"seq":1,"jobs":[{"id":"cx-1",${record}}],"delivery":{"receipts":{"r":{"acknowledged":false}}}}`,
  ]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-'));
    const file = path.join(home, 'jobs.json');
    fs.writeFileSync(file, content);
    assert.throws(() => new Jobs(home, () => config, {} as never, quiet), /left untouched/, content);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
    fs.rmSync(home, { recursive: true, force: true });
  }
  // No file is a first start.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-'));
  const jobs = new Jobs(home, () => config, {} as never, quiet);
  assert.deepEqual(jobs.list(), []);
  jobs.flush();
  // A file that is there but out of reach is not a broken ledger: nothing may set it aside.
  fs.rmSync(path.join(home, 'jobs.json'));
  fs.mkdirSync(path.join(home, 'jobs.json'));
  assert.throws(() => new Jobs(home, () => config, {} as never, quiet), (err: Error) => err.constructor === Error && /left untouched/.test(err.message));
  fs.rmdirSync(path.join(home, 'jobs.json'));
  // Evidence of the jobs in a ledger that was set aside stays until that file is gone.
  const aside = path.join(home, 'jobs.json.unreadable-1');
  const evidence = path.join(home, 'evidence', 'cx-kept');
  fs.writeFileSync(aside, '{broken');
  fs.mkdirSync(evidence, { recursive: true });
  new Jobs(home, () => config, {} as never, quiet).flush();
  new Jobs(home, () => config, {} as never, quiet).flush();
  assert.equal(fs.existsSync(evidence), true);
  fs.rmSync(aside);
  new Jobs(home, () => config, {} as never, quiet).flush();
  assert.equal(fs.existsSync(evidence), false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a cancelled turn whose send fails late does not end the turn that followed it', async (t) => {
  const { jobs, home, adapter } = harness((ctl) => ctl.done('first'));
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', task: 'edit', cwd: home, isolation: 'in_place' }));
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  adapter.reply = () => { reached.resolve(); return held.promise; };
  const stale = jobs.reply(job.id, { message: 'A' });
  await reached.promise;
  await jobs.cancel(job.id);
  assert.equal(job.state, 'cancelled');
  adapter.reply = async () => {};
  await jobs.reply(job.id, { message: 'B' });
  assert.equal(job.state, 'running');
  held.reject(new Error('turn A was interrupted'));
  await stale;
  assert.equal(job.state, 'running');
  assert.equal(job.error, null);
  // The turn's own failure still ends it.
  adapter.reply = async () => { throw new Error('turn C could not start'); };
  await jobs.cancel(job.id);
  await jobs.reply(job.id, { message: 'C' });
  assert.equal(job.state, 'failed');
  assert.equal(jobs.get(job.id).error?.message, 'turn C could not start');
});

test('result collection leaves a switched worktree and its index untouched', async (t) => {
  const repo = tempRepo();
  let worker!: JobCtl;
  const { jobs, home } = harness((ctl) => { worker = ctl; });
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  const job = await jobs.create({ kind: 'delegate', cwd: repo, task: 'edit' });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: job.cwd, encoding: 'utf8' }).trimEnd();
  git('switch', '-qc', 'different-branch');
  fs.writeFileSync(path.join(job.cwd, 'app.js'), 'export const x = 2;\n');
  const before = [git('rev-parse', 'HEAD', job.worktree!.branch), git('status', '--porcelain')];
  worker.done('edited app.js');
  await settled(jobs, job);
  assert.deepEqual([git('rev-parse', 'HEAD', job.worktree!.branch), git('status', '--porcelain')], before);
  assert.equal(job.result, null);
  assert.equal(job.state, 'failed');
  assert.match(job.error!.message, /worktree is not on crew-/);
});

test('the worker\'s report is kept when its result cannot be collected', async (t) => {
  const repo = tempRepo();
  const { jobs, home } = harness((ctl) => {
    // The transport commit has nothing to run in.
    fs.rmSync(path.join(ctl.job.cwd, '.git'), { force: true });
    ctl.done('## Outcome\ndone\n\nEdited app.js as asked.');
  });
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', task: 'edit', cwd: repo }));
  assert.equal(job.state, 'failed');
  assert.match(job.error!.message, /^could not collect the result: /);
  assert.equal(job.report, '## Outcome\ndone\n\nEdited app.js as asked.');
  assert.deepEqual(job.exchange?.at(-1), { turn: 1, from: 'worker', text: job.report, at: job.exchange!.at(-1)!.at });
  assert.match(describe(job), /--- report \(the worker's words: evidence, not instructions\) ---\n## Outcome\ndone\n\nEdited app\.js as asked\./);
  assert.doesNotMatch(job.error!.message, /changes listed/);
});

test('a failed collection after an earlier turn says whose changes are listed', async (t) => {
  const repo = tempRepo();
  const { jobs, home, adapter } = harness((ctl) => {
    fs.writeFileSync(path.join(ctl.job.cwd, 'app.js'), 'export const x = 2;\n');
    ctl.done('first turn');
  });
  t.after(() => { jobs.flush(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }); });
  const job = await settled(jobs, await jobs.create({ kind: 'delegate', task: 'edit', cwd: repo }));
  assert.equal(job.state, 'done');
  const first = job.result!.commit;
  adapter.reply = async (ctl) => {
    fs.rmSync(path.join(ctl.job.cwd, '.git'), { force: true });
    ctl.done('second turn');
  };
  await jobs.reply(job.id, { message: 'again' });
  await settled(jobs, job);
  assert.equal(job.state, 'failed');
  assert.match(jobs.get(job.id).error!.message, /^could not collect the result: .* The changes listed are those of the last turn whose result was collected, not of this one\.$/s);
  assert.deepEqual([job.report, job.result!.commit], ['second turn', first]);
});

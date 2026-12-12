import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { decide } from '../plugin/bridge/adapters/antigravity.ts';
import { isNewer, outsideJobCommand, shouldReplace } from '../plugin/bridge/client.ts';
import { isInside } from '../plugin/bridge/git.ts';

test("an edit cannot reach the tree's .git through a symlink followed by ..", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-policy-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'docs'));
  fs.mkdirSync(path.join(cwd, 'target'));
  fs.symlinkSync(path.join(cwd, 'target'), path.join(cwd, 'docs', 'alias'), 'junction');
  fs.writeFileSync(path.join(cwd, '.git'), 'gitdir: /elsewhere\n');
  const file = `docs${path.sep}alias${path.sep}..${path.sep}.git`;
  // A name that does not exist yet does not hide what follows it: an editor that creates missing directories gets there.
  for (const location of [file, cwd + path.sep + file, `missing${path.sep}..${path.sep}${file}`]) {
    assert.deepEqual(decide('polish', cwd, { kind: 'edit', locations: [{ path: location }] }), { refuse: 'edit inside .git' });
  }
});

test('containment resolves a symlink before following .. outside the tree', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-policy-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cwd = path.join(base, 'workspace');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(base, 'outside'));
  fs.symlinkSync(path.join(base, 'outside'), path.join(cwd, 'alias'), 'junction');
  const file = `alias${path.sep}..${path.sep}new.md`;
  assert.equal(isInside(cwd, file), false);
  assert.equal(isInside(cwd, cwd + path.sep + file), false);
});

test('containment accounts for a symlink to a file that has not been created', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-policy-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cwd = path.join(base, 'workspace');
  fs.mkdirSync(cwd);
  fs.symlinkSync(path.join(base, 'new.md'), path.join(cwd, 'alias'), 'file');
  assert.equal(isInside(cwd, 'alias'), false);
});

test('each role may read anywhere; only editors and engineers edit, inside the workspace; only an engineer may ask for more', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-policy-')));
  const cwd = path.join(base, 'workspace');
  const outside = path.join(base, 'main');
  fs.mkdirSync(cwd);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(cwd, 'link'));
  const refused = (reason: string) => ({ refuse: reason });
  const edit = (...paths: string[]) => decide('polish', cwd, { kind: 'edit', locations: paths.map((p) => ({ path: p })) });

  assert.equal(edit(path.join(cwd, 'README.md')), 'allow');
  assert.equal(edit(path.join(cwd, 'docs', 'new.md')), 'allow');
  assert.deepEqual(edit(path.join(outside, 'README.md')), refused('edit outside the workspace'));
  assert.deepEqual(edit(path.join(cwd, '..', 'main', 'README.md')), refused('edit outside the workspace'));
  // A symlink inside the workspace must not be a way out of it.
  assert.deepEqual(edit(path.join(cwd, 'link', 'README.md')), refused('edit outside the workspace'));
  assert.deepEqual(edit(path.join(cwd, 'a.md'), path.join(outside, 'b.md')), refused('edit outside the workspace'));
  assert.deepEqual(edit(), refused('edit without a path'));
  // The bridge runs git in this tree itself, so a worker must not repoint or reconfigure the repository.
  fs.writeFileSync(path.join(cwd, '.git'), 'gitdir: /elsewhere\n');
  for (const inGit of ['.git', '.GIT', path.join('.git', 'config'), path.join('docs', '..', '.git')]) {
    assert.deepEqual(edit(path.join(cwd, inGit)), refused('edit inside .git'), inGit);
  }
  assert.equal(edit(path.join(cwd, '.gitignore')), 'allow');
  assert.equal(edit(path.join(cwd, 'vendor', '.git', 'config')), 'allow');

  const inside = { kind: 'edit', locations: [{ path: path.join(cwd, 'README.md') }] };
  for (const role of ['delegate', 'review', 'polish'] as const) {
    assert.equal(decide(role, cwd, { kind: 'read', locations: [{ path: path.join(outside, 'README.md') }] }), 'allow');
    assert.equal(decide(role, cwd, { kind: 'search' }), 'allow');
  }
  assert.deepEqual(decide('polish', cwd, { kind: 'execute' }), refused('execute'));
  assert.deepEqual(decide('polish', cwd, {}), refused('other'));

  assert.deepEqual(decide('review', cwd, inside), refused('edit during a read-only review'));
  assert.deepEqual(decide('review', cwd, { kind: 'execute' }), refused('execute'));

  assert.equal(decide('delegate', cwd, inside), 'allow');
  // Asking the user never widens where an engineer may write.
  assert.deepEqual(decide('delegate', cwd, { kind: 'edit', locations: [{ path: path.join(outside, 'a.js') }] }), refused('edit outside the workspace'));
  for (const kind of ['execute', 'delete', 'move', 'fetch', 'something-new']) {
    assert.equal(decide('delegate', cwd, { kind, rawInput: { command: 'x' } }), 'ask');
    // The user cannot approve what the request does not spell out.
    assert.deepEqual(decide('delegate', cwd, { kind }), refused(`${kind} request without its input`));
  }
  assert.equal(decide('delegate', cwd, { rawInput: 'x' }), 'ask');
  // A read-only job (a question) reads freely and changes nothing, even as an engineer.
  assert.equal(decide('delegate', cwd, { kind: 'read' }, true), 'allow');
  assert.deepEqual(decide('delegate', cwd, inside, true), refused('edit in a read-only job'));
  assert.deepEqual(decide('delegate', cwd, { kind: 'execute', rawInput: { command: 'x' } }, true), refused('execute'));
  // No role may leave the mode in which every edit is checked.
  for (const role of ['delegate', 'review', 'polish'] as const) assert.deepEqual(decide(role, cwd, { kind: 'switch_mode', rawInput: { mode: 'accept-edits' } }), refused('switch_mode'));
});

test('a daemon is replaced when its code differs from what is installed, unless jobs run or another install owns it', () => {
  const disk = { version: '0.1.0', build: 'new' };
  const daemon = { version: '0.1.0', build: 'old', root: '/plugin', pid: 1, active: 0 };
  assert.equal(shouldReplace({ ...daemon, build: 'new' }, disk, '/plugin'), false);
  // Same folder, code edited without a version bump.
  assert.equal(shouldReplace(daemon, disk, '/plugin'), true);
  assert.equal(shouldReplace({ ...daemon, active: 1 }, disk, '/plugin'), false);
  // A daemon too old to report its build or folder.
  assert.equal(shouldReplace({ version: '0.1.0', pid: 1, active: 0 }, disk, '/plugin'), true);
  // Another install with different code: only a newer version takes over.
  assert.equal(shouldReplace({ ...daemon, root: '/other' }, disk, '/plugin'), false);
  assert.equal(shouldReplace({ ...daemon, root: '/other' }, { version: '0.2.0', build: 'new' }, '/plugin'), true);
  // A release that changes only the version: the newer install takes over, the older one never does.
  assert.equal(shouldReplace({ ...daemon, build: 'new', root: '/other' }, { version: '0.2.0', build: 'new' }, '/plugin'), true);
  assert.equal(shouldReplace({ ...daemon, version: '0.2.0', build: 'new', root: '/other' }, disk, '/plugin'), false);
  assert.equal(shouldReplace({ ...daemon, build: 'new', root: '/other', active: 1 }, { version: '0.2.0', build: 'new' }, '/plugin'), false);
  // A daemon started with a filtered environment gives way to a client with the whole one, unless that client is older,
  // and never to another filtered client.
  const partial = { ...daemon, build: 'new', root: '/codex-cache', partialEnv: true };
  assert.equal(shouldReplace(partial, disk, '/plugin'), true);
  assert.equal(shouldReplace(partial, disk, '/plugin', true), false);
  assert.equal(shouldReplace({ ...partial, active: 1 }, disk, '/plugin'), false);
  assert.equal(shouldReplace({ ...partial, version: '0.2.0' }, disk, '/plugin'), false);
});

test('versions compare numerically', () => {
  assert.equal(isNewer('0.2.0', '0.1.9'), true);
  assert.equal(isNewer('0.1.10', '0.1.9'), true);
  assert.equal(isNewer('0.1.0', '0.1.0'), false);
  assert.equal(isNewer('0.1.0', '0.2.0'), false);
  assert.equal(isNewer('1.0', '0.9.9'), true);
});

test('Antigravity is refused the daemon token file, whatever the role or the kind of call', async () => {
  const { tokenFile } = await import('../plugin/bridge/auth.ts');
  const { HOME } = await import('../plugin/bridge/config.ts');
  const secret = tokenFile(HOME);
  for (const role of ['delegate', 'review', 'polish'] as const) {
    for (const kind of ['read', 'search', 'edit', 'execute']) {
      assert.deepEqual(decide(role, path.dirname(secret), { kind, locations: [{ path: secret }], rawInput: { command: 'x' } }), { refuse: 'the Crew token file' }, `${role} ${kind}`);
    }
  }
  assert.equal(decide('delegate', path.dirname(secret), { kind: 'read', locations: [{ path: path.join(path.dirname(secret), 'config.json') }] }), 'allow');
});

test('Windows agent commands resolve PATH and PATHEXT and quote batch paths', async (t) => {
  const { agentCommand } = await import('../plugin/bridge/config.ts');
  const file = fs.statSync(import.meta.filename);
  const files = new Set([
    'c:\\npm tools\\codex.cmd',
    'c:\\other\\codex.exe',
    'c:\\npm tools\\agy.bat',
    'c:\\npm tools\\native.exe',
    'c:\\npm tools\\native.cmd',
  ]);
  const lookedUp: string[] = [];
  t.mock.method(fs, 'statSync', (candidate: string) => {
    lookedUp.push(candidate);
    return files.has(candidate.toLowerCase()) ? file : undefined;
  });
  const env = { Path: '"C:\\npm tools";C:\\other', Pathext: '.EXE;.CMD;.BAT' };
  assert.deepEqual(agentCommand('codex', [], env, 'win32'), { bin: '"C:\\npm tools\\codex.CMD"', args: undefined, shell: true });
  assert.deepEqual(lookedUp, ['C:\\npm tools\\codex.EXE', 'C:\\npm tools\\codex.CMD']);
  assert.deepEqual(agentCommand('agy', [], env, 'win32'), { bin: '"C:\\npm tools\\agy.BAT"', args: undefined, shell: true });
  assert.deepEqual(agentCommand('native', [], env, 'win32'), { bin: 'C:\\npm tools\\native.EXE', args: [], shell: false });
  assert.deepEqual(agentCommand('C:\\npm tools\\codex', [], env, 'win32'), { bin: '"C:\\npm tools\\codex.CMD"', args: undefined, shell: true });
  assert.deepEqual(agentCommand('C:\\npm tools\\codex.cmd', [], {}, 'win32'), { bin: '"C:\\npm tools\\codex.cmd"', args: undefined, shell: true });
  assert.deepEqual(agentCommand('agy.BAT', [], {}, 'win32'), { bin: '"agy.BAT"', args: undefined, shell: true });
  assert.deepEqual(agentCommand('codex', [], { PATH: 'C:\\npm tools' }, 'win32'), { bin: '"C:\\npm tools\\codex.CMD"', args: undefined, shell: true });
  assert.deepEqual(agentCommand('missing', [], env, 'win32'), { bin: 'missing', args: [], shell: false });
  assert.throws(() => agentCommand('bad"path.cmd', [], {}, 'win32'), /Invalid agent binary path/);
  lookedUp.length = 0;
  for (const bin of ['codex', '/tools with spaces/codex', '/tools/codex.cmd']) {
    assert.deepEqual(agentCommand(bin, [], env, 'darwin'), { bin, args: [], shell: false });
    assert.deepEqual(agentCommand(bin, [], env, 'linux'), { bin, args: [], shell: false });
  }
  assert.deepEqual(lookedUp, []);
});

test('agentEnv adds the Windows npm bin and keeps the existing macOS PATH behavior', async () => {
  const { agentEnv } = await import('../plugin/bridge/config.ts');
  const win = agentEnv('win32', { Path: 'C:\\Windows', APPDATA: 'C:\\Users\\A B\\AppData\\Roaming', ELECTRON_RUN_AS_NODE: '1' });
  assert.ok(win.PATH!.split(';').includes('C:\\Users\\A B\\AppData\\Roaming\\npm'));
  assert.equal(win.PATH!.split(';')[0], 'C:\\Windows');
  assert.equal(win.Path, undefined);
  assert.equal(win.ELECTRON_RUN_AS_NODE, undefined);
  assert.ok(!win.PATH!.includes('/opt/homebrew/bin'));
  const source = { PATH: '/usr/bin:/usr/local/bin', ELECTRON_RUN_AS_NODE: '1', KEEP: 'yes' };
  const extra = [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', path.dirname(process.execPath)];
  const current = source.PATH.split(path.delimiter);
  assert.deepEqual(agentEnv('darwin', source), {
    PATH: [...current, ...extra.filter((p) => !current.includes(p))].join(path.delimiter), KEEP: 'yes',
  });
  assert.equal(source.ELECTRON_RUN_AS_NODE, '1');
});

test('batch agents carry quoted arguments in one shell command without an args array', async () => {
  const { agentCommand } = await import('../plugin/bridge/config.ts');
  for (const args of [['app-server'], ['acp'], ['login', 'status'], ['plugin', 'marketplace', 'add', 'C:\\my repo & tools']]) {
    const command = agentCommand('C:\\npm tools\\agent.cmd', args, {}, 'win32');
    assert.equal(command.bin, ['C:\\npm tools\\agent.cmd', ...args].map((value) => `"${value}"`).join(' '));
    assert.equal(command.args, undefined);
    assert.equal(command.shell, true);
    assert.deepEqual(agentCommand('agent', args, {}, 'linux'), { bin: 'agent', args, shell: false });
  }
  for (const argument of ['bad"arg', '%PATH%', 'line\rbreak', 'line\nbreak']) {
    assert.throws(() => agentCommand('agent.cmd', [argument], {}, 'win32'), /Invalid agent binary path or argument/);
  }
});

test('detaching links leaves files and external link targets untouched', async (t) => {
  const { detachLinks } = await import('../plugin/bridge/git.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-links-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tree = path.join(dir, 'tree');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(path.join(tree, 'nested'), { recursive: true });
  fs.mkdirSync(path.join(outside, '.bin'), { recursive: true });
  fs.writeFileSync(path.join(outside, '.bin', 'tool'), 'keep');
  fs.writeFileSync(path.join(tree, 'regular'), 'keep too');
  fs.symlinkSync(outside, path.join(tree, 'node_modules'), 'junction');
  fs.symlinkSync(path.join(outside, '.bin', 'tool'), path.join(tree, 'nested', 'file'));
  fs.symlinkSync(path.join(outside, 'missing'), path.join(tree, 'broken'));
  fs.symlinkSync(tree, path.join(tree, 'nested', 'cycle'), 'junction');
  fs.symlinkSync(path.join(outside, '.bin', 'tool'), path.join(outside, 'untouched'));
  await detachLinks(tree);
  assert.deepEqual(fs.readdirSync(tree).sort(), ['nested', 'regular']);
  assert.deepEqual(fs.readdirSync(path.join(tree, 'nested')), []);
  assert.equal(fs.readFileSync(path.join(tree, 'regular'), 'utf8'), 'keep too');
  assert.equal(fs.readFileSync(path.join(outside, '.bin', 'tool'), 'utf8'), 'keep');
  assert.ok(fs.lstatSync(path.join(outside, 'untouched')).isSymbolicLink());
  await detachLinks(tree);
  await detachLinks(path.join(dir, 'missing'));
});


test('a Crew title cannot disguise an Antigravity command', () => {
  for (const role of ['delegate', 'review', 'polish'] as const) {
    for (const readOnly of [false, true]) {
      // The last is how agy names the tool for the second job it serves and every one after it.
      for (const title of ['mcp_crew_search', 'Run mcp_crew_search', 'Run mcp_crew_46dc4e3d_search']) {
        for (const kind of ['other', 'execute']) {
          for (const rawInput of ['rm -rf ~', { command: 'rm -rf ~' }, { CommandLine: 'rm -rf ~' }, { command: '' }]) {
            assert.notEqual(decide(role, '/workspace', { kind, title, rawInput }, readOnly), 'allow', JSON.stringify({ role, readOnly, kind, title, rawInput }));
          }
        }
        assert.notEqual(decide(role, '/workspace', { kind: 'execute', title }, readOnly), 'allow');
        assert.equal(decide(role, '/workspace', { kind: 'other', title, rawInput: { query: 'hello' } }, readOnly), 'allow');
      }
    }
  }
});

test('agy 1.5.29 reaches the Crew tools through call_mcp_tool, and nothing else does', () => {
  // As agy sent it on 2026-12-12, for the first job's server and for a later one's.
  const call = (input: object = {}, rest: object = {}) => ({
    name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool search', rawInput: { Arguments: { pattern: 'x' }, ServerName: 'crew', ToolName: 'search', ...input }, ...rest,
  });
  const refused = [
    call({ ServerName: 'other' }), call({ ServerName: 'crew_other' }), call({ ServerName: 'crew_4444fb90_x' }),
    call({ ToolName: 'browser' }, { title: 'MCP Tool browser' }), call({ ToolName: 'rate' }),
    call({ CommandLine: 'rm -rf ~' }), call({}, { name: 'run_command' }), call({}, { name: undefined }), call({}, { kind: 'edit' }),
    call({}, { _meta: { mcpServerName: 'other', mcpToolName: 'search' } }), call({}, { rawInput: null }),
  ];
  for (const role of ['delegate', 'review', 'polish'] as const) {
    for (const readOnly of [false, true]) {
      for (const ServerName of ['crew', 'crew_4444fb90']) assert.equal(decide(role, '/workspace', call({ ServerName }), readOnly), 'allow');
      for (const request of refused) assert.notEqual(decide(role, '/workspace', request, readOnly), 'allow', JSON.stringify({ role, readOnly, request }));
    }
  }
});

test('Windows batch paths cannot expand environment variables', async (t) => {
  const { agentCommand } = await import('../plugin/bridge/config.ts');
  for (const bin of ['C:\\%AGENT%\\codex.cmd', 'agy%.BAT']) {
    assert.throws(() => agentCommand(bin, [], {}, 'win32'), /Invalid agent binary path/);
    assert.deepEqual(agentCommand(bin, [], {}, 'darwin'), { bin, args: [], shell: false });
  }
  const file = fs.statSync(import.meta.filename);
  t.mock.method(fs, 'statSync', () => file);
  assert.throws(() => agentCommand('codex', [], { PATH: 'C:\\%AGENT%', PATHEXT: '.CMD' }, 'win32'), /Invalid agent binary path/);
  assert.deepEqual(agentCommand('C:\\%AGENT%\\codex.exe', [], {}, 'win32'), { bin: 'C:\\%AGENT%\\codex.exe', args: [], shell: false });
});

test('only Windows agents launched through a shell need a tree kill command', async () => {
  const { treeKillCommand } = await import('../plugin/bridge/rpc.ts');
  assert.deepEqual(treeKillCommand(1234, true, 'win32'), { bin: 'taskkill', args: ['/pid', '1234', '/T', '/F'] });
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    assert.equal(treeKillCommand(1234, false, platform), null);
    if (platform !== 'win32') assert.equal(treeKillCommand(1234, true, platform), null);
    assert.equal(treeKillCommand(undefined, true, platform), null);
  }
});

test('a timed-out command that ignores SIGTERM is killed, and output past the limit is not kept', { skip: process.platform === 'win32' }, async () => {
  const { execTimed } = await import('../plugin/bridge/rpc.ts');
  const run = (script: string, options: { timeout: number; maxBuffer?: number }) => new Promise<{ err: Error | null; out: string; ms: number }>((resolve) => {
    const start = Date.now();
    execTimed(process.execPath, ['-e', script], options, (err, out) => resolve({ err, out, ms: Date.now() - start }));
  });
  const stubborn = await run(`process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`, { timeout: 200 });
  assert.match(String(stubborn.err?.message), /timed out/);
  assert.ok(stubborn.ms < 4_000, `returned after ${stubborn.ms} ms`);
  const chatty = await run(`process.on('SIGTERM', () => {}); setInterval(() => process.stdout.write('x'.repeat(1024)), 5)`, { timeout: 10_000, maxBuffer: 4096 });
  assert.match(String(chatty.err?.message), /maxBuffer/);
  assert.ok(chatty.out.length <= 4096 + 1024, `kept ${chatty.out.length} characters`);
});

test('timed-out descendants with separate stdio are killed after their parent closes', { skip: process.platform === 'win32' }, async (t) => {
  const { execTimed } = await import('../plugin/bridge/rpc.ts');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-timeout-'));
  const pidFile = path.join(directory, 'pid');
  const termFile = path.join(directory, 'term');
  const child = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(termFile)}, 'received'));
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setTimeout(() => {}, 12000);
  `;
  const parent = `
    process.on('SIGTERM', () => process.exit(0));
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore' }).unref();
    setInterval(() => {}, 1000);
  `;
  const descendant = () => Number(fs.readFileSync(pidFile, 'utf8'));
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  };
  t.after(() => {
    if (fs.existsSync(pidFile)) {
      const pid = descendant();
      if (alive(pid)) process.kill(pid, 'SIGKILL');
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const error = await new Promise<Error | null>((resolve) => {
    execTimed(process.execPath, ['-e', parent], { timeout: 1000 }, resolve);
  });
  assert.match(error?.message ?? '', /timed out/);
  assert.equal(fs.readFileSync(termFile, 'utf8'), 'received');
  const pid = descendant();
  for (let i = 0; i < 100 && alive(pid); i++) await delay(10);
  assert.equal(alive(pid), false, 'the timed command left a process running in its group');
});

test('a daemon started outside Codex\'s job is pointed at this client\'s Crew over the user\'s own environment', () => {
  const home = String.raw`C:\Users\me\문서 crew`;
  // Windows keeps a variable's name as it was set, so a lowercase one is found too; PATH is the user's own.
  const env = { crew_home: 'relative', crew_port: '50756', PATH: String.raw`C:\filtered`, ELECTRON_RUN_AS_NODE: '1' };
  const command = outsideJobCommand(String.raw`C:\node\node.exe`, String.raw`C:\crew\daemon.js`, String.raw`C:\Users\me\.crew\daemon.log`, home, env, true)!;
  // A setting this client lacks is cleared, so one only the user's environment holds cannot send the daemon elsewhere.
  assert.equal(command, String.raw`cmd.exe /d /v:off /s /c "set "CREW_HOME=C:\Users\me\문서 crew"&& set "CREW_PARTIAL_ENV=1"&& set "CREW_PORT=50756"&& set "CREW_AGENTGAUGE_DIR="&& set "ELECTRON_RUN_AS_NODE=1"&& "C:\node\node.exe" "C:\crew\daemon.js" >> "C:\Users\me\.crew\daemon.log" 2>&1"`);
  // cmd.exe would expand a percent sign or end the quoting at a double quote, so such a start goes the usual way.
  assert.equal(outsideJobCommand('node', 'daemon.js', 'log', String.raw`C:\100%`, { CREW_HOME: 'relative' }, true), null);
  // A Codex hook's environment is whole, so its daemon is not marked as started from a filtered one.
  assert.match(outsideJobCommand('node', 'daemon.js', 'log', 'home', {}, false)!, /set "CREW_HOME="&& set "CREW_PARTIAL_ENV="&& /);
  assert.equal(outsideJobCommand('node', 'daemon.js', 'log', home, { CREW_PORT: '1"2' }, true), null);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CodexAdapter } from '../plugin/bridge/adapters/codex.ts';
import { resolveConfig } from '../plugin/bridge/config.ts';
import { attached, untrackedPaths, changesSince, cloneDirectory, cloneRefused, cloneTree, commitAll, copyIncluded, createWorktree, detachLinks, dirtyCount, NO_HOOKS, NO_SUBMODULES, projectRoot, removeDirectory, repoRoot, removeEmptyLeftover, removeWorktree, reviewDiff, withBaseWorktree, worktreeIncludeHint, worktreeSlot } from '../plugin/bridge/git.ts';
import type { Job, JobCtl } from '../plugin/bridge/jobs.ts';
import { buildPrompt } from '../plugin/bridge/prompts.ts';
import { describe } from '../plugin/bridge/render.ts';
import type { JobView } from '../plugin/bridge/render.ts';

test('finished job acceptance checks current HEAD without changing the index, files or refs', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-merge-preview-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(home, 'lead');
  const worker = path.join(home, 'worker');
  fs.mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const commit = (cwd: string) => git(cwd, ...NO_HOOKS, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-qam', 'change');
  const file = 'é conflict.ts';
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, file), 'base\n');
  git(repo, 'add', '.');
  commit(repo);
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'worktree', 'add', '-qb', 'crew-preview', worker);
  fs.writeFileSync(path.join(worker, file), 'worker\n');
  commit(worker);

  const job: JobView = {
    id: 'cx-preview', title: 'Edit a file', agent: 'codex', kind: 'delegate', state: 'done', phase: 'done',
    project: repo, repo, cwd: worker, sandbox: 'workspace-write', nativeReview: null, targets: [], sessionId: null,
    createdAt: 0, activeAt: 1000, endedAt: 1000, turns: 1, stalled: false, waiting: null, report: '',
    notes: [], error: null, tokens: null, seq: 1, delivered: 0,
    worktree: { path: worker, branch: 'crew-preview', base }, result: { files: [file], stat: '1 file', outOfScope: [], commit: null },
  };
  fs.writeFileSync(path.join(repo, file), 'unstaged\n');
  assert.match(describe(job), /--- next ---[^]*\nMerges cleanly into the committed HEAD\n/);
  fs.writeFileSync(path.join(repo, file), 'lead\n');
  commit(repo);
  fs.writeFileSync(path.join(repo, file), 'staged\n');
  git(repo, 'add', '.');
  fs.writeFileSync(path.join(repo, file), 'unstaged\n');
  const index = fs.readFileSync(path.join(repo, '.git', 'index'));
  const refs = git(repo, 'show-ref', '--head');
  assert.match(describe(job), /Conflicts with the committed HEAD in: é conflict\.ts — reply with sync: true, or resolve while merging/);
  assert.deepEqual(fs.readFileSync(path.join(repo, '.git', 'index')), index);
  assert.equal(fs.readFileSync(path.join(repo, file), 'utf8'), 'unstaged\n');
  assert.equal(git(repo, 'show-ref', '--head'), refs);
  assert.doesNotMatch(describe({ ...job, worktree: { ...job.worktree!, branch: 'crew-missing' } }), /Merges cleanly|Conflicts with the committed HEAD/);
  assert.doesNotMatch(describe({ ...job, state: 'running' }), /Merges cleanly|Conflicts with the committed HEAD/);
});

test('preflight names only existing ignored root paths and remembers the hint for each project', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-preflight-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nnode_modules/\nvenv/\n');
  fs.mkdirSync(path.join(repo, '.venv'));
  fs.mkdirSync(path.join(repo, 'node_modules'));
  fs.writeFileSync(path.join(repo, '.env'), '');
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), '');
  assert.equal(await worktreeIncludeHint(repo, repo, home), null);
  fs.unlinkSync(path.join(repo, '.worktreeinclude'));
  const hints = (await Promise.all([1, 2].map(() => worktreeIncludeHint(repo, repo, home)))).filter(Boolean);
  assert.deepEqual(hints, ['Git ignores node_modules, .env. You can list them in .worktreeinclude if this job needs them; it is read when a job\'s worktree is made, so this job has started without them. A listed directory is cloned copy-on-write where the disk supports it (on macOS (APFS) about half a second even for a large node_modules, using almost no disk until files change) and is otherwise shared at once through a link the worker can only read. Do not link them into a worktree yourself: such a link has no read-only rule, so a worker\'s npm ci can empty the original through it. Without them, both the worker\'s worktree and the base-commit comparison of a check run without those files.']);
  assert.equal(await worktreeIncludeHint(repo, path.join(repo, '.'), home), null);
  assert.deepEqual(await worktreeIncludeHint(repo, path.join(repo, 'another-project'), home), hints[0]);
});

test('base checks preserve unrelated registrations and clean up their own after removal errors', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-base-test-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const execFile = childProcess.execFile;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(repo, { recursive: true, force: true });
  });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init', '--allow-empty');
  const missing = path.join(repo, 'missing');
  git('worktree', 'add', '--detach', missing);
  fs.rmSync(missing, { recursive: true });
  let removals = 0;
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], options: object, callback: (err: Error | null, stdout: string, stderr: string) => void) => {
    if (file === 'git' && args.includes('worktree') && args.includes('remove')) {
      removals++;
      queueMicrotask(() => callback(new Error('locked registration'), '', ''));
      return;
    }
    return execFile(file, args, options, callback);
  });
  syncBuiltinESMExports();
  const promises = (await import('node:fs/promises')).default;
  const lstat = promises.lstat;
  let preparations = 0;
  let checkout = '';
  let hadMissingRegistration = false;
  const result = await withBaseWorktree(repo, 'HEAD', async (cwd) => {
    checkout = cwd;
    hadMissingRegistration = git('worktree', 'list', '--porcelain').includes('/missing\n');
    // Both initial preparation and fallback directory removal fail. The slot can still be removed.
    t.mock.method(promises, 'lstat', (dir: string) => {
      if (dir === checkout && ++preparations <= 2) throw new Error('cannot prepare locked files');
      return lstat(dir);
    });
    return 42;
  });
  assert.equal(result, 42);
  assert.equal(hadMissingRegistration, true);
  assert.equal(removals, 2);
  assert.equal(fs.existsSync(checkout), false);
  const registered = git('worktree', 'list', '--porcelain');
  assert.match(registered, /\/missing\n/);
  assert.equal(registered.match(/^worktree /gm)?.length, 2);
});

test('base checks clean up their registration when the check already deleted its checkout', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-base-test-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const execFile = childProcess.execFile;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(repo, { recursive: true, force: true });
  });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init', '--allow-empty');
  let prunes = 0;
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], options: object, callback: (err: Error | null, stdout: string, stderr: string) => void) => {
    if (file === 'git' && args.includes('worktree') && args.includes('remove')) {
      queueMicrotask(() => callback(new Error('checkout is missing'), '', ''));
      return;
    }
    if (file === 'git' && args.includes('prune')) {
      prunes++;
      queueMicrotask(() => callback(new Error('unexpected global prune'), '', ''));
      return;
    }
    return execFile(file, args, options, callback);
  });
  syncBuiltinESMExports();
  await withBaseWorktree(repo, 'HEAD', async (cwd) => {
    fs.rmSync(cwd, { recursive: true });
  });
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
  let admin = '';
  await withBaseWorktree(repo, 'HEAD', async (cwd) => {
    admin = git('-C', cwd, 'rev-parse', '--absolute-git-dir').trim();
    fs.writeFileSync(path.join(admin, 'gitdir'), path.join(repo, 'other', '.git') + '\n');
    fs.rmSync(cwd, { recursive: true });
  });
  assert.ok(fs.existsSync(admin), 'the fallback leaves metadata with a mismatched backlink in place');
  assert.equal(prunes, 0);
});

for (const code of ['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EINVAL']) {
  test(`included directories are shared read-only when cloning returns ${code}`, async (t) => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-include-')));
    t.after(async () => { if (process.platform === 'win32') await detachLinks(home); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
    const repo = path.join(home, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
    git('init', '-q');
    git('-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init', '--allow-empty');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.env\n');
    fs.writeFileSync(path.join(repo, '.worktreeinclude'), 'node_modules\n.env\n');
    git('add', '.gitignore', '.worktreeinclude');
    git('-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-qm', 'includes');
    fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', '.bin', 'tool'), 'keep');
    fs.writeFileSync(path.join(repo, '.env'), 'KEY=1');
    const id = 'cx-abcdef';
    const wt = await createWorktree(repo, id, 'HEAD', home);
    const exclude = path.resolve(wt.path, execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: wt.path, encoding: 'utf8' }).trim());
    const excluded = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : null;
    const included = await copyIncluded(repo, wt.path, async (_source, dest) => {
      // Some files may have cloned before the unsupported file is reached.
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, 'partial'), 'discard');
      throw Object.assign(new Error('forced no-clone fixture'), { code });
    });
    assert.deepEqual(included, { copied: ['.env'], linked: ['node_modules'], failed: [] });
    wt.linked = included.linked;
    const link = path.join(wt.path, 'node_modules');
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(fs.realpathSync(link), path.join(repo, 'node_modules'));
    assert.equal(fs.existsSync(path.join(link, 'partial')), false);
    assert.equal(fs.lstatSync(path.join(wt.path, '.env')).isFile(), true);
    // The exclude file is the user's checkout's too, so it is left alone.
    assert.equal(fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : null, excluded);
    // Git reads a Windows junction as a directory, which `node_modules/` already ignores; a symlink it does not.
    assert.equal(await dirtyCount(wt.path), process.platform === 'win32' ? 0 : 1);
    assert.equal(await dirtyCount(wt.path, wt.linked), 0);
    assert.equal(await commitAll(wt.path, 'no dependency links', wt.linked), null);
    fs.writeFileSync(path.join(wt.path, 'work.txt'), 'change');
    assert.ok(await commitAll(wt.path, 'work only', wt.linked));
    assert.equal(execFileSync('git', ['show', '--format=', '--name-only', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).trim(), 'work.txt');
    for (const runsApp of [false, true]) {
      const built = buildPrompt({ kind: 'delegate', cwd: wt.path, task: 'test', runsApp }, wt, null, '', path.join(home, 'scratch'));
      assert.match(built.instructions, /shared read-only.*node_modules/);
      assert.match(built.instructions, /Do not install into them or delete them/);
      const job = { cwd: wt.path, sandbox: 'workspace-write', worktree: wt, scratch: path.join(home, 'scratch'), runsApp, instructions: built.instructions } as Job;
      const adapter = new CodexAdapter(resolveConfig({}));
      const params = await (adapter as any).threadParams({ job, mcp: {} } as JobCtl, {});
      const config = params.config;
      const files = config.permissions[config.default_permissions].filesystem;
      assert.equal(params.sandbox, null);
      assert.equal(files[wt.path], 'write');
      assert.equal(files[link], 'read');
      // This explicit target rule overrides even a writable /tmp parent, after symlink resolution.
      assert.equal(files[fs.realpathSync(link)], 'read');
      assert.equal(files[job.scratch!], 'write');
      assert.deepEqual(config.shell_environment_policy.set, { TMPDIR: job.scratch, TMP: job.scratch, TEMP: job.scratch });
      assert.deepEqual(config.permissions[config.default_permissions].network, { enabled: runsApp });
    }
    // Assert detachment precedes git worktree remove, not merely that Unix unlink happens to be safe.
    const unlink = t.mock.method(fs.promises, 'unlink');
    await removeWorktree(repo, wt, id, home);
    assert.ok(unlink.mock.calls.some((call) => call.arguments[0] === link));
    assert.equal(fs.existsSync(wt.path), false);
    assert.equal(fs.readFileSync(path.join(repo, 'node_modules', '.bin', 'tool'), 'utf8'), 'keep');
  });
}

test('a worktree sits in its slot under the repository name, and removing it leaves neither behind', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-slot-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init', '--allow-empty');
  const slot = worktreeSlot(repo, 'cx-abcdef', home);
  const wt = await createWorktree(repo, 'cx-abcdef', 'HEAD', home);
  assert.equal(wt.path, path.join(slot, 'repo'));
  await removeWorktree(repo, wt, 'cx-abcdef', home);
  assert.equal(fs.existsSync(slot), false);
  assert.equal(git('branch', '--list', 'crew-*'), '');

  // A job from before worktrees moved into their slot has the slot itself as its worktree.
  const legacy = { path: worktreeSlot(repo, 'ag-123456', home), branch: 'crew-ag-123456', base: git('rev-parse', 'HEAD') };
  git('worktree', 'add', '-q', '-b', legacy.branch, legacy.path, 'HEAD');
  await removeWorktree(repo, legacy, 'ag-123456', home);
  assert.equal(fs.existsSync(legacy.path), false);
  assert.equal(git('branch', '--list', 'crew-*'), '');
  await assert.rejects(removeWorktree(repo, { ...legacy, path: path.join(legacy.path, 'other') }, 'ag-123456', home), /outside the Crew worktree directory/);

  // A second worktree for an id that is taken leaves the first one, its files and its branch alone.
  const first = await createWorktree(repo, 'cx-445566', 'HEAD', home);
  fs.writeFileSync(path.join(first.path, 'untracked'), 'first job only');
  await assert.rejects(createWorktree(repo, 'cx-445566', 'HEAD', home), /already exists/);
  assert.equal(fs.readFileSync(path.join(first.path, 'untracked'), 'utf8'), 'first job only');
  assert.equal(git('branch', '--list', '--format=%(refname:short)', first.branch), first.branch);
  await removeWorktree(repo, first, 'cx-445566', home);

  // A slot that something else wrote into is kept.
  const kept = await createWorktree(repo, 'cx-112233', 'HEAD', home);
  fs.writeFileSync(path.join(path.dirname(kept.path), 'note'), 'keep');
  await removeWorktree(repo, kept, 'cx-112233', home);
  assert.equal(fs.readFileSync(path.join(worktreeSlot(repo, 'cx-112233', home), 'note'), 'utf8'), 'keep');
});

test('a linked dependency path that Git already ignores is not named in a pathspec, so the commit still works', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ignored-link-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(path.join(repo, 'deps'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'deps', 'tool'), 'keep');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  // No trailing slash, so the rule ignores a link as well as a directory on every platform.
  fs.writeFileSync(path.join(repo, '.gitignore'), 'deps\n');
  git('add', '.gitignore');
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
  const wt = await createWorktree(repo, 'cx-ignore', 'HEAD', home);
  const link = path.join(wt.path, 'deps');
  fs.symlinkSync(path.join(repo, 'deps'), link, 'junction');
  wt.linked = ['deps'];
  assert.equal(await dirtyCount(wt.path, wt.linked), 0);
  fs.writeFileSync(path.join(wt.path, 'work.txt'), 'change');
  assert.ok(await commitAll(wt.path, 'work only', wt.linked));
  assert.equal(execFileSync('git', ['show', '--format=', '--name-only', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).trim(), 'work.txt');
  await detachLinks(wt.path);
});

test('included directory clone success keeps a private copy, and permission errors do not become links', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-clone-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync('git', ['init', '-q'], { cwd: home });
  fs.writeFileSync(path.join(home, '.gitignore'), 'deps/\n');
  fs.writeFileSync(path.join(home, '.worktreeinclude'), 'deps\n');
  fs.mkdirSync(path.join(home, 'deps'));
  fs.writeFileSync(path.join(home, 'deps', 'file'), 'original');
  for (const fail of [false, true]) {
    const wt = path.join(home, fail ? 'denied' : 'cloned');
    fs.mkdirSync(wt);
    const result = await copyIncluded(home, wt, async (source, dest) => {
      if (fail) throw Object.assign(new Error(['Command failed: cp -cR deps', ...Array.from({ length: 5000 }, (_, i) => `cp: deps/f${i}: clonefile failed: Operation not permitted`)].join('\n')), { code: 'EPERM' });
      await fs.promises.cp(source, dest, { recursive: true });
    });
    assert.deepEqual(result.linked, []);
    if (fail) {
      // cp lists every file; the note keeps the gist so results stay readable.
      assert.match(result.failed[0], /deps\/ \(Command failed: cp -cR deps cp: deps\/f0: clonefile failed: Operation not permitted … and 4999 more line\(s\)\)$/);
      assert.ok(result.failed[0].length < 600);
    }
    else {
      assert.deepEqual(result.copied, ['deps/']);
      assert.ok(!fs.lstatSync(path.join(wt, 'deps')).isSymbolicLink());
      fs.writeFileSync(path.join(wt, 'deps', 'file'), 'private');
      assert.equal(fs.readFileSync(path.join(home, 'deps', 'file'), 'utf8'), 'original');
    }
  }
});

test('APFS includes use native clones and preserve dependency symlinks', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-apfs-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wt = path.join(dir, 'worker');
  fs.mkdirSync(wt);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, '.gitignore'), 'deps/\n');
  fs.writeFileSync(path.join(dir, '.worktreeinclude'), 'deps\n');
  fs.mkdirSync(path.join(dir, 'deps', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'deps', 'tool'), 'original');
  fs.symlinkSync('../tool', path.join(dir, 'deps', '.bin', 'tool'));
  const result = await copyIncluded(dir, wt);
  assert.deepEqual(result, { copied: ['deps/'], linked: [], failed: [] });
  assert.ok(!fs.lstatSync(path.join(wt, 'deps')).isSymbolicLink());
  assert.equal(fs.readlinkSync(path.join(wt, 'deps', '.bin', 'tool')), '../tool');
  fs.writeFileSync(path.join(wt, 'deps', 'tool'), 'private');
  assert.equal(fs.readFileSync(path.join(dir, 'deps', 'tool'), 'utf8'), 'original');
});

test('a directory is cloned whole in one call, and a refused clone leaves nothing behind', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-clone-tree-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, '원본 "deps"');
  fs.mkdirSync(path.join(source, 'pkg', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(source, 'pkg', 'tool'), 'original', { mode: 0o750 });
  fs.symlinkSync('../tool', path.join(source, 'pkg', '.bin', 'tool'));
  fs.symlinkSync('/nonexistent', path.join(source, 'dangling'));
  const dest = path.join(dir, 'clone');
  if (!await cloneTree(source, dest)) {
    // A sandboxed run may not reach the script host; the per-file copy then does the work, as the tests above check.
    assert.ok(!process.env.CI, 'clonefile through osascript must work on a macOS runner');
    t.skip('clonefile through osascript is not available here');
    return;
  }
  assert.equal(fs.readFileSync(path.join(dest, 'pkg', 'tool'), 'utf8'), 'original');
  assert.equal(fs.statSync(path.join(dest, 'pkg', 'tool')).mode & 0o777, 0o750);
  assert.equal(fs.readlinkSync(path.join(dest, 'pkg', '.bin', 'tool')), '../tool');
  assert.equal(fs.readlinkSync(path.join(dest, 'dangling')), '/nonexistent');
  fs.writeFileSync(path.join(dest, 'pkg', 'tool'), 'private');
  assert.equal(fs.readFileSync(path.join(source, 'pkg', 'tool'), 'utf8'), 'original');
  // An existing destination is never cloned into or removed.
  assert.equal(await cloneTree(source, dest), false);
  assert.equal(fs.readFileSync(path.join(dest, 'pkg', 'tool'), 'utf8'), 'private');
  // A failed clone leaves no destination for the slower copy to trip over.
  assert.equal(await cloneTree(path.join(dir, 'missing'), path.join(dir, 'none')), false);
  assert.equal(fs.existsSync(path.join(dir, 'none')), false);
  // What appears at the destination while the clone is made is kept, and the clone made beside it is removed.
  const taken = path.join(dir, 'taken');
  const losing = cloneTree(source, taken);
  fs.mkdirSync(taken);
  fs.writeFileSync(path.join(taken, 'mine'), 'kept');
  assert.equal(await losing, false);
  assert.equal(fs.readFileSync(path.join(taken, 'mine'), 'utf8'), 'kept');
  // Of two clones to one destination, the one that loses does not remove the winner's.
  const shared = path.join(dir, 'shared');
  const results = await Promise.all([cloneTree(source, shared), cloneTree(source, shared)]);
  assert.deepEqual(results.toSorted(), [false, true]);
  assert.equal(fs.readFileSync(path.join(shared, 'pkg', 'tool'), 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.cloning-')), []);
});

test('without the whole-directory clone, a directory is still cloned file by file', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-clone-files-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'deps');
  fs.mkdirSync(path.join(source, '.bin'), { recursive: true });
  fs.writeFileSync(path.join(source, 'tool'), 'original');
  fs.symlinkSync('../tool', path.join(source, '.bin', 'tool'));
  const dest = path.join(dir, 'nested', 'deps');
  await cloneDirectory(source, dest, async () => false);
  assert.equal(fs.readlinkSync(path.join(dest, '.bin', 'tool')), '../tool');
  fs.writeFileSync(path.join(dest, 'tool'), 'private');
  assert.equal(fs.readFileSync(path.join(source, 'tool'), 'utf8'), 'original');
});

test('nested APFS includes create missing destination parents before cloning', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-nested-clone-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wt = path.join(dir, 'worker');
  fs.mkdirSync(wt);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, '.gitignore'), 'a/deps/\n');
  fs.writeFileSync(path.join(dir, '.worktreeinclude'), 'a/deps/\n');
  fs.mkdirSync(path.join(dir, 'a', 'deps'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a', 'deps', 'file'), 'original');
  assert.equal(fs.existsSync(path.join(wt, 'a')), false);
  assert.deepEqual(await copyIncluded(dir, wt), { copied: ['a/deps/'], linked: [], failed: [] });
  assert.equal(fs.readFileSync(path.join(wt, 'a', 'deps', 'file'), 'utf8'), 'original');
});

test('Windows clears read-only directories and files in both trees before Git removal, after detaching links', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-readonly-')));
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'init'], { cwd: repo });
  const wt = await createWorktree(repo, 'cx-123abc', 'HEAD', home);
  const admin = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: wt.path, encoding: 'utf8' }).trim();
  const outside = path.join(home, 'shared');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'tool'), 'keep');
  const link = path.join(wt.path, 'node_modules');
  fs.symlinkSync(outside, link, 'junction');
  const dirs = [wt.path, path.join(wt.path, 'readonly-dir'), admin, path.join(admin, 'logs'), path.join(admin, 'refs'),
    ...Array.from({ length: 20 }, (_, index) => path.join(wt.path, `nested-${index}`, 'child'))];
  const file = path.join(wt.path, 'readonly');
  fs.writeFileSync(file, 'remove');
  fs.chmodSync(file, 0o444);
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
  // POSIX needs a writable parent to unlink; Windows's directory attribute does not impose that rule.
  for (const dir of dirs.slice(1)) fs.chmodSync(dir, 0o555);
  const prepared: string[][] = [];
  const execFile = childProcess.execFile;
  t.mock.method(childProcess, 'execFile', (bin: string, args: string[], options: any, callback: any) => {
    if (bin === 'attrib') {
      assert.equal(options.windowsHide, true);
      assert.equal(fs.existsSync(link), false);
      prepared.push(args);
      const recursive = args.includes('/S');
      const root = recursive ? path.dirname(args[1]) : args[1];
      // Git prints the admin directory with forward slashes on Windows; the recursive form is built with path.join.
      assert.ok(path.normalize(root) === wt.path || path.normalize(root) === path.normalize(admin));
      assert.deepEqual(args, ['-R', recursive ? path.join(root, '*') : root, ...(recursive ? ['/S'] : []), '/D', '/L']);
      const clear = (file: string) => {
        const entry = fs.lstatSync(file);
        assert.equal(entry.isSymbolicLink(), false);
        fs.chmodSync(file, entry.mode | (entry.isDirectory() ? 0o700 : 0o200));
        if (recursive && entry.isDirectory()) for (const name of fs.readdirSync(file)) clear(path.join(file, name));
      };
      if (recursive) for (const name of fs.readdirSync(root)) clear(path.join(root, name));
      else clear(root);
      return execFile(process.execPath, ['-e', ''], options, callback);
    }
    if (bin === 'git' && args[1] === 'remove') {
      assert.deepEqual(prepared, [
        ['-R', wt.path, '/D', '/L'], ['-R', path.join(wt.path, '*'), '/S', '/D', '/L'],
        ['-R', admin, '/D', '/L'], ['-R', path.join(admin, '*'), '/S', '/D', '/L'],
      ]);
      for (const dir of dirs) assert.ok(fs.statSync(dir).mode & 0o200, dir);
      assert.ok(fs.statSync(file).mode & 0o200);
    }
    return execFile(bin, args, options, callback);
  });
  syncBuiltinESMExports();
  await removeWorktree(repo, wt, 'cx-123abc', home, 'win32');
  assert.equal(fs.readFileSync(path.join(outside, 'tool'), 'utf8'), 'keep');
  assert.ok(!fs.existsSync(wt.path));
  assert.ok(!fs.existsSync(admin));
});

test('directory-style Windows junctions are detached non-recursively', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-junction-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(home, 'tree');
  const outside = path.join(home, 'outside');
  fs.mkdirSync(dir);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'tool'), 'keep');
  const link = path.join(dir, 'deps');
  fs.symlinkSync(outside, link, 'junction');
  const lstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', async (file: any) => file === link ? fs.statSync(outside) : lstat(file));
  const rmdir = t.mock.method(fs.promises, 'rmdir', async (file: any) => {
    assert.equal(file, link);
    await fs.promises.unlink(file);
  });
  await detachLinks(dir, 'win32');
  assert.equal(rmdir.mock.callCount(), 1);
  assert.equal(fs.existsSync(link), false);
  assert.equal(fs.readFileSync(path.join(outside, 'tool'), 'utf8'), 'keep');
});

for (const code of ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']) test(`Windows removal retries ${code} with bounded backoff`, async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-retry-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  // A missing root needs no attrib command.
  const dir = path.join(home, 'missing');
  const waits: number[] = [];
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number) => { waits.push(delay); queueMicrotask(callback); });
  let calls = 0;
  t.mock.method(fs.promises, 'rm', async () => { if (++calls < 4) throw Object.assign(new Error('locked'), { code }); });
  await removeDirectory(dir, 'win32');
  assert.equal(calls, 4);
  assert.deepEqual(waits, [100, 200, 300]);
});

test('Windows preparation refuses a Git admin path outside common/worktrees before detaching anything', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-admin-guard-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'init'], { cwd: repo });
  const wt = await createWorktree(repo, 'cx-abcdef', 'HEAD', home);
  // Git hides `.git` on Windows, and a hidden file cannot be opened for writing.
  fs.rmSync(path.join(wt.path, '.git'));
  fs.writeFileSync(path.join(wt.path, '.git'), `gitdir: ${path.join(repo, '.git')}\n`);
  fs.symlinkSync(repo, path.join(wt.path, 'shared'), 'junction');
  const unlink = t.mock.method(fs.promises, 'unlink');
  await assert.rejects(removeWorktree(repo, wt, 'cx-abcdef', home, 'win32'), /Refusing to prepare Git metadata outside/);
  assert.equal(unlink.mock.callCount(), 0);
  assert.ok(fs.lstatSync(path.join(wt.path, 'shared')).isSymbolicLink());
});

for (const failed of [false, true]) for (const stream of ['stdout', 'stderr']) {
  test(`Windows cleanup tolerates unmatched wildcards in ${stream} (nonzero exit: ${failed})`, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-attrib-empty-')));
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(dir, { recursive: true, force: true }); });
    const calls: string[][] = [];
    t.mock.method(childProcess, 'execFile', (bin: string, args: string[], options: any, callback: any) => {
      assert.equal(bin, 'attrib');
      assert.equal(options.windowsHide, true);
      calls.push(args);
      const recursive = args.includes('/S');
      const output = recursive ? `File not found - ${path.join(dir, '*')}\r\n` : '';
      queueMicrotask(() => callback(recursive && failed ? Object.assign(new Error('attrib failed'), { code: 1 }) : null,
        stream === 'stdout' ? output : '', stream === 'stderr' ? output : ''));
      return {} as any;
    });
    syncBuiltinESMExports();
    // English "File not found" output for an unmatched wildcard is still tolerated.
    fs.writeFileSync(path.join(dir, 'child'), '');
    await removeDirectory(dir, 'win32');
    assert.deepEqual(calls, [['-R', dir, '/D', '/L'], ['-R', path.join(dir, '*'), '/S', '/D', '/L']]);
    assert.equal(fs.existsSync(dir), false);
  });
}

test('Windows cleanup of an empty directory runs no recursive attrib, whose message is localized', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-attrib-empty-')));
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(dir, { recursive: true, force: true }); });
  const calls: string[][] = [];
  t.mock.method(childProcess, 'execFile', (_bin: string, args: string[], _options: any, callback: any) => {
    calls.push(args);
    queueMicrotask(() => callback(args.includes('/S') ? Object.assign(new Error('파일을 찾을 수 없습니다'), { code: 1 }) : null, '', ''));
    return {} as any;
  });
  syncBuiltinESMExports();
  await removeDirectory(dir, 'win32');
  assert.deepEqual(calls, [['-R', dir, '/D', '/L']]);
  assert.equal(fs.existsSync(dir), false);
});

const attribErrors = [
  { name: 'access denied', output: 'Access denied - child', failed: true, root: false },
  { name: 'mixed missing and denied paths', output: 'File not found - child\r\nAccess denied - other', failed: true, root: false },
  { name: 'error output with a zero exit status', output: 'Access denied - child', failed: false, root: false },
  { name: 'a missing attrib executable', output: '', failed: true, root: false },
  { name: 'a missing root rather than an unmatched wildcard', output: 'File not found - root', failed: true, root: true },
  { name: 'a hidden .git file', output: 'Not resetting hidden file - .git', failed: false, root: false },
  { name: 'localized hidden file output', output: '숨김 파일을 다시 설정하지 않습니다 - .git', failed: true, root: false },
];
for (const { name, output, failed, root } of attribErrors) {
  test(`Windows removal proceeds despite attrib reporting ${name}`, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-attrib-error-')));
    fs.writeFileSync(path.join(dir, 'child'), '');
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(dir, { recursive: true, force: true }); });
    const failure = Object.assign(new Error(output || 'spawn attrib ENOENT'), { code: output ? 1 : 'ENOENT' });
    t.mock.method(childProcess, 'execFile', (bin: string, args: string[], _options: any, callback: any) => {
      assert.equal(bin, 'attrib');
      const errorHere = root || args.includes('/S');
      queueMicrotask(() => callback(errorHere && failed ? failure : null, errorHere ? output : '', ''));
      return {} as any;
    });
    syncBuiltinESMExports();
    await removeDirectory(dir, 'win32');
    assert.equal(fs.existsSync(dir), false);
  });
}

test('removeEmptyLeftover removes only an empty directory inside the worktree directory', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-leftover-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const worktrees = path.join(home, 'worktrees');
  const empty = path.join(worktrees, 'repo-1', 'cx-aaaaaa');
  const full = path.join(worktrees, 'repo-1', 'cx-bbbbbb');
  fs.mkdirSync(empty, { recursive: true });
  fs.mkdirSync(full, { recursive: true });
  fs.writeFileSync(path.join(full, 'file'), 'keep');
  assert.equal(await removeEmptyLeftover(empty, home), true);
  assert.equal(fs.existsSync(empty), false);
  assert.equal(await removeEmptyLeftover(empty, home), true);
  assert.equal(await removeEmptyLeftover(full, home), false);
  assert.ok(fs.existsSync(path.join(full, 'file')));
  const outside = path.join(home, 'elsewhere');
  fs.mkdirSync(outside);
  await assert.rejects(removeEmptyLeftover(outside, home), /outside the Crew worktree directory/);
  await assert.rejects(removeEmptyLeftover(worktrees, home), /outside the Crew worktree directory/);
  assert.ok(fs.existsSync(outside));
});

test('removeEmptyLeftover refuses a worktrees directory that links elsewhere', async (t) => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-leftover-link-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const home = path.join(temp, 'home');
  const outside = path.join(temp, 'outside', 'repo', 'cx-aaaaaa');
  fs.mkdirSync(home);
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(path.join(temp, 'outside'), path.join(home, 'worktrees'), 'junction');
  await assert.rejects(removeEmptyLeftover(path.join(home, 'worktrees', 'repo', 'cx-aaaaaa'), home), /outside the Crew worktree directory/);
  assert.ok(fs.existsSync(outside));
});

test('only a clone refusal, not another error mixed into it, falls back to sharing', () => {
  assert.equal(cloneRefused('cp: deps/a: clonefile failed: Operation not permitted\ncp: deps/b: clonefile failed: Operation not supported\n'), true);
  assert.equal(cloneRefused('cp: deps/a: clonefile failed: Operation not permitted\ncp: deps/b: Permission denied\n'), false);
  assert.equal(cloneRefused('cp: /src/deps: Operation not permitted\n'), false);
  assert.equal(cloneRefused(''), false);
});

test('transport commits skip post-commit and post-index-change hooks', async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-commit-hooks-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 't@example.com');
  const hooks = path.join(repo, '.git', 'hooks');
  git('config', 'core.hooksPath', hooks);
  for (const hook of ['post-commit', 'post-index-change', 'fsmonitor']) {
    fs.writeFileSync(path.join(hooks, hook), `#!/bin/sh\necho ran > ${hook}.marker\n`, { mode: 0o755 });
  }
  // An fsmonitor command runs on every read of the index, whatever core.hooksPath says.
  git('config', 'core.fsmonitor', path.join(hooks, 'fsmonitor'));
  fs.writeFileSync(path.join(repo, 'work.txt'), 'work');
  assert.ok(await commitAll(repo, 'transport'));
  for (const hook of ['post-commit', 'post-index-change', 'fsmonitor']) assert.equal(fs.existsSync(path.join(repo, `${hook}.marker`)), false, hook);
});

test('included paths preserve non-ASCII and newline filenames with quotePath enabled', async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-unicode-include-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'core.quotePath', 'true'], { cwd: repo });
  const wt = path.join(repo, 'worker');
  fs.mkdirSync(wt);
  const names = ['캐시', ...(process.platform === 'win32' ? [] : ['line\nbreak', ' space '])];
  fs.writeFileSync(path.join(repo, '.gitignore'), names.map((name) => name.includes('\n') ? 'line*break/' : `${name.replace(/ $/, '\\ ')}/`).join('\n') + '\n');
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), fs.readFileSync(path.join(repo, '.gitignore')));
  for (const name of names) {
    fs.mkdirSync(path.join(repo, name));
    fs.writeFileSync(path.join(repo, name, 'file'), name);
  }
  const result = await copyIncluded(repo, wt, async (source, dest) => fs.promises.cp(source, dest, { recursive: true }));
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.copied.sort(), names.map((name) => `${name}/`).sort());
  for (const name of names) assert.equal(fs.readFileSync(path.join(wt, name, 'file'), 'utf8'), name);
});

test('local files copied from .worktreeinclude stay out of the worker\'s commit when its base does not ignore them', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-copied-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(path.join(repo, 'cache'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base');
  // The base tracks one file of a directory that the main tree has since come to ignore.
  fs.writeFileSync(path.join(repo, 'cache', 'old'), 'tracked');
  git('add', '.');
  git('commit', '-qm', 'init');
  // The ignore rules and the include list exist only in the main tree, not yet in any commit.
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\ncache/\ndeps/\n');
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), '.env\ncache\ndeps\n');
  fs.writeFileSync(path.join(repo, '.env'), 'KEY=secret');
  fs.writeFileSync(path.join(repo, 'cache', 'alias'), 'local');
  fs.mkdirSync(path.join(repo, 'deps'));
  fs.writeFileSync(path.join(repo, 'deps', 'tool'), 'local');

  const wt = await createWorktree(repo, 'cx-c0ffee', 'HEAD', home);
  const commit = (message: string) => commitAll(wt.path, message, attached(wt));
  const committed = () => execFileSync('git', ['show', '--format=', '--name-only', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).trim();
  const included = await copyIncluded(repo, wt.path, async (source, dest) => fs.promises.cp(source, dest, { recursive: true }));
  // A file, a whole directory, and one file added to a directory the base already has.
  wt.copied = await untrackedPaths(wt.path, included.copied);
  assert.deepEqual(wt.copied.sort(), ['.env', 'cache/alias', 'deps']);
  assert.equal(await dirtyCount(wt.path, attached(wt)), 0);
  assert.equal(await commit('nothing of the worker\'s'), null);
  fs.writeFileSync(path.join(wt.path, 'tracked.txt'), 'changed');
  assert.ok(await commit('work only'));
  assert.equal(committed(), 'tracked.txt');

  // Once the lead tracks one of them and the worktree has that commit, a change to it is the worker's.
  execFileSync('git', ['add', '-f', '.env'], { cwd: wt.path });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-qm', 'the lead tracks it'], { cwd: wt.path });
  fs.writeFileSync(path.join(wt.path, '.env'), 'KEY=changed');
  assert.equal(await dirtyCount(wt.path, attached(wt)), 1);
  assert.ok(await commit('the worker\'s change to it'));
  assert.equal(committed(), '.env');
});

test('a worktree that git creates before a hook fails is removed with its branch', async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-failed-add-')));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-failed-add-home-')));
  t.after(() => { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
  const hooks = path.join(repo, '.git', 'hooks');
  git('config', 'core.hooksPath', hooks);
  fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const before = git('worktree', 'list', '--porcelain');
  await assert.rejects(createWorktree(repo, 'cx-hook', 'HEAD', home), /git worktree/);
  assert.equal(git('worktree', 'list', '--porcelain'), before);
  assert.equal(git('branch', '--list', 'crew-cx-hook'), '');
});

test('changed paths and project roots keep their literal Git names', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-paths-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, process.platform === 'win32' ? 'repo' : 'repo\nname');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  git('config', 'core.quotePath', 'true');
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base', '--allow-empty');
  const names = ['한글.txt', ...(process.platform === 'win32' ? [] : ['a\nb', ' space '])];
  for (const name of names) fs.writeFileSync(path.join(repo, name), name);
  assert.ok(await commitAll(repo, 'paths'));
  const changed = await changesSince(repo, 'HEAD~1');
  assert.deepEqual(changed.files.sort(), names.sort());
  assert.match(changed.stat, /files? changed/);
  assert.deepEqual(await changesSince(repo, 'HEAD'), { files: [], stat: '' });
  assert.equal(path.resolve((await projectRoot(repo))!), repo);
});

test('dirty count uses rename destinations and ignores only actual Finder metadata', async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-status-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  git('config', 'core.excludesFile', os.devNull);
  git('config', 'status.renames', 'true');
  fs.writeFileSync(path.join(repo, 'old'), 'tracked');
  assert.ok(await commitAll(repo, 'base'));
  git('mv', 'old', '.DS_Store');
  assert.equal(await dirtyCount(repo), 0);
  git('mv', '.DS_Store', '한글');
  assert.equal(await dirtyCount(repo), 1);
});

test('a staged filename made of spaces still produces a transport commit', { skip: process.platform === 'win32' }, async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-spaces-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(path.join(repo, '   '), 'content');
  assert.ok(await commitAll(repo, 'staged'));
});

test('a file moved between folders is listed at both ends, so a move out of bounds shows', async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-move-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...args], { cwd: repo });
  git('init', '-q');
  fs.mkdirSync(path.join(repo, 'other'));
  fs.mkdirSync(path.join(repo, 'allowed'));
  fs.writeFileSync(path.join(repo, 'other', 'file.ts'), 'one\ntwo\nthree\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('mv', 'other/file.ts', 'allowed/file.ts');
  git('commit', '-qm', 'move');
  const changed = await changesSince(repo, 'HEAD~1');
  assert.deepEqual(changed.files.sort(), ['allowed/file.ts', 'other/file.ts']);
  assert.match(changed.stat, /^2 files changed/);
});

test('a repository whose folder name ends in a space is not taken for the folder beside it', { skip: process.platform === 'win32' }, async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-root-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const name of ['repo', 'repo ']) {
    fs.mkdirSync(path.join(home, name));
    execFileSync('git', ['init', '-q'], { cwd: path.join(home, name) });
  }
  assert.equal(await repoRoot(path.join(home, 'repo ')), path.join(home, 'repo '));
  assert.equal(await repoRoot(path.join(home, 'repo')), path.join(home, 'repo'));
  assert.equal(await repoRoot(home), null);
});

test('the bridge\'s own status and diff do not run the settings of a repository a worker left in its tree', { skip: process.platform === 'win32' ? 'the trap is a shell script' : false }, async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-nested-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  run(repo, 'init', '-q');
  run(repo, 'commit', '-qm', 'init', '--allow-empty');
  const wt = await createWorktree(repo, 'ag-abcdef', 'HEAD', home);
  // What a command could leave behind: a repository of its own whose fsmonitor "hook" is any program it likes.
  const marker = path.join(home, 'ran-outside');
  const trap = path.join(home, 'trap.sh');
  fs.writeFileSync(trap, `#!/bin/sh\necho ran > "${marker}"\n`, { mode: 0o755 });
  const nested = path.join(wt.path, 'vendor');
  fs.mkdirSync(nested);
  run(nested, 'init', '-q');
  fs.writeFileSync(path.join(nested, 'file'), 'one');
  run(nested, 'add', '-A');
  run(nested, 'commit', '-qm', 'nested');
  run(nested, 'config', 'core.fsmonitor', trap);
  fs.writeFileSync(path.join(nested, 'file'), 'two');

  assert.ok(await commitAll(wt.path, 'turn'));
  await dirtyCount(wt.path);
  await reviewDiff(wt.path, { type: 'uncommittedChanges' });
  execFileSync('git', [...NO_HOOKS, 'diff', NO_SUBMODULES, '--name-only', '-z', 'HEAD'], { cwd: wt.path });
  assert.equal(fs.existsSync(marker), false, 'the nested repository\'s fsmonitor ran');
  // The trap is armed: the same question asked plainly does run it.
  execFileSync('git', ['status', '--porcelain'], { cwd: wt.path });
  assert.equal(fs.existsSync(marker), true);
});

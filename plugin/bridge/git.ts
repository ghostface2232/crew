import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalPath, JOB_ID } from './config.ts';
import type { ReviewTarget } from './jobs.ts';
import { clip } from './text.ts';

/** Transport commits run none of the repository's hooks; an fsmonitor command is a hook too, run on every index read. */
export const NO_HOOKS = ['-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false'];
/**
 * For a status or diff of a working tree. Git asks each repository it finds inside for its own state, with that
 * repository's settings, so one a worker left in its tree would have its fsmonitor command run here, outside any
 * sandbox. Used with NO_HOOKS, which a nested git inherits. A submodule's changes are then not listed.
 */
export const NO_SUBMODULES = '--ignore-submodules=all';

/** Git's output as written. */
function gitOutput(cwd: string, args: string[], stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]}: ${(stderr || err.message).trim()}`));
      else resolve(stdout);
    });
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

/** Git's output without the whitespace around it; a NUL-terminated list is left as it is. */
export async function git(cwd: string, args: string[], stdin?: string): Promise<string> {
  const stdout = await gitOutput(cwd, args, stdin);
  return stdout.endsWith('\0') ? stdout : stdout.trim();
}

/** An empty list means a clean merge, and undefined means Git could not check it. */
export function mergeConflicts(cwd: string, branch: string): string[] | undefined {
  try {
    const result = spawnSync('git', [...NO_HOOKS, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', '--', 'HEAD', branch], {
      cwd, encoding: 'utf8', timeout: 3_000, killSignal: 'SIGKILL', windowsHide: true,
    });
    if (result.error) return;
    if (result.status === 0) return [];
    if (result.status !== 1) return;
    const [tree, ...paths] = result.stdout.split('\0');
    const conflicts = paths.filter(Boolean);
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree) && conflicts.length) return conflicts;
  } catch {
    // Preflight is optional when Git or the originating checkout is unavailable.
  }
}

/** The change under review as text, for a reviewer that cannot run git itself. */
export async function reviewDiff(root: string, target: Exclude<ReviewTarget, { type: 'files' }>): Promise<string> {
  // The ref is the caller's text: without the marker, one starting with a dash would be read as an option.
  if (target.type === 'baseBranch') return git(root, ['diff', '--end-of-options', `${target.branch}...HEAD`]);
  if (target.type === 'commit') return git(root, ['show', '--end-of-options', target.sha]);
  const diff = await git(root, [...NO_HOOKS, 'diff', NO_SUBMODULES, 'HEAD']);
  const untracked = await git(root, ['ls-files', '--others', '--exclude-standard']);
  return untracked ? `${diff}\n\nUntracked files, not in the diff above; read each one in full:\n${untracked}` : diff;
}

export async function repoRoot(cwd: string): Promise<string | null> {
  try {
    // Only the newline git adds: a folder name can end in a space, and trimmed it would name the folder beside it.
    return (await gitOutput(cwd, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
  } catch {
    return null;
  }
}

/**
 * The main working tree of the repository `cwd` is in, even when `cwd` is inside a linked worktree,
 * or null outside a repository. Project-wide files are looked up here so every worktree shares them.
 * Unlike `repoRoot`, a git failure throws: "could not tell" must not read as "no project".
 */
export async function projectRoot(cwd: string): Promise<string | null> {
  let list: string;
  try {
    list = await git(cwd, ['worktree', 'list', '--porcelain', '-z']);
  } catch (err) {
    if (/not a git repository/i.test((err as Error).message)) return null;
    throw err;
  }
  // The main working tree is always listed first.
  return /^worktree ([^\0]+)\0/.exec(list)?.[1] ?? null;
}

export interface Worktree {
  path: string;
  branch: string;
  /** Commit the worktree was created from. */
  base: string;
  /** Relative paths of shared directories attached by Crew. */
  linked?: string[];
  /** Relative paths that were untracked when the job got its worktree: copies from `.worktreeinclude`, never the worker's change. */
  copied?: string[];
  /** Validated before Windows deletion, which can remove gitdir before the admin directory. */
  admin?: string;
}

/** What Crew itself put in a worktree, which no commit, status or merge of the worker's change may count. */
export const attached = (wt: Pick<Worktree, 'linked' | 'copied'>): string[] => [...(wt.linked ?? []), ...(wt.copied ?? [])];

/**
 * Untracked paths within the copied includes, even when ignored by the worktree's current rules.
 */
export async function untrackedPaths(wt: string, copied: string[]): Promise<string[]> {
  if (!copied.length) return [];
  const pathspecs = copied.map((entry) => `:(literal)${entry.replace(/\/$/, '')}`);
  const listed = await git(wt, ['ls-files', '--others', '--directory', '--no-empty-directory', '-z', '--', ...pathspecs]);
  return listed.split('\0').filter(Boolean).map((entry) => entry.replace(/\/$/, ''));
}

/**
 * Pathspecs that leave out Crew's shared-dependency links and local copies. A directory-only ignore rule such as
 * `node_modules/` does not cover a symlink, and the only exclude file Git reads is shared with the user's own checkout.
 * A path Git already ignores (a Windows junction counts as a directory) is left out of the list: naming an
 * ignored path in a pathspec makes `git add` fail. So is one that has since become tracked, as when a sync brings
 * in a commit that adds it: from then on a change to it is the worker's.
 */
async function besides(root: string, attachments: string[]): Promise<string[]> {
  const left: string[] = [];
  for (const rel of attachments) {
    if (await git(root, ['check-ignore', '-q', '--', rel]).then(() => true, () => false)) continue;
    if (await git(root, ['ls-files', '-z', '--', `:(literal)${rel}`]).catch(() => '')) continue;
    left.push(rel);
  }
  return left.length ? ['--', '.', ...left.map((rel) => `:(exclude,literal)${rel}`)] : [];
}

/** Number of uncommitted paths in the main tree; a worktree created from a ref will not contain them. */
export async function dirtyCount(root: string, linked: string[] = []): Promise<number> {
  // Every untracked file by name, so a folder holding nothing but Finder's metadata is not counted either.
  const out = await git(root, [...NO_HOOKS, 'status', '--porcelain', '-z', '--untracked-files=all', NO_SUBMODULES, ...await besides(root, linked)]);
  const entries = out.split('\0');
  let count = 0;
  for (let i = 0; entries[i]; i++) {
    const entry = entries[i];
    if (path.posix.basename(entry.slice(3)) !== '.DS_Store') count++;
    // With -z, a rename or copy has a second field containing its original path.
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return count;
}

/**
 * Worktrees live outside the repository. Inside it, anything that walks the
 * tree (test discovery, tsc, linters, file watchers) would also pick up the
 * worktree copies.
 */
export async function createWorktree(root: string, id: string, baseRef: string, home: string): Promise<Worktree> {
  const base = await git(root, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
  const wtPath = worktreePath(root, id, home);
  // The failure path below removes the worktree and branch as its own, so a slot already there must stop it first.
  if (lstatSync(worktreeSlot(root, id, home), { throwIfNoEntry: false })) throw new Error(`A worktree for ${id} already exists.`);
  await fs.mkdir(path.dirname(wtPath), { recursive: true });
  // Flat rather than `crew/<id>`: a repository with a branch named `crew` cannot also have `crew/...`.
  const branch = `crew-${id}`;
  try {
    await git(root, ['worktree', 'add', '-b', branch, wtPath, base]);
  } catch (err) {
    // `worktree add` can fail after creating both, as when a post-checkout hook fails. Without the directory it failed
    // before creating anything, and a branch of that name was already there and is not ours.
    if (!existsSync(wtPath)) {
      await removeEmptySlot(root, wtPath, id, home);
      throw err;
    }
    const left: string[] = [];
    await git(root, ['worktree', 'remove', '--force', wtPath]).catch((cleanup) => left.push(String(cleanup?.message ?? cleanup)));
    await git(root, ['branch', '-D', branch]).catch((cleanup) => left.push(String(cleanup?.message ?? cleanup)));
    await removeEmptySlot(root, wtPath, id, home);
    if (left.length) throw new Error(`${(err as Error).message}; worktree cleanup failed: ${left.join('; ')}`, { cause: err });
    throw err;
  }
  return { path: wtPath, branch, base };
}

/**
 * Copies the main tree's uncommitted changes into a worktree created from HEAD, so a reviewer can run the
 * change under review without touching the user's files. Ignored files are left to `copyIncluded`.
 */
export async function carryUncommitted(root: string, wt: string): Promise<void> {
  // Through a file: `git()` trims its output, and a patch can end in a blank context line.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crew-snapshot-'));
  try {
    const patch = path.join(dir, 'changes.patch');
    // The user's diff settings (no prefix, an external tool, textconv) would produce a patch `git apply` cannot read.
    await git(root, [...NO_HOOKS, 'diff', NO_SUBMODULES, 'HEAD', '--binary', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', `--output=${patch}`]);
    if ((await fs.stat(patch)).size) await git(wt, ['apply', '--whitespace=nowarn', patch]);
  } finally {
    await removeDirectory(dir);
  }
  const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  for (const file of untracked) {
    await fs.mkdir(path.dirname(path.join(wt, file)), { recursive: true });
    await fs.cp(path.join(root, file), path.join(wt, file), { recursive: true, verbatimSymlinks: true });
  }
}

/** A job's own directory under Crew's worktrees; with an empty id, the directory holding a repository's slots. */
export function worktreeSlot(root: string, id: string, home: string): string {
  // The hash keeps two repositories with the same folder name apart.
  const repoKey = `${path.basename(root)}-${createHash('sha256').update(root).digest('hex').slice(0, 8)}`;
  return path.join(home, 'worktrees', repoKey, id);
}

/**
 * The worktree sits in its slot under the repository's own folder name. Apps that list an agent's threads by
 * working directory show that last folder, so a worker reads as `<repository> <job id>` instead of a bare id.
 */
export function worktreePath(root: string, id: string, home: string): string {
  return path.join(worktreeSlot(root, id, home), path.basename(root));
}

/** Removes the slot a worktree sat in once it is empty. A slot that stays is harmless, and `crew gc` collects it. */
export async function removeEmptySlot(root: string, wt: string, id: string, home: string): Promise<void> {
  const slot = worktreeSlot(root, id, home);
  if (path.resolve(wt) !== path.resolve(slot)) await removeEmptyLeftover(slot, home).catch(() => {});
}

/** Only the first job that needs the hint tells the lead, including across daemon restarts. */
export async function worktreeIncludeHint(root: string, project: string, home: string): Promise<string | null> {
  const dir = path.join(home, 'worktree-preflight');
  const marker = path.join(dir, createHash('sha256').update(canonicalPath(project)).digest('hex'));
  if (existsSync(marker) || existsSync(path.join(root, '.worktreeinclude'))) return null;
  const candidates = ['node_modules', '.venv', 'venv', '.env'].filter((name) => existsSync(path.join(root, name)));
  if (!candidates.length) return null;
  const ignored = await git(root, ['check-ignore', '-z', '--stdin'], candidates.join('\0') + '\0').catch(() => '');
  const names = ignored.split('\0').filter(Boolean);
  if (!names.length) return null;
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.writeFile(marker, '', { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw err;
  }
  // A lead that took the clone for macOS-only once linked node_modules in by hand on Windows, and a worker's
  // `npm ci` emptied the original through the link: only links Crew makes carry the read-only rule.
  return `Git ignores ${names.join(', ')}. You can list them in .worktreeinclude if this job needs them; it is read when a job's worktree is made, so this job has started without them. A listed directory is cloned copy-on-write where the disk supports it (on macOS (APFS) about half a second even for a large node_modules, using almost no disk until files change) and is otherwise shared at once through a link the worker can only read. Do not link them into a worktree yourself: such a link has no read-only rule, so a worker's npm ci can empty the original through it. Without them, both the worker's worktree and the base-commit comparison of a check run without those files.`;
}

/** A check can leave links, files and read-only attributes in this checkout even when it fails. */
export async function withBaseWorktree<T>(repo: string, base: string, run: (cwd: string) => Promise<T>): Promise<T> {
  const slot = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'crew-base-'));
  const cwd = path.join(slot, path.basename(repo));
  const unregister = () => git(repo, [...NO_HOOKS, 'worktree', 'remove', '--force', cwd]);
  const pointer = path.join(cwd, '.git');
  const readPointer = () => fs.readFile(pointer, 'utf8').catch(() => '');
  let gitfile = '';
  try {
    await git(repo, [...NO_HOOKS, 'worktree', 'add', '--detach', cwd, base]);
    // Keep the pointer before the check can remove its checkout.
    gitfile = await readPointer();
    const included = await copyIncluded(repo, cwd);
    if (included.failed.length) throw new Error(`could not attach ${included.failed.join(', ')}`);
    return await run(cwd);
  } finally {
    // Even a partial checkout can be registered. A lock at one step must let the others run.
    gitfile ||= await readPointer();
    await prepareRemoval(cwd).catch(() => {});
    let removed = true;
    try {
      await unregister();
    } catch {
      await removeDirectory(cwd).catch(() => {});
      removed = await unregister().then(() => true, () => false);
    }
    await removeDirectory(slot).catch(() => {});
    if (!removed && gitfile.startsWith('gitdir: ')) {
      const admin = path.resolve(cwd, gitfile.slice(8).replace(/\r?\n$/, ''));
      await removeMissingBaseRegistration(repo, cwd, admin).catch(() => {});
    }
  }
}

async function removeMissingBaseRegistration(repo: string, cwd: string, admin: string): Promise<void> {
  const checkout = await fs.lstat(cwd).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (checkout) return;
  const common = await commonGitDir(repo);
  requireAdminDir(common, admin);
  if (realpath(path.dirname(admin)) !== realpath(path.join(common, 'worktrees')) || !(await fs.lstat(admin)).isDirectory()) return;
  const target = (await fs.readFile(path.join(admin, 'gitdir'), 'utf8')).replace(/\r?\n$/, '');
  if (realpath(target, admin) === realpath(path.join(cwd, '.git'))) await removeDirectory(admin);
}

/** Copies included files, cloning directories when supported and otherwise sharing them read-only. */
export async function copyIncluded(root: string, wt: string, clone: (source: string, dest: string) => Promise<void> = cloneDirectory): Promise<{ copied: string[]; linked: string[]; failed: string[] }> {
  const result = { copied: [] as string[], linked: [] as string[], failed: [] as string[] };
  const include = await fs.stat(path.join(root, '.worktreeinclude')).catch(() => null);
  if (!include) return result;
  // Git for Windows reads a directory as an empty exclude file, where Git on macOS refuses it.
  if (!include.isFile()) throw new Error('git: cannot use .worktreeinclude as an exclude file: it is not a file');
  // Let git apply the patterns, so the syntax is exactly .gitignore's.
  const matched = await git(root, ['ls-files', '--others', '--ignored', '--exclude-from=.worktreeinclude', '--directory', '-z']);
  if (!matched) return result;
  const ignored = await git(root, ['check-ignore', '--stdin', '-z'], matched).catch(() => '');
  for (const entry of ignored.split('\0').filter(Boolean)) {
    const rel = entry.replace(/\/$/, '');
    const source = path.join(root, rel);
    const dest = path.join(wt, rel);
    try {
      const directory = (await fs.lstat(source)).isDirectory();
      const existed = await fs.lstat(dest).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      try {
        if (directory && !existed) await clone(source, dest);
        else await fs.cp(source, dest, {
          recursive: true, errorOnExist: false, force: false, verbatimSymlinks: true,
          mode: directory ? constants.COPYFILE_FICLONE_FORCE : constants.COPYFILE_FICLONE,
        });
        result.copied.push(entry);
      } catch (err) {
        // FORCE is essential: FICLONE silently copies an entire dependency tree on unsupported filesystems.
        if (!directory || existed || !['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EINVAL'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
        await removeDirectory(dest);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.symlink(source, dest, process.platform === 'win32' ? 'junction' : 'dir');
        result.linked.push(rel);
      }
    } catch (err) {
      // cp names every file it could not clone; the note goes into every result the lead reads, so keep its gist.
      const lines = (err as Error).message.split('\n').filter(Boolean);
      const gist = clip(lines.slice(0, 2).join(' '), 400);
      result.failed.push(`${entry} (${gist}${lines.length > 2 ? ` … and ${lines.length - 2} more line(s)` : ''})`);
    }
  }
  return result;
}

/** cp -c failed only because clonefile refused; any other diagnostic, such as an unreadable source, is a real failure. */
export function cloneRefused(stderr: string): boolean {
  const lines = stderr.trim().split('\n').filter(Boolean);
  return lines.length > 0 && lines.every((line) => /clonefile failed: (?:Operation not supported|Operation not permitted|Cross-device link|Function not implemented|Invalid argument)$/.test(line));
}

/** Calls clonefile(2) with CLONE_NOFOLLOW through the system's script host, since Node has no binding for it. */
const CLONE_TREE = 'function run(argv) { ObjC.bindFunction("clonefile", ["int", ["char *", "char *", "int"]]); return String($.clonefile(argv[0], argv[1], 1)); }';

/**
 * Clones a whole directory with one clonefile(2) call, which walks the tree inside the kernel: about ten times
 * faster than cp -c's call per file (0.5 s against 5 s for a node_modules of 56,000 files). The clone keeps every
 * mode as the source has it, where cp applies the umask to the directories it makes.
 *
 * False when it could not, so the caller's slower copy decides what the failure means. The clone is made beside
 * `dest` and moved in, so whatever is at `dest`, before the call or by the time the clone is ready, is never
 * touched: a failed attempt removes only what it made, and throws if even that cannot be removed.
 */
export async function cloneTree(source: string, dest: string): Promise<boolean> {
  if (process.platform !== 'darwin' || lstatSync(dest, { throwIfNoEntry: false })) return false;
  const staged = `${dest}.cloning-${randomBytes(4).toString('hex')}`;
  const cloned = await new Promise<boolean>((resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', CLONE_TREE, source, staged], { timeout: 120_000 }, (err, stdout) => resolve(!err && stdout.trim() === '0'));
  });
  if (cloned && !lstatSync(dest, { throwIfNoEntry: false })) {
    try {
      await fs.rename(staged, dest);
      return true;
    } catch {
      /* Something took the name meanwhile; the staged clone is removed below. */
    }
  }
  await removeDirectory(staged);
  return false;
}

/** `whole` is the fast path, replaceable so the copy file by file can be tested where the fast path works. */
export async function cloneDirectory(source: string, dest: string, whole: typeof cloneTree = cloneTree): Promise<void> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  if (await whole(source, dest)) return;
  if (process.platform === 'darwin') {
    // libuv's forced reflink returns ENOSYS on macOS, even on APFS. cp -c uses clonefile and never falls back.
    // clonefile has also refused with EPERM for hours at a time on a volume where it otherwise works, while plain
    // reads of the same files succeeded; sharing the directory read-only then still gives the worker its dependencies.
    await new Promise<void>((resolve, reject) => {
      execFile('/bin/cp', ['-cR', '-P', source, dest], { env: { ...process.env, LC_ALL: 'C' } }, (err, _stdout, stderr) => {
        if (!err) resolve();
        else if (cloneRefused(stderr)) {
          reject(Object.assign(new Error(stderr.trim()), { code: 'ENOTSUP' }));
        } else reject(err);
      });
    });
  } else await fs.cp(source, dest, { recursive: true, force: false, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE_FORCE });
}

/** True when `file` is `root` or inside it, after resolving symlinks. */
export function isInside(root: string, file: string): boolean {
  const rel = path.relative(realpath(root), realpath(file, root));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * True when `file` is the tree's own `.git` (a directory, or a worktree's pointer file) or inside it. The bridge runs
 * git in a worker's tree itself, outside any sandbox, so a worker that could repoint or reconfigure the repository
 * would have its own commands run there (a clean filter, a textconv driver).
 */
export function isGitPath(root: string, file: string): boolean {
  const first = path.relative(realpath(root), realpath(file, root)).split(path.sep)[0];
  // Compared without case: on the usual macOS and Windows volumes `.GIT` is the same entry.
  return first.toLowerCase() === '.git';
}

/**
 * Resolves a path in the order the filesystem does: a symlink before a `..` that follows it. The part that does not
 * exist yet may be a file or directories still to be created, so there a `..` only takes back the name before it.
 */
export function realpath(target: string, base = process.cwd()): string {
  const { root } = path.parse(target);
  if (!root && base !== process.cwd()) return realpath(base + path.sep + target);
  const parts = target.slice(root.length).split(path.sep === '\\' ? /[\\/]/ : '/');
  let current = realpathSync.native(root ? path.resolve(base, root) : base);
  // Names below the last directory that exists.
  const missing: string[] = [];
  for (const [i, part] of parts.entries()) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!missing.pop()) current = path.dirname(current);
      continue;
    }
    if (missing.length) {
      missing.push(part);
      continue;
    }
    const next = current.endsWith(path.sep) ? current + part : current + path.sep + part;
    try {
      current = realpathSync.native(next);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      // A dangling link can still redirect a write that creates its target.
      if (code === 'ENOENT' && lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
        return realpath([readlinkSync(next), ...parts.slice(i + 1)].join(path.sep), current);
      }
      missing.push(part);
    }
  }
  return missing.length ? path.join(current, ...missing) : current;
}

/**
 * Commits whatever the worker left in its worktree. Workers cannot commit
 * themselves: the worktree's git metadata lives outside their sandbox.
 *
 * This is a transport commit the lead squashes or picks, so the user's
 * settings for their own commits must not make it fail: hooks are skipped,
 * signing (which can block on a passphrase prompt nobody sees) is off, and a
 * missing identity falls back to Crew's.
 */
export async function commitAll(wt: string, message: string, linked: string[] = []): Promise<string | null> {
  await git(wt, [...NO_HOOKS, 'add', '-A', ...await besides(wt, linked)]);
  const staged = await git(wt, [...NO_HOOKS, 'diff', '--cached', '--name-only', '-z']);
  if (!staged) return null;
  await git(wt, [...await commitSettings(wt), ...NO_HOOKS, 'commit', '--no-verify', '-m', message]);
  return git(wt, ['rev-parse', '--short', 'HEAD']);
}

async function commitSettings(wt: string): Promise<string[]> {
  const settings = ['-c', 'commit.gpgsign=false'];
  const name = await git(wt, ['config', 'user.name']).catch(() => '');
  const email = await git(wt, ['config', 'user.email']).catch(() => '');
  if (!name) settings.push('-c', 'user.name=Crew');
  if (!email) settings.push('-c', 'user.email=crew@localhost');
  return settings;
}

export async function commitChanges(wt: string, commit: string): Promise<{ files: string[]; stat: string }> {
  // As in changesSince: a moved file counts at both ends, so a round and the result agree.
  const names = await git(wt, ['show', '--format=', '--name-only', '--no-renames', '-z', commit]);
  const stat = await git(wt, ['show', '--format=', '--shortstat', '--no-renames', commit]);
  return { files: names.split('\0').filter(Boolean), stat };
}

/**
 * Merges `ref` of the repository into the branch checked out in `wt`, returning the commit and any conflicts.
 * A merge that does not apply cleanly is aborted, so the worktree is left as it was.
 */
export async function mergeInto(wt: string, repo: string, ref: string, linked: string[] = []): Promise<{ commit: string; conflicts: string[] }> {
  const commit = await git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (await dirtyCount(wt, linked)) throw new Error('The worktree has uncommitted changes, so nothing was merged into it.');
  try {
    await git(wt, [...await commitSettings(wt), ...NO_HOOKS, 'merge', '--no-edit', commit]);
  } catch (err) {
    const conflicts = (await git(wt, [...NO_HOOKS, 'diff', NO_SUBMODULES, '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
    await git(wt, ['merge', '--abort']).catch((abort) => {
      if (conflicts.length) throw abort;
    });
    if (conflicts.length) return { commit, conflicts };
    throw new Error(`Could not merge ${commit.slice(0, 8)} into the worker's branch: ${(err as Error).message}`);
  }
  return { commit, conflicts: [] };
}

/** Branch checked out in a working tree, or null when HEAD is detached. */
export async function currentBranch(wt: string): Promise<string | null> {
  return git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null);
}

/** The reverts made since `base`, oldest first, each with the commit it reverts. */
export async function revertsSince(wt: string, base: string): Promise<{ commit: string; reverts: string }[]> {
  const log = await git(wt, ['log', '--reverse', '--format=%H%x00%B%x01', `${base}..HEAD`]);
  return log.split('\x01').flatMap((entry) => {
    const [commit, body = ''] = entry.trim().split('\0');
    const reverted = /^This reverts commit ([0-9a-f]{7,40})\.?$/m.exec(body);
    return commit && reverted ? [{ commit, reverts: reverted[1] }] : [];
  });
}

/** Reverts are transport commits too; a conflict must leave the finished worker's tree untouched. */
export async function revertCommit(wt: string, commit: string, linked: string[] = []): Promise<string> {
  if (await dirtyCount(wt, linked)) throw new Error('The worktree has uncommitted changes; commit or remove them before changing a round.');
  try {
    await git(wt, [...await commitSettings(wt), ...NO_HOOKS, 'revert', '--no-edit', commit]);
  } catch (err) {
    const conflicts = (await git(wt, [...NO_HOOKS, 'diff', NO_SUBMODULES, '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
    // A preflight failure may not have opened a revert, so abort has nothing to do in that case.
    await git(wt, ['revert', '--abort']).catch(async (abort) => {
      if (await dirtyCount(wt, linked)) throw new Error(`${(err as Error).message}; could not abort the revert: ${abort.message}`);
    });
    throw new Error(`Could not revert ${commit}${conflicts.length ? `; conflicted files: ${conflicts.join(', ')}` : ''}: ${(err as Error).message}`);
  }
  return git(wt, ['rev-parse', '--short', 'HEAD']);
}

export async function changesSince(wt: string, base: string): Promise<{ files: string[]; stat: string }> {
  // A rename is a removal and an addition here: listed as one path, a file moved into the allowed targets would
  // hide that it was taken from outside them.
  const names = await git(wt, ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD']);
  const stat = await git(wt, ['diff', '--shortstat', '--no-renames', base, 'HEAD']);
  return { files: names.split('\0').filter(Boolean), stat };
}

/** Detach links (including Windows junctions) before Git can follow them during deletion. */
export async function detachLinks(dir: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const entry = await fs.lstat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (entry?.isSymbolicLink()) await fs.unlink(dir);
  else if (entry?.isDirectory()) {
    // Node 22's libuv reports reparse points as links. Also guard older directory-style junction reports.
    if (platform === 'win32' && path.resolve(await fs.realpath(dir)).toLowerCase() !== path.join(await fs.realpath(path.dirname(dir)), path.basename(dir)).toLowerCase()) {
      await fs.rmdir(dir);
      return;
    }
    for (const name of await fs.readdir(dir)) await detachLinks(path.join(dir, name), platform);
  }
}

/** Links must be detached before attributes or recursive removal can reach a shared target. */
export async function prepareRemoval(dir: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  await detachLinks(dir, platform);
  if (platform !== 'win32') return;
  const entry = await fs.lstat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (!entry || entry.isSymbolicLink()) return;
  // Sandbox SID denies do not apply to the daemon's user token; resetting ACLs would erase user policy.
  // libuv's _wchmod contract covers files; attrib explicitly supports directories.
  // Detaching links first makes bulk recursion safe without a process per directory.
  // attrib reports localized warnings for hidden/system files; only the removal result is authoritative.
  const clear = (recursive: boolean) => new Promise<void>((resolve) => {
    const args = ['-R', recursive ? path.join(dir, '*') : dir, ...(recursive ? ['/S'] : []), '/D', '/L'];
    execFile('attrib', args, { windowsHide: true }, () => resolve());
  });
  await clear(false);
  // An empty directory has nothing to recurse into, and attrib's "File not found" there is localized.
  if (entry.isDirectory() && (await fs.readdir(dir)).length) await clear(true);
}

/**
 * Removes what a finished removal left behind: an empty, plain directory inside Crew's worktree directory.
 * Never recursive and never through a link, so nothing a lock hides can be deleted by mistake.
 * Returns whether the directory is gone; a lock that is still held throws.
 */
export async function removeEmptyLeftover(dir: string, home: string): Promise<boolean> {
  const worktrees = path.join(home, 'worktrees');
  // Resolved, so a linked worktrees directory or a linked parent cannot lead the rmdir elsewhere.
  const real = realpath(dir);
  if (!isInside(worktrees, dir) || !isInside(realpath(home), realpath(worktrees)) || !isInside(realpath(worktrees), real)
      || real === realpath(worktrees)) {
    throw new Error(`Refusing to remove ${dir}: it is outside the Crew worktree directory.`);
  }
  const entry = await fs.lstat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (!entry) return true;
  if (!entry.isDirectory() || (await fs.readdir(dir)).length) return false;
  await fs.rmdir(dir);
  return true;
}

export async function removeDirectory(dir: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const deadline = Date.now() + 1_500;
  for (let attempt = 0; ; attempt++) {
    try {
      await prepareRemoval(dir, platform);
      await fs.rm(dir, { recursive: true, force: true, ...(platform === 'win32' ? { maxRetries: 5, retryDelay: 100 } : {}) });
      return;
    } catch (err) {
      // Include preparation failures and EACCES, which fs.rm's own retries omit.
      if (platform !== 'win32' || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes((err as NodeJS.ErrnoException).code ?? '') || attempt === 5) throw err;
      const wait = 100 * (attempt + 1);
      if (Date.now() + wait > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

export async function commonGitDir(root: string): Promise<string> {
  return path.resolve(root, await git(root, ['rev-parse', '--git-common-dir']));
}

export function requireAdminDir(common: string, admin: string): void {
  const parent = path.join(common, 'worktrees');
  if (realpath(admin) === realpath(parent) || !isInside(parent, admin) || !isInside(common, parent)) {
    throw new Error(`Refusing to prepare Git metadata outside ${parent}: ${admin}`);
  }
}

async function worktreeAdmin(root: string, wt: string, known?: string): Promise<string | null> {
  const common = await commonGitDir(root);
  if (existsSync(path.join(wt, '.git'))) {
    const admin = await git(wt, ['rev-parse', '--absolute-git-dir']);
    requireAdminDir(common, admin);
    return admin;
  }
  const parent = path.join(common, 'worktrees');
  if (!isInside(common, parent)) throw new Error(`Refusing to follow Git metadata outside ${common}: ${parent}`);
  for (const name of await fs.readdir(parent).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return [];
  })) {
    const admin = path.join(parent, name);
    requireAdminDir(common, admin);
    const target = await fs.readFile(path.join(admin, 'gitdir'), 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
      return '';
    });
    if (target && realpath(target.trim(), admin) === realpath(path.join(wt, '.git'))) return admin;
  }
  if (known) {
    requireAdminDir(common, known);
    if (existsSync(path.join(known, 'gitdir'))) throw new Error(`Refusing to prepare reused Git metadata at ${known}.`);
    return known;
  }
  return null;
}

export class WorktreeCleanupError extends Error {
  readonly leftovers: string[];

  constructor(error: unknown, cleanup: unknown, leftovers: string[]) {
    super(`${(error as Error).message}\nWindows cleanup failed: ${(cleanup as Error).message}`, { cause: error });
    this.leftovers = leftovers;
  }
}

async function worktreeLeftovers(root: string, wt: Worktree, admin: string | null): Promise<string[]> {
  const remains = (file: string) => {
    try { return Boolean(lstatSync(file, { throwIfNoEntry: false })); }
    catch { return true; }
  };
  const leftovers: string[] = [];
  if (remains(wt.path)) leftovers.push(`directory ${wt.path}`);
  if (admin && remains(admin)) leftovers.push(`Git admin directory ${admin}`);
  if (await git(root, ['branch', '--list', '--format=%(refname:short)', wt.branch]).catch(() => wt.branch)) leftovers.push(`branch ${wt.branch}`);
  return leftovers;
}

export async function removeWorktree(root: string, wt: Worktree, id: string, home: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const worktrees = path.join(home, 'worktrees');
  if (!new RegExp(`^${JOB_ID}$`).test(id) || wt.branch !== `crew-${id}`
      // A job created before worktrees moved into their slot has the slot itself as its worktree.
      || ![worktreePath(root, id, home), worktreeSlot(root, id, home)].some((known) => path.resolve(wt.path) === path.resolve(known))
      || !isInside(worktrees, wt.path) || !isInside(home, worktrees)) {
    throw new Error('Refusing to remove a worktree outside the Crew worktree directory.');
  }
  const entries = (await git(root, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0');
  const registered = entries.map((entry) => entry.split('\0')).find(
    ([dir]) => dir.startsWith('worktree ') && realpath(dir.slice(9)) === realpath(wt.path),
  );
  const dir = lstatSync(wt.path, { throwIfNoEntry: false });
  const admin = platform === 'win32' ? await worktreeAdmin(root, wt.path, wt.admin) : null;
  let removalError: unknown;
  if (registered) {
    if (dir && (!dir.isDirectory() || !lstatSync(path.join(wt.path, '.git'), { throwIfNoEntry: false })?.isFile())) {
      throw new Error(`Refusing to remove ${wt.path}: it is no longer a linked worktree.`);
    }
    if (!registered.includes(`branch refs/heads/${wt.branch}`)) {
      throw new Error(`Refusing to remove ${wt.path}: Git lists it under a different branch.`);
    }
    const locked = registered.some((line) => line === 'locked' || line.startsWith('locked '));
    // Leave a locked tree untouched so Git can report why it cannot be removed.
    if (!locked) {
      if (platform !== 'win32') for (const rel of wt.linked ?? []) {
        const link = path.resolve(wt.path, rel);
        if (!isInside(wt.path, path.dirname(link))) throw new Error(`Refusing to detach a link outside ${wt.path}.`);
        if ((await fs.lstat(link).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
          return null;
        }))?.isSymbolicLink()) await fs.unlink(link);
      }
    }
    try {
      if (platform === 'win32' && !locked) {
        if (admin) wt.admin = admin;
        await prepareRemoval(wt.path, platform);
        if (admin) await prepareRemoval(admin, platform);
      }
      await git(root, ['worktree', 'remove', '--force', wt.path]);
      if (platform === 'win32' && (existsSync(wt.path) || admin && existsSync(admin))) {
        throw new Error(`Git left worktree files or metadata at ${wt.path}${admin ? ` or ${admin}` : ''}.`);
      }
    } catch (err) {
      if (platform !== 'win32' || locked) throw err;
      removalError = err;
      try {
        await removeDirectory(wt.path, platform);
        // Windows may keep handles open on Git's metadata even after the directory is gone.
        for (let attempt = 0; ; attempt++) {
          try {
            if (admin) {
              requireAdminDir(await commonGitDir(root), admin);
              await removeDirectory(admin, platform);
            }
            const remaining = (await git(root, ['worktree', 'list', '--porcelain', '-z'])).split('\0');
            if (remaining.some((line) => line.startsWith('worktree ') && realpath(line.slice(9)) === realpath(wt.path))) {
              throw new Error(`Git still lists the removed worktree at ${wt.path}.`);
            }
            if (admin && existsSync(admin)) throw new Error(`Git metadata remains at ${admin}.`);
            break;
          } catch (err) {
            if (attempt === 5) throw err;
            await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
          }
        }
      } catch (cleanupError) {
        // Never delete a branch still checked out after partial deletion.
        const listed = await git(root, ['worktree', 'list', '--porcelain', '-z']).catch(() => null);
        if (listed !== null && !listed.split('\0').some((line) => line === `branch refs/heads/${wt.branch}`
            || line.startsWith('worktree ') && realpath(line.slice(9)) === realpath(wt.path))) {
          await git(root, ['branch', '-D', wt.branch]).catch(() => {});
        }
        throw new WorktreeCleanupError(err, cleanupError, await worktreeLeftovers(root, wt, admin));
      }
    }
  } else if (dir) {
    throw new Error(`Refusing to remove ${wt.path}: Git no longer lists it as a worktree.`);
  } else if (platform === 'win32' && admin && existsSync(admin)) {
    try {
      requireAdminDir(await commonGitDir(root), admin);
      await removeDirectory(admin, platform);
      if (existsSync(admin)) throw new Error(`Git metadata remains at ${admin}.`);
      const remaining = (await git(root, ['worktree', 'list', '--porcelain', '-z'])).split('\0');
      if (remaining.some((line) => line.startsWith('worktree ') && realpath(line.slice(9)) === realpath(wt.path))) {
        throw new Error(`Git still lists the removed worktree at ${wt.path}.`);
      }
    } catch (err) {
      throw new WorktreeCleanupError(err, err, await worktreeLeftovers(root, wt, admin));
    }
  }
  if (!existsSync(wt.path)) await removeEmptySlot(root, wt.path, id, home);
  try {
    if (await git(root, ['branch', '--list', '--format=%(refname:short)', wt.branch])) {
      await git(root, ['branch', '-D', wt.branch]);
    }
  } catch (err) {
    if (platform !== 'win32') throw err;
    throw new WorktreeCleanupError(removalError ?? err, removalError ? err : new Error(`Could not delete branch ${wt.branch}.`), await worktreeLeftovers(root, wt, admin));
  }
}

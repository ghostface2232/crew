import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { agentCommand, agentEnv } from '../config.ts';
import type { Config } from '../config.ts';
import { isGitPath, isInside } from '../git.ts';
import { isTerminal, noteLeadDecline } from '../jobs.ts';
import type { Adapter, Job, JobCtl, Probe } from '../jobs.ts';
import { killProcessTree } from '../rpc.ts';
import { clip, clipEnd } from '../text.ts';

export const CLAUDE_STREAM_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];

const IDLE_SHUTDOWN_MS = 10 * 60_000;
const CLOSE_GRACE_MS = 2_000;
const MODE_TIMEOUT_MS = 30_000;
export const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit'];
/**
 * Crew's worker MCP tools that only read or report. `browser` starts a process outside the worker's limits, so it asks
 * in the manual mode; the automatic mode judges it as it judges a command.
 */
const UNATTENDED_TOOLS = ['ask_lead', 'lead_answers', 'sessions', 'message', 'siblings', 'search', 'recent_changes', 'rate'].map((name) => `mcp__crew__${name}`);

export type ToolInput = Record<string, unknown>;
type Approval = { id: string; input: ToolInput; reason: string; grant?: { key: string; label: string } };
type Decision = { behavior: 'allow'; updatedInput: ToolInput } | { behavior: 'deny'; message: string };
type Usage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
};

export function toolPath(input: ToolInput, tool?: string): string | undefined {
  const file = tool === 'NotebookEdit' ? input.notebook_path
    : tool === 'Write' || tool === 'Edit' ? input.file_path : input.file_path ?? input.notebook_path;
  return typeof file === 'string' ? file : undefined;
}

function canEdit(ctl: JobCtl, file: string | undefined): boolean {
  const { cwd, sandbox } = ctl.job;
  // Claude Code's file tools take absolute paths. A relative one would be judged against the evidence directory here
  // but written in the job's folder, `.git` included.
  if (!file || !path.isAbsolute(file)) return false;
  // Every job keeps its screenshots in its evidence directory, as a Codex job may, read-only or not.
  // The bridge runs git in the worker's tree itself, so `.git` is never the worker's to change.
  try {
    return inEvidence(ctl, file)
      || (sandbox === 'workspace-write' && isInside(cwd, file) && !isGitPath(cwd, file));
  } catch { return false; }
}

function inEvidence(ctl: JobCtl, file: string): boolean {
  const { evidenceDir } = ctl.job;
  try {
    return Boolean(evidenceDir && isInside(evidenceDir, file));
  } catch { return false; }
}

/**
 * Claude Code's automatic mode decides most actions itself, as Codex's automatic reviewer does for a Codex worker.
 * No OS sandbox holds a read-only job to reading, so only the manual mode keeps its commands from writing; and a
 * retry of a refused action, sent back a second time, is the user's to answer request by request.
 */
function permissionMode(job: Job): 'auto' | 'default' {
  return job.sandbox === 'workspace-write' && !job.asksUser ? 'auto' : 'default';
}

function oneLine(text: string): string {
  return text.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

export function toolDetail(tool: string, input: ToolInput): string {
  const target = typeof input.command === 'string' ? input.command : toolPath(input, tool);
  return target ? `${tool}: ${oneLine(target)}` : tool;
}

export function commandGrantKey(tool: string, input: ToolInput, cwd: string): string | undefined {
  if (tool === 'Bash' && typeof input.command === 'string' && input.command.trim()) {
    return JSON.stringify([tool, input.command, input.cwd ?? cwd, ...(input.dangerouslyDisableSandbox ? ['unsandboxed'] : [])]);
  }
}

// Read from Claude Code 2.1.328's stream-json schema: `rate_limit_info.status` is allowed, allowed_warning or
// rejected, and a result's `api_error_status` is the HTTP status. Neither has been seen at a real limit.
function limitReached(message: any): boolean {
  return message.type === 'result' ? Number(message.api_error_status) === 429
    : message.rate_limit_info?.status === 'rejected';
}

function counted(ctl: JobCtl, usage: Usage, final: boolean): void {
  const before = ctl.job.tokenUse ?? { input: 0, cachedInput: 0, output: 0 };
  const cached = usage.cache_read_input_tokens ?? 0;
  const input = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + cached;
  const output = usage.output_tokens ?? 0;
  ctl.tokens((ctl.job.tokens ?? 0) + input + output, {
    input: before.input + input,
    cachedInput: before.cachedInput + cached,
    output: before.output + output,
  }, final);
}

/**
 * What a Claude Code session, and the desktop app or SDK host around it, sets for the processes it starts, which a
 * daemon that session started keeps (read from a desktop app session, Claude Code 2.1.331). Left in, a worker takes
 * itself for a child of that session or for an SDK host's: its socket, session id and effort, MCP tool names without
 * their prefix, an auth refresh Crew never answers. The user's own settings, such as CLAUDE_CODE_USE_BEDROCK, stay.
 */
const SESSION_VARS = new RegExp(`^(${[
  'AI_AGENT', 'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_PREVIEW_\\w+', 'CLAUDE_AGENT_SDK_\\w+', 'CLAUDE_CODE_SDK_\\w+',
  'CLAUDE_CODE_HOST_\\w+', 'CLAUDE_CODE_EMIT_\\w+', 'CLAUDE_CODE_MESSAGING_\\w+',
  ...['ENTRYPOINT', 'EXECPATH', 'SESSION_ID', 'CHILD_SESSION', 'SESSION_ATTENDED', 'CHILD_NOTES_DIR', 'LAUNCHED_BY_SESSION_IDS',
    'DESKTOP_APP_VERSION', 'ENABLE_SDK_FILE_CHECKPOINTING', 'ENABLE_ASK_USER_QUESTION_TOOL', 'DISABLE_TERMINAL_TITLE', 'SIMPLE',
    'DISABLE_CRON', 'TERMINAL_MCP_TOOLS', 'EAGER_FLUSH', 'STARTUP_FAILURE_RESULTS', 'REPORT_FINDINGS', 'ORGANIZATION_UUID',
    'ACCOUNT_UUID', 'USER_EMAIL'].map((name) => `CLAUDE_CODE_${name}`),
].join('|')})$`);

export function workerEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = agentEnv(process.platform, source);
  for (const key of Object.keys(env)) if (SESSION_VARS.test(key.toUpperCase())) delete env[key];
  return env;
}

function launchClaude(config: Config, ctl: JobCtl, resume?: string) {
  const env = workerEnv();
  const { cwd, sandbox, scratch, evidenceDir, instructions, model, effort, kind, difficulty } = ctl.job;
  const mcp = JSON.stringify({ mcpServers: { crew: { type: 'stdio', ...ctl.mcp } } });
  // A read-only job gets Write for its evidence directory alone (canEdit).
  const tools = ['Read', ...(sandbox === 'workspace-write' ? ['Edit'] : []), 'Write', 'Glob', 'Grep', 'Bash', 'WebFetch', 'WebSearch'];
  if (kind === 'delegate' && difficulty === 'hard') tools.push('Agent');
  const args = [...CLAUDE_STREAM_ARGS,
    '--permission-mode', permissionMode(ctl.job), '--permission-prompt-tool', 'stdio', '--restricted', '--tools',
    tools.join(','), '--strict-mcp-config'];
  // Restricted mode keeps the file tools to the working directories; the lead's attachments and the worker's
  // screenshots are in the evidence directory.
  if (evidenceDir) args.push('--add-dir', evidenceDir);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (resume) args.push('--resume', resume);
  let files: string | undefined;
  const cleanup = () => {
    if (!files) return;
    for (const name of ['mcp.json', 'instructions.txt']) rmSync(path.join(files, name), { force: true, maxRetries: 5 });
    rmdirSync(files);
    files = undefined;
  };
  try {
    // The MCP config carries the job's token, which a command line would show to every local process, so it always
    // goes in a file only the user can read. cmd.exe shims cannot take the newlines in role instructions either.
    if (scratch) mkdirSync(scratch, { recursive: true });
    files = mkdtempSync(path.join(scratch ?? os.tmpdir(), 'crew-claude-'));
    const mcpFile = path.join(files, 'mcp.json');
    writeFileSync(mcpFile, mcp, { mode: 0o600 });
    args.push('--mcp-config', mcpFile);
    const child = spawnClaude(config.claude.bin, args, cwd, env, instructions, files);
    return { child, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function spawnClaude(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, instructions: string, files: string): ChildProcessWithoutNullStreams {
  if (agentCommand(bin, [], env).shell) {
    const promptFile = path.join(files, 'instructions.txt');
    writeFileSync(promptFile, instructions, { mode: 0o600 });
    args.push('--append-system-prompt-file', promptFile);
  } else {
    args.push('--append-system-prompt', instructions);
  }
  const launch = agentCommand(bin, args, env);
  return spawn(launch.bin, launch.args ?? [], {
    cwd, env, shell: launch.shell, detached: process.platform !== 'win32',
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export const claudeControlResponse = (id: string, response: Decision) =>
  ({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });

/** Added to an answer the worker asked for: the turn that reads it comes after the report, so it has to supply a new one. */
const ANSWERED = 'This answers a question you asked. Finish any work that waited on it, within your task. Then give your whole final report again, updated: it replaces the one before.';

class Session {
  ctl: JobCtl;
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed = Promise.withResolvers<void>();
  readonly pending: Approval[] = [];
  readonly grants: Set<string>;
  /** This turn's tool calls by id, so a refusal, which names only the id, can say what was refused. */
  private readonly uses = new Map<string, { name: string; input: ToolInput }>();
  /** The mode this session was last asked for; unknown for a resumed session until it is set, since one may bring back the mode it was saved in. */
  private mode?: 'auto' | 'default';
  private modeRequest?: string;
  private modeTimeout?: NodeJS.Timeout;
  /** Claude Code left automatic mode for the manual one, as where the model or plan does not offer it. */
  private manualOnly = false;
  private modeRequests = 0;
  /**
   * Messages not yet written: one waits while a turn runs, or until Claude Code confirms the mode it is to be read in.
   * Claude Code may read several queued sends in one turn, and its result cannot say whether a message still in the
   * pipe was read, so each is written only once the turn before it has its result.
   */
  private queue: { text: string; peer: boolean }[] = [];
  private peerTurn = false;
  private taskReport = '';
  /** A message was written and its result has not come. */
  private open = false;
  /** Messages sent and not yet answered by a result, written or queued. */
  turns = 0;
  /**
   * Sub-agents Claude Code runs in the background, by task id. It ends a turn while one still works and, once it
   * reports, runs a turn of its own with a result of its own (Claude Code 2.1.346 and 2.1.349).
   */
  private agents = new Set<string>();
  /** The job waits for Claude Code's own turn after its background sub-agents, and that turn has not started yet. */
  held = false;
  stopping = false;
  private budgetInterrupt = false;
  private idle?: NodeJS.Timeout;
  private forceClose?: NodeJS.Timeout;
  private readonly cleanup: () => void;

  constructor(config: Config, ctl: JobCtl, grants: Set<string>, onClose: () => void, resume?: string) {
    this.ctl = ctl;
    this.grants = grants;
    if (!resume) this.mode = permissionMode(ctl.job);
    const { child, cleanup } = launchClaude(config, ctl, resume);
    this.child = child;
    this.cleanup = cleanup;
    let error = '';
    let stderr = '';
    readline.createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = clipEnd(stderr + chunk, 2000); });
    child.on('error', (err) => { error = err.message; });
    child.stdin.on('error', (err) => {
      // A dead child can close stdin before its last result reaches stdout.
      error ||= err.message;
    });
    child.on('close', (code, signal) => {
      clearTimeout(this.idle);
      clearTimeout(this.forceClose);
      clearTimeout(this.modeTimeout);
      const failed = !this.stopping && this.turns > 0;
      this.turns = 0;
      this.queue.length = 0;
      this.open = false;
      this.pending.length = 0;
      onClose();
      this.cleanLaunchFiles();
      this.closed.resolve();
      if (failed) {
        const detail = stderr.trim().split(/\r?\n/).pop() || error;
        this.ctl.fail(`Claude Code exited during a turn (${signal ?? code ?? 'launch failed'})${detail ? `: ${detail}` : ''}.`);
      }
    });
  }

  get alive(): boolean {
    return !this.stopping && this.running && this.child.stdin.writable;
  }

  /** Held for sub-agents that have all reported, so Claude Code's own turn should be under way. */
  get stalled(): boolean {
    return this.held && !this.agents.size;
  }

  get running(): boolean {
    return this.child.pid !== undefined && this.child.exitCode === null && this.child.signalCode === null;
  }

  send(ctl: JobCtl, text: string, peer = false): void {
    clearTimeout(this.idle);
    this.ctl = ctl;
    if (this.turns++ === 0) ctl.phase('working');
    this.queue.push({ text, peer });
    this.flush();
  }

  /** Writes the next message once no turn runs, switching the mode it is to be read in first. */
  private flush(): void {
    if (this.open || this.modeRequest || !this.queue.length || !this.alive) return;
    // A session outlives its turns, so a turn that needs another mode switches it before the message is read.
    const mode = permissionMode(this.ctl.job);
    if (mode !== this.mode) {
      this.mode = mode;
      this.modeRequest = `crew-mode-${++this.modeRequests}`;
      this.modeTimeout = setTimeout(() => this.fail(`Claude Code did not confirm the switch to ${mode} permissions.`, false, true), MODE_TIMEOUT_MS).unref();
      this.write({ type: 'control_request', request_id: this.modeRequest, request: { subtype: 'set_permission_mode', mode } });
      return;
    }
    this.open = true;
    const next = this.queue.shift()!;
    this.peerTurn = next.peer;
    this.write({ type: 'user', message: { role: 'user', content: next.text } });
  }

  stop(mode: 'graceful' | 'cancel' | 'budget' | 'shutdown' = 'graceful'): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      this.budgetInterrupt = mode === 'budget';
      clearTimeout(this.idle);
      clearTimeout(this.modeTimeout);
      this.pending.length = 0;
      if (mode !== 'cancel' && mode !== 'budget') this.child.stdin.end();
      if (mode === 'graceful') {
        this.forceClose = setTimeout(() => killProcessTree(this.child), CLOSE_GRACE_MS).unref();
      }
    }
    if (mode !== 'graceful') {
      clearTimeout(this.forceClose);
      killProcessTree(this.child, mode === 'shutdown');
    }
    if (mode === 'shutdown') this.cleanLaunchFiles();
    return this.closed.promise;
  }

  private cleanLaunchFiles(): void {
    try { this.cleanup(); }
    catch (err) { this.ctl.note(`Claude Code's temporary launch files could not be removed: ${(err as Error).message}`); }
  }

  answer(approve: boolean, message?: string, opts?: { forJob?: boolean; by?: 'lead' }): void {
    const request = this.pending[0];
    if (!this.alive || !request) throw new Error('The request this job was waiting on is no longer pending.');
    if (opts?.forJob && (!approve || !request.grant)) {
      throw new Error('This request cannot be allowed for the whole job. Approve or deny it.');
    }
    const ctl = this.ctl;
    this.pending.shift();
    if (approve) this.allow(request);
    else {
      const reason = message?.trim() || 'The user declined this action.';
      this.respond(request.id, { behavior: 'deny', message: reason });
      if (opts?.by === 'lead') noteLeadDecline(ctl, request.reason, reason);
      else ctl.note(`The user declined an action: ${request.reason}\nReason: ${reason}`, { declined: true });
    }
    if (opts?.forJob && request.grant) {
      const { key, label } = request.grant;
      this.grants.add(key);
      ctl.progress(`allowed for this job: ${label}`);
      for (let i = this.pending.length - 1; i >= 0; i--) {
        if (this.pending[i].grant?.key === key) this.allow(this.pending.splice(i, 1)[0]);
      }
    }
    if (this.pending.length) this.waiting();
    else ctl.resumed();
  }

  private write(message: unknown): void {
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private respond(id: string, response: Decision): void {
    this.write(claudeControlResponse(id, response));
  }

  private allow({ id, input }: Approval): void {
    this.respond(id, { behavior: 'allow', updatedInput: input });
  }

  private waiting(): void {
    const { reason, grant } = this.pending[0];
    this.ctl.waiting('approval', reason, grant?.label);
  }

  private permission(id: string, request: any): void {
    const ctl = this.ctl;
    const tool = request.tool_name;
    const input: ToolInput = request.input ?? {};
    const reason = toolDetail(tool, input);
    const approval = { id, input, reason };
    if (UNATTENDED_TOOLS.includes(tool)) return this.allow(approval);
    if (EDIT_TOOLS.includes(tool)) {
      if (canEdit(ctl, toolPath(input, tool))) return this.allow(approval);
      const message = ctl.job.sandbox === 'read-only' ? 'This job is read-only.' : 'Edit paths must be inside the job workspace.';
      this.respond(id, { behavior: 'deny', message });
      ctl.note(`The bridge refused ${reason}. ${message}`);
      return;
    }
    const key = commandGrantKey(tool, input, ctl.job.cwd);
    if (key && this.grants.has(key)) return this.allow(approval);
    this.pending.push({ ...approval, grant: key ? { key, label: oneLine(input.command as string) } : undefined });
    if (this.pending.length === 1) this.waiting();
  }

  private onLine(line: string): void {
    if ((this.stopping && !this.budgetInterrupt) || !this.turns) return;
    let message: any;
    try { message = JSON.parse(line); }
    catch { return; }
    if (!message || typeof message.type !== 'string') return;
    if (this.stopping && (message.type !== 'result' || message.subtype !== 'success' || message.is_error || this.turns !== 1)) return;
    const ctl = this.ctl;
    ctl.activity();
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') {
          // Claude Code has started the turn the job was held for.
          this.held = false;
          if (typeof message.session_id === 'string') ctl.session(message.session_id);
          ctl.model(message.model, message.effort ?? ctl.job.effort);
          const actual = message.permissionMode;
          if (typeof actual === 'string' && actual !== this.mode) {
            // The manual mode only asks more than the automatic one; any other mismatch could ask less than intended.
            if (this.mode === 'auto' && actual === 'default') this.fellBack();
            else this.fail(`Claude Code started the turn in ${actual} permissions, not ${this.mode}.`, false, true);
          }
        } else if (message.subtype === 'background_tasks_changed' && Array.isArray(message.tasks)) {
          // Background shell commands are left out: a server the worker started would hold the job forever.
          this.agents = new Set(message.tasks.filter((task: any) => typeof task?.task_id === 'string' && /agent/.test(String(task.task_type)))
            .map((task: any) => task.task_id));
        } else if (message.subtype === 'task_notification' && typeof message.task_id === 'string') {
          this.agents.delete(message.task_id);
        } else if (message.subtype === 'permission_denied') {
          const use = typeof message.tool_use_id === 'string' ? this.uses.get(message.tool_use_id) : undefined;
          const tool = typeof message.tool_name === 'string' ? message.tool_name : use?.name ?? 'an action';
          const input: ToolInput = use?.input ?? message.input ?? {};
          const reason = typeof message.decision_reason === 'string' ? message.decision_reason.trim() : '';
          // Only the automatic mode's classifier judges an action the lead can send back with the user's approval;
          // the others, such as `--restricted` keeping a file tool inside the job, are the job's limits.
          if (message.decision_reason_type === 'classifier') {
            ctl.refused(toolDetail(tool, input), reason || 'no reason given');
          } else {
            const target = typeof message.blocked_path === 'string' ? message.blocked_path : toolPath(input, tool);
            ctl.note(`Claude Code refused ${tool}${target ? `: ${oneLine(target)}` : ''}${reason ? ` (${reason})` : ''}.`);
          }
        }
        break;
      case 'assistant':
        if (!Array.isArray(message.message?.content)) break;
        for (const block of message.message.content) {
          if (block?.type === 'tool_use' && typeof block.name === 'string') {
            const input = block.input ?? {};
            if (typeof block.id === 'string') this.uses.set(block.id, { name: block.name, input });
            ctl.progress(toolDetail(block.name, input));
            const file = toolPath(input, block.name);
            // A screenshot saved in the evidence directory is no change to the job's files.
            if (EDIT_TOOLS.includes(block.name) && file && canEdit(ctl, file) && !inEvidence(ctl, file)) ctl.touched(file);
          } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            ctl.phase('writing response');
            ctl.progress(clip(block.text.trim().split(/\r?\n/, 1)[0], 120));
          } else if (block?.type === 'thinking') ctl.phase('thinking');
        }
        break;
      case 'control_request':
        if (typeof message.request_id === 'string' && message.request?.subtype === 'can_use_tool' && typeof message.request.tool_name === 'string') {
          this.permission(message.request_id, message.request);
        }
        break;
      case 'control_response':
        if (!this.modeRequest || message.response?.request_id !== this.modeRequest) break;
        this.modeRequest = undefined;
        clearTimeout(this.modeTimeout);
        if (message.response.subtype === 'success' || this.mode === 'auto') {
          if (message.response.subtype !== 'success') this.fellBack();
          this.flush();
        } else {
          // Left in the old mode, the turn would decide what the user was to be asked about, so it is never sent.
          this.queue.length = 0;
          this.fail(`Claude Code could not switch to ${this.mode} permissions: ${message.response.error ?? 'no reason given'}.`, false, true);
        }
        break;
      case 'control_cancel_request': {
        const index = this.pending.findIndex((request) => request.id === message.request_id);
        if (index < 0) break;
        this.pending.splice(index, 1);
        if (index === 0) {
          if (this.pending.length) this.waiting();
          else ctl.resumed();
        }
        break;
      }
      case 'rate_limit_event':
        if (limitReached(message)) this.fail('Claude Code reached its rate limit.', true);
        break;
      case 'result':
        if (typeof message.session_id === 'string' && message.session_id !== ctl.job.sessionId) ctl.session(message.session_id);
        const hold = this.agents.size > 0 && !this.stopping && !message.is_error && message.subtype === 'success';
        // A held job runs on, so its usage so far is not the final count and its budget is still checked.
        if (message.usage) counted(ctl, message.usage, (this.turns === 1 && !hold) || message.is_error || message.subtype !== 'success');
        this.held = false;
        // A request still open when its turn ends is stale; it is denied rather than left without an answer. One a
        // background sub-agent made is still live while the job waits for it.
        if (this.pending.length && !hold) {
          for (const request of this.pending.splice(0)) this.respond(request.id, { behavior: 'deny', message: 'The turn ended before this was answered.' });
          ctl.resumed();
        }
        this.open = false;
        // What the worker tells a peer belongs to their conversation. Task and lead turns, and those that read an answer
        // the worker asked for, supply the job report.
        if (!this.peerTurn) this.taskReport = message.result ?? '';
        this.turns = Math.max(0, this.turns - 1);
        if (!this.turns) this.uses.clear();
        if (message.is_error || message.subtype !== 'success') {
          const errors = Array.isArray(message.errors) ? message.errors.join('\n') : '';
          const detail = message.result || errors || `Claude Code ended with ${message.subtype ?? 'an error'}.`;
          this.fail(detail, limitReached(message));
        } else if (hold) {
          // The job is not done while a sub-agent may still edit it. Claude Code's own next turn answers for the task.
          this.turns++;
          this.open = true;
          this.held = true;
          ctl.phase(`waiting for ${this.agents.size} sub-agent(s) to finish`);
        } else if (!this.turns) {
          if (!this.stopping) this.idle = setTimeout(() => void this.stop(), IDLE_SHUTDOWN_MS).unref();
          ctl.done(this.taskReport);
        } else this.flush();
        break;
    }
  }

  private fellBack(): void {
    if (this.manualOnly) return;
    this.manualOnly = true;
    this.ctl.note('Claude Code runs this job in its manual permission mode, as automatic mode is not available to it (for this model or plan). Actions it would have judged itself go to the user.');
  }

  /** `now` stops the process at once, for a turn that must not go on running. */
  private fail(message: string, limit: boolean, now = false): void {
    // A sub-agent left running would go on editing a job that has ended.
    if (this.turns || this.agents.size) void this.stop(now || this.agents.size ? 'cancel' : 'graceful');
    else this.idle = setTimeout(() => void this.stop(), IDLE_SHUTDOWN_MS).unref();
    this.turns = 0;
    this.queue.length = 0;
    this.ctl.fail(message, limit ? { limit: true } : undefined);
  }
}

export function claudeAdapter(config: Config): Adapter {
  const sessions = new Map<string, Session>();
  const grants = new Map<string, Set<string>>();
  const cancelling = new Set<string>();
  let shuttingDown = false;

  async function send(ctl: JobCtl, message: string, resume?: string): Promise<void> {
    const { id, turns } = ctl.job;
    let session = sessions.get(id);
    while (session && !session.alive) {
      await session.closed.promise;
      session = sessions.get(id);
    }
    if (shuttingDown) throw new Error('The Claude Code adapter is shutting down.');
    if (cancelling.has(id) || isTerminal(ctl.job) || ctl.job.turns !== turns) return;
    if (!session) {
      let jobGrants = grants.get(id);
      if (!jobGrants) grants.set(id, jobGrants = new Set());
      session = new Session(config, ctl, jobGrants, () => sessions.delete(id), resume);
      sessions.set(id, session);
      ctl.capabilities({
        filesystem: ctl.job.sandbox === 'workspace-write' ? 'file edits inside the workspace; commands as automatic mode judges them' : 'read-only edits policy',
        network: 'agent-managed', plugins: [],
      });
    }
    session.send(ctl, message);
  }

  return {
    start: (ctl) => send(ctl, ctl.job.prompt),
    async reply(ctl, message, activeOnly, answer) {
      if (activeOnly) {
        const session = sessions.get(ctl.job.id);
        if (!session?.alive || !session.turns) throw new Error('Claude has no running turn.');
        return session.send(ctl, answer ? `${message}\n\n${ANSWERED}` : message, !answer);
      }
      if (!sessions.get(ctl.job.id)?.alive && !ctl.job.sessionId) throw new Error('The job has no Claude Code session to resume.');
      await send(ctl, message, ctl.job.sessionId ?? undefined);
    },
    async answer(ctl, approve, message, opts) {
      const session = sessions.get(ctl.job.id);
      if (!session) throw new Error('The request this job was waiting on is no longer pending.');
      session.answer(approve, message, opts);
    },
    async cancel(ctl, reason) {
      const { id } = ctl.job;
      cancelling.add(id);
      try {
        await sessions.get(id)?.stop(reason ?? 'cancel');
        ctl.cancelled();
      } finally {
        cancelling.delete(id);
      }
    },
    async release(ctl) {
      await sessions.get(ctl.job.id)?.stop();
    },
    async probe(ctl): Promise<Probe> {
      const session = sessions.get(ctl.job.id);
      if (!session?.running) return { verdict: 'ended', detail: 'The Claude Code process is gone.' };
      // Claude Code may not start the turn its sub-agents' reports should bring, and the lead is to hear of that.
      if (session.alive && session.stalled) return { verdict: 'unknown', detail: "Claude Code's background sub-agents have reported, but no turn of its own reported back." };
      if (session.alive && session.turns) return { verdict: 'working', detail: 'Claude Code has an open turn.' };
      return { verdict: 'unknown', detail: 'Claude Code is running without an open turn.' };
    },
    shutdown() {
      shuttingDown = true;
      for (const session of sessions.values()) void session.stop('shutdown');
      grants.clear();
    },
  };
}

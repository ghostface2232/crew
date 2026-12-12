import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { tokenFile } from '../auth.ts';
import type { AppLead, Approver, HostTurn, LeadHost, LeadInput, LeadTurn } from '../leads.ts';
import { PLUGIN_ROOT } from '../config.ts';
import { isInside, realpath, repoRoot } from '../git.ts';
import { killProcessTree } from '../rpc.ts';
import { clipEnd } from '../text.ts';
import { CLAUDE_STREAM_ARGS, claudeControlResponse, commandGrantKey, EDIT_TOOLS, spawnClaude, toolDetail, toolPath, workerEnv } from './claude.ts';
import type { ToolInput } from './claude.ts';
import { leadPrompt } from './lead-prompt.ts';

interface Output {
  ctl: LeadTurn;
  text: boolean;
}
interface RequestedTurn extends Output {
  result: PromiseWithResolvers<void>;
  /** Claude has started reading it. */
  began?: true;
}
interface BackgroundTurn extends Output {
  host: HostTurn;
  done: PromiseWithResolvers<void>;
}
interface Process {
  child: ChildProcessWithoutNullStreams;
  closed: PromiseWithResolvers<void>;
  ready: PromiseWithResolvers<void>;
  files: string;
  modeTimer?: NodeJS.Timeout;
  idle?: NodeJS.Timeout;
  validated: boolean;
  closing: boolean;
  model?: string;
  effort?: string;
  unexpected?: string;
  agents: Set<string>;
  requested?: RequestedTurn;
  background?: BackgroundTurn;
  output?: Output;
  taskNotified?: true;
  beginHostTurn: () => HostTurn | undefined;
  approver: Approver;
  approvals: Map<string, AbortController>;
  confirmSession: () => void;
}

const CREW_TOOL = /^mcp__(?:plugin_crew_)?crew__/;

/** Files that give Claude Code permissions, hooks, or servers of its own: a lead that could write them would stop asking. */
const OWN_RULES = /[\\/](?:\.claude[\\/]settings[^\\/]*\.json|\.mcp\.json)$/i;

/** Whether a write to this file could change permissions or a repository, the project's own or one nested in it. */
function guarded(checkout: string, file: string): boolean {
  const real = realpath(file);
  // Claude Code reads its rules by name, so a link with that name counts as well as what it points to.
  return [path.resolve(file), real].some((name) => OWN_RULES.test(name))
    || path.relative(realpath(checkout), real).split(path.sep).some((part) => part.toLowerCase() === '.git');
}

/** What the user approves, whole: a shell command as it would run, or every argument the tool is given. */
function exactly(tool: string, { command, ...input }: ToolInput): string {
  const shell = (tool === 'Bash' || tool === 'PowerShell') && typeof command === 'string';
  // What a shell command says about itself is not what it does.
  const rest = Object.entries(shell ? { ...input, description: undefined, timeout: undefined, run_in_background: undefined } : { command, ...input })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      return `${key}:${text.includes('\n') ? '\n' : ' '}${text}`;
    });
  return [...(shell ? [command] : []), ...rest].join('\n');
}

export class ClaudeAppLead implements LeadHost {
  private lead: AppLead;
  private bin: string;
  private home: string;
  private port: number;
  private process?: Process;
  private checkout?: string;
  private closing = false;

  constructor(lead: AppLead, bin: string, home: string, port: number) {
    this.lead = lead;
    this.bin = bin;
    this.home = home;
    this.port = port;
  }

  async open(known: string | null, reserve: (session: string, ready?: true) => void, sessionReady: boolean, beginHostTurn: () => HostTurn | undefined, approver: Approver): Promise<void> {
    const current = this.process;
    if (current) {
      if (!current.closing && current.child.exitCode === null && current.child.signalCode === null && current.child.stdin.writable) {
        clearTimeout(current.idle);
        return current.ready.promise;
      }
      await current.closed.promise;
    }
    this.checkout ??= (await repoRoot(this.lead.project)) ?? this.lead.project;
    if (this.closing) throw new Error('The Claude Code connection is closing.');
    const session = known ?? randomUUID();
    const file = tokenFile(this.home).replaceAll('\\', '/');
    // Claude Code matches rules against Windows paths in their POSIX form, C:\\Users as /c/Users.
    const secret = `/${file.replace(/^([a-z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`)}`;
    const files = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-claude-lead-'));
    let child: ChildProcessWithoutNullStreams;
    try {
      const settings = path.join(files, 'settings.json');
      fs.writeFileSync(settings, JSON.stringify({ permissions: { deny: ['Read', 'Edit', 'Write', 'NotebookEdit'].map((tool) => `${tool}(${secret})`) } }), { mode: 0o600 });
      const args = [...CLAUDE_STREAM_ARGS, '--permission-mode', 'default', '--permission-prompt-tool', 'stdio',
        '--disallowedTools', 'AskUserQuestion,EnterPlanMode,ExitPlanMode', '--settings', settings,
        sessionReady ? '--resume' : '--session-id', session];
      if (this.lead.model) args.push('--model', this.lead.model);
      if (this.lead.effort) args.push('--effort', this.lead.effort);
      reserve(session);
      const env = { ...workerEnv(), CREW_HOME: this.home, CREW_PORT: String(this.port), CREW_APP_LEAD: '1' };
      child = spawnClaude(this.bin, args, this.lead.project, env, leadPrompt(this.home, this.lead.root), files);
    } catch (err) {
      fs.rmSync(files, { recursive: true, force: true });
      throw err;
    }
    const proc: Process = { child, files, validated: false, closing: false, ready: Promise.withResolvers(), closed: Promise.withResolvers(),
      agents: new Set(), approvals: new Map(), beginHostTurn, approver, confirmSession: () => { if (!sessionReady) reserve(session, true); } };
    this.process = proc;
    let stderr = '';
    readline.createInterface({ input: child.stdout }).on('line', (line) => this.line(proc, line));
    child.stderr.on('data', (chunk) => { stderr = clipEnd(stderr + String(chunk), 2000); });
    child.stdin.on('error', () => {});
    child.on('error', (err) => { proc.unexpected = err.message; });
    child.on('close', (code, signal) => {
      if (this.process === proc) this.process = undefined;
      clearTimeout(proc.idle);
      clearTimeout(proc.modeTimer);
      const detail = proc.unexpected || stderr.trim().split(/\r?\n/).pop();
      const error = new Error(`Claude Code exited (${signal ?? code ?? 'launch failed'})${detail ? `: ${detail}` : ''}.`);
      proc.ready.reject(error);
      this.endTurns(proc, error);
      for (const control of proc.approvals.values()) control.abort();
      try { fs.rmSync(files, { recursive: true, force: true, maxRetries: 5 }); }
      finally { proc.closed.resolve(); }
    });
    proc.modeTimer = setTimeout(() => this.rejectMode(proc, 'Claude Code did not confirm default permissions.'), 30_000).unref();
    this.write(proc, { type: 'control_request', request_id: 'crew-init', request: { subtype: 'initialize', hooks: {} } });
    return proc.ready.promise;
  }

  async turn(input: LeadInput, ctl: LeadTurn): Promise<void> {
    const proc = this.process;
    if (!proc) throw new Error('Claude Code is no longer running.');
    while (proc.background) await proc.background.done.promise;
    if (proc !== this.process || proc.closing || ctl.signal.aborted) throw new Error('Claude Code is no longer running this turn.');
    const result = Promise.withResolvers<void>();
    proc.requested = { ctl, result, text: false };
    proc.output = proc.requested;
    const content = [
      ...(input.text ? [{ type: 'text', text: input.text }] : []),
      ...(input.images ?? []).map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.type, data: image.data } })),
    ];
    this.write(proc, { type: 'user', message: { role: 'user', content } });
    return result.promise;
  }

  async close(shutdown = false): Promise<void> {
    this.closing = true;
    await this.closeProcess(shutdown);
  }

  get busy(): boolean {
    return Boolean(this.process?.agents.size);
  }

  private async closeProcess(shutdown = false): Promise<void> {
    const proc = this.process;
    if (!proc) return;
    clearTimeout(proc.idle);
    clearTimeout(proc.modeTimer);
    proc.closing = true;
    if (shutdown) {
      killProcessTree(proc.child, true);
      fs.rmSync(proc.files, { recursive: true, force: true, maxRetries: 5 });
      return;
    }
    if (proc.requested || proc.background) this.write(proc, { type: 'control_request', request_id: 'crew-interrupt', request: { subtype: 'interrupt' } });
    proc.child.stdin.end();
    const timer = setTimeout(() => {
      killProcessTree(proc.child);
      // A command that outlives Claude can hold its output open, and the close would wait for it.
      proc.child.stdout.destroy();
      proc.child.stderr.destroy();
    }, 2000);
    try { await proc.closed.promise; }
    finally { clearTimeout(timer); }
  }

  private write(proc: Process, message: unknown): void {
    if (proc.child.stdin.writable) proc.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private rejectMode(proc: Process, reason: string): void {
    proc.unexpected = reason;
    proc.closing = true;
    clearTimeout(proc.modeTimer);
    const error = new Error(reason);
    proc.ready.reject(error);
    this.endTurns(proc, error);
    killProcessTree(proc.child);
  }

  private idle(proc: Process): void {
    if (proc !== this.process || proc.closing || proc.requested || proc.background || proc.agents.size) return;
    clearTimeout(proc.idle);
    proc.idle = setTimeout(() => void this.closeProcess(), 10 * 60_000).unref();
  }

  private line(proc: Process, line: string): void {
    let message: any;
    try { message = JSON.parse(line); }
    catch { return; }
    if (proc !== this.process || proc.closing || !message) return;
    const run = proc.output;
    const ctl = run?.ctl;
    if (message.type === 'control_response') {
      const response = message.response;
      if (response?.request_id === 'crew-init' && response.subtype === 'success') {
        this.write(proc, { type: 'control_request', request_id: 'crew-mode', request: { subtype: 'set_permission_mode', mode: 'default' } });
      } else if (response?.request_id === 'crew-mode' && response.subtype === 'success' && response.response?.mode === 'default') {
        clearTimeout(proc.modeTimer);
        proc.ready.resolve();
      } else if (response?.request_id === 'crew-mode' || response?.request_id === 'crew-init') {
        this.rejectMode(proc, 'Claude Code did not accept default permissions.');
      }
    } else if (message.type === 'system' && message.subtype === 'init') {
      if (message.session_id === this.lead.session) proc.confirmSession();
      if (message.permissionMode !== 'default' || (message.session_id && message.session_id !== this.lead.session)) {
        this.rejectMode(proc, `Claude Code reported unexpected permissions or session (${message.permissionMode ?? 'unknown mode'}).`);
        return;
      }
      const background = !proc.background && (proc.taskNotified || (proc.validated && !proc.requested));
      proc.validated = true;
      proc.model = typeof message.model === 'string' ? message.model : undefined;
      proc.effort = typeof message.effort === 'string' ? message.effort : undefined;
      clearTimeout(proc.modeTimer);
      proc.ready.resolve();
      if (background) {
        delete proc.taskNotified;
        const host = proc.beginHostTurn();
        if (host) {
          clearTimeout(proc.idle);
          proc.background = { ctl: host.ctl, host, done: Promise.withResolvers<void>(), text: false };
          proc.output = proc.background;
        }
      } else if (proc.requested) {
        proc.requested.began = true;
        proc.output = proc.requested;
      }
      proc.output?.ctl.model(proc.model, proc.effort);
      proc.output?.ctl.started();
    } else if (message.type === 'system' && message.subtype === 'task_started' && message.task_id) {
      proc.agents.add(message.task_id);
      clearTimeout(proc.idle);
    } else if (message.type === 'system' && message.subtype === 'task_notification') {
      proc.agents.delete(message.task_id);
      // Any command that runs a few seconds reports here too, and a running turn takes the notice in itself. Only one that
      // finds Claude between turns opens a turn.
      if (!proc.requested?.began && !proc.background) proc.taskNotified = true;
      this.idle(proc);
    } else if (message.type === 'control_request' && typeof message.request_id === 'string') {
      void this.permission(proc, message.request_id, message.request, ctl).catch((err) => {
        ctl?.note(`Claude approval failed: ${(err as Error).message}`);
        this.write(proc, claudeControlResponse(message.request_id, { behavior: 'deny', message: 'Crew could not record the approval.' }));
      });
    } else if (message.type === 'control_cancel_request') {
      proc.approvals.get(message.request_id)?.abort();
    } else if (run && ctl && message.type === 'assistant' && proc.validated && !message.parent_tool_use_id) {
      for (const block of message.message?.content ?? []) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          run.text = true;
          ctl.message(block.text);
        } else if (block.type === 'tool_use' && typeof block.name === 'string') ctl.phase(CREW_TOOL.test(block.name) ? `Using crew.${block.name.replace(CREW_TOOL, '')}` : toolDetail(block.name, block.input ?? {}));
        else if (block.type === 'thinking') ctl.phase('Thinking');
      }
    } else if (message.type === 'result') {
      // Claude can open a task-notification turn just before our input reaches it.
      // A result without that origin belongs to the input we sent, even if both turns are open.
      const background = message.origin?.kind === 'task-notification';
      // With none of ours open it ends whatever Claude opened, for a scheduled wake-up as for a notification.
      const own = background ? undefined : proc.requested;
      const finished = own ?? proc.background;
      if (!finished) return;
      const error = message.is_error || message.subtype !== 'success' || !proc.validated
        ? new Error(message.result || message.errors?.join('\n') || 'Claude Code did not complete the turn in default permissions.')
        : undefined;
      // Claude runs one turn at a time, so a background turn still open when ours ends was ours all along.
      const mistaken = own && proc.background;
      if (!error && !finished.text && !mistaken?.text && typeof message.result === 'string') finished.ctl.message(message.result);
      if (!own) this.endBackground(proc, error);
      else {
        proc.requested = undefined;
        this.endBackground(proc);
        proc.output = undefined;
        if (proc.validated) own.ctl.started();
        if (error) own.result.reject(error);
        else own.result.resolve();
      }
      this.idle(proc);
    }
  }

  private endBackground(proc: Process, error?: Error): void {
    const background = proc.background;
    if (!background) return;
    proc.background = undefined;
    if (proc.output === background) proc.output = proc.requested;
    background.done.resolve();
    background.host.end(error);
  }

  private endTurns(proc: Process, error: Error): void {
    proc.requested?.result.reject(error);
    proc.requested = undefined;
    this.endBackground(proc, error);
  }

  private async permission(proc: Process, id: string, request: any, ctl?: LeadTurn): Promise<void> {
    const deny = (message: string) => this.write(proc, claudeControlResponse(id, { behavior: 'deny', message }));
    if (request?.subtype !== 'can_use_tool' || typeof request.tool_name !== 'string') {
      ctl?.note(`Crew declined an unsupported Claude Code request: ${request?.subtype ?? 'unknown'}.`);
      this.write(proc, { type: 'control_response', response: { subtype: 'error', request_id: id, error: 'Unsupported request.' } });
      return;
    }
    if (!proc.validated || proc.approver.signal.aborted) return deny('The user stopped this conversation.');
    const tool = request.tool_name;
    const input: ToolInput = request.input ?? {};
    const allow = () => this.write(proc, claudeControlResponse(id, { behavior: 'allow', updatedInput: input }));
    const file = toolPath(input, tool);
    if (file) {
      try {
        if (isInside(tokenFile(this.home), path.resolve(this.lead.project, file))) return deny('Crew credentials are private.');
        if (EDIT_TOOLS.includes(tool) && path.isAbsolute(file) && isInside(this.checkout!, file) && !guarded(this.checkout!, file)) return allow();
        // Its instructions name Crew's own skill files, which lie outside the project.
        if (tool === 'Read' && path.isAbsolute(file) && isInside(PLUGIN_ROOT, file)) return allow();
      } catch { /* A path that cannot be checked needs approval. */ }
    }
    if (['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'].includes(tool)) return deny('Ask in a message and end the turn.');
    if (CREW_TOOL.test(tool)) return allow();
    const control = new AbortController();
    proc.approvals.set(id, control);
    try {
      const answer = await proc.approver.approve({ tool, detail: exactly(tool, input), reason: typeof request.decision_reason === 'string' ? request.decision_reason : undefined,
        key: commandGrantKey(tool, input, this.lead.project) }, control.signal);
      if (control.signal.aborted) return;
      if (answer.approved) allow();
      else deny(answer.message || (proc.approver.signal.aborted ? 'The user stopped this conversation.' : 'The user declined this action.'));
    } finally {
      proc.approvals.delete(id);
    }
  }
}

import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { tokenFile } from '../auth.ts';
import { agentCommand, nodeEnv, VERSION } from '../config.ts';
import { WORKER_ENV } from '../codex-plugin.ts';
import { git, repoRoot } from '../git.ts';
import type { AppLead, LeadHost, LeadInput, LeadTurn } from '../leads.ts';
import { RPC_TIMEOUT_MS, RpcError, RpcPeer } from '../rpc.ts';
import { workerEnv } from './claude.ts';
import { commandApproval, detail, errorMessage, fileList, inputText, permissionResponse, permissionText, textInput, THREAD_TIMEOUT_MS, toolRequest } from './codex.ts';
import type { ItemDetails } from './codex.ts';
import { leadPrompt } from './lead-prompt.ts';

const wireInput = ({ text, images }: LeadInput) => [
  ...(text ? [textInput(text)] : []),
  ...(images ?? []).map((image) => ({ type: 'image', url: `data:${image.type};base64,${image.data}` })),
];

interface Run {
  ctl: LeadTurn;
  id?: string;
  done: PromiseWithResolvers<void>;
  items: Map<string, ItemDetails>;
  requests: Map<string | number, AbortController>;
}

export class CodexAppLead implements LeadHost {
  private lead: AppLead;
  private bin: string;
  private home: string;
  private port: number;
  private peer?: RpcPeer;
  private session?: string;
  private confirmSession?: () => void;
  private run?: Run;
  private closing = false;
  private idle?: NodeJS.Timeout;
  private model?: string;
  private effort?: string;

  constructor(lead: AppLead, bin: string, home: string, port: number) {
    this.lead = lead;
    this.bin = bin;
    this.home = home;
    this.port = port;
  }

  async open(known: string | null, reserve: (session: string, ready?: true) => void, sessionReady: boolean): Promise<void> {
    clearTimeout(this.idle);
    if (this.peer?.alive && this.session) return;
    if (this.closing) throw new Error('The Codex connection is closing.');
    // Codex saves a thread with its first turn; until then there is nothing to resume.
    const resume = sessionReady ? known : null;
    // Crew supplies its instructions directly whether or not Codex has trusted the user's Crew hooks.
    const env = { ...workerEnv(), [WORKER_ENV]: '1', CREW_HOME: this.home, CREW_PORT: String(this.port) };
    const { bin, args, shell } = agentCommand(this.bin, ['app-server'], env);
    const child = spawn(bin, args, { cwd: this.lead.project, env, shell, detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const peer = new RpcPeer(child, {
      onNotification: (method, params) => queueMicrotask(() => { if (this.peer === peer) this.notification(method, params); }),
      // A request can share a read with the item it is about, so both go through the same queue.
      onRequest: (method, params, id) => Promise.resolve().then(() => this.request(method, params, id)),
      onExit: (reason) => {
        if (this.peer !== peer) return;
        this.peer = undefined;
        this.session = undefined;
        this.run?.done.reject(new Error(`Codex app-server ${reason}.`));
      },
    }, shell);
    this.peer = peer;
    await peer.initialize({ clientInfo: { name: 'crew', title: 'Crew', version: VERSION }, capabilities: { experimentalApi: true } });
    peer.notify('initialized');
    const [checkout, gitDirs] = await Promise.all([
      repoRoot(this.lead.project),
      git(this.lead.project, ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'])
        .then((out) => out.split(/\r?\n/).filter((dir) => path.isAbsolute(dir)), () => []),
    ]);
    if (this.closing) throw new Error('The Codex connection is closing.');
    const bridge = path.join(import.meta.dirname, '..', `mcp${path.extname(import.meta.filename)}`);
    const root = realpathSync(checkout ?? this.lead.project);
    const configs: string[] = [];
    for (let dir = realpathSync(this.lead.project); ; dir = path.dirname(dir)) {
      configs.push(path.join(dir, '.codex'));
      if (dir === root || dir === path.dirname(dir)) break;
    }
    const filesystem = { ':root': 'read', [root]: 'write', [path.join(root, '.git')]: 'write', ':slash_tmp': 'write',
      // A lead that could write Codex's project config, which it reads from every folder between the repository and the
      // project, would give itself servers and hooks that run outside the sandbox.
      ...Object.fromEntries(configs.map((dir) => [dir, 'read'])),
      ...Object.fromEntries(gitDirs.map((dir) => [dir, 'write'])), [tokenFile(this.home)]: 'deny' };
    const resolved = await peer.request(resume ? 'thread/resume' : 'thread/start', {
      ...(resume ? { threadId: resume } : {}), cwd: this.lead.project, model: this.lead.model ?? null,
      approvalPolicy: 'on-request', approvalsReviewer: 'user', developerInstructions: leadPrompt(this.home, this.lead.root),
      config: {
        default_permissions: 'crew_lead',
        permissions: { crew_lead: { filesystem, network: { enabled: false } } },
        plugins: { 'crew@crew': { enabled: false } },
        mcp_servers: { crew: { command: process.execPath, args: [bridge], default_tools_approval_mode: 'approve',
          env: { ...nodeEnv(), CREW_HOME: this.home, CREW_PORT: String(this.port), CREW_APP_LEAD: '1' } } },
      },
    }, THREAD_TIMEOUT_MS);
    if (typeof resolved?.thread?.id !== 'string' || !/^[\w-]+$/.test(resolved.thread.id) || (resume && resolved.thread.id !== resume)) {
      throw new Error('Codex did not return the expected session ID.');
    }
    this.session = resolved.thread.id;
    this.model = typeof resolved.model === 'string' ? resolved.model : undefined;
    this.effort = typeof resolved.reasoningEffort === 'string' ? resolved.reasoningEffort : undefined;
    reserve(this.session!, resume ? true : undefined);
    this.confirmSession = resume ? undefined : () => reserve(resolved.thread.id, true);
  }

  async turn(input: LeadInput, ctl: LeadTurn): Promise<void> {
    const peer = this.peer;
    const threadId = this.session;
    if (!peer || !threadId) throw new Error('Codex is no longer running.');
    const run: Run = { ctl, done: Promise.withResolvers(), items: new Map(), requests: new Map() };
    this.run = run;
    // The thread reports its own effort; the one chosen goes with each turn.
    ctl.model(this.model, this.lead.effort ?? this.effort);
    const start = peer.request('turn/start', {
      threadId, input: wireInput(input), effort: this.lead.effort ?? null, approvalsReviewer: 'user',
    }, RPC_TIMEOUT_MS, ctl.signal).then((reply) => {
      if (reply?.turn?.id) this.started(run, reply.turn.id);
      // Completion still comes as a notification, including turns that completed before this reply.
      return run.done.promise;
    });
    try { await Promise.race([start, run.done.promise]); }
    finally {
      if (this.run === run) this.run = undefined;
      for (const control of run.requests.values()) control.abort();
      if (!this.closing && peer.alive) this.idle = setTimeout(() => peer.closeTree(), 10 * 60_000).unref();
    }
  }

  async steer(input: LeadInput): Promise<boolean> {
    const { peer, run, session } = this;
    if (!peer?.alive || !run?.id || !session || run.ctl.signal.aborted) return false;
    try {
      await peer.request('turn/steer', { threadId: session, expectedTurnId: run.id, input: wireInput(input) }, RPC_TIMEOUT_MS, run.ctl.signal);
      return true;
    } catch (err) {
      // Only an answer says that Codex did not take it. One sent again after a timeout or a stop would be read twice.
      return peer.alive && !(err instanceof RpcError);
    }
  }

  async close(shutdown = false): Promise<void> {
    this.closing = true;
    clearTimeout(this.idle);
    const { peer, run, session } = this;
    if (!peer) return;
    if (!shutdown && run?.id && session && peer.alive) {
      await peer.request('turn/interrupt', { threadId: session, turnId: run.id }, 2000).catch(() => {});
    }
    peer.closeTree();
  }

  private started(run: Run, id: string): void {
    if (this.run !== run || run.id) return;
    run.id = id;
    this.confirmSession?.();
    this.confirmSession = undefined;
    run.ctl.started();
  }

  private notification(method: string, p: any): void {
    const run = this.run;
    if (!run || !p) return;
    if (method === 'serverRequest/resolved') {
      run.requests.get(p.requestId)?.abort();
      return;
    }
    // Sub-agents run in threads of their own, and their file approvals name only the item.
    const itemKey = `${p.threadId}\0${p.item?.id}`;
    if (method === 'item/started' && p.item?.id) {
      const { type, server, tool, arguments: args, changes } = p.item;
      run.items.set(itemKey, { type, server, tool, input: inputText(args, Infinity), files: changes?.length ? fileList(changes, Infinity) : undefined });
    } else if (method === 'item/completed') run.items.delete(itemKey);
    if (p.threadId !== this.session || (run.id && p.turnId && run.id !== p.turnId)) return;
    const { ctl } = run;
    switch (method) {
      case 'turn/started':
        if (p.turn?.id) this.started(run, p.turn.id);
        break;
      case 'turn/completed':
        if (run.id && p.turn?.id && run.id !== p.turn.id) break;
        if (p.turn?.id) this.started(run, p.turn.id);
        if (p.turn?.status === 'completed') run.done.resolve();
        else run.done.reject(new Error(errorMessage(p.turn?.error, `Codex turn ${p.turn?.status ?? 'failed'}.`)));
        break;
      case 'item/started': {
        const item = p.item;
        if (!item?.id) break;
        if (item.type === 'commandExecution') ctl.phase(`Running ${item.command}`);
        if (item.type === 'mcpToolCall') ctl.phase(`Using ${item.server}.${item.tool}`);
        if (item.type === 'reasoning') ctl.phase('Thinking');
        if (item.type === 'agentMessage') ctl.phase('Responding');
        break;
      }
      case 'item/completed':
        if (p.item?.type === 'agentMessage' && typeof p.item.text === 'string') ctl.message(p.item.text);
        break;
      case 'turn/plan/updated': {
        const step = p.plan?.find((step: any) => step.status === 'inProgress');
        if (step?.step) ctl.phase(step.step);
        break;
      }
    }
  }

  private async request(method: string, p: any, id: string | number): Promise<unknown> {
    const run = this.run;
    const item = run?.items.get(`${p?.threadId}\0${p?.targetItemId ?? p?.itemId}`);
    const reason = typeof p?.reason === 'string' ? detail(p.reason, 2000) : undefined;
    const ask = async (tool: string, detail: string, key?: string) => {
      if (!run || run.ctl.signal.aborted || this.closing) return { approved: false, stopped: true };
      const control = new AbortController();
      run.requests.set(id, control);
      try {
        const answer = await run.ctl.approve({ tool, detail, reason, key }, control.signal);
        return control.signal.aborted ? null : answer;
      } finally { run.requests.delete(id); }
    };

    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const deny = p.kind === 'writeStdin' ? 'cancel' : 'decline';
        const { command, network, description } = commandApproval(p, '', Infinity);
        if ((!command && !network) || (p.availableDecisions && !p.availableDecisions.includes('accept'))) {
          run?.ctl.note(`Crew declined a command approval without an exact action or an acceptance option. ${description}`);
          return { decision: p.availableDecisions && !p.availableDecisions.includes('decline') ? 'cancel' : deny };
        }
        const key = p.kind !== 'writeStdin' && p.command && !p.networkApprovalContext && !p.additionalPermissions
          ? JSON.stringify(['command', p.command, p.cwd ?? this.lead.project]) : undefined;
        const answer = await ask('Command', description.replace(/^Run:\n/, ''), key);
        return answer ? { decision: answer.stopped ? 'cancel' : answer.approved ? 'accept' : deny } : undefined;
      }
      case 'item/fileChange/requestApproval': {
        const files = p.files?.length ? fileList(p.files, Infinity) : item?.files;
        if (!files) {
          run?.ctl.note('Crew declined a file change that did not name its files.');
          return { decision: 'decline' };
        }
        const answer = await ask('File change', `Write files: ${files}${p.grantRoot ? `\nGrant root: ${p.grantRoot}` : ''}`);
        return answer ? { decision: answer.stopped ? 'cancel' : answer.approved ? 'accept' : 'decline' } : undefined;
      }
      case 'item/permissions/requestApproval': {
        const answer = await ask('Permissions', permissionText(p.permissions, Infinity));
        return answer ? permissionResponse(p, answer.approved) : undefined;
      }
      case 'mcpServer/elicitation/request': {
        if (p._meta?.codex_approval_kind !== 'mcp_tool_call' || !['form', 'openai/form', 'openaiForm'].includes(p.mode)) {
          run?.ctl.note(`Crew declined an unsupported MCP request: ${toolRequest(p, item)}.`);
          return { action: 'decline', content: null, _meta: null };
        }
        const answer = await ask(`MCP · ${p.serverName ?? 'unknown server'}`, toolRequest(p, item, Infinity));
        if (!answer) return;
        return { action: answer.stopped ? 'cancel' : answer.approved ? 'accept' : 'decline', content: answer.approved ? {} : null, _meta: null };
      }
      case 'item/tool/requestUserInput':
        run?.ctl.note('Codex requested structured input. Ask in a message and end the turn.');
        return { answers: {} };
      default:
        run?.ctl.note(`Crew declined an unsupported Codex request: ${method}.`);
        throw new RpcError(-32601, `${method} is not supported by Crew`);
    }
  }
}

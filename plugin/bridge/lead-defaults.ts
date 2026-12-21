import { spawn } from 'node:child_process';
import type { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { CLAUDE_STREAM_ARGS, workerEnv } from './adapters/claude.ts';
import { agentCommand, CLAUDE_EFFORTS, VERSION } from './config.ts';
import { killProcessTree, RpcPeer } from './rpc.ts';
import type { ModelChoice } from './tiers.ts';

/** A host's default model and effort, per-model effort defaults, and model choices when supplied. */
export interface LeadEfforts {
  defaultModel?: string;
  effort?: string;
  models: Record<string, string>;
  choices?: ModelChoice[];
}

const TIMEOUT_MS = 15_000;
const named = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

function launch(bin: string, args: string[]): { child: ChildProcessWithoutNullStreams; shell?: boolean } {
  const env = workerEnv();
  const command = agentCommand(bin, args, env);
  // The home folder, so the answer is the user's own setting rather than one project's.
  const child = spawn(command.bin, command.args ?? [], { cwd: os.homedir(), env, shell: command.shell,
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  return { child, shell: command.shell };
}

/** Gives up, and ends the child, when the answer takes too long. */
async function within<T>(child: ChildProcess, answer: Promise<T>): Promise<T> {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error('The agent did not answer.')), TIMEOUT_MS).unref();
  try { return await Promise.race([answer, late.promise]); }
  finally {
    clearTimeout(timer);
    killProcessTree(child);
  }
}

/** An effort in Codex's config goes for every model; without one each model has its own. */
export async function codexEfforts(bin: string): Promise<LeadEfforts> {
  const { child, shell } = launch(bin, ['app-server']);
  const peer = new RpcPeer(child, { onNotification: () => {}, onRequest: async () => ({}), onExit: () => {} }, shell);
  return within(child, (async () => {
    await peer.request('initialize', { clientInfo: { name: 'crew', title: 'Crew', version: VERSION }, capabilities: {} }, TIMEOUT_MS);
    peer.notify('initialized');
    const [read, list] = await Promise.all([
      peer.request('config/read', { includeLayers: false }, TIMEOUT_MS),
      peer.request('model/list', {}, TIMEOUT_MS),
    ]);
    const all = named(read?.config?.model_reasoning_effort);
    const configuredModel = named(read?.config?.model);
    const models: Record<string, string> = {};
    let listedDefault: string | undefined;
    let first: string | undefined;
    for (const model of Array.isArray(list?.data) ? list.data : []) {
      const id = named(model?.id);
      if (!id) continue;
      if (model.isDefault === true) listedDefault ??= id;
      const effort = all ?? named(model?.defaultReasoningEffort);
      if (!effort) continue;
      models[id] = effort;
      if (model.isDefault) first = effort;
    }
    // The daemon keeps it only while the picker lists it, so a model cache written after this answer still counts.
    const defaultModel = configuredModel ?? listedDefault;
    return {
      ...(defaultModel ? { defaultModel } : {}),
      effort: all ?? (configuredModel && Object.hasOwn(models, configuredModel) ? models[configuredModel] : undefined) ?? first,
      models,
    };
  })());
}

/** Queries Claude Code for its models and default efforts without starting a turn. */
export async function claudeEfforts(bin: string, fallbackIds: string[]): Promise<LeadEfforts> {
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-claude-efforts-'));
  try {
    const settings = path.join(files, 'settings.json');
    // Hooks would report this process to Crew as a session of the user's.
    fs.writeFileSync(settings, JSON.stringify({ disableAllHooks: true }));
    const { child } = launch(bin, [...CLAUDE_STREAM_ARGS, '--strict-mcp-config', '--settings', settings]);
    const gone = Promise.withResolvers<never>();
    gone.promise.catch(() => {});
    const waiting = new Map<string, (response: any) => void>();
    child.on('error', gone.reject);
    child.on('close', () => gone.reject(new Error('Claude Code exited.')));
    child.stdin.on('error', () => {});
    child.stderr.resume();
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const message = JSON.parse(line);
        if (message?.type === 'control_response') waiting.get(message.response?.request_id)?.(message.response);
      } catch { /* not a message */ }
    });
    const ask = (subtype: string, more = {}) => {
      const id = `crew-${waiting.size}`;
      const answer = new Promise<any>((resolve) => waiting.set(id, resolve));
      child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype, ...more } })}\n`);
      return Promise.race([answer, gone.promise]);
    };
    const applied = async () => (await ask('get_settings')).response?.applied;
    return await within(child, (async () => {
      const init = await ask('initialize');
      const listed = init.subtype === 'success' ? init.response?.models : undefined;
      // Read the model applied at startup before set_model changes it during the effort probes.
      const settings = await applied();
      const appliedModel = named(settings?.model);
      const choices: ModelChoice[] = [];
      const resolvedMatches: string[] = [];
      for (const model of Array.isArray(listed) ? listed : []) {
        const id = named(model?.value);
        const name = named(model?.displayName);
        if (!id || !name || id === 'default' || model.overflow) continue;
        if (appliedModel && model.resolvedModel === appliedModel) resolvedMatches.push(id);
        const levels = model.supportedEffortLevels;
        const efforts = model.supportsEffort === true && Array.isArray(levels)
          ? levels.filter((level): level is string => CLAUDE_EFFORTS.includes(level)) : [];
        choices.push({ id, name, efforts });
      }
      const ids = choices.length ? choices.map((model) => model.id) : fallbackIds;
      const defaultModel = choices.find((model) => model.id === appliedModel)?.id
        ?? (resolvedMatches.length === 1 ? resolvedMatches[0] : undefined);
      const models: Record<string, string> = {};
      for (const id of ids) {
        if ((await ask('set_model', { model: id })).subtype !== 'success') continue;
        const own = named((await applied())?.effort);
        if (own) models[id] = own;
      }
      return {
        ...(defaultModel ? { defaultModel } : {}),
        effort: named(settings?.effort),
        models,
        ...(choices.length ? { choices } : {}),
      };
    })());
  } finally {
    fs.rmSync(files, { recursive: true, force: true, maxRetries: 5 });
  }
}

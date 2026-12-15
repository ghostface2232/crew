import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { clipped } from './delivery.ts';
import type { Delivery, Offer } from './delivery.ts';
import type { LeadChoice } from './config.ts';

export type LeadState = 'starting' | 'working' | 'waiting' | 'idle' | 'stopped' | 'failed';
export type LeadDecision = 'approve' | 'deny' | 'allow_for_lead';
export interface LeadApproval {
  id: string;
  tool: string;
  detail: string;
  reason?: string;
  at: number;
  canAllowForLead: boolean;
}
export interface AppLead extends LeadChoice {
  id: string;
  requestId: string;
  project: string;
  root: string;
  session: string | null;
  title: string;
  state: LeadState;
  phase: string;
  latest: string;
  resolvedModel?: string;
  resolvedEffort?: string;
  error?: string;
  approvals: LeadApproval[];
  startedAt: number;
  activeAt: number;
  turns: number;
}
type EntryContent =
  | { kind: 'user'; text: string; images?: number; queued?: boolean }
  | { kind: 'lead' | 'error'; text: string }
  | { kind: 'crew'; text: string; jobs: string[] }
  | { kind: 'approval'; approvalId: string; tool: string; detail: string; decision?: 'approved' | 'denied' | 'allowed' | 'expired' };
export type LeadEntry = { seq: number; at: number } & EntryContent;
export type LeadImage = { name: string; type: string; data: string };
export interface LeadInput { text: string; images?: LeadImage[] }
interface Message extends LeadInput { seq: number }
interface Turn {
  messages: Message[];
  offer?: Offer;
  resumed?: true;
}
interface RecordData {
  lead: AppLead;
  entries: LeadEntry[];
  seq: number;
  requests: string[];
  queue: Message[];
  grants: string[];
  sessionReady?: true;
  turn?: Turn;
  hostTurn?: true;
  retryAt?: number;
  backoff?: number;
}
interface ApprovalInput { tool: string; detail: string; reason?: string; key?: string }
interface Answer { approved: boolean; message?: string; stopped?: boolean }
export interface LeadTurn {
  signal: AbortSignal;
  started(): void;
  phase(text: string): void;
  model(model?: string, effort?: string): void;
  message(text: string): void;
  note(text: string): void;
  approve(request: ApprovalInput, signal?: AbortSignal): Promise<Answer>;
}
export interface HostTurn {
  ctl: LeadTurn;
  end(error?: Error): void;
}
/** Approvals that outlive a turn, as those of a background sub-agent do. They last as long as the host's process. */
export type Approver = Pick<LeadTurn, 'signal' | 'approve'>;
export interface LeadHost {
  open(session: string | null, reserve: (session: string, ready?: true) => void, sessionReady: boolean,
    beginHostTurn: () => HostTurn | undefined, approver: Approver): Promise<void>;
  turn(input: LeadInput, ctl: LeadTurn): Promise<void>;
  steer?(input: LeadInput): Promise<boolean>;
  /** Background work goes on between turns and would end with the process. */
  readonly busy?: boolean;
  close(shutdown?: boolean): Promise<void> | void;
}
type HostFactory = (lead: AppLead) => LeadHost;
type Pending = { key?: string; seq: number; finish: (answer: Answer) => void };
interface Active {
  abort: AbortController;
  pending: Map<string, Pending>;
  started: boolean;
  finishing?: true;
  task?: Promise<void>;
  steer?: Promise<void>;
}

const KEEP_ENTRIES = 200;
const KEEP_STOPPED = 100;
const NEWS_DELAY = 2000;
/** An approval is shown whole or refused: one with its end cut off would approve what the user has not seen. */
const APPROVAL_BYTES = 64_000;
const RESTART_NOTE = 'Crew restarted during this turn. Check the working tree and the current state of your jobs before continuing where you left off.';
const LEAD_STATES = ['starting', 'working', 'waiting', 'idle', 'stopped', 'failed'];
const inTurn = (state: LeadState) => state === 'starting' || state === 'working' || state === 'waiting';
const line = (text: string) => clipped(text.trim().split(/\r?\n/, 1)[0], 240);
const digest = (id: string) => createHash('sha256').update(id).digest('hex');

export class LeadConflict extends Error {}

export function requestId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error('requestId is required.');
  return value;
}

export function leadInput(body: { text?: unknown; images?: unknown }): LeadInput {
  const { text, images } = body;
  if (typeof text !== 'string' || text.length > 100_000 || (!text.trim() && !(Array.isArray(images) && images.length))) {
    throw new Error('Send a message or image. Text can have at most 100,000 characters.');
  }
  if (images === undefined) return { text };
  if (!Array.isArray(images) || images.length > 4) throw new Error('Send up to four images.');
  return { text, images: images.map((image) => {
    if (!image || typeof image.name !== 'string' || !/^[^\u0000-\u001f]{1,255}$/.test(image.name) ||
      !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(image.type) || typeof image.data !== 'string' ||
      !image.data.length || image.data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(image.data) ||
      image.data.slice(0, -2).includes('=') || !/^[A-Za-z0-9+/]{2,}={0,2}$/.test(image.data)) {
      throw new Error('Images must have a name, a PNG, JPEG, GIF, or WebP type, and base64 data.');
    }
    return { name: image.name, type: image.type, data: image.data };
  }) };
}

interface LeadHooks {
  lead(lead: AppLead): void;
  entry(id: string, entry: LeadEntry): void;
  prompt(session: string, text: string, at: number): void;
  release(lead: AppLead): void;
  attention(lead: AppLead, kind: 'waiting' | 'error', detail: string): void;
  log(message: string): void;
}

export class Leads {
  private file: string;
  private records = new Map<string, RecordData>();
  private hosts = new Map<string, LeadHost>();
  private active = new Map<string, Active>();
  private hostTurns = new Map<string, Active>();
  /** Beside the turns, each open host's approvals that belong to no turn. */
  private standing = new Map<string, Active>();
  private due = new Map<string, number>();
  private releasing = new Set<string>();
  private stopping = new Map<string, Promise<AppLead>>();
  private opened: string[] = [];
  private timer?: NodeJS.Timeout;
  private closing = false;
  private delivery: Delivery;
  private factory: HostFactory;
  private hooks: LeadHooks;

  constructor(home: string, delivery: Delivery, factory: HostFactory, hooks: LeadHooks) {
    this.file = path.join(home, 'leads.json');
    this.delivery = delivery;
    this.factory = factory;
    this.hooks = hooks;
    try {
      const { leads, openedProjects } = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(leads) || !Array.isArray(openedProjects) || openedProjects.some((project) => typeof project !== 'string') ||
        leads.some((r) => !r?.lead || typeof r.lead.id !== 'string' || typeof r.lead.requestId !== 'string' ||
          typeof r.lead.project !== 'string' || typeof r.lead.root !== 'string' || !['codex', 'claude'].includes(r.lead.host) ||
          !LEAD_STATES.includes(r.lead.state) || !Array.isArray(r.lead.approvals) ||
          !Array.isArray(r.entries) || !Array.isArray(r.requests) || !Array.isArray(r.queue) ||
          !Array.isArray(r.grants) || !Number.isInteger(r.seq) || (r.turn && !Array.isArray(r.turn.messages))) ||
        new Set(leads.map((r) => r.lead.id)).size !== leads.length) throw new Error('Invalid lead records.');
      for (const record of leads) this.records.set(record.lead.id, record);
      this.opened = openedProjects;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        const aside = `${this.file}.unreadable-${Date.now()}`;
        try {
          fs.renameSync(this.file, aside);
          hooks.log(`leads.json was set aside as ${aside}: ${(err as Error).message}`);
        } catch (move) {
          const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-leads-'));
          this.file = path.join(scratch, 'leads.json');
          hooks.log(`leads.json could not be set aside. Lead records for this run are kept in ${scratch}: ${(move as Error).message}`);
        }
      }
    }
  }

  startScheduling(): void {
    for (const record of this.records.values()) {
      const { lead } = record;
      if (lead.state === 'stopped') continue;
      for (const entry of record.entries) if (entry.kind === 'user' && !entry.queued && lead.session) this.hooks.prompt(lead.session, entry.text, entry.at);
      if (!inTurn(lead.state)) continue;
      this.expire(record);
      if (record.hostTurn) {
        record.turn ??= { messages: [] };
        delete record.hostTurn;
      }
      if (record.turn?.resumed) {
        // What the host never read goes out with the user's next message.
        const unread = new Set(record.entries.flatMap((entry) => entry.kind === 'user' && entry.queued ? [entry.seq] : []));
        record.queue.unshift(...record.turn.messages.filter(({ seq }) => unread.has(seq)));
        delete record.turn;
        this.fail(record, 'Crew restarted twice during this turn. Send a message to continue.');
      } else if (record.turn) {
        record.turn.resumed = true;
        lead.state = 'starting';
        lead.phase = 'Resuming after Crew restarted';
      } else if (!record.queue.length) {
        lead.state = 'idle';
        lead.phase = 'Idle';
      }
      this.save();
    }
    this.tick();
    // News and delivery leases also change while a lead has no running process.
    this.timer = setInterval(() => {
      try { this.tick(); }
      catch (err) { this.hooks.log(`Could not schedule lead turns: ${(err as Error).message}`); }
    }, 250).unref();
  }

  list(): AppLead[] {
    return [...this.records.values()].map(({ lead }) => lead);
  }

  get(id: string): (AppLead & { entries: LeadEntry[] }) | undefined {
    const record = this.records.get(id);
    return record && { ...record.lead, entries: record.entries };
  }

  owner(session: unknown): AppLead | undefined {
    return typeof session === 'string' ? this.list().find((lead) => lead.session === session && lead.state !== 'stopped') : undefined;
  }

  get activeCount(): number {
    return this.list().filter((lead) => inTurn(lead.state) || this.hosts.get(lead.id)?.busy).length;
  }

  get openedProjects(): string[] {
    return this.opened;
  }

  openProject(project: string): boolean {
    if (this.opened.includes(project)) return false;
    this.opened.push(project);
    try { this.save(); }
    catch (err) { this.opened.pop(); throw err; }
    return true;
  }

  byRequest(id: string): AppLead | undefined {
    return this.list().find((lead) => lead.requestId === id);
  }

  start(id: string, project: string, root: string, choice: LeadChoice, input: LeadInput): AppLead {
    const existing = this.byRequest(id);
    if (existing) return existing;
    const now = Date.now();
    const lead: AppLead = { ...choice, id: `ld-${randomUUID()}`, requestId: id, project, root, session: null,
      title: line(input.text) || input.images?.[0]?.name || 'Conversation', state: 'starting', phase: 'Starting the session',
      latest: '', approvals: [], startedAt: now, activeAt: now, turns: 0 };
    const record: RecordData = { lead, entries: [], seq: 0, requests: [digest(id)], queue: [], grants: [] };
    this.records.set(lead.id, record);
    try { this.enqueue(record, input); }
    catch (err) { this.records.delete(lead.id); throw err; }
    this.schedule(record);
    return lead;
  }

  message(id: string, request: string, body: Parameters<typeof leadInput>[0]): AppLead {
    const record = this.record(id);
    const key = digest(request);
    if (record.requests.includes(key)) return record.lead;
    const input = leadInput(body);
    if (this.releasing.has(id) || record.lead.state === 'stopped') throw new LeadConflict('This conversation was released.');
    if (record.queue.length >= 20 || record.queue.reduce((bytes, message) => bytes + JSON.stringify(message).length, 0) > 20 * 1024 * 1024) {
      throw new LeadConflict('Too many messages are queued. Wait for the lead to read them.');
    }
    const before = { ...record, lead: { ...record.lead }, entries: [...record.entries], queue: [...record.queue], requests: [...record.requests] };
    record.requests.push(key);
    if (record.lead.state === 'failed') {
      record.lead.state = 'idle';
      record.lead.phase = 'Waiting for the next turn';
      delete record.lead.error;
    }
    try { this.enqueue(record, input); }
    catch (err) { Object.assign(record.lead, before.lead); Object.assign(record, before, { lead: record.lead }); throw err; }
    if (this.active.has(id)) this.steer(record);
    else this.schedule(record);
    return record.lead;
  }

  decide(id: string, approvalId: string, decision: LeadDecision, message?: string): AppLead {
    const record = this.record(id);
    const active = this.holders(id).find((holder) => holder.pending.has(approvalId));
    const pending = active?.pending.get(approvalId);
    if (!active || !pending || active.abort.signal.aborted) throw new LeadConflict('The approval is no longer open.');
    if (decision === 'allow_for_lead' && !pending.key) throw new Error('This action can only be approved once.');
    const remember = decision === 'allow_for_lead';
    if (remember) record.grants.push(digest(pending.key!));
    try {
      this.settle(record, active, approvalId, decision === 'approve' ? 'approved' : decision === 'deny' ? 'denied' : 'allowed',
        { approved: decision !== 'deny', message });
    } catch (err) {
      if (remember) record.grants.pop();
      throw err;
    }
    if (decision === 'allow_for_lead') {
      for (const holder of this.holders(id)) {
        for (const [other, request] of holder.pending) if (request.key === pending.key) this.settle(record, holder, other, 'allowed', { approved: true });
      }
    }
    return record.lead;
  }

  stop(id: string): Promise<AppLead> {
    const current = this.stopping.get(id);
    if (current) return current;
    const record = this.record(id);
    if (this.releasing.has(id)) throw new LeadConflict('This conversation is being released.');
    const stop = this.stopTurn(record).finally(() => {
      this.stopping.delete(id);
      // The stop response describes the idle boundary before any queued message opens a turn.
      setImmediate(() => this.schedule(record)).unref();
    });
    this.stopping.set(id, stop);
    return stop;
  }

  private async stopTurn(record: RecordData): Promise<AppLead> {
    const { id } = record.lead;
    const active = this.active.get(id);
    const holders = this.holders(id);
    if (holders.length) {
      for (const turn of holders) {
        for (const key of turn.pending.keys()) this.settle(record, turn, key, 'denied', { approved: false, stopped: true, message: 'The user stopped the turn.' });
        turn.abort.abort(new Error('The user stopped the turn.'));
      }
      if (record.turn?.offer && !active?.started) this.delivery.retract(record.turn.offer);
      if (record.turn) this.sent(record, record.turn.messages, false);
      delete record.turn;
      delete record.hostTurn;
      this.update(record, 'Stopping the turn');
      // Let protocol responses for the denied approvals reach the host before it is interrupted.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await this.closeHost(id);
      await active?.task;
      this.active.delete(id);
      this.hostTurns.delete(id);
    }
    // A failed lead has no turn to stop, and as an idle one it would send its unread messages again at once.
    if (record.lead.state === 'failed') this.update(record, 'Turn failed');
    else if (record.lead.state !== 'stopped') {
      record.lead.state = 'idle';
      this.update(record, 'Idle');
    }
    return record.lead;
  }

  async release(id: string): Promise<{ lead: AppLead; command: string }> {
    const record = this.record(id);
    const { lead } = record;
    if (inTurn(lead.state) || this.releasing.has(id) || this.stopping.has(id) || this.active.has(id) || this.hostTurns.has(id) || (record.queue.length && lead.state !== 'failed')) throw new LeadConflict('Stop the current turn before releasing this conversation.');
    if (!lead.session || !record.sessionReady) throw new LeadConflict('This conversation has no session to resume.');
    if (lead.state !== 'stopped') {
      this.releasing.add(id);
      try {
        await this.closeHost(id);
        this.delivery.releaseApp(lead.session);
        const before = { ...lead };
        const unread = record.queue;
        lead.state = 'stopped';
        record.queue = [];
        try { this.update(record, 'Released'); }
        catch (err) { Object.assign(lead, before); record.queue = unread; throw err; }
        this.hooks.release(lead);
        this.due.delete(id);
      } finally {
        this.releasing.delete(id);
      }
    }
    const session = lead.session;
    if (!/^[\w-]+$/.test(session)) throw new Error('The host returned an invalid session ID.');
    return { lead, command: lead.host === 'codex' ? `codex resume ${session}` : `claude --resume ${session}` };
  }

  shutdown(): void {
    this.closing = true;
    clearInterval(this.timer);
    for (const host of this.hosts.values()) void host.close(true);
  }

  private record(id: string): RecordData {
    const record = this.records.get(id);
    if (!record) throw new Error('Unknown lead.');
    return record;
  }

  private save(): void {
    const stopped = this.list().filter((lead) => lead.state === 'stopped').sort((a, b) => b.activeAt - a.activeAt);
    const drop = new Set(stopped.slice(KEEP_STOPPED).map((lead) => lead.id));
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ leads: [...this.records.values()].filter(({ lead }) => !drop.has(lead.id)), openedProjects: this.opened }), { mode: 0o600 });
    fs.renameSync(temp, this.file);
    for (const id of drop) this.records.delete(id);
  }

  private entry(record: RecordData, content: EntryContent): LeadEntry {
    const entry = { ...content, at: Date.now(), seq: ++record.seq };
    record.entries.push(entry);
    if (record.entries.length > KEEP_ENTRIES) {
      const index = record.entries.findIndex((entry) => !(entry.kind === 'user' && entry.queued) && !(entry.kind === 'approval' && !entry.decision));
      if (index !== -1) record.entries.splice(index, 1);
    }
    return entry;
  }

  private publish(record: RecordData, entry: LeadEntry): void {
    this.hooks.entry(record.lead.id, entry);
  }

  private update(record: RecordData, phase?: string): void {
    if (phase !== undefined) record.lead.phase = line(phase);
    record.lead.activeAt = Date.now();
    this.save();
    this.hooks.lead(record.lead);
  }

  private enqueue(record: RecordData, input: LeadInput): void {
    const entry = this.entry(record, { kind: 'user', text: clipped(input.text, 24_000), images: input.images?.length || undefined, queued: true });
    record.queue.push({ ...input, seq: entry.seq });
    this.update(record);
    this.publish(record, entry);
  }

  private sent(record: RecordData, messages: Message[], recordPrompt = true): void {
    const sent = new Set(messages.map(({ seq }) => seq));
    for (const entry of record.entries) {
      if (entry.kind !== 'user' || !entry.queued || !sent.has(entry.seq)) continue;
      delete entry.queued;
      if (recordPrompt && record.lead.session) this.hooks.prompt(record.lead.session, entry.text, entry.at);
      this.publish(record, entry);
    }
  }

  private fail(record: RecordData, error: string): void {
    record.lead.state = 'failed';
    record.lead.error = clipped(error, 8000);
    const entry = this.entry(record, { kind: 'error', text: record.lead.error });
    this.update(record, 'Turn failed');
    this.publish(record, entry);
    this.hooks.attention(record.lead, 'error', line(error));
  }

  private tick(): void {
    for (const record of this.records.values()) this.schedule(record);
  }

  private schedule(record: RecordData): void {
    const { lead } = record;
    if (this.closing || this.active.has(lead.id) || this.hostTurns.has(lead.id) || this.stopping.has(lead.id) || this.releasing.has(lead.id) || lead.state === 'stopped' || lead.state === 'failed') return;
    if (record.turn) {
      this.run(record, record.turn);
      return;
    }
    const message = record.queue.shift();
    if (message) {
      try { this.run(record, { messages: [message] }); }
      catch (err) { record.queue.unshift(message); throw err; }
      return;
    }
    if (!lead.session || lead.state !== 'idle') return;
    if (!this.delivery.pending(lead.session).some(({ news }) => news.offers < (news.kind === 'message' ? 1 : 2))) {
      this.due.delete(lead.id);
      return;
    }
    const now = Date.now();
    const due = this.due.get(lead.id) ?? now + NEWS_DELAY;
    this.due.set(lead.id, due);
    if (now < Math.max(due, record.retryAt ?? 0)) return;
    const offer = this.delivery.offer(lead.session, { automatic: true }, now);
    if (!offer) return;
    this.due.delete(lead.id);
    const retained = [...record.entries];
    const entry = this.entry(record, { kind: 'crew', text: offer.text, jobs: [...new Set(offer.items.map((item) => item.jobId).filter(id => !id.startsWith('msg-')))] });
    try { this.run(record, { messages: [], offer }); }
    catch (err) {
      record.entries = retained;
      this.delivery.retract(offer);
      throw err;
    }
    this.publish(record, entry);
  }

  private run(record: RecordData, turn: Turn): void {
    const { lead } = record;
    const active: Active = { abort: new AbortController(), pending: new Map(), started: false };
    const before = { ...lead };
    const previous = record.turn;
    record.turn = turn;
    lead.state = 'starting';
    delete lead.error;
    if (!turn.resumed) lead.turns++;
    try { this.update(record, turn.resumed ? 'Resuming after Crew restarted' : 'Opening a turn'); }
    catch (err) { Object.assign(lead, before); record.turn = previous; throw err; }
    this.active.set(lead.id, active);
    active.task = this.drive(record, active, turn).finally(() => {
      if (!active.abort.signal.aborted) {
        this.active.delete(lead.id);
        this.schedule(record);
      }
    });
    void active.task.catch((err) => this.hooks.log(`Lead ${lead.id}: ${(err as Error).message}`));
  }

  private turnControl(record: RecordData, active: Active, turn?: Turn): LeadTurn {
    const { lead } = record;
    const live = () => !this.closing && !active.abort.signal.aborted;
    return {
      signal: active.abort.signal,
      started: () => {
        if (!live() || active.started) return;
        active.started = true;
        if (turn) this.sent(record, turn.messages);
        lead.state = lead.approvals.length ? 'waiting' : 'working';
        this.update(record, lead.approvals.length ? 'Waiting for approval' : turn ? 'Reading the message' : 'Handling a background task');
        this.steer(record);
      },
      phase: (phase) => { if (live() && !lead.approvals.length && lead.phase !== line(phase)) this.update(record, phase); },
      model: (model, effort) => {
        if (!live() || (!model && !effort)) return;
        if (model) lead.resolvedModel = model;
        if (effort) lead.resolvedEffort = effort;
        this.update(record);
      },
      message: (text) => {
        if (!live() || !text.trim()) return;
        lead.latest = line(text);
        const entry = this.entry(record, { kind: 'lead', text: clipped(text, 64_000) });
        this.update(record, 'Responding');
        this.publish(record, entry);
      },
      note: (text) => {
        if (!live()) return;
        const entry = this.entry(record, { kind: 'error', text: clipped(text, 8000) });
        this.update(record);
        this.publish(record, entry);
      },
      approve: (request, signal) => this.approve(record, active, request, signal),
    };
  }

  private beginHostTurn(record: RecordData, host: LeadHost): HostTurn | undefined {
    const { lead } = record;
    if (this.closing || this.hosts.get(lead.id) !== host || this.stopping.has(lead.id) ||
      this.releasing.has(lead.id) || this.hostTurns.has(lead.id) || lead.state === 'stopped' || lead.state === 'failed') return;
    const active: Active = { abort: new AbortController(), pending: new Map(), started: false };
    const ctl = this.turnControl(record, active);
    this.hostTurns.set(lead.id, active);
    record.hostTurn = true;
    lead.turns++;
    ctl.started();
    return { ctl, end: (error) => {
      if (this.closing || active.abort.signal.aborted || this.hostTurns.get(lead.id) !== active) return;
      this.expire(record, active);
      this.hostTurns.delete(lead.id);
      delete record.hostTurn;
      const foreground = this.active.get(lead.id);
      if (error && !foreground) this.fail(record, error.message);
      else {
        if (error) ctl.note(error.message);
        this.afterTurn(record, foreground);
      }
      // A second host turn can already be in the same read as this result.
      queueMicrotask(() => this.schedule(record));
    } };
  }

  private holders(id: string): Active[] {
    return [this.active.get(id), this.hostTurns.get(id), this.standing.get(id)].filter((holder) => holder !== undefined);
  }

  private afterTurn(record: RecordData, remaining?: Active): void {
    const { lead } = record;
    if (lead.approvals.length) lead.state = 'waiting';
    else if (!remaining) lead.state = 'idle';
    else lead.state = remaining.started ? 'working' : 'starting';
    this.update(record, { waiting: 'Waiting for approval', idle: 'Idle', working: 'Working', starting: 'Opening a turn' }[lead.state]);
  }

  private async drive(record: RecordData, active: Active, turn: Turn): Promise<void> {
    const { lead } = record;
    const live = () => !this.closing && !active.abort.signal.aborted;
    const ctl = this.turnControl(record, active, turn);
    try {
      const host = this.hosts.get(lead.id) ?? this.factory(lead);
      this.hosts.set(lead.id, host);
      const standing = this.standing.get(lead.id) ?? { abort: new AbortController(), pending: new Map(), started: true };
      this.standing.set(lead.id, standing);
      await host.open(lead.session, (session, ready) => {
        if (!live()) return;
        lead.session = session;
        if (ready) record.sessionReady = true;
        this.update(record);
      }, record.sessionReady === true, () => this.beginHostTurn(record, host),
        { signal: standing.abort.signal, approve: (request, signal) => this.approve(record, standing, request, signal) });
      if (!live()) return;
      const text = [turn.resumed ? RESTART_NOTE : '', turn.offer?.text, ...turn.messages.map((message) => message.text)].filter(Boolean).join('\n\n');
      await host.turn({ text, images: turn.messages.flatMap((message) => message.images ?? []) }, ctl);
      ctl.started();
      active.finishing = true;
      await active.steer;
      if (!live()) return;
      this.expire(record, active);
      delete record.turn;
      delete record.retryAt;
      delete record.backoff;
      this.afterTurn(record, this.hostTurns.get(lead.id));
    } catch (err) {
      if (!live()) return;
      this.expire(record, active);
      delete record.turn;
      if (turn.offer && !active.started && !turn.resumed) {
        this.delivery.retract(turn.offer);
        record.backoff = Math.min((record.backoff ?? 15_000) * 2, 600_000);
        record.retryAt = Date.now() + record.backoff;
        ctl.note(`Could not open the Crew news turn: ${(err as Error).message}`);
        this.afterTurn(record, this.hostTurns.get(lead.id));
        if (lead.state === 'idle') this.update(record, 'Waiting to retry Crew news');
      } else {
        // Messages the host never read go out again with the user's next one.
        if (active.started) this.sent(record, turn.messages, false);
        else record.queue.unshift(...turn.messages);
        const background = this.hostTurns.get(lead.id);
        if (background) {
          ctl.note((err as Error).message);
          this.afterTurn(record, background);
        } else this.fail(record, (err as Error).message);
      }
      if (!this.hostTurns.has(lead.id)) await this.closeHost(lead.id);
    }
  }

  private steer(record: RecordData): void {
    const { lead } = record;
    const active = this.active.get(lead.id);
    const host = this.hosts.get(lead.id);
    if (!active?.started || active.finishing || !host?.steer || active.steer || active.pending.size || active.abort.signal.aborted || !record.queue.length) return;
    const send = host.steer.bind(host);
    active.steer = (async () => {
      while (!active.finishing && !active.pending.size && !active.abort.signal.aborted && record.queue.length) {
        const message = record.queue[0];
        if (!await send(message) || this.closing) break;
        record.queue.shift();
        record.turn?.messages.push(message);
        this.sent(record, [message]);
        this.update(record);
      }
    })().catch((err) => this.hooks.log(`Could not steer ${lead.id}: ${(err as Error).message}`)).finally(() => { active.steer = undefined; });
  }

  private approve(record: RecordData, active: Active, request: ApprovalInput, signal?: AbortSignal): Promise<Answer> {
    if (this.closing || active.abort.signal.aborted || signal?.aborted) return Promise.resolve({ approved: false, stopped: true });
    if (request.key && record.grants.includes(digest(request.key))) return Promise.resolve({ approved: true });
    const id = randomUUID();
    const { tool, detail, reason } = request;
    if (Buffer.byteLength(detail) > APPROVAL_BYTES) {
      return Promise.resolve({ approved: false, message: 'This is too long for the user to read before approving. Split it into smaller steps.' });
    }
    const approval = { id, tool: clipped(tool, 240), detail, reason: reason && clipped(reason, 2000), at: Date.now(), canAllowForLead: Boolean(request.key) };
    const entry = this.entry(record, { kind: 'approval', approvalId: id, tool: approval.tool, detail: approval.detail });
    const { promise, resolve } = Promise.withResolvers<Answer>();
    const cancel = () => this.settle(record, active, id, 'expired', { approved: false });
    active.pending.set(id, { key: request.key, seq: entry.seq, finish: (answer) => {
      signal?.removeEventListener('abort', cancel);
      resolve(answer);
    } });
    signal?.addEventListener('abort', cancel, { once: true });
    const first = !record.lead.approvals.length;
    record.lead.approvals.push(approval);
    record.lead.state = 'waiting';
    this.update(record, 'Waiting for approval');
    this.publish(record, entry);
    if (first) this.hooks.attention(record.lead, 'waiting', line(`${approval.tool}: ${detail}`));
    return promise;
  }

  private settle(record: RecordData, active: Active, id: string, decision: 'approved' | 'denied' | 'allowed' | 'expired', answer: Answer): void {
    const pending = active.pending.get(id);
    if (!pending) return;
    const before = { ...record.lead };
    record.lead.approvals = record.lead.approvals.filter((approval) => approval.id !== id);
    const entry = record.entries.find((entry) => entry.seq === pending.seq);
    if (entry?.kind === 'approval') entry.decision = decision;
    const { id: leadId, state } = record.lead;
    try {
      if (inTurn(state)) this.afterTurn(record, this.active.get(leadId) ?? this.hostTurns.get(leadId));
      else this.update(record);
    }
    catch (err) {
      Object.assign(record.lead, before);
      if (entry?.kind === 'approval') delete entry.decision;
      throw err;
    }
    active.pending.delete(id);
    if (entry) this.publish(record, entry);
    pending.finish(answer);
    if (!answer.stopped && decision !== 'expired') this.steer(record);
  }

  private expire(record: RecordData, active?: Active): void {
    if (active) {
      for (const id of active.pending.keys()) this.settle(record, active, id, 'expired', { approved: false });
    } else {
      for (const entry of record.entries) if (entry.kind === 'approval' && !entry.decision) entry.decision = 'expired';
      record.lead.approvals = [];
    }
  }

  private async closeHost(id: string): Promise<void> {
    const host = this.hosts.get(id);
    const standing = this.standing.get(id);
    this.hosts.delete(id);
    if (standing) {
      this.expire(this.record(id), standing);
      standing.abort.abort(new Error('The agent was closed.'));
      this.standing.delete(id);
    }
    await host?.close();
  }
}

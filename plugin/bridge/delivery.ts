import type { PeerMessage } from './messages.ts';
import { randomUUID } from 'node:crypto';
import { HOOK_SECONDS } from './hook-client.ts';
import { isTerminal } from './jobs.ts';
import type { Job, JobState } from './jobs.ts';
import type { PullWatch } from './pulls.ts';

/**
 * Bounds on what one lead tool response carries, far under the host's limit for a tool result, so a result
 * that grew without bound (a 900k-character note once did) can never turn into an error the lead cannot read.
 */
export const LEAD_BYTES = 32_768;
/** The tool's own text, leaving room for an offer digest. */
export const LEAD_TEXT_BYTES = 24_000;
/** One page of a long report read through status. */
export const REPORT_PAGE_BYTES = 16_000;
export const OFFER_ITEMS = 8;
export const OFFER_MS = 30_000;
export const MESSAGE_WAKES = 4;
export const WATCH_MS = 60_000;
export const WATCH_REPLACE_MS = 15_000;
/** A watcher that has not beaten for this long died without releasing its lease, so another may take over. */
export const WATCH_SILENT_MS = 25_000;
export { HOOK_SECONDS };
/** A lead session whose hooks called within this long is open: long enough to bridge one watcher handing over to the next. */
export const PRESENT_MS = 10 * 60_000;
const KEEP_RECEIPTS = 500;

/** Immutable notification content; progress and later turns cannot change what a receipt covers. */
export interface News {
  seq: number;
  /** The job event the news came with; 0 for a pull request, which has no events. */
  eventSeq: number;
  /** The last five are a watched pull request's. */
  kind: 'message' | 'done' | 'failed' | 'question' | 'waiting' | 'stalled' | 'checks' | 'passed' | 'review' | 'conflict' | 'merged';
  /** The job's state and turn when it happened; a pull request has neither. */
  state?: JobState;
  turn?: number;
  reason: string;
  question?: string;
  request?: string;
  acked: boolean;
  offers: number;
  /** A tool result containing this message must not wake the reader again before its boundary. */
  messageLease?: number;
}

/** Messages have their own subjects so job ownership and event positions stay independent. */
export type Subject = Job | PullWatch | PeerMessage;
const isJob = (subject: Subject): subject is Job => 'seq' in subject;

/** `jobId` names the subject, a job, watch or message: the field keeps its name so stored receipts stay readable. */
export interface Item { jobId: string; newsSeq: number }
interface Receipt { session: string; items: Item[]; text: string; acknowledged?: boolean; at?: number; source?: 'tool' | 'stop'; shown?: boolean }
interface Lease { generation: string; expiresAt: number }
interface Watch extends Lease { deadline: number; beat: number }
/**
 * The lead sessions that Codex hosts. A Claude Code session wakes itself through its own hooks; a Codex session
 * has no hook that can, so the daemon wakes it (codex-lead.ts). A session not listed here is a Claude one.
 */
export type LeadHost = 'codex';
/**
 * `at`: when the session last said hello. A session may say it well before it starts its first job. `desktop`: the
 * session is a thread of the Codex desktop app, which a `codex://threads/` link opens.
 */
interface Hosted { host: LeadHost; at: number; desktop?: true }
/** How long a Codex session that leads nothing stays recorded; a session that leads a job or a watch always does. */
const HOST_KEEP_MS = 7 * 86_400_000;
export interface DeliveryState {
  receipts: Record<string, Receipt>;
  offering: Record<string, Lease>;
  messages?: PeerMessage[];
  wakes?: Record<string, number[]>;
  messageBlocks?: { minute: number; duplicate: number; conversation: number; pair: number }[];
  hosts?: Record<string, Hosted>;
}
export interface Offer { receipt: string; text: string; items: Item[] }

/** Count escaped text too: limits apply to the serialized response, not JS string length. */
export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

export function textPage(text: string, offset: number, bytes: number): string {
  let lo = 0;
  let hi = Math.min(text.length - offset, bytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(text.slice(offset, offset + mid)) <= bytes) lo = mid;
    else hi = mid - 1;
  }
  // Do not split a UTF-16 surrogate pair between pages.
  if (lo && /[\uD800-\uDBFF]/.test(text[offset + lo - 1])) lo--;
  return text.slice(offset, offset + lo);
}

export function clipped(text: string, bytes: number): string {
  if (jsonBytes(text) <= bytes) return text;
  return `${textPage(text, 0, bytes - 32)}\n… (truncated)`;
}

export function unread(job: Pick<Job, 'news'>): News[] {
  return (job.news ?? []).filter((item) => !item.acked);
}

/** Old board/native clients compare event seq to delivered. Keep that projection, never use it as an ACK. */
export function deliveryPosition(job: Subject): void {
  if (!isJob(job)) return;
  const pending = unread(job);
  job.ackedSeq = pending.length ? Math.min(...pending.map((item) => item.seq)) - 1 : job.newsSeq ?? 0;
  job.delivered = pending.length ? Math.min(...pending.map((item) => item.eventSeq)) - 1 : job.seq;
}

export function addNews(job: Subject, kind: News['kind'], reason: string, refs: { question?: string; request?: string } = {}, bytes = 600): void {
  job.newsSeq = (job.newsSeq ?? 0) + 1;
  // A job no lead session owns (one started from the board) has no one to deliver to; the board shows it already.
  (job.news ??= []).push({ seq: job.newsSeq, eventSeq: isJob(job) ? job.seq : 0, kind, ...(isJob(job) ? { state: job.state, turn: job.turns } : {}),
    reason: clipped(reason, bytes), ...refs, acked: !job.lead, offers: 0 });
  deliveryPosition(job);
}

export function leadSession(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error('A lead session id is required.');
  return value;
}

/** All durable changes use the Jobs snapshot, so receipts and the news they cover commit together. */
export class Delivery {
  state: DeliveryState = { receipts: Object.create(null), offering: Object.create(null), hosts: Object.create(null) };
  private watching = new Map<string, Watch>();
  private waiters = new Set<() => void>();
  /** When each lead session's hooks last called. */
  private seen = new Map<string, number>();
  private jobs: () => Job[];
  private save: () => void;
  private others: () => Subject[];

  /** `others` are the subjects beside jobs; they are saved by the same `save`, so their news and receipts commit together too. */
  constructor(jobs: () => Job[], save: () => void, others: () => Subject[] = () => []) {
    this.jobs = jobs;
    this.save = save;
    this.others = others;
  }

  private subjects(): Subject[] {
    return [...this.jobs(), ...this.others(), ...(this.state.messages ?? [])];
  }

  /** Records that a lead session's hook called. True when the session was not open before, so what waited for it can start. */
  touch(session: string, now = Date.now()): boolean {
    const appeared = !this.present(session, now);
    this.seen.set(session, now);
    return appeared;
  }

  forget(session: string): void {
    this.seen.delete(session);
  }

  /** Whether a lead session is open in Claude Code now, as far as its hooks show: it takes no usage to ask. */
  present(session: string, now = Date.now()): boolean {
    return now - (this.seen.get(session) ?? -Infinity) < PRESENT_MS;
  }

  restore(state?: DeliveryState): void {
    // A restarted daemon must fence every old process, but issued receipts remain valid.
    this.state = { receipts: Object.assign(Object.create(null), state?.receipts), offering: Object.create(null),
      messages: state?.messages, wakes: Object.assign(Object.create(null), state?.wakes), messageBlocks: state?.messageBlocks,
      hosts: Object.assign(Object.create(null), Object.fromEntries(Object.entries(state?.hosts ?? {}).filter(([, entry]) => entry?.host === 'codex' && Number.isFinite(entry.at)))) };
    this.watching.clear();
  }

  /**
   * Records that Codex hosts this lead session. Saved with the receipts, since news may wait for it across a restart.
   * Sessions that lead nothing and have not said hello for a week are dropped at the same time, so the record does not
   * grow with every thread, while a session that has yet to start its first job keeps its place.
   */
  host(session: string, host: LeadHost, now = Date.now(), desktop = false): void {
    leadSession(session);
    const before = { ...this.state.hosts };
    const leading = new Set(this.subjects().filter(job => !('conversation' in job) || unread(job).length).map(job => job.lead));
    const kept = Object.entries(before).filter(([id, entry]) => id !== session && (leading.has(id) || now - entry.at < HOST_KEEP_MS));
    this.state.hosts = Object.assign(Object.create(null), Object.fromEntries(kept), { [session]: { host, at: now, ...(desktop || before[session]?.desktop ? { desktop: true as const } : {}) } });
    try {
      this.save();
    } catch (error) {
      this.state.hosts = Object.assign(Object.create(null), before);
      throw error;
    }
  }

  /**
   * A note queued in Codex waits there until the thread runs it, so the news it named needs no automatic retry:
   * a second note would only cost the lead an empty turn. The lead still reads the news itself with `status`.
   */
  settle(offer: Offer): void {
    this.offered(offer, (offers) => Math.max(offers, 2));
  }

  /** Whether every snapshot named is acknowledged, counting one whose subject is gone. */
  acknowledged(items: Item[]): boolean {
    const subjects = new Map(this.subjects().map((job) => [job.id, job]));
    return items.every((item) => subjects.get(item.jobId)?.news?.find((news) => news.seq === item.newsSeq)?.acked ?? true);
  }

  /** A note that never reached Codex leaves the automatic offer it took unspent. */
  retract(offer: Offer): void {
    this.offered(offer, (offers) => Math.max(0, offers - 1));
  }

  /** A released session can be woken by its ordinary host for any unread news. */
  releaseApp(session: string): void {
    const pending = this.pending(session);
    const counts = pending.map(({ news }) => news.offers);
    const lease = this.state.offering[session];
    for (const { news } of pending) news.offers = 0;
    delete this.state.offering[session];
    try {
      this.save();
    } catch (error) {
      pending.forEach(({ news }, i) => { news.offers = counts[i]; });
      if (lease) this.state.offering[session] = lease;
      throw error;
    }
    this.changed();
  }

  private offered(offer: Offer, count: (offers: number) => number): void {
    const items = new Set(offer.items.map((item) => `${item.jobId}\0${item.newsSeq}`));
    const changed = this.subjects().flatMap((job) => (job.news ?? []).filter((news) => items.has(`${job.id}\0${news.seq}`)));
    const before = changed.map((news) => news.offers);
    for (const news of changed) news.offers = count(news.offers);
    try {
      this.save();
    } catch (error) {
      changed.forEach((news, i) => { news.offers = before[i]; });
      throw error;
    }
  }

  /** The host a lead session said hello from, for those that do (Codex); undefined for Claude Code's. */
  hostOf(session: string): LeadHost | undefined {
    return this.state.hosts?.[session]?.host;
  }

  /** Whether the lead session said hello from the Codex desktop app. */
  desktopOf(session: string): boolean {
    return this.state.hosts?.[session]?.desktop === true;
  }

  /** The lead sessions Codex hosts that have unacknowledged news. */
  codexWaiting(): string[] {
    const hosts = this.state.hosts ?? {};
    const waiting = new Set(this.subjects().filter((job) => job.lead && hosts[job.lead]?.host === 'codex' && unread(job).length).map((job) => job.lead!));
    return [...waiting];
  }

  changed(): void {
    for (const wake of [...this.waiters]) wake();
  }

  wait(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.waiters.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted) finish();
    });
  }

  pending(session: string, ids?: string[]): { job: Subject; news: News }[] {
    leadSession(session);
    return this.subjects().filter((job) => job.lead === session && (!ids || ids.includes(job.id)))
      .flatMap((job) => unread(job).map((news) => ({ job, news })));
  }

  context(session: string): string {
    const pending = this.pending(session);
    if (!pending.length) return '';
    const ids = pending.slice(0, OFFER_ITEMS).map(({ job, news }) => `${job.id}#${news.seq}`);
    return `Crew unacknowledged news: ${ids.join(', ')}${pending.length > ids.length ? `; ${pending.length - ids.length} more` : ''}. Read with status or wait; echo received receipt ids in ack.`;
  }

  watchingNow(session: string, now = Date.now()): boolean {
    const watch = this.watching.get(session);
    return !!watch && watch.expiresAt > now && now - watch.beat < WATCH_SILENT_MS;
  }

  canWake(session: string, now = Date.now()): boolean {
    return (this.state.wakes?.[session] ?? []).filter(at => at > now - 3_600_000).length < MESSAGE_WAKES;
  }

  /** `missionOpen`: the session has a mission open, to which a pull request can be linked without its hooks running. */
  watch(session: string, deadline: number, now = Date.now(), missionOpen = false): Watch | null {
    leadSession(session);
    if (!Number.isFinite(deadline) || deadline <= now || deadline > now + HOOK_SECONDS * 1000) throw new Error('Invalid watcher deadline.');
    // Under `claude -p` an asyncRewake hook runs in the foreground, so a watcher would hold the session open for a day.
    // A pull request can still send news after its mission finishes.
    if (!missionOpen && !this.subjects().some((subject) => subject.lead === session
      && !('conversation' in subject) && ((isJob(subject) ? !isTerminal(subject) : !subject.ended) || unread(subject).length))) return null;
    const current = this.watching.get(session);
    if (current && current.expiresAt > now && now - current.beat < WATCH_SILENT_MS && current.deadline - now > WATCH_REPLACE_MS) return null;
    const watch = { generation: randomUUID(), deadline, expiresAt: Math.min(deadline, now + WATCH_MS), beat: now };
    this.watching.set(session, watch);
    this.changed();
    return { ...watch };
  }

  private watcher(session: string, generation: string, now: number): Watch {
    const watch = this.watching.get(session);
    if (!watch || watch.generation !== generation || watch.expiresAt <= now || watch.deadline <= now) throw new Error('Watcher lease expired or replaced.');
    return watch;
  }

  heartbeat(session: string, generation: string, now = Date.now()): Watch {
    const watch = this.watcher(session, generation, now);
    watch.expiresAt = Math.min(watch.deadline, now + WATCH_MS);
    watch.beat = now;
    return { ...watch };
  }

  /**
   * A watcher spends nearly all its life in a long poll, so a poll cut off before its answer most likely means
   * the process died with its Claude Code session. Let the next watcher take over now instead of after
   * WATCH_SILENT_MS. A watcher that is still alive keeps its lease with its next heartbeat unless replaced.
   */
  disconnected(session: string, generation: string): void {
    const watch = this.watching.get(session);
    if (watch?.generation === generation) watch.beat = -Infinity;
  }

  release(session: string, generation: string, now = Date.now()): void {
    this.watcher(session, generation, now);
    this.watching.delete(session);
    this.changed();
  }

  offer(session: string, options: { automatic?: boolean; skipMessages?: boolean; watcher?: string; ids?: string[]; bytes?: number; source?: Receipt['source'] } = {}, now = Date.now()): Offer | null {
    leadSession(session);
    if (options.watcher !== undefined) this.watcher(session, options.watcher, now);
    if (options.ids !== undefined && (!Array.isArray(options.ids) || options.ids.some((id) => typeof id !== 'string'))) throw new Error('job_ids must be strings.');
    const bytes = options.bytes ?? LEAD_BYTES - 512;
    if (!Number.isInteger(bytes) || bytes < 1024 || bytes > LEAD_BYTES - 512) throw new Error('Invalid digest budget.');
    const active = this.state.offering[session];
    if (options.automatic && active?.expiresAt > now) return null;
    const wake = options.automatic && options.source !== 'stop';
    const shown = new Set<string>();
    if (options.automatic) {
      for (const receipt of Object.values(this.state.receipts)) {
        if (receipt.session === session && receipt.shown && receipt.source === 'tool' && !receipt.acknowledged) {
          for (const item of receipt.items) shown.add(item.jobId);
        }
      }
    }
    const candidates = this.pending(session).filter(({ job, news }) =>
      (news.kind === 'message' ? !options.skipMessages && (!wake || this.canWake(session, now)) : !options.ids || options.ids.includes(job.id))
      && (!options.automatic || (news.kind === 'message' ? !shown.has(job.id) && news.offers === 0 && (news.messageLease ?? 0) <= now : news.offers < 2)));
    const receipt = randomUUID();
    const suffix = `\nReceipt: ${receipt} (pass as ack on your next Crew call, or call status with it)`;
    let text = 'Crew news (snapshots; use status with job_id to read the current job):';
    const selected: typeof candidates = [];
    const more = '\nMore messages pending. Call status with this receipt as ack to continue.';
    const reserve = candidates.some(item => item.news.kind === 'message') ? more : '';
    for (const item of candidates) {
      const { job, news } = item;
      // With several missions open, the lead must name the one its next call is for.
      const what = 'conversation' in job ? 'peer' : isJob(job) ? `${news.state?.toUpperCase()} · turn ${news.turn}${job.mission ? ` · mission ${job.mission}` : ''}` : `PR ${job.repo}#${job.number} · mission ${job.mission}`;
      const line = `\n[${job.id}] news ${news.seq} · ${what} · ${news.kind}${news.question ? ` · ASKS YOU [${news.question}]` : ''}${news.request ? ` · request ${news.request}` : ''}: ${news.reason}`;
      if (selected.length === OFFER_ITEMS || jsonBytes(text + line + suffix + reserve) > bytes) break;
      selected.push(item);
      text += line;
    }
    if (!selected.length) return null;
    if (candidates.slice(selected.length).some(item => item.news.kind === 'message')) text += more;
    text += suffix;
    const items = selected.map(({ job, news }) => ({ jobId: job.id, newsSeq: news.seq }));
    const previous = this.state.offering[session];
    const counts = selected.map(({ news }) => news.offers);
    const messageLeases = selected.map(({ news }) => news.messageLease);
    const before = { ...this.state.receipts };
    this.prune(now);
    this.state.receipts[receipt] = { session, items, text, at: now, ...(options.source && { source: options.source }) };
    // Peer-only offers must never delay new job news or replace a job's existing lease.
    if (selected.some(({ news }) => news.kind !== 'message')) this.state.offering[session] = { generation: receipt, expiresAt: now + OFFER_MS };
    const wakes = this.state.wakes;
    if (wake && selected.some(({ news }) => news.kind === 'message')) {
      const recent = Object.entries(wakes ?? {}).map(([id, times]) => [id, times.filter(at => at > now - 3_600_000)] as const);
      this.state.wakes = Object.assign(Object.create(null), Object.fromEntries(recent.filter(([, times]) => times.length)));
      (this.state.wakes![session] ??= []).push(now);
    }
    for (const { news } of selected) {
      if (options.automatic) news.offers++;
      else if (news.kind === 'message') news.messageLease = now + OFFER_MS;
    }
    try {
      this.save();
    } catch (error) {
      this.state.wakes = wakes;
      // Undo the prune too: a receipt dropped by an offer that was never saved must still be echoable.
      this.state.receipts = Object.assign(Object.create(null), before);
      if (previous) this.state.offering[session] = previous;
      else delete this.state.offering[session];
      selected.forEach(({ news }, i) => {
        news.offers = counts[i];
        if (news.kind === 'message') news.messageLease = messageLeases[i];
      });
      throw error;
    }
    this.changed();
    return { receipt, text, items };
  }

  /** PostToolUse confirms the host received the digest in the main loop's Crew tool result. */
  toolResponse(session: string, response: unknown): void {
    const text = typeof response === 'string' ? response : JSON.stringify(response ?? '');
    for (const [, id] of text.matchAll(/Receipt: ([\da-f-]{36})/g)) {
      const receipt = this.state.receipts[id];
      if (receipt && (text.includes(receipt.text) || text.includes(JSON.stringify(receipt.text).slice(1, -1)))) this.shown(session, id, 'tool');
    }
  }

  /** Record successful output separately from issuing a receipt, which can happen before a hook or tool is cut off. */
  shown(session: string, id: string, source: NonNullable<Receipt['source']>): void {
    const receipt = this.state.receipts[id];
    if (!receipt || receipt.session !== session || receipt.source !== source || receipt.acknowledged || receipt.shown) return;
    receipt.shown = true;
    try {
      this.save();
    } catch (error) {
      delete receipt.shown;
      throw error;
    }
  }

  /**
   * A turn boundary acknowledges what the lead was certainly shown before it. A tool result stays in the conversation
   * whatever happens next. Stop hook output reached the model only if the turn went on from it, which the next Stop
   * proves with stop_hook_active; an interrupted turn, a hook the host timed out, or a Claude Code too old to read
   * the output never gets that far, so the news stays for an explicit ack.
   */
  boundary(session: string, continued = false): boolean {
    const ids = Object.entries(this.state.receipts)
      .filter(([, r]) => r.session === session && r.shown && !r.acknowledged && (r.source === 'tool' || continued)).map(([id]) => id);
    return ids.length > 0 && this.applyAck(session, ids, false).length < ids.length;
  }

  /** Compaction may leave shown news out of the summary: it goes back to waiting for an explicit ack. */
  compacted(session: string): void {
    let changed = false;
    for (const receipt of Object.values(this.state.receipts)) {
      if (receipt.session === session && receipt.shown && !receipt.acknowledged) {
        delete receipt.shown;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /** Keeps the receipt store bounded: acknowledged receipts go first, then the oldest, past KEEP_RECEIPTS. */
  private prune(now: number): void {
    const entries = Object.entries(this.state.receipts);
    if (entries.length < KEEP_RECEIPTS) return;
    const order = entries.sort(([, a], [, b]) => Number(Boolean(b.acknowledged)) - Number(Boolean(a.acknowledged)) || (a.at ?? 0) - (b.at ?? 0));
    for (const [id, receipt] of order.slice(0, entries.length - KEEP_RECEIPTS + 1)) {
      // An unacknowledged receipt younger than a day stays: its lead may still echo it.
      if (!receipt.acknowledged && now - (receipt.at ?? 0) < 86_400_000) continue;
      delete this.state.receipts[id];
    }
  }

  /** Returns the receipt ids it could not apply: unknown, another session's, or for news this session no longer owns. */
  ack(session: string, value: unknown): string[] {
    leadSession(session);
    const ids = typeof value === 'string' ? [value] : value;
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => typeof id !== 'string')) throw new Error('ack must be a receipt id or an array of receipt ids.');
    return this.applyAck(session, [...new Set<string>(ids)], true);
  }

  private applyAck(session: string, ids: string[], explicit: boolean): string[] {
    // One pruned or mistyped id must not block the valid ones beside it; the unknown ones are reported back.
    const jobs = new Map(this.subjects().map((job) => [job.id, job]));
    // A receipt applies whole or not at all. Previously ACKed receipts survive history pruning.
    const fits = (receipt: Receipt | undefined) => receipt?.session === session && (receipt.acknowledged || receipt.items.every((item) => {
      const job = jobs.get(item.jobId);
      return job?.lead === session && Number.isSafeInteger(item.newsSeq) && item.newsSeq >= 1 && item.newsSeq <= (job.newsSeq ?? 0) && Boolean(job.news?.some((news) => news.seq === item.newsSeq));
    }));
    const ignored: string[] = [];
    const receipts: Receipt[] = [];
    for (const id of ids) {
      const receipt = this.state.receipts[id];
      if (fits(receipt)) receipts.push(receipt);
      else ignored.push(id);
    }
    if (!receipts.length) {
      if (explicit) throw new Error('Unknown receipt, another session\'s, or for news this session no longer owns.');
      return ignored;
    }
    const changed = new Map<Subject, { ackedSeq?: number; delivered?: number; acked: boolean[] }>();
    for (const receipt of receipts.filter((r) => !r.acknowledged)) {
      for (const item of receipt.items) {
        const job = jobs.get(item.jobId)!;
        changed.set(job, { ...(isJob(job) ? { ackedSeq: job.ackedSeq, delivered: job.delivered } : {}), acked: job.news!.map((news) => news.acked) });
      }
    }
    const acknowledgements = receipts.map((r) => r.acknowledged);
    const offering = this.state.offering[session];
    for (const receipt of receipts) {
      if (receipt.acknowledged) continue;
      for (const item of receipt.items) jobs.get(item.jobId)!.news!.find((news) => news.seq === item.newsSeq)!.acked = true;
      receipt.acknowledged = true;
    }
    for (const job of changed.keys()) deliveryPosition(job);
    if (offering && this.state.receipts[offering.generation]?.acknowledged) delete this.state.offering[session];
    try {
      this.save();
    } catch (error) {
      for (const [job, before] of changed) {
        if (isJob(job)) {
          job.ackedSeq = before.ackedSeq;
          job.delivered = before.delivered!;
        }
        job.news!.forEach((news, i) => { news.acked = before.acked[i]; });
      }
      receipts.forEach((receipt, i) => { receipt.acknowledged = acknowledgements[i]; });
      if (offering) this.state.offering[session] = offering;
      throw error;
    }
    this.changed();
    return ignored;
  }

  /**
   * The session that just acted on these jobs through a Crew tool owns their news from now on, as the hook that
   * saw the call reports it. This covers jobs started from the board, a lead after /clear, and a lead whose MCP
   * server could not name its session. Already-delivered news is not handed over again.
   */
  adopt(session: string, ids: unknown): string[] {
    leadSession(session);
    if (!Array.isArray(ids) || ids.length > 50 || ids.some((id) => typeof id !== 'string')) throw new Error('job_ids must be a list of job ids.');
    const jobs = this.jobs().filter((job) => ids.includes(job.id) && job.lead !== session);
    if (!jobs.length) return [];
    const before = jobs.map((job) => job.lead);
    for (const job of jobs) job.lead = session;
    try {
      this.save();
    } catch (error) {
      jobs.forEach((job, i) => { job.lead = before[i]; });
      throw error;
    }
    this.changed();
    return jobs.map((job) => job.id);
  }
}

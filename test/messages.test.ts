import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Delivery, MESSAGE_WAKES, OFFER_MS } from '../plugin/bridge/delivery.ts';
import { directory, discover, sendMessage, CONVERSATION_LIMIT, PAIR_LIMIT } from '../plugin/bridge/messages.ts';
import type { ClaudeSession } from '../plugin/bridge/claude.ts';
import type { Job } from '../plugin/bridge/jobs.ts';

function fixture() {
  const worker = { id: 'cx', agent: 'codex', state: 'running', sessionId: 'worker', project: 'a', lead: 'lead', kind: 'delegate' } as Job;
  const reviewer = { ...worker, id: 'rv', sessionId: 'review', kind: 'review' } as Job;
  const d = new Delivery(() => [worker, reviewer], () => {});
  const sessions = ['one', 'two', 'other'].map(id => ({ id, state: 'idle', cwd: id === 'other' ? 'b' : 'a' } as ClaudeSession));
  const leads = [{ session: 'app', host: 'claude', project: 'a', root: 'a', phase: '', title: 'App', state: 'idle' }];
  const peers = () => directory(d, sessions, leads, [worker, reviewer]);
  const notes: string[] = [];
  const send = (from: string, address: string, text: string, reply_to?: string) =>
    sendMessage(d, peers(), from, { address, text, reply_to }, () => {}, () => {}, async (_, note) => { notes.push(note); });
  return { d, peers, send, worker, notes };
}

const a = 'session:one', b = 'session:two';

test('discovery marks self, filters projects and reports actual wake paths', () => {
  const { d, peers } = fixture();
  const now = Date.now();
  assert.equal(d.watch('one', now + 10000, now), null);
  d.watch('one', now + 10000, now, true);
  d.host('two', 'codex');
  const list = discover(peers(), a, false);
  assert.equal(list[0].self, true);
  assert.deepEqual(list.filter(p => p.wake).map(p => p.address), [a, b, 'session:app']);
  assert.equal(list.length, 5);
  assert.equal(discover(peers(), 'job:cx', true).length, 6);
});

test('signed session news survives restart, and ack applies only to its recipient', async () => {
  const { d, send } = fixture();
  d.host('two', 'codex');
  const first = await send(a, b, 'Why 7?');
  assert.match(first.arrival, /Codex/);
  assert.deepEqual(d.codexWaiting(), ['two']);
  d.restore(structuredClone(d.state));
  const offer = d.offer('two', { ids: [], bytes: 4000 })!;
  assert.match(offer.text, /session:one .*another agent, not the user/);
  assert.ok(offer.text.includes(`Crew message(address="${a}", reply_to="${first.id}"`));
  assert.throws(() => d.ack('one', offer.receipt));
  d.ack('two', offer.receipt);
  d.restore(structuredClone(d.state));
  assert.equal(d.offer('two'), null);
  await send(b, a, 'From config', first.id);
  assert.match(d.offer('one')!.text, /From config/);
  assert.match((await send(a, 'session:app', 'Need source')).arrival, /daemon/);
  assert.match(d.offer('app', { automatic: true })!.text, /Need source/);
});

test('worker traffic never wakes the lead or answers an approval, and only reviewers initiate', async () => {
  const { d, send, worker, notes } = fixture();
  await assert.rejects(send('job:cx', 'job:rv', 'Read this'), /Reviewers/);
  const question = await send('job:rv', 'job:cx', 'Source?');
  await assert.rejects(send(a, 'job:rv', 'Forged', question.id), /reply_to/);
  await send('job:cx', 'job:rv', 'Build log', question.id);
  assert.match(notes[1], /ask_lead/);
  assert.equal(d.offer('lead'), null);
  worker.state = 'waiting';
  await assert.rejects(send(a, 'job:cx', 'approve'), /waiting/);
  worker.state = 'done';
  await assert.rejects(send(a, 'job:cx', 'Wake'), /ended/);
  await assert.rejects(send('job:cx', b, 'Stale token'), /active/);
  await assert.rejects(send(a, a, 'self'), /yourself/);
  assert.equal(notes.length, 2);
});

test('duplicates, replies and fresh threads share bounded budgets across restarts', async () => {
  const { send, d } = fixture();
  let parent: string | undefined;
  for (let i = 0; i < CONVERSATION_LIMIT; i++) parent = (await send(i % 2 ? b : a, i % 2 ? a : b, String(i), parent)).id;
  d.restore(structuredClone(d.state));
  await assert.rejects(send(a, b, 'new', parent), /Conversation limit/);
  await assert.rejects(send(a, b, ' 0 '), /Already/);
  for (let i = CONVERSATION_LIMIT; i < PAIR_LIMIT; i++) await send(a, b, String(i));
  await assert.rejects(send(b, a, 'again'), /Hourly/);
});

test('an unanswered message cannot repeatedly wake an idle peer, and a reply confirms just its parent', async () => {
  const { d, send } = fixture();
  const now = Date.now();
  const first = await send(a, b, 'One');
  await send(a, b, 'Two');
  const offer = d.offer('two', { automatic: true }, now)!;
  assert.equal(d.offer('two', { automatic: true }, now + OFFER_MS), null);
  await send(b, a, 'Answer', first.id);
  assert.deepEqual(d.pending('two').map(p => p.job.id), [offer.items[1].jobId]);
  d.ack('two', offer.receipt);
  assert.equal(d.pending('two').length, 0);
});

test('a peer digest never postpones job delivery and does not wake its reader during the tool lease', async () => {
  const { d, send, worker } = fixture();
  const now = Date.now();
  await send(a, b, 'What changed?');
  const peer = d.offer('two', { source: 'tool' }, now)!;
  assert.equal(d.offer('two', { automatic: true }, now + 1), null);
  worker.lead = 'two';
  worker.newsSeq = 1;
  worker.news = [{ kind: 'done', seq: 1, eventSeq: 1, acked: false, offers: 0, reason: 'job' }];
  const job = d.offer('two', { automatic: true }, now + 2)!;
  assert.deepEqual(job.items, [{ jobId: worker.id, newsSeq: 1 }]);
  d.ack('two', peer.receipt);
  assert.equal(worker.news[0].acked, false);
  assert.equal(d.state.offering.two.generation, job.receipt);
});

test('wake cap survives restart and leaves manual delivery and job news available', async () => {
  const { d, send, worker } = fixture();
  const now = Date.now();
  for (let i = 0; i < MESSAGE_WAKES; i++) {
    await send(a, b, String(i));
    const offer = d.offer('two', { automatic: true }, now + i * OFFER_MS)!;
    d.ack('two', offer.receipt);
  }
  d.restore(structuredClone(d.state));
  await send(a, b, 'pending');
  const later = now + MESSAGE_WAKES * OFFER_MS;
  assert.equal(d.offer('two', { automatic: true }, later), null);
  worker.lead = 'two';
  worker.newsSeq = 1;
  worker.news = [{ kind: 'done', seq: 1, eventSeq: 1, acked: false, offers: 0, reason: 'job' }];
  const job = d.offer('two', { automatic: true }, later)!;
  assert.deepEqual(job.items, [{ jobId: 'cx', newsSeq: 1 }]);
  d.ack('two', job.receipt);
  assert.match(d.offer('two')!.text, /pending/);
  assert.equal(d.canWake('two', now + 3600000), true);
});

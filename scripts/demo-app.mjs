// Opens the macOS app on made-up projects, missions, and jobs, for screenshots of the app.
// A small stand-in daemon serves the state from a throwaway Crew home, so the real daemon and ~/.crew are untouched.
//
//   node scripts/demo-app.mjs [--app /Applications/Crew.app] [--port 47690] [--no-app]
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1];
};
const appPath = path.resolve(arg('--app', '/Applications/Crew.app'));
const port = Number(arg('--port', 47690));
// The stand-in reports the launched app's own version, so the app takes it for a current daemon.
const version = (() => {
  try {
    return execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(appPath, 'Contents/Info.plist')],
      { encoding: 'utf8' }).trim();
  } catch {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  }
})();
const home = path.join(os.tmpdir(), 'crew-demo-home');
fs.mkdirSync(home, { recursive: true });
const token = crypto.randomBytes(32).toString('hex');
fs.writeFileSync(path.join(home, 'token'), token + '\n', { mode: 0o600 });
fs.writeFileSync(path.join(home, 'daemon.json'), JSON.stringify({ pid: process.pid, port, version }));
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ notify: false }));

const START = Date.now();
const M = 60_000;
const ago = (minutes) => START - minutes * M;
const ROOT = '/Users/alex/Code';
const p = (name) => `${ROOT}/${name}`;

// ── Jobs ────────────────────────────────────────────────────────────────────────────────────────────────────────
let seq = 0;
const job = (o) => {
  const running = o.state === 'running' || o.state === 'waiting';
  const prefix = { codex: 'cx', antigravity: 'ag', claude: 'cl' }[o.agent];
  const id = o.id ?? `${prefix}-${crypto.randomBytes(3).toString('hex')}`;
  const project = p(o.project);
  const files = o.files ?? [];
  return {
    id, kind: o.kind ?? 'delegate', role: o.role ?? o.kind ?? 'delegate', preset: null, agent: o.agent,
    title: o.title, ask: o.ask, state: o.state, phase: o.phase ?? (running ? '' : o.state), repo: project, project, root: project,
    mission: o.mission, missionStep: o.step, cwd: running ? `${os.homedir()}/.crew/worktrees/${o.project}-${id}` : project,
    // A finished job keeps its worktree until the lead merges it, which the overview counts as finished.
    worktree: (running || o.unmerged) && o.kind !== 'review'
      ? { path: `${os.homedir()}/.crew/worktrees/${o.project}-${id}`, branch: `crew-${id}`, base: 'a41c9e2f7b30' } : null,
    sandbox: 'workspace-write', nativeReview: null, targets: [], sessionId: crypto.randomUUID(),
    model: o.model, resolvedModel: o.resolvedModel, resolvedEffort: o.effort ?? 'medium', tier: 'standard',
    createdAt: ago(o.started), activeAt: running ? START - 4000 : ago(o.ended), endedAt: running ? null : ago(o.ended),
    turns: o.turns ?? 1, stalled: false, waiting: o.waiting ? { id: crypto.randomUUID(), ...o.waiting, since: ago(o.waiting.since) } : null,
    report: o.report ?? '', outcome: running ? undefined : 'done',
    result: running ? null : { files, stat: o.stat ?? '', commit: o.commit ?? null, outOfScope: [] },
    rounds: o.commit ? [{ turn: 1, commit: o.commit, files, stat: o.stat ?? '', state: 'kept', at: ago(o.ended) }] : [],
    notes: [], error: null, tokens: o.tokens,
    tokenUse: { input: Math.round(o.tokens * 0.96), cachedInput: Math.round(o.tokens * 0.8), output: Math.round(o.tokens * 0.04), turn: o.tokens },
    context: { used: Math.round(o.tokens / 6), size: o.agent === 'antigravity' ? 1_048_576 : 400_000 },
    exchange: [{ turn: 1, from: 'lead', text: o.brief ?? o.title, at: ago(o.started) }],
    seq: ++seq, delivered: running || o.unmerged ? seq - 1 : seq,
  };
};
const codex = { agent: 'codex', model: 'gpt-6.2-sol', resolvedModel: 'gpt-6.2-sol' };
const agy = { agent: 'antigravity', model: 'hydrogen', resolvedModel: 'gemini-4-hydrogen' };
const sonnet = { agent: 'claude', model: 'sonnet', resolvedModel: 'claude-sonnet-5-5' };

const jobs = [
  // Add Apple Pay to checkout
  job({ ...codex, mission: 'm-applepay', project: 'acme-storefront', step: 1, title: 'Payment sheet and token exchange', state: 'done', unmerged: true,
    started: 52, ended: 31, tokens: 186_400, commit: '3f9a2c1', stat: '6 files changed, 412 insertions(+), 38 deletions(-)',
    files: ['src/checkout/ApplePayButton.tsx', 'src/checkout/payment-sheet.ts', 'src/api/tokens.ts', 'src/api/tokens.test.ts', 'src/checkout/index.ts', 'README.md'],
    report: '## Outcome\ndone\n\n## Summary\nAdded the Apple Pay sheet and exchanged its token on the server. The card form still loads when Apple Pay is unavailable.' }),
  job({ ...codex, mission: 'm-applepay', project: 'acme-storefront', step: 2, kind: 'review', title: 'Cross-review of the checkout branch',
    state: 'running', phase: 'Reproducing a declined-card path', started: 10, tokens: 64_200 }),
  job({ ...agy, mission: 'm-applepay', project: 'acme-storefront', step: 4, kind: 'polish', title: 'Checkout error messages and button labels',
    state: 'running', phase: 'Rewording the declined-card message', started: 7, tokens: 18_900 }),
  // Migrate invoices to the new ledger
  job({ ...codex, mission: 'm-ledger', project: 'billing-api', step: 1, title: 'Move one invoice type to ledger entries', state: 'done',
    started: 128, ended: 92, tokens: 241_700, commit: 'b7d104e', stat: '9 files changed, 538 insertions(+), 121 deletions(-)',
    files: ['src/ledger/entries.ts', 'src/ledger/entries.test.ts', 'src/invoices/one-time.ts', 'migrations/0042_ledger_entries.sql'] }),
  job({ ...codex, mission: 'm-ledger', project: 'billing-api', step: 2, title: 'Backfill historical invoices into the ledger',
    state: 'waiting', phase: 'needs approval', started: 39, tokens: 97_300,
    waiting: { type: 'approval', since: 3, reason: 'Run `npm run db:backfill -- --env staging` to copy 48,120 historical invoices into ledger entries.' } }),
  job({ ...codex, mission: 'm-ledger', project: 'billing-api', step: 2, title: 'Split ledger writes out of the invoice service',
    state: 'running', phase: 'Running the invoice tests', started: 23, tokens: 71_800 }),
  job({ ...sonnet, mission: 'm-ledger', project: 'billing-api', step: 2, title: 'Reconcile ledger totals against Stripe payouts',
    state: 'running', phase: 'Comparing November payouts', started: 17, tokens: 52_400 }),
  // Rewrite the getting started guide
  job({ ...agy, mission: 'm-guide', project: 'docs-site', step: 1, kind: 'polish', title: 'Getting started guide, first-run section',
    state: 'running', phase: 'Tightening the install steps', started: 15, tokens: 41_700 }),
  // Offline mode, led from Codex
  job({ ...sonnet, mission: 'm-offline', project: 'field-app', step: 1, title: 'Sync queue for offline edits',
    state: 'running', phase: 'Writing the conflict-resolution tests', started: 26, tokens: 133_500 }),
  // Finished outside any mission
  job({ ...codex, project: 'acme-storefront', kind: 'review', title: 'Review the search index rebuild', state: 'done', unmerged: true,
    started: 41, ended: 24, tokens: 88_100, report: '## Verdict\napprove with fixes\n\nOne major finding: the rebuild drops products added during the run.' }),
  job({ ...agy, project: 'field-app', kind: 'polish', title: 'README install and sign-in steps', state: 'done', unmerged: true,
    started: 58, ended: 47, tokens: 16_300, commit: '2c7e915', stat: '1 file changed, 24 insertions(+), 31 deletions(-)', files: ['README.md'] }),
  job({ ...codex, project: 'billing-api', kind: 'review', ask: true, title: 'Which services still read the legacy invoices table?', state: 'done',
    started: 80, ended: 74, tokens: 31_900, report: 'Three: reports, dunning, and the nightly export.' }),
  // Finished
  job({ ...codex, mission: 'm-idempotency', project: 'acme-storefront', step: 1, title: 'Idempotency keys for payment requests', state: 'done',
    started: 230, ended: 186, tokens: 204_900, commit: '9e01b6d', stat: '5 files changed, 261 insertions(+), 17 deletions(-)',
    files: ['src/api/payments.ts', 'src/api/idempotency.ts', 'src/api/idempotency.test.ts'] }),
  job({ ...agy, mission: 'm-idempotency', project: 'acme-storefront', step: 2, kind: 'review', title: 'Cross-review of idempotency keys', state: 'done',
    started: 184, ended: 171, tokens: 58_300, report: '## Verdict\napprove\n\nNo blocking findings. Retries with the same key return the first response.' }),
  job({ ...codex, mission: 'm-ratelimit', project: 'billing-api', step: 1, title: 'Token bucket limiter for the public API', state: 'done',
    started: 300, ended: 248, tokens: 176_200, commit: 'c52e8af', stat: '7 files changed, 344 insertions(+), 12 deletions(-)',
    files: ['src/middleware/rate-limit.ts', 'src/middleware/rate-limit.test.ts', 'src/server.ts'] }),
  job({ ...agy, mission: 'm-ratelimit', project: 'billing-api', step: 3, kind: 'polish', title: 'Rate limit error responses and docs', state: 'done',
    started: 112, ended: 98, tokens: 22_600, commit: 'e71b0c4', stat: '2 files changed, 18 insertions(+), 9 deletions(-)',
    files: ['docs/api/rate-limits.md', 'src/middleware/messages.ts'] }),
  job({ ...codex, mission: 'm-darkmode', project: 'design-system', step: 1, title: 'Dark mode color tokens', state: 'done',
    started: 1300, ended: 1240, tokens: 158_000, commit: '4ad93f0', stat: '11 files changed, 486 insertions(+), 203 deletions(-)',
    files: ['tokens/color.json', 'tokens/color.dark.json', 'scripts/build-tokens.ts'] }),
  job({ ...codex, mission: 'm-passkeys', project: 'auth-service', step: 1, title: 'Passkey registration and sign-in', state: 'done',
    started: 520, ended: 455, tokens: 212_300, commit: '81fe3a7', stat: '8 files changed, 397 insertions(+), 44 deletions(-)',
    files: ['src/webauthn/register.ts', 'src/webauthn/verify.ts', 'src/webauthn/verify.test.ts', 'src/routes/session.ts'] }),
  job({ ...sonnet, mission: 'm-passkeys', project: 'auth-service', step: 2, kind: 'review', title: 'Cross-review of passkey sign-in', state: 'done',
    started: 450, ended: 431, tokens: 61_000, report: '## Verdict\napprove\n\nChallenges expire after five minutes and are single use.' }),
  job({ ...codex, mission: 'm-batching', project: 'analytics-pipeline', step: 1, title: 'Batch event ingestion every ten seconds', state: 'done',
    started: 760, ended: 702, tokens: 167_800, commit: 'd4c2b19', stat: '6 files changed, 288 insertions(+), 97 deletions(-)',
    files: ['ingest/batcher.py', 'ingest/batcher_test.py', 'ingest/writer.py'] }),
  job({ ...codex, mission: 'm-pricing', project: 'marketing-site', step: 1, title: 'Pricing table with yearly billing', state: 'done',
    started: 1500, ended: 1452, tokens: 94_600, commit: '5a08e6c', stat: '4 files changed, 176 insertions(+), 52 deletions(-)',
    files: ['app/pricing/page.tsx', 'app/pricing/PlanCard.tsx', 'content/plans.json'] }),
  job({ ...agy, mission: 'm-pricing', project: 'marketing-site', step: 2, kind: 'polish', title: 'Pricing page headlines and plan names', state: 'done',
    started: 1446, ended: 1431, tokens: 14_200, commit: '0be71d2', stat: '1 file changed, 19 insertions(+), 23 deletions(-)', files: ['content/plans.json'] }),
  job({ ...codex, mission: 'm-cluster', project: 'infra', step: 1, title: 'Move staging to the new cluster', state: 'done',
    started: 2900, ended: 2810, tokens: 143_900, commit: '7f3e90a', stat: '12 files changed, 311 insertions(+), 268 deletions(-)',
    files: ['terraform/staging/main.tf', 'terraform/staging/cluster.tf', 'k8s/staging/ingress.yaml'] }),
  job({ ...codex, mission: 'm-reco-cache', project: 'recommender', step: 1, title: 'Cache recommendations per user for an hour', state: 'done',
    started: 3400, ended: 3352, tokens: 121_500, commit: 'a9d5f43', stat: '5 files changed, 203 insertions(+), 31 deletions(-)',
    files: ['service/cache.py', 'service/cache_test.py', 'service/api.py'] }),
  job({ ...sonnet, mission: 'm-completions', project: 'cli', step: 1, title: 'Shell completions for zsh and fish', state: 'done',
    started: 4300, ended: 4262, tokens: 72_800, commit: '3c61b8e', stat: '4 files changed, 244 insertions(+), 3 deletions(-)',
    files: ['src/completions/zsh.ts', 'src/completions/fish.ts', 'src/commands/completion.ts'] }),
];

// ── Missions ────────────────────────────────────────────────────────────────────────────────────────────────────
const mission = (o) => ({
  project: p(o.project), root: p(o.project), state: 'active', outcome: '', endedAt: null, lead: 'claude',
  createdAt: ago(o.started), updatedAt: ago(o.updated ?? 1), ...o, stage: o.stages[o.stageIndex],
  ...(o.ended != null ? { endedAt: ago(o.ended), updatedAt: ago(o.ended) } : {}), started: undefined, updated: undefined, ended: undefined,
  project: p(o.project), root: p(o.project),
});
const missions = [
  mission({ id: 'm-ledger', title: 'Migrate invoices to the new ledger', project: 'billing-api', owner: 'lead-ledger', started: 139, preset: 'best',
    stages: ['plan', 'implement', 'implement', 'cross-review', 'fix', 'final'], labels: [null, 'Sample', 'The rest', null, null, null], stageIndex: 2,
    tasks: [
      { id: 'sample', title: 'Move one invoice type to ledger entries', state: 'done', result: 'Ledger totals match invoices for 30 days of one-time invoices.' },
      { id: 'backfill', title: 'Backfill historical invoices', after: ['sample'], state: 'doing' },
      { id: 'split', title: 'Split ledger writes out of the invoice service', after: ['sample'], state: 'doing' },
      { id: 'reconcile', title: 'Reconcile totals against payouts', after: ['sample'], state: 'doing' },
      { id: 'cutover', title: 'Switch reads to the ledger', after: ['backfill', 'split', 'reconcile'], state: 'todo' },
    ] }),
  mission({ id: 'm-applepay', title: 'Add Apple Pay to checkout', project: 'acme-storefront', owner: 'lead-applepay', started: 59,
    stages: ['plan', 'implement', 'cross-review', 'fix', 'polish', 'final'], stageIndex: 2,
    notes: [{ text: 'Keep the existing card form as the fallback.', at: ago(48) }],
    tasks: [
      { id: 'sheet', title: 'Payment sheet and token exchange', state: 'done', result: 'Sandbox payment completes end to end.' },
      { id: 'fallback', title: 'Card form fallback', state: 'doing' },
      { id: 'copy', title: 'Checkout error messages', state: 'doing' },
    ] }),
  mission({ id: 'm-guide', title: 'Rewrite the getting started guide', project: 'docs-site', owner: 'lead-guide', started: 42,
    stages: ['implement', 'polish', 'final'], stageIndex: 1 }),
  mission({ id: 'm-offline', title: 'Offline mode for the field app', project: 'field-app', owner: 'lead-offline', lead: 'codex', started: 34,
    stages: ['plan', 'implement', 'cross-review', 'fix', 'final'], stageIndex: 1,
    tasks: [
      { id: 'queue', title: 'Sync queue for offline edits', state: 'doing' },
      { id: 'cache', title: 'Cache the job list on device', state: 'doing' },
    ] }),
  mission({ id: 'm-ratelimit', title: 'Rate limit the public API', project: 'billing-api', owner: 'lead-old-1', started: 310, ended: 62,
    stages: ['implement', 'cross-review', 'fix', 'polish', 'final'], stageIndex: 4, state: 'done', doneByLead: true,
    outcome: 'Public API now limits each key to 600 requests a minute, with a Retry-After header.',
    summary: 'Added a token bucket limiter per API key. Tests and a load run on staging pass.' }),
  mission({ id: 'm-idempotency', title: 'Idempotency keys for payments', project: 'acme-storefront', owner: 'lead-old-2', started: 240, ended: 165,
    stages: ['implement', 'cross-review', 'final'], stageIndex: 2, state: 'done', doneByLead: true,
    outcome: 'Payment requests accept an Idempotency-Key and replay the first response on retry.' }),
  mission({ id: 'm-darkmode', title: 'Dark mode color tokens', project: 'design-system', owner: 'lead-old-3', started: 1320, ended: 1230,
    stages: ['implement', 'cross-review', 'final'], stageIndex: 2, state: 'done', doneByLead: true,
    outcome: 'Every color token has a dark value, and contrast checks pass.' }),
  mission({ id: 'm-passkeys', title: 'Passkey sign-in', project: 'auth-service', owner: 'lead-old-4', started: 530, ended: 420,
    stages: ['implement', 'cross-review', 'final'], stageIndex: 2, state: 'done', doneByLead: true,
    outcome: 'Users can register a passkey and sign in with it; passwords still work.' }),
  mission({ id: 'm-batching', title: 'Batch event ingestion', project: 'analytics-pipeline', owner: 'lead-old-5', started: 770, ended: 690,
    stages: ['implement', 'final'], stageIndex: 1, state: 'done', doneByLead: true,
    outcome: 'Events are written in ten-second batches, cutting warehouse writes by 94%.' }),
  mission({ id: 'm-pricing', title: 'Pricing page refresh', project: 'marketing-site', owner: 'lead-old-6', started: 1510, ended: 1425,
    stages: ['implement', 'polish', 'final'], stageIndex: 2, state: 'done', doneByLead: true,
    outcome: 'The pricing page shows monthly and yearly prices side by side.' }),
  mission({ id: 'm-cluster', title: 'Move staging to the new cluster', project: 'infra', owner: 'lead-old-7', started: 2920, ended: 2790,
    stages: ['plan', 'implement', 'final'], stageIndex: 2, state: 'done', doneByLead: true,
    outcome: 'Staging runs on the new cluster; the old one is drained.' }),
  mission({ id: 'm-reco-cache', title: 'Cache recommendations', project: 'recommender', owner: 'lead-old-8', started: 3410, ended: 3340,
    stages: ['implement', 'final'], stageIndex: 1, state: 'done', doneByLead: true,
    outcome: 'Recommendation latency at p95 fell from 840 ms to 120 ms.' }),
  mission({ id: 'm-completions', title: 'Shell completions', project: 'cli', owner: 'lead-old-9', started: 4310, ended: 4250,
    stages: ['implement', 'final'], stageIndex: 1, state: 'done', doneByLead: true,
    outcome: 'The CLI completes commands and flags in zsh and fish.' }),
];

const pulls = [
  { id: 'pr-a2c914', url: 'https://github.com/acme/storefront/pull/214', repo: 'acme/storefront', number: 214, title: 'Add Apple Pay to checkout',
    mission: 'm-applepay', state: 'open', checks: 'pending', review: 'review_required', conflict: false, checkedAt: START - 30_000 },
  { id: 'pr-5be088', url: 'https://github.com/acme/billing-api/pull/88', repo: 'acme/billing-api', number: 88, title: 'Rate limit the public API',
    mission: 'm-ratelimit', state: 'merged', ended: true, checks: 'passing', review: 'approved', conflict: false, checkedAt: ago(62) },
];

// ── Lead sessions ───────────────────────────────────────────────────────────────────────────────────────────────
const session = (o) => ({
  cwd: p(o.project), root: p(o.project), waitingFor: null, inTool: false, stalled: false,
  startedAt: ago(o.started), activeAt: START - 2000, agents: [], workflows: [], ...o, project: undefined, started: undefined,
});
const claude = [
  session({ id: 'lead-applepay', project: 'acme-storefront', mission: 'm-applepay', title: 'Apple Pay checkout', state: 'working',
    phase: 'Reading the cross-review findings', inTool: true, started: 59,
    agents: [{ id: 'sa-1', type: 'crew:self-reviewer', title: 'Self-review of the checkout change', phase: 'Read', inTool: true, startedAt: ago(4), activeAt: START - 3000 }] }),
  session({ id: 'lead-ledger', project: 'billing-api', mission: 'm-ledger', title: 'Ledger migration', state: 'working',
    phase: 'Merging the sample into main', started: 139 }),
  session({ id: 'lead-guide', project: 'docs-site', mission: 'm-guide', title: 'Getting started rewrite', state: 'waiting',
    phase: 'Waiting for you', waitingFor: 'Approve the new section order?', waitingId: 'w-guide', waitingSince: ago(6), started: 42,
    ask: { questions: [{ header: 'Order', question: 'Approve the new section order?', options: ['Install, first job, board', 'Keep the current order'] }] } }),
  session({ id: 'lead-offline', host: 'codex', project: 'field-app', mission: 'm-offline', title: 'Offline mode', state: 'working',
    phase: 'Planning the on-device cache', started: 34 }),
  session({ id: 'lead-tokens', project: 'design-system', title: 'Spacing scale audit', state: 'idle', phase: '', started: 95 }),
];

// ── Activity ────────────────────────────────────────────────────────────────────────────────────────────────────
const byTitle = (title) => jobs.find((found) => found.title === title);
const event = (minutes, agent, kind, detail, o = {}) => ({ ts: new Date(ago(minutes)).toISOString(), agent, kind, detail, ...o });
const events = [
  event(139, 'claude', 'started', 'Plan the ledger migration in three stops', { session_id: 'lead-ledger', project: p('billing-api') }),
  event(128, 'codex', 'started', 'Started in an isolated worktree', { job_id: byTitle('Move one invoice type to ledger entries').id, project: p('billing-api') }),
  event(92, 'codex', 'done', '9 files changed, 538 insertions(+), 121 deletions(-)', { job_id: byTitle('Move one invoice type to ledger entries').id, project: p('billing-api') }),
  event(62, 'claude', 'done', 'Merged #88 and closed the rate limit mission', { session_id: 'lead-old-1', project: p('billing-api') }),
  event(59, 'claude', 'started', 'Add Apple Pay to checkout', { session_id: 'lead-applepay', project: p('acme-storefront') }),
  event(52, 'codex', 'started', 'Started in an isolated worktree', { job_id: byTitle('Payment sheet and token exchange').id, project: p('acme-storefront') }),
  event(42, 'claude', 'started', 'Rewrite the getting started guide', { session_id: 'lead-guide', project: p('docs-site') }),
  event(39, 'codex', 'started', 'Started in an isolated worktree', { job_id: byTitle('Backfill historical invoices into the ledger').id, project: p('billing-api') }),
  event(31, 'codex', 'done', '6 files changed, 412 insertions(+), 38 deletions(-)', { job_id: byTitle('Payment sheet and token exchange').id, project: p('acme-storefront') }),
  event(26, 'claude', 'started', 'Sync queue for offline edits', { job_id: byTitle('Sync queue for offline edits').id, project: p('field-app') }),
  event(23, 'codex', 'started', 'Split ledger writes out of the invoice service', { job_id: byTitle('Split ledger writes out of the invoice service').id, project: p('billing-api') }),
  event(15, 'antigravity', 'started', 'Getting started guide, first-run section', { job_id: byTitle('Getting started guide, first-run section').id, project: p('docs-site') }),
  event(10, 'codex', 'started', 'Cross-review of the checkout branch', { job_id: byTitle('Cross-review of the checkout branch').id, project: p('acme-storefront') }),
  event(7, 'antigravity', 'started', 'Checkout error messages and button labels', { job_id: byTitle('Checkout error messages and button labels').id, project: p('acme-storefront') }),
  event(6, 'claude', 'waiting', 'Approve the new section order?', { session_id: 'lead-guide', project: p('docs-site') }),
  event(3, 'codex', 'waiting', 'Run `npm run db:backfill -- --env staging`', { job_id: byTitle('Backfill historical invoices into the ledger').id, project: p('billing-api') }),
].map((entry, index) => ({ seq: index + 1, ...entry }));

// ── Settings and usage ──────────────────────────────────────────────────────────────────────────────────────────
const roleInfo = [
  { role: 'delegate', kind: 'delegate', label: 'Implementation', summary: 'Builds separable pieces of a change.' },
  { role: 'refactor', kind: 'delegate', parent: 'delegate', label: 'Refactoring', summary: 'Restructures code without changing what it does.' },
  { role: 'release', kind: 'delegate', parent: 'delegate', label: 'Release preparation', summary: 'Prepares a release.' },
  { role: 'debate', kind: 'review', label: 'Debate', summary: 'Argues a decision through.' },
  { role: 'review', kind: 'review', label: 'Cross-review', summary: 'Reviews another agent\'s change.' },
  { role: 'verify', kind: 'review', parent: 'review', label: 'Review that runs the app', summary: 'Runs the app to check a change.' },
  { role: 'fix', kind: 'delegate', parent: 'delegate', label: 'Fix', summary: 'Fixes what a review found.' },
  { role: 'polish', kind: 'polish', label: 'Wording', summary: 'Polishes interface text and docs.' },
];
const roles = {
  delegate: { agents: ['codex', 'claude'] }, refactor: { agents: ['codex', 'claude'] }, release: { agents: ['codex', 'claude'] },
  debate: { agents: ['codex', 'antigravity', 'claude'] }, review: { agents: ['codex', 'antigravity', 'claude'] },
  verify: { agents: ['codex', 'antigravity', 'claude'] }, fix: { agents: ['codex', 'claude'] }, polish: { agents: ['antigravity'] },
};
const windowOf = (key, kind, usedRatio, resetMinutes, durationSec, group = null) =>
  ({ key, kind, group, usedRatio, resetTime: resetMinutes == null ? null : START + resetMinutes * M, durationSec, projectedExhaustion: null, status: 'ok' });
const usage = {
  source: 'agentgauge', generatedAt: START,
  providers: [
    { agent: 'claude', plan: 'Max', capturedAt: START, status: 'ok', reason: '', decidingKeys: ['fiveHour', 'weekly'], windows: [
      windowOf('fiveHour', 'fiveHour', 0.38, 142, 18_000), windowOf('weekly', 'weekly', 0.61, 4_260, 604_800)] },
    { agent: 'codex', plan: 'Pro', capturedAt: START, status: 'ok', reason: '', decidingKeys: ['fiveHour', 'weekly'], windows: [
      windowOf('fiveHour', 'fiveHour', 0.54, 94, 18_000), windowOf('weekly', 'weekly', 0.32, 5_700, 604_800)] },
    { agent: 'antigravity', plan: 'Pro', capturedAt: START, status: 'ok', reason: '', decidingKeys: ['gemini-weekly'], windows: [
      windowOf('gemini-weekly', 'weekly', 0.12, 8_100, 604_800, 'Gemini'), windowOf('gemini-5h', 'fiveHour', 0.08, 211, 18_000, 'Gemini')] },
  ],
};
const efforts = ['low', 'medium', 'high', 'xhigh'];
const agents = {
  codex: { name: 'Codex', idPrefix: 'cx', resume: 'codex resume', reviewerRunsGit: true, readOnlyScratch: true, enabled: true,
    models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts }, { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', efforts }] },
  antigravity: { name: 'Antigravity', idPrefix: 'ag', resume: 'agy --conversation', reviewerRunsGit: false, readOnlyScratch: false, enabled: true,
    models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts }] },
};
const score = (model, agent, value, samples, status) => ({
  model, agent, score: value, build: value, fix: null, samples, buildSamples: samples, fixSamples: 0, reviewSamples: 0,
  items: { correctness: value, brief: null, report: null, findings: null }, ratings: 0, status, summary: '',
  difficulty: { routine: 1, standard: samples - 3, hard: 2 }, lastAt: START, consolidate: false, adoption: null,
});

const state = {
  version, notifications: { enabled: false, onDone: false }, stallSeconds: 300,
  jobs, missions, pulls, claude, limits: { codex: null }, agents, roles, roleSettings: {}, roleInfo, usage,
  preset: 'balanced',
  presets: {
    economy: { codex: { effort: 'low' }, claude: { effort: 'low' }, subagentModel: 'haiku', subagentMax: 'sonnet', maxTier: 'standard' },
    balanced: { codex: { effort: 'medium' }, claude: { effort: 'medium' }, subagentModel: 'sonnet' },
    best: { codex: { effort: 'high' }, claude: { effort: 'high' }, subagentModel: 'inherit' },
  },
  peerRatings: true, progressCards: false, language: 'en', turnTokenBudget: null,
  projects: {
    // Pinned a few days ago, in this order.
    [p('acme-storefront')]: { icon: 'cart', pinned: ago(4 * 1440) }, [p('billing-api')]: { icon: 'creditcard', pinned: ago(3 * 1440) },
    [p('field-app')]: { icon: 'iphone', pinned: ago(2 * 1440) },
    [p('docs-site')]: { icon: 'book' }, [p('design-system')]: { icon: 'paintpalette' }, [p('auth-service')]: { icon: 'lock' },
    [p('analytics-pipeline')]: { icon: 'chart.bar' }, [p('marketing-site')]: { icon: 'globe' }, [p('infra')]: { icon: 'server.rack' },
    [p('recommender')]: { icon: 'brain' }, [p('cli')]: { icon: 'apple.terminal' },
  },
  modelScores: [
    score('gpt-6.2-sol', 'codex', 8.7, 14, 'settled'), score('claude-sonnet-5-5', 'claude', 8.9, 11, 'settled'),
    score('gemini-4-hydrogen', 'antigravity', 8.2, 9, 'settled'), score('gpt-6.2-astra', 'codex', 8.4, 5, 'on trial'),
  ],
  events,
};

// ── Stand-in daemon ─────────────────────────────────────────────────────────────────────────────────────────────
const streams = new Set();
const snapshot = () => ({ ...state, now: Date.now() });
const send = (type, data) => { for (const stream of streams) stream.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); };
const diff = `diff --git a/src/checkout/payment-sheet.ts b/src/checkout/payment-sheet.ts
@@ -12,6 +12,18 @@ export async function startCheckout(cart: Cart) {
-  return showCardForm(cart);
+  if (!(await applePayAvailable())) return showCardForm(cart);
+  const session = new ApplePaySession(3, paymentRequest(cart));
+  session.onpaymentauthorized = async ({ payment }) => {
+    const result = await exchangeToken(payment.token);
+    session.completePayment(result.ok ? STATUS_SUCCESS : STATUS_FAILURE);
+  };
+  session.begin();
`;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let body = {};
  if (req.method === 'POST') {
    let text = '';
    for await (const chunk of req) text += chunk;
    try { body = JSON.parse(text || '{}'); } catch { body = {}; }
  }
  const json = (data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (url.pathname === '/api/health') {
    const challenge = url.searchParams.get('challenge');
    const proof = challenge ? crypto.createHmac('sha256', token).update(`crew-health:${challenge}`).digest('hex') : undefined;
    return json({ name: 'crew', version, pid: process.pid, active: 0, ...(proof ? { proof } : {}) });
  }
  if (req.headers.authorization !== `Bearer ${token}`) return json({ error: 'unauthorized' }, 401);
  if (url.pathname === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    streams.add(res);
    res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    res.on('close', () => { clearInterval(heartbeat); streams.delete(res); });
    return;
  }
  if (url.pathname === '/api/state') return json(snapshot());
  if (url.pathname === '/api/desktop/heartbeat') return json({ completionNotifications: false, from: Date.now(), until: Date.now() + 15_000 });
  if (url.pathname === '/api/setup') return json({ items: [], packaged: true, registering: false, registration: { ok: true, detail: '' } });
  if (url.pathname === '/api/issues') return json({ project: url.searchParams.get('project') ?? '', repo: null, issues: [], checkedAt: Date.now() });
  if (url.pathname === '/api/instructions') return json({ text: 'Prefer small, reviewable changes.\n', file: `${ROOT}/.crew/instructions.md` });
  if (url.pathname === '/api/language') { state.language = body.language ?? null; send('language', { language: state.language }); return json({ language: state.language }); }
  if (url.pathname === '/api/preset') { state.preset = body.preset ?? null; return json({ preset: state.preset, presets: state.presets }); }
  if (url.pathname === '/api/project-settings') {
    const before = state.projects[body.project];
    const settings = { ...before, ...body.changes };
    // As the daemon stores a pin: the time of the first one, kept until the project is unpinned.
    if (settings.pinned === true) settings.pinned = before?.pinned ?? Date.now();
    for (const [key, value] of Object.entries(settings)) if (value === null || value === false) delete settings[key];
    state.projects = { ...state.projects, [body.project]: settings };
    send('projects', state.projects);
    return json({ projects: state.projects });
  }
  const match = /^\/api\/jobs\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname);
  if (match) {
    const found = jobs.find((entry) => entry.id === match[1]);
    if (!found) return json({ error: 'Job not found' }, 404);
    if (match[2] === 'events') return json(events.filter((entry) => entry.job_id === found.id));
    if (match[2] === 'diff') return json({ diff });
    if (match[2] === 'reply' && found.waiting) {
      // Approving or answering lets the job carry on, as a worker would.
      Object.assign(found, { state: 'running', waiting: null, phase: 'Backfilling invoices on staging', activeAt: Date.now() });
      send('job', found);
    }
    return json(req.method === 'GET' ? { ...found, prompt: found.exchange[0].text } : found);
  }
  const missionMatch = /^\/api\/missions\/([^/]+)$/.exec(url.pathname);
  if (missionMatch) {
    const found = missions.find((entry) => entry.id === missionMatch[1]);
    if (!found) return json({ error: 'Mission not found' }, 404);
    return json(found);
  }
  json({ error: 'Not available in the demo' }, 400);
});

let app;
const quit = () => { app?.kill('SIGTERM'); server.close(); process.exit(0); };
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
server.listen(port, '127.0.0.1', () => {
  console.log(`Demo daemon ${version} on http://127.0.0.1:${port}, home ${home}`);
  if (process.argv.includes('--no-app')) return;
  app = spawn(path.join(appPath, 'Contents/MacOS/Crew'), [], {
    stdio: 'inherit',
    env: { ...process.env, CREW_HOME: home, CREW_PORT: String(port), CREW_ATTACH_ONLY: '1', CREW_TEST_MODE: '1',
      // A closed local port, so the demo never offers an update.
      CREW_UPDATE_FEED: 'http://127.0.0.1:9/latest' },
  });
  app.on('exit', () => { console.log('App closed.'); quit(); });
});

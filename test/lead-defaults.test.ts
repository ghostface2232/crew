import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { claudeEfforts, codexEfforts } from '../plugin/bridge/lead-defaults.ts';
import { writeFakeBin } from './fake-bin.ts';

function fake(t: TestContext, answer: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-lead-defaults-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const bin = path.join(dir, 'agent');
  writeFakeBin(bin, `const send = (value) => console.log(JSON.stringify(value));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => { const msg = JSON.parse(line); ${answer} });
`);
  return bin;
}
const codex = (config: object) => `
  const results = { initialize: {}, 'config/read': { config: ${JSON.stringify(config)} }, 'model/list': { data: [
    { id: 'sol', isDefault: true, defaultReasoningEffort: 'medium' }, { id: 'luna', defaultReasoningEffort: 'low' }, { id: 'old' }] } };
  if (msg.id) send({ id: msg.id, result: results[msg.method] });`;

test("codex runs each model at its own effort unless the config names one", async (t) => {
  assert.deepEqual(await codexEfforts(fake(t, codex({}))), { effort: 'medium', models: { sol: 'medium', luna: 'low' } });
  assert.deepEqual(await codexEfforts(fake(t, codex({ model: 'luna' }))), { effort: 'low', models: { sol: 'medium', luna: 'low' } });
  const set = await codexEfforts(fake(t, codex({ model: 'luna', model_reasoning_effort: 'high' })));
  assert.deepEqual(set, { effort: 'high', models: { sol: 'high', luna: 'high', old: 'high' } });
});

test('claude is asked for the effort it would apply to each model, with hooks off', async (t) => {
  const bin = fake(t, `
    const args = process.argv; const settings = JSON.parse(require('node:fs').readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
    const { subtype, model } = msg.request;
    if (model) globalThis.model = model;
    const effort = { haiku: 'low', opus: 'high' }[globalThis.model] ?? (settings.disableAllHooks ? 'medium' : 'max');
    send({ type: 'control_response', response: { request_id: msg.request_id, subtype: model === 'gone' ? 'error' : 'success',
      response: subtype === 'get_settings' ? { applied: { effort } } : {} } });`);
  assert.deepEqual(await claudeEfforts(bin, ['haiku', 'gone', 'opus']), { effort: 'medium', models: { haiku: 'low', opus: 'high' } });
});

test('a host that exits without an answer is an error, not a wait', async (t) => {
  const bin = fake(t, 'process.exit(1);');
  await assert.rejects(claudeEfforts(bin, []));
  await assert.rejects(codexEfforts(bin));
});

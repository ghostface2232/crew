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
  const set = await codexEfforts(fake(t, codex({ model: 'luna', model_reasoning_effort: 'high' })));
  assert.deepEqual(set, { defaultModel: 'luna', effort: 'high', models: { sol: 'high', luna: 'high', old: 'high' } });
});

test('codex identifies the configured model, else the app-server default', async (t) => {
  const models = { sol: 'medium', luna: 'low' };
  assert.deepEqual(await codexEfforts(fake(t, codex({ model: 'luna' }))), {
    defaultModel: 'luna', effort: 'low', models,
  });
  assert.deepEqual(await codexEfforts(fake(t, codex({}))), {
    defaultModel: 'sol', effort: 'medium', models,
  });
  assert.deepEqual(await codexEfforts(fake(t, codex({ model: 'old' }))), { defaultModel: 'old', effort: 'medium', models });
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

test('claude lists current model names in its own order and probes their defaults', async (t) => {
  const bin = fake(t, `
    const { subtype, model } = msg.request;
    const defaults = { opus: 'high', fable: 'max', sonnet: 'medium', haiku: undefined };
    if (subtype === 'set_model') {
      require('node:assert/strict').ok(Object.hasOwn(defaults, model));
      globalThis.model = model;
    }
    const models = [
      { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
      { value: 'opus', displayName: 'Opus 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'fable', displayName: 'Fable 5.2', supportsEffort: true, supportedEffortLevels: ['high', 'max', 'turbo'] },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
      { value: 'haiku', displayName: 'Haiku 5.5', supportsEffort: false, supportedEffortLevels: ['low'] },
      { value: 'claude-sonnet-5', displayName: 'Sonnet 5', overflow: true },
      { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', overflow: true },
    ];
    const response = subtype === 'initialize' ? { models }
      : subtype === 'get_settings' ? { applied: {
        model: globalThis.model ?? 'claude-sonnet-5-5',
        effort: globalThis.model ? defaults[globalThis.model] : 'medium',
      } } : {};
    send({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success', response } });
  `);
  assert.deepEqual(await claudeEfforts(bin, ['haiku', 'sonnet', 'opus']), {
    defaultModel: 'sonnet',
    effort: 'medium',
    models: { opus: 'high', fable: 'max', sonnet: 'medium' },
    choices: [
      { id: 'opus', name: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'fable', name: 'Fable 5.2', efforts: ['high', 'max'] },
      { id: 'sonnet', name: 'Sonnet 5.5', efforts: ['low', 'medium', 'high'] },
      { id: 'haiku', name: 'Haiku 5.5', efforts: [] },
    ],
  });
});

test('claude omits an applied model with no matching picker choice', async (t) => {
  const bin = fake(t, `
    const { subtype } = msg.request;
    const models = [
      { value: 'default', description: 'Uses Sonnet' },
      { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet' },
      { value: 'old', displayName: 'Old', resolvedModel: 'claude-old', overflow: true },
    ];
    const response = subtype === 'initialize' ? { models }
      : subtype === 'get_settings' ? { applied: { model: 'claude-old' } } : {};
    send({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success', response } });
  `);
  assert.equal((await claudeEfforts(bin, [])).defaultModel, undefined);
});

test('a host that exits without an answer is an error, not a wait', async (t) => {
  const bin = fake(t, 'process.exit(1);');
  await assert.rejects(claudeEfforts(bin, []));
  await assert.rejects(codexEfforts(bin));
});

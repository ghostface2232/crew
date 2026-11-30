// Run on an exclusive machine: node scripts/bench-report.mjs <old-checkout>/plugin/bridge/report.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { healthProof } from '../plugin/bridge/auth.ts';
import { writeLauncher } from '../plugin/bridge/codex-plugin.ts';

if (!process.argv[2]) throw new Error('Pass the path to report.ts in the old checkout.');
const old = fs.realpathSync(process.argv[2]);
const current = fileURLToPath(new URL('../plugin/bridge/report.ts', import.meta.url));
assert.notEqual(old, fs.realpathSync(current));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-bench-report-'));
const token = randomBytes(32).toString('hex');
const payload = { hook_event_name: 'PostToolUse', session_id: 'bench', tool_name: 'Read', tool_input: { file_path: 'sample.ts' } };
const input = JSON.stringify(payload);
let posts = 0;
const daemon = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/health') {
    assert.equal(req.headers.authorization, undefined);
    res.end(JSON.stringify({ name: 'crew', pid: process.pid, proof: healthProof(token, url.searchParams.get('challenge')) }));
    return;
  }
  assert.equal(req.url, '/api/hooks/claude');
  assert.equal(req.headers.authorization, 'Bearer ' + token);
  let raw = '';
  for await (const chunk of req) raw += chunk;
  assert.deepEqual(JSON.parse(raw), { ...payload, host: 'codex' });
  posts++;
  res.end('{}');
});
try {
  fs.writeFileSync(path.join(home, 'token'), token);
  fs.writeFileSync(path.join(home, 'config.toml'), '[plugins."crew@crew"]\nenabled = true\n');
  daemon.listen(0, '127.0.0.1');
  await once(daemon, 'listening');
  const env = { ...process.env, CREW_HOME: home, CREW_PORT: String(daemon.address().port), CODEX_HOME: home };
  delete env.CREW_CODEX_WORKER;
  const launcher = writeLauncher(home, process.execPath, path.dirname(current), '.ts');
  const commands = [
    ['old report', process.execPath, [old, 'codex']],
    ['new report', process.execPath, [current, 'codex']],
    ['Codex launcher', ...(process.platform === 'win32'
      ? [process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'lead-hook.cmd', 'report', 'codex']]
      : [launcher, ['report', 'codex']])],
  ];
  const samples = new Map(commands.map(([name]) => [name, []]));
  for (let round = 0; round < 7; round++) {
    for (let i = 0; i < commands.length; i++) {
      const [name, bin, args] = commands[(i + round) % commands.length];
      const before = posts;
      const start = performance.now();
      const child = spawn(bin, args, { env, cwd: home, stdio: ['pipe', 'inherit', 'inherit'] });
      const done = once(child, 'close');
      child.stdin.end(input);
      const [status] = await done;
      const elapsed = performance.now() - start;
      assert.equal(status, 0);
      assert.equal(posts, before + 1, name + ' failed to deliver the hook');
      samples.get(name).push(elapsed);
    }
  }
  for (const [name, times] of samples) console.log(`${name}: ${times.sort((a, b) => a - b)[3].toFixed(1)} ms median (7 launches)`);
} finally {
  daemon.close();
  fs.rmSync(home, { recursive: true, force: true });
}

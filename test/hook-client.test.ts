import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { healthProof } from '../plugin/bridge/auth.ts';
import { daemonPorts, recordedPort } from '../plugin/bridge/hook-client.ts';

const input = { hook_event_name: 'UserPromptSubmit', session_id: 'test', prompt: '안녕하세요' };

async function report(home: string, port: number, codex = true) {
  const hook = spawn(process.execPath, [path.resolve('plugin/bridge/report.ts'), ...(codex ? ['codex'] : [])], {
    env: { ...process.env, CREW_PORT: String(port), CREW_HOME: home, CLAUDE_CODE_HOST_SESSION_ID: 'local_1' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  hook.stdout.on('data', (chunk) => { stdout += chunk; });
  hook.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = once(hook, 'close');
  hook.stdin.end(JSON.stringify(input));
  assert.deepEqual([...(await done), stdout, stderr], [0, null, '', '']);
}

test('a recorded fallback port is used only within the configured ports', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-hook-port-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const override = process.env.CREW_PORT;
  t.after(() => { if (override === undefined) delete process.env.CREW_PORT; else process.env.CREW_PORT = override; });
  delete process.env.CREW_PORT;
  const record = (port: number) => fs.writeFileSync(path.join(home, 'daemon.json'), JSON.stringify({ port }));
  assert.equal(recordedPort(home, daemonPorts()), 47615);
  record(32615);
  assert.equal(recordedPort(home, daemonPorts()), 32615);
  process.env.CREW_PORT = '1234';
  assert.equal(recordedPort(home, daemonPorts()), 1234);
  delete process.env.CREW_PORT;
  record(1234);
  assert.equal(recordedPort(home, daemonPorts()), 47615);
});

test('a report sends its payload only over a proven connection and rechecks after a 401', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-hook-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tokenFile = path.join(home, 'token');
  let token = 'original';
  let mode = 'wrong';
  const probes: string[] = [];
  const posts: string[] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/api/health') {
      assert.equal(body, '');
      assert.equal(req.headers.authorization, undefined);
      const challenge = url.searchParams.get('challenge')!;
      assert.match(challenge, /^[0-9a-f]{64}$/);
      assert.ok(!probes.includes(challenge));
      probes.push(challenge);
      if (mode === 'close') res.setHeader('connection', 'close');
      res.end(JSON.stringify({ name: 'crew', pid: process.pid,
        proof: mode === 'absent' ? undefined : healthProof(mode === 'wrong' ? 'impostor' : token, challenge) }));
      return;
    }
    assert.equal(url.pathname, '/api/hooks/claude');
    assert.equal(req.method, 'POST');
    assert.deepEqual(JSON.parse(body), { ...input, ...(mode === 'claude' ? { desktop_session_id: 'local_1' } : { host: 'codex' }) });
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    posts.push(token);
    if (mode === 'claude') { res.end('{}'); return; }
    token = 'rotated';
    fs.writeFileSync(tokenFile, token);
    res.writeHead(401).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  fs.writeFileSync(path.join(home, 'daemon.json'), JSON.stringify({ port, pid: process.pid }));
  await report(home, port);
  fs.writeFileSync(tokenFile, token);
  for (mode of ['wrong', 'absent', 'close']) await report(home, port);
  assert.deepEqual(posts, []);
  mode = 'signed';
  await report(home, port);
  assert.deepEqual(posts, ['original', 'rotated']);
  mode = 'claude';
  await report(home, port, false);
  assert.deepEqual(posts, ['original', 'rotated', 'rotated']);
  assert.equal(probes.length, 7);

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await report(home, port);
});

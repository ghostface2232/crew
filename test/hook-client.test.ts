import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { healthProof } from '../plugin/bridge/auth.ts';
import { daemonPorts, hookApi, recordedPort } from '../plugin/bridge/hook-client.ts';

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
  let mode = 'absent';
  let pid = process.pid;
  const verifiedSockets = new Set<http.IncomingMessage['socket']>();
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
      if (mode === 'timeout') return;
      verifiedSockets.add(req.socket);
      if (mode === 'close') res.setHeader('connection', 'close');
      res.end(JSON.stringify({ name: 'crew', pid,
        proof: mode === 'absent' ? undefined : mode === 'null' ? null : healthProof(mode === 'wrong' ? 'impostor' : token, challenge) }));
      return;
    }
    assert.ok(verifiedSockets.delete(req.socket));
    assert.equal(url.pathname, '/api/hooks/claude');
    assert.equal(req.method, 'POST');
    assert.deepEqual(JSON.parse(body), { ...input, ...(mode === 'claude' ? { desktop_session_id: 'local_1' } : { host: 'codex' }) });
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    posts.push(token);
    if (mode !== 'signed' || token === 'rotated') {
      res.writeHead(200, { 'transfer-encoding': 'chunked' });
      res.write('{');
      res.end('}');
      return;
    }
    token = 'rotated';
    fs.writeFileSync(tokenFile, token);
    res.writeHead(401).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const record = (port: number, pid: number) => fs.writeFileSync(path.join(home, 'daemon.json'), JSON.stringify({ port, pid }));
  record(port, pid);
  await report(home, port);
  fs.writeFileSync(tokenFile, token);
  record(port === 1 ? 2 : 1, pid);
  await report(home, port);
  record(port, pid + 1);
  await report(home, port);
  const exited = spawn(process.execPath, ['-e', '']);
  await once(exited, 'close');
  pid = exited.pid!;
  record(port, pid);
  await report(home, port);
  pid = process.pid;
  record(port, pid);
  for (mode of ['wrong', 'null', 'close', 'timeout']) await report(home, port);
  assert.deepEqual(posts, []);
  mode = 'absent';
  // A record from a daemon that proves itself does not vouch for one that does not.
  fs.writeFileSync(path.join(home, 'daemon.json'), JSON.stringify({ port, pid, version: '0.12.1' }));
  await report(home, port);
  assert.deepEqual(posts, []);
  fs.writeFileSync(path.join(home, 'daemon.json'), JSON.stringify({ port, pid, version: '0.12.0' }));
  await report(home, port);
  assert.deepEqual(posts, ['original']);
  record(port, pid);
  await report(home, port);
  assert.deepEqual(posts, ['original', 'original']);
  mode = 'signed';
  await report(home, port);
  assert.deepEqual(posts, ['original', 'original', 'original', 'rotated']);
  mode = 'claude';
  await report(home, port, false);
  assert.deepEqual(posts, ['original', 'original', 'original', 'rotated', 'rotated']);
  assert.equal(probes.length, 14);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await report(home, port);
});

test('a hook reads fragmented chunked JSON and aborts a pending reply', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-hook-read-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'token'), 'test-token');
  const controller = new AbortController();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'crew', pid: process.pid, proof: healthProof('test-token', url.searchParams.get('challenge')) }));
    } else if (url.pathname === '/wait') {
      controller.abort();
    } else {
      const json = Buffer.from(JSON.stringify({ message: '안녕하세요' }));
      const split = json.indexOf(Buffer.from('안')) + 1;
      res.write(json.subarray(0, split));
      setImmediate(() => {
        res.addTrailers({ 'x-crew-test': 'complete' });
        res.end(json.subarray(split));
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const saved = { home: process.env.CREW_HOME, port: process.env.CREW_PORT };
  t.after(() => {
    if (saved.home === undefined) delete process.env.CREW_HOME; else process.env.CREW_HOME = saved.home;
    if (saved.port === undefined) delete process.env.CREW_PORT; else process.env.CREW_PORT = saved.port;
  });
  process.env.CREW_HOME = home;
  process.env.CREW_PORT = String((server.address() as { port: number }).port);
  assert.deepEqual(await hookApi('GET', '/news'), { message: '안녕하세요' });
  await assert.rejects(hookApi('GET', '/wait', undefined, controller.signal), { name: 'AbortError' });
});

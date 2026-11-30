import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const HOOK_SECONDS = 86_400;

export const crewHome = () => process.env.CREW_HOME ?? path.join(os.homedir(), '.crew');
export const daemonPorts = () => process.env.CREW_PORT ? [Number(process.env.CREW_PORT)] : [47615, 42615, 37615, 32615, 27615];

/** The port the daemon took, as it recorded it in the Crew home; the first it tries until it has recorded one. */
export function recordedPort(home: string, ports: number[]): number {
  if (ports.length === 1) return ports[0];
  try {
    const { port } = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
    if (ports.includes(port)) return port;
  } catch {
    /* No daemon has recorded a port. */
  }
  return ports[0];
}

export function tokenFile(home: string): string {
  return path.join(home, 'token');
}

export function readToken(home: string): string | null {
  try {
    return fs.readFileSync(tokenFile(home), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function sameToken(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The health challenge is public and uses a different message format from credential seals. */
export function healthProof(token: string, challenge: string | null): string | undefined {
  if (challenge === null || !/^[0-9a-f]{32,128}$/i.test(challenge)) return;
  return createHmac('sha256', token).update(`crew-health:${challenge}`).digest('hex');
}

function request(options: http.RequestOptions, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Keep credentials and hook input on the very connection that answered the challenge. */
export async function hookApi(method: 'GET' | 'POST', route: string, body?: unknown, signal?: AbortSignal): Promise<any> {
  const home = crewHome();
  const port = recordedPort(home, daemonPorts());
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const agent = new http.Agent({ keepAlive: true });
    const options = { host: '127.0.0.1', port, agent };
    try {
      const challenge = randomBytes(32).toString('hex');
      const probe = await request({ ...options, path: `/api/health?challenge=${challenge}`, signal: AbortSignal.timeout(1000) });
      const health = JSON.parse(probe.body);
      const token = readToken(home);
      if (probe.status < 200 || probe.status >= 300 || health?.name !== 'crew' || !Number.isSafeInteger(health.pid) || health.pid < 1 ||
          !token || !sameToken(health.proof, healthProof(token, challenge)!)) throw new Error('Unverified Crew daemon');
      agent.createConnection = () => { throw new Error('Verified Crew connection closed'); };
      const reply = await request({ ...options, method, path: route, signal,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      }, JSON.stringify(body));
      if (reply.status !== 401 || attempt > 0) {
        const data = JSON.parse(reply.body);
        if (reply.status < 200 || reply.status >= 300) throw new Error(data?.error ?? `bridge returned ${reply.status}`);
        return data;
      }
    } finally {
      agent.destroy();
    }
    await delay(200, undefined, { signal });
  }
}

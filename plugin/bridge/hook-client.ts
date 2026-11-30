import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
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

/** The first version whose daemon proves itself; an answer without proof is taken only from one older than it. */
const PROOF_SINCE = [0, 12, 1];

/**
 * A daemon from before the health proof, still running across an upgrade, is known by the record it wrote. Only a
 * record that names such a version counts: a newer daemon that died without removing its record would otherwise
 * vouch for whatever took its port and its reused PID. Ours runs as this user, so a PID we may not signal is not it.
 */
function matchesLiveRecord(home: string, port: number, pid: number): boolean {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
    if (record.port !== port || record.pid !== pid) return false;
    if (record.version !== undefined) {
      const parts = String(record.version).split('.').map(Number);
      const older = PROOF_SINCE.findIndex((part, i) => (parts[i] ?? 0) !== part);
      if (older < 0 || !((parts[older] ?? 0) < PROOF_SINCE[older])) return false;
    }
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Both replies are framed HTTP/1.1 JSON. Keep unread bytes until their line or body is complete. */
function replyReader(socket: net.Socket) {
  const stream = socket[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  async function next(): Promise<Buffer> {
    const chunk = await stream.next();
    if (chunk.done) throw new Error('Incomplete Crew response');
    return chunk.value;
  }
  async function line(limit: number): Promise<string> {
    for (;;) {
      const end = pending.indexOf('\r\n');
      if ((end < 0 ? pending.length - 1 : end) > limit) throw new Error('Crew response headers too large');
      if (end >= 0) {
        const value = pending.toString('latin1', 0, end);
        pending = pending.subarray(end + 2);
        return value;
      }
      pending = Buffer.concat([pending, await next()]);
    }
  }
  async function headers(): Promise<Map<string, string>> {
    const fields = new Map<string, string>();
    let left = 16384;
    for (;;) {
      const field = await line(left);
      if (!field) return fields;
      left -= field.length + 2;
      const colon = field.indexOf(':');
      const name = field.slice(0, colon).toLowerCase();
      if (colon < 1 || !/^[\w-]+$/.test(name)) throw new Error('Invalid Crew response header');
      const value = field.slice(colon + 1).trim().toLowerCase();
      fields.set(name, fields.has(name) ? fields.get(name) + ',' + value : value);
    }
  }
  return async () => {
    const statusLine = await line(8192);
    const status = /^HTTP\/1\.1 (\d{3})(?: |$)/.exec(statusLine);
    if (!status) throw new Error('Invalid Crew response status');
    const fields = await headers();
    const parts: Buffer[] = [];
    async function bodyBytes(size: number) {
      if (!Number.isSafeInteger(size)) throw new Error('Invalid Crew response size');
      while (size > 0) {
        if (!pending.length) pending = await next();
        const take = Math.min(size, pending.length);
        parts.push(pending.subarray(0, take));
        pending = pending.subarray(take);
        size -= take;
      }
    }
    const length = fields.get('content-length');
    const transfer = fields.get('transfer-encoding');
    if (transfer === 'chunked' && length === undefined) {
      for (;;) {
        const hex = (await line(8192)).split(';', 1)[0];
        if (!/^[\da-f]+$/i.test(hex)) throw new Error('Invalid Crew chunk size');
        const size = parseInt(hex, 16);
        if (!size) {
          await headers(); // The zero chunk ends with optional trailers and an empty line.
          break;
        }
        await bodyBytes(size);
        if (await line(0) !== '') throw new Error('Invalid Crew chunk ending');
      }
    } else if (transfer === undefined && length !== undefined && /^\d+$/.test(length)) {
      await bodyBytes(Number(length));
    } else {
      throw new Error('Invalid Crew response framing');
    }
    return { status: Number(status[1]), body: Buffer.concat(parts).toString('utf8'),
      closing: fields.get('connection')?.split(',').some((value) => value.trim() === 'close') };
  };
}

/** Keep credentials and hook input on the very connection that answered the challenge. */
export async function hookApi(method: 'GET' | 'POST', route: string, body?: unknown, signal?: AbortSignal): Promise<any> {
  const home = crewHome();
  const port = recordedPort(home, daemonPorts());
  const host = `127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const socket = net.connect({ host: '127.0.0.1', port, signal });
    const readReply = replyReader(socket);
    const deadline = setTimeout(() => socket.destroy(new Error('Crew health probe timed out')), 1000);
    try {
      const challenge = randomBytes(32).toString('hex');
      socket.write(`GET /api/health?challenge=${challenge} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      const probe = await readReply();
      clearTimeout(deadline);
      const health = JSON.parse(probe.body);
      const token = readToken(home);
      if (probe.closing || probe.status < 200 || probe.status >= 300 || health?.name !== 'crew' ||
          !Number.isSafeInteger(health.pid) || health.pid < 1 || !token) {
        throw new Error('Unverified Crew daemon');
      }
      const verified = Object.hasOwn(health, 'proof')
        ? sameToken(health.proof, healthProof(token, challenge)!)
        : matchesLiveRecord(home, port, health.pid);
      if (!verified) throw new Error('Unverified Crew daemon');
      // The request target and bearer value go directly onto the wire.
      if (!/^\/[!-~]*$/.test(route) || /[^!-~]/.test(token)) throw new Error('Invalid Crew request');
      const payload = JSON.stringify(body);
      const content = payload === undefined ? '' : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n`;
      socket.write(`${method} ${route} HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${token}\r\n${content}\r\n${payload ?? ''}`);
      const reply = await readReply();
      if (reply.status !== 401 || attempt > 0) {
        const data = JSON.parse(reply.body);
        if (reply.status < 200 || reply.status >= 300) throw new Error(data?.error ?? `bridge returned ${reply.status}`);
        return data;
      }
    } finally {
      clearTimeout(deadline);
      socket.destroy();
    }
    await delay(200, undefined, { signal });
  }
}

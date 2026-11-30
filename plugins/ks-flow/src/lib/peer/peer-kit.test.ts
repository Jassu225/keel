// lib/peer/peer-kit.test.ts — small helpers the peer tests share. It holds no
// tests of its own (it only matches the test file pattern so it is not built).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createServer } from 'node:net';

const made: string[] = [];

/** A new empty folder under the system temp folder; `cleanTmp` removes every one. */
export function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'ks-peer-'));
  made.push(d);
  return d;
}

export function cleanTmp(): void {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until `fn` is truthy (checked every 10 ms); fails with `what` after `ms`.
 * Every wait in the peer tests is for I/O a background loop does (a follower reconnecting, a queue flushed, a file polled), so there is no event to wait for; the limit is only how long a stuck test takes to fail, and is long enough for a suite running on a loaded machine.
 */
export async function until<T>(fn: () => T | Promise<T>, what: string, ms = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** A loopback port nothing listens on right now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** A raw HTTP request, so a test can send headers `fetch` will not (Origin) and bodies of any shape. */
export function raw(url: string, o: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: o.method ?? 'GET', headers: o.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

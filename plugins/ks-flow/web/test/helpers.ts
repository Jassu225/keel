// test/helpers.ts — a temp data folder with the daemon's link files, a fake
// door, and the daemon's own peer modules for the format cross-checks.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function tempDataDir(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'ksflow-web-test-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

export function writeJson(file: string, value: unknown): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

export function writeRaw(file: string, text: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

/** A linked device's files, as the daemon's mirror writes them. */
export function writePeer(
  dataDir: string,
  id: string,
  o: {
    name?: string;
    online?: boolean;
    seenAt?: string | null;
    forgotten?: boolean;
    unlinked?: boolean;
    error?: string | null;
    hello?: { version: string; schemaVersion: number } | null;
    topics?: Record<string, Record<string, Record<string, unknown>>>;
  } = {},
): void {
  const dir = join(dataDir, 'peers', id);
  writeJson(join(dir, 'state.json'), {
    v: 1,
    deviceId: id,
    name: o.name ?? id,
    address: `http://127.0.0.1:1/${id}`,
    online: o.online ?? false,
    error: o.error ?? null,
    unlinked: o.unlinked ?? false,
    seenAt: o.seenAt === undefined ? null : o.seenAt,
    hello: o.hello ? { protocol: 1, deviceId: id, name: o.name ?? id, ...o.hello } : null,
    ...(o.forgotten ? { forgotten: true } : {}),
  });
  for (const [topic, docs] of Object.entries(o.topics ?? {})) {
    writeJson(join(dir, `${topic}.json`), { v: 1, updatedAt: new Date().toISOString(), docs });
  }
}

/** links.json with one link per device (tokens included, as the daemon writes it). */
export function writeLinks(dataDir: string, links: Array<{ deviceId: string; name?: string; address: string; tokenOut?: string }>): void {
  writeJson(join(dataDir, 'links.json'), {
    v: 1,
    links: links.map((l) => ({
      deviceId: l.deviceId,
      name: l.name ?? l.deviceId,
      address: l.address,
      tokenOut: l.tokenOut ?? `out-${l.deviceId}`,
      tokenIn: `in-${l.deviceId}`,
      linkedAt: '2026-11-29T00:00:00.000Z',
    })),
  });
}

export interface DoorCall {
  op: string;
  args: Record<string, unknown>;
  authorization: string | undefined;
  device: string | undefined;
  origin: string | undefined;
  /** The caller's data format (x-ks-schema), when it sent one. */
  schema: string | undefined;
}

/**
 * A fake door: records each call and answers with `answer(call)` (a refusal is
 * `{ ok: false, error }`; an answer is `{ ok: true, result }` with the result
 * the real op returns, e.g. `person.get` answers `{ doc }`: web/test/door-contract.test.ts
 * runs the daemon's own op table to keep this honest).
 */
export async function fakeDoor(
  answer: (call: DoorCall) => { status?: number; body: unknown },
): Promise<{ address: string; calls: DoorCall[]; close: () => Promise<void>; server: Server }> {
  const calls: DoorCall[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/door/v1/call') {
        res.writeHead(404).end();
        return;
      }
      const parsed = JSON.parse(body || '{}') as { op: string; args?: Record<string, unknown> };
      const call: DoorCall = {
        op: parsed.op,
        args: parsed.args ?? {},
        authorization: req.headers.authorization,
        device: req.headers['x-ks-device'] as string | undefined,
        origin: req.headers.origin,
        schema: req.headers['x-ks-schema'] as string | undefined,
      };
      calls.push(call);
      const a = answer(call);
      res.writeHead(a.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    address: `http://127.0.0.1:${port}`,
    calls,
    server,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** An address nothing listens on (the device is away). */
export async function deadAddress(): Promise<string> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((r) => server.close(() => r()));
  return `http://127.0.0.1:${port}`;
}

/**
 * One of the daemon's peer modules (src/lib/peer/<name>.ts), for the format
 * cross-checks. Loaded by path at run time, so the board's type check never
 * follows it into src/ (the board does not import the daemon).
 */
export async function daemonPeerModule(name: string): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const url = pathToFileURL(join(process.cwd(), '..', 'src', 'lib', 'peer', `${name}.ts`)).href;
  return (await import(url)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** A row (or a list of rows) without its field times (`fieldAt`) and, with `andUpdatedAt`, its `updatedAt`: what a reader sees of it. */
export function contentOf<T>(v: T, andUpdatedAt = false): T {
  const strip = (r: unknown): unknown => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return r;
    const o: Record<string, unknown> = { ...(r as Record<string, unknown>) };
    delete o.fieldAt;
    if (andUpdatedAt) delete o.updatedAt;
    return o;
  };
  return (Array.isArray(v) ? v.map(strip) : strip(v)) as T;
}

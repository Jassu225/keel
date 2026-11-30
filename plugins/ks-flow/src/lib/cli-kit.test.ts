// lib/cli-kit.test.ts — helpers the command-line tool tests share. It holds no
// tests of its own (it only matches the test file pattern so it is not built).
//
// A CLI reads the files the daemon keeps in the data folder; these write the
// same files by hand (peers/<id>/state.json and topics, links.json, door.json),
// so a test needs no daemon.
import { join } from 'node:path';
import type { DeviceDoc } from './db/types.js';
import { writeJsonAtomic } from './peer/layout.js';

export const iso = (ms: number): string => new Date(ms).toISOString();

export interface HandPeer {
  name?: string;
  online?: boolean;
  /** ms since epoch */
  seenAt?: number | null;
  unlinked?: boolean;
  forgotten?: boolean;
  address?: string;
  /** Documents by topic, id → doc. */
  topics?: Record<string, Record<string, Record<string, unknown>>>;
  device?: Partial<DeviceDoc>;
}

/** Write one linked device's mirror files the way the daemon does. */
export function writePeer(dir: string, id: string, p: HandPeer = {}, updatedAt = Date.now()): void {
  const base = join(dir, 'peers', id);
  writeJsonAtomic(join(base, 'state.json'), {
    v: 1,
    deviceId: id,
    name: p.name ?? `Mac ${id}`,
    address: p.address ?? `https://${id}.tail.ts.net:8460`,
    online: p.online ?? false,
    error: null,
    unlinked: p.unlinked ?? false,
    seenAt: p.seenAt === null ? null : iso(p.seenAt ?? updatedAt),
    hello: null,
    ...(p.forgotten ? { forgotten: true } : {}),
  });
  const topics = { ...(p.topics ?? {}) };
  if (p.device) topics.device = { [id]: { deviceId: id, ...p.device } as Record<string, unknown> };
  for (const [topic, docs] of Object.entries(topics)) writeJsonAtomic(join(base, `${topic}.json`), { v: 1, updatedAt: iso(updatedAt), docs });
}

/** links.json with tokens, as the daemon writes it (the CLI reads tokens from it with `Links`). */
export function writeLinks(dir: string, ids: string[]): void {
  writeJsonAtomic(
    join(dir, 'links.json'),
    { v: 1, links: ids.map((id) => ({ deviceId: id, name: `Mac ${id}`, address: `https://${id}.tail.ts.net:8460`, tokenOut: `out-${id}`, tokenIn: `in-${id}`, linkedAt: '2026-11-01T10:00:00.000Z' })) },
    0o600,
  );
}

export function writeDoor(dir: string, o: { address: string | null; published?: boolean; error?: string | null }): void {
  writeJsonAtomic(join(dir, 'door.json'), { v: 1, port: 4327, tailnetPort: 8460, address: o.address, published: o.published ?? !!o.address, error: o.error ?? null, updatedAt: iso(Date.now()) });
}

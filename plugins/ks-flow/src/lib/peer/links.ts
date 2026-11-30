// lib/peer/links.ts — the devices this one is linked with, and how two
// devices get linked.
//
// <dataDir>/links.json (mode 0600), written only by the daemon:
//   { v: 1, links: [{ deviceId, name, address, tokenOut, tokenIn, linkedAt }] }
// address   the other device's door, as a base URL (https://<name>.ts.net:<port>)
// tokenOut  what this device presents when it calls that door
// tokenIn   what that device must present when it calls this door
// The tokens stay in this file, as Plannotator keeps its own in machines.json:
// the daemon runs under launchd and pairs without a person at a Keychain prompt.
//
// Linking is done by a person, once per pair of devices:
//   device A  `ks-flow link --offer`  → a code, valid for ten minutes, used once
//   device B  `ks-flow link <code>`   → B's daemon calls A's door with the code
// The code carries A's address and a secret. B sends its own address and the
// token A is to use; A answers with the token B is to use. Nothing is relayed:
// with three devices, each pair is linked.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { LINKS_FILE, writeJsonAtomic } from './layout.js';
import { validDeviceId } from './protocol.js';

export { LINKS_FILE };
/** How long an offered code can be used. */
export const OFFER_MS = 10 * 60_000;
/** Wrong codes an open offer survives before it is withdrawn. */
export const OFFER_TRIES = 5;
const CODE_PREFIX = 'ksl1.';

export interface Link {
  deviceId: string;
  name: string;
  address: string;
  tokenOut: string;
  tokenIn: string;
  linkedAt: string;
}

interface LinksFileShape {
  v: 1;
  links: Link[];
}

function isLink(v: unknown): v is Link {
  const l = v as Link | null;
  return !!l && validDeviceId(l.deviceId) && [l.name, l.address, l.tokenOut, l.tokenIn, l.linkedAt].every((s) => typeof s === 'string' && s !== '');
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Constant-time string comparison (a token check must not leak how much matched). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

/** The address as a base URL (http or https) without a trailing slash, with no check of which scheme is allowed; null when it is not one. */
function parseAddress(v: unknown): { base: string; protocol: string; hostname: string } | null {
  if (typeof v !== 'string') return null;
  const s = /^[a-z]+:\/\//i.test(v.trim()) ? v.trim() : `https://${v.trim()}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!u.hostname || u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  return { base: `${u.protocol}//${u.host}`, protocol: u.protocol, hostname: u.hostname.toLowerCase() };
}

/**
 * A door's address as a base URL without a trailing slash, or null when it is
 * not one this device may call. `https://` always; `http://` only for a
 * loopback host (127.0.0.1, localhost, [::1]: nothing leaves this Mac) or when
 * the address is exactly the one `KS_DOOR_ADDRESS` names (a person's own
 * choice for tests and other networks). A plain `http://` address would send
 * the tokens in the clear.
 */
export function normalAddress(v: unknown, override: string | null | undefined = process.env.KS_DOOR_ADDRESS): string | null {
  const a = parseAddress(v);
  if (!a) return null;
  if (a.protocol === 'https:' || LOOPBACK_HOSTS.includes(a.hostname)) return a.base;
  const own = parseAddress(override?.trim());
  return own && own.base === a.base ? a.base : null;
}

/** The links file, read again whenever it changed on disk. */
export class Links {
  private cache: Link[] = [];
  private stamp = '';

  constructor(private file: string) {}

  private load(): Link[] {
    let stamp = 'none';
    try {
      const st = statSync(this.file);
      stamp = `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      /* no file yet */
    }
    if (stamp === this.stamp) return this.cache;
    this.stamp = stamp;
    this.cache = [];
    if (stamp === 'none') return this.cache;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as LinksFileShape;
      this.cache = Array.isArray(parsed?.links) ? parsed.links.filter(isLink) : [];
    } catch {
      this.cache = [];
    }
    return this.cache;
  }

  private save(links: Link[]): void {
    writeJsonAtomic(this.file, { v: 1, links } satisfies LinksFileShape, 0o600);
    this.stamp = '';
  }

  list(): Link[] {
    return [...this.load()];
  }

  get(deviceId: string): Link | undefined {
    return this.load().find((l) => l.deviceId === deviceId);
  }

  /** Add a link, or replace the one with that device. */
  upsert(link: Link): void {
    this.save([...this.load().filter((l) => l.deviceId !== link.deviceId), link]);
  }

  /** A device's new address or name (its door moved, it was renamed). */
  update(deviceId: string, patch: Partial<Pick<Link, 'name' | 'address'>>): boolean {
    const cur = this.get(deviceId);
    if (!cur) return false;
    const next = { ...cur, ...patch };
    if (next.name === cur.name && next.address === cur.address) return false;
    this.upsert(next);
    return true;
  }

  remove(deviceId: string): boolean {
    const all = this.load();
    if (!all.some((l) => l.deviceId === deviceId)) return false;
    this.save(all.filter((l) => l.deviceId !== deviceId));
    return true;
  }
}

export interface LinkCode {
  address: string;
  secret: string;
}

export function encodeLinkCode(c: LinkCode): string {
  return CODE_PREFIX + Buffer.from(JSON.stringify({ a: c.address, c: c.secret })).toString('base64url');
}

export function decodeLinkCode(s: string): LinkCode | null {
  const t = s.trim();
  if (!t.startsWith(CODE_PREFIX)) return null;
  try {
    const v = JSON.parse(Buffer.from(t.slice(CODE_PREFIX.length), 'base64url').toString('utf8')) as { a?: unknown; c?: unknown };
    const address = normalAddress(v.a);
    return address && typeof v.c === 'string' && v.c ? { address, secret: v.c } : null;
  } catch {
    return null;
  }
}

/** The codes this device has offered: kept in the daemon's memory only. */
export class Offers {
  private open = new Map<string, { expiresAt: number }>();
  private misses = 0;

  constructor(private now: () => number = Date.now) {}

  /** A new secret, valid for ten minutes. An earlier one that is still open is withdrawn. */
  create(): { secret: string; expiresAt: number } {
    this.open.clear();
    this.misses = 0;
    const secret = randomBytes(16).toString('base64url');
    const expiresAt = this.now() + OFFER_MS;
    this.open.set(secret, { expiresAt });
    return { secret, expiresAt };
  }

  /** Use a secret: true once, while it is valid. Five wrong ones withdraw the offer. */
  take(secret: string): boolean {
    const now = this.now();
    for (const [s, o] of this.open) if (o.expiresAt <= now) this.open.delete(s);
    for (const s of this.open.keys()) {
      if (safeEqual(s, secret)) {
        this.open.delete(s);
        return true;
      }
    }
    if (this.open.size && ++this.misses >= OFFER_TRIES) this.open.clear();
    return false;
  }

  pending(): boolean {
    const now = this.now();
    return [...this.open.values()].some((o) => o.expiresAt > now);
  }
}

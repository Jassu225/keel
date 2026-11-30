// lib/peer/door-publish.ts — the daemon's one step that publishes its door on
// the tailnet: find the Tailscale CLI, work out the address other devices
// reach the door at, make sure `tailscale serve` maps the tailnet port to the
// door, and say how it went. The daemon runs it at start and every few minutes
// and hands the result to `PeerNet.updateDoor` (door.json).
//
// Every command goes through injected functions, so a test never runs the real
// binary. A Mac without Tailscale is not an error: the door still listens on
// 127.0.0.1, links already made stay, and `reason` says what is missing (shown
// by `ks-flow link --offer` and Settings → Devices).
import { connect } from 'node:net';
import { type Exec, ensureServe, readStatus, resolveDoorAddress, unpublishServe } from './tailscale.js';

export interface DoorPublishDeps {
  /** The Tailscale CLI's path, or null (tailscale.ts findTailscale). */
  find: () => string | null;
  /** An Exec for that path (tailscale.ts execFor). */
  execFor: (bin: string) => Exec;
  /** KS_DOOR_ADDRESS: replaces the published address (no `tailscale serve` then). */
  override?: string | null;
  tailnetPort: number;
  /** The port the door listens on (127.0.0.1). */
  localPort: number;
  /** Does something answer on this loopback port? (`portListening`) */
  listening: (port: number) => Promise<boolean>;
}

export interface DoorPublishResult {
  /** The address other devices reach the door at, or null. */
  address: string | null;
  /** In words for a person: why there is no address; null when there is one. */
  reason: string | null;
  /** `tailscale serve` maps the tailnet port to the door. */
  published: boolean;
  /** What went wrong publishing (Tailscale runs but the mapping could not be made), or null. */
  error: string | null;
}

export async function publishDoor(d: DoorPublishDeps): Promise<DoorPublishResult> {
  const override = d.override?.trim();
  if (override) {
    const r = resolveDoorAddress({ override, installed: true, status: null, tailnetPort: d.tailnetPort });
    return { address: r.address, reason: r.reason, published: false, error: null };
  }
  const bin = d.find();
  if (!bin) {
    const r = resolveDoorAddress({ installed: false, status: null, tailnetPort: d.tailnetPort });
    return { address: null, reason: r.reason, published: false, error: null };
  }
  const exec = d.execFor(bin);
  const status = await readStatus(exec);
  const r = resolveDoorAddress({ installed: true, status, tailnetPort: d.tailnetPort });
  if (!r.address) return { address: null, reason: r.reason, published: false, error: null };
  const served = await ensureServe(exec, { tailnetPort: d.tailnetPort, localPort: d.localPort, listening: d.listening });
  if (!served.ok) return { address: null, reason: `the door is not published on the tailnet: ${served.error}`, published: false, error: served.error };
  return { address: r.address, reason: null, published: true, error: null };
}

/** Why a device with no link has no address (door.json's `error`, Settings → Devices, `ks-flow link --list`). */
export const NOT_LINKED_YET = 'no device is linked yet: the door is published on the tailnet when you link one (ks-flow link --offer)';

/**
 * Tailscale is touched only for a link (spec section 6, designer's answer 3):
 * the `serve` mapping is made when this device has at least one link, or when a
 * person asked to link (`offer` or `accept`: `requested`), or while an offered
 * code is still open (`offerOpen`). KS_DOOR_ADDRESS runs no Tailscale command,
 * so it is always published.
 */
export function doorWanted(o: { links: number; requested?: boolean; offerOpen?: boolean; override?: string | null }): boolean {
  return o.links > 0 || o.requested === true || o.offerOpen === true || !!o.override?.trim();
}

/**
 * `publishDoor` when `doorWanted`. Else the answer "no address, and why": with
 * no Tailscale command run, unless this device had published its door
 * (`wasPublished`: door.json said so, or this run did) and now has no link and
 * no open offer: then the mapping on its tailnet port is turned off, if it
 * points at this door's own local port (never anybody else's). A mapping that
 * could not be turned off is reported (`error`, `published` stays true), so the
 * next check tries again.
 */
export async function publishDoorIfWanted(d: DoorPublishDeps, o: { links: number; requested?: boolean; offerOpen?: boolean; wasPublished?: boolean }): Promise<DoorPublishResult> {
  if (doorWanted({ ...o, override: d.override })) return publishDoor(d);
  const idle: DoorPublishResult = { address: null, reason: NOT_LINKED_YET, published: false, error: null };
  if (!o.wasPublished) return idle;
  const bin = d.find();
  if (!bin) return idle;
  const off = await unpublishServe(d.execFor(bin), { tailnetPort: d.tailnetPort, localPort: d.localPort });
  if (!off.ok) return { ...idle, published: true, error: off.error };
  return idle;
}

/**
 * A door that cannot open is a problem entry (the Errors page) and a notice only
 * when this device has a link, or a link was asked for (a `link --offer` or
 * `link <code>` request arrived while it was closed): a Mac that never links
 * has no use for the door, so for it the reason is one log line and door.json.
 */
export function doorProblemWanted(o: { open: boolean; links: number; asked: boolean }): boolean {
  return !o.open && (o.links > 0 || o.asked);
}

/** Whether something accepts a TCP connection on 127.0.0.1:`port` (within `timeoutMs`). */
export function portListening(port: number, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host: '127.0.0.1', port });
    const done = (v: boolean): void => {
      s.removeAllListeners();
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

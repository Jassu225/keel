// lib/master-device.ts — one master, on the device chosen in Settings → Devices
// (`masterDeviceId` in the shared settings: board-settings.json, exchanged
// with the linked devices through their `settings` topics; lib/sharedsettings.ts).
//
// Only that device's daemon runs the Briefing schedule and the master
// supervisor, and publishes the master's status in its device record
// (`master`). The boards of other devices ask it for a start, a run or a
// restart with a `master.request` call to its door
// ({ uid, trigger, from, createdAt }; lib/peer/ops.ts). Its daemon takes each
// one once (`MasterRequestGate`), turns it into the local file the board on
// the master device would have written (start-request.json or
// requests/<iso>-<trigger>.json) and records the masterEvents entry. A request
// older than 15 min is dropped unread.
//
// A device that knows of no master device (a fresh store, no link yet) is its
// own master, as one device always was.
import type { MasterRequestDoc } from './db/types.js';
import { REMOTE_REQUEST_TTL_MS } from './master.js';

/** Whether this device runs the master: the chosen one, or this one when none is chosen. */
export function isMasterDevice(masterDeviceId: string | null | undefined, self: string): boolean {
  return !masterDeviceId || masterDeviceId === self;
}

/**
 * The sentence that ends every place that tells a person the master device is
 * neither this Mac nor linked with it (the problem entry, Settings → Devices,
 * the doctor, a refused Briefing command or board route). There is no automatic
 * take-over: two masters would be worse. web/lib/peerMerge.ts has the twin.
 */
export const MASTER_UNREACHABLE_HINT = 'Choose this Mac as the master in Settings → Devices, or link the two Macs (ks-flow link --offer).';

/**
 * The master device is named (board-settings.json) but is neither this device
 * nor linked with it, not even as a forgotten device (whose last copy is kept):
 * nobody can reach the Notes, reminders and Briefing. A device that names no
 * master is its own.
 */
export function masterUnreachable(o: { master: string | null | undefined; self: string; known: Iterable<string> }): boolean {
  if (!o.master || o.master === o.self) return false;
  for (const id of o.known) if (id === o.master) return false;
  return true;
}

/** The problem entry's words for it. */
export function masterUnreachableText(masterId: string): string {
  return `The master device (${masterId}) is not linked with this Mac, so reminders do not fire and notes and Briefing changes are refused. ${MASTER_UNREACHABLE_HINT}`;
}

/**
 * The sentence `ks-flow briefing …` refuses with on a device that is not the
 * master: the Briefing's rows (items, runs, daily logs) are the master device's
 * and live only in its store, so a command here would read or write the wrong
 * store. `masterName` is what this device knows of the master's name (or null).
 */
export function notMasterMessage(masterDeviceId: string, masterName: string | null, unreachable = false): string {
  if (unreachable) return `this device is not the master device, and the master device (${masterName ? `${masterName}, ` : ''}${masterDeviceId}) is not linked with it. ${MASTER_UNREACHABLE_HINT}`;
  return `this device is not the master device. The Briefing lives on the master device (${masterName ? `${masterName}, ` : ''}${masterDeviceId}): run this command there. To make this device the master, choose it in Settings → Devices.`;
}

/**
 * What `ks-flow briefing …` refuses with, or null when this device may run it:
 * it is the master, or no master is named. `known` are the ids of the devices
 * this one is linked with, forgotten ones included.
 */
export function briefingRefusal(o: { master: string | null; self: string; masterName: string | null; known: Iterable<string> }): string | null {
  if (!o.master || isMasterDevice(o.master, o.self)) return null;
  return notMasterMessage(o.master, o.masterName, masterUnreachable({ master: o.master, self: o.self, known: o.known }));
}

/** Whether a request is too old to act on (an unreadable time counts as too old). */
export function requestExpired(req: Pick<MasterRequestDoc, 'createdAt'>, now: number): boolean {
  const at = Date.parse(req.createdAt);
  return !Number.isFinite(at) || now - at > REMOTE_REQUEST_TTL_MS;
}

/** How long a request's uid is remembered: well past its expiry, so a call delivered twice is still one. */
export const SEEN_KEEP_MS = 2 * REMOTE_REQUEST_TTL_MS;

/**
 * Hands each master request to the handler once per uid (a call from a queue
 * can arrive twice), one at a time, in arrival order. A handler that throws is
 * logged; its uid still counts as handled, so it cannot come back.
 */
export class MasterRequestGate {
  private seen = new Map<string, number>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private handle: (req: MasterRequestDoc, expired: boolean) => Promise<void> | void,
    private log: (msg: string) => void = () => {},
    private now: () => number = Date.now,
  ) {}

  /** Resolves once this request is handled: `handled` false when its uid was handled before. */
  take(req: MasterRequestDoc): Promise<{ handled: boolean; expired: boolean }> {
    const now = this.now();
    for (const [uid, at] of this.seen) if (now - at > SEEN_KEEP_MS) this.seen.delete(uid);
    if (this.seen.has(req.uid)) return Promise.resolve({ handled: false, expired: false });
    this.seen.set(req.uid, now);
    const expired = requestExpired(req, now);
    const run = this.chain.then(async () => {
      try {
        await this.handle(req, expired);
      } catch (e) {
        this.log(`master requests: ${req.trigger} from ${req.from} failed (${(e as Error)?.message})`);
      }
      return { handled: true, expired };
    });
    this.chain = run.catch(() => {});
    return run;
  }
}

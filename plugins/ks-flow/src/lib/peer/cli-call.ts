// lib/peer/cli-call.ts — how a command-line tool calls another device.
//
// A CLI never starts a PeerNet (the daemon is the one that follows the linked
// devices and holds the queue). It reads the token from `links.json` with
// `Links`, calls the door with `callDoor`, and, when the device does not
// answer and the call may wait, adds the call to the away queue with the queue's
// own writer: the daemon sends it when the device is back.
import { join } from 'node:path';
import { AwayQueue } from './away-queue.js';
import { type Fetch, callDoor } from './client.js';
import { LINKS_FILE, outboxDir } from './layout.js';
import { Links } from './links.js';
import { type Doc, PeerError, isAway } from './protocol.js';

export type LinkedCall = { queued: false; result: unknown } | { queued: true };

export interface LinkedCallOptions {
  dataDir: string;
  /** This device's id (the `x-ks-device` header). */
  selfId: string;
  deviceId: string;
  op: string;
  args: Doc;
  /** Wait in the away queue when the device does not answer (else `away` is thrown). */
  queue?: boolean;
  /** For a queued call: when it stops being worth sending (ISO); default by op (away-queue.ts `ttlMs`). */
  expiresAt?: string | null;
  fetch?: Fetch;
  timeoutMs?: number;
}

/**
 * One call to a linked device's door. Throws a PeerError: `not_linked` when
 * links.json has no such device, the door's own refusal (`in_use`,
 * `bad_request`, …), or `away`.
 */
export async function callLinked(o: LinkedCallOptions): Promise<LinkedCall> {
  const link = new Links(join(o.dataDir, LINKS_FILE)).get(o.deviceId);
  if (!link) throw new PeerError('not_linked', `this device is not linked with ${o.deviceId}`, 404);
  try {
    return { queued: false, result: await callDoor(link, o.selfId, o.op, o.args, o.fetch, o.timeoutMs) };
  } catch (e) {
    if (!(o.queue && isAway(e))) throw e;
    new AwayQueue({ dir: outboxDir(o.dataDir) }).enqueue(o.deviceId, { op: o.op, args: o.args, ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}) });
    return { queued: true };
  }
}

// lib/peer/protocol.ts — what two linked ks-flow daemons say to each other.
//
// Devices do not share a database. Each daemon has a door (lib/peer/door.ts):
// a small HTTP server on 127.0.0.1 that Tailscale publishes inside the tailnet.
// A daemon follows every device it is linked with (lib/peer/client.ts) and
// keeps that device's last state (lib/peer/mirror.ts).
//
// Through the door, a linked device can:
//   GET  /door/v1/hello     who answers (no token: nothing private in it)
//   POST /door/v1/pair      link, with a code a person carried over (once)
//   GET  /door/v1/events    this device's topics: a snapshot, then every change
//   GET  /door/v1/snapshot  the same snapshot, once
//   POST /door/v1/call      one named operation with JSON arguments
//
// A topic is a named set of documents by id (`device`, `cards`, `sessions`,
// `commands`, …; the daemon decides which). Operations are a fixed table in
// the daemon: an unknown one answers `unknown_op`, which the caller reads as
// "that device runs an older ks-flow".

export const DOOR_PREFIX = '/door/v1';
/** Raised only when an older daemon could not talk to a newer one at all. */
export const PROTOCOL = 1;

/**
 * A device id is a folder name under peers/ and peer-outbox/, and arrives from
 * another device: only plain characters, never a path. `failed` is the outbox's
 * own folder. The Mac's file system ignores case, so `Failed` is no id either.
 */
export function validDeviceId(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v) && v.toLowerCase() !== 'failed';
}

/**
 * A topic name is a file name under peers/<device>/ (`<topic>.json`), and
 * arrives from another device. `state` is the file of that device's state; it
 * is compared without regard to case, as the file system does.
 */
export function validTopicName(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v) && v.toLowerCase() !== 'state';
}

/** A document id inside a topic. `__proto__` would change the object it is assigned into. */
export function validDocId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 256 && v !== '__proto__';
}

export type Doc = Record<string, unknown>;
export type TopicDocs = Record<string, Doc>;

/** Every topic of one device. */
export interface Snapshot {
  topics: Record<string, TopicDocs>;
}

/** One change to one topic: documents written whole, and ids removed. */
export interface Patch {
  topic: string;
  set?: TopicDocs;
  del?: string[];
}

export interface Hello {
  protocol: number;
  deviceId: string;
  name: string;
  /** ks-flow's release (plugin.json). */
  version: string;
  /** The data format this device writes (lib/versioning.ts). */
  schemaVersion: number;
  /**
   * The door's clock when it answered (ISO). A follower compares it with its
   * own clock (lib/linked-time.ts clockSkew). An older door sends none.
   */
  now?: string;
}

export interface CallRequest {
  op: string;
  args?: Doc;
}

export interface CallError {
  /** not_linked, bad_token, unknown_op, needs_update, bad_request, refused, failed, away, … */
  code: string;
  message: string;
}

export type CallResponse = { ok: true; result: unknown } | { ok: false; error: CallError };

export interface PairRequest {
  code: string;
  device: { deviceId: string; name: string; address: string };
  /** The token the door's device presents when it calls the asking device. */
  token: string;
}

export interface PairResponse {
  device: { deviceId: string; name: string };
  /** The token the asking device presents when it calls this door. */
  token: string;
}

/** A refusal with a code the other side can act on. */
export class PeerError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
    this.name = 'PeerError';
  }
}

/**
 * The other device did not answer (asleep, off the tailnet, daemon stopped), or
 * answered 503 `busy`: it is taking over the notes and Briefing and takes no
 * `person.write` until it is done (lib/peer/ops.ts). Either way the call waits
 * in the queue and is sent again.
 */
export function isAway(e: unknown): boolean {
  return e instanceof PeerError && (e.code === 'away' || (e.code === 'busy' && e.status === 503));
}

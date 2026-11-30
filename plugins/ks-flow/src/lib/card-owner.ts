// lib/card-owner.ts — which device a card is on, and moving it to this one
// (`ks-flow card-owner` / `ks-flow card-move`, run by ks-start-ticket).
//
// A card moves only when its owner no longer works it: the owner (not
// forgotten) neither lists the card's worktree among its current worktrees nor
// has a Claude session live in it. Otherwise the ticket is still on that
// device and must be removed there first.
import type { DeviceDoc, DeviceStore, WorkUnitDoc } from './db/types.js';
import type { DaemonEvent } from './events-append.js';
import { callLinked } from './peer/cli-call.js';
import type { Fetch } from './peer/client.js';
import { readPeers } from './peer/files.js';

export interface CardOwnerInfo {
  unitId: string;
  /** False when the store has no such card. */
  exists: boolean;
  /** The owner's id, null when the card has none (or doesn't exist). */
  deviceId: string | null;
  /** The owner's name (`name ?? defaultName ?? id`), null without an owner. */
  device: string | null;
  self: string;
  selfName: string;
  /** The owner is this device. */
  local: boolean;
  /** The owner (not forgotten) lists the card's worktree. */
  ownerHasWorktree: boolean;
  /** The card records a live Claude session (written by the owner's daemon). */
  ownerHasLiveSession: boolean;
  ownerLastSeenAt: string | null;
  ownerForgotten: boolean;
}

export function deviceName(d: Pick<DeviceDoc, 'deviceId' | 'name' | 'defaultName'> | null | undefined, id?: string | null): string | null {
  if (d) return d.name || d.defaultName || d.deviceId;
  return id ?? null;
}

/** The card's id as stored: exact, else upper-cased (KAR-123 typed as kar-123). */
export async function findCard(store: Pick<DeviceStore, 'getWorkUnit'>, unitId: string): Promise<WorkUnitDoc | null> {
  return (await store.getWorkUnit(unitId)) ?? (unitId !== unitId.toUpperCase() ? await store.getWorkUnit(unitId.toUpperCase()) : null);
}

export type StartDecision =
  | { action: 'none'; message: string }
  | { action: 'refuse'; message: string }
  | { action: 'move'; message: string };

/** What ks-start-ticket does with the card. */
export function startDecision(info: CardOwnerInfo): StartDecision {
  if (!info.exists) return { action: 'none', message: `${info.unitId} has no card yet` };
  if (!info.deviceId) return { action: 'none', message: `${info.unitId} has no owner yet: this device takes it on its first write` };
  if (info.local) return { action: 'none', message: `${info.unitId} is on this device` };
  if (info.ownerHasWorktree || info.ownerHasLiveSession) {
    return { action: 'refuse', message: `${info.unitId} is on ${info.device}: remove it there first` };
  }
  return { action: 'move', message: `moving ${info.unitId} from ${info.device} to ${info.selfName}` };
}

export interface MoveResult {
  moved: boolean;
  message: string;
  info: CardOwnerInfo;
}

// ── over the links (docs/ks-flow-links-spec.md section 6, "Card owners") ────
// Each device's store holds its own cards; the others' come from their
// `cards` topics (PeerNet.all('cards'), or the mirror files a CLI reads), and
// an owner's worktrees from its `device` topic. Nothing here reads another
// device's row from a store.

/** A card as a linked device publishes it. */
export interface LinkedCard {
  deviceId: string;
  id: string;
  doc: Record<string, unknown>;
}

/** The linked device's card for `unitId`: exact, else upper-cased (KAR-123 typed as kar-123). */
export function findLinkedCard(unitId: string, linked: readonly LinkedCard[]): LinkedCard | null {
  const sorted = [...linked].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  return sorted.find((c) => c.id === unitId) ?? (unitId !== unitId.toUpperCase() ? (sorted.find((c) => c.id === unitId.toUpperCase()) ?? null) : null);
}

/**
 * The daemon's owner lookup for one card (lib/ownership.ts): a row in this
 * device's own store is this device's (each device has a store of its own, on
 * Firestore its own part of the database, docs/ks-flow-links-spec.md section
 * 13); else the linked devices' cards.
 */
export function ownerLookup(
  unitId: string,
  row: Pick<WorkUnitDoc, 'deviceId'> | null,
  linked: readonly LinkedCard[],
  self: string,
): { exists: boolean; deviceId: string | null } {
  if (row) return { exists: true, deviceId: self };
  const card = findLinkedCard(unitId, linked);
  return card ? { exists: true, deviceId: card.deviceId } : { exists: false, deviceId: null };
}

/**
 * `cardOwner` over the links: `own` is this device's store row (null: none),
 * `linked` every linked device's cards, `devices` this device's record and the
 * linked ones' (PeerNet.devices(), or the mirror files).
 */
export function cardOwnerFrom(o: {
  unitId: string;
  self: { deviceId: string; defaultName: string };
  own: WorkUnitDoc | null;
  linked: readonly LinkedCard[];
  devices: readonly DeviceDoc[];
}): CardOwnerInfo & { ownerLinked: boolean } {
  const { self } = o;
  // A row in this device's own store is this device's card.
  const mine = o.own;
  const found = mine ? null : findLinkedCard(o.unitId, o.linked);
  const card = (mine ?? (found?.doc as unknown as WorkUnitDoc | undefined) ?? null) as WorkUnitDoc | null;
  const ownerId = mine ? self.deviceId : found ? found.deviceId : null;
  const owner = ownerId ? (o.devices.find((d) => d.deviceId === ownerId) ?? null) : null;
  const selfDoc = o.devices.find((d) => d.deviceId === self.deviceId) ?? null;
  const forgotten = owner?.forgotten === true;
  const wt = card?.worktreeDir ?? null;
  return {
    unitId: card?.unitId ?? found?.id ?? o.unitId,
    exists: !!card,
    deviceId: ownerId,
    device: ownerId ? deviceName(owner, ownerId) : null,
    self: self.deviceId,
    selfName: deviceName(selfDoc, null) ?? self.defaultName,
    local: ownerId === self.deviceId,
    ownerHasWorktree: !!(owner && !forgotten && wt && (owner.worktreePaths ?? []).includes(wt)),
    ownerHasLiveSession: !!(owner && !forgotten && (card?.liveSessions?.length ?? 0) > 0),
    ownerLastSeenAt: owner?.lastSeenAt ?? null,
    ownerForgotten: forgotten,
    ownerLinked: !!owner,
  };
}

/**
 * `moveCard` over the links: when `startDecision` allows it, ask the old owner
 * to release the card (`card.release`, queued while it is away), then ask this
 * daemon to write the card (a RefreshCard event). Nothing is written into the
 * old owner's store from here: it deletes its own row when it releases the
 * card, and until then the card stays its own (this daemon finds it in the old
 * owner's `cards` topic and leaves it alone).
 */
export async function moveCardVia(o: {
  info: CardOwnerInfo;
  /** `net.call(owner, 'card.release', { unitId }, { queue: true })`. */
  release: (owner: string, unitId: string) => Promise<unknown>;
  /** Append a RefreshCard event for the card. */
  refresh: (unitId: string) => void;
}): Promise<MoveResult & { queued?: boolean }> {
  const { info } = o;
  const d = startDecision(info);
  if (d.action !== 'move' || !info.deviceId) return { moved: false, message: d.message, info };
  let queued = false;
  try {
    const r = await o.release(info.deviceId, info.unitId);
    queued = !!(r && typeof r === 'object' && (r as { queued?: unknown }).queued === true);
  } catch (e) {
    const code = (e as { code?: string })?.code;
    const why =
      code === 'in_use'
        ? `${info.unitId} is still in use on ${info.device}: remove it there first`
        : code === 'not_linked'
          ? `${info.device} is not linked with this device: link the two (ks-flow link), or forget it there`
          : `${info.device} did not release ${info.unitId}: ${(e as Error)?.message ?? e}`;
    return { moved: false, message: why, info };
  }
  o.refresh(info.unitId);
  return { moved: true, message: queued ? `${d.message} (${info.device} is away: it forgets the card when it is back)` : d.message, info, queued };
}

// ── the command-line tools (`ks-flow card-owner`, `card-move`) ──────────────
// They do not start a PeerNet: this device's own row comes from its store, the
// other devices' cards and records from the mirror files the daemon keeps, and
// the old owner is asked to release the card with a call to its door.

/** Every linked device's cards, from the mirror files (a forgotten device's last copy too). */
export function linkedCardsFromFiles(dataDir: string, now: number = Date.now()): LinkedCard[] {
  return readPeers(dataDir, now).peers.flatMap((p) => Object.entries(p.topics.cards ?? {}).map(([id, doc]) => ({ deviceId: p.deviceId, id, doc })));
}

export interface CardCliOptions {
  dataDir: string;
  self: { deviceId: string; defaultName: string };
  store: Pick<DeviceStore, 'getWorkUnit'>;
  /** This device and the linked ones (device-list.ts `knownDevices`). */
  devices: readonly DeviceDoc[];
  /** Tell this device's daemon something (events.jsonl). */
  event: (ev: DaemonEvent) => void;
  fetch?: Fetch;
  now?: number;
}

/** `ks-flow card-owner`: the card's owner, decided from this device's store and the mirror files. */
export async function cardOwnerOverFiles(unitId: string, o: CardCliOptions): Promise<{ info: Omit<ReturnType<typeof cardOwnerFrom>, 'ownerLinked'>; own: WorkUnitDoc | null }> {
  const own = await findCard(o.store, unitId);
  const { ownerLinked: _linked, ...info } = cardOwnerFrom({ unitId, self: o.self, own, linked: linkedCardsFromFiles(o.dataDir, o.now), devices: o.devices });
  return { info, own };
}

/**
 * `ks-flow card-move`: when the owner no longer works the card, ask it to
 * release it (queued while it is away) and have this device's daemon write the
 * card. A forgotten owner is not called: it was let go, so there is nobody to
 * release the card (this device's daemon does not count a forgotten device's
 * last copy as an owner).
 */
export async function cardMoveOverFiles(unitId: string, o: CardCliOptions): Promise<MoveResult & { queued?: boolean }> {
  const { info } = await cardOwnerOverFiles(unitId, o);
  return moveCardVia({
    info,
    release: async (owner, id) => (info.ownerForgotten ? null : callLinked({ dataDir: o.dataDir, selfId: o.self.deviceId, deviceId: owner, op: 'card.release', args: { unitId: id }, queue: true, fetch: o.fetch })),
    refresh: (id) => o.event({ kind: 'RefreshCard', unitId: id }),
  });
}

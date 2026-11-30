// lib/liveunits.ts — which cards are live (on the board) with several devices.
// The board's twin is web/lib/liveunits.ts.
//
// A card is live when its owner device (not forgotten) lists the card's
// worktree among its current git worktrees (devices/{owner}.worktreePaths).
// A card with no owner yet (before the device backfill) falls back to the
// retired meta/project's worktreePaths when that still exists.
import type { DeviceDoc, WorkUnitDoc } from './db/types.js';

export type DeviceMap = ReadonlyMap<string, Pick<DeviceDoc, 'worktreePaths' | 'forgotten'>>;

export function deviceMap(devices: DeviceDoc[]): Map<string, DeviceDoc> {
  return new Map(devices.map((d) => [d.deviceId, d]));
}

/** The card's worktree is live on its owner device. */
export function isLiveCard(
  u: Pick<WorkUnitDoc, 'deviceId' | 'worktreeDir'>,
  devices: DeviceMap,
  legacyWorktrees: ReadonlySet<string> | null = null,
): boolean {
  if (!u.worktreeDir) return false;
  if (!u.deviceId) return !!legacyWorktrees?.has(u.worktreeDir);
  const d = devices.get(u.deviceId);
  return !!d && d.forgotten !== true && (d.worktreePaths ?? []).includes(u.worktreeDir);
}

/**
 * Every card this device can see: its own (from its store; a row with no owner
 * is this device's) and each linked device's `cards` topic (from the mirror
 * files, stamped with its device). A forgotten device's cards are left out.
 */
export function cardsOfLinks(own: readonly WorkUnitDoc[], linked: ReadonlyArray<{ deviceId: string; id: string; doc: Record<string, unknown> }>, devices: readonly DeviceDoc[], self: string): WorkUnitDoc[] {
  const forgotten = new Set(devices.filter((d) => d.forgotten === true).map((d) => d.deviceId));
  return [
    ...own.map((u) => ({ ...u, deviceId: u.deviceId ?? self })),
    ...linked.filter((c) => c.deviceId !== self && !forgotten.has(c.deviceId)).map((c) => ({ ...(c.doc as unknown as WorkUnitDoc), unitId: c.id, deviceId: c.deviceId })),
  ];
}

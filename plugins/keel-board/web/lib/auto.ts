// lib/auto.ts — auto-mode of a card (docs/auto-mode-plan.md): the top-level
// `auto: { on, since, by }` of the unit's state.yaml, which the daemon keeps on the
// card as `state` (the whole parsed file). Pure, so the card, the route and the tests share it.
import type { DeviceCommandDoc, WorkUnitDoc } from './types';

/** A ticket or unit id as the auto writer's `--unit` and the `auto` device command take it. */
export const AUTO_UNIT_RE = /^[A-Za-z0-9._-]+$/;

export interface AutoState {
  on: boolean;
  /** When it was turned on or off (ISO), and who did (`you`, `keel-start-ticket`, `board`, a peer name); null when the file doesn't say. */
  since: string | null;
  by: string | null;
}

/** The card's auto-mode: off when state.yaml has no `auto` (or not an object with `on: true`). */
export function autoOf(unit: Pick<WorkUnitDoc, 'state'> | null | undefined): AutoState {
  const raw = unit?.state?.auto;
  if (typeof raw !== 'object' || raw === null) return { on: false, since: null, by: null };
  const o = raw as Record<string, unknown>;
  return {
    on: o.on === true,
    since: typeof o.since === 'string' && o.since ? o.since : null,
    by: typeof o.by === 'string' && o.by ? o.by : null,
  };
}

/** What the card's switch posts to /api/auto. */
export interface AutoRequest {
  projectId: string;
  unit: string;
  on: boolean;
  /** The card's owner device; absent: this device's. */
  deviceId?: string;
}

/** The body of POST /api/auto, checked; `{error}` for anything else. */
export function parseAutoRequest(body: unknown, isProjectId: (v: unknown) => boolean): AutoRequest | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!isProjectId(b.projectId)) return { error: 'projectId (the card’s project id) is required' };
  if (typeof b.unit !== 'string' || !AUTO_UNIT_RE.test(b.unit)) return { error: 'unit must be a ticket or unit id' };
  if (typeof b.on !== 'boolean') return { error: 'on must be true or false' };
  if (b.deviceId !== undefined && (typeof b.deviceId !== 'string' || !b.deviceId || b.deviceId.length > 128)) return { error: 'deviceId must be a device id' };
  return { projectId: b.projectId as string, unit: b.unit, on: b.on, ...(typeof b.deviceId === 'string' ? { deviceId: b.deviceId } : {}) };
}

/**
 * Which state.yaml this device's switch may write: the card's own `stateYamlPath` from the store
 * (never one the request names), and only when the card is this device's.
 */
export function cardStatePath(card: { stateYamlPath: string | null; deviceId: string | null } | null, self: string): { path: string } | { error: string; status: number } {
  if (!card) return { error: 'no such card on the board', status: 404 };
  if (card.deviceId && card.deviceId !== self) return { error: 'that card belongs to another device: ask it through the message board', status: 409 };
  if (!card.stateYamlPath) return { error: 'the card has no state.yaml path yet', status: 409 };
  return { path: card.stateYamlPath };
}

/** How the card shows auto-mode: nothing, a plain badge (on, on a card that is finished), or the switch. */
export function autoControl(on: boolean, canSwitch: boolean): 'none' | 'badge' | 'switch' {
  if (canSwitch) return 'switch';
  return on ? 'badge' : 'none';
}

/**
 * Why a posted `auto` command (another Mac's card) ended without turning auto-mode on or off: its
 * outcome message when it is `failed`, `refused` or `expired`, else null (still queued or running,
 * done, or not in the list). The daemon's refusal reason (src/lib/auto-state.ts) arrives here.
 */
export function autoCommandFailure(commands: readonly Pick<DeviceCommandDoc, 'uid' | 'status' | 'message'>[], uid: string | null): string | null {
  if (!uid) return null;
  const c = commands.find((x) => x.uid === uid);
  if (!c || (c.status !== 'failed' && c.status !== 'refused' && c.status !== 'expired')) return null;
  return c.message?.trim() || `the command ${c.status}`;
}

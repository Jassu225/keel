// lib/store-choice.ts — the shared choice of store, as a value, and the words
// for a store (docs/ks-flow-links-spec.md section 23, "The designer's decisions
// on part 2b"). `store: { kind, project?, at }` travels in board-settings.json
// and the `settings` topic (lib/sharedsettings.ts); the newer `at` wins, read as
// a time (lib/linked-time.ts). It never holds a key or the path of one.
//
// A Mac whose store is not the choice does nothing by itself: a person moves it
// with `ks-flow store-switch --go` (lib/store-switch.ts). This file has no
// imports, so the board's tests can load it by path.
export type StoreKind = 'pocketbase' | 'firestore';
export const STORE_KINDS: readonly StoreKind[] = ['pocketbase', 'firestore'];

/** The shared choice (board-settings.json `store`, the `settings` topic). */
export interface StoreChoice {
  kind: StoreKind;
  /** Firestore: the Google Cloud project id. */
  project?: string;
  at: string;
}

/** Where a Mac's store is: its kind and, on Firestore, the project. */
export interface StorePlace {
  kind: StoreKind;
  project: string | null;
}

/** store-switch.json: the record of this Mac's last move (lib/store-switch.ts). */
export const SWITCH_FILE = 'store-switch.json';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A Google Cloud project id: 6 to 30 lower-case letters, digits and hyphens, starting with a letter. */
export const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** The choice as a value, or null when it is not one. Its `at` is kept as written; lib/linked-time.ts reads it. */
export function parseChoice(v: unknown): StoreChoice | null {
  if (!isObj(v) || !STORE_KINDS.includes(v.kind as StoreKind) || typeof v.at !== 'string' || !v.at) return null;
  if (v.kind === 'firestore') {
    if (typeof v.project !== 'string' || !PROJECT_ID.test(v.project)) return null;
    return { kind: 'firestore', project: v.project, at: v.at };
  }
  return { kind: 'pocketbase', at: v.at };
}

/**
 * The newer of two choices, by their `at` read as times (`atMs`: the caller's
 * reading; a time that cannot be taken counts as none). None against one: the
 * one; equally new: the one that sorts first, so every Mac ends on the same.
 */
export function newerChoice(a: StoreChoice | null, b: StoreChoice | null, atMs: (c: StoreChoice) => number | null = (c) => Date.parse(c.at) || null): StoreChoice | null {
  if (!a) return b;
  if (!b) return a;
  const ta = atMs(a) ?? -Infinity;
  const tb = atMs(b) ?? -Infinity;
  if (ta !== tb) return ta > tb ? a : b;
  const key = (c: StoreChoice): string => `${c.kind}:${c.project ?? ''}`;
  return key(a) <= key(b) ? a : b;
}

/** The choice is the place: the same kind and, on Firestore, the same project. */
export function samePlace(choice: { kind: StoreKind; project?: string | null }, place: { kind: StoreKind; project?: string | null }): boolean {
  if (choice.kind !== place.kind) return false;
  return choice.kind === 'pocketbase' || (choice.project ?? null) === (place.project ?? null);
}

/** A store in words: "PocketBase", "Firestore (project ks-flow)". */
export function placeText(p: { kind: StoreKind; project?: string | null }): string {
  return p.kind === 'firestore' ? `Firestore${p.project ? ` (project ${p.project})` : ''}` : 'PocketBase';
}

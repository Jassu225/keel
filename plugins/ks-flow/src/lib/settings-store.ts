// lib/settings-store.ts — this device's own store keeps a copy of the shared
// settings (docs/ks-flow-links-spec.md section 16, item 6).
//
// The shared settings live in <dataDir>/board-settings.json and travel over the
// links (lib/sharedsettings.ts). A lost data folder would start from defaults,
// and the bucket backup would go off without a word. So the daemon also writes
// the five shared blocks (briefing, notes, reminders, gcsArchive,
// transcriptBackup) and `sharedUpdatedAt` into this device's own `meta/settings`
// whenever the file's blocks change, and at start fills a file that has none of
// the five from there. It never fills over a file that has any, and never
// restores `masterDeviceId`: that one is chosen by a person and follows the links.
import { SHARED_BLOCKS } from './sharedsettings.js';
import type { SettingsDoc } from './db/types.js';

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The five blocks as they stand in a file or a settings doc: an object, or null (absent). */
export function sharedPatch(src: Json): Json {
  const out: Json = {};
  for (const k of SHARED_BLOCKS) out[k] = isObject(src[k]) ? src[k] : null;
  out.sharedUpdatedAt = typeof src.sharedUpdatedAt === 'string' ? src.sharedUpdatedAt : null;
  return out;
}

/** A string that changes exactly when the five blocks or `sharedUpdatedAt` do (key order ignored). */
export function sharedSig(src: Json): string {
  const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
  return JSON.stringify(sorted(sharedPatch(src)));
}

/** The file has none of the five blocks. */
export function hasNoBlocks(file: Json): boolean {
  return !SHARED_BLOCKS.some((k) => isObject(file[k]));
}

/**
 * What the file becomes at start: when it has none of the five blocks and the
 * store's settings have some, the file plus those blocks and `sharedUpdatedAt`.
 * Null when nothing is to be restored (the file has a block, or the store has none).
 */
export function restoreFromStore(file: Json, store: Partial<SettingsDoc> | null): Json | null {
  if (!store || !hasNoBlocks(file)) return null;
  const doc = store as Json;
  if (hasNoBlocks(doc)) return null;
  const next: Json = { ...file };
  for (const k of SHARED_BLOCKS) if (isObject(doc[k])) next[k] = doc[k];
  if (typeof doc.sharedUpdatedAt === 'string') next.sharedUpdatedAt = doc.sharedUpdatedAt;
  return next;
}

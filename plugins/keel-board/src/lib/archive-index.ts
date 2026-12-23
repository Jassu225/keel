// lib/archive-index.ts — what the transcript backup has uploaded, per unit.
//
// Which session file was last uploaded, at what size/mtime, and under which
// object name. Lives in the store (PocketBase `backup_units`, or Firestore's
// flat `backupUnits` collection), one doc per unit and project: its uid is
// `<projectId>~<safeId(identifier)>` and the doc carries `projectId` (D4). The
// backup CLI is its only reader and writer; the board sees it through
// `transcript-backup --status`. Firestore ignores the project argument of
// getBackupUnits, so loadArchiveIndex keeps only the project's own rows.
//
// The index is a CACHE, never the source of truth: a missing or stale entry
// only costs a redundant upload, each sweep reconciles it against a bucket
// listing, `--reindex` rebuilds it from the bucket, and `--force` ignores it.
//
// It used to be a file, $KEEL_BOARD_DATA/archive-index.json. The first load
// imports that file into the store and renames it `.imported`, so nothing is
// lost and nothing is imported twice.
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './config.js';
import { deviceId } from './device.js';
import type { ArchivedSession, BackupStore, BackupUnitDoc } from './db/types.js';
import { UID_SEPARATOR, cardUid } from './projects.js';

export type { ArchivedSession } from './db/types.js';

/** A unit's entry: its store doc without the doc id (that is derived from the identifier). */
export type UnitArchive = Omit<BackupUnitDoc, 'uid'>;

/**
 * An entry as the code uses it: Codex's files (`codex/…`) in `sessions` beside Claude
 * Code's. In the store and the manifest they are a field of their own, `codexSessions`:
 * a keel-board from before them would take a `codex/…` key for a file of transcript/.
 */
export function joinCodex<T extends Pick<BackupUnitDoc, 'sessions' | 'codexSessions'>>(unit: T): Omit<T, 'codexSessions'> {
  const { codexSessions, ...rest } = unit;
  return { ...rest, sessions: { ...rest.sessions, ...codexSessions } };
}

/** The other way: what is stored. */
export function splitCodex<T extends Pick<BackupUnitDoc, 'sessions'>>(unit: T): T & Pick<BackupUnitDoc, 'codexSessions'> {
  const all = Object.entries(unit.sessions);
  const codex = all.filter(([rel]) => rel.startsWith('codex/'));
  if (codex.length === 0) return unit;
  return { ...unit, sessions: Object.fromEntries(all.filter(([rel]) => !rel.startsWith('codex/'))), codexSessions: Object.fromEntries(codex) };
}

/** Every unit's entry, keyed by identifier: what one sweep reads and updates. */
export interface ArchiveIndex {
  units: Record<string, UnitArchive>;
}

/** The pre-store index file, imported once. */
export const LEGACY_INDEX_PATH = join(dataDir(), 'archive-index.json');

/** Object-name-safe identifier: the unit's bucket prefix and its doc id. */
export function safeId(identifier: string): string {
  return identifier.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** The index doc id for a unit of a project: `<projectId>~<safeId(identifier)>` (D4). */
export function indexUid(projectId: string, identifier: string): string {
  return cardUid(projectId, safeId(identifier));
}

/**
 * The rows that belong to `projectId`: the `projectId` field says so, else (a
 * row written without it) the uid's `<projectId>~` head. A row from before the
 * project move (bare uid, no projectId) belongs to none: the move gives it one.
 */
export function unitsOfProject<T extends Pick<BackupUnitDoc, 'uid' | 'projectId'>>(docs: readonly T[], projectId: string): T[] {
  return docs.filter((d) => (d.projectId ? d.projectId === projectId : d.uid.startsWith(`${projectId}${UID_SEPARATOR}`)));
}

/**
 * Every unit's entry for `projectId`. Throws when the store cannot be reached:
 * an empty index would make the next sweep re-upload every unit, so callers
 * decide what an unreachable store means for them.
 */
export async function loadArchiveIndex(store: BackupStore, projectId: string): Promise<ArchiveIndex> {
  const units: Record<string, UnitArchive> = {};
  for (const { uid: _uid, ...unit } of unitsOfProject(await store.getBackupUnits(projectId), projectId)) units[unit.identifier] = joinCodex(unit);
  await importLegacyIndex(store, projectId, units);
  return { units };
}

/**
 * Writes one unit's entry. A sweep's entry is this device's (it just backed the
 * unit up); `keepOwner` (a --reindex) writes the entry's deviceId as given,
 * none included.
 */
export async function saveUnit(
  store: BackupStore,
  projectId: string,
  unit: UnitArchive,
  opts: { keepOwner?: boolean } = {},
): Promise<void> {
  const owner = opts.keepOwner ? unit.deviceId : (unit.deviceId ?? deviceId(dataDir()));
  const doc = { ...splitCodex(unit), uid: indexUid(projectId, unit.identifier), projectId } as BackupUnitDoc;
  if (owner) doc.deviceId = owner;
  else delete doc.deviceId;
  await store.upsertBackupUnit(projectId, doc);
}

/**
 * The device a rebuilt (--reindex) entry belongs to: the one it already named
 * in the store; else the device with the unit's live worktree (this one, or
 * another whose devices/{id}.worktreePaths lists it); else none.
 */
export function reindexOwner(input: {
  existing: string | undefined;
  liveHere: boolean;
  self: string;
  worktreePath: string;
  devices: Array<{ deviceId: string; worktreePaths?: string[]; forgotten?: boolean }>;
}): string | undefined {
  if (input.existing) return input.existing;
  if (input.liveHere) return input.self;
  if (!input.worktreePath) return undefined;
  const other = input.devices.find(
    (d) => d.deviceId !== input.self && !d.forgotten && (d.worktreePaths ?? []).includes(input.worktreePath),
  );
  return other?.deviceId;
}

/** One-time move of archive-index.json into the store: units the store lacks are added, then the file is set aside. */
async function importLegacyIndex(store: BackupStore, projectId: string, units: Record<string, UnitArchive>): Promise<void> {
  if (!existsSync(LEGACY_INDEX_PATH)) return;
  let legacy: { units?: Record<string, UnitArchive> } | null = null;
  try {
    legacy = JSON.parse(readFileSync(LEGACY_INDEX_PATH, 'utf8')) as { units?: Record<string, UnitArchive> };
  } catch {
    legacy = null; // unreadable: nothing to import, and nothing worth keeping either
  }
  for (const [identifier, unit] of Object.entries(legacy?.units ?? {})) {
    if (units[identifier] || !unit?.sessions) continue;
    await saveUnit(store, projectId, unit);
    units[identifier] = unit;
  }
  try {
    renameSync(LEGACY_INDEX_PATH, `${LEGACY_INDEX_PATH}.imported`);
  } catch {
    // another sweep imported it at the same moment
  }
}

/** True when the local file differs from what the index says was uploaded.
 * Size OR mtime is enough: an append changes both, and a rewrite that somehow
 * preserved size would still move mtime. */
export function needsUpload(prev: ArchivedSession | undefined, size: number, mtimeMs: number): boolean {
  if (!prev) return true;
  return prev.size !== size || Math.floor(prev.mtimeMs) !== Math.floor(mtimeMs);
}

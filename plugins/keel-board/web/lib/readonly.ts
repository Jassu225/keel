// lib/readonly.ts — SERVER-only: this board is read-only while its device is
// behind the store's data format, waits for the one-time project move, or its
// daemon (new code) has not read meta/settings yet (src/lib/versioning.ts; README "Versioning").
// The daemon publishes <dataDir>/version-status.json; every API route that
// writes to the store calls `readOnlyResponse()` first and answers 409, and
// lib/outbox.ts writeOrQueue refuses as a backstop. While the daemon has only
// not read meta/settings yet (`settings-unread`), a route whose store writes
// all go through the outbox (Firestore) is let through and its writes queue
// there (lib/serverdb.ts queuedWriteRefusal; review round 26 M6). Local-only
// routes (open a file, kill a process, pick a folder) are not gated.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { boardDataDir } from './boardConfig';
import type { VersionStatus } from './types';

export const VERSION_STATUS_FILE = 'version-status.json';

export function readVersionStatus(dataDir: string = boardDataDir()): VersionStatus | null {
  try {
    return JSON.parse(readFileSync(join(dataDir, VERSION_STATUS_FILE), 'utf8')) as VersionStatus;
  } catch {
    return null;
  }
}

/** Why this board may not write the store now, or null. */
export function readOnlyReason(dataDir: string = boardDataDir()): string | null {
  const s = readVersionStatus(dataDir);
  if (!s?.readOnly) return null;
  // Twin of src/lib/versioning.ts NEEDS_PROJECT_MOVE_MESSAGE (waiting for the one-time project move, not behind).
  if (s.needsProjectMove) return 'This board is read-only: your data needs the one-time project move: run `keel-board migrate-projects` in a terminal on one Mac.';
  // New code holds writes until its daemon has read meta/settings once (src/lib/versioning.ts SETTINGS_UNREAD);
  // routes whose writes all go through the outbox queue them instead (lib/serverdb.ts queuedWriteRefusal).
  if (s.readOnlyWhy === 'settings-unread') return "keel-board is starting and has not reached the store's settings yet: try again once it has.";
  return `This board is read-only: keel-board on this device is behind on the data format (schema ${s.schemaVersion} < ${s.storeSchemaVersion}). Nothing is written until it updates (keel-board update).`;
}

/**
 * Only waiting: this device's daemon (new code) has not read meta/settings yet
 * (`settings-unread`). Behind on the data format or waiting for the project
 * move come first (src/lib/versioning.ts readOnlyReason's order).
 */
export function settingsUnread(dataDir: string = boardDataDir()): boolean {
  const s = readVersionStatus(dataDir);
  return !!s?.readOnly && !s.needsProjectMove && s.readOnlyWhy === 'settings-unread';
}

/** A 409 for a store-writing route while read-only, else null (go on). */
export function readOnlyResponse(dataDir: string = boardDataDir()): NextResponse | null {
  const why = readOnlyReason(dataDir);
  return why ? NextResponse.json({ error: why, readOnly: true }, { status: 409 }) : null;
}

export class ReadOnlyError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ReadOnlyError';
  }
}

// lib/trackedFile.ts — SERVER-only: the projects this Mac follows, from
// <dataDir>/tracked.json (the daemon writes it: `{ "<commonDir>": {id, name,
// root, backup} }`; src/lib/projects.ts). There is no project.conf any more
// (one data folder per Mac): a route that needs a project's folder asks here.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTracked, type TrackedProject } from './projects';

export const TRACKED_FILE = 'tracked.json';

/** The projects this Mac follows; `[]` when the file is missing or not what the daemon writes. */
export function readTrackedProjects(dataDir: string): TrackedProject[] {
  try {
    return parseTracked(JSON.parse(readFileSync(join(dataDir, TRACKED_FILE), 'utf8')));
  } catch {
    return [];
  }
}

/** A followed project's folder on this Mac: its first root that exists. Undefined for an unknown project or when no root exists. */
export function projectRoot(dataDir: string, projectId: string | null | undefined): string | undefined {
  if (!projectId) return undefined;
  const p = readTrackedProjects(dataDir).find((t) => t.id === projectId);
  return p?.roots.find((r) => existsSync(r));
}

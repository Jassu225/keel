// lib/deskProject.ts — SERVER-only: the project a new Desk item is made in, and
// whether Briefing applies to it.
//
// The client sends the selected project; it counts only when it is a project
// this Mac follows (tracked.json) or one the store has a row for. Desk items
// always have a project: there is no "none".
import { projectBlock, projectEntry } from '@/lib/projectSettings';
import { parseReadFrom, type BriefingSource } from '@/lib/desk';
import { readFileSync } from 'node:fs';
import { boardDataDir } from './boardConfig';
import { isProjectId } from './projects';
import { getProjectDoc, getSettingsDoc, serverConfig } from './serverdb';
import { readTrackedProjects } from './trackedFile';
import type { ProjectDoc } from './types';
import { boardFiles } from './keel-home.mjs';

/** The known project's row (or, for a followed project the store has no row for yet, a bare one), or an error message for a 400. */
export async function deskProjectOf(raw: unknown): Promise<{ projectId: string; row: ProjectDoc | null } | { error: string }> {
  if (!isProjectId(raw)) return { error: 'projectId must be a project id' };
  let row: ProjectDoc | null = null;
  try {
    row = await getProjectDoc(raw);
  } catch {
    // the store is not readable: only a followed project counts
  }
  if (row || readTrackedProjects(boardDataDir()).some((t) => t.id === raw)) return { projectId: raw, row };
  return { error: `unknown project ${raw}` };
}

/** A project's Briefing `enabled` (its own settings, lib/projectSettings.ts): the store's entry when it is at least as new as the file's, else the file's. */
export async function briefingEnabled(projectId: string): Promise<boolean> {
  return (await briefingOf(projectId)).enabled;
}

/** A project's Briefing switch and "Read from" (null: never saved), from the same copy as briefingEnabled. */
export async function briefingOf(projectId: string): Promise<{ enabled: boolean; readFrom: BriefingSource[] | null }> {
  let file: Record<string, unknown> = {};
  try {
    const s = JSON.parse(readFileSync(boardFiles(boardDataDir()).settings, 'utf8'));
    if (s && typeof s === 'object' && !Array.isArray(s)) file = s;
  } catch {
    // no settings file: Briefing is off
  }
  let src: Record<string, unknown> = file;
  if (serverConfig().dbProvider === 'firestore') {
    const doc = (await getSettingsDoc().catch(() => undefined)) as Record<string, unknown> | null | undefined;
    const stamp = (v: unknown): string => (typeof v === 'string' ? v : '');
    const own = (s: Record<string, unknown>) => projectEntry(s, projectId);
    if (doc) {
      const storeNewer = own(doc) ? stamp(own(doc)!.updatedAt) >= stamp(own(file)?.updatedAt) : !own(file) && stamp(doc.sharedUpdatedAt) >= stamp(file.sharedUpdatedAt);
      if (storeNewer) src = doc;
    }
  }
  const block = projectBlock(src, projectId, 'briefing');
  return { enabled: !!block && block.enabled === true, readFrom: parseReadFrom(block?.sources) };
}

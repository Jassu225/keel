// lib/deskProject.ts — SERVER-only: the project a new Desk item is made in, and
// whether Briefing applies to it.
//
// The client sends the selected project; it counts only when it is a project
// this Mac follows (tracked.json) or one the store has a row for. Desk items
// always have a project: there is no "none".
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boardDataDir } from './boardConfig';
import { isProjectId } from './projects';
import { getProjectDoc, getSettingsDoc, serverConfig } from './serverdb';
import { readTrackedProjects } from './trackedFile';
import type { ProjectDoc } from './types';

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

/** Settings → Briefing `enabled`: the store's shared block when it is at least as new as the file's, else the file's. */
export async function briefingEnabled(): Promise<boolean> {
  let file: Record<string, unknown> = {};
  try {
    const s = JSON.parse(readFileSync(join(boardDataDir(), 'board-settings.json'), 'utf8'));
    if (s && typeof s === 'object' && !Array.isArray(s)) file = s;
  } catch {
    // no settings file: Briefing is off
  }
  let block = file.briefing as Record<string, unknown> | undefined;
  if (serverConfig().dbProvider === 'firestore') {
    const doc = await getSettingsDoc().catch(() => undefined);
    const stamp = (v: unknown): string => (typeof v === 'string' ? v : '');
    if (doc && stamp(doc.sharedUpdatedAt) >= stamp(file.sharedUpdatedAt)) block = doc.briefing;
  }
  return !!block && block.enabled === true;
}

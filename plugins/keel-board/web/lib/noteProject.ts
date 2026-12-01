// lib/noteProject.ts — SERVER-only: the project a new note is made in (POST
// /api/notes, POST /api/notes/slack/resolve). The client sends the selected
// project; it counts only when it is a project this Mac follows (tracked.json)
// or one the store has a row for. A note sent with no project is stored with
// none, which makes it the master project's (lib/projects.ts notesOfProject).
import { boardDataDir } from './boardConfig';
import { parseNoteProject } from './projects';
import { getProjectDoc } from './serverdb';
import { readTrackedProjects } from './trackedFile';

/** The note's `projectId` ('' for none), or an error message for a 400. */
export async function noteProjectOf(raw: unknown): Promise<{ projectId: string } | { error: string }> {
  const p = parseNoteProject(raw);
  if ('error' in p || !p.projectId) return p;
  if (readTrackedProjects(boardDataDir()).some((t) => t.id === p.projectId)) return p;
  try {
    if (await getProjectDoc(p.projectId)) return p;
  } catch {
    // the store is not readable: only a followed project counts
  }
  return { error: `unknown project ${p.projectId}` };
}

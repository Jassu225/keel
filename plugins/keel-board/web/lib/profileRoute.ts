// lib/profileRoute.ts — SERVER-only: the shared first step of the /api/profile routes: which
// project, and its main checkout on this Mac (the first of its folders that exists, from
// tracked.json). Every `keel project` run and every plugin lookup happens in that folder.
import { boardDataDir } from './boardConfig';
import { isProjectId } from './projects';
import { projectRoot, readTrackedProjects } from './trackedFile';

export type LocalProject = { ok: true; id: string; root: string } | { ok: false; status: number; error: string };

/** `id` as a project this Mac follows, with its folder. 400: not an id; 404: this Mac does not follow it or has no folder for it. */
export function localProject(id: unknown, dataDir = boardDataDir()): LocalProject {
  if (!isProjectId(id)) return { ok: false, status: 400, error: 'project (the project id) is required' };
  if (!readTrackedProjects(dataDir).some((t) => t.id === id)) return { ok: false, status: 404, error: `this Mac does not follow ${id}` };
  const root = projectRoot(dataDir, id);
  if (!root) return { ok: false, status: 404, error: `${id} has no folder on this Mac` };
  return { ok: true, id, root };
}

// lib/checkpoints.test.ts — a session file's project decision is made again
// when the project it names is no longer followed (H2: an id realigned to the
// store's, or a project dropped), so the session reaches its card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Checkpoints, decideFileProject } from './checkpoints.js';
import { projectOfFolder, type ProjectContext } from './projects.js';

const ctx = (id: string, root: string): Pick<ProjectContext, 'id' | 'roots' | 'worktreePaths'> => ({
  id,
  roots: [{ root, commonDir: `${root}/.git` }],
  worktreePaths: [],
});

test('decision under the local id L; the contexts now hold only S with the same root → the session is attributed to S', () => {
  const cps = new Checkpoints();
  const file = '/h/.claude/projects/-repo/s1.jsonl';
  cps.set(file, { byteOffset: 10, fileSize: 10, inode: 1, sessionId: 's1', inProject: true, projectId: 'karmasuite-local1' });
  cps.set('/h/.claude/projects/-other/s2.jsonl', { byteOffset: 5, fileSize: 5, inode: 2, sessionId: 's2', inProject: false, projectId: null });
  cps.set('/events', { byteOffset: 1, fileSize: 1, inode: 0, sessionId: '__events__' });

  const contexts = [ctx('karmasuite-store1', '/repo')];
  const followed = new Set(contexts.map((c) => c.id));
  // The cwd's common dir is the repo's: S's root.
  const decide = (cwd: string): string | null => projectOfFolder(cwd, '/repo/.git', contexts);

  assert.deepEqual(cps.forgetUnfollowed(followed), [file], 'only the decision naming L is forgotten');
  assert.equal(cps.get(file)!.projectId, undefined);
  assert.equal(cps.get(file)!.byteOffset, 10, 'the offset stays: only the decision is made again');
  assert.equal(cps.get('/h/.claude/projects/-other/s2.jsonl')!.projectId, null, '"no project" stays (forgetOutsiders is for that)');
  assert.equal(decideFileProject(cps.get(file), '/repo', (id) => followed.has(id), decide), 'karmasuite-store1');
  assert.deepEqual(cps.forgetOutsiders(), ['/h/.claude/projects/-other/s2.jsonl'], 'a project added: the "none" decisions, for a re-read');
});

test('decideFileProject: a followed decision and "none" are kept; an unfollowed one is made again even if not forgotten (a restart)', () => {
  const followed = (id: string): boolean => id === 'karmasuite-store1';
  const decide = (): string | null => 'karmasuite-store1';
  assert.equal(decideFileProject({ projectId: 'karmasuite-store1' }, '/repo', followed, () => 'other-aaaaaa'), 'karmasuite-store1');
  assert.equal(decideFileProject({ projectId: null }, '/repo', followed, decide), null);
  assert.equal(decideFileProject({ projectId: 'karmasuite-local1' }, '/repo', followed, decide), 'karmasuite-store1');
  assert.equal(decideFileProject({ projectId: 'karmasuite-local1' }, null, followed, decide), undefined, 'no cwd read yet');
  assert.equal(decideFileProject(undefined, '/repo', followed, () => null), null);
});

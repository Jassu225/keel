import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseStateYaml, worktreeHolding } from './stateyaml.js';

const MAIN = '/Users/x/karmasuite/karmasuite';
const WT = '/Users/x/karmasuite/karmasuite-worktree/x/kar-13509-enable-default';
const OTHER = '/Users/x/karmasuite/karmasuite-worktree/x/kar-13483-auto-gl';
const STATE = (root: string, id = 'kar-13509') => `${root}/workflow/x/tickets/${id}/state.yaml`;

test("worktreeHolding: the unit's own worktree holding its state.yaml", () => {
  assert.equal(worktreeHolding(STATE(WT), 'KAR-13509', [MAIN, WT, OTHER], MAIN), WT);
  assert.equal(worktreeHolding(STATE(`${WT}/`.slice(0, -1)), 'KAR-13509', [MAIN, `${WT}/`], `${MAIN}/`), WT, 'trailing slashes');
});

test("worktreeHolding: another ticket's copy inside a worktree never claims it", () => {
  // Every worktree carries the whole workflow/ folder: KAR-11021's copy inside KAR-13483's worktree.
  assert.equal(worktreeHolding(STATE(OTHER, 'kar-11021'), 'KAR-11021', [MAIN, WT, OTHER], MAIN), null);
  assert.equal(worktreeHolding(STATE(OTHER, 'kar-13509'), 'KAR-13509', [MAIN, WT, OTHER], MAIN), null);
});

test('worktreeHolding: never the main checkout, an unknown worktree, or a look-alike name', () => {
  assert.equal(worktreeHolding(STATE(MAIN), 'KAR-13509', [MAIN, WT], MAIN), null);
  assert.equal(worktreeHolding(STATE(WT), 'KAR-13509', [MAIN], MAIN), null);
  const lookAlike = '/Users/x/karmasuite/karmasuite-worktree/x/kar-135090-x';
  assert.equal(worktreeHolding(STATE(lookAlike), 'KAR-13509', [MAIN, lookAlike], MAIN), null);
});

// ── unit: (work that did not come from a tracker) ───────────────────────────

const writeState = (rel: string, yaml: string): string => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-state-'));
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, yaml);
  return path;
};

const PHASES = `phases:
  - number: 1
    name: context-creation
    status: COMPLETED
  - number: 2
    name: codebase-research
    status: IN_PROGRESS
`;

test('parseStateYaml: a unit: block reads as a unit', () => {
  const path = writeState(
    'workflow/x/units/shared-board/state.yaml',
    `worktree_dir: ~/code/p-worktree/shared-board
unit:
  identifier: shared-board
  name: Share the board listeners
  url: https://example.com/backlog#shared-board
  description: As asked
  source:
    kind: backlog
    ref: "docs/backlog.md: Share the board listeners"
    url: null
${PHASES}`,
  );
  const d = parseStateYaml(path)!.doc;
  assert.equal(d.type, 'unit');
  assert.equal(d.unitId, 'shared-board');
  assert.equal(d.identifier, 'shared-board');
  assert.equal(d.title, 'Share the board listeners');
  assert.equal(d.linearUrl, 'https://example.com/backlog#shared-board');
  assert.deepEqual(d.source, { kind: 'backlog', ref: 'docs/backlog.md: Share the board listeners' });
  assert.deepEqual(d.phases.map((p) => [p.number, p.status]), [[1, 'COMPLETED'], [2, 'IN_PROGRESS']]);
  assert.equal(d.linearStatus, null);
});

test('parseStateYaml: a unit with no source, or none of the fields, still parses', () => {
  const none = parseStateYaml(writeState('workflow/x/units/fix-typo/state.yaml', `unit:\n  name: Fix the typo\n${PHASES}`))!.doc;
  assert.equal(none.type, 'unit');
  assert.equal(none.identifier, 'fix-typo', 'the folder name when the file gives no identifier');
  assert.equal(none.title, 'Fix the typo');
  assert.equal(none.source, null);
  assert.equal(none.linearUrl, null);
  const prompt = parseStateYaml(
    writeState('workflow/x/units/a/state.yaml', `unit:\n  identifier: a\n  name: A\n  source:\n    kind: prompt\n    url: https://x.test/p\n${PHASES}`),
  )!.doc;
  assert.deepEqual(prompt.source, { kind: 'prompt', url: 'https://x.test/p' });
  const noKind = parseStateYaml(writeState('workflow/x/units/b/state.yaml', `unit:\n  identifier: b\n  name: B\n  source: {}\n${PHASES}`))!.doc;
  assert.equal(noKind.source, null);
});

test('parseStateYaml: ticket and project files are read as before (no source, never a unit)', () => {
  const ticket = parseStateYaml(
    writeState('workflow/x/tickets/KAR-1/state.yaml', `ticket:\n  identifier: KAR-1\n  name: A ticket\n  url: https://linear.app/t/KAR-1\n  status:\n    name: In Progress\n${PHASES}`),
  )!.doc;
  assert.equal(ticket.type, 'ticket');
  assert.equal(ticket.linearStatus, 'In Progress');
  assert.equal('source' in ticket, false);
  const project = parseStateYaml(writeState('workflow/x/proj/state.yaml', `project:\n  identifier: proj\n  name: A project\n${PHASES}`))!.doc;
  assert.equal(project.type, 'project');
  assert.equal('source' in project, false);
  // Neither key: the path decides, as before.
  assert.equal(parseStateYaml(writeState('workflow/x/tickets/KAR-2/state.yaml', PHASES))!.doc.type, 'ticket');
  assert.equal(parseStateYaml(writeState('workflow/x/other/state.yaml', PHASES))!.doc.type, 'project');
});

test('state.yaml: the top-level auto block reaches the card as state.auto (the board reads it there)', () => {
  const path = writeState(
    'workflow/x/tickets/kar-9/state.yaml',
    ['ticket:', '  identifier: KAR-9', '  title: T', 'auto:', '  on: true', '  since: "2026-12-02T10:00:00.000Z"', '  by: keel-start-ticket', 'phases: []', ''].join('\n'),
  );
  const parsed = parseStateYaml(path);
  assert.deepEqual(parsed?.doc.state?.auto, { on: true, since: '2026-12-02T10:00:00.000Z', by: 'keel-start-ticket' });
});

test('state.yaml: the top-level app (the ticket\'s agent) reaches the card as state.app, for a ticket and a unit', () => {
  const t = parseStateYaml(writeState('workflow/x/tickets/kar-9/state.yaml', ['app: codex', 'ticket:', '  identifier: KAR-9', '  name: T', 'phases: []', ''].join('\n')));
  assert.equal(t?.doc.state?.app, 'codex');
  const u = parseStateYaml(writeState('workflow/x/units/fix/state.yaml', ['app: claude', 'unit:', '  identifier: fix', '  name: Fix', 'phases: []', ''].join('\n')));
  assert.equal(u?.doc.state?.app, 'claude');
  const none = parseStateYaml(writeState('workflow/x/tickets/kar-8/state.yaml', ['ticket:', '  identifier: KAR-8', '  name: T', 'phases: []', ''].join('\n')));
  assert.equal(none?.doc.state?.app, undefined);
});

test('parseStateYaml: workflow version 2 is stored under the numbers version 1 has (plan 9, implementation 10)', () => {
  const at = (n: number, name: string) => `  - number: ${n}\n    name: ${name}\n    status: COMPLETED\n`;
  const d = parseStateYaml(
    writeState(
      'workflow/x/tickets/KAR-20/state.yaml',
      `version: 2\nticket:\n  identifier: KAR-20\n  name: T\nphases:\n${at(1, 'context-creation')}${at(2, 'codebase-research')}${at(3, 'implementation-plan-creation')}${at(4, 'implementation')}`,
    ),
  )!.doc;
  assert.deepEqual(d.phases.map((p) => p.number), [1, 2, 9, 10]);
  // Version 1's project workflow keeps its own 3 and 4.
  const p = parseStateYaml(
    writeState('workflow/x/old/state.yaml', `project:\n  name: P\nphases:\n${at(3, 'initial-prd-draft')}${at(4, 'prd-user-stories')}`),
  )!.doc;
  assert.deepEqual(p.phases.map((x) => x.number), [3, 4]);
});

test('parseStateYaml: the plan and the implementation are told by name, whatever number the file gives them', () => {
  const at = (n: number, name: string, status: string) => `  - number: ${n}\n    name: ${name}\n    status: ${status}\n    iterations:\n      - started_at: 2026-12-0${n % 9 || 9}\n`;
  const read = (id: string, head: string, body: string) =>
    parseStateYaml(writeState(`workflow/x/tickets/${id}/state.yaml`, `${head}ticket:\n  identifier: ${id}\n  name: T\nphases:\n${body}`))!.doc.phases;
  const mixed = read('KAR-21', '', at(9, 'implementation-plan-creation', 'COMPLETED') + at(10, 'implementation', 'COMPLETED') + at(4, 'implementation', 'IN_PROGRESS'));
  assert.deepEqual(mixed.map((p) => [p.number, p.status, p.iterations?.length]), [[9, 'COMPLETED', 1], [10, 'IN_PROGRESS', 2]]);
  assert.deepEqual(read('KAR-22', 'version: 2\n', at(3, 'plan', 'COMPLETED') + at(4, 'build', 'IN_PROGRESS')).map((p) => p.number), [9, 10]);
});

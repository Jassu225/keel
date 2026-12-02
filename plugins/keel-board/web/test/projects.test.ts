// The board's several-projects logic (lib/projects.ts, lib/projectStorage.ts): which project shows, and the per-project filters.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readStoredProject, writeStoredProject, PROJECT_STORAGE_KEY } from '@/lib/projectStorage';
import {
  cardUid,
  cardsOfProject,
  commandsOfProject,
  errorProject,
  effectiveMasterProject,
  errorsOfProject,
  followedIds,
  isProjectColour,
  masterSettingOf,
  remindersOfProject,
  selectProject,
  sessionsOfProject,
  uidOf,
  unitIdsLine,
} from '@/lib/projects';
import { derivePhaseModel } from '@/lib/phasemodel';
import type { DeviceCommandDoc, ReminderDoc, SessionDoc, WorkUnitDoc } from '@/lib/types';

const rows = [
  { uid: 'zeta-aaa111', name: 'Zeta' },
  { uid: 'alpha-bbb222', name: 'Alpha' },
  { uid: 'karma-ccc333', name: 'KarmaSuite' },
];
const followed = [
  { id: 'zeta-aaa111', name: 'Zeta' },
  { id: 'karma-ccc333', name: 'KarmaSuite' },
];

// ── selection order ─────────────────────────────────────────────────────────

test('the address wins over the stored choice', () => {
  assert.equal(selectProject({ url: 'alpha-bbb222', stored: 'zeta-aaa111', followed, projects: rows }), 'alpha-bbb222');
});

test('no address: the stored choice', () => {
  assert.equal(selectProject({ url: null, stored: 'zeta-aaa111', followed, projects: rows }), 'zeta-aaa111');
});

test('neither: the first project this Mac follows, by name', () => {
  assert.equal(selectProject({ url: null, stored: null, followed, projects: rows }), 'karma-ccc333');
});

test('a choice that names no `projects` row is skipped', () => {
  assert.equal(selectProject({ url: 'gone-111', stored: 'also-gone-2', followed, projects: rows }), 'karma-ccc333');
  assert.equal(selectProject({ url: 'not an id!', stored: 'zeta-aaa111', followed, projects: rows }), 'zeta-aaa111');
});

test('a followed project with no row is skipped; with none followed, the first row by name', () => {
  assert.equal(selectProject({ url: null, stored: null, followed: [{ id: 'nope-999', name: 'A' }], projects: rows }), 'alpha-bbb222');
  assert.equal(selectProject({ url: null, stored: null, followed: [], projects: rows }), 'alpha-bbb222');
});

test('no rows yet: a well-formed address or stored id is taken as it is; otherwise the followed list stands in; else null', () => {
  assert.equal(selectProject({ url: 'alpha-bbb222', stored: null, followed: [], projects: [] }), 'alpha-bbb222');
  assert.equal(selectProject({ url: null, stored: 'zeta-aaa111', followed: [], projects: [] }), 'zeta-aaa111');
  assert.equal(selectProject({ url: 'bad id', stored: null, followed, projects: [] }), 'karma-ccc333');
  assert.equal(selectProject({ url: null, stored: null, followed: [], projects: [] }), null);
});

// ── localStorage (every access in try/catch) ────────────────────────────────

test('storage that throws on access, read or write is treated as empty', () => {
  const noAccess = (): never => {
    throw new Error('SecurityError');
  };
  assert.equal(readStoredProject(noAccess), null);
  assert.equal(writeStoredProject('alpha-bbb222', noAccess), false);
  const throwing = {
    getItem: (): never => {
      throw new Error('blocked');
    },
    setItem: (): never => {
      throw new Error('quota');
    },
  };
  assert.equal(readStoredProject(() => throwing), null);
  assert.equal(writeStoredProject('alpha-bbb222', () => throwing), false);
  assert.equal(readStoredProject(() => null), null);
  assert.equal(selectProject({ url: null, stored: readStoredProject(noAccess), followed, projects: rows }), 'karma-ccc333', 'selection goes on without it');
});

test('storage works: written under keel.project, read back', () => {
  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  assert.equal(PROJECT_STORAGE_KEY, 'keel.project');
  assert.equal(writeStoredProject('zeta-aaa111', () => store), true);
  assert.equal(mem.get('keel.project'), 'zeta-aaa111');
  assert.equal(readStoredProject(() => store), 'zeta-aaa111');
});

// ── followed ────────────────────────────────────────────────────────────────

test('followedIds: every device’s projects, forgotten devices left out, plus this Mac’s tracked ids', () => {
  const ids = followedIds(
    [{ projects: { 'a-111': {} } }, { projects: { 'b-222': {} }, forgotten: true }, { projects: undefined }],
    ['t-333'],
  );
  assert.deepEqual([...ids].sort(), ['a-111', 't-333']);
});

// ── filters ─────────────────────────────────────────────────────────────────

const unit = (unitId: string, projectId?: string, type: WorkUnitDoc['type'] = 'ticket'): WorkUnitDoc =>
  ({ unitId, projectId, uid: projectId ? cardUid(projectId, unitId) : undefined, type, identifier: unitId }) as WorkUnitDoc;

test('cards and sessions: only the selected project’s; a row with no project is in none', () => {
  const units = [unit('KAR-12', 'karma-ccc333'), unit('KAR-12', 'alpha-bbb222'), unit('OLD-1')];
  assert.deepEqual(cardsOfProject(units, 'alpha-bbb222').map(uidOf), ['alpha-bbb222~KAR-12']);
  assert.deepEqual(cardsOfProject(units, 'karma-ccc333').map(uidOf), ['karma-ccc333~KAR-12']);
  assert.deepEqual(cardsOfProject(units, null), []);
  assert.equal(uidOf(unit('OLD-1')), 'OLD-1', 'a card from before projects keeps its bare unit as key');
  const sessions = [{ sessionId: 's1', projectId: 'a-111' }, { sessionId: 's2' }, { sessionId: 's3', projectId: 'b-222' }] as SessionDoc[];
  assert.deepEqual(sessionsOfProject(sessions, 'a-111').map((s) => s.sessionId), ['s1']);
});

test('reminders: custom and pause of the project; notes and rows without a project never', () => {
  const r = (uid: string, kind: ReminderDoc['kind'], projectId: string): ReminderDoc => ({ uid, kind, projectId, createdAt: '' }) as ReminderDoc;
  const list = [r('c1', 'custom', 'a-111'), r('p1', 'pause', 'a-111'), r('c2', 'custom', 'b-222'), r('n1', 'note', 'a-111'), r('c3', 'custom', '')];
  assert.deepEqual(remindersOfProject(list, 'a-111').map((x) => x.uid), ['c1', 'p1']);
  assert.deepEqual(remindersOfProject(list, 'b-222').map((x) => x.uid), ['c2']);
  assert.deepEqual(remindersOfProject(list, null), []);
});

// ── the retired master project (the fallback while `masters` is absent) ──────────────────────────────────────────────────────

const tracked = [
  { id: 'zeta-aaa111', roots: ['/work/zeta'] },
  { id: 'karma-ccc333', roots: ['/work/karma', '/work/karma-second/'] },
];

test('master project: the shared setting wins when it names a project row', () => {
  const m = effectiveMasterProject({ masterProjectId: 'alpha-bbb222', rootPath: '/work/karma', tracked, followed, projects: rows });
  assert.equal(m, 'alpha-bbb222');
});

test('master project: a setting that names no project row falls through to the rule', () => {
  const m = effectiveMasterProject({ masterProjectId: 'gone-111', rootPath: '/work/karma', tracked, followed, projects: rows });
  assert.equal(m, 'karma-ccc333');
});

test('master project: unset = the followed project whose root is KEEL_PROJECT_ROOT_PATH (trailing slash and second clone included)', () => {
  assert.equal(effectiveMasterProject({ rootPath: '/work/karma', tracked, followed, projects: rows }), 'karma-ccc333');
  assert.equal(effectiveMasterProject({ rootPath: '/work/karma-second', tracked, followed, projects: rows }), 'karma-ccc333');
  assert.equal(effectiveMasterProject({ masterProjectId: null, rootPath: '/work/zeta/', tracked, followed, projects: rows }), 'zeta-aaa111');
});

test('master project: no root match = the first followed project by name; none followed = the first row', () => {
  assert.equal(effectiveMasterProject({ rootPath: '/elsewhere', tracked, followed, projects: rows }), 'karma-ccc333');
  assert.equal(effectiveMasterProject({ rootPath: null, tracked, followed, projects: rows }), 'karma-ccc333');
  assert.equal(effectiveMasterProject({ rootPath: '/work/karma', tracked: [], followed: [], projects: rows }), 'alpha-bbb222');
  assert.equal(effectiveMasterProject({ tracked: [], followed: [], projects: [] }), null);
});

test('master project: a root of a project with no row is skipped once rows have arrived', () => {
  const t = [{ id: 'ghost-999', roots: ['/work/ghost'] }, ...tracked];
  assert.equal(effectiveMasterProject({ rootPath: '/work/ghost', tracked: t, followed, projects: rows }), 'karma-ccc333');
});

// ── one master per project ──────────────────────────────────────────────────

test('masterSettingOf: with `masters` present only the project’s own entry counts (no entry = no master)', () => {
  const settings = {
    masterDeviceId: 'dev-old',
    masterProjectId: 'karma-ccc333',
    masters: {
      'karma-ccc333': { deviceId: 'dev-a', stopped: false, stoppedAt: null },
      'zeta-aaa111': { deviceId: 'dev-b', stopped: true, stoppedAt: '2026-12-01T10:00:00Z' },
      'alpha-bbb222': { deviceId: null, stopped: false, stoppedAt: null },
    },
  };
  assert.deepEqual(masterSettingOf(settings, 'karma-ccc333', 'karma-ccc333'), { deviceId: 'dev-a', stopped: false, stoppedAt: null });
  assert.deepEqual(masterSettingOf(settings, 'zeta-aaa111', null), { deviceId: 'dev-b', stopped: true, stoppedAt: '2026-12-01T10:00:00Z' });
  assert.equal(masterSettingOf(settings, 'alpha-bbb222', null).deviceId, null);
  assert.equal(masterSettingOf(settings, 'other-ddd444', null).deviceId, null);
  // The retired fields are not read once `masters` exists.
  assert.equal(masterSettingOf({ masterDeviceId: 'dev-old', masters: {} }, 'karma-ccc333', 'karma-ccc333').deviceId, null);
});

test('masterSettingOf: while `masters` is absent the retired master belongs to masterProjectId, else the effective project', () => {
  assert.equal(masterSettingOf({ masterDeviceId: 'dev-a', masterProjectId: 'zeta-aaa111' }, 'zeta-aaa111', 'karma-ccc333').deviceId, 'dev-a');
  assert.equal(masterSettingOf({ masterDeviceId: 'dev-a', masterProjectId: 'zeta-aaa111' }, 'karma-ccc333', 'karma-ccc333').deviceId, null);
  assert.equal(masterSettingOf({ masterDeviceId: 'dev-a' }, 'karma-ccc333', 'karma-ccc333').deviceId, 'dev-a');
  assert.equal(masterSettingOf({ masterDeviceId: 'dev-a' }, 'zeta-aaa111', 'karma-ccc333').deviceId, null);
  assert.equal(masterSettingOf({ masterDeviceId: 'dev-a', masters: null }, 'karma-ccc333', 'karma-ccc333').deviceId, 'dev-a');
  assert.equal(masterSettingOf({ masterDeviceId: '' }, 'karma-ccc333', 'karma-ccc333').deviceId, null);
  assert.equal(masterSettingOf(null, 'karma-ccc333', 'karma-ccc333').deviceId, null);
  assert.equal(masterSettingOf({ masterDeviceId: 'dev-a' }, null, 'karma-ccc333').deviceId, null);
});

test('commands: args.project is the selected project, or there is none', () => {
  const c = (uid: string, project?: string): DeviceCommandDoc => ({ uid, command: 'backup', args: { project } }) as DeviceCommandDoc;
  const list = [c('1', 'a-111'), c('2', 'b-222'), c('3')];
  assert.deepEqual(commandsOfProject(list, 'a-111').map((x) => x.uid), ['1', '3']);
  assert.deepEqual(commandsOfProject(list, 'b-222').map((x) => x.uid), ['2', '3']);
});

test('errors: keys ending in the project id, or with no project part', () => {
  assert.equal(errorProject('job:backup:karma-ccc333'), 'karma-ccc333');
  assert.equal(errorProject('job:masterRequests'), null);
  assert.equal(errorProject('listener:settings'), null);
  assert.equal(errorProject('job:linear:Not An Id'), null);
  const list = [{ key: 'job:backup:a-111' }, { key: 'job:backup:b-222' }, { key: 'listener:workUnits' }, { key: 'job:projects' }];
  assert.deepEqual(errorsOfProject(list, 'a-111').map((e) => e.key), ['job:backup:a-111', 'listener:workUnits', 'job:projects']);
  assert.deepEqual(errorsOfProject(list, 'b-222').map((e) => e.key), ['job:backup:b-222', 'listener:workUnits', 'job:projects']);
});

test('colours: only the eight', () => {
  assert.equal(isProjectColour('#3B82F6'), true);
  assert.equal(isProjectColour('#123456'), false);
  assert.equal(isProjectColour(undefined), false);
});

test('phase model from the selected project’s cards only', () => {
  const withPhases = (projectId: string, type: WorkUnitDoc['type'], phases: { number: number; name: string }[]): WorkUnitDoc =>
    ({ ...unit('X', projectId, type), phases }) as WorkUnitDoc;
  const all = [
    withPhases('a-111', 'ticket', []),
    withPhases('b-222', 'project', [{ number: 3, name: 'prd-creation' }]),
  ];
  const a = derivePhaseModel(cardsOfProject(all, 'a-111')).map((p) => p.number);
  const b = derivePhaseModel(cardsOfProject(all, 'b-222')).map((p) => p.number);
  assert.deepEqual(a, [0, 1, 2, 9, 10]);
  assert.ok(b.includes(3) && b.includes(8), 'project template only for the project with a project card');
});

test('unitIdsLine: the prefix and the first ids, or how to set one', () => {
  assert.deepEqual(unitIdsLine({ unitPrefix: 'AGW' }), { text: 'Unit ids: AGW-1, AGW-2, …', command: null });
  assert.deepEqual(unitIdsLine({}), { text: 'no unit prefix yet:', command: 'keel-project prefix <up to 4 letters or digits>' });
  assert.equal(unitIdsLine(null).command, 'keel-project prefix <up to 4 letters or digits>');
});

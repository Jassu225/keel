// lib/profile-sync.ts: the decision table, the settings rule, and whole passes against the in-memory
// store (docDeviceStore over MemoryDocDb) with a fake `keel-project` that edits a temp projects.json.
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { docDeviceStore } from './db/devicestore.js';
import { MemoryDocDb } from './db/docdb.js';
import type { ProjectDoc, SettingsDoc } from './db/types.js';
import {
  ProfileSync,
  STALE_EXIT,
  changedKeys,
  decideProfile,
  decideSettings,
  jsonErrorPlace,
  jsonObjectIn,
  parseRegistryText,
  removesKeys,
  tNewer,
  IMPORT_RETRY_MS,
  LAST_GOOD_FILE,
  PENDING_MS,
  SYNCED_FILE,
  SYNC_STATUS_FILE,
  type Json,
  type ProfileSyncDeps,
  type SyncedProject,
} from './profile-sync.js';
import type { KsProjectResult, KsProjectRun } from './projects.js';

const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'psync-'));
  made.push(d);
  return d;
};

const A: Json = { rules: ['ks:rules/a.md'] };
const B: Json = { rules: ['ks:rules/b.md'] };
const C: Json = { rules: ['ks:rules/c.md'] };
const T1 = '2026-01-01T10:00:00.000Z';
const T2 = '2026-01-01T11:00:00.000Z';
const T3 = '2026-01-01T12:00:00.000Z';

// ── the decision table ──────────────────────────────────────────────────────

test('decideProfile: every row of the table', () => {
  const none = { legacy: false } as const;
  // F == T: converge, whatever S says (an ack, a crash between the file and S, two Macs importing the same profile)
  assert.equal(decideProfile({ f: A, s: undefined, t: { profile: A, at: T1 }, ...none }), 'converge');
  assert.equal(decideProfile({ f: A, s: { profile: B, at: T1 }, t: { profile: A, at: T2 }, ...none }), 'converge');
  // nothing anywhere
  assert.equal(decideProfile({ s: undefined, t: {}, ...none }), 'none');
  assert.equal(decideProfile({ s: undefined, t: {}, legacy: true }), 'import');
  // T empty, F set: push
  assert.equal(decideProfile({ f: A, s: undefined, t: {}, ...none }), 'push');
  assert.equal(decideProfile({ f: A, s: { profile: A, at: T1 }, t: {}, ...none }), 'push');
  // F empty, T set: pull
  assert.equal(decideProfile({ s: undefined, t: { profile: A, at: T1 }, ...none }), 'pull');
  assert.equal(decideProfile({ s: { profile: A, at: T1 }, t: { profile: B, at: T2 }, ...none }), 'pull');
  // both, F == S (not edited here)
  assert.equal(decideProfile({ f: A, s: { profile: A, at: T1 }, t: { profile: B, at: T2 }, ...none }), 'pull');
  assert.equal(decideProfile({ f: A, s: { profile: A, at: T2 }, t: { profile: B, at: T1 }, ...none }), 'push', 'the store is older than what was synced: it lost it');
  // both, F != S (edited here)
  assert.equal(decideProfile({ f: B, s: { profile: A, at: T2 }, t: { profile: A, at: T2 }, ...none }), 'push', 'T not newer: send the edit');
  assert.equal(decideProfile({ f: B, s: { profile: A, at: T1 }, t: { profile: C, at: T2 }, ...none }), 'pull-replacing', 'T newer: it wins, the edit is saved');
  // never synced here: both present and different, T stamped: the store's wins and F is saved
  assert.equal(decideProfile({ f: B, s: undefined, t: { profile: C, at: T1 }, ...none }), 'pull-replacing');
});

test('decideProfile: a push waiting in the outbox is waited for, an hour at most, and not once F changed again', () => {
  const now = Date.parse(T2);
  const s: SyncedProfileFixture = { profile: A, at: T1, pending: B, pendingSince: T2 };
  assert.equal(decideProfile({ f: B, s, t: { profile: A, at: T1 }, legacy: false, now }), 'wait');
  assert.equal(decideProfile({ f: B, s, t: { profile: A, at: T1 }, legacy: false, now: now + PENDING_MS + 1 }), 'push', 'given up: sent again');
  assert.equal(decideProfile({ f: C, s, t: { profile: A, at: T1 }, legacy: false, now }), 'push', 'edited again meanwhile');
  assert.equal(decideProfile({ f: B, s, t: { profile: B, at: T3 }, legacy: false, now }), 'converge', 'the snapshot shows it: the ack');
});
type SyncedProfileFixture = SyncedProject;

test('tNewer compares the store stamps; the same stamp with other content is newer', () => {
  assert.equal(tNewer({ profile: A, at: T2 }, { profile: A, at: T1 }), true);
  assert.equal(tNewer({ profile: A, at: T1 }, { profile: A, at: T2 }), false);
  assert.equal(tNewer({ profile: A, at: T1 }, { profile: A, at: T1 }), false);
  assert.equal(tNewer({ profile: B, at: T1 }, { profile: A, at: T1 }), true);
  assert.equal(tNewer({ at: T3 }, { profile: A, at: T1 }), false, 'no profile in the store: nothing newer');
  assert.equal(tNewer({ profile: A, at: T1 }, undefined), true);
});

test('settings: the store wins, a hand edit sends only the keys that changed, removals come back from the store', () => {
  const s = { reminders: { on: true }, briefing: { enabled: false }, updatedAt: T1 };
  assert.deepEqual(decideSettings({ f: s, s, t: s }), { action: 'none' });
  assert.deepEqual(decideSettings({ f: s, s, t: { ...s, updatedAt: T2 } }), { action: 'pull', replaced: false });
  assert.deepEqual(decideSettings({ f: { ...s, briefing: { enabled: true } }, s, t: s }), { action: 'push', keys: ['briefing'] });
  assert.deepEqual(decideSettings({ f: { ...s, briefing: { enabled: true } }, s, t: { ...s, updatedAt: T2 } }), { action: 'pull', replaced: true }, 'both changed: store wins');
  assert.deepEqual(decideSettings({ f: { reminders: s.reminders, updatedAt: T1 }, s, t: s }), { action: 'pull', replaced: false }, 'a removed key can not be merged away');
  assert.deepEqual(decideSettings({ f: undefined, s, t: s }), { action: 'pull', replaced: false });
  assert.deepEqual(decideSettings({ f: { x: 1 }, s: undefined, t: undefined }), { action: 'push', keys: ['x'] });
  assert.deepEqual(decideSettings({ f: { updatedAt: T2 }, s: { updatedAt: T1 }, t: undefined }), { action: 'adopt' });
  assert.deepEqual(changedKeys({ a: 1, b: { c: 2 }, updatedAt: 'z' }, { a: 1, b: { c: 3 }, updatedAt: 'y' }), ['b']);
});

test('settings: `agent` is a plain string beside the blocks — added by hand it is pushed alone, from the store it is pulled', () => {
  const s = { reminders: { on: true }, updatedAt: T1 };
  assert.deepEqual(decideSettings({ f: { ...s, agent: 'codex' }, s, t: s }), { action: 'push', keys: ['agent'] });
  assert.deepEqual(decideSettings({ f: { ...s, agent: 'claude' }, s: { ...s, agent: 'codex' }, t: { ...s, agent: 'codex' } }), { action: 'push', keys: ['agent'] });
  assert.deepEqual(decideSettings({ f: s, s, t: { ...s, agent: 'codex', updatedAt: T2 } }), { action: 'pull', replaced: false });
  assert.deepEqual(changedKeys({ ...s, agent: 'codex' }, { ...s, agent: 'claude' }), ['agent']);
  assert.equal(removesKeys('codex', undefined), false, 'a string has no keys inside to remove');
  // taken out by hand (`keel project agent default`): applied to the store; a block taken out still comes back
  const withAgent = { ...s, agent: 'codex' };
  assert.deepEqual(decideSettings({ f: s, s: withAgent, t: withAgent }), { action: 'push', keys: [], removed: ['agent'] });
  assert.deepEqual(decideSettings({ f: { agent: 'codex', updatedAt: T1 }, s: withAgent, t: withAgent }), { action: 'pull', replaced: false }, 'a block removed is not applied');
  assert.deepEqual(decideSettings({ f: s, s: withAgent, t: s }), { action: 'pull', replaced: true }, 'the store changed too (it dropped it): the store wins');
  assert.deepEqual(decideSettings({ f: { ...s, briefing: { enabled: true } }, s: withAgent, t: withAgent }), { action: 'push', keys: ['briefing'], removed: ['agent'] });
});

test('parseRegistryText names the line of a broken file and refuses a file that is not a registry', () => {
  assert.equal(parseRegistryText('{"v":1,"projects":{"a":{"id":"a"}}}', 'f').ok, true);
  const bad = parseRegistryText('{\n  "v": 1,\n  "projects": {\n    "a": {,}\n  }\n}\n', '/x/projects.json');
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.match(bad.message, /\/x\/projects\.json is not valid JSON/);
    assert.equal(bad.line, 4);
  }
  assert.equal(parseRegistryText('[]', 'f').ok, false);
  assert.equal(parseRegistryText('{"v":2,"projects":{}}', 'f').ok, false);
  assert.deepEqual(jsonErrorPlace('a\nbc', new Error('Unexpected token at position 3')), { line: 2, column: 2 });
  assert.deepEqual(jsonErrorPlace('x', new Error('Unexpected end (line 7 column 9)')), { line: 7, column: 9 });
  assert.equal(jsonErrorPlace('x', new Error('nope')), undefined);
});

test('jsonObjectIn finds the JSON a login shell printed other lines around', () => {
  assert.deepEqual(jsonObjectIn('{"ok":true}'), { ok: true });
  assert.deepEqual(jsonObjectIn('Failed to write init script: x\n{"ok":false,"problems":["a"]}\n'), { ok: false, problems: ['a'] });
  assert.throws(() => jsonObjectIn('nothing'));
});

// ── whole passes ────────────────────────────────────────────────────────────

interface Fx {
  dataDir: string;
  registryFile: string;
  db: MemoryDocDb;
  store: ReturnType<typeof docDeviceStore>;
  sync: ProfileSync;
  clock: { t: number };
  calls: string[][];
  problems: Array<[string, string, string]>;
  solved: string[];
  notices: Array<[string, string, string]>;
  resolvedNotices: string[];
  state: {
    paused: boolean;
    rows: boolean;
    settings: SettingsDoc | null;
    mayWrite: boolean;
    mayWriteSettings: boolean;
    problems: string[];
    legacy: boolean;
    importRefusal: string | null;
    importProfile: Json;
    followed: boolean;
    pushResult: 'real' | 'queued';
    /** Runs just before the fake sync-write reads the file (a hand edit landing between the daemon's read and its write). */
    beforeSyncWrite: (() => void) | null;
  };
  reg(): { v: 1; projects: Record<string, Json> };
  writeReg(projects: Record<string, Json>): void;
  entry(id?: string): Json;
  json(name: string): Json;
  rowsNow(): Promise<ProjectDoc[]>;
}

const ID = 'proj-1';

function fixture(seedProject: Json = {}, dbSeed: Record<string, Json> = {}): Fx {
  const root = tmp();
  const dataDir = join(root, 'data');
  const registryFile = join(root, 'cfg', 'projects.json');
  mkdirSync(join(root, 'cfg'), { recursive: true });
  const clock = { t: Date.parse('2026-02-01T00:00:00.000Z') };
  const db = new MemoryDocDb(
    {
      [`projects/${ID}`]: { uid: ID, name: 'Proj', colour: '#3b82f6', remotes: [], createdAt: T1, createdBy: 'dev-a', ...seedProject },
      ...dbSeed,
    },
    { now: () => clock.t },
  );
  const store = docDeviceStore(db);
  const calls: string[][] = [];
  const state: Fx['state'] = {
    paused: false,
    rows: true,
    settings: { masterDeviceId: 'dev-a' } as SettingsDoc,
    mayWrite: true,
    mayWriteSettings: true,
    problems: [],
    legacy: false,
    importRefusal: null,
    importProfile: A,
    followed: true,
    pushResult: 'real',
    beforeSyncWrite: null,
  };
  const readReg = (): { v: 1; projects: Record<string, Json> } => JSON.parse(readFileSync(registryFile, 'utf8'));
  const writeReg = (projects: Record<string, Json>): void => writeFileSync(registryFile, `${JSON.stringify({ v: 1, projects }, null, 2)}\n`);
  writeReg({ [ID]: { id: ID, name: 'Proj', roots: ['/r'], remotes: [], addedAt: T1 } });
  const ks: KsProjectRun = async (args, _cwd, stdin): Promise<KsProjectResult> => {
    calls.push(args);
    const out = (code: number, stdout = '', stderr = ''): KsProjectResult => ({ code, stdout, stderr });
    if (args[0] === 'sync-write') {
      const { id, expectKeelProfile, ...fields } = JSON.parse(stdin ?? '{}') as Json & { id: string };
      state.beforeSyncWrite?.();
      const reg = readReg();
      // keel-project's rule: expectKeelProfile (JSON null: absent) must equal the entry's keelProfile now, else nothing is written, exit 3
      if (expectKeelProfile !== undefined && JSON.stringify(expectKeelProfile) !== JSON.stringify(reg.projects[id].keelProfile ?? null)) return out(3, '', 'keel-project: stale');
      Object.assign(reg.projects[id], fields);
      writeFileSync(registryFile, `${JSON.stringify(reg, null, 2)}\n`);
      return out(0, '{}');
    }
    if (args[0] === 'profile' && args[1] === 'check') return out(state.problems.length ? 1 : 0, JSON.stringify({ ok: !state.problems.length, problems: state.problems }));
    if (args[0] === 'profile' && args[1] === 'show') return out(0, state.legacy ? JSON.stringify({ kind: 'legacy' }) : '{}');
    if (args[0] === 'profile' && args[1] === 'import') {
      if (state.importRefusal) return out(1, '', `keel-project: x cannot be imported yet; nothing was written:\n  - ${state.importRefusal}\n  - another\n`);
      const reg = readReg();
      reg.projects[ID].keelProfile = state.importProfile;
      writeFileSync(registryFile, `${JSON.stringify(reg, null, 2)}\n`);
      return out(0, 'Imported');
    }
    return out(2, '', 'unknown');
  };
  const f: Fx = {
    dataDir,
    registryFile,
    db,
    store,
    clock,
    calls,
    problems: [],
    solved: [],
    notices: [],
    resolvedNotices: [],
    state,
    reg: readReg,
    writeReg,
    entry: (id = ID) => readReg().projects[id],
    json: (name) => JSON.parse(readFileSync(join(dataDir, name), 'utf8')),
    rowsNow: () => store.getProjects(),
    sync: undefined as unknown as ProfileSync,
  };
  const deps: ProfileSyncDeps = {
    dataDir,
    registryFile,
    deviceId: 'dev-me',
    store: {
      pushProjectProfile: (a) => (state.pushResult === 'queued' ? store.pushProjectProfile(a).then(() => ({ status: 'queued' as const })) : store.pushProjectProfile(a)),
      saveProfileVersion: (d, k) => store.saveProfileVersion(d, k),
      mergeSettings: (p, o) => store.mergeSettings(p, o),
    },
    followed: () => (state.followed ? [{ id: ID, name: 'Proj', root: '/r' }] : []),
    rows: async () => (state.rows ? store.getProjects() : null),
    settings: () => state.settings,
    mayWrite: () => state.mayWrite,
    mayWriteSettings: () => state.mayWriteSettings,
    paused: () => state.paused,
    ks,
    deviceLabel: (id) => (id === 'dev-b' ? 'Mac B' : id),
    problem: (k, t, m) => f.problems.push([k, t, m]),
    problemSolved: (k) => f.solved.push(k),
    notice: (k, t, m) => f.notices.push([k, t, m]),
    resolveNotice: (k) => f.resolvedNotices.push(k),
    log: () => undefined,
    now: () => clock.t,
    debounceMs: 20,
    watchDir: () => ({ close: () => undefined }),
  };
  f.sync = new ProfileSync(deps);
  return f;
}

const projectRow = async (f: Fx): Promise<ProjectDoc> => (await f.rowsNow()).find((r) => r.uid === ID)!;
const synced = (f: Fx): SyncedProject => (f.json(SYNCED_FILE).projects as Record<string, SyncedProject>)[ID];
const writes = (f: Fx): number => f.db.batches.length;

test('F set, T empty: checked, pushed with the store time, stamps written back, S updated, status listed', async () => {
  const f = fixture();
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['push']);
  const row = await projectRow(f);
  assert.deepEqual(row.profile, A);
  assert.equal(row.profileUpdatedBy, 'dev-me');
  assert.equal(row.profileUpdatedAt, new Date(f.clock.t).toISOString(), "the store's clock, not the Mac's own call");
  assert.equal(f.entry().keelProfileUpdatedAt, row.profileUpdatedAt);
  assert.equal(f.entry().keelProfileUpdatedBy, 'dev-me');
  assert.deepEqual(synced(f).profile, A);
  assert.equal(synced(f).at, row.profileUpdatedAt);
  assert.deepEqual(f.calls.map((c) => c.join(' ')).filter((c) => c.startsWith('profile check')), ['profile check --json --project proj-1']);
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: { hasProfile: true, problems: [] } });
  assert.ok(typeof f.json(SYNC_STATUS_FILE).lastSyncAt === 'string');
});

test('echo: after the daemon wrote the file and S, the next pass changes nothing and runs no sync-write', async () => {
  const f = fixture();
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  await f.sync.pass();
  const before = { batches: writes(f), calls: f.calls.length, file: readFileSync(f.registryFile, 'utf8') };
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], []);
  assert.equal(writes(f), before.batches);
  assert.deepEqual(f.calls.slice(before.calls).filter((c) => c[0] === 'sync-write'), []);
  assert.equal(readFileSync(f.registryFile, 'utf8'), before.file);
});

test('T set, F empty: pulled into the file with its stamps, S updated; a profile that does not resolve here is written and reported', async () => {
  const f = fixture({ profile: A, profileUpdatedAt: T1, profileUpdatedBy: 'dev-b' });
  f.state.problems = ['rules[0]: ks:rules/a.md does not resolve'];
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['pull']);
  assert.deepEqual(f.entry().keelProfile, A);
  assert.equal(f.entry().keelProfileUpdatedAt, T1);
  assert.equal(f.entry().keelProfileUpdatedBy, 'dev-b');
  assert.deepEqual(synced(f), { profile: A, at: T1, by: 'dev-b' });
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: { hasProfile: true, problems: ['rules[0]: ks:rules/a.md does not resolve'] } });
  assert.ok(f.problems.some(([k]) => k === `profile-check:${ID}`));
  const again = await f.sync.pass();
  assert.deepEqual(again.actions[ID], []);
});

test('both changed: T wins, F is saved as a replaced version, a notice names the device, the edit can be restored', async () => {
  const f = fixture({ profile: C, profileUpdatedAt: T2, profileUpdatedBy: 'dev-b' });
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: B } }); // edited here
  mkdirSync(f.dataDir, { recursive: true });
  writeFileSync(join(f.dataDir, SYNCED_FILE), JSON.stringify({ v: 1, projects: { [ID]: { profile: A, at: T1, by: 'dev-me' } } }));
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['pull-replacing']);
  assert.deepEqual(f.entry().keelProfile, C);
  const versions = await f.store.getProfileVersions(ID);
  assert.equal(versions.length, 1);
  assert.deepEqual(versions[0].profile, B);
  assert.equal(versions[0].replaced, true);
  assert.equal(versions[0].updatedBy, 'dev-me');
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0][2], /Mac B replaced your edit to the profile of Proj/);
  // the store still has T untouched
  assert.deepEqual((await projectRow(f)).profile, C);
  assert.deepEqual(synced(f).profile, C);
});

test('an edit with T not newer is pushed; what it replaces goes to profileVersions first; only the newest 10 stay', async () => {
  const seed: Record<string, Json> = {};
  for (let i = 1; i <= 12; i++) {
    const ms = Date.parse(T1) - i * 1000;
    seed[`profileVersions/${ID}-${ms}`] = { uid: `${ID}-${ms}`, projectId: ID, profile: { n: i }, updatedAt: new Date(ms).toISOString(), updatedBy: 'x' };
  }
  seed['profileVersions/other-1'] = { uid: 'other-1', projectId: 'other', profile: {}, updatedAt: T1, updatedBy: 'x' };
  const f = fixture({ profile: A, profileUpdatedAt: T1, profileUpdatedBy: 'dev-b' }, seed);
  mkdirSync(f.dataDir, { recursive: true });
  writeFileSync(join(f.dataDir, SYNCED_FILE), JSON.stringify({ v: 1, projects: { [ID]: { profile: A, at: T1, by: 'dev-b' } } }));
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: B, keelProfileUpdatedAt: T1, keelProfileUpdatedBy: 'dev-b' } });
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['push']);
  const row = await projectRow(f);
  assert.deepEqual(row.profile, B);
  assert.deepEqual(Object.keys(row.profile!), ['rules']);
  const versions = await f.store.getProfileVersions(ID);
  assert.equal(versions.length, 10);
  assert.equal(versions[0].uid, `${ID}-${Date.parse(T1)}`, 'the replaced T is the newest version, keyed by its own stamp');
  assert.deepEqual(versions[0].profile, A);
  assert.ok(f.db.docs.has('profileVersions/other-1'), "another project's versions are never pruned");
  assert.equal(f.entry().keelProfileUpdatedBy, 'dev-me');
});

test('a profile removed key goes from the store too (written whole, not merged)', async () => {
  const f = fixture({ profile: { rules: ['ks:rules/a.md'], worktree: { dir: '/x' } }, profileUpdatedAt: T1, profileUpdatedBy: 'dev-b' });
  mkdirSync(f.dataDir, { recursive: true });
  writeFileSync(join(f.dataDir, SYNCED_FILE), JSON.stringify({ v: 1, projects: { [ID]: { profile: { rules: ['ks:rules/a.md'], worktree: { dir: '/x' } }, at: T1, by: 'dev-b' } } }));
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  await f.sync.pass();
  assert.deepEqual((await projectRow(f)).profile, A);
});

test('a profile with problems is not pushed: the Errors page and projects-sync.json carry them', async () => {
  const f = fixture();
  f.state.problems = ['worktree.copy[0]: must be relative'];
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['push-refused']);
  assert.equal((await projectRow(f)).profile, undefined);
  assert.equal(writes(f), 0);
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: { hasProfile: true, problems: ['worktree.copy[0]: must be relative'] } });
  assert.ok(f.problems.some(([k, , m]) => k === `profile-check:${ID}` && /not sent/.test(m)));
  // fixed: pushed on the next pass, the problem is resolved
  f.state.problems = [];
  const r2 = await f.sync.pass();
  assert.deepEqual(r2.actions[ID], ['push']);
  assert.ok(f.solved.includes(`profile-check:${ID}`));
});

test('legacy profile.json, T and F empty: imported, then pushed; a refusal goes to the Errors page and is retried later', async () => {
  const f = fixture();
  f.state.legacy = true;
  f.state.importRefusal = 'rules[0]: ks:rules/a.md does not resolve';
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['import-refused']);
  assert.ok(f.problems.some(([k, , m]) => k === `profile-import:${ID}` && /does not resolve; another/.test(m)));
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects[ID], { hasProfile: true, problems: ['profile import refused: rules[0]: ks:rules/a.md does not resolve; another'] });
  assert.equal(f.calls.filter((c) => c[1] === 'import').length, 1);
  // a pass that is not start or wake does not retry at once ...
  const r2 = await f.sync.pass();
  assert.deepEqual(r2.actions[ID], ['import-later']);
  assert.equal(f.calls.filter((c) => c[1] === 'import').length, 1);
  // ... but after the retry delay it does, and now it works
  f.state.importRefusal = null;
  f.clock.t += IMPORT_RETRY_MS + 1;
  const r3 = await f.sync.pass();
  assert.deepEqual(r3.actions[ID], ['import', 'push']);
  assert.ok(f.solved.includes(`profile-import:${ID}`));
  assert.deepEqual((await projectRow(f)).profile, A);
});

test('no profile anywhere is a valid synced state: listed with hasProfile false', async () => {
  const f = fixture();
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], []);
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: { hasProfile: false, problems: [] } });
});

test('every project of the file is listed; one not followed here has no sync and is described from the file; one whose row is missing is left out', async () => {
  const f = fixture();
  f.writeReg({
    [ID]: { id: ID, name: 'Proj', roots: ['/r'], remotes: [], addedAt: T1 },
    off: { id: 'off', name: 'Off', roots: ['/o'], remotes: [], addedAt: T1, board: false, keelProfile: A },
    norow: { id: 'norow', name: 'No row', roots: ['/n'], remotes: [], addedAt: T1 },
  });
  const deps = (f.sync as unknown as { deps: ProfileSyncDeps }).deps;
  deps.followed = () => [
    { id: ID, name: 'Proj', root: '/r' },
    { id: 'norow', name: 'No row', root: '/n' },
  ];
  await f.sync.pass();
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: { hasProfile: false, problems: [] }, off: { hasProfile: true, problems: [] } });
});

test('nothing is written while the Mac sleeps, or before the store was read; the owed start pass stays owed', async () => {
  const f = fixture();
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  f.state.paused = true;
  assert.equal((await f.sync.pass()).skipped, 'asleep');
  f.state.paused = false;
  f.state.rows = false;
  const r = await f.sync.pass();
  assert.equal(r.skipped, 'store not read');
  assert.equal(r.readStore, false);
  assert.equal(existsSync(join(f.dataDir, SYNC_STATUS_FILE)), false, 'a pass that did not read T writes no status: keel keeps saying it has not synced');
  assert.equal(writes(f), 0);
  assert.equal(f.calls.length, 0);
  // the last good copy is still kept while the store is out of reach
  assert.ok(existsSync(join(f.dataDir, LAST_GOOD_FILE)));
});

test('last good: every parse copies the file verbatim; a broken file pushes nothing, keeps the copy, and names the line', async () => {
  const f = fixture();
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  await f.sync.pass();
  const good = readFileSync(f.registryFile, 'utf8');
  assert.equal(readFileSync(join(f.dataDir, LAST_GOOD_FILE), 'utf8'), good);
  const batches = writes(f);
  const statusBefore = readFileSync(join(f.dataDir, SYNC_STATUS_FILE), 'utf8');
  writeFileSync(f.registryFile, '{\n  "v": 1,\n  "projects": {\n    "proj-1": {,}\n  }\n}\n');
  const r = await f.sync.pass();
  assert.equal(r.skipped, 'projects.json is broken');
  assert.equal(readFileSync(join(f.dataDir, LAST_GOOD_FILE), 'utf8'), good, 'the last good copy is not replaced');
  assert.equal(writes(f), batches);
  assert.equal(readFileSync(join(f.dataDir, SYNC_STATUS_FILE), 'utf8'), statusBefore);
  const [key, , message] = f.problems.find(([k]) => k === 'projects-file')!;
  assert.equal(key, 'projects-file');
  assert.match(message, /line 4/);
  // fixed: the problem resolves
  writeFileSync(f.registryFile, good);
  await f.sync.pass();
  assert.ok(f.solved.includes('projects-file'));
});

test('a queued push is waited for: no second push, no stamps yet; the snapshot that shows it is the ack', async () => {
  const f = fixture();
  f.state.pushResult = 'queued';
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['push-queued']);
  assert.deepEqual(synced(f).pending, A);
  assert.equal(f.entry().keelProfileUpdatedAt, undefined);
  const batches = writes(f);
  // nothing in the store changed yet in the eyes of the listener: waiting
  const row = await projectRow(f);
  assert.deepEqual(row.profile, A, 'the in-memory store applied it; the pass only could not tell');
  // rows now show it: converge writes the stamps and clears the pending record
  const r2 = await f.sync.pass();
  assert.deepEqual(r2.actions[ID], ['converge']);
  assert.equal(writes(f), batches);
  assert.equal(f.entry().keelProfileUpdatedAt, row.profileUpdatedAt);
  assert.equal(synced(f).pending, undefined);
  assert.equal(synced(f).at, row.profileUpdatedAt);
});

test('a queued push that no snapshot shows is not sent again while it waits', async () => {
  const f = fixture();
  const deps = (f.sync as unknown as { deps: ProfileSyncDeps }).deps;
  let sent = 0;
  deps.store = { ...deps.store, pushProjectProfile: async () => (sent++, { status: 'queued' as const }) };
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  await f.sync.pass();
  assert.equal(sent, 1);
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['wait']);
  assert.equal(sent, 1);
  f.clock.t += PENDING_MS + 1000;
  await f.sync.pass();
  assert.equal(sent, 2, 'given up after an hour');
});

test('stale: the row changed between the snapshot and the push: nothing is overwritten, the fresh row is decided on', async () => {
  const f = fixture({ profile: A, profileUpdatedAt: T1, profileUpdatedBy: 'dev-b' });
  mkdirSync(f.dataDir, { recursive: true });
  writeFileSync(join(f.dataDir, SYNCED_FILE), JSON.stringify({ v: 1, projects: { [ID]: { profile: A, at: T1, by: 'dev-b' } } }));
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: B } });
  // the listener's snapshot is old: another device wrote C meanwhile
  const old = await f.rowsNow();
  const deps = (f.sync as unknown as { deps: ProfileSyncDeps }).deps;
  deps.rows = async () => old;
  await f.db.write([{ op: 'merge', path: `projects/${ID}`, data: { profile: C, profileUpdatedAt: T3, profileUpdatedBy: 'dev-c' }, replace: ['profile'] }]);
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['stale', 'pull-replacing']);
  assert.deepEqual((await projectRow(f)).profile, C, "the other device's profile was not overwritten");
  assert.deepEqual(f.entry().keelProfile, C);
  assert.deepEqual((await f.store.getProfileVersions(ID)).map((v) => [v.profile, v.replaced]), [[B, true]]);
});

test('writes closed (read-only, row not confirmed): a push or a replacing pull waits, a plain pull still happens', async () => {
  const f = fixture();
  f.state.mayWrite = false;
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  assert.deepEqual((await f.sync.pass()).actions[ID], ['blocked']);
  assert.equal(writes(f), 0);
  const g = fixture({ profile: A, profileUpdatedAt: T1, profileUpdatedBy: 'dev-b' });
  g.state.mayWrite = false;
  assert.deepEqual((await g.sync.pass()).actions[ID], ['pull']);
});

test('settings: the store entry is mirrored into the file; a hand edit sends only the changed keys with a fresh updatedAt; both changed: the store wins', async () => {
  const entryT: Json = { reminders: { enabled: true }, briefing: { enabled: false }, updatedAt: T1 };
  const f = fixture();
  f.state.settings = { masterDeviceId: 'dev-a', projectSettings: { [ID]: entryT } } as unknown as SettingsDoc;
  await f.db.write([{ op: 'merge', path: 'meta/settings', data: { projectSettings: { [ID]: entryT } } }]);
  // store -> file
  assert.deepEqual((await f.sync.pass()).actions[ID], ['settings-pull']);
  assert.deepEqual(f.entry().settings, entryT);
  assert.deepEqual(synced(f).settings, entryT);
  assert.deepEqual((await f.sync.pass()).actions[ID], [], 'echo');
  // hand edit of one key
  f.writeReg({ [ID]: { ...f.entry(), settings: { ...entryT, briefing: { enabled: true } } } });
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['settings-push:briefing']);
  const stored = (await f.store.getSettings())!.projectSettings![ID] as Json;
  assert.deepEqual(stored.briefing, { enabled: true });
  assert.deepEqual(stored.reminders, { enabled: true }, 'the key that did not change is not rewritten');
  assert.equal(stored.updatedAt, new Date(f.clock.t).toISOString(), 'stamped like the board does, so board-settings.json follows');
  assert.deepEqual(f.entry().settings, stored);
  assert.deepEqual((await f.sync.pass()).actions[ID], [], 'echo after the push, while the snapshot still shows the old entry');
  f.state.settings = (await f.store.getSettings())!;
  assert.deepEqual((await f.sync.pass()).actions[ID], [], 'echo once the snapshot shows the push');
  // the store changes AND the file was edited: the store wins
  f.writeReg({ [ID]: { ...f.entry(), settings: { ...(f.entry().settings as Json), reminders: { enabled: false } } } });
  const newer = { ...stored, briefing: { enabled: false }, updatedAt: T3 };
  f.state.settings = { masterDeviceId: 'dev-a', projectSettings: { [ID]: newer } } as unknown as SettingsDoc;
  const r2 = await f.sync.pass();
  assert.deepEqual(r2.actions[ID], ['settings-pull-replacing']);
  assert.deepEqual(f.entry().settings, newer);
  assert.ok(f.notices.some(([k]) => k === `profile-settings-replaced:${ID}`));
});

test('settings: a hand-edited `agent` in the entry reaches the store as that key alone with a fresh updatedAt, and the store\'s agent reaches the file', async () => {
  const entryT: Json = { reminders: { enabled: true }, updatedAt: T1 };
  const f = fixture();
  f.state.settings = { masterDeviceId: 'dev-a', projectSettings: { [ID]: entryT } } as unknown as SettingsDoc;
  await f.db.write([{ op: 'merge', path: 'meta/settings', data: { projectSettings: { [ID]: entryT } } }]);
  assert.deepEqual((await f.sync.pass()).actions[ID], ['settings-pull']);
  // `keel project agent codex` writes settings.agent into the entry
  f.writeReg({ [ID]: { ...f.entry(), settings: { ...entryT, agent: 'codex' } } });
  assert.deepEqual((await f.sync.pass()).actions[ID], ['settings-push:agent']);
  const stored = (await f.store.getSettings())!.projectSettings![ID] as Json;
  assert.equal(stored.agent, 'codex');
  assert.deepEqual(stored.reminders, { enabled: true }, 'the blocks are not rewritten');
  assert.equal(stored.updatedAt, new Date(f.clock.t).toISOString());
  assert.deepEqual(f.entry().settings, stored);
  assert.deepEqual((await f.sync.pass()).actions[ID], [], 'echo');
  f.state.settings = (await f.store.getSettings())!;
  assert.deepEqual((await f.sync.pass()).actions[ID], [], 'echo once the snapshot shows it');
  // `keel project agent default` takes the key out: the store's field is deleted, the blocks stay
  const { agent: _gone, ...without } = f.entry().settings as Json;
  f.writeReg({ [ID]: { ...f.entry(), settings: without } });
  assert.deepEqual((await f.sync.pass()).actions[ID], ['settings-push:-agent']);
  const cleared = (await f.store.getSettings())!.projectSettings![ID] as Json;
  assert.equal('agent' in cleared, false, 'deleted in the store');
  assert.deepEqual(cleared.reminders, { enabled: true });
  assert.equal(cleared.updatedAt, new Date(f.clock.t).toISOString());
  assert.deepEqual(f.entry().settings, cleared);
  assert.deepEqual((await f.sync.pass()).actions[ID], [], 'echo');
  f.state.settings = (await f.store.getSettings())!;
  assert.deepEqual((await f.sync.pass()).actions[ID], [], 'echo once the snapshot shows it');
  // another Mac's save of the default arrives in the file, other keys kept
  const newer = { ...stored, agent: 'claude', updatedAt: T3 };
  f.state.settings = { masterDeviceId: 'dev-a', projectSettings: { [ID]: newer } } as unknown as SettingsDoc;
  assert.deepEqual((await f.sync.pass()).actions[ID], ['settings-pull']);
  assert.deepEqual(f.entry().settings, newer);
});

test('settings are not touched before meta/settings was read, or while writes are closed (a push waits)', async () => {
  const f = fixture();
  f.state.settings = null;
  f.writeReg({ [ID]: { ...f.entry(), settings: { briefing: { enabled: true } } } });
  assert.deepEqual((await f.sync.pass()).actions[ID], []);
  f.state.settings = { masterDeviceId: 'dev-a' } as SettingsDoc;
  f.state.mayWriteSettings = false;
  assert.deepEqual((await f.sync.pass()).actions[ID], ['settings-blocked']);
  assert.equal((await f.store.getSettings()), null);
});

test('a keelProfile that is not an object is reported and nothing is synced for it', async () => {
  const f = fixture();
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: 'oops' } });
  await f.sync.pass();
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: { hasProfile: true, problems: ['keelProfile is not an object'] } });
  assert.equal(writes(f), 0);
});

test('a change to projects.json asks for a pass after the debounce; many changes make one pass', async () => {
  const f = fixture();
  let watched: ((name: string | null) => void) | null = null;
  const deps = (f.sync as unknown as { deps: ProfileSyncDeps }).deps;
  deps.watchDir = (_dir, cb) => {
    watched = cb;
    return { close: () => undefined };
  };
  f.sync.startWatch();
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  watched!('projects.json.lock'); // keel's lock folder: not the file
  watched!('projects.json');
  watched!('projects.json');
  watched!(null);
  await new Promise((r) => setTimeout(r, 120));
  await f.sync.idle();
  assert.deepEqual((await projectRow(f)).profile, A);
  assert.equal(writes(f), 1, 'one pass, one push (the lock folder, the file twice and a null name asked for one pass)');
  f.sync.stop();
});

test('a project whose sync failed (keel-project sync-write refused) is not listed: keel keeps saying it has not synced', async () => {
  const f = fixture({ profile: A, profileUpdatedAt: T1, profileUpdatedBy: 'dev-b' });
  const deps = (f.sync as unknown as { deps: ProfileSyncDeps }).deps;
  const real = deps.ks;
  deps.ks = async (args, cwd, stdin) => (args[0] === 'sync-write' ? { code: 2, stdout: '', stderr: 'keel-project: cannot write projects.json' } : real(args, cwd, stdin));
  await f.sync.pass();
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, {});
  assert.ok(f.problems.some(([k, , m]) => k === `profile-sync:${ID}` && /cannot write/.test(m)));
  assert.equal(existsSync(join(f.dataDir, SYNCED_FILE)) ? (f.json(SYNCED_FILE).projects as Record<string, SyncedProject>)[ID]?.profile : undefined, undefined, 'S is not advanced past a write that failed');
  deps.ks = real;
  await f.sync.pass();
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: { hasProfile: true, problems: [] } });
  assert.ok(f.solved.includes(`profile-sync:${ID}`));
});

// ── the review fixes ────────────────────────────────────────────────────────

test('a profile from the store with a bad shape is not written to projects.json: the Errors page says why, nothing else changes, and a good one replaces it', async () => {
  const bad: Json = { rules: ['no-colon-here'], neon: { x: 1 }, worktree: { copy: ['/abs'] } };
  const f = fixture({ profile: bad, profileUpdatedAt: T1, profileUpdatedBy: 'dev-b' });
  const before = readFileSync(f.registryFile, 'utf8');
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['pull-refused']);
  assert.equal(readFileSync(f.registryFile, 'utf8'), before, 'the file is untouched');
  assert.equal(existsSync(join(f.dataDir, SYNCED_FILE)) ? (f.json(SYNCED_FILE).projects as Record<string, SyncedProject>)[ID]?.profile : undefined, undefined, 'S is not advanced');
  const e = f.problems.find(([k]) => k === `profile-pull:${ID}`);
  assert.ok(e, 'an Errors page entry profile-pull:<projectId>');
  assert.match(e![2], /rules\[0\]: "no-colon-here" is not of the form <plugin>:<path>/);
  assert.match(e![2], /neon: not a field of a profile/);
  assert.match(e![2], /worktree\.copy\[0\]/);
  const st = f.json(SYNC_STATUS_FILE).projects as Record<string, { problems: string[] }>;
  assert.ok(st[ID].problems.some((p) => /neon/.test(p)));
  assert.equal(f.calls.some((c) => c[0] === 'sync-write'), false);
  // the same bad profile again: reported once
  await f.sync.pass();
  assert.equal(f.problems.filter(([k]) => k === `profile-pull:${ID}`).length, 1);
  // another device fixes it
  await f.db.write([{ op: 'merge', path: `projects/${ID}`, data: { profile: A, profileUpdatedAt: T2, profileUpdatedBy: 'dev-b' }, replace: ['profile'] }]);
  assert.deepEqual((await f.sync.pass()).actions[ID], ['pull']);
  assert.deepEqual(f.entry().keelProfile, A);
  assert.ok(f.solved.includes(`profile-pull:${ID}`));
  // a bad profile also never replaces an edit
  const g = fixture({ profile: bad, profileUpdatedAt: T2, profileUpdatedBy: 'dev-b' });
  g.writeReg({ [ID]: { ...g.entry(), keelProfile: B } });
  mkdirSync(g.dataDir, { recursive: true });
  writeFileSync(join(g.dataDir, SYNCED_FILE), JSON.stringify({ v: 1, projects: { [ID]: { profile: A, at: T1, by: 'dev-me' } } }));
  assert.deepEqual((await g.sync.pass()).actions[ID], ['pull-refused']);
  assert.deepEqual(g.entry().keelProfile, B);
  assert.equal((await g.store.getProfileVersions(ID)).length, 0);
  assert.equal(g.notices.length, 0);
});

test('a project that is in the file but not followed here yet is not listed, unless it is off the board', async () => {
  const f = fixture({ profile: A, profileUpdatedAt: T1, profileUpdatedBy: 'dev-b' });
  f.writeReg({
    [ID]: { id: ID, name: 'Proj', roots: ['/r'], remotes: [], addedAt: T1 },
    later: { id: 'later', name: 'Later', roots: ['/l'], remotes: [], addedAt: T1 },
    off: { id: 'off', name: 'Off', roots: ['/o'], remotes: [], addedAt: T1, board: false },
  });
  f.state.followed = false; // nothing followed yet
  await f.sync.pass();
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { off: { hasProfile: false, problems: [] } });
  // followed and its row read: synced, with the profile that was in the store
  f.state.followed = true;
  await f.sync.pass();
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: { hasProfile: true, problems: [] }, off: { hasProfile: false, problems: [] } });
});

test('a pass that cannot redo a project (sync-write refused, lock busy, row not read) keeps its last status line; it goes only when the project leaves the file', async () => {
  const f = fixture();
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  await f.sync.pass();
  const line = { hasProfile: true, problems: [] };
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: line });
  const deps = (f.sync as unknown as { deps: ProfileSyncDeps }).deps;
  const real = deps.ks;
  // a newer profile arrives, and writing it into the file fails (lock busy)
  await f.db.write([{ op: 'merge', path: `projects/${ID}`, data: { profile: B, profileUpdatedAt: T3, profileUpdatedBy: 'dev-b' }, replace: ['profile'] }]);
  deps.ks = async (args, cwd, stdin) => (args[0] === 'sync-write' ? { code: 2, stdout: '', stderr: 'keel-project: the project list is locked' } : real(args, cwd, stdin));
  await f.sync.pass();
  assert.ok(f.problems.some(([k]) => k === `profile-sync:${ID}`));
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: line }, 'carried forward, not dropped');
  // the row is not in the store for a moment
  deps.ks = real;
  const rows = deps.rows;
  deps.rows = async () => (await rows()).filter((r) => r.uid !== ID);
  await f.sync.pass();
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: line });
  // a restarted daemon (no memory of it) carries the file's line too
  const again = new ProfileSync(deps);
  await again.pass();
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, { [ID]: line });
  // the project leaves the file: dropped
  f.writeReg({});
  await again.pass();
  assert.deepEqual(f.json(SYNC_STATUS_FILE).projects, {});
});

test('every write of the file names the profile it decided on (expectKeelProfile; null for none)', async () => {
  const stdins: Json[] = [];
  const f = fixture({ profile: A, profileUpdatedAt: T1, profileUpdatedBy: 'dev-b' });
  const deps = (f.sync as unknown as { deps: ProfileSyncDeps }).deps;
  const real = deps.ks;
  deps.ks = async (args, cwd, stdin) => {
    if (args[0] === 'sync-write') stdins.push(JSON.parse(stdin ?? '{}'));
    return real(args, cwd, stdin);
  };
  await f.sync.pass(); // pull into an empty file
  assert.equal(stdins.length, 1);
  assert.equal(stdins[0].expectKeelProfile, null);
  // an edit pushed: the stamps' write names the edit
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: B } });
  await f.sync.pass();
  assert.deepEqual(stdins[1].expectKeelProfile, B);
  assert.equal(STALE_EXIT, 3);
});

test('stale file (exit 3) on a pull: nothing is overwritten, S is not advanced, and the next pass decides again on what the file holds now', async () => {
  const f = fixture({ profile: C, profileUpdatedAt: T2, profileUpdatedBy: 'dev-b' });
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  mkdirSync(f.dataDir, { recursive: true });
  writeFileSync(join(f.dataDir, SYNCED_FILE), JSON.stringify({ v: 1, projects: { [ID]: { profile: A, at: T1, by: 'dev-b' } } }));
  // F == S, T newer: a pull. A hand edit lands before keel-project reads the file.
  f.state.beforeSyncWrite = () => {
    f.state.beforeSyncWrite = null;
    f.writeReg({ [ID]: { ...f.entry(), keelProfile: B } });
  };
  const r1 = await f.sync.pass();
  assert.ok(r1.actions[ID].includes('stale-file'));
  assert.deepEqual(f.entry().keelProfile, B, 'the edit survived');
  assert.deepEqual(synced(f).profile, A, 'S is not advanced');
  // the next pass sees F != S and T newer: the store wins, the edit is saved as a replaced version (decided on what is there now)
  const r2 = await f.sync.pass();
  assert.deepEqual(r2.actions[ID], ['pull-replacing']);
  assert.deepEqual(f.entry().keelProfile, C);
  const versions = await f.store.getProfileVersions(ID);
  assert.ok(versions.some((v) => v.replaced === true && JSON.stringify(v.profile) === JSON.stringify(B)));
});

test('stale file on a push ack: the push stands (S follows it), the stamps wait, the newer edit is pushed next', async () => {
  const f = fixture();
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  f.state.beforeSyncWrite = () => {
    f.state.beforeSyncWrite = null;
    f.writeReg({ [ID]: { ...f.entry(), keelProfile: B } });
  };
  const r1 = await f.sync.pass();
  assert.ok(r1.actions[ID].includes('push') && r1.actions[ID].includes('stale-file'));
  assert.deepEqual((await projectRow(f)).profile, A);
  assert.deepEqual(synced(f).profile, A);
  assert.deepEqual(f.entry().keelProfile, B, 'the edit was not overwritten');
  const r2 = await f.sync.pass();
  assert.deepEqual(r2.actions[ID], ['push']);
  assert.deepEqual((await projectRow(f)).profile, B);
});

test('every pull that replaces a different profile in the file saves it as a version: replaced only for an unsynced edit, and only that one raises the notice', async () => {
  // F == S (nothing edited here), T is newer: the profile that was synced is kept, replaced is not set, no notice
  const f = fixture({ profile: C, profileUpdatedAt: T2, profileUpdatedBy: 'dev-b' });
  f.writeReg({ [ID]: { ...f.entry(), keelProfile: A } });
  mkdirSync(f.dataDir, { recursive: true });
  writeFileSync(join(f.dataDir, SYNCED_FILE), JSON.stringify({ v: 1, projects: { [ID]: { profile: A, at: T1, by: 'dev-a' } } }));
  const r = await f.sync.pass();
  assert.deepEqual(r.actions[ID], ['pull']);
  const vs = await f.store.getProfileVersions(ID);
  assert.equal(vs.length, 1);
  assert.deepEqual(vs[0].profile, A);
  assert.equal(vs[0].replaced, undefined);
  assert.equal(vs[0].updatedAt, T1);
  assert.equal(vs[0].updatedBy, 'dev-a');
  assert.equal(f.notices.length, 0);
  // the same pull again later does not duplicate it
  await f.sync.pass();
  assert.equal((await f.store.getProfileVersions(ID)).length, 1);
  // an empty file: nothing to keep
  const g = fixture({ profile: C, profileUpdatedAt: T2, profileUpdatedBy: 'dev-b' });
  await g.sync.pass();
  assert.equal((await g.store.getProfileVersions(ID)).length, 0);
  // a plain pull with writes closed still pulls, without the version (the pusher kept what it replaced)
  const h = fixture({ profile: C, profileUpdatedAt: T2, profileUpdatedBy: 'dev-b' });
  h.state.mayWrite = false;
  h.writeReg({ [ID]: { ...h.entry(), keelProfile: A } });
  mkdirSync(h.dataDir, { recursive: true });
  writeFileSync(join(h.dataDir, SYNCED_FILE), JSON.stringify({ v: 1, projects: { [ID]: { profile: A, at: T1, by: 'dev-a' } } }));
  assert.deepEqual((await h.sync.pass()).actions[ID], ['pull']);
  assert.deepEqual(h.entry().keelProfile, C);
});

test('removesKeys: a key taken out at any depth, not one changed or added', () => {
  assert.equal(removesKeys({ a: 1, b: 2 }, { a: 1 }), true);
  assert.equal(removesKeys({ a: { x: 1, y: 2 } }, { a: { x: 1 } }), true);
  assert.equal(removesKeys({ a: { x: 1 } }, { a: { x: 2, z: 3 } }), false);
  assert.equal(removesKeys({ a: 1 }, 5), false);
  assert.equal(removesKeys(undefined, { a: 1 }), false);
});

test('settings: a hand edit that removes a key inside a changed top-level key replaces that key whole in the store, so the removal sticks; other keys and projects are not touched', async () => {
  const entryT: Json = { reminders: { enabled: true, at: '08:00' }, briefing: { enabled: true, schedule: { hours: [9, 17] } }, updatedAt: T1 };
  const f = fixture();
  f.state.settings = { masterDeviceId: 'dev-a', projectSettings: { [ID]: entryT } } as unknown as SettingsDoc;
  await f.db.write([{ op: 'merge', path: 'meta/settings', data: { projectSettings: { [ID]: entryT, other: { briefing: { enabled: false } } } } }]);
  await f.sync.pass(); // mirrored into the file
  // the edit removes briefing.schedule.hours and reminders.at, and changes nothing else
  f.writeReg({ [ID]: { ...f.entry(), settings: { ...entryT, briefing: { enabled: true, schedule: {} }, reminders: { enabled: true } } } });
  const r = await f.sync.pass();
  assert.ok(r.actions[ID].some((a) => a.startsWith('settings-push:')));
  const stored = (await f.store.getSettings())!.projectSettings as Record<string, Json>;
  assert.deepEqual(stored[ID].briefing, { enabled: true, schedule: {} }, 'hours is gone');
  assert.deepEqual(stored[ID].reminders, { enabled: true }, 'at is gone');
  assert.deepEqual(stored.other, { briefing: { enabled: false } }, 'another project is untouched');
  assert.deepEqual(f.db.batches.at(-1)![0].replace?.sort(), [`projectSettings.${ID}.briefing`, `projectSettings.${ID}.reminders`].sort());
  assert.deepEqual((f.entry().settings as Json).briefing, { enabled: true, schedule: {} });
  // an edit that only adds or changes keys is a plain merge
  f.state.settings = (await f.store.getSettings())!;
  await f.sync.pass();
  f.writeReg({ [ID]: { ...f.entry(), settings: { ...(f.entry().settings as Json), reminders: { enabled: false } } } });
  await f.sync.pass();
  assert.equal(f.db.batches.at(-1)![0].replace, undefined);
});

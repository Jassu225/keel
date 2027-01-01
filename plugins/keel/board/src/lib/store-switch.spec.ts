// Tests for lib/store-switch.ts. The database is the in-memory DocDb behind
// createMemoryProvider(); this Mac's store, the terminal, keel-setup and the restart are
// small fakes that record what they were asked. Nothing here starts a process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDocDb } from './db/docdb.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { SCHEMA_VERSION } from './versioning.js';
import {
  BATCH,
  BATCH_BYTES,
  batches,
  COLLECTIONS,
  copyOps,
  keyPath,
  sortRows,
  storeInEnv,
  storeSwitch,
  type Collection,
  type Row,
  type SwitchDeps,
  type Target,
} from './store-switch.js';

const NOW = new Date('2026-11-30T10:00:00Z');
const row = (id: string, data: Record<string, unknown> = {}): Row => ({ id, data: { uid: id, ...data } });
const empty = (): Record<Collection, Row[]> => Object.fromEntries(COLLECTIONS.map((c) => [c, [] as Row[]])) as Record<Collection, Row[]>;

interface Rig {
  db: MemoryDocDb;
  /** Everything the fakes were asked, in order. */
  calls: string[];
  said: string[];
  deps: SwitchDeps;
  /** Doc paths and contents of the database, for "nothing changed" checks. */
  snapshot: () => string;
}

function rig(opts: {
  source?: Partial<Record<Collection, Row[]>>;
  db?: Record<string, Record<string, unknown>>;
  /** This Mac's `projects` rows. */
  projects?: Row[];
  answer?: string;
  ksSetupCode?: number;
  restartCode?: number;
  shared?: Record<string, unknown>;
  /** This Mac's store meta/settings.schemaVersion (null: none). */
  sourceSchema?: number | null;
  wrap?: (t: Target) => Target;
  over?: Partial<SwitchDeps>;
  /** Runs when the question is asked (the source and the database change while it is on screen). */
  onAsk?: (r: { source: Partial<Record<Collection, Row[]>>; db: MemoryDocDb }) => void;
}): Rig {
  const source = opts.source ?? {};
  const prov = createMemoryProvider();
  const db = prov.docDb!() as MemoryDocDb;
  for (const [path, doc] of Object.entries(opts.db ?? {})) db.docs.set(path, structuredClone(doc));
  const devices = prov.devices();
  const calls: string[] = [];
  const said: string[] = [];
  let target: Target = {
    async list(coll) {
      return (await db.list(coll)).map((r) => ({ id: r.id, data: r.data }));
    },
    listProjects: () => db.list('projects'),
    createProject: (r) => db.create(`projects/${r.id}`, r.data),
    changeProject: async (id, fn) => {
      const changed = await db.transact(`projects/${id}`, (cur) => fn(cur!));
      return changed ?? (await db.get(`projects/${id}`))!;
    },
    getSettings: () => devices.getSettings(),
    getLegacyProject: () => devices.getLegacyProject(),
    createSettings: async (doc) => {
      calls.push('createSettings');
      return devices.createSettings(doc);
    },
    apply: async (ops) => {
      calls.push(`apply ${ops.length}`);
      await db.write(ops);
    },
  };
  if (opts.wrap) target = opts.wrap(target);
  const deps: SwitchDeps = {
    isTerminal: true,
    store: 'local',
    selfId: 'mac-a',
    backfillCommand: 'run-the-backfill',
    now: () => NOW,
    out: (l) => said.push(l),
    ask: async (q) => {
      calls.push(`ask ${q.trim()}`);
      opts.onAsk?.({ source, db });
      return opts.answer ?? 'y';
    },
    localProblem: async () => null,
    keyProblem: () => null,
    ksSetup: '/keel/scripts/keel-setup',
    readSource: async () => ({ ...empty(), ...source }),
    readProjects: async () => opts.projects ?? [],
    sharedSettings: async () => opts.shared ?? {},
    sourceSchemaVersion: async () => opts.sourceSchema ?? null,
    target,
    runKsSetup: (bin, args) => {
      calls.push(`keel-setup ${args.join(' ')}`);
      return opts.ksSetupCode ?? 0;
    },
    storeAfterSwitch: () => 'cloud',
    restart: () => {
      calls.push('restart');
      return opts.restartCode ?? 0;
    },
    ...opts.over,
  };
  const snapshot = () => JSON.stringify([...db.docs.entries()].sort(([a], [b]) => a.localeCompare(b)));
  return { db, calls, said, deps, snapshot };
}

const ARGS = { project: 'ks-flow', credentials: '/keys/ks.json' };

// ── the sorting ─────────────────────────────────────────────────────────────

test('sortRows: add what the database lacks, count what is already there', () => {
  const s = sortRows([row('a'), row('b')], [row('b')]);
  assert.deepEqual(s.add.map((r) => r.id), ['a']);
  assert.equal(s.there, 1);
});

test('sortRows: a row the database has is never added, whatever either updatedAt says', () => {
  const mine = [
    row('later', { updatedAt: '2026-11-30T09:00:00Z' }),
    row('same', { updatedAt: '2026-11-30T09:00:00Z' }),
    row('older', { updatedAt: '2026-11-30T08:00:00Z' }),
    row('mine-unstamped', {}),
    row('theirs-unstamped', { updatedAt: '2026-11-30T09:00:00Z' }),
    row('new', { updatedAt: '2026-11-30T09:00:00Z' }),
  ];
  const theirs = [
    row('later', { updatedAt: '2026-11-30T08:00:00Z' }),
    row('same', { updatedAt: '2026-11-30T09:00:00Z' }),
    row('older', { updatedAt: '2026-11-30T09:00:00Z' }),
    row('mine-unstamped', { updatedAt: '2026-11-01T00:00:00Z' }),
    row('theirs-unstamped', {}),
  ];
  const s = sortRows(mine, theirs);
  assert.deepEqual(s.add.map((r) => r.id), ['new']);
  assert.equal(s.there, 5);
});

test('keyPath: a ~ stays as typed, everything else is made absolute against the current folder', () => {
  assert.equal(keyPath('key.json', '/work/here'), '/work/here/key.json');
  assert.equal(keyPath('./k/key.json', '/work/here'), '/work/here/k/key.json');
  assert.equal(keyPath('../key.json', '/work/here'), '/work/key.json');
  assert.equal(keyPath('/abs/key.json', '/work/here'), '/abs/key.json');
  assert.equal(keyPath('~/k/key.json', '/work/here'), '~/k/key.json');
  assert.equal(keyPath('~', '/work/here'), '~');
});

test('storeInEnv: reads the store the way the config does, from the file text', () => {
  assert.equal(storeInEnv(''), 'local');
  assert.equal(storeInEnv('DB_PROVIDER=firestore\n'), 'local', 'no cloud mode');
  assert.equal(storeInEnv("FIRESTORE_MODE=cloud\nDB_PROVIDER='pocketbase'\n"), 'local');
  assert.equal(storeInEnv('FIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=keel-board\n'), 'cloud');
  assert.equal(storeInEnv('FIRESTORE_MODE=cloud\n'), 'local');
  assert.equal(storeInEnv('DB_PROVIDER=pocketbase\nDB_PROVIDER=firestore\n'), 'local', 'the first line counts');
});

test('copyOps: whole documents at <collection>/<id>; device-owned rows without a deviceId get this Mac', () => {
  const ops = copyOps('backupUnits', [row('u1'), row('u2', { deviceId: 'mac-b' }), row('u3', { deviceId: '' })], 'mac-a');
  assert.deepEqual(ops.map((o) => [o.op, o.path, o.data?.deviceId]), [
    ['set', 'backupUnits/u1', 'mac-a'],
    ['set', 'backupUnits/u2', 'mac-b'],
    ['set', 'backupUnits/u3', 'mac-a'],
  ]);
  const other = copyOps('reminders', [row('r1')], 'mac-a');
  assert.equal('deviceId' in (other[0].data ?? {}), false, 'a shared row is not stamped');
});

// ── a full run ──────────────────────────────────────────────────────────────

test('a run onto an empty database copies, creates the settings, then keel-setup, then restart', async () => {
  const r = rig({
    source: {
      reminders: [row('r1', { kind: 'note', updatedAt: '2026-11-30T09:00:00Z' })],
      backupUnits: [row('u1', { identifier: 'KAR-1' })],
      masterEvents: [row('e1', { at: '2026-11-30T08:00:00Z' })],
      slack_names: [{ id: 'U1', data: { uid: 'U1', name: 'Ann' } }],
    },
    shared: { briefing: { enabled: true }, notes: { enabled: true }, masterDeviceId: 'old', schemaVersion: 9, version: '0.0.1' },
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
  assert.deepEqual(r.calls, [
    'ask Move this Mac to Firestore project ks-flow? [y/N]',
    'apply 4',
    'createSettings',
    'keel-setup store firestore --project ks-flow --credentials /keys/ks.json',
    'restart',
  ]);
  assert.deepEqual(await r.db.get('reminders/r1'), { uid: 'r1', kind: 'note', updatedAt: '2026-11-30T09:00:00Z' });
  assert.deepEqual(await r.db.get('slack_names/U1'), { uid: 'U1', name: 'Ann' });
  assert.equal((await r.db.get('backupUnits/u1'))?.deviceId, 'mac-a');
  assert.equal((await r.db.get('masterEvents/e1'))?.deviceId, 'mac-a');
  // the settings: the shared blocks, this Mac as the master, now; the data format from this Mac's rows
  // (a backup row of the old shape: 1, the move still to do), no release fields
  assert.deepEqual(await r.db.get('meta/settings'), {
    briefing: { enabled: true },
    notes: { enabled: true },
    masterDeviceId: 'mac-a',
    sharedUpdatedAt: NOW.toISOString(),
    schemaVersion: 1,
  });
  assert.ok(r.said.some((l) => /reminders +add 1, already there 0/.test(l)));
  assert.ok(r.said.some((l) => /keel-board keeps running during the copy/.test(l)));
  assert.match(r.said.at(-1) ?? '', /keel setup store local, then keel board restart/);
});

test('a run onto a database that has its settings leaves them and every row it has, adds the rest, removes nothing', async () => {
  const settings = { masterDeviceId: 'mac-b', schemaVersion: 2, briefing: { enabled: false } };
  const r = rig({
    db: {
      'meta/settings': settings,
      'reminders/newer-there': { uid: 'newer-there', note: 'theirs', updatedAt: '2026-11-30T09:30:00Z' },
      'reminders/older-there': { uid: 'older-there', note: 'theirs', updatedAt: '2026-11-30T07:00:00Z' },
      'reminders/only-there': { uid: 'only-there', note: 'theirs' },
      'briefingItems/b-there': { uid: 'b-there' },
    },
    source: {
      reminders: [
        row('newer-there', { note: 'mine', updatedAt: '2026-11-30T09:00:00Z' }),
        row('older-there', { note: 'mine', updatedAt: '2026-11-30T08:00:00Z' }),
        row('new-one', { note: 'mine', updatedAt: '2026-11-30T08:00:00Z' }),
      ],
    },
    shared: { briefing: { enabled: true } },
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
  assert.deepEqual(await r.db.get('meta/settings'), settings, 'settings untouched');
  assert.equal(r.calls.includes('createSettings'), false);
  assert.equal((await r.db.get('reminders/newer-there'))?.note, 'theirs');
  assert.equal((await r.db.get('reminders/older-there'))?.note, 'theirs', 'never replaced, even when this Mac\'s updatedAt is later');
  assert.equal((await r.db.get('reminders/new-one'))?.note, 'mine');
  assert.equal((await r.db.get('reminders/only-there'))?.note, 'theirs', 'a row this Mac lacks is still there');
  assert.ok(await r.db.get('briefingItems/b-there'));
  assert.ok(r.db.batches.every((b) => b.every((o) => o.op === 'set')), 'only sets, never a delete');
  assert.ok(r.said.some((l) => /reminders +add 1, already there 2/.test(l)));
  assert.ok(r.said.some((l) => /joins that board/.test(l)));
});

test('writes go in batches of at most BATCH ops', async () => {
  const many = Array.from({ length: BATCH * 2 + 50 }, (_, i) => row(`r${i}`));
  const r = rig({ source: { reminders: many } });
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
  assert.deepEqual(r.calls.filter((c) => c.startsWith('apply')), [`apply ${BATCH}`, `apply ${BATCH}`, 'apply 50']);
  assert.equal((await r.db.list('reminders')).length, many.length);
});

// ── declining ───────────────────────────────────────────────────────────────

for (const answer of ['n', '', 'no', 'maybe']) {
  test(`answering ${JSON.stringify(answer)} writes nothing and calls neither keel-setup nor restart`, async () => {
    const r = rig({ source: { reminders: [row('r1')] }, answer });
    const before = r.snapshot();
    assert.equal(await storeSwitch(ARGS, r.deps), 1);
    assert.equal(r.snapshot(), before);
    assert.deepEqual(r.calls, ['ask Move this Mac to Firestore project ks-flow? [y/N]']);
    assert.equal(r.said.at(-1), 'nothing written');
  });
}

test('"yes" in any case is a yes', async () => {
  const r = rig({ answer: ' YES ' });
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
});

// ── the refusals of the check ───────────────────────────────────────────────

const refusals: Array<[string, Partial<SwitchDeps>, RegExp, number, Parameters<typeof rig>[0]?]> = [
  ['stdin is not a terminal', { isTerminal: false }, /needs a terminal/, 1],
  ['this Mac is already on Firestore', { store: 'cloud' }, /already on the shared Firestore/, 1],
  ['this Mac\'s store does not answer', { localProblem: async () => 'connection refused' }, /This Mac's store does not answer.*keel board start/, 1],
  ['the key file cannot be read', { keyProblem: () => 'ENOENT' }, /cannot be read \(ENOENT\)/, 1],
  ['keel-setup is not found', { ksSetup: null }, /keel setup was not found/, 1],
  [
    'Firestore does not answer',
    {},
    /Firestore project ks-flow does not answer \(deadline\)/,
    1,
    {
      wrap: (t) => ({
        ...t,
        getSettings: async () => {
          throw new Error('deadline');
        },
      }),
    },
  ],
  [
    'the database data format is newer',
    {},
    /newer than this board's.*update Keel first/,
    1,
    { db: { 'meta/settings': { masterDeviceId: 'x', schemaVersion: SCHEMA_VERSION + 1 } } },
  ],
  [
    'the database is from before devices',
    {},
    /meta\/project.*run-the-backfill/,
    1,
    { db: { 'meta/project': { projectId: 'p' } } },
  ],
];

for (const [name, over, text, code, extra] of refusals) {
  test(`refusal: ${name} (nothing is written, nothing is asked)`, async () => {
    const r = rig({ source: { reminders: [row('r1')] }, over, ...extra });
    const before = r.snapshot();
    assert.equal(await storeSwitch(ARGS, r.deps), code);
    assert.match(r.said.join('\n'), text);
    assert.equal(r.snapshot(), before);
    assert.deepEqual(r.calls, []);
  });
}

test('refusal: --project or --credentials missing is a usage error, exit 2', async () => {
  for (const args of [{}, { project: 'ks-flow' }, { credentials: '/k.json' }]) {
    const r = rig({});
    assert.equal(await storeSwitch(args, r.deps), 2);
    assert.match(r.said.join('\n'), /usage: keel board store-switch --go --project/);
    assert.deepEqual(r.calls, []);
  }
});

test('a settings doc with an older data format is fine', async () => {
  const r = rig({ db: { 'meta/settings': { masterDeviceId: 'x', schemaVersion: 2 } } }); // older than this code (3), same as the rig's store
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
});

test('a local store read that fails writes nothing and asks nothing', async () => {
  const r = rig({
    over: {
      readSource: async () => {
        throw new Error('reminders: a row has no uid');
      },
    },
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 1);
  assert.match(r.said.join('\n'), /could not be read \(reminders: a row has no uid\)/);
  assert.deepEqual(r.calls, []);
});

// ── stops after the question ────────────────────────────────────────────────

test('a failed read-back stops before the settings and the switch', async () => {
  const r = rig({
    source: { reminders: [row('r1'), row('r2')] },
    // after the write, one row is not there
    wrap: (t) => {
      let wrote = false;
      return {
        ...t,
        apply: async (ops) => {
          wrote = true;
          await t.apply(ops);
        },
        list: async (coll) => {
          const rows = await t.list(coll);
          return wrote && coll === 'reminders' ? rows.filter((x) => x.id !== 'r2') : rows;
        },
      };
    },
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 1);
  assert.match(r.said.join('\n'), /rows are missing in Firestore \(reminders 1\)/);
  assert.equal(await r.db.get('meta/settings'), null);
  assert.equal(r.calls.some((c) => c.startsWith('keel-setup') || c === 'restart' || c === 'createSettings'), false);
});

test('a failed write says the Mac is still on its own store and goes no further', async () => {
  const r = rig({
    source: { reminders: [row('r1')] },
    wrap: (t) => ({
      ...t,
      apply: async () => {
        throw new Error('permission denied');
      },
    }),
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 1);
  assert.match(r.said.join('\n'), /Writing to Firestore failed \(permission denied\).*still on its own store/);
  assert.equal(r.calls.some((c) => c.startsWith('keel-setup') || c === 'restart' || c === 'createSettings'), false);
});

test('keel-setup failing leaves no restart; the copy stays and running again completes the move', async () => {
  const source = { reminders: [row('r1', { updatedAt: '2026-11-30T09:00:00Z' })], backupRuns: [row('run1')] };
  const first = rig({ source, ksSetupCode: 3 });
  assert.equal(await storeSwitch(ARGS, first.deps), 1);
  assert.match(first.said.join('\n'), /keel setup store failed \(exit 3\).*still on its own store/);
  assert.equal(first.calls.includes('restart'), false);
  assert.ok(await first.db.get('reminders/r1'), 'the copy is harmless and stays');

  // the same database again, this time keel-setup works: nothing is written twice, the move finishes
  const again = rig({ source, db: Object.fromEntries(first.db.docs) });
  const rowsBefore = JSON.stringify([...first.db.docs.entries()].filter(([p]) => !p.startsWith('meta/')));
  assert.equal(await storeSwitch(ARGS, again.deps), 0);
  assert.equal(again.calls.some((c) => c.startsWith('apply')), false, 'no new writes');
  assert.equal(again.calls.at(-1), 'restart');
  assert.equal(JSON.stringify([...again.db.docs.entries()].filter(([p]) => !p.startsWith('meta/'))), rowsBefore);
});

test('a second run after a completed copy writes nothing new', async () => {
  const source = {
    reminders: [row('r1', { updatedAt: '2026-11-30T09:00:00Z' })],
    backupUnits: [row('u1')],
    briefingItems: [row('b1', { updatedAt: '2026-11-30T09:00:00Z' })],
  };
  const first = rig({ source });
  assert.equal(await storeSwitch(ARGS, first.deps), 0);
  const second = rig({ source, db: Object.fromEntries(first.db.docs) });
  const before = second.snapshot();
  assert.equal(await storeSwitch(ARGS, second.deps), 0);
  assert.equal(second.snapshot(), before);
  assert.equal(second.db.batches.length, 0);
  assert.ok(second.said.some((l) => /reminders +add 0, already there 1/.test(l)));
});

test('settings created by another Mac in the meantime: this Mac joins, the move goes on', async () => {
  const r = rig({
    wrap: (t) => ({ ...t, createSettings: async () => false }),
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
  assert.match(r.said.join('\n'), /Another Mac created the database's settings/);
  assert.equal(r.calls.at(-1), 'restart');
});

test('a restart that fails is reported and the exit code is 1', async () => {
  const r = rig({ restartCode: 5 });
  assert.equal(await storeSwitch(ARGS, r.deps), 1);
  assert.match(r.said.join('\n'), /did not restart \(exit 5\): run keel board restart/);
});

// ── read again after the yes ────────────────────────────────────────────────

test('a row that appears in this Mac\'s store while the question is on screen is copied', async () => {
  const r = rig({
    source: { reminders: [row('r1')] },
    onAsk: ({ source }) => {
      source.reminders = [...(source.reminders ?? []), row('r2')];
    },
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
  assert.ok(await r.db.get('reminders/r1'));
  assert.ok(await r.db.get('reminders/r2'));
  assert.ok(r.said.some((l) => /counted again when you answer/.test(l)));
});

test('a row another Mac writes with the same id while the question is on screen is not written over', async () => {
  const r = rig({
    source: { briefingItems: [row('b1', { status: 'open', updatedAt: '2026-11-30T09:00:00Z' })] },
    onAsk: ({ db }) => {
      db.docs.set('briefingItems/b1', { uid: 'b1', status: 'archived', updatedAt: '2026-11-30T08:00:00Z' });
    },
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
  assert.equal((await r.db.get('briefingItems/b1'))?.status, 'archived');
  assert.equal(r.calls.some((c) => c.startsWith('apply')), false);
});

test('a read that fails after the yes writes nothing and exits 1', async () => {
  let reads = 0;
  const r = rig({
    source: { reminders: [row('r1')] },
    over: {
      readSource: async () => {
        if (++reads > 1) throw new Error('database is locked');
        return { ...empty(), reminders: [row('r1')] };
      },
    },
  });
  const before = r.snapshot();
  assert.equal(await storeSwitch(ARGS, r.deps), 1);
  assert.match(r.said.join('\n'), /This Mac's store could not be read \(database is locked\)\. Nothing written/);
  assert.equal(r.snapshot(), before);
  assert.equal(r.calls.some((c) => c.startsWith('apply') || c.startsWith('keel-setup') || c === 'restart'), false);
});

// ── the .env check after keel-setup ───────────────────────────────────────────

test('keel-setup exiting 0 with the .env still on its own store: said, exit 1, no restart', async () => {
  const r = rig({ over: { storeAfterSwitch: () => 'local' } });
  assert.equal(await storeSwitch(ARGS, r.deps), 1);
  assert.match(r.said.join('\n'), /store lines were not written.*still on its own store/);
  assert.equal(r.calls.includes('restart'), false);
});

test('the key path is handed to keel-setup exactly as given', async () => {
  const r = rig({});
  assert.equal(await storeSwitch({ project: 'ks-flow', credentials: '~/keys/ks.json' }, r.deps), 0);
  assert.ok(r.calls.includes('keel-setup store firestore --project ks-flow --credentials ~/keys/ks.json'));
});

// ── the data format of the two stores (spec section 4) ──────────────────────

test('the new database takes the local data format: stated, else from its rows', async () => {
  const stated = rig({ sourceSchema: 2, source: { backupRuns: [row('run1', { projectId: 'karmasuite-k3f9x2' })] } });
  assert.equal(await storeSwitch(ARGS, stated.deps), 0);
  assert.equal((await stated.db.get('meta/settings'))?.schemaVersion, 2, 'copied as stated');

  const noRows = rig({ source: { reminders: [row('n1', { kind: 'note' })] } });
  assert.equal(await storeSwitch(ARGS, noRows.deps), 0);
  assert.equal((await noRows.db.get('meta/settings'))?.schemaVersion, 2, 'nothing of a project: nothing to move');

  const old = rig({ source: { backupUnits: [row('KAR-1')] } });
  assert.equal(await storeSwitch(ARGS, old.deps), 0);
  assert.equal((await old.db.get('meta/settings'))?.schemaVersion, 1, 'old backup rows: the move is still to do');
});

for (const [name, sourceSchema, target, text] of [
  ['this Mac\'s store not moved yet, Firestore moved', 1, 2, /This Mac's store is on data format 1 and Firestore project ks-flow on 2: run `keel board migrate-projects` on this Mac first/],
  ['this Mac\'s store moved, Firestore not yet', 2, 1, /Firestore project ks-flow is on data format 1 and this Mac's store on 2: run `keel board migrate-projects` on a Mac that uses Firestore project ks-flow first/],
] as const) {
  test(`refusal: different data formats (${name}): nothing written, nothing asked`, async () => {
    const r = rig({ sourceSchema, source: { reminders: [row('r1')] }, db: { 'meta/settings': { masterDeviceId: 'mac-b', schemaVersion: target } } });
    const before = r.snapshot();
    assert.equal(await storeSwitch(ARGS, r.deps), 1);
    assert.match(r.said.join('\n'), text);
    assert.equal(r.snapshot(), before);
    assert.deepEqual(r.calls, []);
  });
}

test('refusal: a local store with no stated format but old backup rows is on format 1 against a moved database', async () => {
  const r = rig({ source: { backupUnits: [row('KAR-1')] }, db: { 'meta/settings': { masterDeviceId: 'mac-b', schemaVersion: 2 } } });
  assert.equal(await storeSwitch(ARGS, r.deps), 1);
  assert.match(r.said.join('\n'), /run `keel board migrate-projects` on this Mac first/);
  assert.deepEqual(r.calls, []);
});

test('a database settings doc without a schemaVersion counts as format 1', async () => {
  const ok = rig({ sourceSchema: 1, db: { 'meta/settings': { masterDeviceId: 'mac-b' } } });
  assert.equal(await storeSwitch(ARGS, ok.deps), 0);
  const no = rig({ sourceSchema: 2, db: { 'meta/settings': { masterDeviceId: 'mac-b' } } });
  assert.equal(await storeSwitch(ARGS, no.deps), 1);
});

test('settings created meanwhile by another Mac on another data format: stop before the switch', async () => {
  const r = rig({
    sourceSchema: 1,
    wrap: (t) => ({
      ...t,
      createSettings: async () => false,
      getSettings: (() => {
        let n = 0;
        return async () => (n++ === 0 ? null : ({ masterDeviceId: 'mac-b', schemaVersion: 2 } as never));
      })(),
    }),
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 1);
  assert.match(r.said.join('\n'), /Another Mac created the database's settings just now\. This Mac's store is on data format 1/);
  assert.equal(r.calls.some((c) => c.startsWith('keel-setup') || c === 'restart'), false);
});

// ── projects, Desk numbers and plugin records ───────────────────────────────

const SCHEMA = { masterDeviceId: 'mac-b', schemaVersion: 2 };
const proj = (id: string, data: Record<string, unknown> = {}): Row => row(id, { name: id, unitPrefix: 'KS', createdAt: '2026-11-01T00:00:00Z', remotes: [`github.com/me/${id.split('-')[0]}`], ...data });
const desk = (id: string, groupKey: string, ref: string | null, projectId = 'app-1'): Row =>
  row(id, { projectId, groupKey, ...(ref ? { ref, groupRef: ref.split('.')[0] } : {}) });
const refs = async (r: Rig): Promise<Record<string, unknown>> => Object.fromEntries((await r.db.list('briefingItems')).map((i) => [i.id, i.data.ref]));

test('a new database: the project goes along with its counters, so the next Desk card gets a new number', async () => {
  const r = rig({ projects: [proj('app-1', { nextDesk: 8, nextUnit: 5, profile: { sources: [] } })], source: { briefingItems: [desk('i7', 'g7', 'KS-D7.1')] } });
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
  const p = await r.db.get('projects/app-1');
  assert.deepEqual([p?.nextDesk, p?.nextUnit, p?.unitPrefix, p?.profile], [8, 5, 'KS', { sources: [] }]);
  assert.deepEqual(await refs(r), { i7: 'KS-D7.1' });
  assert.ok(r.said.some((l) => /projects +add 1, already there 0/.test(l)));
});

test('a counter behind the cards is raised past the highest card', async () => {
  const r = rig({ projects: [proj('app-1')], source: { briefingItems: [desk('i3', 'g3', 'KS-D3.1')] } });
  await storeSwitch(ARGS, r.deps);
  assert.equal((await r.db.get('projects/app-1'))?.nextDesk, 4);
});

test('a shared database: counters only go up, a taken number gets a new one, a shared thread joins its card', async () => {
  const r = rig({
    db: {
      'meta/settings': SCHEMA,
      'projects/app-1': proj('app-1', { nextDesk: 3, nextUnit: 9, name: 'theirs' }).data,
      'briefingItems/t1': desk('t1', 'other', 'KS-D1.1').data,
      'briefingItems/t2': desk('t2', 'thread', 'KS-D2.1').data,
    },
    projects: [proj('app-1', { nextDesk: 6, nextUnit: 4 })],
    source: {
      briefingItems: [
        desk('m1b', 'mine', 'KS-D1.2'), // D1 is another card there
        desk('m1a', 'mine', 'KS-D1.1'),
        desk('m4', 'thread', 'KS-D4.1'), // the same thread: D2 there
        desk('m5', 'kept', 'KS-D5.1'),
        desk('m0', 'none', null),
      ],
    },
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
  assert.deepEqual(await refs(r), { t1: 'KS-D1.1', t2: 'KS-D2.1', m1a: 'KS-D6.1', m1b: 'KS-D6.2', m4: 'KS-D2.2', m5: 'KS-D5.1', m0: undefined });
  const p = await r.db.get('projects/app-1');
  assert.deepEqual([p?.nextDesk, p?.nextUnit, p?.name], [7, 9, 'theirs']);
  assert.match(r.said.join('\n'), /KS-D1 is now KS-D6/);
  assert.match(r.said.join('\n'), /KS-D4 is now KS-D2/);

  // again, as after a stop before the switch: nothing is written and no number is used up
  const again = rig({ db: Object.fromEntries(r.db.docs), projects: [proj('app-1', { nextDesk: 6, nextUnit: 4 })], source: { briefingItems: [desk('m1a', 'mine', 'KS-D1.1'), desk('m5', 'kept', 'KS-D5.1')] } });
  const before = again.snapshot();
  assert.equal(await storeSwitch(ARGS, again.deps), 0);
  assert.equal(again.snapshot(), before);
});

test('the same repository under another id there: the rows take the shared id and no second project is made', async () => {
  const r = rig({
    db: { 'meta/settings': SCHEMA, 'projects/app-9': proj('app-9', { nextDesk: 2, unitPrefix: 'APP' }).data },
    projects: [proj('app-1', { nextDesk: 3 })],
    sourceSchema: 2,
    source: {
      briefingItems: [desk('m1', 'g', 'KS-D1.1')],
      pluginRecords: [row('rec', { projectId: 'app-1', plugin: 'p', device: 'mac-a' })],
      backupRuns: [row('b1', { projectId: 'app-1' })],
    },
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 0);
  assert.deepEqual((await r.db.list('projects')).map((p) => p.id), ['app-9']);
  const i = await r.db.get('briefingItems/m1');
  assert.deepEqual([i?.projectId, i?.ref], ['app-9', 'APP-D3.1']);
  assert.equal((await r.db.get('pluginRecords/rec'))?.projectId, 'app-9');
  assert.equal((await r.db.get('pluginRecords/rec'))?.device, 'mac-a', 'still addressed to this Mac only');
  assert.equal((await r.db.get('backupRuns/b1'))?.projectId, 'app-1', "a backup's files are named after its project");
});

test('a project that cannot be written stops before any row and the switch', async () => {
  const r = rig({
    projects: [proj('app-1')],
    source: { reminders: [row('r1')] },
    wrap: (t) => ({ ...t, createProject: async () => { throw new Error('denied'); } }),
  });
  assert.equal(await storeSwitch(ARGS, r.deps), 1);
  assert.match(r.said.join('\n'), /projects could not be written.*denied.*still on its own store/);
  assert.equal(r.db.docs.size, 0);
  assert.equal(r.calls.includes('restart'), false);
});

test('batches: by count and by size, in order', () => {
  const big = { op: 'set' as const, path: 'pluginRecords/x', data: { t: 'x'.repeat(900_000) } };
  const out = batches(Array.from({ length: 10 }, () => big));
  assert.deepEqual(out.map((b) => b.length), [4, 4, 2]);
  assert.ok(4 * 900_000 < BATCH_BYTES);
  assert.deepEqual(batches([]), []);
});

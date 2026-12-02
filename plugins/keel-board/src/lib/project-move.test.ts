// Tests for lib/project-move.ts (`keel-board migrate-projects`). The Firestore
// side is the in-memory DocDb behind docDbMoveStore (and a small fake of
// firebase-admin for firestoreMoveStore's preconditions); the bucket, the
// terminal, the clock and the 90 s wait are small fakes; PocketBase is a fake
// client with the record calls the move makes. Nothing here starts a process
// or reaches a network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryDocDb } from './db/docdb.js';
import { withFileLock } from './db/file-lock.js';
import type { SettingsDoc } from './db/types.js';
import { PROJECT_COLOURS } from './projects.js';
import { standing } from './versioning.js';
import {
  BATCH,
  BATCH_BYTES,
  BEAT_MS,
  BEAT_STALE_MS,
  SELF_FENCE_MS,
  SETTLE_MS,
  UNBEATEN_STALE_MS,
  chunkOps,
  FenceError,
  claimFingerprint,
  claimLost,
  claimPatch,
  copyVersion,
  countV1,
  decideObject,
  docDbMoveStore,
  firestoreMoveStore,
  migrateProjects,
  movedObjectName,
  needsProject,
  pocketbaseMoveStore,
  sameContent,
  takeOverPatch,
  takeOverVerdict,
  objectKind,
  type BucketObject,
  type BucketOps,
  type Fence,
  type FsLike,
  type FsSnap,
  type FsTx,
  type MoveArgs,
  type MoveDeps,
  type MoveOp,
  type MoveStore,
  type PbCollection,
  type PbLike,
  type PbRecord,
  type RegistryProject,
  type Row,
  renameCase,
} from './project-move.js';

const NOW = new Date('2026-11-30T10:00:00Z');
const T = 'karmasuite-k3f9x2';
const HASH = 'a1b2c3d4e5f60718'; // the retired sha hash old reminders carry
const KS: RegistryProject = { id: T, name: 'karmasuite', remotes: ['git@github.com:karmasuite/karmasuite.git'] };
const GCS = { bucket: 'b', prefix: 'keel-board' };
const P = `keel-board/${T}/`;
/** A fence that always holds (the store tests that are not about fencing). */
const NO_FENCE: Fence = () => {};
/** The meta-settings lock file of the PocketBase tests (a throwaway folder). */
const LOCK = join(mkdtempSync(join(tmpdir(), 'ks-move-lock-')), 'locks', 'meta-settings.lock');

type Doc = Record<string, unknown>;

function seed(): Record<string, Doc> {
  return {
    'meta/settings': { masterDeviceId: 'mac-a', schemaVersion: 1, version: '0.10.0', gcsArchive: { enabled: true, bucket: 'b', prefix: 'keel-board' } },
    'devices/mac-a': { deviceId: 'mac-a', label: 'A', defaultName: 'Mac A', projectPath: '/Users/x/karmasuite/karmasuite' },
    'devices/mac-b': { deviceId: 'mac-b', label: 'B', defaultName: 'Mac B', projectPath: '/Users/y/karmasuite/karmasuite' },
    'workUnits/KAR-1': { unitId: 'KAR-1', title: 'one', deviceId: 'mac-a' },
    'workUnits/KAR-2': { unitId: 'KAR-2', title: 'two', deviceId: 'mac-b' },
    // a new-format card already there, newer than its old twin: never overwritten
    [`workUnits/${T}~KAR-3`]: { uid: `${T}~KAR-3`, projectId: T, unitId: 'KAR-3', title: 'three (new)' },
    'workUnits/KAR-3': { unitId: 'KAR-3', title: 'three (old)' },
    'backupUnits/KAR-1': {
      uid: 'KAR-1',
      identifier: 'KAR-1',
      sessions: { 's1.jsonl': { size: 1, mtimeMs: 1, object: 'gs://b/keel-board/KAR-1/transcript/s1.jsonl.zst', uploadedAt: 'x' } },
      workflow: { object: 'gs://b/keel-board/KAR-1/workflow.tar.zst', size: 50, uploadedAt: 'x' },
      timeLog: null,
    },
    'sessions/s1': { sessionId: 's1', inProject: true, archived: false },
    'sessions/s2': { sessionId: 's2', inProject: false },
    [`sessions/s3`]: { sessionId: 's3', inProject: true, projectId: T },
    'reminders/r1': { uid: 'r1', kind: 'custom', projectId: HASH, unitId: 'KAR-1' },
    'reminders/r2': { uid: 'r2', kind: 'pause', projectId: HASH, sessionId: 's1' },
    'reminders/n1': { uid: 'n1', kind: 'note', projectId: HASH, text: 'mine' },
    'backupRuns/run1': { uid: 'run1', startedAt: '2026-11-29T00:00:00Z' },
    'briefingItems/b1': { uid: 'b1', status: 'open' },
    'masterEvents/e1': { uid: 'e1', at: 'x' },
  };
}

// ── the bucket ──────────────────────────────────────────────────────────────

interface Obj {
  size: number;
  crc: string;
  gen: number;
  updated: string;
}
const OLD = '2026-11-01T00:00:00.000Z';
/** When a copy is made (the copies' `updated`). */
const COPY_TIME = NOW.toISOString();
const obj = (size: number, updated = OLD, crc = `c${size}`): Obj => ({ size, crc, gen: 0, updated });

function seedObjects(): Record<string, Obj> {
  return {
    'keel-board/KAR-1/transcript/s1.jsonl.zst': obj(100),
    'keel-board/KAR-1/workflow.tar.zst': obj(50),
    'keel-board/KAR-1/manifest.json': obj(10),
    'keel-board/KAR-2/time-log.jsonl.zst': obj(20),
    // already copied by an earlier run (same checksum): only the original goes
    'keel-board/KAR-4/manifest.json': obj(9),
    [`${P}KAR-4/manifest.json`]: obj(9, COPY_TIME),
    // a newer upload under the new name, other content: both stay
    'keel-board/KAR-6/time-log.jsonl.zst': obj(30),
    [`${P}KAR-6/time-log.jsonl.zst`]: obj(40, '2026-11-20T00:00:00.000Z'),
    // the original is newer than an older copy under the new name: it is copied over it
    'keel-board/KAR-7/workflow.tar.zst': obj(70, '2026-11-25T00:00:00.000Z'),
    [`${P}KAR-7/workflow.tar.zst`]: obj(60, '2026-11-10T00:00:00.000Z'),
    // never moved
    'keel-board/_legacy-backup/2026-11-01/KAR-9/manifest.json': obj(5),
    [`${P}KAR-5/manifest.json`]: obj(7),
    'keel-board/stray.json': obj(3), // not keel-board's
    'keel-board/KAR-1/notes.txt': obj(4), // not a file a unit folder holds
    'other/KAR-1/manifest.json': obj(4), // outside the prefix
  };
}

const code = (c: number, m = `http ${c}`) => Object.assign(new Error(m), { code: c });

interface BucketHooks {
  mutate: (what: string) => void;
  onRemove?: (name: string) => void;
  /** Called before a copy is made (a concurrent upload, say). */
  beforeCopy?: (src: string, dest: string, b: FakeBucket) => void;
  afterCopy?: (src: string, dest: string, b: FakeBucket) => void;
  beforeRemove?: (name: string, b: FakeBucket) => void;
  /** A delete that fails this way. */
  removeFails?: (name: string) => Error | null;
  /** The copy's checksum (a broken copy). */
  copyCrc?: (src: string) => string;
}

class FakeBucket implements BucketOps {
  gcs: { bucket: string; prefix?: string } = GCS;
  objects = new Map<string, Obj>();
  private g = 1000;
  constructor(
    seedObjs: Record<string, Obj>,
    private hooks: BucketHooks,
  ) {
    for (const [n, o] of Object.entries(seedObjs)) this.put(n, o);
  }
  /** Write an object as an upload would: a new generation. */
  put(name: string, o: Omit<Obj, 'gen'>): void {
    this.objects.set(name, { ...o, gen: ++this.g });
  }
  private view(name: string, o: Obj): BucketObject {
    return { name, size: o.size, crc32c: o.crc, generation: String(o.gen), updated: o.updated };
  }
  async list(): Promise<BucketObject[]> {
    const root = this.gcs.prefix ? `${this.gcs.prefix}/` : '';
    return [...this.objects]
      .filter(([n]) => n.startsWith(root))
      .map(([n, o]) => this.view(n, o))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  async stat(name: string) {
    const o = this.objects.get(name);
    return o ? this.view(name, o) : null;
  }
  async copy(src: string, dest: string, opts: { srcGeneration?: string; ifGenerationMatch: string | number }) {
    this.hooks.mutate(`copy ${src}`);
    this.hooks.beforeCopy?.(src, dest, this);
    const s = this.objects.get(src);
    if (!s || (opts.srcGeneration && String(s.gen) !== opts.srcGeneration)) throw code(404);
    const d = this.objects.get(dest);
    if (String(opts.ifGenerationMatch) !== (d ? String(d.gen) : '0')) throw code(412);
    this.put(dest, { size: s.size, crc: this.hooks.copyCrc ? this.hooks.copyCrc(src) : s.crc, updated: COPY_TIME });
    this.hooks.afterCopy?.(src, dest, this);
  }
  async remove(name: string, opts?: { ifGenerationMatch?: string }) {
    this.hooks.mutate(`remove ${name}`);
    this.hooks.beforeRemove?.(name, this);
    const fail = this.hooks.removeFails?.(name);
    if (fail) throw fail;
    const o = this.objects.get(name);
    if (!o) throw code(404);
    if (opts?.ifGenerationMatch && String(o.gen) !== opts.ifGenerationMatch) throw code(412);
    this.hooks.onRemove?.(name);
    this.objects.delete(name);
  }
}

class Crash extends Error {}

interface Rig {
  db: MemoryDocDb;
  bucket: FakeBucket;
  said: string[];
  calls: string[];
  sleeps: number[];
  deps: MoveDeps;
  snapshot: () => string;
  /** Fire the mover's beat timer once (it never fires on its own here) and let the beat land. */
  beat: () => Promise<void>;
}

/**
 * One run's world. `failAt`: the n-th write (claim, project, batch, copy,
 * remove, done; from 0) throws before it happens. Every delete of an old
 * row or object is checked against its copy (`violations`).
 */
function rig(
  opts: {
    db?: MemoryDocDb;
    objects?: Map<string, Obj>;
    gcs?: { bucket: string; prefix?: string };
    failAt?: number;
    over?: Partial<MoveDeps>;
    answer?: string;
    hooks?: Partial<BucketHooks>;
    violations?: string[];
    /** Before each apply (a concurrent writer). */
    beforeApply?: (ops: MoveOp[], db: MemoryDocDb) => void | Promise<void>;
  } = {},
): Rig {
  const db = opts.db ?? new MemoryDocDb(seed());
  const said: string[] = [];
  const calls: string[] = [];
  const sleeps: number[] = [];
  const violations = opts.violations ?? [];
  let n = 0;
  const mutate = (what: string) => {
    calls.push(what);
    if (opts.failAt !== undefined && n++ === opts.failAt) throw new Crash(`crash at ${what}`);
  };
  const inner = docDbMoveStore(db, 'Firestore project ks-flow');
  const store: MoveStore = {
    ...inner,
    async transactSettings(fn) {
      mutate('settings');
      return inner.transactSettings(fn);
    },
    async createProject(doc, fence) {
      mutate('project');
      return inner.createProject(doc, fence);
    },
    async apply(ops: MoveOp[], fence: Fence) {
      mutate(`apply ${ops.length}`);
      await opts.beforeApply?.(ops, db);
      for (const o of ops) {
        if (o.op !== 'delete') continue;
        const [coll, id] = o.path.split('/');
        if (!db.docs.has(`${coll}/${T}~${id}`)) violations.push(`deleted ${o.path} before ${coll}/${T}~${id} existed`);
      }
      return inner.apply(ops, fence);
    },
  };
  const bucket: FakeBucket = new FakeBucket(
    {},
    {
      ...opts.hooks,
      mutate,
      onRemove: (name) => {
        opts.hooks?.onRemove?.(name);
        const dest = movedObjectName(bucket.gcs, name, T, new Set([T]));
        const a = bucket.objects.get(name);
        const b = dest ? bucket.objects.get(dest) : undefined;
        if (!a || !b || a.crc !== b.crc || a.size !== b.size) violations.push(`removed ${name} before ${dest} held its copy`);
      },
    },
  );
  if (opts.gcs) bucket.gcs = opts.gcs;
  if (opts.objects) bucket.objects = opts.objects;
  else for (const [k, v] of Object.entries(seedObjects())) bucket.put(k, v);
  let tick: (() => void) | null = null;
  const deps: MoveDeps = {
    isTerminal: true,
    selfId: 'mac-a',
    runId: 'run-1',
    every: (ms, fn) => {
      assert.equal(ms, BEAT_MS);
      tick = fn;
      return () => {
        tick = null;
      };
    },
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    out: (l) => said.push(l),
    ask: async (q) => {
      calls.push(`ask ${q.trim()}`);
      return opts.answer ?? 'y';
    },
    store,
    bucket,
    followed: [KS],
    registry: [KS],
    backupHint: { gcpProject: 'ks-flow' },
    ...opts.over,
  };
  const snapshot = () =>
    JSON.stringify({
      docs: [...db.docs.entries()].sort(([a], [b]) => a.localeCompare(b)),
      objects: [...bucket.objects.entries()].map(([k, o]) => [k, o.size, o.crc, o.updated]).sort(([a], [b]) => String(a).localeCompare(String(b))),
    });
  const beat = async () => {
    tick?.();
    await new Promise((r) => setImmediate(r));
  };
  return { db, bucket, said, calls, sleeps, deps, snapshot, beat };
}

const GO = { go: true };
/** A snapshot without the claim's beat count (a resume is a beat: it counts on). */
const noBeat = (json: string) => json.replace(/"beat":\d+,/g, '');
const REPORT = { go: false };
const text = (r: Rig) => r.said.join('\n');

// ── the pieces ──────────────────────────────────────────────────────────────

test('needsProject: card reminders, sessions in the project, runs; never one with a known project', () => {
  const known = new Set([T]);
  assert.equal(needsProject('reminders', { kind: 'custom', projectId: HASH }, known), true, 'the old hash is no project');
  assert.equal(needsProject('reminders', { kind: 'pause' }, known), true);
  assert.equal(needsProject('reminders', { kind: 'note', projectId: HASH }, known), false, 'a note is about the person');
  assert.equal(needsProject('reminders', { kind: 'custom', projectId: T }, known), false);
  assert.equal(needsProject('sessions', { inProject: true }, known), true);
  assert.equal(needsProject('sessions', { inProject: false }, known), false, 'outside the project: never its');
  assert.equal(needsProject('backupRuns', {}, known), true);
  assert.equal(needsProject('backupRuns', { projectId: 'other-proj' }, known), true, 'an id with no projects row');
});

test('movedObjectName: only <prefix>/<unit>/<unit file> moves, under the project', () => {
  const known = new Set([T, 'other-proj']);
  assert.equal(movedObjectName(GCS, 'keel-board/KAR-1/transcript/s1.jsonl.zst', T, known), `${P}KAR-1/transcript/s1.jsonl.zst`);
  assert.equal(movedObjectName(GCS, 'keel-board/fix-login/transcript/s1.jsonl.zst', T, known), `${P}fix-login/transcript/s1.jsonl.zst`, 'a unit that looks like a project id');
  for (const n of [
    `${P}KAR-1/manifest.json`,
    'keel-board/other-proj/KAR-1/manifest.json',
    'keel-board/_legacy-backup/2026-11-01/KAR-9/manifest.json',
    'keel-board/ks-flow-backup-2026-11-30/objects/KAR-1/manifest.json',
    'keel-board/stray.json',
    'keel-board/KAR-1/notes.txt',
    'keel-board/KAR-1/transcript/s1.jsonl',
    'other/KAR-1/manifest.json',
  ]) {
    assert.equal(movedObjectName(GCS, n, T, known), null, n);
  }
  const bare = { bucket: 'b' };
  assert.equal(movedObjectName(bare, 'KAR-1/manifest.json', T, known), `${T}/KAR-1/manifest.json`, 'no prefix: the bucket root');
  assert.equal(movedObjectName(bare, 'ks-flow-backup-2026-11-30/firestore/x', T, known), null, 'the suggested backup copy is never a unit');
  assert.equal(movedObjectName(bare, 'keel-board-backup-2026-12-01/firestore/x', T, known), null, 'nor a keel-board-backup- copy');
  assert.equal(movedObjectName(bare, 'photos/2026/cat.jpg', T, known), null, 'no prefix: another use of the bucket is not a unit');
});

test('sameContent and decideObject: checksums, not size; the newer original wins, a newer copy keeps both', () => {
  const o = (crc: string, size = 10, updated = OLD): BucketObject => ({ name: 'x', size, crc32c: crc, updated });
  assert.equal(sameContent(o('a'), o('a')), true);
  assert.equal(sameContent(o('a'), o('b')), false, 'same size, other content');
  assert.equal(sameContent({ name: 'x', size: 10, md5: 'm' }, { name: 'y', size: 11, md5: 'm' }), true, 'md5 when there is no crc32c');
  assert.equal(decideObject(o('a'), null), 'copy');
  assert.equal(decideObject(o('a'), o('a', 10, COPY_TIME)), 'delete');
  assert.equal(decideObject(o('a', 10, '2026-11-25T00:00:00Z'), o('b', 10, '2026-11-10T00:00:00Z')), 'overwrite');
  assert.equal(decideObject(o('a', 10, '2026-11-10T00:00:00Z'), o('b', 10, '2026-11-25T00:00:00Z')), 'conflict');
  assert.equal(decideObject(o('a', 10, ''), o('b')), 'conflict', 'no time to compare: both kept');
});

test('claimPatch: new claim raises the format; own running claim resumes; another device or project refuses', () => {
  const at = NOW.toISOString();
  const v1: SettingsDoc = { masterDeviceId: 'mac-a', schemaVersion: 1 };
  assert.deepEqual(claimPatch(v1, 'mac-a', T, at, 'r1'), {
    projectMove: { by: 'mac-a', run: 'r1', startedAt: at, state: 'running', projectId: T, schemaRaisedAt: at, settleFrom: at, beat: 1, beatAt: at, doneAt: null },
    schemaVersion: 2,
    versionBy: 'mac-a',
    versionAt: at,
  });
  const running: SettingsDoc = { masterDeviceId: 'mac-a', schemaVersion: 2, projectMove: { by: 'mac-a', startedAt: 'earlier', state: 'running', projectId: T, schemaRaisedAt: 'earlier' } };
  assert.deepEqual(
    claimPatch(running, 'mac-a', T, at, 'r2'),
    { projectMove: { by: 'mac-a', run: 'r2', startedAt: 'earlier', state: 'running', projectId: T, schemaRaisedAt: 'earlier', settleFrom: 'earlier', beat: 1, beatAt: at, doneAt: null } },
    'a resume (here of a claim from before settleFrom) keeps its own settle time; the claim names the new run',
  );
  assert.equal(claimPatch(running, 'mac-b', T, at), null);
  assert.equal(claimPatch(running, 'mac-a', 'other-proj', at), null);
  assert.equal(claimPatch(null, 'mac-a', T, at), null);
  const done: SettingsDoc = { ...running, projectMove: { ...running.projectMove!, state: 'done', doneAt: 'x' } };
  const again = claimPatch(done, 'mac-b', T, at)?.projectMove as Record<string, unknown>;
  assert.equal(again.state, 'running', 'a done move may be run again (late rows), by any device');
  assert.equal(again.settleFrom, at, 'M2: a new claim over a done move settles from now, not from the old raise');
  assert.equal(again.schemaRaisedAt, 'earlier');
});

test('takeOverPatch: only that device\'s running claim for that project, exactly as watched; no clock is read; start, raise and project kept', () => {
  const claim = { by: 'mac-b', run: 'run-b', startedAt: 'started', state: 'running' as const, projectId: T, schemaRaisedAt: 'raised', settleFrom: 'settle', beat: 7, beatAt: 'beat time' };
  const running: SettingsDoc = { masterDeviceId: 'mac-a', schemaVersion: 2, projectMove: claim as SettingsDoc['projectMove'] };
  const seen = claimFingerprint(claim);
  const at = NOW.toISOString();
  assert.deepEqual(takeOverPatch(running, 'mac-b', 'mac-a', T, seen, at, 'r9'), {
    projectMove: { by: 'mac-a', run: 'r9', startedAt: 'started', state: 'running', projectId: T, schemaRaisedAt: 'raised', settleFrom: at, beat: 8, beatAt: at, doneAt: null },
  }, 'settleFrom is the taker\'s own time: a later resume there counts on one clock');
  assert.equal(takeOverPatch(running, 'mac-c', 'mac-a', T, seen, at), null, 'another device named');
  assert.equal(takeOverPatch(running, 'mac-b', 'mac-a', 'other-proj', seen, at), null, 'another project');
  assert.equal(takeOverPatch({ ...running, projectMove: { ...claim, state: 'done' } }, 'mac-b', 'mac-a', T, seen, at), null, 'not running');
  assert.equal(takeOverPatch({ masterDeviceId: 'mac-a' }, 'mac-b', 'mac-a', T, seen, at), null, 'no claim');
  // anything the mover changes while it lives refuses it
  const changed = (patch: Record<string, unknown>) => takeOverPatch({ ...running, projectMove: { ...claim, ...patch } }, 'mac-b', 'mac-a', T, seen, at);
  assert.equal(changed({ beat: 8 }), null, 'a beat landed');
  assert.equal(changed({ beatAt: 'later' }), null, 'a beat of a claim from round 25 (beatAt only)');
  assert.equal(changed({ run: 'run-b2' }), null, 'a resume on that Mac');
  // the beat's time is never compared with a clock: a beatAt hours "in the future" or "in the past" changes nothing
  for (const beatAt of ['2099-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z']) {
    const c = { ...claim, beatAt };
    assert.ok(takeOverPatch({ ...running, projectMove: c }, 'mac-b', 'mac-a', T, claimFingerprint(c), at), beatAt);
  }
  const v = takeOverVerdict({ ...running, projectMove: { ...claim, beat: 9 } as SettingsDoc['projectMove'] }, 'mac-b', T, seen);
  assert.equal(v.ok, false);
  assert.match(!v.ok ? v.why : '', /its mover beat while this Mac watched \(now beat 9/);
});

test('chunkOps: at most 500 ops and about 9 MiB per batch; an op over the cap goes alone', () => {
  const small = Array.from({ length: 1201 }, (_, i): MoveOp => ({ op: 'delete', path: `x/${i}` }));
  assert.deepEqual(chunkOps(small).map((c) => c.length), [500, 500, 201]);
  const big = (n: number): MoveOp => ({ op: 'set', path: `x/${n}`, data: { blob: 'y'.repeat(1000) } });
  const chunks = chunkOps(Array.from({ length: 10 }, (_, i) => big(i)), BATCH, 3500);
  assert.deepEqual(chunks.map((c) => c.length), [3, 3, 3, 1]);
  assert.deepEqual(chunkOps([big(0), big(1)], BATCH, 100).map((c) => c.length), [1, 1]);
});

// ── the report ──────────────────────────────────────────────────────────────

test('report: counts on a mixed store; nothing written, nothing asked', async () => {
  const r = rig();
  const before = r.snapshot();
  assert.equal(await migrateProjects(REPORT, r.deps), 0);
  assert.equal(r.snapshot(), before);
  assert.deepEqual(r.calls, []);
  const t = text(r);
  assert.match(t, /Store: Firestore project ks-flow/);
  assert.match(t, /data format \(schemaVersion\): 1/);
  assert.match(t, /Bucket: gs:\/\/b\/keel-board\//);
  assert.match(t, new RegExp(`Project the rows go to: karmasuite \\(${T}\\) — the only project this Mac follows`));
  assert.match(t, new RegExp(`projects/${T}: to be created`));
  assert.match(t, /A · Mac A \(mac-a\) — projectPath \/Users\/x\/karmasuite\/karmasuite/);
  assert.match(t, /B · Mac B \(mac-b\) — projectPath \/Users\/y\/karmasuite\/karmasuite/);
  assert.match(t, /workUnits +rename 3 \(1 already have their new doc: only the old one is deleted\); already new: 1/);
  assert.match(t, /backupUnits +rename 1; already new: 0/);
  assert.match(t, /sessions +tag 1\n/);
  assert.match(t, /reminders +tag 2 \(kinds custom and pause\)/);
  assert.match(t, /backupRuns +tag 1/);
  assert.match(t, /bucket +move 6 object\(s\) \(1 already copied: only the original is deleted; 1 newer than the copy under the new name: copied over it\)/);
  assert.match(t, /1 object\(s\) whose new name already holds other, newer content: both are kept/);
  assert.match(t, /2 object\(s\) under the prefix that are not keel-board's: left alone/);
  assert.match(t, /keel-board\/KAR-1\/notes\.txt/);
  assert.match(t, /gcloud firestore export gs:\/\/b\/ks-flow-backup-2026-11-30\/firestore --project ks-flow/);
  assert.match(t, /gcloud storage cp -r gs:\/\/b\/keel-board gs:\/\/b\/ks-flow-backup-2026-11-30\/objects/);
  assert.match(t, /Nothing written\. To move: keel-board migrate-projects --go/);
});

test('report: --project names a registry project this Mac does not follow; no bucket configured is said', async () => {
  const other: RegistryProject = { id: 'other-proj', name: 'other', remotes: [] };
  const r = rig({ over: { followed: [], registry: [KS, other], bucket: null } });
  assert.equal(await migrateProjects({ go: false, project: 'karmasuite' }, r.deps), 0);
  assert.match(text(r), new RegExp(`karmasuite \\(${T}\\) — --project`));
  assert.match(text(r), /Bucket: none configured/);
  assert.doesNotMatch(text(r), /gcloud storage cp/);
});

test('countV1: rows without a project, bucket objects left and conflicts; zero left after the move', async () => {
  const r = rig();
  const before = await countV1(r.deps.store, r.bucket);
  assert.deepEqual(before.rows, { workUnits: 3, backupUnits: 1, sessions: 2, reminders: 2, backupRuns: 1 }, 's3 names a project with no projects row yet');
  assert.equal(before.total, 9);
  assert.equal(before.schemaVersion, 1);
  assert.equal(before.projectMove, null);
  assert.equal(before.bucketLeft, 7, 'every old-layout unit object (no project known yet: none compared)');
  assert.equal(before.conflicts, null);
  assert.equal((await countV1(r.deps.store)).bucketLeft, null, 'no bucket: not counted');
  assert.equal(await migrateProjects(GO, r.deps), 0);
  const after = await countV1(r.deps.store, r.bucket);
  assert.equal(after.total, 0);
  assert.equal(after.schemaVersion, 2);
  assert.equal(after.projectMove, 'done');
  assert.equal(after.bucketLeft, 0);
  assert.equal(after.conflicts, 1, 'KAR-6 kept in both places');
});

// ── refusals ────────────────────────────────────────────────────────────────

const refusals: Array<[string, Parameters<typeof rig>[0], MoveArgs, RegExp, number]> = [
  ['this Mac follows no project', { over: { followed: [] } }, GO, /this Mac follows no project/, 1],
  ['this Mac follows several', { over: { followed: [KS, { id: 'other-proj', name: 'other', remotes: [] }] } }, GO, /follows 2 projects .*--project/, 1],
  ['--project names nothing known', {}, { go: true, project: 'nope' }, /no project "nope"/, 1],
  ['not a terminal', { over: { isTerminal: false } }, GO, /needs a terminal/, 1],
  [
    'the store already has the project under another id (D2)',
    { db: new MemoryDocDb({ ...seed(), 'projects/karmasuite-zz9': { name: 'karmasuite', colour: '#3b82f6', remotes: ['github.com/karmasuite/karmasuite'] } }) },
    GO,
    /already has project karmasuite \(karmasuite-zz9\).*--project karmasuite-zz9/,
    1,
  ],
  ['the data format is newer than this code', { db: new MemoryDocDb({ ...seed(), 'meta/settings': { masterDeviceId: 'mac-a', schemaVersion: 5 } }) }, GO, /newer than this keel-board's.*keel-board update/, 1],
  ['the bucket is configured but cannot be used', { over: { bucket: null, bucketProblem: 'credentials (set GCS_CREDENTIALS)' } }, GO, /bucket cannot be used \(credentials/, 1],
  ['--take-over without --go', {}, { go: false, takeOver: 'mac-b' }, /--take-over goes with --go/, 1],
  ['--take-over with no running move', {}, { go: true, takeOver: 'mac-b' }, /no running move to take over/, 1],
];

for (const [name, o, args, re, code_] of refusals) {
  test(`refusal: ${name} (nothing written, nothing asked)`, async () => {
    const r = rig(o);
    const before = r.snapshot();
    assert.equal(await migrateProjects(args, r.deps), code_);
    assert.match(text(r), re);
    assert.equal(r.snapshot(), before);
    assert.deepEqual(r.calls, []);
  });
}

test('refusal: another device\'s running move (report says so, and how to take it over; --go stops)', async () => {
  const db = new MemoryDocDb({
    ...seed(),
    'meta/settings': { masterDeviceId: 'mac-a', schemaVersion: 2, projectMove: { by: 'mac-b', startedAt: 'earlier', state: 'running', projectId: T } },
  });
  const r = rig({ db });
  const before = r.snapshot();
  assert.equal(await migrateProjects(GO, r.deps), 1);
  assert.match(text(r), /A move is running on B · Mac B \(started earlier; no beats \(a claim from before beats/);
  assert.match(text(r), /keel-board migrate-projects --go --take-over mac-b \(it watches the claim for 10 minutes and takes it only if no beat lands meanwhile\)/);
  assert.equal(r.snapshot(), before);
  assert.deepEqual(r.calls, []);
  const report = rig({ db });
  assert.equal(await migrateProjects(REPORT, report.deps), 0);
});

test('refusal: this Mac\'s own unfinished move is for another project', async () => {
  const db = new MemoryDocDb({
    ...seed(),
    'projects/other-proj': { name: 'other', colour: '#10b981', remotes: [] },
    'meta/settings': { masterDeviceId: 'mac-a', schemaVersion: 2, projectMove: { by: 'mac-a', startedAt: 'earlier', state: 'running', projectId: 'other-proj' } },
  });
  const r = rig({ db });
  assert.equal(await migrateProjects(GO, r.deps), 1);
  assert.match(text(r), /unfinished move is for project other-proj: run it again with --project other-proj/);
  assert.deepEqual(r.calls, []);
});

test('already moved, nothing left: says so, exit 0, nothing written', async () => {
  const first = rig();
  assert.equal(await migrateProjects(GO, first.deps), 0);
  // the conflict pair is left for a person and the foreign objects are not keel-board's: neither is "left to move"
  const again = rig({ db: first.db, objects: first.bucket.objects });
  const before = again.snapshot();
  assert.equal(await migrateProjects(GO, again.deps), 0);
  assert.match(text(again), /Already moved \(done 2026-11-30T10:00:00.000Z by A · Mac A\): nothing left to move/);
  assert.equal(again.snapshot(), before);
  assert.deepEqual(again.calls, []);
});

test('a new board (no meta/settings): nothing to move', async () => {
  const r = rig({ db: new MemoryDocDb({}) });
  assert.equal(await migrateProjects(GO, r.deps), 0);
  assert.match(text(r), /no meta\/settings.*Nothing to move/);
  assert.deepEqual(r.calls, []);
});

for (const answer of ['n', '', 'no']) {
  test(`answering ${JSON.stringify(answer)} writes nothing`, async () => {
    const r = rig({ answer });
    const before = r.snapshot();
    assert.equal(await migrateProjects(GO, r.deps), 1);
    assert.equal(r.snapshot(), before);
    assert.equal(r.said.at(-1), 'nothing written');
  });
}

// ── the full move ───────────────────────────────────────────────────────────

test('a full move: claim with schema 2, wait, project, rows, bucket, links, done', async () => {
  const violations: string[] = [];
  const r = rig({ violations });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.deepEqual(violations, []);

  // order: the question, the claim, the wait, then the writes
  assert.equal(r.calls[0], `ask Move the data into project karmasuite (${T})? [y/N]`);
  assert.equal(r.calls[1], 'settings');
  assert.equal(r.calls[2], 'project');
  assert.equal(r.calls.at(-1), 'settings');
  assert.deepEqual(r.sleeps, [SETTLE_MS]);
  assert.match(text(r), /Waiting 90 s/);

  const get = (p: string) => r.db.docs.get(p);
  // cards (with the move's mark: which old doc each copy holds)
  const w1 = get(`workUnits/${T}~KAR-1`) as Doc;
  const { movedFrom, ...w1rest } = w1;
  assert.deepEqual(w1rest, { unitId: 'KAR-1', title: 'one', deviceId: 'mac-a', uid: `${T}~KAR-1`, projectId: T });
  assert.equal((movedFrom as Doc).move, NOW.toISOString());
  assert.equal(typeof (movedFrom as Doc).version, 'string');
  assert.equal((movedFrom as Doc).copy, copyVersion(w1), 'the mark holds a hash of the copy as written');
  assert.equal(get(`workUnits/${T}~KAR-2`)?.deviceId, 'mac-b');
  assert.equal(get('workUnits/KAR-1'), undefined);
  assert.equal(get('workUnits/KAR-2'), undefined);
  assert.equal(get('workUnits/KAR-3'), undefined, 'the old twin is deleted');
  assert.equal(get(`workUnits/${T}~KAR-3`)?.title, 'three (new)', 'a new-format card is never overwritten');
  // backup index: renamed, its links follow the objects
  const bu = get(`backupUnits/${T}~KAR-1`) as Doc;
  assert.equal(bu.uid, `${T}~KAR-1`);
  assert.equal(bu.projectId, T);
  assert.equal(bu.identifier, 'KAR-1');
  assert.equal((bu.sessions as Record<string, Doc>)['s1.jsonl'].object, `gs://b/${P}KAR-1/transcript/s1.jsonl.zst`);
  assert.equal((bu.workflow as Doc).object, `gs://b/${P}KAR-1/workflow.tar.zst`);
  assert.equal(get('backupUnits/KAR-1'), undefined);
  // tags
  assert.equal(get('sessions/s1')?.projectId, T);
  assert.equal(get('sessions/s1')?.archived, false, 'a merge: the rest of the doc stays');
  assert.equal('projectId' in (get('sessions/s2') ?? {}), false, 'outside the project: untouched');
  assert.equal(get('reminders/r1')?.projectId, T);
  assert.equal(get('reminders/r2')?.projectId, T);
  assert.equal(get('reminders/n1')?.projectId, HASH, 'a note is not touched');
  assert.equal(get('backupRuns/run1')?.projectId, T);
  assert.deepEqual(get('briefingItems/b1'), { uid: 'b1', status: 'open' });
  assert.deepEqual(get('masterEvents/e1'), { uid: 'e1', at: 'x' });
  // the project row
  assert.deepEqual(get(`projects/${T}`), {
    uid: T,
    name: 'karmasuite',
    colour: PROJECT_COLOURS[0],
    remotes: KS.remotes,
    createdAt: NOW.toISOString(),
    createdBy: 'mac-a',
  });
  // settings
  const s = get('meta/settings') as SettingsDoc;
  assert.equal(s.schemaVersion, 2);
  const at = NOW.toISOString();
  assert.deepEqual(s.projectMove, { by: 'mac-a', run: 'run-1', startedAt: at, state: 'done', projectId: T, schemaRaisedAt: at, settleFrom: at, beat: 1, beatAt: at, doneAt: at });
  assert.equal(s.gcsArchive?.bucket, 'b', 'the rest of meta/settings stays');
  assert.equal(standing(s, { version: '0.11.0', schemaVersion: 2, dev: false, devReason: null }).needsProjectMove, false);
  // bucket
  const o = r.bucket.objects;
  for (const n of ['KAR-1/transcript/s1.jsonl.zst', 'KAR-1/workflow.tar.zst', 'KAR-1/manifest.json', 'KAR-2/time-log.jsonl.zst', 'KAR-4/manifest.json', 'KAR-7/workflow.tar.zst']) {
    assert.equal(o.has(`keel-board/${n}`), false, `old ${n} gone`);
    assert.ok(o.has(`${P}${n}`), `new ${n} there`);
  }
  assert.equal(o.get(`${P}KAR-1/transcript/s1.jsonl.zst`)?.size, 100);
  assert.equal(o.get(`${P}KAR-7/workflow.tar.zst`)?.size, 70, 'the newer original replaced the older copy');
  assert.equal(o.get('keel-board/KAR-6/time-log.jsonl.zst')?.size, 30, 'a conflict keeps the original');
  assert.equal(o.get(`${P}KAR-6/time-log.jsonl.zst`)?.size, 40, '… and the newer one');
  for (const n of ['keel-board/_legacy-backup/2026-11-01/KAR-9/manifest.json', `${P}KAR-5/manifest.json`, 'keel-board/stray.json', 'keel-board/KAR-1/notes.txt', 'other/KAR-1/manifest.json']) assert.ok(o.has(n), n);
  assert.equal(r.calls.filter((c) => c.startsWith('copy')).length, 5, 'KAR-4 was already copied');
  assert.equal(r.calls.filter((c) => c.startsWith('remove')).length, 6);
  assert.match(text(r), /bucket: 5 copied \(1 over an older copy\), 6 original\(s\) deleted/);
  assert.match(text(r), /bucket: 1 object\(s\) kept in both places/);
  assert.match(text(r), /2 object\(s\) under the prefix that are not keel-board's: left alone/);
  assert.match(text(r), /Moved into karmasuite/);
  assert.match(text(r), /updates, which it does by itself/);
});

test('writes go in batches of at most 500, deletes only after every new doc is read back', async () => {
  const docs = seed();
  for (let i = 0; i < 1101; i++) docs[`sessions/x${i}`] = { sessionId: `x${i}`, inProject: true };
  for (let i = 0; i < 600; i++) docs[`workUnits/U-${i}`] = { unitId: `U-${i}` };
  const r = rig({ db: new MemoryDocDb(docs) });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.ok(r.db.batches.every((b) => b.length <= BATCH));
  const applies = r.calls.filter((c) => c.startsWith('apply')).map((c) => Number(c.split(' ')[1]));
  // workUnits: 602 sets (603 old, one already new) then 603 deletes; then the tags
  assert.deepEqual(applies.slice(0, 4), [500, 102, 500, 103]);
  assert.equal(r.db.docs.get('sessions/x1100')?.projectId, T);
});

test('L11: batches are capped by size too (about 9 MiB), not only by count', async () => {
  const docs = seed();
  const blob = 'z'.repeat(600 * 1024);
  for (let i = 0; i < 20; i++) docs[`workUnits/BIG-${i}`] = { unitId: `BIG-${i}`, blob };
  const r = rig({ db: new MemoryDocDb(docs) });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  const setBatches = r.db.batches.filter((b) => b.some((o) => o.op === 'set' && String(o.path).includes('BIG-')));
  assert.ok(setBatches.length >= 2, `${setBatches.length} batches`);
  for (const b of setBatches) assert.ok(Buffer.byteLength(JSON.stringify(b)) <= BATCH_BYTES, `${Buffer.byteLength(JSON.stringify(b))} bytes`);
  assert.equal(r.db.docs.get(`workUnits/${T}~BIG-19`)?.blob, blob);
});

test('a copy that is not there afterwards stops the move; the original stays', async () => {
  const r = rig({ hooks: { afterCopy: (_s, dest, b) => b.objects.delete(dest) } });
  assert.equal(await migrateProjects(GO, r.deps), 1);
  assert.match(text(r), /Stopped while moving keel-board\/KAR-1\/manifest\.json \(the copy .* is not there; .* is kept\)/);
  assert.equal(r.bucket.objects.get('keel-board/KAR-1/manifest.json')?.size, 10);
  assert.equal((r.db.docs.get('meta/settings') as SettingsDoc).projectMove?.state, 'running', 'not done: daemons keep waiting');
});

test('a copy that does not hold the same content is not trusted: the original is kept (both, counted)', async () => {
  const violations: string[] = [];
  const r = rig({ violations, hooks: { copyCrc: (src) => (src.endsWith('KAR-1/manifest.json') ? 'broken' : `c${r.bucket.objects.get(src)!.size}`) } });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.deepEqual(violations, []);
  assert.equal(r.bucket.objects.get('keel-board/KAR-1/manifest.json')?.size, 10, 'the original stays');
  assert.match(text(r), /2 object\(s\) kept in both places/);
});

// ── M3: generation preconditions ────────────────────────────────────────────

test('M3: an upload to the new name between listing and copy (412): other, newer content keeps both', async () => {
  const violations: string[] = [];
  const dest = `${P}KAR-1/manifest.json`;
  const r = rig({
    violations,
    hooks: { beforeCopy: (src, d, b) => src === 'keel-board/KAR-1/manifest.json' && !b.objects.has(d) && b.put(d, { size: 11, crc: 'fresh', updated: '2026-11-30T09:00:00.000Z' }) },
  });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.deepEqual(violations, []);
  assert.equal(r.bucket.objects.get(dest)?.crc, 'fresh', 'the newer upload is never overwritten');
  assert.equal(r.bucket.objects.get('keel-board/KAR-1/manifest.json')?.size, 10, 'the original stays');
  assert.match(text(r), /2 object\(s\) kept in both places/);
  assert.equal((r.db.docs.get('meta/settings') as SettingsDoc).projectMove?.state, 'done');
});

test('M3: the same content uploaded to the new name meanwhile (412): only the original is deleted', async () => {
  const dest = `${P}KAR-1/manifest.json`;
  const r = rig({ hooks: { beforeCopy: (src, d, b) => src === 'keel-board/KAR-1/manifest.json' && !b.objects.has(d) && b.put(d, { size: 10, crc: 'c10', updated: COPY_TIME }) } });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.equal(r.bucket.objects.has('keel-board/KAR-1/manifest.json'), false);
  assert.equal(r.bucket.objects.get(dest)?.crc, 'c10');
});

test('M3: an original re-uploaded after its copy (delete 412) is left, listed, and moved by the next run', async () => {
  const src = 'keel-board/KAR-2/time-log.jsonl.zst';
  let once = true;
  const r = rig({
    hooks: {
      beforeRemove: (name, b) => {
        if (name === src && once) {
          once = false;
          b.put(name, { size: 21, crc: 'newer', updated: '2026-11-30T11:00:00.000Z' });
        }
      },
    },
  });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.match(text(r), /1 object\(s\) still under the old name/);
  assert.match(text(r), /KAR-2\/time-log\.jsonl\.zst: changed since it was listed/);
  assert.equal(r.bucket.objects.get(src)?.crc, 'newer', 'the newer original is never deleted');
  assert.equal((r.db.docs.get('meta/settings') as SettingsDoc).projectMove?.state, 'done', 'a straggler does not hold the boards read-only');
  assert.equal((await countV1(r.deps.store, r.bucket)).bucketLeft, 1);
  // the next run: the original is newer than the copy, so it goes over it
  const again = rig({ db: r.db, objects: r.bucket.objects, over: { now: () => new Date(NOW.getTime() + 3_600_000) } });
  assert.equal(await migrateProjects(GO, again.deps), 0, text(again));
  assert.equal(again.bucket.objects.has(src), false);
  assert.equal(again.bucket.objects.get(`${P}KAR-2/time-log.jsonl.zst`)?.crc, 'newer');
});

test('M5: the original newer than the copy, but the copy changes before the overwrite (412): both kept', async () => {
  const dest = `${P}KAR-7/workflow.tar.zst`;
  const r = rig({ hooks: { beforeCopy: (src, d, b) => src === 'keel-board/KAR-7/workflow.tar.zst' && b.objects.get(d)?.size === 60 && b.put(d, { size: 80, crc: 'c80', updated: '2026-11-30T09:30:00.000Z' }) } });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.equal(r.bucket.objects.get(dest)?.size, 80, 'the newest is kept');
  assert.equal(r.bucket.objects.get('keel-board/KAR-7/workflow.tar.zst')?.size, 70, '… and so is the original');
});

test('M4: same size, other checksum is not "already there"', async () => {
  const objects = new FakeBucket({}, { mutate: () => {} });
  objects.put('keel-board/KAR-1/manifest.json', obj(10, OLD, 'aaa'));
  objects.put(`${P}KAR-1/manifest.json`, obj(10, '2026-11-20T00:00:00.000Z', 'bbb'));
  const r = rig({ objects: objects.objects });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.equal(r.bucket.objects.get('keel-board/KAR-1/manifest.json')?.crc, 'aaa', 'not deleted');
  assert.equal(r.bucket.objects.get(`${P}KAR-1/manifest.json`)?.crc, 'bbb');
});

test('M6: with no prefix, only unit folders move; everything else in the bucket is left alone and reported', async () => {
  const objects = new FakeBucket({}, { mutate: () => {} });
  for (const [n, o] of Object.entries({ 'KAR-1/manifest.json': obj(10), 'photos/2026/cat.jpg': obj(500), 'KAR-1/notes.txt': obj(4), README: obj(1) })) objects.put(n, o);
  const violations: string[] = [];
  const r = rig({ gcs: { bucket: 'b' }, objects: objects.objects, violations });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.deepEqual(violations, []);
  assert.deepEqual([...r.bucket.objects.keys()].sort(), [`${T}/KAR-1/manifest.json`, 'KAR-1/notes.txt', 'README', 'photos/2026/cat.jpg'].sort());
  assert.match(text(r), /3 object\(s\) under the prefix that are not keel-board's: left alone/);
});

// ── L10: deletes that fail ──────────────────────────────────────────────────

test('L10: an original already gone when deleted (404) counts as moved', async () => {
  const src = 'keel-board/KAR-2/time-log.jsonl.zst';
  const r = rig({ hooks: { beforeRemove: (name, b) => name === src && b.objects.delete(name) } });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.match(text(r), /6 original\(s\) deleted/);
  assert.doesNotMatch(text(r), /still under the old name/);
  assert.ok(r.bucket.objects.has(`${P}KAR-2/time-log.jsonl.zst`));
});

test('L10: an original that cannot be deleted is listed and skipped; the move is done', async () => {
  const src = 'keel-board/KAR-2/time-log.jsonl.zst';
  const r = rig({ hooks: { removeFails: (name) => (name === src ? code(403, 'forbidden') : null) } });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.match(text(r), /keel-board\/KAR-2\/time-log\.jsonl\.zst: not deleted \(forbidden\)/);
  assert.ok(r.bucket.objects.has(src));
  assert.ok(r.bucket.objects.has('keel-board/KAR-1/manifest.json') === false, 'the others moved on');
  assert.equal((r.db.docs.get('meta/settings') as SettingsDoc).projectMove?.state, 'done');
  const c = await countV1(r.deps.store, r.bucket);
  assert.equal(c.bucketLeft, 1);
  assert.equal(c.conflicts, 1);
  assert.equal(c.total, 0, 'total counts rows only');
});

// ── L13: the index's links follow the objects, after them ───────────────────

test('L13: backup-index links point at the new names only once the objects moved', async () => {
  // the network goes at the first copy: the rows are moved, the objects not yet
  const r = rig({ hooks: { beforeCopy: () => { throw new Crash('the network went away'); } } });
  assert.equal(await migrateProjects(GO, r.deps), 1);
  const bu = r.db.docs.get(`backupUnits/${T}~KAR-1`) as Doc;
  assert.equal((bu.workflow as Doc).object, 'gs://b/keel-board/KAR-1/workflow.tar.zst', 'the object is still at its old name: so is the link');
  const again = rig({ db: r.db, objects: r.bucket.objects });
  assert.equal(await migrateProjects(GO, again.deps), 0, text(again));
  const after = again.db.docs.get(`backupUnits/${T}~KAR-1`) as Doc;
  assert.equal((after.workflow as Doc).object, `gs://b/${P}KAR-1/workflow.tar.zst`);
  assert.equal((after.sessions as Record<string, Doc>)['s1.jsonl'].object, `gs://b/${P}KAR-1/transcript/s1.jsonl.zst`);
});

test('L13: a link to an object that stayed (could not be deleted) keeps pointing at it', async () => {
  const src = 'keel-board/KAR-1/workflow.tar.zst';
  const r = rig({ hooks: { removeFails: (name) => (name === src ? code(403, 'forbidden') : null) } });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  const bu = r.db.docs.get(`backupUnits/${T}~KAR-1`) as Doc;
  assert.equal((bu.workflow as Doc).object, `gs://b/${P}KAR-1/workflow.tar.zst`, 'the same content is at the new name: the link follows it');
  assert.equal((bu.sessions as Record<string, Doc>)['s1.jsonl'].object, `gs://b/${P}KAR-1/transcript/s1.jsonl.zst`);
});

// ── L7, L8: rows that change under the move ─────────────────────────────────

test('L7: a tagged row deleted since the plan is not recreated', async () => {
  let once = true;
  const r = rig({
    beforeApply: (ops, db) => {
      if (once && ops.some((o) => o.path === 'sessions/s1')) {
        once = false;
        db.docs.delete('sessions/s1');
      }
    },
  });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.equal(r.db.docs.has('sessions/s1'), false);
  assert.match(text(r), /sessions: 0 given the project \(1 deleted since read: not recreated\)/);
});

test('L8: an old row rewritten during the move is kept, and the next run copies it again', async () => {
  let once = true;
  const r = rig({
    beforeApply: (ops, db) => {
      if (once && ops.some((o) => o.op === 'delete' && o.path === 'workUnits/KAR-1')) {
        once = false;
        db.docs.set('workUnits/KAR-1', { unitId: 'KAR-1', title: 'one (late)', deviceId: 'mac-a' });
      }
    },
  });
  assert.equal(await migrateProjects(GO, r.deps), 1, text(r));
  assert.match(text(r), /workUnits: .*1 changed since read: kept, copied again by the next run/);
  assert.match(text(r), /Not done: 1 row\(s\) changed while being moved/);
  assert.equal(r.db.docs.get('workUnits/KAR-1')?.title, 'one (late)', 'the late write is kept');
  assert.equal((r.db.docs.get('meta/settings') as SettingsDoc).projectMove?.state, 'running');
  const again = rig({ db: r.db, objects: r.bucket.objects });
  assert.equal(await migrateProjects(GO, again.deps), 0, text(again));
  assert.match(text(again), /1 copied again: the old doc had changed/);
  assert.equal(again.db.docs.get(`workUnits/${T}~KAR-1`)?.title, 'one (late)');
  assert.equal(again.db.docs.has('workUnits/KAR-1'), false);
  assert.equal(again.db.docs.get(`workUnits/${T}~KAR-3`)?.title, 'three (new)', 'a doc the move did not write is still never overwritten');
});

test('L9: a claim that times out may have landed: the person is told to run it again to see', async () => {
  const r = rig();
  const store = r.deps.store;
  r.deps.store = { ...store, transactSettings: async () => { throw new Error('firestore read timed out after 15s'); } };
  assert.equal(await migrateProjects(GO, r.deps), 1);
  assert.match(text(r), /the claim may have landed; run the command again to see/);
});

// ── a run that stops anywhere is finished by the next one ───────────────────

test('resume after a crash at every write: the end state equals an uninterrupted run, nothing lost on the way', async () => {
  const reference = rig();
  assert.equal(await migrateProjects(GO, reference.deps), 0);
  const want = reference.snapshot();
  const writes = reference.calls.filter((c) => !c.startsWith('ask')).length;
  assert.ok(writes > 10, `${writes} writes`);
  for (let n = 0; n < writes; n++) {
    const violations: string[] = [];
    const first = rig({ failAt: n, violations });
    // a delete that fails leaves that one original for the next run, and the move goes on (L10)
    const atRemove = /^remove /.test(reference.calls.filter((c) => !c.startsWith('ask'))[n]);
    assert.equal(await migrateProjects(GO, first.deps), atRemove ? 0 : 1, `crash at write ${n}`);
    const s = first.db.docs.get('meta/settings') as SettingsDoc;
    if (atRemove) assert.match(text(first), /still under the old name/);
    else {
      assert.match(text(first), /Run the same command again on this Mac/);
      // while stopped after the claim, every daemon on new code waits
      if (n > 0) assert.equal(standing(s, { version: '0.11.0', schemaVersion: 2, dev: false, devReason: null }).needsProjectMove, true, `waiting after crash ${n}`);
    }
    const second = rig({ db: first.db, objects: first.bucket.objects, violations });
    assert.equal(await migrateProjects(GO, second.deps), 0, `resume after crash ${n}: ${text(second)}`);
    if (n > 0 && !atRemove) assert.match(text(second), /This Mac started this move and it did not finish/);
    assert.equal(noBeat(second.snapshot()), noBeat(want), `end state after a crash at write ${n} (${first.calls.at(-1)})`);
    assert.deepEqual(violations, [], `crash at ${n}`);
  }
});

test('another device cannot take over a stopped move without --take-over', async () => {
  const first = rig({ failAt: 3 });
  assert.equal(await migrateProjects(GO, first.deps), 1);
  const other = rig({ db: first.db, objects: first.bucket.objects, over: { selfId: 'mac-b' } });
  assert.equal(await migrateProjects(GO, other.deps), 1);
  assert.match(text(other), /A move is running on A · Mac A/);
  assert.match(text(other), /--take-over mac-a/);
  assert.deepEqual(other.calls, []);
});

// ── H1: --take-over, decided by the mover's beats ───────────────────────────

const MIN = 60_000;
const later = (ms: number) => new Date(NOW.getTime() + ms);
const settingsOf = (db: MemoryDocDb) => db.docs.get('meta/settings') as SettingsDoc & { projectMove: Record<string, unknown> };
/** The store as an uninterrupted run leaves it, but for meta/settings (whose claim names who finished it). */
const rowsAndObjects = (r: Rig) => JSON.stringify({ ...JSON.parse(r.snapshot()), docs: [...r.db.docs.entries()].filter(([p]) => p !== 'meta/settings').sort(([x], [y]) => x.localeCompare(y)) });

/** A store where mac-b claimed the move at NOW and stopped (crash at its n-th write); its last beat is the claim's (NOW). */
async function leftByMacB(failAt = 3): Promise<Rig> {
  const b = rig({ failAt, over: { selfId: 'mac-b', runId: 'run-b' } });
  assert.equal(await migrateProjects(GO, b.deps), 1);
  const pm = settingsOf(b.db).projectMove;
  assert.equal(pm.by, 'mac-b');
  assert.equal(pm.beatAt, NOW.toISOString());
  return b;
}

test('M1: --take-over watches the claim on its own clock; a beat landing meanwhile refuses it, though that Mac\'s clock runs 4 minutes slow', async () => {
  const b = await leftByMacB();
  // mac-b's clock is 4 minutes behind: its beatAt looks 6 minutes old to mac-a, and it is alive
  const s0 = settingsOf(b.db);
  b.db.docs.set('meta/settings', { ...s0, projectMove: { ...s0.projectMove, beatAt: later(-4 * MIN).toISOString() } });
  b.db.docs.set('devices/mac-b', { ...b.db.docs.get('devices/mac-b'), lastSeenAt: '2026-11-30T08:00:00.000Z' });
  const sleeps: number[] = [];
  const a = rig({
    db: b.db,
    objects: b.bucket.objects,
    over: {
      now: () => later(2 * MIN),
      sleep: async (ms) => {
        sleeps.push(ms);
        // mac-b beats while mac-a watches (its own slow clock in beatAt)
        const s = settingsOf(b.db);
        b.db.docs.set('meta/settings', { ...s, projectMove: { ...s.projectMove, beat: Number(s.projectMove.beat) + 1, beatAt: later(-3 * MIN).toISOString() } });
      },
    },
  });
  const before = a.snapshot();
  assert.equal(await migrateProjects({ go: true, takeOver: 'mac-b' }, a.deps), 1);
  assert.match(text(a), /B · Mac B \(mac-b\): the move's beat 1 \(written 2026-11-30T09:56:00.000Z by that Mac's clock\)/);
  assert.match(text(a), /Watching it for 3 minutes on this Mac's clock/);
  assert.deepEqual(sleeps, [BEAT_STALE_MS]);
  assert.match(text(a), /Not taken over: its mover beat while this Mac watched \(now beat 2 .*let it finish there/);
  const after = JSON.parse(a.snapshot());
  assert.deepEqual(after.objects, JSON.parse(before).objects);
  assert.equal(settingsOf(a.db).projectMove.by, 'mac-b', 'the claim stays mac-b\'s');
  assert.equal(settingsOf(a.db).projectMove.run, 'run-b');
  assert.deepEqual(a.calls.filter((c) => !c.startsWith('ask')), ['settings'], 'the transaction ran and wrote nothing; nothing else was written');
});

test('H1: --take-over naming another device than the claim\'s is refused', async () => {
  const b = await leftByMacB();
  const a = rig({ db: b.db, objects: b.bucket.objects, over: { now: () => later(60 * MIN) } });
  assert.equal(await migrateProjects({ go: true, takeOver: 'mac-c' }, a.deps), 1);
  assert.match(text(a), /The running move is B · Mac B's \(mac-b\), not mac-c's/);
  assert.deepEqual(a.calls, []);
});

test('M1: when no beat lands while it watches (3 min, its own clock), the claim is taken over (asked once), finished here, and ends as an uninterrupted run would', async () => {
  const reference = rig();
  assert.equal(await migrateProjects(GO, reference.deps), 0);
  const b = await leftByMacB();
  const startedAt = settingsOf(b.db).projectMove.startedAt;
  const a = rig({ db: b.db, objects: b.bucket.objects, over: { now: () => later(4 * MIN) } });
  assert.equal(await migrateProjects({ go: true, takeOver: 'mac-b' }, a.deps), 0, text(a));
  assert.deepEqual(a.calls.filter((c) => c.startsWith('ask')), [`ask Take over the move from B · Mac B (mac-b) and finish it here, into project karmasuite (${T})? [y/N]`]);
  assert.match(text(a), /the move's beat 1 \(written 2026-11-30T10:00:00.000Z by that Mac's clock\)/);
  assert.match(text(a), /Took over the move started at .* \(no beat landed while this Mac watched\)/);
  assert.deepEqual(a.sleeps, [BEAT_STALE_MS], 'the watch only: its 3 minutes are past the 90 s settle wait');
  const pm = settingsOf(a.db).projectMove;
  assert.equal(pm.by, 'mac-a');
  assert.equal(pm.run, 'run-1');
  assert.equal(pm.state, 'done');
  assert.equal(pm.startedAt, startedAt, 'the start is kept');
  assert.equal(pm.settleFrom, later(4 * MIN).toISOString(), 'settleFrom is this Mac\'s own time (a resume here counts on one clock)');
  assert.equal(pm.beat, 2, 'the take-over is a beat');
  // everything but meta/settings and projects/<id> (whose createdBy names the device that created it) as an uninterrupted run
  const strip = (r: Rig) => JSON.stringify({ ...JSON.parse(r.snapshot()), docs: [...r.db.docs.entries()].filter(([p]) => p !== 'meta/settings' && !p.startsWith('projects/')).sort(([x], [y]) => x.localeCompare(y)) });
  assert.equal(strip(a), strip(reference));
  assert.equal(a.db.docs.get(`projects/${T}`)?.createdBy, 'mac-b', 'the project row mac-b made is kept');
});

test('M1: the claim is watched from after the question: a beat that lands while the person answers does not refuse it, one during the watch does', async () => {
  const b = await leftByMacB();
  const bump = () => {
    const s = settingsOf(b.db);
    b.db.docs.set('meta/settings', { ...s, projectMove: { ...s.projectMove, beat: Number(s.projectMove.beat) + 1 } });
  };
  const a = rig({ db: b.db, objects: b.bucket.objects, over: { ask: async () => (bump(), 'y') } });
  assert.equal(await migrateProjects({ go: true, takeOver: 'mac-b' }, a.deps), 0, text(a));
  assert.match(text(a), /Its claim now: beat 2 /);
  assert.equal(settingsOf(a.db).projectMove.by, 'mac-a');
});

test('M1: a claim from before beats (neither beat nor beatAt) is watched for 10 minutes, then taken over; no clock is compared', async () => {
  const claimAt = (startedAt: Date) =>
    new MemoryDocDb({ ...seed(), 'meta/settings': { ...seed()['meta/settings'], schemaVersion: 2, projectMove: { by: 'mac-b', startedAt: startedAt.toISOString(), state: 'running', projectId: T, schemaRaisedAt: startedAt.toISOString(), doneAt: null } } });
  // started "in the future" by this Mac's clock: it plays no part
  const r = rig({ db: claimAt(later(60 * MIN)) });
  assert.equal(await migrateProjects({ go: true, takeOver: 'mac-b' }, r.deps), 0, text(r));
  assert.match(text(r), /no beats \(a claim from before beats, started /);
  assert.match(text(r), /Watching it for 10 minutes/);
  assert.deepEqual(r.sleeps, [UNBEATEN_STALE_MS]);
  assert.equal(settingsOf(r.db).projectMove.state, 'done');
  assert.equal(settingsOf(r.db).projectMove.by, 'mac-a');
});

test('H1: the mover beats while the claim is its own; after a take-over its beat writes nothing and it stops before its next write', async () => {
  let clock = NOW;
  let step = 0;
  let beatAt: unknown = null;
  const a: Rig = rig({
    over: { now: () => clock },
    beforeApply: async (ops, db) => {
      if (step++ !== 0) return;
      clock = later(30_000);
      await a.beat();
      beatAt = settingsOf(db).projectMove.beatAt;
      assert.equal(settingsOf(db).projectMove.beat, 2, 'a beat raises the count');
      // a take-over lands, as its transaction writes it
      const s = settingsOf(db);
      db.docs.set('meta/settings', { ...s, projectMove: { ...s.projectMove, by: 'mac-b', run: 'run-b', beatAt: clock.toISOString() } });
      const before = JSON.stringify(db.docs.get('meta/settings'));
      await a.beat();
      assert.equal(JSON.stringify(db.docs.get('meta/settings')), before, 'the beat found the claim taken and wrote nothing');
    },
  });
  assert.equal(await migrateProjects(GO, a.deps), 1);
  assert.equal(beatAt, later(30_000).toISOString(), 'a beat writes beatAt');
  assert.match(text(a), /This move was taken over by B · Mac B \(mac-b\); stopping\. This run writes nothing more\./);
  assert.equal(a.calls.filter((c) => c.startsWith('apply')).length, 1, 'one batch was sent; nothing after it');
  assert.equal(a.db.docs.has(`workUnits/${T}~KAR-1`), false, 'M2: the batch in flight was refused at its commit (the fence read the claim there)');
  assert.ok(a.db.docs.has('workUnits/KAR-1'), 'no old doc was deleted');
  assert.equal(settingsOf(a.db).projectMove.by, 'mac-b');
});

test('H1: a mover taken over mid-run stops at its next check; the taker finishes the work once', async () => {
  const reference = rig();
  assert.equal(await migrateProjects(GO, reference.deps), 0);
  const copies = (r: Rig) => r.calls.filter((c) => c.startsWith('copy')).length;
  let b = null as Rig | null;
  let codeB = -1;
  const violations: string[] = [];
  const a: Rig = rig({
    violations,
    beforeApply: async (ops) => {
      if (b || !ops.some((o) => o.op === 'create')) return;
      // mac-a stalls here (no beat for 4 minutes); mac-b takes the move over and finishes it
      b = rig({ db: a.db, objects: a.bucket.objects, violations, over: { selfId: 'mac-b', runId: 'run-b', now: () => later(4 * MIN) } });
      codeB = await migrateProjects({ go: true, takeOver: 'mac-a' }, b.deps);
    },
  });
  assert.equal(await migrateProjects(GO, a.deps), 1);
  assert.equal(codeB, 0, text(b!));
  assert.match(text(b!), /Took over the move/);
  assert.match(text(a), /This move was taken over by B · Mac B \(mac-b\); stopping/);
  assert.equal(a.calls.filter((c) => c.startsWith('apply')).length, 1, 'its creates in flight (refused at commit by the fence) and nothing after');
  assert.equal(copies(a), 0, 'it never reached the bucket');
  assert.equal(copies(b!), copies(reference), 'each object copied once');
  assert.deepEqual(violations, []);
  assert.equal(rowsAndObjects(a), rowsAndObjects(reference));
  assert.equal(settingsOf(a.db).projectMove.state, 'done');
  assert.equal(settingsOf(a.db).projectMove.by, 'mac-b');
});

test('H1: a second run on the same Mac resumes the claim; the first stops at its next check', async () => {
  const reference = rig();
  assert.equal(await migrateProjects(GO, reference.deps), 0);
  let second = null as Rig | null;
  let code2 = -1;
  const first: Rig = rig({
    beforeApply: async (ops) => {
      if (second || !ops.some((o) => o.op === 'create')) return;
      second = rig({ db: first.db, objects: first.bucket.objects, over: { runId: 'run-2' } });
      code2 = await migrateProjects(GO, second.deps);
    },
  });
  assert.equal(await migrateProjects(GO, first.deps), 1);
  assert.equal(code2, 0, text(second!));
  assert.match(text(second!), /its last beat was 0 s ago: if it still runs in another terminal, that run stops at its next step/);
  assert.match(text(first), /The move was marked done by another run on this Mac; stopping/);
  assert.equal(rowsAndObjects(first), rowsAndObjects(reference));
});

test('H1: a take-over that stops is resumed by this Mac without --take-over; the old Mac is refused', async () => {
  const b = await leftByMacB(2);
  const a = rig({ db: b.db, objects: b.bucket.objects, failAt: 2, over: { now: () => later(4 * MIN) } });
  assert.equal(await migrateProjects({ go: true, takeOver: 'mac-b' }, a.deps), 1);
  assert.equal(settingsOf(a.db).projectMove.by, 'mac-a');
  const back = rig({ db: a.db, objects: a.bucket.objects, over: { selfId: 'mac-b', now: () => later(5 * MIN) } });
  assert.equal(await migrateProjects(GO, back.deps), 1);
  assert.match(text(back), /A move is running on A · Mac A/);
  assert.deepEqual(back.calls, []);
  const again = rig({ db: a.db, objects: a.bucket.objects, over: { now: () => later(5 * MIN) } });
  assert.equal(await migrateProjects(GO, again.deps), 0, text(again));
  assert.match(text(again), /This Mac started this move and it did not finish/);
  assert.equal(settingsOf(again.db).projectMove.state, 'done');
});

test('a v1 row an old Mac wrote after the move is picked up by a second run; nothing else changes', async () => {
  const first = rig();
  assert.equal(await migrateProjects(GO, first.deps), 0);
  first.db.docs.set('workUnits/KAR-9', { unitId: 'KAR-9', title: 'late' });
  first.db.docs.set('reminders/r9', { uid: 'r9', kind: 'custom', projectId: HASH });
  first.bucket.put('keel-board/KAR-9/manifest.json', obj(11));
  const keep = [...first.db.docs.entries()].filter(([p]) => !/KAR-9|r9|meta\/settings/.test(p));
  const later = new Date(NOW.getTime() + 3_600_000);
  const second = rig({ db: first.db, objects: first.bucket.objects, over: { now: () => later } });
  assert.equal(await migrateProjects(REPORT, second.deps), 0);
  assert.match(text(second), /workUnits +rename 1;/);
  assert.match(text(second), /reminders +tag 1/);
  assert.match(text(second), /bucket +move 1 object/);
  second.said.length = 0;
  assert.equal(await migrateProjects(GO, second.deps), 0, text(second));
  assert.deepEqual(second.sleeps, [SETTLE_MS], 'M2: a new claim over a done move waits 90 s from its own settleFrom, though the format was raised long ago');
  assert.equal((second.db.docs.get('meta/settings') as Record<string, Doc>).projectMove.settleFrom, later.toISOString());
  assert.equal(second.db.docs.get(`workUnits/${T}~KAR-9`)?.title, 'late');
  assert.equal(second.db.docs.has('workUnits/KAR-9'), false);
  assert.equal(second.db.docs.get('reminders/r9')?.projectId, T);
  assert.ok(second.bucket.objects.has(`${P}KAR-9/manifest.json`));
  for (const [p, d] of keep) assert.deepEqual(second.db.docs.get(p), d, p);
  assert.equal((second.db.docs.get('meta/settings') as SettingsDoc).projectMove?.state, 'done');
});

// ── the in-memory store's conditional ops ───────────────────────────────────

test('docDbMoveStore: update never creates; a guarded delete only while unchanged, a gone doc is done', async () => {
  const db = new MemoryDocDb({ 'sessions/a': { x: 1 }, 'workUnits/K': { t: 'one' }, 'workUnits/L': { t: 'two' } });
  const s = docDbMoveStore(db, 'mem');
  const rows = await s.list('workUnits');
  db.docs.set('workUnits/L', { t: 'two (late)' });
  const res = await s.apply(
    [
      { op: 'update', path: 'sessions/a', data: { projectId: T } },
      { op: 'update', path: 'sessions/zz', data: { projectId: T } },
      { op: 'delete', path: 'workUnits/K', guard: { version: rows[0].version! } },
      { op: 'delete', path: 'workUnits/L', guard: { version: rows[1].version! } },
      { op: 'delete', path: 'workUnits/gone', guard: { version: 'v' } },
    ],
    NO_FENCE,
  );
  assert.deepEqual(res.skipped, ['sessions/zz', 'workUnits/L']);
  assert.equal(db.docs.has('sessions/zz'), false);
  assert.equal(db.docs.get('sessions/a')?.projectId, T);
  assert.equal(db.docs.has('workUnits/K'), false);
  assert.equal(db.docs.get('workUnits/L')?.t, 'two (late)');
});

// ── Firestore's preconditions (a fake of the firebase-admin calls) ──────────

/** firebase-admin's FieldPath: one field, whatever its name holds. */
class FakeFieldPath {
  constructor(readonly name: string) {}
}

/**
 * The firebase-admin calls the move makes, with Firestore's transaction rules:
 * reads first, then writes; a commit applies the writes only when no doc the
 * transaction read changed since (else the function runs again, up to 5
 * times); a create of an existing doc or an update of a missing one fails the
 * whole commit. An update's string field is a dotted path (as firebase-admin
 * reads one); a FieldPath is one top-level field.
 */
class FakeFs implements FsLike {
  docs = new Map<string, { data: Doc; t: number }>();
  commits = 0;
  attempts = 0;
  /** Between a transaction's function and its commit (a concurrent writer). */
  beforeCommit: (() => void) | null = null;
  private clock = 1;
  constructor(seedDocs: Record<string, Doc>) {
    for (const [p, d] of Object.entries(seedDocs)) this.docs.set(p, { data: structuredClone(d), t: this.clock++ });
  }
  private snap(path: string): FsSnap {
    const d = this.docs.get(path);
    return { id: path.split('/').pop()!, exists: !!d, updateTime: d ? { seconds: d.t, nanoseconds: 0 } : undefined, data: () => (d ? structuredClone(d.data) : undefined) };
  }
  doc(path: string) {
    return { path };
  }
  fieldPath(key: string) {
    return new FakeFieldPath(key);
  }
  collection(coll: string) {
    const get = async () => ({ docs: [...this.docs.keys()].filter((p) => p.startsWith(`${coll}/`)).sort().map((p) => this.snap(p)) });
    return { get, select: () => ({ get }) };
  }
  async runTransaction<T>(fn: (tx: FsTx) => Promise<T>): Promise<T> {
    const pathOf = (ref: unknown) => (ref as { path: string }).path;
    for (let attempt = 0; attempt < 5; attempt++) {
      this.attempts++;
      const read = new Map<string, number | undefined>();
      const ops: Array<() => void> = [];
      const checks: Array<() => void> = [];
      const tx: FsTx = {
        getAll: async (...refs) => {
          assert.equal(ops.length, 0, 'every read before the first write');
          return refs.map((r) => {
            read.set(pathOf(r), this.docs.get(pathOf(r))?.t);
            return this.snap(pathOf(r));
          });
        },
        create: (ref, data) => {
          checks.push(() => {
            if (this.docs.has(pathOf(ref))) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
          });
          ops.push(() => this.docs.set(pathOf(ref), { data: structuredClone(data), t: this.clock++ }));
        },
        set: (ref, data, opts) => ops.push(() => this.docs.set(pathOf(ref), { data: opts?.merge ? { ...(this.docs.get(pathOf(ref))?.data ?? {}), ...structuredClone(data) } : structuredClone(data), t: this.clock++ })),
        update: (ref, ...fv) => {
          checks.push(() => {
            if (!this.docs.has(pathOf(ref))) throw Object.assign(new Error('NOT_FOUND'), { code: 5 });
          });
          ops.push(() => {
            const next: Doc = structuredClone(this.docs.get(pathOf(ref))!.data);
            for (let i = 0; i < fv.length; i += 2) {
              const f = fv[i];
              const v = structuredClone(fv[i + 1]);
              if (f instanceof FakeFieldPath) next[f.name] = v;
              else {
                // a string is a dotted path, as firebase-admin reads one
                const parts = String(f).split('.');
                let o = next;
                for (const k of parts.slice(0, -1)) o = (o[k] = o[k] && typeof o[k] === 'object' ? o[k] : {}) as Doc;
                o[parts.at(-1)!] = v;
              }
            }
            this.docs.set(pathOf(ref), { data: next, t: this.clock++ });
          });
        },
        delete: (ref) => ops.push(() => this.docs.delete(pathOf(ref))),
      };
      const out = await fn(tx);
      this.beforeCommit?.();
      if ([...read].some(([p, t]) => this.docs.get(p)?.t !== t)) continue; // ABORTED: something read changed; run it again
      for (const c of checks) c(); // all or nothing
      for (const o of ops) o();
      this.commits++;
      return out;
    }
    throw Object.assign(new Error('ABORTED: too much contention'), { code: 10 });
  }
  touch(path: string, data: Doc): void {
    this.docs.set(path, { data, t: this.clock++ });
  }
}

test('firestoreMoveStore: update on a missing doc is skipped, never recreated; a delete of a changed doc is skipped; one transaction', async () => {
  const fs = new FakeFs({ 'meta/settings': { schemaVersion: 2 }, 'sessions/a': { x: 1 }, 'sessions/b': { x: 2 }, 'workUnits/K': { t: 'one' }, 'workUnits/L': { t: 'two' } });
  const s = firestoreMoveStore(new MemoryDocDb({}), fs, 'fake');
  const rows = await s.list('workUnits');
  assert.match(rows[0].version!, /^\d+\.000000000$/);
  fs.touch('workUnits/L', { t: 'two (late)' });
  fs.docs.delete('sessions/b');
  const tag = await s.apply(
    [
      { op: 'update', path: 'sessions/a', data: { projectId: T } },
      { op: 'update', path: 'sessions/b', data: { projectId: T } },
    ],
    NO_FENCE,
  );
  assert.deepEqual(tag.skipped, ['sessions/b']);
  assert.equal(fs.docs.has('sessions/b'), false, 'never recreated');
  assert.equal(fs.docs.get('sessions/a')?.data.projectId, T);
  const before = fs.commits;
  const del = await s.apply(rows.map((r) => ({ op: 'delete' as const, path: `workUnits/${r.id}`, guard: { version: r.version!, ref: r.ref } })), NO_FENCE);
  assert.deepEqual(del.skipped, ['workUnits/L']);
  assert.equal(fs.commits, before + 1, 'decided on the transaction\'s own reads: one commit, no op-by-op fallback');
  assert.equal(fs.docs.has('workUnits/K'), false);
  assert.equal(fs.docs.get('workUnits/L')?.data.t, 'two (late)');
});

// ── PocketBase ──────────────────────────────────────────────────────────────

class FakePb implements PbLike {
  tables = new Map<string, PbRecord[]>();
  writes = 0;
  failAt: number | null = null;
  /** Before each write (a concurrent writer). */
  beforeWrite: ((what: string, pb: FakePb) => void) | null = null;
  private seq = 0;
  constructor(seedTables: Record<string, Array<Record<string, unknown>>>) {
    for (const [t, rows] of Object.entries(seedTables)) this.tables.set(t, rows.map((r) => ({ id: `rec${this.seq++}`, ...structuredClone(r) })));
  }
  private write(what: string): void {
    this.beforeWrite?.(what, this);
    const n = this.writes++;
    if (this.failAt !== null && n === this.failAt) throw new Crash('pocketbase went away');
  }
  collection(name: string): PbCollection {
    const rows = () => {
      if (!this.tables.has(name)) this.tables.set(name, []);
      return this.tables.get(name)!;
    };
    return {
      getFullList: async () => structuredClone(rows()),
      getOne: async (id) => {
        const r = rows().find((x) => x.id === id);
        if (!r) throw Object.assign(new Error('missing'), { status: 404 });
        return structuredClone(r);
      },
      create: async (body) => {
        this.write(`create ${name}`);
        const idField = ['reminders', 'backup_units', 'backup_runs'].includes(name) ? 'uid' : 'key';
        if (rows().some((r) => r[idField] === body[idField] && (name !== 'backup_units' || r.projectKey === body.projectKey))) {
          throw Object.assign(new Error('unique'), { status: 400 });
        }
        const rec = { id: `rec${this.seq++}`, ...structuredClone(body) };
        rows().push(rec);
        return structuredClone(rec);
      },
      update: async (id, body) => {
        this.write(`update ${name} ${id}`);
        const r = rows().find((x) => x.id === id);
        if (!r) throw Object.assign(new Error('missing'), { status: 404 });
        Object.assign(r, structuredClone(body));
        return structuredClone(r);
      },
      delete: async (id) => {
        this.write(`delete ${name} ${id}`);
        const list = rows();
        const i = list.findIndex((x) => x.id === id);
        if (i < 0) throw Object.assign(new Error('missing'), { status: 404 });
        list.splice(i, 1);
        return true;
      },
    };
  }
  /** Tables by their id column, without PocketBase's own record ids (they change on a rename). */
  view(): string {
    const out: Record<string, unknown> = {};
    for (const [t, rows] of [...this.tables].sort(([a], [b]) => a.localeCompare(b))) {
      out[t] = rows.map(({ id: _id, ...rest }) => rest).sort((a, b) => String(a.key ?? a.uid).localeCompare(String(b.key ?? b.uid)) || String(a.projectKey).localeCompare(String(b.projectKey)));
    }
    return JSON.stringify(out);
  }
}

function pbSeed(): Record<string, Array<Record<string, unknown>>> {
  return {
    meta: [{ key: 'settings', data: { masterDeviceId: 'mac-a', schemaVersion: 1 } }],
    devices: [{ key: 'mac-a', data: { label: 'A', defaultName: 'Mac A', projectPath: '/Users/x/karmasuite/karmasuite' } }],
    projects: [{ key: HASH, projectKey: HASH, data: { projectId: HASH, projectPath: '/Users/x/karmasuite/karmasuite' } }],
    work_units: [
      { key: 'KAR-1', projectKey: HASH, data: { unitId: 'KAR-1', title: 'one' } },
      { key: 'KAR-2', projectKey: HASH, data: { unitId: 'KAR-2', title: 'two' } },
    ],
    sessions: [
      { key: 's1', projectKey: HASH, inProject: true, archived: true, data: { sessionId: 's1', inProject: true, archived: false } },
      { key: 's2', projectKey: HASH, inProject: false, archived: false, data: { sessionId: 's2', inProject: false } },
    ],
    reminders: [
      { uid: 'r1', projectKey: HASH, unitKey: 'KAR-1', data: { uid: 'r1', kind: 'custom', projectId: HASH, unitId: 'KAR-1' } },
      { uid: 'n1', projectKey: HASH, unitKey: '', data: { uid: 'n1', kind: 'note', projectId: HASH } },
    ],
    backup_units: [{ uid: 'KAR-1', projectKey: HASH, data: { uid: 'KAR-1', identifier: 'KAR-1', sessions: {} } }],
    backup_runs: [{ uid: 'run1', projectKey: HASH, startedAt: 'x', data: { uid: 'run1', startedAt: 'x' } }],
    briefing_items: [{ uid: 'b1', projectKey: HASH, data: { uid: 'b1' } }],
  };
}

function pbDeps(pb: FakePb, said: string[]): MoveDeps {
  return {
    isTerminal: true,
    selfId: 'mac-a',
    runId: 'run-1',
    now: () => NOW,
    sleep: async () => {},
    out: (l) => said.push(l),
    ask: async () => 'y',
    store: pocketbaseMoveStore(pb, LOCK),
    bucket: null,
    followed: [KS],
    registry: [KS],
    backupHint: { pocketbaseDir: '/data/pocketbase/pb_data' },
  };
}

test('PocketBase: the same move on this Mac\'s store; projectKey follows the registry id', async () => {
  const pb = new FakePb(pbSeed());
  const said: string[] = [];
  assert.equal(await migrateProjects(GO, pbDeps(pb, said)), 0, said.join('\n'));
  assert.match(said.join('\n'), /Store: PocketBase \(this Mac\)/);
  assert.match(said.join('\n'), /cp -R '\/data\/pocketbase\/pb_data'/);
  const t = (n: string) => pb.tables.get(n) ?? [];
  // cards: key → uid, data uid/projectId, projectKey the registry id; old records gone
  assert.deepEqual(
    t('work_units').map((r) => [r.key, r.projectKey, (r.data as Doc).uid, (r.data as Doc).projectId]),
    [
      [`${T}~KAR-1`, T, `${T}~KAR-1`, T],
      [`${T}~KAR-2`, T, `${T}~KAR-2`, T],
    ],
  );
  // sessions: tagged in place; the archived column (written without data) is kept
  const s1 = t('sessions').find((r) => r.key === 's1')!;
  assert.equal(s1.projectKey, T);
  assert.equal((s1.data as Doc).projectId, T);
  assert.equal(s1.archived, true);
  const s2 = t('sessions').find((r) => r.key === 's2')!;
  assert.equal(s2.projectKey, HASH, 'outside the project: untouched');
  // reminders: the card's tagged, the note left
  assert.equal(t('reminders').find((r) => r.uid === 'r1')!.projectKey, T);
  assert.equal(t('reminders').find((r) => r.uid === 'n1')!.projectKey, HASH);
  // backup rows
  assert.deepEqual(t('backup_units').map((r) => [r.uid, r.projectKey, (r.data as Doc).uid]), [[`${T}~KAR-1`, T, `${T}~KAR-1`]]);
  assert.equal(t('backup_runs')[0].projectKey, T);
  assert.equal(t('backup_runs')[0].startedAt, 'x');
  // the person's rows are not touched
  assert.equal(t('briefing_items')[0].projectKey, HASH);
  // the project row next to the legacy one
  assert.deepEqual(t('projects').map((r) => r.key).sort(), [HASH, T].sort());
  // meta
  const settings = t('meta')[0].data as SettingsDoc;
  assert.equal(settings.schemaVersion, 2);
  assert.equal(settings.projectMove?.state, 'done');
  assert.equal(settings.masterDeviceId, 'mac-a');
  // a second run: nothing left
  const again: string[] = [];
  const before = pb.view();
  assert.equal(await migrateProjects(GO, pbDeps(pb, again)), 0);
  assert.match(again.join('\n'), /Already moved/);
  assert.equal(pb.view(), before);
});

test('PocketBase: a crash at any write is finished by the next run, same end state', async () => {
  const reference = new FakePb(pbSeed());
  assert.equal(await migrateProjects(GO, pbDeps(reference, [])), 0);
  const want = reference.view();
  const total = reference.writes;
  assert.ok(total > 5, `${total} writes`);
  for (let n = 0; n < total; n++) {
    const pb = new FakePb(pbSeed());
    pb.failAt = n;
    assert.equal(await migrateProjects(GO, pbDeps(pb, [])), 1, `crash at ${n}`);
    // nothing lost: every card is under its old or its new key
    const keys = new Set((pb.tables.get('work_units') ?? []).map((r) => r.key));
    for (const u of ['KAR-1', 'KAR-2']) assert.ok(keys.has(u) || keys.has(`${T}~${u}`), `${u} after crash ${n}`);
    pb.failAt = null;
    const said: string[] = [];
    assert.equal(await migrateProjects(GO, pbDeps(pb, said)), 0, `resume ${n}: ${said.join('\n')}`);
    assert.equal(noBeat(pb.view()), noBeat(want), `end state after a crash at write ${n}`);
  }
});

test('L12 PocketBase: backup_units are found by projectKey and uid together; another project\'s record with the same uid is not touched', async () => {
  const seedTables = pbSeed();
  seedTables.backup_units.push({ uid: `${T}~KAR-1`, projectKey: 'zzz-other', data: { uid: `${T}~KAR-1`, projectId: 'zzz-other', note: 'not ours' } });
  const pb = new FakePb(seedTables);
  const said: string[] = [];
  assert.equal(await migrateProjects(GO, pbDeps(pb, said)), 0, said.join('\n'));
  const units = (pb.tables.get('backup_units') ?? []).map((r) => [r.uid, r.projectKey, (r.data as Doc).note ?? (r.data as Doc).identifier]);
  assert.deepEqual(units.sort(), [
    [`${T}~KAR-1`, T, 'KAR-1'],
    [`${T}~KAR-1`, 'zzz-other', 'not ours'],
  ]);
});

test('L7/L8 PocketBase: a tagged record deleted since read is not recreated; a changed old record is kept, then copied again', async () => {
  const pb = new FakePb(pbSeed());
  pb.beforeWrite = (what, p) => {
    if (what.startsWith('create work_units') && p.beforeWrite) {
      const r = p.tables.get('work_units')!.find((x) => x.key === 'KAR-1')!;
      r.data = { unitId: 'KAR-1', title: 'one (late)' };
      // and a session goes away before the tags
      p.tables.set('sessions', p.tables.get('sessions')!.filter((x) => x.key !== 's1'));
      p.beforeWrite = null;
    }
  };
  const said: string[] = [];
  assert.equal(await migrateProjects(GO, pbDeps(pb, said)), 1, said.join('\n'));
  assert.match(said.join('\n'), /1 changed since read: kept/);
  assert.match(said.join('\n'), /sessions: 0 given the project \(1 deleted since read: not recreated\)/);
  assert.equal((pb.tables.get('sessions') ?? []).some((r) => r.key === 's1'), false);
  const again: string[] = [];
  assert.equal(await migrateProjects(GO, pbDeps(pb, again)), 0, again.join('\n'));
  const units = pb.tables.get('work_units') ?? [];
  assert.equal(units.some((r) => r.key === 'KAR-1'), false);
  assert.equal((units.find((r) => r.key === `${T}~KAR-1`)!.data as Doc).title, 'one (late)');
});

test('M9 PocketBase: a legacy row under the project\'s key is filled with the project; legacy-meta-project is never a project', async () => {
  const seedTables = pbSeed();
  seedTables.projects = [
    { key: T, projectKey: HASH, data: { projectId: HASH, projectPath: '/Users/x/karmasuite/karmasuite' } },
    { key: 'legacy-meta-project', projectKey: HASH, data: { projectId: HASH, projectPath: '/Users/x/karmasuite/karmasuite' } },
  ];
  const pb = new FakePb(seedTables);
  const said: string[] = [];
  assert.equal(await migrateProjects(GO, pbDeps(pb, said)), 0, said.join('\n'));
  const t = said.join('\n');
  assert.match(t, new RegExp(`projects/${T}: to be created`));
  assert.doesNotMatch(t, /other projects in the store/);
  assert.match(t, new RegExp(`Created projects/${T} \\(karmasuite, `));
  const rows = pb.tables.get('projects')!;
  assert.equal(rows.length, 2, 'filled in place, nothing added');
  const row = rows.find((r) => r.key === T)!;
  assert.equal(row.projectKey, T);
  const d = row.data as Doc;
  assert.equal(d.name, 'karmasuite');
  assert.equal(d.colour, PROJECT_COLOURS[0]);
  assert.deepEqual(d.remotes, KS.remotes);
  assert.equal(d.projectPath, '/Users/x/karmasuite/karmasuite', 'the legacy fields are kept');
  assert.deepEqual(rows.find((r) => r.key === 'legacy-meta-project')!.data, { projectId: HASH, projectPath: '/Users/x/karmasuite/karmasuite' }, 'never touched');
  // a project row already there is not filled again
  assert.equal(await pocketbaseMoveStore(pb, LOCK).createProject({ uid: T, name: 'other name', colour: '#000000', remotes: [], createdAt: 'x', createdBy: 'y' }, NO_FENCE), false);
  assert.equal((pb.tables.get('projects')!.find((r) => r.key === T)!.data as Doc).name, 'karmasuite');
});

test('M9 docDbMoveStore: a doc under the project\'s id without name or colour is filled; a project doc is not', async () => {
  const db = new MemoryDocDb({ [`projects/${T}`]: { projectPath: '/p' }, 'projects/other-proj': { name: 'other', colour: '#111111' } });
  const s = docDbMoveStore(db, 'mem');
  const doc = { uid: T, name: 'karmasuite', colour: '#3b82f6', remotes: [], createdAt: 'x', createdBy: 'mac-a' };
  assert.equal(await s.createProject(doc, NO_FENCE), true);
  assert.deepEqual(db.docs.get(`projects/${T}`), { projectPath: '/p', ...doc });
  assert.equal(await s.createProject({ ...doc, uid: 'other-proj' }, NO_FENCE), false);
  assert.equal(db.docs.get('projects/other-proj')?.name, 'other');
});

test('PocketBase: meta/settings is read again by id right before it is written', async () => {
  const pb = new FakePb(pbSeed());
  const store = pocketbaseMoveStore(pb, LOCK);
  const reads: string[] = [];
  const meta = pb.collection('meta');
  const orig = pb.collection.bind(pb);
  pb.collection = (name: string) => (name === 'meta' ? { ...meta, getOne: async (id: string) => (reads.push(id), meta.getOne(id)) } : orig(name));
  const out = await store.transactSettings((cur) => ({ schemaVersion: (cur?.schemaVersion ?? 0) + 1 }));
  assert.equal(out?.schemaVersion, 2);
  assert.equal(reads.length, 1);
});

test('round 27 PocketBase: a lock taken over between the read and the write aborts the claim/beat write and the row writes (nothing written)', async () => {
  const pb = new FakePb(pbSeed());
  const lock = join(mkdtempSync(join(tmpdir(), 'ks-move-lock27-')), 'locks', 'meta-settings.lock');
  const store = pocketbaseMoveStore(pb, lock);
  const before = pb.view();
  const steal = (): void => writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: 'x', token: 'other' }));
  const meta = pb.collection('meta');
  const orig = pb.collection.bind(pb);
  pb.collection = (name: string) => (name === 'meta' ? { ...meta, getOne: async (id: string) => { const r = await meta.getOne(id); steal(); return r; } } : orig(name));
  await assert.rejects(store.transactSettings(() => ({ projectMove: { state: 'running' } as never })), /the lock was lost before the write/);
  assert.equal(pb.view(), before, 'the stale read was not written over meta/settings');
  pb.collection = orig;
  // a row write: the fence reads the claim (the lock is "taken over" then), the write is refused
  unlinkSync(lock);
  const settings = pb.collection('meta');
  pb.collection = (name: string) => (name === 'meta' ? { ...settings, getFullList: async () => { const r = await settings.getFullList(); steal(); return r; } } : orig(name));
  await assert.rejects(store.apply([{ op: 'set', path: 'workUnits/KAR-9', data: { unitId: 'KAR-9', projectId: HASH } } as never], NO_FENCE), /the lock was lost before the write/);
  assert.equal(pb.view(), before, 'no row written');
});

test('the row the move creates carries the registry\'s unitPrefix, and has none when the registry has none', async () => {
  const withPrefix = rig({ over: { followed: [{ ...KS, unitPrefix: 'KSU' }], registry: [{ ...KS, unitPrefix: 'KSU' }] } });
  assert.equal(await migrateProjects(GO, withPrefix.deps), 0, text(withPrefix));
  assert.equal(withPrefix.db.docs.get(`projects/${T}`)?.unitPrefix, 'KSU');
  const without = rig();
  assert.equal(await migrateProjects(GO, without.deps), 0, text(without));
  assert.equal('unitPrefix' in (without.db.docs.get(`projects/${T}`) ?? {}), false);
});

// ── round 25 M2: a fresh settle wait, and every write on an earlier read is conditional ──

test('M2: a resume waits only what is left of its own settleFrom', async () => {
  const db = new MemoryDocDb({
    ...seed(),
    'meta/settings': {
      ...seed()['meta/settings'],
      schemaVersion: 2,
      projectMove: { by: 'mac-a', run: 'old-run', startedAt: '2026-11-30T09:58:00.000Z', state: 'running', projectId: T, schemaRaisedAt: '2026-11-30T09:00:00.000Z', settleFrom: '2026-11-30T09:59:00.000Z', beatAt: '2026-11-30T09:59:00.000Z', doneAt: null },
    },
  });
  const r = rig({ db });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.deepEqual(r.sleeps, [30_000], '90 s from 09:59:00, at 10:00:00');
  assert.equal(settingsOf(r.db).projectMove.settleFrom, '2026-11-30T09:59:00.000Z', 'kept');
});

test('M2: a new doc created by another writer after the read is left as it is (create precondition); the old one then goes', async () => {
  let once = true;
  const r = rig({
    beforeApply: (ops, db) => {
      if (once && ops.some((o) => o.op === 'create' && o.path === `workUnits/${T}~KAR-1`)) {
        once = false;
        db.docs.set(`workUnits/${T}~KAR-1`, { uid: `${T}~KAR-1`, projectId: T, unitId: 'KAR-1', title: 'one (written by a new-code daemon)' });
      }
    },
  });
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.match(text(r), /workUnits: 1 written, 2 already there \(1 created by another writer since read: left as it is\), 3 old doc\(s\) deleted/);
  assert.equal(r.db.docs.get(`workUnits/${T}~KAR-1`)?.title, 'one (written by a new-code daemon)');
  assert.equal(r.db.docs.has('workUnits/KAR-1'), false);
});

test('M2: a backup-index doc changed between the relink\'s read and its write keeps the move open; the next run links it', async () => {
  let once = true;
  const r = rig({
    beforeApply: (ops, db) => {
      if (once && ops.some((o) => o.op === 'update' && o.path === `backupUnits/${T}~KAR-1`)) {
        once = false;
        db.docs.set(`backupUnits/${T}~KAR-1`, { ...db.docs.get(`backupUnits/${T}~KAR-1`), note: 'a late write' });
      }
    },
  });
  assert.equal(await migrateProjects(GO, r.deps), 1, text(r));
  assert.match(text(r), /backupUnits: 1 doc\(s\) changed since read: their links are looked at again by the next run/);
  assert.match(text(r), /Not done: 1 row\(s\) changed/);
  const bu = () => r.db.docs.get(`backupUnits/${T}~KAR-1`) as Doc;
  assert.equal((bu().workflow as Doc).object, 'gs://b/keel-board/KAR-1/workflow.tar.zst', 'not written over the late write');
  assert.equal(settingsOf(r.db).projectMove.state, 'running');
  const again = rig({ db: r.db, objects: r.bucket.objects });
  assert.equal(await migrateProjects(GO, again.deps), 0, text(again));
  assert.equal((bu().workflow as Doc).object, `gs://b/${P}KAR-1/workflow.tar.zst`);
  assert.equal(bu().note, 'a late write', 'the late write is kept');
  assert.equal(settingsOf(r.db).projectMove.state, 'done');
});

test('M2 docDbMoveStore: create only while absent; replace and a guarded update only while unchanged', async () => {
  const db = new MemoryDocDb({ 'workUnits/A': { t: 'a' }, 'workUnits/B': { t: 'b', extra: 1 }, 'workUnits/C': { t: 'c' } });
  const s = docDbMoveStore(db, 'mem');
  const rows = new Map((await s.list('workUnits')).map((r) => [r.id, r]));
  const g = (id: string) => ({ version: rows.get(id)!.version!, ref: rows.get(id)!.ref });
  db.docs.set('workUnits/C', { t: 'c (late)' });
  const res = await s.apply([
    { op: 'create', path: 'workUnits/A', data: { t: 'not this' } },
    { op: 'create', path: 'workUnits/N', data: { t: 'new' } },
    { op: 'replace', path: 'workUnits/B', data: { t: 'b2' }, guard: g('B') },
    { op: 'replace', path: 'workUnits/C', data: { t: 'not this' }, guard: g('C') },
    { op: 'update', path: 'workUnits/C', data: { x: 1 }, guard: g('C') },
    { op: 'update', path: 'workUnits/A', data: { x: 1 }, guard: g('A') },
  ], NO_FENCE);
  assert.deepEqual(res.skipped, ['workUnits/A', 'workUnits/C', 'workUnits/C']);
  assert.deepEqual(db.docs.get('workUnits/A'), { t: 'a', x: 1 });
  assert.deepEqual(db.docs.get('workUnits/N'), { t: 'new' });
  assert.deepEqual(db.docs.get('workUnits/B'), { t: 'b2' }, 'a replace is the whole doc');
  assert.deepEqual(db.docs.get('workUnits/C'), { t: 'c (late)' });
});

test('M2 firestoreMoveStore: create only while absent, replace and a guarded update at the read updateTime; each skipped, never written over', async () => {
  const fs = new FakeFs({ 'meta/settings': { schemaVersion: 2 }, 'workUnits/A': { t: 'a' }, 'workUnits/B': { t: 'b', extra: 1 }, 'workUnits/C': { t: 'c' } });
  const s = firestoreMoveStore(new MemoryDocDb({}), fs, 'fake');
  const rows = new Map((await s.list('workUnits')).map((r) => [r.id, r]));
  const g = (id: string) => ({ version: rows.get(id)!.version!, ref: rows.get(id)!.ref });
  fs.touch('workUnits/C', { t: 'c (late)' });
  const commits = fs.commits;
  const res = await s.apply(
    [
      { op: 'create', path: 'workUnits/A', data: { t: 'not this' } },
      { op: 'create', path: 'workUnits/N', data: { t: 'new' } },
      { op: 'replace', path: 'workUnits/B', data: { t: 'b2' }, guard: g('B') },
      { op: 'replace', path: 'workUnits/C', data: { t: 'not this' }, guard: g('C') },
      { op: 'update', path: 'workUnits/A', data: { x: 1 }, guard: g('A') },
    ],
    NO_FENCE,
  );
  assert.deepEqual(res.skipped, ['workUnits/A', 'workUnits/C']);
  assert.equal(fs.commits, commits + 1, 'one transaction');
  assert.deepEqual(fs.docs.get('workUnits/A')?.data, { t: 'a', x: 1 });
  assert.deepEqual(fs.docs.get('workUnits/N')?.data, { t: 'new' });
  assert.deepEqual(fs.docs.get('workUnits/B')?.data, { t: 'b2' }, 'a replace is the whole doc: the fields the new doc lacks are gone');
  assert.deepEqual(fs.docs.get('workUnits/C')?.data, { t: 'c (late)' });
  // the guarded update of A held at its read time; A has changed since (that update): another one is skipped
  assert.deepEqual((await s.apply([{ op: 'update', path: 'workUnits/A', data: { y: 1 }, guard: g('A') }], NO_FENCE)).skipped, ['workUnits/A']);
});

test('M2 PocketBase: create only while absent; replace and a guarded update compare the record hash first', async () => {
  const pb = new FakePb({ work_units: [{ key: 'A', projectKey: T, data: { t: 'a' } }, { key: 'C', projectKey: T, data: { t: 'c' } }], backup_units: [{ uid: `${T}~K`, projectKey: T, data: { uid: `${T}~K`, t: 'k' } }] });
  const s = pocketbaseMoveStore(pb, LOCK);
  const rows = new Map([...(await s.list('workUnits')), ...(await s.list('backupUnits'))].map((r) => [r.id, r]));
  const g = (id: string) => ({ version: rows.get(id)!.version!, ref: rows.get(id)!.ref });
  pb.tables.get('work_units')!.find((r) => r.key === 'C')!.data = { t: 'c (late)' };
  const res = await s.apply([
    { op: 'create', path: 'workUnits/A', data: { t: 'not this', projectId: T } },
    { op: 'create', path: 'workUnits/N', data: { t: 'new', projectId: T } },
    { op: 'replace', path: 'workUnits/C', data: { t: 'not this', projectId: T }, guard: g('C') },
    { op: 'replace', path: 'workUnits/A', data: { t: 'a2', projectId: T }, guard: g('A') },
    { op: 'update', path: `backupUnits/${T}~K`, data: { linked: true }, guard: g(`${T}~K`) },
  ], NO_FENCE);
  assert.deepEqual(res.skipped, ['workUnits/A', 'workUnits/C']);
  const wu = (k: string) => pb.tables.get('work_units')!.find((r) => r.key === k)!;
  assert.deepEqual(wu('A').data, { t: 'a2', projectId: T });
  assert.deepEqual(wu('N').data, { t: 'new', projectId: T });
  assert.deepEqual(wu('C').data, { t: 'c (late)' });
  assert.deepEqual(pb.tables.get('backup_units')![0].data, { uid: `${T}~K`, t: 'k', linked: true });
  assert.deepEqual((await s.apply([{ op: 'update', path: `backupUnits/${T}~K`, data: { again: true }, guard: g(`${T}~K`) }], NO_FENCE)).skipped, [`backupUnits/${T}~K`], 'changed since read');
});

// ── round 25 L2: a folder named like a project that holds old-layout unit files ──

test('L2: objectKind tells the old layout\'s shape first: unit files right under a project-named folder are reported, never moved', () => {
  const known = new Set([T, 'other-proj']);
  assert.deepEqual(objectKind(GCS, `${P}manifest.json`, T, known), { kind: 'mixed' });
  assert.deepEqual(objectKind(GCS, `${P}transcript/s1.jsonl.zst`, T, known), { kind: 'mixed' });
  assert.deepEqual(objectKind(GCS, 'keel-board/other-proj/workflow.tar.zst', T, known), { kind: 'mixed' });
  assert.deepEqual(objectKind(GCS, `${P}KAR-1/manifest.json`, T, known), { kind: 'ours' }, 'the new layout');
  assert.deepEqual(objectKind(GCS, 'keel-board/other-proj/KAR-1/manifest.json', T, known), { kind: 'ours' });
  assert.equal(movedObjectName(GCS, `${P}manifest.json`, T, known), null);
});

test('L2: a move with a unit folder named like the project: the folder is listed for a person, the rest moves, and a re-run has nothing left', async () => {
  const violations: string[] = [];
  const r = rig({ violations });
  r.bucket.put(`${P}manifest.json`, obj(12));
  r.bucket.put(`${P}transcript/s9.jsonl.zst`, obj(13));
  const before = { m: r.bucket.objects.get(`${P}manifest.json`), t: r.bucket.objects.get(`${P}transcript/s9.jsonl.zst`) };
  assert.equal(await migrateProjects(GO, r.deps), 0, text(r));
  assert.deepEqual(violations, []);
  assert.match(text(r), /bucket +2 unit file\(s\) directly under a folder named like a project .*never moved/);
  assert.match(text(r), new RegExp(`bucket: 2 unit file\\(s\\) directly under a folder named like a project: never moved`));
  assert.deepEqual(r.bucket.objects.get(`${P}manifest.json`), before.m);
  assert.deepEqual(r.bucket.objects.get(`${P}transcript/s9.jsonl.zst`), before.t);
  assert.equal(settingsOf(r.db).projectMove.state, 'done');
  const c = await countV1(r.deps.store, r.bucket);
  assert.equal(c.mixed, 2);
  assert.equal(c.bucketLeft, 0);
  const again = rig({ db: r.db, objects: r.bucket.objects });
  assert.equal(await migrateProjects(GO, again.deps), 0);
  assert.match(text(again), /Already moved/);
  assert.deepEqual(again.calls, []);
});

// ── round 25 L3: twin rows ──────────────────────────────────────────────────

test('L3 PocketBase: old rows sharing one id are reported, none moved, not "left to move": a re-run does not claim again', async () => {
  const seedTables = pbSeed();
  const HASH2 = 'f0e1d2c3b4a59687';
  seedTables.backup_units.push({ uid: 'KAR-1', projectKey: HASH2, data: { uid: 'KAR-1', identifier: 'KAR-1', sessions: {}, note: 'the other key' } });
  const pb = new FakePb(seedTables);
  const said: string[] = [];
  assert.equal(await migrateProjects(GO, pbDeps(pb, said)), 0, said.join('\n'));
  const t = said.join('\n');
  assert.match(t, /backupUnits +rename 0; already new: 0/);
  assert.match(t, /backupUnits +2 old row\(s\) share an id with another old row .*none of them is moved/);
  assert.match(t, /2 old row\(s\) share an id with another old row .*none of them moved; look at them by hand:\n {4}backupUnits\/KAR-1/);
  assert.deepEqual((pb.tables.get('backup_units') ?? []).map((r) => [r.uid, r.projectKey]).sort(), [['KAR-1', HASH], ['KAR-1', HASH2]], 'both kept as they were');
  const c = await countV1(pocketbaseMoveStore(pb, LOCK));
  assert.equal(c.total, 0, 'twins are not rows to move');
  assert.equal(c.twins, 2);
  const again: string[] = [];
  const writes = pb.writes;
  assert.equal(await migrateProjects(GO, pbDeps(pb, again)), 0);
  assert.match(again.join('\n'), /Already moved/);
  assert.equal(pb.writes, writes, 'no claim, nothing written');
});

// ── round 26 M2: fencing (every write holds only while the claim is this run's at its commit) ──

test('M2: a take-over between an object\'s copy and its delete: the original is not deleted, the move stops', async () => {
  let once = true;
  const r: Rig = rig({
    hooks: {
      afterCopy: () => {
        if (!once) return;
        once = false;
        const s = settingsOf(r.db);
        r.db.docs.set('meta/settings', { ...s, projectMove: { ...s.projectMove, by: 'mac-b', run: 'run-b' } });
      },
    },
  });
  assert.equal(await migrateProjects(GO, r.deps), 1);
  assert.match(text(r), /This move was taken over by B · Mac B \(mac-b\); stopping/);
  assert.deepEqual(r.calls.filter((c) => c.startsWith('remove')), [], 'no delete after the take-over');
  const copied = r.calls.filter((c) => c.startsWith('copy')).map((c) => c.slice('copy '.length));
  assert.equal(copied.length, 1, 'and no further copy');
  assert.ok(r.bucket.objects.has(copied[0]), 'the original stays');
});

test('M2 self-fence: no beat lands for SELF_FENCE_MS (this Mac\'s clock): the batch in flight is refused, the move stops; a re-run finishes it', async () => {
  let clock = NOW;
  let step = 0;
  const r: Rig = rig({
    over: { now: () => clock },
    beforeApply: () => {
      if (step++ === 0) clock = later(SELF_FENCE_MS); // e.g. the laptop slept
    },
  });
  assert.equal(await migrateProjects(GO, r.deps), 1);
  assert.match(text(r), /lost contact with the database \(no beat has landed for 120 s\); stopping before the next write\. Run the command again\./);
  assert.equal(r.db.docs.has(`workUnits/${T}~KAR-1`), false, 'the batch in flight was refused at its commit');
  assert.equal(settingsOf(r.db).projectMove.state, 'running');
  const again = rig({ db: r.db, objects: r.bucket.objects, over: { now: () => clock } });
  assert.equal(await migrateProjects(GO, again.deps), 0, text(again));
  assert.equal(settingsOf(again.db).projectMove.state, 'done');
});

test('M2 self-fence: beats that land keep the move going; failed beats are said and count toward it', async () => {
  let clock = NOW;
  let failBeats = false;
  let step = 0;
  const r: Rig = rig({
    over: { now: () => clock },
    beforeApply: async () => {
      step++;
      if (step === 1) {
        clock = later(90_000);
        await r.beat(); // lands: the self-fence counts from here
      } else if (step === 2) {
        failBeats = true;
        clock = later(150_000);
        await r.beat();
      } else if (step === 3) {
        clock = later(90_000 + SELF_FENCE_MS);
        await r.beat();
      }
    },
  });
  const store = r.deps.store;
  r.deps.store = { ...store, transactSettings: async (fn) => (failBeats ? Promise.reject(new Error('UNAVAILABLE')) : store.transactSettings(fn)) };
  assert.equal(await migrateProjects(GO, r.deps), 1);
  assert.equal(settingsOf(r.db).projectMove.beat, 2);
  assert.equal(settingsOf(r.db).projectMove.beatAt, later(90_000).toISOString());
  assert.match(text(r), /\(a beat failed: UNAVAILABLE; 1 in a row, the last one landed 60 s ago; this run stops before its next write once that is 120 s\)/);
  assert.match(text(r), /\(a beat failed: UNAVAILABLE; 2 in a row, the last one landed 120 s ago/);
  assert.match(text(r), /lost contact with the database \(no beat has landed for 120 s\)/);
  assert.ok(r.db.docs.has(`workUnits/${T}~KAR-1`), 'batches while the last beat was fresh landed');
  assert.equal(r.db.docs.has(`backupUnits/${T}~KAR-1`), false, 'the third batch did not');
});

const CLAIM = { by: 'mac-a', run: 'run-1', state: 'running', projectId: T, startedAt: 'x' };
const claimFence: Fence = (cur) => {
  const l = claimLost(cur, 'mac-a', 'run-1', T);
  if (l) throw new FenceError(l.why);
};

test('M2 firestoreMoveStore: each batch is one transaction that reads the claim; a take-over before its commit and the batch never lands', async () => {
  const fs = new FakeFs({ 'meta/settings': { schemaVersion: 2, projectMove: CLAIM }, 'sessions/a': { x: 1 } });
  const s = firestoreMoveStore(new MemoryDocDb({}), fs, 'fake');
  await s.apply([{ op: 'update', path: 'sessions/a', data: { projectId: T } }], claimFence);
  assert.equal(fs.docs.get('sessions/a')?.data.projectId, T, 'the claim holds: written');
  // the take-over lands between the transaction's reads and its commit: Firestore runs it again, the fence refuses
  fs.beforeCommit = () => {
    fs.beforeCommit = null;
    fs.touch('meta/settings', { schemaVersion: 2, projectMove: { ...CLAIM, by: 'mac-b', run: 'run-b' } });
  };
  const attempts = fs.attempts;
  await assert.rejects(
    s.apply(
      [
        { op: 'create', path: 'workUnits/N', data: { t: 'n' } },
        { op: 'update', path: 'sessions/a', data: { y: 1 } },
      ],
      claimFence,
    ),
    /taken over by mac-b/,
  );
  assert.equal(fs.attempts, attempts + 2, 'the first commit was refused (the claim it read changed); the second read the take-over');
  assert.equal(fs.docs.has('workUnits/N'), false);
  assert.equal('y' in fs.docs.get('sessions/a')!.data, false);
  // the project create too
  const doc = { uid: T, name: 'karmasuite', colour: '#3b82f6', remotes: [], createdAt: 'x', createdBy: 'mac-a' };
  await assert.rejects(s.createProject(doc, claimFence), /taken over by mac-b/);
  assert.equal(fs.docs.has(`projects/${T}`), false);
  fs.touch('meta/settings', { schemaVersion: 2, projectMove: CLAIM });
  assert.equal(await s.createProject(doc, claimFence), true);
  assert.equal(await s.createProject({ ...doc, name: 'other' }, claimFence), false);
  assert.equal(fs.docs.get(`projects/${T}`)?.data.name, 'karmasuite');
});

test('M2 PocketBase: each write is fenced under the lock, op by op: after a take-over mid-batch no later op lands', async () => {
  const pb = new FakePb(pbSeed());
  let n = 0;
  pb.beforeWrite = (what, p) => {
    if (!what.startsWith('create work_units') || n++ > 0) return;
    const m = p.tables.get('meta')![0];
    const data = m.data as Doc;
    m.data = { ...data, projectMove: { ...(data.projectMove as Doc), by: 'mac-b', run: 'run-b' } };
  };
  const said: string[] = [];
  assert.equal(await migrateProjects(GO, pbDeps(pb, said)), 1, said.join('\n'));
  assert.match(said.join('\n'), /This move was taken over by mac-b \(mac-b\); stopping/);
  const keys = (pb.tables.get('work_units') ?? []).map((r) => String(r.key)).sort();
  assert.deepEqual(keys, [`${T}~KAR-1`, 'KAR-1', 'KAR-2'].sort(), 'the op already past its fence landed; the next one did not');
});

test('M5 PocketBase: the move\'s meta/settings read-modify-writes and its row writes wait for the meta-settings lock', async () => {
  const pb = new FakePb(pbSeed());
  const s = pocketbaseMoveStore(pb, LOCK);
  let release!: () => void;
  const held = withFileLock(LOCK, () => new Promise<void>((res) => (release = res))); // the board or the daemon holds it
  await new Promise((res) => setTimeout(res, 20));
  let landed = 0;
  const claim = s.transactSettings(() => ({ schemaVersion: 2 })).then(() => landed++);
  const row = s.apply([{ op: 'create', path: 'workUnits/N', data: { t: 'n', projectId: T } }], NO_FENCE).then(() => landed++);
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(landed, 0, 'both wait while the lock is held');
  assert.equal((pb.tables.get('meta')![0].data as Doc).schemaVersion, 1);
  assert.equal(pb.writes, 0);
  release();
  await held;
  await Promise.all([claim, row]);
  assert.equal((pb.tables.get('meta')![0].data as Doc).schemaVersion, 2);
  assert.ok((pb.tables.get('work_units') ?? []).some((r) => r.key === 'N'));
});

// ── round 26 M4: a re-run after done ────────────────────────────────────────

test('M4: an old doc written again after done, its copy unchanged: the next run copies it again, then deletes it; backup links follow', async () => {
  const first = rig();
  assert.equal(await migrateProjects(GO, first.deps), 0);
  // an old Mac writes the old-format docs again (late), with an upload of its own
  first.db.docs.set('workUnits/KAR-1', { unitId: 'KAR-1', title: 'one (late)', deviceId: 'mac-a' });
  first.db.docs.set('backupUnits/KAR-1', {
    uid: 'KAR-1',
    identifier: 'KAR-1',
    sessions: {
      's1.jsonl': { size: 1, mtimeMs: 1, object: 'gs://b/keel-board/KAR-1/transcript/s1.jsonl.zst', uploadedAt: 'x' },
      's2.jsonl': { size: 2, mtimeMs: 2, object: 'gs://b/keel-board/KAR-1/transcript/s2.jsonl.zst', uploadedAt: 'y' },
    },
    workflow: { object: 'gs://b/keel-board/KAR-1/workflow.tar.zst', size: 50, uploadedAt: 'x' },
    timeLog: null,
  });
  first.bucket.put('keel-board/KAR-1/transcript/s2.jsonl.zst', obj(200));
  const second = rig({ db: first.db, objects: first.bucket.objects, over: { now: () => later(60 * MIN) } });
  assert.equal(await migrateProjects(REPORT, second.deps), 0);
  assert.match(text(second), /workUnits +rename 1 \(1 changed since the move copied them: copied again\)/);
  assert.match(text(second), /backupUnits +rename 1 \(1 changed since the move copied them: copied again\)/, 'the relink renewed the copy\'s hash: still the move\'s copy');
  second.said.length = 0;
  assert.equal(await migrateProjects(GO, second.deps), 0, text(second));
  assert.match(text(second), /workUnits: 1 written \(1 copied again: the old doc had changed\), 0 already there, 1 old doc\(s\) deleted/);
  assert.equal(second.db.docs.get(`workUnits/${T}~KAR-1`)?.title, 'one (late)');
  assert.equal(second.db.docs.has('workUnits/KAR-1'), false);
  const bu = second.db.docs.get(`backupUnits/${T}~KAR-1`) as Doc;
  const sessions = bu.sessions as Record<string, Doc>;
  assert.equal(sessions['s2.jsonl'].object, `gs://b/${P}KAR-1/transcript/s2.jsonl.zst`, 'the late entry kept, and its link follows its object');
  assert.equal(sessions['s1.jsonl'].object, `gs://b/${P}KAR-1/transcript/s1.jsonl.zst`);
  assert.equal((bu.movedFrom as Doc).copy, copyVersion(bu));
  assert.equal(second.db.docs.has('backupUnits/KAR-1'), false);
  assert.equal(settingsOf(second.db).projectMove.state, 'done');
});

test('M4: an old doc written again after done whose copy changed too: both kept, listed and counted, never deleted; the move is done', async () => {
  const first = rig();
  assert.equal(await migrateProjects(GO, first.deps), 0);
  const edited = { ...(first.db.docs.get(`workUnits/${T}~KAR-1`) as Doc), title: 'one (edited on new code)' };
  first.db.docs.set(`workUnits/${T}~KAR-1`, edited);
  const late = { unitId: 'KAR-1', title: 'one (late)', deviceId: 'mac-a' };
  first.db.docs.set('workUnits/KAR-1', late);
  first.db.docs.set('reminders/r9', { uid: 'r9', kind: 'custom', projectId: HASH }); // something else to move: the run goes on
  const second = rig({ db: first.db, objects: first.bucket.objects, over: { now: () => later(60 * MIN) } });
  assert.equal(await migrateProjects(GO, second.deps), 0, text(second));
  assert.match(text(second), /workUnits +rename 0; already new: 3/);
  assert.match(text(second), /workUnits +1 old row\(s\) changed since the move copied them, and so did the copy: both are kept; look at them by hand:\n {4}workUnits\/KAR-1/);
  assert.match(text(second), / {2}1 old row\(s\) changed since the move copied them, and so did the copy: both kept; look at them by hand:\n {4}workUnits\/KAR-1/);
  assert.deepEqual(second.db.docs.get('workUnits/KAR-1'), late, 'never deleted');
  assert.deepEqual(second.db.docs.get(`workUnits/${T}~KAR-1`), edited, 'never overwritten');
  assert.equal(settingsOf(second.db).projectMove.state, 'done');
  const c = await countV1(second.deps.store, second.bucket);
  assert.equal(c.rowConflicts, 1);
  assert.equal(c.total, 0, 'not a row left to move: a re-run does not claim again');
  const third = rig({ db: second.db, objects: second.bucket.objects });
  assert.equal(await migrateProjects(GO, third.deps), 0);
  assert.match(text(third), /Already moved/);
  assert.deepEqual(third.calls, []);
});

test('M4 renameCase: create, delete, recopy, conflict', () => {
  const old: Row = { id: 'K', data: { t: 'late' }, version: 'v2' };
  const copy = (data: Doc, version: string): Row => {
    const d = { ...data };
    return { id: `${T}~K`, data: { ...d, movedFrom: { move: 'm', version, copy: copyVersion(d) } } };
  };
  assert.equal(renameCase(old, undefined), 'create');
  assert.equal(renameCase(old, { id: `${T}~K`, data: { t: 'new code' } }), 'delete', 'a doc the move did not write: section 4');
  assert.equal(renameCase(old, copy({ t: 'x' }, 'v2')), 'delete', 'the copy of this very version');
  assert.equal(renameCase(old, copy({ t: 'x' }, 'v1')), 'recopy');
  const changed = copy({ t: 'x' }, 'v1');
  changed.data.t = 'edited';
  assert.equal(renameCase(old, changed), 'conflict');
  assert.equal(renameCase(old, { id: `${T}~K`, data: { t: 'x', movedFrom: { move: 'm', version: 'v1' } } }), 'conflict', 'a copy without a hash cannot be told unchanged');
});

// ── round 26 L4: a key with a dot ───────────────────────────────────────────

test('L4 firestoreMoveStore: a key with a dot is one top-level field, in a replace and in an update', async () => {
  const fs = new FakeFs({ 'meta/settings': {}, 'backupUnits/X': { uid: 'X', old: true } });
  const s = firestoreMoveStore(new MemoryDocDb({}), fs, 'fake');
  const [row] = await s.list('backupUnits');
  const whole = { uid: 'X', 'a.b': 1, sessions: { 's1.jsonl': { object: 'o' } } };
  assert.deepEqual((await s.apply([{ op: 'replace', path: 'backupUnits/X', data: whole, guard: { version: row.version!, ref: row.ref } }], NO_FENCE)).skipped, []);
  assert.deepEqual(fs.docs.get('backupUnits/X')?.data, whole, 'the whole doc, the dotted key as it is');
  await s.apply([{ op: 'update', path: 'backupUnits/X', data: { 'c.d': 2, sessions: { 's2.jsonl': { object: 'p' } } } }], NO_FENCE);
  const d = fs.docs.get('backupUnits/X')!.data;
  assert.equal(d['c.d'], 2);
  assert.equal('c' in d, false, 'not read as the path c → d');
  assert.deepEqual(d.sessions, { 's2.jsonl': { object: 'p' } }, 'a top-level field replaced whole');
  assert.equal(d['a.b'], 1);
});

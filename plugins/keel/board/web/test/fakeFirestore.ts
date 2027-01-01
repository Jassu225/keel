// test/fakeFirestore.ts — an in-memory Firestore put behind firebase-admin's own client
// (its prototype's collection / doc / runTransaction), so the shipped code runs against it.
// Transactions are serializable as the real ones: what one read is checked at its commit,
// a query's whole result included, and it runs again when that changed meanwhile.
// Also used by the daemon's provider test (src/lib/db/desk-claim.spec.ts).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Data = Record<string, unknown>;

const isMap = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v);
const mergeDeep = (a: Data, b: Data): Data => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isMap(v) && isMap(out[k]) ? mergeDeep(out[k] as Data, v) : v;
  return out;
};

/** The board on a Mac's own store, in this data folder (as the daemon leaves it at its first start). */
export function localBoard(dir: string): void {
  Object.assign(process.env, { KEEL_BOARD_DATA: dir, DB_PROVIDER: 'local', KEEL_TRY: '' });
  mkdirSync(join(dir, 'store'), { recursive: true });
  writeFileSync(join(dir, 'store', 'project-id'), 'demo-test\n');
}
type Filter = [string, string, unknown];

export class FakeFirestore {
  docs = new Map<string, Data>();
  /** Listeners attached over time, by path: what Firestore would bill a full read for. */
  attached: string[] = [];
  live = new Set<() => void>();
  retries = 0;
  gets = 0;

  set(path: string, data: Data): void {
    this.docs.set(path, structuredClone(data));
    for (const l of [...this.live]) l();
  }
  delete(path: string): void {
    this.docs.delete(path);
    for (const l of [...this.live]) l();
  }

  private snap = (path: string) => {
    const d = this.docs.get(path);
    return { id: path.split('/').pop()!, exists: !!d, data: () => (d ? structuredClone(d) : undefined) };
  };

  doc = (path: string) => {
    const ref = {
      path,
      firestore: this,
      get: async () => (this.gets++, this.snap(path)),
      read: () => this.snap(path),
      create: async (d: Data) => {
        if (this.docs.has(path)) throw Object.assign(new Error('exists'), { code: 6 });
        this.set(path, d);
      },
      set: async (d: Data, o?: { merge?: boolean }) => this.set(path, o?.merge ? mergeDeep(this.docs.get(path) ?? {}, d) : d),
      delete: async () => this.delete(path),
      onSnapshot: (next: (s: unknown) => void) => this.listen(path, () => this.snap(path), next),
    };
    return ref;
  };

  collection = (name: string) => this.query(name, []);

  private query(name: string, filters: Filter[], order?: string, max?: number): Record<string, unknown> {
    const read = () => {
      let docs = [...this.docs.keys()].filter((p) => p.startsWith(`${name}/`)).map(this.snap);
      for (const [f, op, v] of filters) docs = docs.filter((d) => (op === '==' ? d.data()![f] === v : String(d.data()![f] ?? '') >= String(v) && d.data()![f] != null));
      if (order) docs.sort((a, b) => String(b.data()![order]).localeCompare(String(a.data()![order])));
      return { docs: max ? docs.slice(0, max) : docs };
    };
    return {
      firestore: this,
      doc: (id: string) => this.doc(`${name}/${id}`),
      where: (f: string, op: string, v: unknown) => this.query(name, [...filters, [f, op, v]], order, max),
      orderBy: (f: string) => this.query(name, filters, f, max),
      limit: (n: number) => this.query(name, filters, order, n),
      get: async () => (this.gets++, read()),
      read,
      onSnapshot: (next: (s: unknown) => void) => {
        let before = new Map<string, string>();
        return this.listen(name, () => {
          const s = read();
          const now = new Map(s.docs.map((d) => [d.id, JSON.stringify(d.data())]));
          const old = before;
          before = now;
          const changes = [
            ...s.docs.filter((d) => old.get(d.id) !== now.get(d.id)).map((doc) => ({ type: old.has(doc.id) ? 'modified' : 'added', doc })),
            ...[...old].filter(([id]) => !now.has(id)).map(([id, text]) => ({ type: 'removed', doc: { id, data: () => JSON.parse(text) } })),
          ];
          return { ...s, docChanges: () => changes };
        }, next);
      },
    };
  }

  private listen(path: string, read: () => unknown, next: (s: unknown) => void): () => void {
    this.attached.push(path);
    const fire = (): void => next(read());
    this.live.add(fire);
    setImmediate(() => this.live.has(fire) && fire());
    return () => void this.live.delete(fire);
  }

  runTransaction = async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
    type Ref = { path: string; read: () => unknown };
    const text = (s: unknown): string => JSON.stringify('docs' in (s as object) ? (s as { docs: { id: string; data(): Data }[] }).docs.map((d) => [d.id, d.data()]) : (s as { data(): Data }).data() ?? null);
    for (;;) {
      const reads: [Ref, string][] = [];
      const writes: [string, Data][] = [];
      const out = await fn({
        get: async (ref: Ref) => {
          await new Promise((r) => setImmediate(r));
          const s = ref.read();
          reads.push([ref, text(s)]);
          return s;
        },
        update: (ref: Ref, d: Data) => void writes.push([ref.path, d]),
      });
      await new Promise((r) => setImmediate(r));
      if (reads.some(([ref, was]) => text(ref.read()) !== was)) {
        this.retries++;
        continue;
      }
      for (const [p, d] of writes) this.set(p, { ...this.docs.get(p), ...d });
      return out;
    }
  };

  /** Put this store behind every firebase-admin client of the process. */
  install(proto: object): void {
    Object.assign(proto, { collection: this.collection, doc: this.doc, runTransaction: this.runTransaction });
  }
}

// lib/db/write-plan.ts — what a StoreOp becomes as Firestore writes (providers/firestore.ts applies
// them to a batch or a transaction), kept free of firebase-admin so it is tested on its own.
//
//   delete                       one delete
//   set                          one whole-doc set
//   merge, no `replace`          one `set(data, {merge: true})` (deep)
//   merge with `replace` names   the deep part (when there is one), then one set whose `mergeFields`
//                                name each replaced field (a top-level name, or a path `a.b.c`: lib/db/merge.ts),
//                                written whole, `del()` for one that `data` has no value for.
import { replacePath, withoutPath } from './merge.js';
import type { StoreOp } from './outbox.js';

type Doc = Record<string, unknown>;

export type PlannedWrite = { kind: 'delete' } | { kind: 'set'; data: Doc; merge?: true; mergeFields?: string[][] };

const isMap = (v: unknown): v is Doc => typeof v === 'object' && v !== null && !Array.isArray(v);

const valueAt = (data: Doc, path: string[]): unknown => {
  let cur: unknown = data;
  for (const k of path) {
    if (!isMap(cur)) return undefined;
    cur = cur[k];
  }
  return cur;
};

/** Put `value` at `path` in `doc`, making maps on the way (no cloning: `value` may be a Firestore sentinel). */
function put(doc: Doc, path: string[], value: unknown): void {
  const [head, ...rest] = path;
  if (rest.length === 0) {
    doc[head] = value;
    return;
  }
  if (!isMap(doc[head])) doc[head] = {};
  put(doc[head] as Doc, rest, value);
}

/** `op` (its `data` already stamped) as writes. `del` makes the "remove this field" value. */
export function planOp(op: StoreOp, data: Doc, del: () => unknown): PlannedWrite[] {
  if (op.op === 'delete') return [{ kind: 'delete' }];
  if (op.op === 'set') return [{ kind: 'set', data }];
  const replace = op.replace ?? [];
  if (!replace.length) return [{ kind: 'set', data, merge: true }];
  const top = replace.filter((r) => !replacePath(r));
  const paths = replace.map(replacePath).filter((p): p is string[] => !!p);
  let rest: Doc = data;
  for (const p of paths) rest = withoutPath(rest, p);
  const deep: Doc = {};
  for (const [k, v] of Object.entries(rest)) if (!top.includes(k)) deep[k] = v;
  const whole: Doc = {};
  for (const k of top) whole[k] = data[k] !== undefined ? data[k] : del();
  for (const p of paths) put(whole, p, valueAt(data, p) !== undefined ? valueAt(data, p) : del());
  const out: PlannedWrite[] = [];
  if (Object.keys(deep).length) out.push({ kind: 'set', data: deep, merge: true });
  out.push({ kind: 'set', data: whole, mergeFields: [...top.map((k) => [k]), ...paths] });
  return out;
}

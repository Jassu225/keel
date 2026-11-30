// lib/db/merge.ts — what a `merge` write does to a document, the same for every
// store: Firestore's `set(data, {merge: true})` (providers/firestore.ts does it
// natively), the in-memory DocDb (docdb.ts), PocketBase's read-modify-write
// (providers/pocketbase.ts) and the outbox's folding of queued writes (outbox.ts).
//
//   - Deep: a non-empty map in `data` is merged key by key into the stored map
//     (a stored value that is not a map is replaced by it); anything else (a
//     value, an array, null, an empty map) replaces what is stored there.
//   - `replace` (top-level field names): each is written whole, never merged:
//     its value in `data` replaces the stored one, and a name missing from
//     `data` deletes that field. The way to drop keys from a map field
//     (devices/{id}.projects) or a retired field (projectPath).
export type Doc = Record<string, unknown>;

/** A merge write's parts (StoreOp with op 'merge'). */
export interface MergePatch {
  data?: Doc;
  replace?: string[];
}

const isMap = (v: unknown): v is Doc => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A map that deep-merges (an empty map is a value: it replaces). */
const isNode = (v: unknown): v is Doc => isMap(v) && Object.keys(v).length > 0;

const copy = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

/** `patch` merged deep into `base` (neither is changed). Undefined fields are left out. */
export function deepMerge(base: Doc | undefined, patch: Doc): Doc {
  const out: Doc = isMap(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isNode(v) ? deepMerge(isMap(out[k]) ? (out[k] as Doc) : undefined, v) : copy(v);
  }
  return out;
}

/** The document after a merge write onto `base` (null/undefined: no doc yet). */
export function applyMerge(base: Doc | null | undefined, patch: MergePatch): Doc {
  const data = patch.data ?? {};
  const replace = patch.replace ?? [];
  const deep: Doc = {};
  for (const [k, v] of Object.entries(data)) if (!replace.includes(k)) deep[k] = v;
  const out = deepMerge(base ?? {}, deep);
  for (const k of replace) {
    if (data[k] !== undefined) out[k] = copy(data[k]);
    else delete out[k];
  }
  return out;
}

/** Two nested deep-merge patches as one, or null when that can't be said as one (a value, then a map merged into it). */
function composeNested(a: Doc, b: Doc): Doc | null {
  const out: Doc = { ...a };
  for (const [k, vb] of Object.entries(b)) {
    if (vb === undefined) continue;
    if (!isNode(vb) || !(k in out)) {
      out[k] = vb;
      continue;
    }
    const va = out[k];
    if (!isNode(va)) return null; // `a` set a value there; merging into it needs a nested replace
    const sub = composeNested(va, vb);
    if (!sub) return null;
    out[k] = sub;
  }
  return out;
}

/**
 * One merge patch doing what `first` then `second` do, or null when no single
 * patch can (the caller then keeps both, in order). Exact: for every stored
 * doc, applyMerge(doc, result) equals applyMerge(applyMerge(doc, first), second).
 */
export function composeMerge(first: MergePatch, second: MergePatch): MergePatch | null {
  const data: Doc = { ...(first.data ?? {}) };
  const replace = new Set(first.replace ?? []);
  const secondData = second.data ?? {};
  const secondReplace = second.replace ?? [];
  for (const k of secondReplace) {
    replace.add(k);
    if (secondData[k] !== undefined) data[k] = secondData[k];
    else delete data[k];
  }
  for (const [k, vb] of Object.entries(secondData)) {
    if (vb === undefined || secondReplace.includes(k)) continue;
    if (!isNode(vb)) {
      data[k] = vb; // a value: replaces whatever `first` left (whole, so `replace` may keep it)
      continue;
    }
    if (replace.has(k)) {
      // `first` wrote this field whole (or deleted it): merge into that value, still whole.
      data[k] = deepMerge(isMap(data[k]) ? (data[k] as Doc) : undefined, vb);
      continue;
    }
    if (!(k in data)) {
      data[k] = vb;
      continue;
    }
    const va = data[k];
    if (!isNode(va)) {
      // `first` set a value here: the result is that value with `vb` merged in, written whole.
      replace.add(k);
      data[k] = deepMerge(isMap(va) ? va : undefined, vb);
      continue;
    }
    const sub = composeNested(va, vb);
    if (!sub) return null;
    data[k] = sub;
  }
  return replace.size ? { data, replace: [...replace] } : { data };
}

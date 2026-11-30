// lib/person-digest.ts — the digest of a device's person-level rows
// (docs/ks-flow-links-spec.md section 35, item 3). The master pulls from a
// linked device whenever that device's digest differs from the one it last
// pulled; no clock is compared. The source computes it over exactly the rows
// it exports, so the master records the digest of what it merged.
import { createHash } from 'node:crypto';

/** One person-level row as the digest sees it: its collection, id and times. */
export interface DigestRow {
  coll: string;
  uid: string;
  updatedAt?: string | null;
  deletedAt?: string | null;
  /** The row's time per field: a field written with a time older than the row's largest still changes the digest. */
  fieldAt?: unknown;
}

/** A row's `fieldAt` as text: its string entries sorted by field ('' when there are none). */
function fieldAtText(f: unknown): string {
  if (!f || typeof f !== 'object') return '';
  return Object.entries(f as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'string')
    .map(([k, v]) => `${k}=${v as string}`)
    .sort()
    .join(',');
}

/** sha256 (hex) of the sorted lines `<coll>/<uid>@<updatedAt>|<deletedAt>|<fieldAt>`; '' for no rows. */
export function personDigest(rows: Iterable<DigestRow>): string {
  const lines: string[] = [];
  for (const r of rows) lines.push(`${r.coll}/${r.uid}@${r.updatedAt ?? ''}|${r.deletedAt ?? ''}|${fieldAtText(r.fieldAt)}`);
  if (lines.length === 0) return '';
  lines.sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

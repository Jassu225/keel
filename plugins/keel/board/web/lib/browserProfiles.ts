// lib/browserProfiles.ts — what `keel project browser --json` prints, checked: this Mac's test profiles, its
// Chromium browsers, and the profile a project's browser tests use (keel's scripts/lib/test-profiles.ts).
// For this Mac's own Settings page; nothing of it goes into the store.
export interface BrowserChoice {
  /** The chosen test profile's name; null: a clean browser. */
  chosen: string | null;
  /** Whether keel-browser is on in the project on this Mac. */
  isOn: boolean;
  profiles: { name: string; browser: string }[];
  browsers: { id: string; app: string }[];
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const rows = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null) : []);

export function parseBrowserChoice(stdout: string): BrowserChoice | null {
  let d: unknown;
  try {
    d = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof d !== 'object' || d === null || !Array.isArray((d as { profiles?: unknown }).profiles)) return null;
  const o = d as Record<string, unknown>;
  return {
    chosen: text(o.chosen) || null,
    isOn: o.isOn === true,
    profiles: rows(o.profiles).map((p) => ({ name: text(p.name), browser: text(p.browser) })).filter((p) => p.name !== ''),
    browsers: rows(o.browsers).map((b) => ({ id: text(b.id), app: text(b.app) })).filter((b) => b.id !== ''),
  };
}

/** The same rule as keel's isProfileName. */
export const isProfileName = (n: string): boolean => /^[a-z0-9][a-z0-9-]{0,29}$/.test(n) && n !== 'none';

/** What the page asks for, as `keel project browser` arguments; null for anything else. */
export function browserArgs(body: unknown, projectId: string): string[] | null {
  const b = (body ?? {}) as { action?: unknown; profile?: unknown; browser?: unknown };
  const base = ['browser', '--project', projectId];
  if (b.action === 'sign-in') return [...base, '--sign-in'];
  if (b.action !== 'choose' || typeof b.profile !== 'string') return null;
  if (b.profile === '') return [...base, 'none'];
  if (!isProfileName(b.profile)) return null;
  if (b.browser === undefined) return [...base, b.profile];
  return typeof b.browser === 'string' && /^[a-z]+$/.test(b.browser) ? [...base, '--browser', b.browser, b.profile] : null;
}

// lib/briefing/sources.ts — what a project's Briefing reads.
//
// Settings → Briefing → "Read from" (`projectSettings[<id>].briefing.sources`)
// picks the sources, among the ones the briefing skill has a step for. A source
// is read only when the project's profile names it too: the `slack` and `grain`
// CLIs refuse a source the profile does not name (keel's source guard).
// Never saved: Slack, as before "Read from" existed.
//
// A copy lives in web/lib/desk.ts (the board does not import the daemon's code).

/** The sources the briefing skill can read, in the order it reads them. */
export const BRIEFING_SOURCES = ['slack', 'grain'] as const;
export type BriefingSource = (typeof BRIEFING_SOURCES)[number];

/** "Read from" when a project never saved it. */
export const DEFAULT_READ_FROM: BriefingSource[] = ['slack'];

/** A saved "Read from" list, cleaned: known sources only, each once, in reading order. Not a list: null (never saved). */
export function parseReadFrom(v: unknown): BriefingSource[] | null {
  if (!Array.isArray(v)) return null;
  return BRIEFING_SOURCES.filter((s) => v.includes(s));
}

/** What a run reads: "Read from" (or the default) that the project's profile also names. */
export function briefingReads(readFrom: readonly string[] | null | undefined, profileSources: readonly string[] | null | undefined): BriefingSource[] {
  const want = readFrom ?? DEFAULT_READ_FROM;
  const named = profileSources ?? [];
  return BRIEFING_SOURCES.filter((s) => want.includes(s) && named.includes(s));
}

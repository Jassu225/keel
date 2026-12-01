// /api/card-refresh — ask the daemon to bring one card up to date now.
//
// POST { uid }   the card's id, `<projectId>~<unitId>` (the daemon refuses a bare unit that two projects share)
//   Appends a `RefreshCard` event to events.jsonl, the file the daemon already
//   tails (it is how the hooks reach it). The daemon runs the per-card form of
//   each clock job — the worktree list, the card's state.yaml, its Linear fields
//   — catches up its session transcripts, and rewrites the card with a new
//   `cardRefreshedAt` (plus `cardRefreshError` if a step failed).
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { defaultDataDir } from '@/lib/tryMode';

export const dynamic = 'force-dynamic';

function dataDir(): string {
  return (
    process.env.KEEL_BOARD_DATA ||
    process.env.CLAUDE_PLUGIN_DATA ||
    defaultDataDir()
  );
}

export async function POST(req: Request): Promise<NextResponse> {
  let body: { uid?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const uid = (body.uid ?? '').trim();
  if (!uid) return NextResponse.json({ error: 'uid is required' }, { status: 400 });
  try {
    const event = { kind: 'RefreshCard', uid, ts: new Date().toISOString() };
    appendFileSync(join(dataDir(), 'events.jsonl'), JSON.stringify(event) + '\n');
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

// /api/desk/slack/names — resolve Slack IDs from mentions to names.
//
// POST { ids: string[] } → { names: { U123: "Alice", C123: "general", … } }
//
// Handles user IDs (`U…`, from <@U…>) via users.info and channel IDs (`C…`, from
// <#C…>) via conversations.info. Cache-first: the id→name map is persisted in the
// DB (the top-level `slack_names` collection in both PocketBase and Firestore, via serverdb). Only cache
// misses hit Slack (needs `users:read` / `channels:read` etc.), and those are
// written back. Text in the DB is never rewritten — substitution is render-time.
// Names are stored bare (no @/# sigil); the client adds the sigil per mention type.
import { NextResponse } from 'next/server';
import { getSlackNames, putSlackNames } from '@/lib/serverdb';
import { fetchName, slackToken } from '@/lib/slackApi';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<NextResponse> {
  const token = slackToken();
  let body: { ids?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const ids = Array.isArray(body.ids)
    ? [
        ...new Set(
          body.ids.filter((x): x is string => typeof x === 'string' && /^[UC][A-Z0-9]+$/.test(x)),
        ),
      ]
    : [];
  if (ids.length === 0) return NextResponse.json({ names: {} });

  let cache: Record<string, string> = {};
  try {
    cache = await getSlackNames();
  } catch {
    /* DB unavailable → treat as empty cache */
  }
  const missing = ids.filter((id) => !(id in cache));

  if (missing.length && token) {
    const resolved = await Promise.all(missing.map((id) => fetchName(token, id)));
    const fresh: Record<string, string> = {};
    missing.forEach((id, i) => {
      if (resolved[i]) fresh[id] = resolved[i] as string;
    });
    if (Object.keys(fresh).length) {
      Object.assign(cache, fresh);
      await putSlackNames(fresh).catch(() => {});
    }
  }

  const names: Record<string, string> = {};
  for (const id of ids) if (cache[id]) names[id] = cache[id];
  return NextResponse.json({ names });
}

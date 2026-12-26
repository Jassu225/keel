// /api/desk/slack — a pasted Slack message permalink becomes a Desk item.
//
// POST { projectId, url, dueAt?|relative? } → { ok, item, added: 'created'|'evidence' } | { error }
//
// Refused unless Briefing applies to the project (Settings → Briefing is on and
// the project's profile names Slack). Slack has no API to LIST saved messages,
// but one message is fetchable by (channel, ts) parsed from its permalink
// (…/archives/<CHANNEL>/p<TS16>[?thread_ts=<parent>]): a top-level one through
// conversations.history, a reply through conversations.replies. Needs the
// matching history scope for the channel type (the one the keel slack-cli uses).
//
// One card per thread: when an open item of that thread (groupKey
// `slack:<channel>:<threadTs ?? ts>`) exists in the project, the link is added
// to it as evidence instead of a second card.
import { NextResponse } from 'next/server';
import { addEvidence, briefingApplies, buildSlackItem, decideSlack, itemUid, slackKey, parseSlackLink, resolveDueAt, slackGroupKey } from '@/lib/desk';
import { briefingEnabled, deskProjectOf } from '@/lib/deskProject';
import { withDeskRefs } from '@/lib/deskRefs';
import { BriefingItemExistsError, createBriefingItem, getBriefingItem, getBriefingItemsByGroup, putBriefingItem, queuedWriteRefusal } from '@/lib/serverdb';
import { fetchMessage, fetchName, slackToken } from '@/lib/slackApi';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<NextResponse> {
  // 409 while behind the store's data format or waiting for the move; queued while the daemon starts (lib/serverdb.ts queuedWriteRefusal).
  const readOnly = queuedWriteRefusal();
  if (readOnly) return readOnly;
  const token = slackToken();
  if (!token) return NextResponse.json({ error: 'SLACK_TOKEN is not set' }, { status: 400 });

  let body: { projectId?: unknown; url?: unknown; dueAt?: unknown; relative?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const project = await deskProjectOf(body.projectId);
  if ('error' in project) return NextResponse.json({ error: project.error }, { status: 400 });
  if (!briefingApplies(await briefingEnabled(project.projectId), project.row)) {
    return NextResponse.json(
      { error: 'Slack links need Briefing on (Settings → Briefing) and a project whose profile uses Slack' },
      { status: 400 },
    );
  }
  const url = typeof body.url === 'string' ? body.url.trim() : '';
  const link = parseSlackLink(url);
  if (!link) {
    return NextResponse.json({ error: 'not a Slack message link (expected …/archives/<channel>/p<ts>)' }, { status: 400 });
  }
  const now = new Date();
  const due = resolveDueAt(body, now);
  if (due === null) {
    return NextResponse.json({ error: 'a valid dueAt (ISO) or relative ("30m" / "2h" / "1d") is required' }, { status: 400 });
  }

  try {
    const existing = await getBriefingItemsByGroup(slackGroupKey(link.channel, link.ts, link.threadTs));
    const own = await getBriefingItem(itemUid(slackKey(link.channel, link.ts)));
    const decision = decideSlack(existing, project.projectId, link, own);
    if (decision.kind === 'exists') return NextResponse.json({ ok: true, item: decision.item, added: 'exists' });
    if (decision.kind === 'archived') {
      return NextResponse.json({ error: 'that message was already on Desk and is archived' }, { status: 409 });
    }
    if (decision.kind === 'elsewhere') {
      return NextResponse.json({ error: 'that message is already on Desk in another project' }, { status: 409 });
    }
    let msg: Awaited<ReturnType<typeof fetchMessage>>;
    try {
      msg = await fetchMessage(token, link);
    } catch (e) {
      return NextResponse.json({ error: `Slack: ${(e as Error)?.message}` }, { status: 502 });
    }
    const text = (msg.text ?? '').trim();
    if (decision.kind === 'evidence') {
      const next = addEvidence(decision.item, { text, url }, now);
      await putBriefingItem(next);
      return NextResponse.json({ ok: true, item: next, added: 'evidence' });
    }
    // Names are best effort (the token may lack users:read / channels:read).
    const [userName, channelName] = await Promise.all([
      msg.user ? fetchName(token, msg.user) : Promise.resolve(null),
      fetchName(token, link.channel),
    ]);
    // Its Desk reference (KS-D7.2) is given as it is written.
    const item = await withDeskRefs(
      buildSlackItem({
        projectId: project.projectId,
        link,
        url,
        msg: { ts: msg.ts ?? link.ts, text, userId: msg.user ?? '', userName, channelName },
        dueAt: due,
        now,
      }),
      project.row,
    );
    await createBriefingItem(item);
    return NextResponse.json({ ok: true, item, added: 'created' });
  } catch (e) {
    if (e instanceof BriefingItemExistsError) {
      return NextResponse.json({ error: 'that message is already on Desk (added a moment ago)' }, { status: 409 });
    }
    return NextResponse.json({ error: (e as Error)?.message ?? 'write failed' }, { status: 500 });
  }
}

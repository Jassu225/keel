// lib/slackApi.ts — SERVER-only: the Slack Web API reads Desk needs, with the
// board's SLACK_TOKEN (never sent to the browser). Used by /api/desk/slack
// (a pasted permalink) and /api/desk/slack/names (mention names).
import { loadDataEnv } from './envfile';
import { boardDataDir } from './boardConfig';
import type { ParsedLink } from './desk';
import { boardFiles } from './keel-home.mjs';

/** SLACK_TOKEN from the environment, after loading the data dir's .env ('' when unset). */
export function slackToken(): string {
  loadDataEnv(boardFiles(boardDataDir()).env);
  return (process.env.SLACK_TOKEN ?? '').trim();
}

export interface SlackMsg {
  ts?: string;
  text?: string;
  user?: string;
}

async function slackGet(
  token: string,
  method: string,
  params: Record<string, string>,
): Promise<{ ok: boolean; error?: string; needed?: string; provided?: string; messages?: SlackMsg[] }> {
  const url = new URL(`https://slack.com/api/${method}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  return res.json();
}

function scopeError(d: { error?: string; needed?: string; provided?: string }): string {
  if (d.error === 'missing_scope') {
    return `missing_scope — needs "${d.needed || '<channel>:history'}". Token provides: ${d.provided || '(none)'}. Add the channel history scope and reinstall.`;
  }
  return d.error || 'fetch failed';
}

/** One message by (channel, ts): a top-level one through conversations.history, a thread reply through conversations.replies. */
export async function fetchMessage(token: string, link: ParsedLink): Promise<SlackMsg> {
  if (link.threadTs) {
    const d = await slackGet(token, 'conversations.replies', {
      channel: link.channel,
      ts: link.threadTs,
      latest: link.ts,
      oldest: link.ts,
      inclusive: 'true',
      limit: '1',
    });
    if (!d.ok) throw new Error(scopeError(d));
    const hit = (d.messages ?? []).find((m) => m.ts === link.ts) ?? d.messages?.[0];
    if (!hit) throw new Error('message not found (thread)');
    return hit;
  }
  const d = await slackGet(token, 'conversations.history', {
    channel: link.channel,
    latest: link.ts,
    oldest: link.ts,
    inclusive: 'true',
    limit: '1',
  });
  if (!d.ok) throw new Error(scopeError(d));
  const hit = (d.messages ?? []).find((m) => m.ts === link.ts) ?? d.messages?.[0];
  if (!hit) throw new Error('message not found (the token may not be a member of that channel)');
  return hit;
}

interface SlackUser {
  name?: string;
  real_name?: string;
  profile?: { display_name?: string; real_name?: string };
}

/** A user's (`U…`) or channel's (`C…`) bare name, or null when Slack won't say. */
export async function fetchName(token: string, id: string): Promise<string | null> {
  try {
    if (id.startsWith('C')) {
      const url = new URL('https://slack.com/api/conversations.info');
      url.searchParams.set('channel', id);
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      const d = (await res.json()) as { ok: boolean; channel?: { name?: string } };
      return d.ok ? d.channel?.name || null : null;
    }
    const url = new URL('https://slack.com/api/users.info');
    url.searchParams.set('user', id);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const d = (await res.json()) as { ok: boolean; user?: SlackUser };
    if (!d.ok || !d.user) return null;
    const u = d.user;
    return u.profile?.display_name || u.profile?.real_name || u.real_name || u.name || null;
  } catch {
    return null;
  }
}

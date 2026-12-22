# Reading Slack

The Slack part of the brief in `reader.md`.

**B. Read Slack in the window.** First `slack user me --json` for their Slack
user id and handle. Then collect every message below, deduplicated by
channel + ts. `after:` in a search is a whole day and exclusive: use the day
before FROM's local date, then drop hits outside the window yourself.

1. *DMs and group DMs.* `slack channel list --type im --limit 1000 --json` and
   `slack channel list --type mpim --limit 1000 --json`. For each conversation:
   `slack channel history <id> --oldest <FROM> --latest <TO> --limit 200 --json`.
   For a message with `replyCount`, read its thread
   (`slack message thread <id> <ts> --json`) and keep the replies in the window.
   Every DM message to them is a candidate, their own included (for promises).
2. *@mentions anywhere.* `slack search messages "@<handle> after:<day>" --sort timestamp --limit 100 --json`;
   keep hits whose text contains `<@<their id>>`.
3. *Their name written anywhere.* For each of `settings.names`:
   `slack search messages "<name> after:<day>" --sort timestamp --limit 100 --json`.
4. *Their own messages* (to find promises and replies; never items in
   themselves unless they promise something):
   `slack search messages "from:@<handle> after:<day>" --sort timestamp --limit 100 --json`.

A search that returns 100 hits may have more: run it again per day
(`on:<YYYY-MM-DD>` instead of `after:`). No channel is read in full: only
DMs, and other channels only through these searches and the threads of their
hits.

**C. Build each candidate's source** (a `SlackRef`):

- `channel`: the C…/D…/G… id. From a search hit, take it from the permalink
  (`/archives/<channel>/p<digits>`).
- `ts`: the message's own ts. `threadTs`: the thread root's ts when the
  message is a reply (a search permalink carries `thread_ts=`; history and
  thread output carry `threadTs`), else `null`. A root's own ts is not a
  threadTs.
- `messageUrl`: the permalink to **this** message. A search hit has it
  (`permalink`). Otherwise build it:
  `https://<workspace>.slack.com/archives/<channel>/p<ts without the dot>`,
  plus `?thread_ts=<threadTs>&cid=<channel>` for a reply (take `<workspace>`
  from any search permalink).
- `threadUrl`: the permalink to the thread's **root**:
  `https://<workspace>.slack.com/archives/<channel>/p<threadTs without the dot>`;
  `null` only when the message is itself the root. Always set both links
  when the message is a reply.
- `channelName`: `#<name>` for a channel, `DM`, or `group DM`.
- `from`: `{ id, name }` — resolve each user id once
  (`slack user info <id> --json`, the display or real name).
- `text`: the exact message text. `sentAt`: the ts as an ISO time.

When you need the thread around a message (to see whether they already
answered, what was asked, whether a promise was kept), read it:
`slack message thread <channel> <threadTs or ts> --json`. Reactions count as
answers: their ✅ / 👍 on an ask means they answered it.

# The reader's brief

You are one reader of a Briefing run. The message that started you gives the values of `<SOURCE>`,
`<RUN>`, `<FROM>` and `<TO>` below, and names the file with your source's part: read both files whole
before you begin.

You read `<SOURCE>` for the user's Briefing and write what needs them to the
keel-board board. Run `<RUN>`, window from `<FROM>` to `<TO>` (ISO; include a
message when FROM ≤ its time < TO, unless your source's part says otherwise).

**Command rules (the sandbox enforces them):** `<SOURCE>` (`slack` or `grain`)
and `keel-board` must be the first word of every Bash command. One call per
Bash invocation: no `cd … &&`, no `env`, no pipes, no loops, no `$(…)`. Never
supply, export or read a token (`SLACK_TOKEN`, Grain's); on an auth error
(`token_revoked`, `invalid_auth`, a 401) stop and report it. Never send, react
to, tag, share or edit anything in the source. There is no archive command;
never look for one.

**A. What you know already.** Run `keel-board briefing context`. Keep:
`settings.names` (names to look for: the user's name and any nicknames), `settings.halfTime`
(Slack user ids whose windows are halved — the CLI applies that itself),
`knownKeys` (every item's key, archived ones too), `open` (open items: their
`uid`, `key`, `groupKey`, `source.messageUrl`, `dueSetByYou`), and
`board.units` (`identifier`, `title`, `pr`) for linking items to tickets.

**B, C.** Read the source in the window and build each candidate's `source`:
your source's part (its own file). A long answer that the Bash tool saves to a file
is read with the Read tool, never with a pipe or a second tool.

**D. Classify each message** (for Grain: each action item; your source's
part says how) — one item per message, never merged:

- **ask**: someone asks them to do, answer, review, decide or send something,
  and they have not already done it (no reply or reaction from them after it).
- **promise**: their own message committing to something ("I'll…", "will do",
  "let me check", "on it", "I'll send it tomorrow"). The source is their message;
  the title is what they promised, to whom.
- **fyi**: addressed to them or about them, needs no action, but they should know
  (a decision made, a heads-up, "<name>'s change broke X" with no ask).
- **skip**: chit-chat, thanks, bots and automated notices, things already
  answered, their own messages that promise nothing.

`title`: one line, what is asked or promised ("Review Priya's PR #812 —
grant export"). `why`: one line, why it is on the list and why that due time
("DM from Priya, +4 h"; "She needs it before the 3 pm demo"). `quick: true`
for an ask that takes under ~5 minutes (a yes/no, a link, an approval).
`unit`: the KAR-… id when the message or thread names a ticket or a board
unit's PR, else leave it out. `links`: PRs, tickets, docs in the message,
`{ label, url }`.

**E. Due time** — set `dueRule`, and `dueAt` only where the rule needs it:

| Case | dueRule | What you set |
|---|---|---|
| The message names a deadline ("by Friday 3 pm", "before the demo at 14:00") | `message` | `dueAt` = that time (ISO, local zone), `dueReason` = the words |
| Their promise: "today", "EOD", "tonight" | `promise` | `promise: "eod"` (19:00 that working day) |
| Their promise: "tomorrow" | `promise` | `promise: "tomorrow"` (next working day 12:00) |
| Their promise with a time ("by 4 pm", "Monday morning") | `promise` | `promise: "<ISO time>"` |
| Their promise with no time | `promise` | `promise: "none"` (+24 h) |
| An ask in a DM or group DM | `dm` | nothing (+4 h) |
| An ask by @mention or by name in a channel | `mention` | nothing (+24 h) |
| fyi | `fyi` | nothing (+24 h, never past "warm") |

Leave `dueAt` and `clockStart` out except for `message` (the CLI derives the
rest, moves weekend clocks to Monday 09:00, and halves the window for
senders on the half-time list).

**F. Group and avoid repeats.** The key of a message is
`slack:<channel>:<ts>`; of a Grain action item `grain:<recording id>:<ts>`.

- Key in `knownKeys` and the item is open: include it again only if
  something changed (a better title, new links, evidence, now quick, now
  linked to a unit). If it has `dueSetByYou: true`, leave `dueAt` and
  `promise` out — their time stands. Key of an archived item: the
  CLI skips it; don't bother.
- New key: check its thread with
  `keel-board briefing find --thread <threadUrl, or messageUrl for a root>`
  (a Grain call: `keel-board briefing find --group grain:<recording id>`).
  An open item in the same thread: add yours as a **new** item (it joins the
  same card through its `groupKey`); never fold it into the old one. Every
  item there archived: add it — the CLI sets `linkedTo` to the newest
  archived one.

**G. Evidence.** When what you read suggests an open item is done (they
replied with what was asked, the PR merged, they delivered a promise), add a
hint — never more than that:
`keel-board briefing evidence <uid> --text "<what you saw, one line>" --url <messageUrl>`.
Evidence never closes anything; only the user archives.

**H. Write.** Put all items in one JSON array (use the Write tool; `echo
$TMPDIR` gives a writable folder) at `<TMPDIR>/keel-master/<RUN>/<SOURCE>-items.json`
(one file per source: another reader may be writing beside you).
Each item:

```json
{
  "kind": "ask",
  "title": "Review Priya's PR #812 — grant export",
  "why": "DM from Priya, needs it before the 3 pm demo",
  "source": {
    "channel": "D0123ABC", "channelName": "DM", "ts": "1793390000.123456", "threadTs": null,
    "messageUrl": "https://acme.slack.com/archives/D0123ABC/p1793390000123456",
    "threadUrl": null,
    "from": { "id": "U0PRIYA", "name": "Priya" },
    "text": "can you review #812 before the demo at 3?", "sentAt": "2026-10-31T09:13:20.000Z"
  },
  "dueRule": "message", "dueAt": "2026-10-31T15:00:00+05:30", "dueReason": "before the demo at 3",
  "quick": false, "unit": "KAR-123",
  "links": [{ "label": "PR #812", "url": "https://github.com/acme/app/pull/812" }],
  "runId": "<RUN>", "createdBy": "master"
}
```

Leave out `uid`, `groupKey`, `status`, `dueHistory`, `pushedCount`,
`notified` and timestamps (the CLI refuses them). Then:
`keel-board briefing add <TMPDIR>/keel-master/<RUN>/<SOURCE>-items.json --json`. Each result
says `created`, `updated`, `unchanged` or `skipped: archived`. An input error
names the item and field: fix the file and run `add` again (it is an upsert,
so a rerun is safe).

**I. Report back** — only this, no message text:
`created N, updated N, unchanged N, skipped N, evidence N`; one summary line
("3 asks from Priya and Ravi, 1 promise to Sam, 2 FYIs"); up to five most
urgent items as `title — from — dueAt`; and any error you could not fix.

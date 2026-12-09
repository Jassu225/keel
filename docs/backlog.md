# Backlog

Ideas agreed on but not scheduled. Newest first. Remove an entry when it ships
(the release notes record it then).

## ks-flow

- **Master throttles sessions when the 7-day plan usage runs ahead of pace.**
  Several ticket sessions at once can use up the account's 7-day Claude limit
  before it resets, and nothing warns the master or slows them down. Decided
  with the user on 2026-12-09:
  1. **Source: the status line only.** The keel `scripts/statusline` already
     gets `rate_limits.seven_day` / `five_hour` (`used_percentage`,
     `resets_at`) on stdin; it also writes them, with a timestamp, to a shared
     file in keel-board's data folder. Never call
     `GET api.anthropic.com/api/oauth/usage`: it is undocumented and strictly
     limited per account (429, Retry-After up to 3600 s, shared with every
     Claude Code session's own polling), and with no session running there is
     nothing to throttle.
  2. **Detect:** the daemon reads that file every few minutes and projects the
     usage at reset (used % × window ÷ time elapsed, the status line's colour
     math). Past a threshold (default 90% projected) it drops
     `/keel-master:throttle on` into the master's `requests/`; back under it, or
     after the reset, `/keel-master:throttle off`.
  3. **Pause:** a keel `PreToolUse` hook reads a throttle file naming the
     unit(s) allowed to run and blocks every other ticket session's tool calls
     ("Paused by the master: 7-day usage limit; wait for your turn"). Sessions
     keep their context.
  4. **One at a time:** the master writes the allowed unit into the throttle
     file and tells that session it's its turn; when it finishes or goes idle,
     the turn passes to the next (oldest first unless the user orders them).
     Cap default 1 running session, configurable (e.g. 2).
  5. **Master rules:** the user's standing permission for the master to pause
     and resume sessions, only through this throttle.

  Open: the threshold and cap defaults (to confirm with the user). The limit is
  per account, so when both Macs share one account, the reading and the
  throttle go through the shared board.
- **Keep each Mac's ks-docs clone current.** Nothing pulls `~/git/ks-docs`
  today, so docs committed on one Mac stay invisible to the other Mac's agents
  until someone pulls there by hand. Add a `docs` job on the daemon's 15 s
  clock (about every 30 minutes, and once at start) that runs
  `git pull --ff-only` only when the clone is on `main` with a clean tree. With
  a docs writer's changes waiting for review, it skips that round. It never
  commits or pushes. A pull that can't fast-forward goes to the Errors page
  after its 3rd failure. It can reuse `memory-sync.ts`'s git runner
  (`LOGIN_PRELUDE`, so SSH and `gh` credentials work under launchd).
- **Board tabs share one set of Firestore listeners.** Today every open board
  tab's live stream (`/api/store/live`) attaches its own listeners (about 11
  queries across the board, Briefing and Activity scopes). Firestore bills per
  listener, so:
  - a new tab or a reload reads every doc of every query again (several hundred
    reads: 200+ cards, sessions, reminders, 60 days of Briefing items, runs, events);
  - every change costs one read per open tab.

  Instead, the board server keeps one listener per query for the whole process
  (started by the first stream, stopped about 5 minutes after the last one
  closes) and fans each snapshot out to every stream:
  - a new tab or a reload is served from memory with 0 reads;
  - each change costs one read, however many tabs are open.

  Offline mode (the cached snapshot first) and the outbox overlay move from each
  stream onto the shared copy. The work is in `web/app/api/store/live/route.ts`
  plus a new hub module.
- **Messages between agents on the message board.** The board carries commands
  for each Mac's daemon only. It could also carry text for a session: the daemon
  would hand it over, and the ks mod would submit it as a turn when the session
  is idle, as the master gets its requests. That gives delivery receipts and
  history, which Remote Control messages lack, and needs no Remote Control. Wait
  and see whether Remote Control's gaps hurt first.

- **Remove `ks-flow inbox-check` once Plannotator reclaims its own Tailscale
  mappings after a reboot.** It is a stopgap: the restarted Inbox refuses
  to publish over its own leftover `tailscale serve` mapping (on its port, and
  on the 8443 link door).

## ks

- **Load ks-docs' `CLAUDE.md` for agents that work in ks-docs.** Docs writers
  skip it, even though the writer's prompt says to read it first. Claude Code
  loads a nested `CLAUDE.md` only under the session's working directory, and
  `~/git/ks-docs` lies outside the karmasuite checkout, so it is never loaded
  on its own (a `content/CLAUDE.md` would not load either). Two options:
  - **A ks hook (preferred):** the first time an agent reads, greps or edits
    under `~/git/ks-docs` (tracked per agent id), add the rulebook to its
    context. It acts like the native nested load, reaches subagents and plain
    `claude` sessions, and costs nothing in sessions that never touch ks-docs.
  - **`claude-keel` launcher:** `--add-dir ~/git/ks-docs` with
    `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`. Built-in, but it loads
    the rulebook into every karmasuite session at start, and only in
    `claude-keel` sessions.

- **Try `linear issue batch-update --state` on real tickets.** The single-ticket
  fix that keeps an issue's place in the manual order is verified (KAR-13002);
  the batch path, which puts back the place of each issue the new state moved,
  is not.

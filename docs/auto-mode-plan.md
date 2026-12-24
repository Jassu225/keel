# Auto-mode per ticket, and the plan in its own session

Owner's decisions, Inbox thread "Auto-mode per ticket", 2026-12-02. Status:
approved ("Yes, build it"), 2026-12-02. The build contract is at the end.

## A. The plan always gets its own session (every ticket, auto or not)

1. **Phase 3 never runs in the session that ran Phase 1 or Phase 2.**
2. **Phase 4 never runs in the session that ran Phase 3.**
3. Today `project-manager.md:63-64` only *offers* the switch ("Want me to
   switch this session over to it now?"). From now on the switch is required:
   - **Outside auto-mode:** the agent stops and asks you to switch: yes runs
     `claude-keel-restart`; no means the phase does not start here.
   - **In auto-mode:** the agent switches on its own (see C3).
4. **Enforced, not only prose:**
   - Each phase records the Claude session that started it
     (`phases[].session`).
   - `/keel:create_plan` refuses in the session recorded for Phase 1 or 2.
   - `/keel:implement-plan` refuses in Phase 3's session.
   - When the master skips Phase 3 (C4), Phase 4 has no forced switch.

## B. Turning auto-mode on (three ways)

- `/keel:auto on|off` in the ticket's session.
- `keel-start-ticket KAR-123 --auto`.
  - A master starting a ticket on another Mac uses
    `keel-board device-run <mac> start-ticket KAR-123 --auto`.
  - That is a new checked flag on the fixed command, still no free text.
- **A switch on the board card:**
  - On this Mac's card, the board writes the flag itself.
  - On another Mac's card, a new fixed message-board command:
    `auto <unit> on|off`.
- **What all three write:** `auto: { on, since, by }` at the top level of
  `state.yaml`.
  - It sits at the top level, so restarts and `keel-start-ticket` keep it.
  - Both schemas allow the new key.
  - The card shows **AUTO**.

## C. What auto-mode does

1. **Phase 1 (context) stays with you.** Auto takes over after it.
2. **Nobody waits on you:**
   - no `AskUserQuestion`, no plan mode, no "Mark as COMPLETED?" (it answers
     yes);
   - no research-plan check;
   - no Phase 4 pauses between steps.
3. **Restarts:** auto on counts as your permission for its restarts:
   - at the phase boundaries in A;
   - at the 50% context nudge (D).

   The keel rules will say so. Every auto restart passes
   `--local-plugin keel-browser`, because the browser tests run in the
   implementation session.
4. **Questions and the plan go to the project's master, not to you.**
   - The agent sends them as a session message to `<project name>-master`.
   - The master answers. For anything not trivial, it uses a subagent to
     research or evaluate first.
   - When the master is unsure itself, it asks you in the Inbox and relays
     your answer.
   - **Phase skips are the master's call:**
     - After Phase 1 (or Phase 2), the agent sends a short summary and asks
       "skip to implementation?" (for a clear, small change).
     - The master decides.
     - A skipped phase is `SKIPPED` in `state.yaml`; the enum already has it.
   - **New keel-master skill `approve-plan`:**
     - The master checks the plan against the ticket brief, the user context
       (Phase 1) and the research doc (Phase 2).
     - It answers *approve*, or *changes needed* with reasons.
     - The agent revises the plan and sends it again until it is approved.
   - **No master running** (stopped, or the project has none): questions and
     the plan go to you in the Inbox, as today.
5. **`/keel:create_plan` changes in both modes:**
   - **Auto branch:** no `EnterPlanMode` / `ExitPlanMode`. It writes the plan
     file and sends it to the master's `approve-plan`.
   - **Both modes:** a new **P0 requirements** section. Each P0 is a
     requirement with its test: steps and the expected result.
     - This list replaces today's manual-verification steps for those cases,
       so there is one list, not two.
     - Outside auto-mode it is the checklist you verify by hand.
6. **The finish, in this order:**
   1. The PR.
   2. The project's review loop, if its profile names one.
   3. The P0 tests with keel-browser `test-video`: each P0 one part, joined into one review video (a chapter per check).
   4. An Inbox report with the video. Then it stops.

   It never stops before the video is ready. Merging, releasing and
   deploying stay yours, and so does the Slack review request.
7. **The review loop is generic in keel and named in the profile.**
   - Profile field `review.loop` (e.g. `"greploop"`), documented in
     scripts/README "Profiles".
   - **KarmaSuite:**
     - You install Greptile's `greptileai/skills` **globally**, on each Mac
       (`npx skills add greptileai/skills -g`, linked into `~/.claude/skills/`):
       a project install lands in the checkout's untracked `.claude/skills`,
       which ticket worktrees don't get (done on Mac A, 2026-12-02).
     - ks-karmasuite's `profile.json` sets `review.loop: "greploop"`.
   - About greploop: it uses `gh` only, needs no API key, and stops at 5/5 with
     no open comments, or after 5 rounds.
   - Profile field `review.rerequest` (owner, 2026-12-03): the PR comment that
     asks the reviewer for a new review, posted after every push to an open PR
     made outside the review loop (greploop asks for its own). The rule is in
     keel-rules, which every session loads: on KAR-13587 the later pushes were
     chat-requested fixes in sessions that never had implement-plan's "re-run
     the code review" line, so Greptile reviewed only the first commit.
     KarmaSuite: `"@greptileai"`.

## D. The context nudge (keel mod)

**Switched off in Claude Code since keel 2.53.3** (the user, 2026-12-24); the code stays
(`KEEL_CLAUDE_NUDGE=1` in a session's environment brings it back). Codex still has it.

- **When it acts:** only while the ticket's `state.yaml` has `auto.on`. With
  auto-mode off it does nothing. Never while Phase 1 is in progress (it stays with you).
- **How it checks:** on each tool result (`tool.call`, also after a subagent
  ends), it compares the last measured context (`session.measure` /
  `turn.complete` → `$.session.usage()`) with **50% (owner: 60% → 40% on 2026-12-02, → 50% on 2026-12-03)**.
- **What it adds:** the first time 50% is crossed in a session, one hidden
  note on that tool result. The agent sees it mid-turn, before its next step.
- **The note says:**
  - near the end of the phase: finish it, mark it, write the handoff, restart;
  - otherwise: wrap up the current step, write a handoff saying where in the
    phase you are, restart and resume the same phase.
- **Once per session:** a state atom, so it survives `/reload-plugins`.
- **Backup:** if the session went idle above 50% without seeing the note, an
  idle timer submits it once.

## E. Checks for the build session to do first

1. **Cross-Mac messages:** KarmaSuite's master is on Mac B. Can an auto session
   on Mac A message `karmasuite-master` and get the answer back (Remote
   Control, `keel-board peers` addresses)? The message board has no free text
   by design, so it cannot carry questions. Design the question channel on
   what works.
2. **Plannotator:** how its mods and hooks treat a session that never enters
   plan mode, and an `AskUserQuestion` that never happens (nothing must block
   an auto run).
3. **The session id:** how a skill finds the current session's id to record
   `phases[].session` (env var, `keel-board session --json`).
4. **`device-run start-ticket`:** its argument check (`src/lib/device-commands.ts`)
   must accept `--auto`; the new `auto` command joins the fixed list.

## Work

- **keel:**
  - the `/keel:auto` command;
  - the `auto` and `phases[].session` fields in both state schemas, plus
    `parseState`;
  - the gates in project-manager, user-context-generator, research_codebase,
    create_plan, implement-plan and create_pr;
  - the forced plan-session switch (A);
  - `keel-start-ticket --auto`;
  - the mod nudge;
  - the keel-rules restart exception;
  - `claude-keel-restart --local-plugin`;
  - the profile field `review.loop`.
- **keel-board:**
  - the AUTO badge and the card switch;
  - `device-run start-ticket --auto` and the `auto` command.
- **keel-master:** the `approve-plan` skill; answering auto sessions' questions
  (subagents; the Inbox when unsure).
- **ks-karmasuite (KS repo):** `review.loop: "greploop"` in profile.json.
- **Versions:** keel minor, keel-board minor, keel-master minor, ks-karmasuite
  minor.

## F. Master handoffs move with the master (owner, 2026-12-02)

Handoffs are kept per Mac today (`<dataDir>/master/<projectId>/handoffs/`), so a
master moved to another Mac starts without them. keel-board carries them
through the shared store:

- **Store collection `masterHandoffs`:**
  - Firestore, flat at the root like the others.
  - Doc id: `<projectId>__<file name>`, made safe.
  - Fields: `{ uid, projectId, name, content, deviceId, createdAt (the file's
    mtime), size }`.
  - PocketBase is a single Mac, so it is not needed there: only where
    `masterStoreSide()`.
- **Upload, every device:**
  - Each daemon uploads any `*.md` file in its `master/<projectId>/handoffs/`
    that the store does not have yet. This runs for every project, not only
    the ones whose master is here, so Mac A's 3 old KarmaSuite handoffs go up
    too.
  - It skips a file over 512 KB (logged).
  - It keeps the newest 10 per project in the store; older docs are deleted.
- **Download, the master device:**
  - The daemon of a project's master device writes each store handoff missing
    locally into `master/<projectId>/handoffs/`, with the same name and mtime.
  - It never overwrites or deletes a local file.
  - It runs when the device becomes the master device, and on each change.
- **Reads:** one snapshot listener on `masterHandoffs` (live-mirror /
  live-sources). No timed reads.
- **Pure planner and tests:** `planHandoffSync({ local, stored, projectId,
  isMasterHere })` → `{ upload, download, prune }`, with tests.
- **Docs:**
  - keel-master README (where handoffs live, and the `cp` note becomes "not
    needed after 0.16");
  - docs/briefing.md;
  - the `CLAUDE.md` keel-master line.
- **Version:** keel-board minor.

## Build contract (fixed before the build, 2026-12-02)

Every part builds against this. A change to it goes here first.

### E results

- **Questions cross Macs only over Remote Control.** `keel-board peers --json`
  gives each session's Address (`bridge:session_…`). An auto session sends its
  question with SendMessage to the master's Address and ends its turn; the
  master's SendMessage back wakes it. The master can answer only a session that
  has an Address itself, so **every auto session runs with Remote Control**
  (`--rc`).
- **Reachable** means: the master's row has an Address **and** its State is not
  `last seen …` (its Mac's daemon is current). Otherwise the question goes to the
  Inbox.
- **No reply:** if the master has not answered within **20 min**, the agent asks
  the same question in the Inbox (the thread for the ticket) and tells the
  master it did. The first answer from either side is used.
- Plannotator blocks nothing when there is no plan mode and no `AskUserQuestion`.
- The session id is `$CLAUDE_CODE_SESSION_ID` (every Bash call has it).
- (Since keel 2.48.0 the steps are on the auto-mode page, `skills/project-manager/references/auto-mode.md`; the rules point to it.)
- The channel is written in one place: keel's `rules/keel-rules.md`, section
  "Auto-mode: asking the master". Commands point to it; they don't repeat it.

### state.yaml

- Top-level `auto:` (ticket, unit and project schemas, all three):
  `{ on: boolean, since: string (ISO 8601), by: string }`. `by` is who turned it
  on or off: `you` (`/keel:auto`), `keel-start-ticket`, `board`, or a peer name
  (`device-run`). Absent = off.
- `phases[].session`: string, the Claude session id that **started** the phase.
  On iterating phases (3, 4; 9, 10 in version 1) each `iterations[]` entry also gets `session` (the
  session that started that iteration). Absent = unknown, and an unknown session
  never refuses anything (phases from before this build).
- **Which copy:** the worktree's `state.yaml` when the worktree exists, else the
  main checkout's. Only that one is written.
- Every writer edits through the `yaml` package's Document API (comments and the
  `$schema` line kept), tmp file + rename, as `keel-time --write` does.
- `keel-start-ticket`'s merge with an existing state keeps `auto` (today it keeps
  only named keys).

### No new command (owner, 2026-12-02: `keel-workflow` dropped)

- **Phases and sessions:** the agent edits `state.yaml` against the schema, as
  it already does for phase status. Starting a phase: `IN_PROGRESS`,
  `started_at`, `session: <$CLAUDE_CODE_SESSION_ID>` (on 3/4: a new
  `iterations[]` entry with its `session`). Resuming a phase already
  `IN_PROGRESS` (after a restart): no new iteration; overwrite `session` (and
  the last iteration's) with the current id, since the latest session to work a
  phase is the one the check must see. A skip: `SKIPPED`, `ended_at`,
  `skipped_by`.
- **`/keel:auto on|off`:** the agent edits the `auto` block (`by: you`).
- **`keel-start-ticket --auto`:** writes the `auto` block itself.
- **keel-board:** the daemon and board write the `auto` block themselves
  (`yaml` Document API) into the card's live `state.yaml` (worktree copy).
- **The session check is the keel mod's** (it already parses `state.yaml`,
  sessions included):
  - `plan` (Phase 3: `/keel:create_plan`) is refused when this session's id
    equals Phase 1's or Phase 2's `session`;
  - `implement` (Phase 4: `/keel:implement-plan`) is refused when it equals
    Phase 3's `session` or any of its iterations', unless Phase 3 is `SKIPPED`;
  - a missing `session` never refuses.
  - The commands' prose still says the rule, so a session without the mod
    knows it too.

### Restarts and launches under auto

- `claude-keel-restart` reads `auto.on` of the ticket it restarts. When on, it
  adds `--rc` and `--local-plugin keel-browser` by itself. It also takes
  `--local-plugin <name>` (repeatable) from the caller.
- `keel-start-ticket --auto` writes `auto` (`by: keel-start-ticket`, or
  `KEEL_AUTO_BY` when set) and launches with keel-browser and Remote Control
  (`KEEL_REMOTE_CONTROL=1`, as `claude-keel --rc` does: a literal `--rc` before
  the first message would take it as the Remote Control name). A ticket started
  through `device-run … --auto` runs `--no-launch --auto`, then
  `claude-keel-start <worktree> --rc --local-plugin keel-browser <prompt>`.
- Phase 4 under auto needs keel-browser loaded and Remote Control on. If either
  is missing when Phase 4 starts (auto turned on mid-session, or Phase 3
  skipped), the agent restarts first (auto permits it).

### keel-board

- `device-run <device> start-ticket KAR-123 --auto`: arg `auto: true`, valid
  only on `start-ticket`, strictly boolean; the daemon passes `--auto` to
  `keel-start-ticket` and sets `KEEL_AUTO_BY` to the command's `from`.
- New fixed command `auto`: args `{ unit: <ticket or unit id>, on: boolean }`
  → the daemon writes the `auto` block (`by: <from>`) into that unit's live
  `state.yaml` itself.
  Unknown arguments stay refused (an older daemon refuses `--auto` instead of
  starting a ticket without it).
- `keel-board master-address [--project <id>] [--json]` → the project's master
  row from the peers data: `{ project, master: { peer, device (a "<label> ·
  <name>" string), address, state, fresh } | null, self: { peer | null, address
  (the Remote Control id only) | null }, why? }`; exit 1 when there is no
  reachable master (prints why).
- The card shows **AUTO** from `auto.on` in the unit's `state.yaml`, and a switch
  that writes it: on this Mac's card the board writes it (`by: board`); another
  Mac's card posts the `auto` command.

### Master message format

- Asker → master: first line `[auto <unit id>] <kind>` with kind one of
  `question`, `skip?`, `plan`, then the body; for `plan`, the plan file's path
  and its content.
- Master → asker: first line `[auto <unit id>] answer`, `skip` / `no-skip`, or
  `approve` / `changes`, then the body.

### Commits and pushes under auto (owner, 2026-12-02)

- The user keeps `ask` rules for `git commit` / `git push` in each KarmaSuite
  checkout's `.claude/settings.local.json`, moved there from user settings by a
  one-off script the user runs. Claude Code combines rules from every scope, and
  ask beats allow, so a narrower allow can't lift a user-level ask.
- **Auto on** (keel-board's writer, `keel-start-ticket --auto`) removes the
  worktree's `git commit` / `git push` ask rules (`:*`, ` *` and bare forms) and
  records the exact strings as `auto.lifted_ask`. **Auto off** puts them back.
  Keel never adds these rules otherwise.
- `/keel:auto` runs `keel-board auto on|off|status`, because a session can't
  write `.claude/settings.local.json` (the sandbox and Claude Code both refuse).
- **Remote lifting stays, and it is never silent** (owner, 2026-12-02). Anything
  holding the store key can post `auto on` or `start-ticket --auto`, and either
  lifts the prompts: a loosening of the message board's "no free text" rule,
  accepted because the key lives only on the owner's Macs and in ks-works.
  Auto still never merges or releases. Each lift by a device command posts a
  macOS notice on the target Mac (keel-board 0.16.1).
- **Commits still prompted** with the ask rules lifted, in bypass mode
  (KAR-13587, 2026-12-02/03): every commit prompted, no push did. Every commit
  command had a line break (a heredoc, or a newline inside a quoted `-m`);
  every push was one line. Allow rules can't help in bypass (everything is
  allowed already), so keel-rules "Commits" (keel 2.3.3) makes a commit one line
  per call: `git add` alone, the message written with Write to the unit's
  workflow folder, `git commit -q -F <file>`. A test: if commits still prompt,
  the line break wasn't the cause.
- **The cause, and lifting is gone** (owner, 2026-12-03; keel 2.5.0, keel-board
  0.17.0). KAR-13659, started after keel 2.3.5, still prompted at its commit. Claude
  Code applies the main checkout's `.claude/settings.local.json` in every worktree
  of the repository (docs: worktrees, "What worktrees share"), so the worktree's own
  copy, the one auto edited, never counted, and the main checkout's ask rules kept
  prompting. The user removed the `git commit` / `git push` ask rules from the main
  checkout (and the worktree copies) on both Macs by a one-off script, and auto no
  longer touches permission settings: `lib/auto-ask.ts` and keel-board's
  `lib/auto-notice.ts` are deleted, `writeAuto` writes `{ on, since, by }` only and
  drops an old `lifted_ask` at the next change. The session got past the prompt by
  building the merge with `git commit-tree` / `update-ref`; keel-rules "Commits" now
  forbids standing in for commit, merge or push with such low-level commands.
- **The 50% nudge: restart at the stop, whatever it waits for** (2026-12-03/04,
  keel 2.6.1). KAR-13450 got the note, wrote the handoff, ended its turn waiting
  on a release and never restarted; the note came once per session, so nothing
  reminded it, and it was compacted later. The note now says: at the nearest
  stopping point, and at the latest before ending the turn, write the handoff and
  restart, even when the next step waits on the user; never end a turn past the
  limit without restarting. A session that still ends its turn past the limit
  after the note (same session id: no restart ran) gets one stop note as a turn
  after 30 s idle: "You ended your turn … without restarting … restart now". While
  it works on, a tool result carries the note again every 10 points. The person's
  own messages never carry it (2.6.0 did so on every message; the owner did not
  want that). A compaction drops the fill below the threshold and ends it all.

- **One nudge per session** (2026-12-16, keel 2.19.0, the owner's choice). The stop note and
  the repeat every 10 points are gone: the note comes once, and says so. A session
  that ignores it, as KAR-13450's did, is no longer reminded.

## Update, 2026-12-02: keel-browser is installed normally

keel-browser is installed per project like keel-board, no longer loaded on
demand, and `claude-keel-test` is gone. The auto launches no longer pass
`--local-plugin keel-browser`: `claude-keel-restart` under auto adds only `--rc`,
`keel-start-ticket --auto` launches with Remote Control only, and a
`device-run … start-ticket --auto` runs `claude-keel-start <worktree> --rc <prompt>`.
Phase 4 under auto restarts only for Remote Control; when the agent-browser
tools are missing, keel-browser isn't installed or enabled in the project, and
the agent tells the master or the user instead of restarting. The text above
describes the earlier on-demand design.

Auto-mode in Codex (no Remote Control there, the master over keel-messaging's `ask-master`, readiness through `keel auto-ready`, the nudge in the hooks): `codex-auto-mode-plan.md`.

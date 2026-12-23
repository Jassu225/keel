# Backlog

Ideas agreed on but not scheduled. Newest first. Remove an entry when it ships
(the release notes record it then).

## Skills

- **Claude Code's tools and names in the shared skills** (user, 2026-12-23).
  The skills run in both apps, but many name Claude Code's own tools and paths.
  Codex gets by with the translation page (`plugins/keel/rules/codex.md`),
  which an agent has to remember while it reads a long skill. Go through them
  and say what is to be done, not which tool does it; keep a name only where
  the exact tool matters, and then for both apps.
  - Where, counted 2026-12-23: mostly keel's `implement-plan` (`subagent_type`,
    `TaskCreate`/`TaskUpdate`, `AskUserQuestion`, `/code-review`,
    `TeamCreate`) and `create_plan` (`ExitPlanMode`, `EnterPlanMode`,
    `allowedPrompts`, `~/.claude`), then `project-manager`, `create_pr`,
    `research_codebase`, `user-context-generator`, `web-search-researcher`;
    keel-master's `delegate`, `approve-plan`, `docs-review`; keel-grain's
    `grain-cli`; keel-linear, keel-messaging and keel-browser one or two each.
  - `$CLAUDE_CODE_SESSION_ID` in `project-manager`, `create_plan` and
    `implement-plan`: a command that prints the session id in either app would
    remove it.
  - `allowed-tools` in the frontmatter is Claude Code's own; check what Codex
    does with it before changing it.
  - What stays on the Codex page after that: only what really works differently.
    `lib/shared-texts.spec.ts` can then also refuse the tool names.

## Workflow (state.yaml)

- **Each phase lists the sessions that ran it** (user, 2026-12-23). A phase in
  `state.yaml` should have an entry per session: which session, in which app
  (`claude` or `codex`), and when it ran. Today a phase and an iteration have one
  `session` id: a resume overwrites it, it names no app and has no times. (The
  file's top-level `app` is the ticket's, not the session's.)
  - Something like `sessions: [{ id, app, started_at, ended_at }]` under the
    phase, optional, so files and boards from before it go on working. `session`
    stays while something reads it: the keel mod's check that Phase 3 and Phase 4
    each run in their own session, `keel hook event` for Codex.
  - To decide: who writes it. The agent writes `session` today; a hook sees each
    start, stop and app in both apps, so it would miss none. See also "A phase
    appended to `state.yaml` can land inside `time_spent:`" below before adding
    another writer.
  - Update the v2 schemas, `WORKFLOW-VERSIONS.md` and the shared skills with it.
  - A likely source: the time log (`~/.keel/time/<project>/<unit>.jsonl`) already
    has each session, its phase and times, for both apps; only the app is missing.
    `keel time --write` already puts its figures into `state.yaml`.
  - **What it is for: a ticket worked on in both apps** (user, 2026-12-23). Until
    this is built, Keel assumes one app per ticket, to keep things simple. Backup,
    restore, the time log and the card's list of sessions already take both apps.
    What the record would make possible:
    - The card shows each session's app, and each phase's sessions; today only the
      ticket has a logo.
    - It is known how to go on with an earlier session (`claude --resume` or
      `codex resume`).
    - `keel session restart <ticket>` from outside picks the right session. Today it
      takes the running Claude Code one, even on a Codex ticket, and leaves a
      running Codex one open beside it.
    - A warning when a second session starts in a worktree where one is running.
  - Not part of it: sessions started with plain `claude` or `codex`. Keel only has
    to handle the ones it starts itself (user, 2026-12-23), and those already set
    the ticket's `app`.

## Codex (this Mac's own setup)

- **Take Codex's network proxy out of Keel** (user, 2026-12-22). Keel's setup
  for a Codex permission profile assumes Codex's network proxy
  (`[features] network_proxy = true` and a host list in
  `[permissions.<name>.network.domains]`). Remove that part:
  - `keel setup codex` stops offering hosts (`plan.add.hosts`,
    `networkProxyOn` in `codex-setup.mjs`), the doctor's `codex:sandbox` stops
    naming missing ones, and the plugins' `keel-plugin.json` `sandbox.hosts`
    goes (keel-board, keel-messaging, keel-linear, keel-slack;
    `docs/keel-plugins.md`). The writable folders stay.
  - README's Codex profile example loses `network_proxy` and the domain list.
  - `lib/session-env.sh`'s cleanup of a leftover Codex proxy stays while a Mac
    may still have the proxy on; then it can go.
  - Until this ships, the doctor and `keel setup codex` still ask for the hosts
    on a Mac whose list was removed: answer no.
  Know before doing it: with the proxy off and `network.enabled = true`, Codex
  gives sandboxed commands the whole network (OpenAI's docs, "Agent approvals &
  security"), so nothing limits which hosts they reach. And Claude Code isn't
  without a proxy: its sandbox has one as soon as it is on
  (`sandbox.network.allowedDomains`); Keel's commands don't meet it there only
  because they are excluded from the sandbox, which a Codex profile with `deny`
  entries doesn't allow.

- **Pin the allow rules in `~/.codex/rules/default.rules`.** Codex matches an
  allow rule by the command's name, not by where the program lives, so a
  session can write its own `./<name>` script and run it outside the sandbox
  without a question. Keel's own rules files are pinned since keel 2.23.0
  (`host_executable`, written per Mac by `keel setup codex`), but Keel never
  edits `default.rules`, where the user allowed the project's commands by hand
  on Mac A (2026-12-18), so those still match by name. Noted by the user on
  2026-12-18, to revisit: remove those allow lines, or add a
  `host_executable(name = "<prog>", paths = ["<full path>"])` line for each;
  and decide whether `keel setup` / the doctor should warn about unpinned allow
  rules in other rules files (it must not edit the user's file itself).

## Keel (updates and guards)

- **Shared memory as a part of Keel, for every project and both apps** (user,
  2026-12-23). Today the sync between Macs is KarmaSuite's plugin's (`ks-karmasuite`,
  jobs `memory-push` and `memory-pull`), only for its project, and carries Claude
  Code's memory only: Codex reads none of it. Keel has just the setup
  (`keel setup memory init|link`). Wanted:
  - **Sync in Keel,** for each project that wants it. keel-board had one built in
    until 0.25.0, when it moved to plugin jobs. Once Keel's works, the two jobs go
    from `ks-karmasuite`, in that order, so no Mac is without a sync or runs two.
  - **Codex uses the same memory.** It has a memory of its own (off by default, kept
    under `~/.codex`), with no documented setting for another folder. But Claude
    Code's is plain text: `MEMORY.md` and one file per fact. So Keel's SessionStart
    hook can add the index and say where the files are, and Codex can save there by
    the same rules. KarmaSuite's index is about 16,000 characters; with the rules a
    session starts with about 47,000, under the 80,000 Keel's setting allows.
  - To decide: whether Codex writes too or only reads; what to do with notes that
    are true in one app only (Claude Code's sandbox); the write permission for a
    project whose memory is still under `~/.claude`; a Mac without Claude Code.

- **Cloud sessions for Codex too.** `keel session start --cloud` (keel 2.38.0)
  starts a Claude Code cloud session only. Codex has cloud sessions as well, but
  codex-cli 0.179.0 has no command that starts one (`codex cloud`:
  "unrecognized subcommand", checked 2026-12-22), and OpenAI's docs found that
  day name only the web, the desktop app, the IDE and GitHub comments. To do:
  - Check again after Codex updates; once its CLI can start one, add
    `--app codex` to `keel session start --cloud`.
  - KarmaSuite's `pr-review` (`ks-master`, KS repo) from a Codex master, on a
    Mac without Claude Code. Two routes to try: a `@codex review` comment on the
    PR, which Codex answers with a review in its cloud (Code review must be on
    for the repository; find out whether it can comment only P0 and P-critical
    findings and approve the PR, as the skill does), or `codex review` on the
    Mac, in a checkout of its own.
  - Untested until then: `pr-review` from a Codex master on a Mac that has
    Claude Code (Codex may ask to approve the command).
  Asked by the user on 2026-12-22.

- **Plugins that aren't Keel's: shown, installed and kept up to date by Keel, in
  both apps.** Today the shared list (docs/app-neutral-setup-plan.md) takes only
  Keel's plugins and plugins that depend on Keel, there is no page for it, and in
  Codex Keel installs and switches on only its own (`@keel` is fixed in
  `codex-setup.mjs`). Wanted, in a project's shared settings (the board's
  Settings, synced to every Mac):
  - **What Keel depends on or recommends,** such as Plannotator: declared by Keel
    or by the project's profile plugin, and shown with its state on each Mac and in
    each app (installed, version, on or off, what is left for the person to do).
    Keel keeps it up to date.
  - **What the person adds:** any plugin (Neon, caveman, …) or the project's own
    (KarmaSuite's `ks-karmasuite`), installed, switched on and updated on every
    Mac, in Claude Code and in Codex.
  - **Each plugin says which apps it works in.** One without a Codex form is shown
    as "Claude Code only", not as a failure.
  To decide: which wins when Keel requires what the person removes; whether a
  recommendation installs or only offers; what Keel may install without asking (a
  plugin runs code on every Mac, and some have their own installer, as Plannotator
  does); whether updates of outside plugins are automatic; and Codex's approval of a
  plugin's own hooks, needed again after each update that changes them.
  Built (keel 2.45.0): a project's own plugin with a Codex form follows the project's list in
  Codex too (`docs/keel-plugins.md`, "In Codex too"). Left from it:
  - Codex drops the approval of a plugin's hooks at every release, so a session doesn't start
    until the person approved them again. An auto run that restarts then stops there. A small
    plugin of its own for guards and connections, rarely released, would ask rarely.
  - A master-only plugin (`ks-master`) still gives a master in Codex its skills only.

- **A phase appended to `state.yaml` can land inside `time_spent:`** (bug,
  reported 2026-12-21 by karmasuite-master on Mac B, keel 2.25.2, workflow v2,
  KAR-13750). `keel start` writes the file with `phases:` last; the time
  tracker then adds a `time_spent:` block at the end; the next phase was
  appended as `  - number: 1 …` at the end of the file, so it became a list
  item inside `time_spent` and the YAML went invalid (the session fixed it by
  hand). Which writer appended phase 1 (the project-manager skill's
  instructions or a script) is not confirmed. To decide: write phases with a
  YAML-aware edit instead of appending text, and/or keep `time_spent:` above
  `phases:`; plus a parse check after every `state.yaml` write. The user asked
  to look into it after the app-neutral setup work.

- **Check `--out` paths in Claude Code sessions too.** Since keel 2.23.2 the
  `slack`, `linear` and `grain` CLIs refuse an output path (`--out`,
  `--output`, `--dir`) outside the checkout and `$TMPDIR`, but only in a Codex
  session (`CODEX_THREAD_ID`; `lib/write-guard.ts`). A Claude Code session runs
  those CLIs outside the sandbox (its sandbox exclusion), so an agent there can
  still have a download overwrite any file the user can write, such as
  `~/.local/bin/keel`. Added at the user's request on 2026-12-18. To decide:
  apply the same check in Claude Code sessions (and how to tell one apart:
  `CLAUDECODE` / `CLAUDE_CODE_SESSION_ID`), or leave it to Claude Code's own
  permission prompts.
- **Ship the CLIs as plain JavaScript, run by `node`.** The `linear`, `slack`
  and `grain` CLIs (and keel's own TypeScript scripts) are TypeScript run
  through `tsx` at every call. The `tsx` command opens a local socket before
  the script runs, which a Codex sandbox refuses whenever the person's
  permission profile has a `deny` entry (`listen EPERM … tsx-501/<pid>.pipe`);
  the fix of 2026-12-19 runs them with `node --import tsx` instead, which has
  no socket but still compiles the TypeScript on every call. The lasting form
  is to compile them to JavaScript (keel already has `npm run build`) and have
  the shims run `node <file>.js`: no TypeScript compiler at run time, a faster
  start, and nothing `tsx` does that a sandbox can refuse. To decide: build at
  release (committed output, or a release step) or at install (`keel setup
  deps`), and how a clone in development keeps working without a build after
  each edit. Added at the user's request on 2026-12-19.

## ks-flow

- **Two writers adding to the same Desk card at the same moment can clash on its
  references.** A card's number comes from a transaction on
  `projects/<id>.nextDesk`, but an item's place on the card (`KS-D7.<n>`) is one
  past the highest the writer read. So two items written to one card at once (the
  master's pass and a link pasted on the board, say) can get the same `.n`, or a
  brand-new card can take two numbers. Nothing checks references for uniqueness.
  Noted 2026-12-15 (keel-board 0.29); fix with a per-card counter in a
  transaction, or a check in the `deskRefs` job that renumbers a clash once.

- **Each Mac's installed plugins drift apart, and the project's sources with
  them.** Since keel 2.16 a project's `linear`, `slack` and `grain` sources
  count only while their plugin is installed and switched on in the project
  (`scripts/project-context`). That is read per Mac, but every daemon writes
  its own answer to the shared `projects/<id>.sources`. Two Macs that differ
  (keel-grain on one only, say) rewrite the row back and forth, and the board
  and Briefing on one Mac go by what the other Mac has. Noted with the user on
  2026-12-15, to be addressed later: decide whether sources are per device
  (`devices/<id>` per project) or whose answer wins (the master device's), and
  whether the doctor or the board should say when the Macs differ.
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

- **After `/reload-plugins`, a session may keep running the old plugins'
  commands.** Claude Code puts each plugin's `bin/` folder on a session's PATH,
  and `/reload-plugins` adds the new version's folders without removing the old
  ones, which stay first. Seen on Mac B, 2026-12-18: the KarmaSuite master,
  started before that day's update and reloaded since, resolved
  `keel-board-dev` to keel-board 0.33.1's cache folder; its PATH held the old
  bin folders (keel-board 0.33.1, keel 2.20.1, ks-karmasuite, keel-linear/slack/
  grain 0.1.2) ahead of the new ones. The keel module's update reload therefore
  may leave sessions on old CLI code until they restart. To do: check where
  `~/.local/bin` (the Keel shims, which resolve the live copy) sits against
  those folders in a reloaded session, and whether a plugin `bin/` command
  shadows a shim; then either have the module restart a session after an
  update instead of reloading (`keel session restart`, at an idle moment),
  have the shims come first, or warn (status line, doctor) when a session's
  PATH holds a plugin folder older than the installed version. Noted with the
  user on 2026-12-18.

- **Updating belongs to keel, not keel-board.** Today keel-board drives it: its
  daemon checks for a release at most hourly (`keel setup update --check`), reads
  `meta/settings.releases`, and runs `keel-board update`, which calls `keel setup
  update --no-restart` for every Keel plugin and then rebuilds and restarts
  itself; the notice, the board banner and the doctor's `keel-board:release`
  line all come from keel-board too. So a Mac without keel-board (or with its
  daemon down) never updates Keel by itself, and keel-board, a plugin built on
  keel, carries keel's update. The user, 2026-12-18: keel is the core,
  everything attaches to it, not the other way round. To do: keel owns the
  schedule, the release check and the update of every plugin (its own scheduled
  job, not keel-board's daemon); a plugin hooks in for its part after an
  update (keel-board: rebuild and restart, through `keel-plugin.json`, as
  `events` do); keel-board's daemon keeps at most the store-wide release
  announcement, handed to keel's update, and its banner reads keel's result.
  Mind the Macs that update today through keel-board's daemon: the move must
  not leave a Mac with no updater for a release.

- **Remove the move to `~/.keel` once every Mac has moved.** The release that
  moved Keel's files (`docs/keel-home-plan.md`) carries code only for the move,
  asked for by the user on 2026-12-17 to be cleaned up after it. When both Macs
  show the new folders in `keel setup doctor` (`home`), and no session or
  worktree still runs a keel before 2.20 or a keel-board before 0.33:
  - Code: `keel-home-move.mjs` (both copies) and what calls it (`home_move` in
    `keel-setup`, step 1b of `ensure-setup.sh`, step 2d of keel-board's
    `bootstrap.sh`), the "old folder while only that one is there" rule in
    `keel-home.mjs` and `keel-home.sh`, the shim's line for the old config
    folder (and its version mark), and the doctor's `home` checks.
  - `bootstrap.sh`'s older one-time move from per-repo folders goes with it.
  - On each Mac: the links at `~/.config/keel`, `~/.claude/keel-time`,
    `~/.claude/plugins/data/keel-board/*`, and those inside `~/.keel` (`.env`,
    `board-settings.json`, `device.json`, `master` in keel-board's `data/`;
    `gcs.env`, `grain.env` in `config/`). Rebuild the board first: a build made
    before the move names its old folder.

- **Run each project's master in its own worktree.** Today the master runs in
  the project's main checkout, so it sees whatever branch and half-done work is
  there. Asked for by the user on 2026-12-17.
  1. **One worktree per project for the master**, made by Start master when it
     is missing. Git allows `main` in only one checkout, so it sits on the
     latest `origin/main` without a branch of its own.
  2. **Keeping it current:** the keel-master mod fetches and moves it to the
     latest `origin/main` before the first message and from time to time while
     the master is idle. When that fails it says so and changes nothing.
  3. **`keel-master` switched on only there**, with the master's variables, in
     the worktree's own `.claude/settings.local.json`, in place of
     `--plugin-dir` at every start. This changes today's "never installed" rule.

  Tested on 2026-12-17 (`claude plugin list`, Claude Code 2.1.351): a worktree
  reads the main checkout's `settings.local.json` and its own, and nothing flows
  back to the main checkout or to other worktrees. When both name a plugin, the
  main checkout wins. `claude plugin install --scope local` run in a worktree
  writes `keel-master: false` into the main checkout's file, so Keel has to
  remove that line and write the worktree's file itself. Claude's docs describe
  the worktree's own file only as one left by an earlier version, so check that
  it is still read before building on it.

- **Revisit the Keel rules: why they are so big, and what can go.**
  `plugins/keel/rules/keel-rules.md` is about 15,500 characters, in every
  session; the master gets about 9,500 more from its `instructions.md`. Asked
  for by the user on 2026-12-17. The size also breaks something today: a
  session not started by Keel's launcher (a plain `claude`, Claude Desktop)
  gets the rules from the SessionStart hook, and hook text is capped at 10,000
  characters, so it receives only a short preview and a file path (seen on
  2026-12-14: about 2,300 characters of 20.8 KB, the project's own rules
  included).
  1. **Go through each section** and ask who needs it. Half of the text is three
     sections: New sessions and Remote Control (3,400), Auto-mode: asking the
     master (2,300) and Peers (2,300). Auto-mode matters only while it is on.
  2. **Move what only some sessions need** to a skill or command that loads it
     when needed, and drop what the code already enforces or another file says.
  3. **Keep the rest short**: target under 10,000 characters together with a
     project's own rules, so the hook delivers them whole.

- **Test videos: find and create the missing data before testing, so no case
  is skipped.** Test runs sometimes skip a case because its data isn't there,
  when that data could have been created. keel-browser's `test-video` skill
  already says to check the data (step 1) and to create what's missing (step 2),
  but that isn't enough in practice. Asked for by the user on 2026-12-15:
  1. **A short research step before testing.** For every case: what data,
     settings and access it needs, whether the test environment has them, and,
     when not, how to make them (which page, seed or fixture tool, and what has
     to exist first).
  2. **Make the changes it finds,** for all the cases, and read them back,
     before the first recording starts.
  3. **Skipping is the last resort.** NOT RUN only for data that can't be
     created, with what was tried and why it failed.

  Keep today's limits: never in production, no more data than the cases need,
  everything created listed in `report.md`. To settle first: look at recent runs
  with NOT RUN cases to see why each was skipped, and whether the research
  belongs in the skill or earlier, in the plan's P0 **Data** lines.

- **Make Keel work in Cursor and Gemini CLI too: separate what is Claude Code's.**
  Codex comes first: `codex-support.md` has what was found, the agreed shape (one
  plugin, a folder per app) and the order. Check that shape against these two
  before fixing it. Keel is built on Claude Code throughout. To run it in Cursor, split each part into a
  core that knows no agent and an adapter per agent. First step: list what
  Cursor offers today for each row (rules, commands, hooks, MCP, CLI agent,
  transcripts) and decide per part: port, adapter, or Claude-only. What is
  Claude Code's today:
  - **Already portable:** the CLIs (`linear`, `slack`, `grain`, `keel-board`,
    `keel config`, `keel project`, `keel start*`), the keel-board store, board
    and daemon jobs that don't read Claude's files, the agent-browser MCP
    server, the workflow files (`state.yaml`, resources, handoffs) and project
    profiles.
  - **Packaging:** plugins and marketplaces (`.claude-plugin/`,
    `installed_plugins.json`, `known_marketplaces.json`), `keel root`'s
    resolver and the `~/.local/bin` shims, `keel setup` install/update/doctor,
    `claude plugin` commands, `.claude/settings.local.json` (switches, sandbox
    excludes, Keychain deny rules, `autoMemoryDirectory`, task list id).
  - **Prompts:** slash commands (`/keel:*`), skills, agents (subagent types,
    `SendMessage`), `rules/keel-rules.md` added by a SessionStart hook,
    `CLAUDE.md`.
  - **Hooks:** shell hooks (SessionStart, Stop, PreToolUse, WorktreeCreate,
    `time-log.sh`, notify-stop) and the function-hook modules (keel's status
    line and `/keel-project` pane, reload-plugins, phase/session guards;
    keel-master's request submitter and heartbeat), which have no Cursor
    counterpart.
  - **Launchers:** `keel session start`, `keel-claude`, `keel session restart`,
    `keel master start` (`claude` flags: `--plugin-dir`, `--settings`,
    `--rc`), tmux panes, peer names, Remote Control and cross-session messages
    (auto-mode's channel to the master, `keel-board peers`).
  - **keel-board's session data:** `~/.claude/projects/**/*.jsonl` ingest
    (cards' sessions, waits, activity, subagent transcripts),
    `~/.claude/sessions/<pid>.json` (live sessions), transcript backup and
    restore, the master session itself.
  - **Other:** usage limits from the status line (`rate_limits`; the throttle
    entry above depends on it), Plannotator's Inbox (a Claude Code mod), auto
    memory.
- **PocketBase: its security and technology gaps** (user, 2026-12-18: shelved; make the
  system work first). The list, what was tried and what was found to work:
  `docs/pocketbase-gaps.md`. In short: every collection open with no login, a web page may
  write (`--origins` doesn't stop it; a `pb_hooks` guard did in a scratch run), no live
  updates in the daemon on Node 24, no device message board, no TTL.
- **keel-messaging: a waiting message follows its ticket to another Mac** (second review,
  2026-12-18). A record's `device` is fixed when it is sent, so a message for a ticket or
  master that moves to another Mac before it is delivered waits on the old Mac. The new
  Mac's daemon would need to take over such records (e.g. when the card moves).
- **keel-messaging: deliver into Claude Code through Channels** (user, 2026-12-18; look
  again in a few weeks). Channels push an MCP server's events into a running session,
  queued like a peer's message, with no folder to check. Today a research preview: only
  plugins on Anthropic's or the organization's allowlist (`allowedChannelPlugins`,
  `channelsEnabled`), else `--dangerously-load-development-channels` on every start.
  When it is stable and a plugin of ours can register, replace the module's folder check.
  Docs: https://code.claude.com/docs/en/channels
- **TTLs for the whole store** (user, 2026-12-18). Records are kept by hand-written rules
  per collection today (device commands 30 days, the newest 10 master handoffs, …) or
  not cleaned at all. Decide one approach for every keel-board collection, Firestore TTL
  policies or the daemon's own sweep (PocketBase has no TTL), and how long each kind is
  kept: keel-messaging's messages first, then the rest.
- **Codex: what is still open:** the list is in `codex-support.md`, "Still pending".
- **Move the KarmaSuite leftovers out of the Keel plugins.** Keel should know
  no project, but KarmaSuite still shows up in ~80 files under `plugins/`
  (`git grep -il "karmasuite\|ks-docs\|ks-karmasuite\|karmie" -- plugins`).
  The user moves them out; each goes to `ks-karmasuite` (or its profile) or
  becomes a profile field. The biggest:
  - **keel commands:** `implement-plan.md` (the "Update ks-docs" step),
    `project-manager.md`, `create_plan.md`, `create_pr.md`,
    `user-context-generator.md`, `research_codebase.md`
    and the `codebase-pattern-finder` agent.
  - **keel scripts:** `keel setup`, `scripts/README.md`, `keel worktree remove`,
    `keel-start-ticket.ts`, the state schemas, and
    `KEEL_PROJECT_ROOT_PATH` (the "KarmaSuite checkout" that keel-board, the
    master launchers and the plugin finder still follow instead of the project
    list).
  - **keel-master:** the `docs-review` skill and its reviewer (all about
    ks-docs).
  - **keel-board:** `src/lib/ksroot.ts`, `update.ts`, `daemon.ts`.
  - **keel-browser:** `AGENT_BROWSER_RESTORE=karmasuite` and the `ks-browser`
    namespace and Keychain item in `scripts/agent-browser-mcp`.

  Leave the migration code (`migrate-from-ks*`, the `ks` → `keel` renames) and
  test fixtures that only use the name as sample data.
- **Streaming in the Slack CLI: listen to Slack events and react.** Today
  `slack` only calls the Web API on demand. Add a long-running mode (e.g.
  `slack listen`) that subscribes to events (messages in a channel or thread,
  mentions, reactions, files shared) and either prints them as a stream (one
  JSON line per event, for an agent or script to follow) or runs a handler per
  event. Open:
  - **Transport:** Socket Mode needs an app-level token (`xapp-`, scope
    `connections:write`) and the app's event subscriptions switched on; a new
    secret for `keel config secret slack.…`. The Events API over HTTP needs a
    public URL, so it doesn't fit a Mac.
  - **Who runs it:** a session's own background process, or keel-board's
    daemon (always on, could hand events to the master the way Briefing
    requests go), and how a reaction reaches a session.
  - **Sandbox:** a long-lived `slack` call must still be the bare first word
    of its Bash call (the exclusion rule).
- **Load ks-docs' `CLAUDE.md` for agents that work in ks-docs.** Docs writers
  skip it, even though the writer's prompt says to read it first. Claude Code
  loads a nested `CLAUDE.md` only under the session's working directory, and
  `~/git/ks-docs` lies outside the karmasuite checkout, so it is never loaded
  on its own (a `content/CLAUDE.md` would not load either). Two options:
  - **A ks hook (preferred):** the first time an agent reads, greps or edits
    under `~/git/ks-docs` (tracked per agent id), add the rulebook to its
    context. It acts like the native nested load, reaches subagents and plain
    `claude` sessions, and costs nothing in sessions that never touch ks-docs.
  - **`keel session start` launcher:** `--add-dir ~/git/ks-docs` with
    `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`. Built-in, but it loads
    the rulebook into every karmasuite session at start, and only in
    `keel session start` sessions.

- **Try `linear issue batch-update --state` on real tickets.** The single-ticket
  fix that keeps an issue's place in the manual order is verified (KAR-13002);
  the batch path, which puts back the place of each issue the new state moved,
  is not.

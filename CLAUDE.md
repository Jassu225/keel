# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A monorepo for Claude Code plugins:

- **`keel`** — phased development workflows, which orchestrate a 10-phase software project lifecycle using slash commands, specialized agents, and Linear integration. In `claude-keel` sessions it also draws the workflow in the UI through a function-hook module (`hooks/register.tsx`): ticket and phase pills under the prompt (the shell statusline keeps session, context and branch) and a `/keel-project` pane (live Linear status, each PR's Vercel preview, engaged time per phase and in total). Its `time-log.sh` hook logs session events per ticket to `~/.claude/keel-time/`, and `keel-time` turns them into time spent (engaged and agent, by phase and day; gaps over 10 min count as away).
- **`keel-board`** — a per-project Kanban board over your Claude Code sessions (an always-on launchd daemon ingests session JSONL + workflow `state.yaml` into the store: Firestore in GCP project `ks-flow`, `(default)` database shared with ks-works, flat collections at its root (no per-project level), read and written only through the Admin SDK, the board's browser fed by its server over SSE; the live security rules are deny-all for every client (`firestore.rules`; ks-works also uses only the Admin SDK), and a rules deploy replaces the whole shared database's ruleset, so never deploy anything but that deny-all; PocketBase stays an option for one Mac (a PocketBase board is that Mac only), and `keel-board store-switch --go --project <id> --credentials <key.json>`, typed by a person in a terminal on such a Mac (it asks once, no `--yes`), moves it onto the shared Firestore: `src/lib/store-switch.ts` copies what the daemon cannot rebuild, reading both stores again after the yes (it only adds: a row whose id the database has is left as it is and never compared, because Briefing items and daily logs have the same ids on every Mac and a replace could undo an archive; nothing is ever deleted in either store, so there is no lock, journal or undo and a second run is safe), hands `keel-setup` an absolute key path (`~/` kept as typed), creates `meta/settings` only on a database that has neither `meta/settings` nor `meta/project`, writes `.env` last through `keel-setup store firestore` (key, project, mode, then `DB_PROVIDER`), reads the file back, and runs `keel-board restart`; never add a delete, a replace, an "exact" import or an automatic move to it. One board spans **several devices** (Macs), each with its own daemon and board on the same store: `devices/<id>` holds each one's record (id = a hash of the hardware id, never the raw id; `KEEL_DEVICE_ID` overrides), `meta/settings` the settings every device shares (Briefing, Notes, Reminders, GCS archive, transcript backup) and `masters` (each project's master device and stopped flag; `masterDeviceId`/`masterProjectId` are retired, kept for older code) (`meta/project` is retired). Each card belongs to one device (`deviceId`, no takeover): a device backs up, removes, restores (except removed cards) and refreshes only its own; `keel-start-ticket` refuses a ticket still on another device and moves it once removed there (`keel-board card-owner|card-move`; `keel-board device-id`). A store from before devices needs the one-time backfill (`scripts/one-off/backfill-devices.ts`, `--dry-run` first; it finds the configured data dir, `--data-dir` overrides) before a second device starts. Switching a project's master device (Settings → Masters) leaves the old master session running: its daemon only stops supervising it. Reminders fire on every device (local `reminders-fired.json`); a project's Desk notices only on its master device (`master/<projectId>/notices.json`). **Versioning:** `meta/settings` holds `schemaVersion` (the data format, `SCHEMA_VERSION` in `src/lib/versioning.ts`; raise it only for a change older code would break) and `version` (keel-board's `plugin.json` version, also each device's `daemonVersion`), raised by a newer daemon on start, only upward, never by a dev build (a clone off `main` or with uncommitted changes); a device behind on the data format drops every store write (never queued) and its board goes read-only (409s); each daemon also checks for a new Keel release itself, at most hourly (`keel-setup update --check`; never a dev build), and at once when `meta/settings.releases` (each plugin's newest pushed version, raised only upward by a daemon running from a clone on a clean, pushed `main`: `lib/release-announce.ts`) names a plugin newer than its own, or when an installed version changed since its last check; behind on either or with a new release, its daemon runs `keel-board update` itself (always on, at most hourly; the fetch is `keel-setup update`, another update running = `busy`, retried, not a failure) and it is reported by a macOS notice, a banner on every board, the SessionStart line and `keel-setup doctor` (`keel-board:version`, `keel-board:release`). **No timed Firestore reads:** the daemon follows each collection its jobs need with one snapshot listener (`src/lib/live-mirror.ts`, `live-sources.ts`) and the jobs read memory; its one 15 s timer re-attaches a stopped listener (backoff 15 s → 15 min) and runs the due jobs (every interval a multiple of 15 s); the board's polled routes read only the daemon's files (`backup-status.json`, `devices.json`, `errors.json`), never the store; each device's problems (a stopped listener, a failing job) go to `<dataDir>/errors.json`, a macOS notice, the board's **Errors** page (`/errors`, a ⚠ in the header that turns red with the count) and `keel-setup doctor` (`keel-board:errors`). Offline, writes wait in `<dataDir>/outbox/` and the daemon syncs them; a Next.js 16 board renders it live, answering only this Mac: it listens on `127.0.0.1`, and `web/proxy.ts` refuses a foreign `Host` (DNS rebinding) and any write or `/api/` call from another origin (CSRF); never bind it wider or drop that check, since it has no login and its actions run commands), plus macOS notifications when a session blocks. Also has a per-card/per-session **reminder** system (daily re-nag, overdue red glow), and **transcript backup** — Claude Code prunes `~/.claude/projects/**/*.jsonl` at 30 days, so a daily sweep (plus per-card and toolbar buttons) archives each session file, the unit's workflow and its time log to GCS, and cards (Done tickets included: they move to a **Done** column, the last of each lane, in the same card form; **show removed** adds those whose worktree is gone) offer a Restore when the bucket holds sessions this machine no longer has — a confirm dialog can also bring back the unit's workflow folder; time logs are merged, never replaced, on both backup and restore. The upload index and the run history live in the store (`backupUnits` / `backupRuns`; PocketBase `backup_units` / `backup_runs`); the **Activity Log** page (`/activity`, formerly Backups; `/backups` redirects) lists every background run with its type — Backup (each run and what it uploaded), Briefing, Log-in / Log-off (`briefing_runs`) and Master (the daemon's starts/restarts of the master and requests sent to it, store collection `master_events`). Each card shows its Linear status as a ribbon in Linear's colour; each daemon re-reads its own tickets (every live worktree, Done ones too, so a reopened ticket moves back) from Linear every 3 minutes in one `linear issue batch-get` call (the ribbon's ↻ refreshes the whole card now: worktree, state.yaml, Linear, sessions, backup status). Remove (a worktree; on every card with one) always asks to confirm first, with a warning when the ticket is still open. The daemon also records each card's live Claude process from `~/.claude/sessions/<pid>.json`, matched by cwd (`liveSessions`/`activeSession`: pid, session id, tmux pane), and `keel-board session <unit> --json` reads it back; every Claude session running on the device (carded or not: peer name, Remote Control id, ticket, title, busy/idle, waiting) is published as `devices/<id>.sessions`, and `keel-board peers [--md]` prints them for every device as one table (what agents show when asked for peers). **Message board:** `keel-board device-run <device> <command> [<arg>] [--from <who>] [--wait]` posts `deviceCommands/{uid}`.
- **Commands:** `ping`, `start-ticket KAR-123 [--auto]`, `new-session <checkout or worktree>`, `restart-session KAR-123`, `backup [unit]`, `auto <unit> on|off` (`src/lib/device-commands.ts`). `keel-board master-address [--json]` gives the project's master session's Remote Control address (auto-mode questions).
- **Running:** that device's daemon follows its own commands with one listener, takes each once (a transaction), runs it through the login shell and writes the outcome back.
- **Other endings:** refused (a bad argument), expired (still queued after 15 min); commands are kept 30 days.
- **No free text:** whoever holds the store key must not be able to give a Claude session its first message, so a new session starts with the project-manager prompt or none.
- **Where to see them:** the board's **Commands** page (`/commands`) and `keel-board commands`.
- **Who uses it:** the master and the Keel rules use it instead of asking a peer session to do errands. It also reads the **Plannotator Inbox**'s files (`~/.plannotator/inbox/projects/*/`, read-only; `src/lib/inbox.ts`): a card whose agent asked in the Inbox shows a diagonal **NEEDS YOU** sash (red when the agent stopped on you), one row per thread linked to it, waits on you (`⏳ waiting: Inbox`) and sends a notice. Threads join cards by Claude session id only. On another device's card, the Inbox links open this device's own Inbox at the thread when the two Inboxes are linked (Plannotator's linked machines over Tailscale; each daemon publishes `devices/<id>.inboxId` and `inboxLinks` from `inbox/machines.json`, ids only); otherwise they're plain rows. There is no guard on Inbox calls: Claude Code runs no plugin `PreToolUse` hook for plannotator's in-process `plannotator_inbox` tool (the mod answers it without `next(e)`), so the earlier `inbox-guard.mjs` was removed (see the keel-board README, "No guard on Inbox calls"). Long-running board actions (backup, restore, remove) each stream into their own bottom-right panel, kept above every page, with a **See logs** button beside the action once hidden. Self-bootstrapping. See `plugins/keel-board/README.md`.
- **Check for updates** (board toolbar): `keel-setup update --check` now; **Update now** runs `keel-board update` detached, its log in a bottom-right panel; the board restarts and the page reloads.
- **keel-board Desk** — a `/desk` page (the board's tabs are Board · Desk · Activity Log · Commands; `/briefing`, `/daily` and `/notes` redirect to it) of what needs you, on every project and filtered to the selected one: each entry is a Briefing item with a `projectId`, tagged **Slack** (has `source`: the master's pass over the Slack messages that need you — asks, your promises, FYI — or a Slack link pasted in `+ Add`) or **Typed** (no `source`, made with `+ Add`, `createdBy: 'you'`, ids `typed:<uuid>`; with no due time it is an FYI). Each has a due time that escalates calm → warm → hot → overdue; weekend arrivals start their clock Monday 09:00; only you archive; one card per Slack thread (items store the exact message link and the thread's root link). Slack works for a project only when Settings → Briefing is on and its profile names `slack` in its sources (each daemon publishes them as `projects/<id>.sources`, refreshed every 5 min). `keel-board briefing add` stamps `projectId` from the current folder's project and refuses outside a listed project; `context` and `find` read only that project's items. Notes are gone (old ones stay in the store; `scripts/one-off/notes-to-desk.ts --project <id> [--dry-run]` moves them once, by hand, after both Macs run 0.14.0), and so is the Daily log (existing logs stay in the store). Store data format 4 (one master per project, keel-board 0.15): an older device goes read-only until it updates. The design and the contract between the parts is `plugins/keel-board/docs/briefing.md`. Off by default (`/settings` → Briefing).
- **`keel-master`** — the master session's plugin, one master **per project**, loaded only by `plugins/keel/scripts/claude-keel-master --project <id>` (`keel-claude --local-plugin keel-master`: never installed, on any machine; the launcher loads it for that session only with `--plugin-dir` from the keel marketplace's copy of the repo (a clone: its own folder), so moving a master to another device needs no install; enabling it with `--settings` made Claude Code install it user-wide, and an installed copy blocks the `--plugin-dir` one, so the doctor warns about any install of it). Each project's master runs in its main checkout (the first existing root in `~/.config/keel/projects.json`; `lib/master-project.sh`), on the device chosen for it in keel-board Settings → Masters, in its own tmux session `<project name>-master` (`karmasuite-master`, `agent-works-master`: also its peer name and Remote Control name), shown by one viewer window per project — `keel-master-view <master dir> <session>`, a self-reattaching `tmux attach` in Ghostty or Terminal.app that the launcher opens when none runs for that project. Without `--project` the launcher uses `$KEEL_MASTER_PROJECT`, else the folder's project. It exports `KEEL_MASTER_DIR` (`<keel-board dataDir>/master/<project id>/`: session.json, heartbeat, requests, handoffs and the rest; nothing sits in `master/` itself any more), `KEEL_MASTER_HANDOFFS` (`$KEEL_MASTER_DIR/handoffs`, no longer under the project's `workflow/`; every device's daemon uploads them to the store's `masterHandoffs` (newest 10 per project, files under 512 KB) and the master device's daemon writes the missing ones back, never overwriting, so a moved master keeps them: keel-board 0.16, `src/lib/master-handoffs.ts`), `KEEL_MASTER_PROJECT` and `KEEL_MASTER_PROJECT_NAME`. Skills `/keel-master:start` (its first message: read the newest master handoff — never "Let's resume working on this project", which in karmasuite means resume a ticket), `delegate` (a master starts sessions only when the user asks it for work: it plans, splits when it splits cleanly, starts them with `keel-start-ticket` / `keel-start` on its own Mac or `keel-board device-run <device> start-ticket|new-session` on another, follows them through `keel-board peers` and messages, and reports through the Plannotator Inbox), `briefing` (only where Briefing applies: on, and the project's profile names a source it has a step for, Slack today; triggers `schedule`, `catchup`, `button`, `manual`), `restart`, `stop` (a handoff, then `claude-keel-restart --master --stop`: the board's Stop master), `docs-review` (a strict, report-only review of the pending ks-docs changes before the user commits them), `approve-plan` (an auto-mode session's plan: approve, or changes with reasons); it also answers auto-mode sessions' `[auto <unit>] question|skip?|plan` messages (subagents for anything not trivial, the Inbox when unsure); its mod submits request files from `<keel-board dataDir>/master/<project id>/requests/` (that device's daemon at 00/06/12/18, board's Brief me / Restart / Stop; another device's board sends a `masterRequests` doc or a settings change the master device's daemon turns into one) as turns when idle. It writes to the board only through `keel-board briefing …` and `keel-board device-run` (no archive command). `claude-keel-restart --master [--project <id>] [--stop] [--force]` restarts or ends it in place; a master is off until someone presses Start on the board (a new or moved master starts stopped); the master device's keel-board daemon never starts or restarts one on its own: a master that is gone (crash, exit, reboot, failed start) is marked stopped and stays down until Start (one catch-up run). See `plugins/keel-master/README.md`.
- **Project profiles live outside this repo.** KarmaSuite's (`ks-karmasuite`: its `profile.json`, rules, format/lint/type-check hooks, skills, deploy, Slack templates, Neon connections and guard; and the `ks-suite` bundle) are in https://github.com/karmasuite/ks, marketplace `karmasuite`. Keel finds a profile plugin in any known marketplace. Never put a KarmaSuite value or script into this repo.
- **`keel-browser`** — browser testing, loaded only on demand (`claude-keel-test`, i.e. `keel-claude --local-plugin keel-browser`; `defaultEnabled: false`, never always-on). Bundles the [agent-browser](https://agent-browser.dev) MCP server (pinned, via `npx`; its own Chrome with a clean profile, never the user's; one browser session per checkout through `AGENT_BROWSER_SESSION`, and a saved sign-in per checkout through `AGENT_BROWSER_RESTORE`, encrypted with a key the launcher keeps in the login Keychain: on a non-local app the user signs in themselves, in a visible window) and the `test-video` skill: a test run recorded with a title card before each check and a PASS/FAIL banner after it, then `finish-video.mjs` (ffmpeg) cuts the still stretches and adds one MP4 chapter per check. Output goes to `.keel-test-runs/<ticket number>/` in the checkout unless the caller names a folder. See `plugins/keel-browser/README.md`.

## Repository Structure

```
├── .claude-plugin/marketplace.json   # Plugin marketplace listing
├── plugins/
│   └── keel/                         # Keel plugin
│       ├── .claude-plugin/plugin.json
│       ├── commands/                  # Slash commands (/keel:command-name)
│       ├── agents/                    # Specialized subagents
│       ├── hooks/hooks.json           # Quality hooks (format, lint) + function-hook modules
│       ├── hooks/register.tsx         # The plugin's one function-hook module (a plugin gets one): statusline + project pane
│       ├── hooks/statusline/          # Statusline logic: workflow parse, usage figures (drawn in the prompt's hint line)
│       ├── hooks/project/             # Project pane logic (/keel-project): ticket, phases, Slack threads, PRs, docs
│       ├── types/index.d.ts           # The mod's $.state contract (named in plugin.json "types")
│       ├── skills/                    # Skills (grain-cli, setup, config, start-ticket)
│       ├── stash/skills/              # Coding standards reference (stashed)
│       ├── scripts/                   # CLI tools and scripts
│       ├── rules/keel-rules.md        # Plugin-level rules
│       ├── init / init-dev            # Setup scripts
│       └── .config                    # Project root path
│   └── keel-board/                   # Session Kanban board plugin
│       ├── src/                       # Ingester daemon (TypeScript)
│       ├── web/                       # Next.js board UI
│       ├── bin/keel-board             # CLI (start/open/close/stop/status)
│       ├── scripts/bootstrap.sh       # Self-bootstrap (deps, daemon build, launchd)
│       ├── pocketbase/pb_migrations/  # Local store schema
│       └── README.md                  # Full plugin docs
│   └── keel-master/                  # Master session: Briefing skills + wake-up mod
│       ├── hooks/register.ts          # Submits request files as turns; heartbeat
│       ├── skills/                    # start, briefing, restart, docs-review
│       ├── stash/skills/              # log-in, log-off (stashed, not loaded)
│       └── instructions.md            # Master rules, sent as prompt.submit context (prompt.compose is guard-skipped)
│   └── keel-browser/                 # On-demand browser testing (--local-plugin keel-browser)
│       ├── .mcp.json                  # agent-browser MCP server → scripts/agent-browser-mcp
│       └── skills/test-video/         # Test-run video: title-card.js, finish-video.mjs
├── CLAUDE.md
└── README.md
```

## Setup

- **Install** (per project, never user-wide): in the KarmaSuite checkout, `claude plugin marketplace add https://github.com/Jassu225/keel` then `https://github.com/karmasuite/ks`, `claude plugin install --scope local ks-suite@karmasuite` (keel + keel-board + ks-karmasuite; `keel-master` and `keel-browser` are never installed: their launchers load them on demand from the marketplace's copy), then `/keel:setup` in Claude. The switch lives in that checkout's gitignored `.claude/settings.local.json`; `create-worktree` copies it into new worktrees and `keel-setup apply` adds it to existing ones.
- **Development**: `plugins/keel/init-dev` — loads this clone as the `keel` directory marketplace (plugins read in place; edits apply on `/reload-plugins`), installs the CLI dependencies, and runs `scripts/keel-setup apply` (config folder, plugin registry, `~/.local/bin` shims + PATH line, legacy config import) and `keel-setup claude-settings` (sandbox excludes, Keychain deny rules).

Both end in the same state, checked by `keel-setup doctor`. **Updating**: `keel-setup update` (`--check` only looks) brings every Keel plugin to the newest release — installed, each out-of-date install entry (the checkout through `claude plugin update`; a worktree's own local entry, which Claude writes at its first session there at the version of that day, without `auto`, and which `claude plugin update` can't reach since it takes the first local entry whatever the cwd, is brought level with the checkout's in `installed_plugins.json`); a clone, `git pull --ff-only` on a clean `main` — then rewrites the shims, installs the new copy's CLI dependencies (`keel-setup deps`, also run by `apply` and the doctor's fix: an installed copy shares one install in Claude's plugin data dir, linked as `scripts/node_modules`) and restarts keel-board; keel-board's daemon runs it on its own when a release is out. Open sessions then reload themselves: the keel module runs `/reload-plugins` at an idle moment when the installed keel / keel-board (/ keel-master) version differs from the one it loaded, else shows a "run /reload-plugins" pill. In `/keel:setup`, Claude runs every fix that goes through a sandbox-excluded Keel command itself, asking first when it installs something (`keel-setup tools`: the missing tools, with Homebrew) or changes a file outside `~/.config/keel`; `keel-setup version` shows each plugin's version (the commands', Claude's, the marketplace's newest) and keel-board's daemon and store; the user types only tokens (`keel-config secret`), the first `keel-setup claude-settings --self`, plugin installs and Homebrew itself. Plannotator (plan and code review, and its Inbox, which keel-board shows on the cards) is optional and suggested by setup: the doctor's `plannotator` check looks for its binary and its user-scope plugin `plannotator@plannotator`, and the user installs both (its installer downloads from plannotator.ai; setup never runs it). With 2+ Macs on the keel-board board, the `tailscale`, `plannotator:tailnet` and `plannotator:linked` checks guide one Inbox across the Macs. That needs Tailscale with one account, the Inbox published on the tailnet (its own setting), and the Inboxes linked once with a code (`plannotator inbox link`), after which each shows both Macs' threads; all of it is the user's to do. **Shared memory** is optional too, suggested from 2+ Macs (doctor `memory`, `memory:project`, `memory:projects`): Claude Code's auto memory is per Mac and has no remote form, so `keel-setup memory init <private repo URL>` clones a repo to `~/git/claude-memory` (`keel.KEEL_MEMORY_DIR`) and `keel-setup memory link [<project>…]` moves a project's memories in (merged, never overwriting, home paths as `~/`), setting `autoMemoryDirectory` (the `~/` form) in its `.claude/settings.local.json`, carried into worktrees; keel-board's daemon syncs it (`src/lib/memory-sync.ts`: a watcher on every file in the clone but `.git/`, a sync 2 min after the last change on the 15 s clock, a pull when another device's `devices/<id>.memoryHead` is new, no periodic fetch). The Keel status line is optional and suggested by setup: `keel-setup statusline` sets it in the KarmaSuite checkout's `.claude/settings.local.json` only (copied to its worktrees), never user-wide. Remote Control in the project is optional too, suggested once 2+ devices share the keel-board board (so agents on different Macs can message each other): `keel-setup remote-control` sets `keel.KEEL_REMOTE_CONTROL=1`, and `claude-keel` then starts Claude with `--rc` (Claude has no per-project setting that can turn it on); it also offers to remove the `claude` shell function earlier versions wrote (the doctor warns while it is there). A plain `claude` (and the desktop app, IDEs) gets the plugins, the Keel rules (the keel SessionStart hook adds `rules/keel-rules.md` as context), a task list per worktree (`create-worktree` writes `env.CLAUDE_CODE_TASK_LIST_ID` into the worktree's `.claude/settings.local.json`), `WorktreeCreate` through `create-worktree` for ticket names, and the tokens. **`claude-keel` is the command to start Claude in the KarmaSuite checkout**: on top of that it names the session (peer name `<device label>:<unit>`, e.g. `B:KAR-123`, once 2+ Macs share the keel-board board, from `<keel-board dataDir>/device.json`; else the unit; `keel-master` stays unprefixed), turns Remote Control on when configured, and loads on-demand plugins (`--local-plugin`); `claude-keel --dir <dir> [--pane <pane>]` starts one in another folder alongside this one (a new tmux window, opened in the background, or that pane); "a new session" means that, never replacing the current one (only `claude-keel-restart` does, and only when the user asks; a peer's message never authorizes it), `claude-keel-start <dir>` / `claude-start <dir>` open a folder in a brand-new Ghostty window (a claude-keel session / plain `claude`), and `claude-keel-restart [--rc]` swaps a ticket's session for a fresh one. It runs `scripts/keel-claude` (not on PATH), the launcher behind `claude-keel-restart`, `claude-keel-master`, `claude-keel-test`, `keel-start-ticket`. Plugins find each other with `keel-root <plugin>` (never relative paths), resolved live on every call from Claude Code's own `known_marketplaces.json` and `installed_plugins.json`: `KEEL_ROOT_<NAME>`, a directory marketplace's folder (any marketplace, `keel` first: a project's profile plugin, such as `ks-karmasuite`, comes from its own), the install entry for the cwd's project, then the KarmaSuite checkout's, user scope, highest version; `~/.config/keel/plugins.json` keeps only clone roots; never store a plugin-cache path. The `~/.local/bin` shims carry the same resolver (`# keel-shim v2`; the keel SessionStart rewrites older ones). `keel-board`, `keel-master` and `keel-browser` declare `"dependencies"` on `keel`.

### Code Review

Automated code review is **built in** — run `/code-review` after creating a PR (no plugin to enable). Pass `--comment` to post findings as inline PR comments, or `--fix` to apply them.

### Serena MCP (Semantic Code Analysis) — register it normally

Serena is a **normally registered MCP server** (your own MCP config), so every session has it — no special launcher.

`claude-ks-serena`, which injected Serena per-session with `--mcp-config`, is removed. Don't bring it back: a `--mcp-config` server does not reach a subagent whose frontmatter declares a `tools:` list, so the research agents never actually got Serena that way.

## Build & CLI Commands

```bash
# Install dependencies
cd plugins/keel/scripts && npm install

# Build TypeScript CLI tools
cd plugins/keel/scripts && npm run build

# Run Linear CLI directly
npx tsx plugins/keel/scripts/linear-cli.ts --help
npx tsx plugins/keel/scripts/linear-cli.ts issue get KAR-123

# Run Grain CLI directly (meeting recordings, transcripts, webhooks)
npx tsx plugins/keel/scripts/grain-cli.ts --help
npx tsx plugins/keel/scripts/grain-cli.ts recording list --after 2026-08-01 -i ai_summary

# Time spent on a ticket (from the time-log.sh hook's events)
plugins/keel/scripts/keel-time KAR-123          # or no argument: this checkout's unit; --all for every unit

# Swap a ticket's session for a fresh one (same tmux pane, project-manager
# prompt first; --rc: with Remote Control); claude-keel --dir <dir> [--pane <pane>]
# starts a session in another folder
plugins/keel/scripts/claude-keel-restart [KAR-123] [--rc] [--dry-run]

# Machine helpers (sandbox-excluded; see plugins/keel/scripts/README.md, "Machine helpers")
plugins/keel/scripts/quit-chrome              # quit Chrome cleanly, verify it exited
plugins/keel/scripts/mem-info [N]             # memory pressure, usage breakdown, swap, top N processes

# The projects Keel works in on this Mac (docs/multi-project-design.md). The keel
# plugin's hooks follow this list (lib/project.sh); keel-board, the master launchers
# and the plugin finder still follow KEEL_PROJECT_ROOT_PATH
plugins/keel/scripts/keel-project add|remove|list|show|id|root|is|profile

# Start a unit of work in the current project: plain words, a backlog entry, or an
# item of a source its profile describes (KarmaSuite: a Linear ticket). No questions asked
plugins/keel/scripts/keel-start "<what to do>" | --backlog "<entry>" | <item> [--no-launch]

# Initialize a project workflow from Linear
npx tsx plugins/keel/scripts/keel-start-project.ts <linear-project-url> [output-path]

# KarmaSuite's quality checks are its plugin's own (plugins/ks-karmasuite/scripts/quality-*.sh, in the KS repo)
```

## Key Slash Commands

| Command | Purpose |
|---------|---------|
| `/keel:project-manager` | Orchestrate full 10-phase lifecycle |
| `/keel:linear` | All Linear operations (issues, projects, comments) |
| `/keel:research_codebase` | Generate living codebase research document |
| `/keel:create_plan` | Implementation planning (PLAN MODE — no code changes) |
| `/keel:implement-plan` | Execute an approved implementation plan |
| `/keel:create_pr` | Create PRs with Linear ticket references |
| `/keel:gh-cli` | GitHub CLI — view PRs, comments, reviews, CI checks, stacked PRs (`gh stack`) |
| `/keel:slack` | All Slack operations — messages, thread reading, channels, users, user groups, files, search, reactions, pins, status |
| `/keel:start` | Start a unit of work from plain words or a backlog entry (`keel-start`) |
| `/keel:auto` | Auto-mode for this ticket: `on`, `off` or `status` (the `auto` block in `state.yaml`) |
| `/keel:create-user-stories` | Generate user stories from a PRD |
| `/keel:build-prototype` | Build React prototype from PRD |
| `/keel:write-tad` | Write Technical Architecture Document |
| `/keel:prd-to-linear-tickets` | Convert PRD into Linear tickets |
| `/keel-project` | Pane with the checkout's workflow: ticket, phases, Slack threads, PRs, worktree (also the statusline's `≡ more`) |
| `/code-review` | Automated PR code review (built-in) |

## Agents

Research agents are **documentarians** — they describe what exists in the codebase without suggesting improvements or identifying problems. Other agents have active roles.

| Agent | Purpose |
|-------|---------|
| `keel:codebase-locator` | Find WHERE files live (file discovery, read-only) |
| `keel:codebase-analyzer` | Explain HOW code works (implementation details, read-only) |
| `keel:codebase-pattern-finder` | Show existing patterns and usage examples (read-only) |
| `keel:code-simplifier` | Refine code for clarity (has edit access) |
| `keel:web-search-researcher` | External research via web search |
| `keel:grain-recording-watcher` | Watch a Grain meeting recording and report what was said **and shown** — locates the call, narrows to the relevant window from the transcript, runs `grain recording watch`, reads the keyframes, and leaves a `findings-*.md` report next to the analysis. Runs headless: clarify which call/window first, and it pauses with an `AWAITING APPROVAL` cost estimate before downloading — relay it and reply with `SendMessage` |

The research agents also hold `SendMessage`, so a follow-up question can be sent to a still-running agent instead of re-spawning it and losing its context. `grain-recording-watcher` depends on this: it pauses for watch approval and resumes from the message you send back.

## Skills

Skills live in `plugins/keel/skills/<name>/SKILL.md` (KarmaSuite's own, the first two below, in the KS repo's `plugins/ks-karmasuite/skills/`) and load automatically when their `description` matches the task — no manifest entry, no explicit invocation required.

| Skill | Purpose |
|-------|---------|
| `add-page-ai-chat` | Wire a data-modifying Karmie AI chat onto a KarmaSuite page — new `ReportAgentKind` + handler, tRPC→`*Core` extraction, AI tools, FAB/drawer wiring, and (for document-interpreting agents) an uploaded Anthropic Agent Skill |
| `create-report-agent` | Build and iterate a KarmaSuite report agent that reproduces a customer's grant report — intake questions, probes, ground-truth reconstruction, ruleset authoring, the run→score→fix loop, replay validation, prod cutover. Configuration only, no repo changes |
| `start` | Start a unit of work that is not a tracker ticket: `keel-start` with the user's words or a backlog entry, then a session in its worktree |
| `grain-cli` | Operate the `grain` CLI (`plugins/keel/scripts/grain-cli.ts`) for anything Grain — list/search calls, transcripts, AI summaries and action items, `recording export` to archive media+subtitles, `recording watch` to see what was on screen via claude-real-video, tag/share, webhooks. Loads on any mention of Grain, a call/meeting recording, a meeting transcript or summary, or a grain.com link. `references/cli-reference.md` is the per-command flag/output/cost reference |

## Three Workflow Types

**Project Workflow** (all 10 phases): Full feature development from concept to implementation. Started via `keel-start-project.ts` with a `project` key in state.yaml.

**Ticket Workflow** (phases 1, 2, 9, 10 only): Quick turnaround for specific Linear tickets. Started via `keel-start-ticket.ts` with a `ticket` key in state.yaml. Skips phases 3-8 since requirements are already defined.

**Unit Workflow** (phases 1, 2, 9, 10 only): work that did not come from a tracker. Started via `keel-start` (`"<words>"` or `--backlog "<entry>"`) with a `unit` key in state.yaml (`unit-state.schema.json`), under `workflow/{username}/units/{id}/`. `unit:` has `identifier`, `name` and `url` like a ticket, plus `description` and `source` (`kind`: `prompt`, `backlog` or a source of the profile; `ref`; `url`), so every reader of a ticket's file reads it: `scripts/workflow-unit`, `hooks/statusline/workflow.ts` and `hooks/project/info.ts` treat it as a ticket without a link, and keel-board reads a file with neither `ticket:` nor `project:` by its folder name, the unit's id. In the session `/keel:project-manager` follows its "Unit Workflow" rules: context from the request and the project's sources (`sources` in its profile, each with a `use` text for the agent), no Linear or Slack step unless a source offers it, the knowledge base only when the profile has `knowledge.path`. A ticket's state.yaml is never written in the new shape.

**Auto-mode** (per ticket, `docs/auto-mode-plan.md`): `auto: { on, since, by }` at the top of `state.yaml`, set by `/keel:auto on|off` (it runs `keel-board auto on|off|status`), `keel-start-ticket --auto` (`device-run <device> start-ticket KAR-123 --auto`), or the AUTO switch on the board card (another Mac's card: the `auto` device command). After Phase 1 nobody waits on the user: questions, phase skips and the plan go to the project's master over Remote Control (`keel-board master-address --json`; the channel is keel-rules' "Auto-mode: asking the master"; no reachable master or no reply in 20 min → the Inbox); its restarts (phase boundaries, the keel mod's 40% context nudge) add `--rc` and `--local-plugin keel-browser`; it ends with PR → the profile's `review.loop` → the plan's P0 requirements tested with keel-browser `test-video` → an Inbox report, never merging or releasing. Auto on lifts the worktree's `git commit` / `git push` ask rules from its `.claude/settings.local.json` (recorded as `auto.lifted_ask`, put back by auto off). **In every mode** Phase 9 runs in its own session (not Phase 1's or 2's) and Phase 10 in its own (not Phase 9's, unless 9 was skipped): each phase records `session` (`$CLAUDE_CODE_SESSION_ID`) in `state.yaml`, and the keel mod refuses `/keel:create_plan` / `/keel:implement-plan` in the wrong session.

**Restarting is not a reset.** Re-running `keel-start-ticket` on a ticket that already has a `state.yaml` (a reopened ticket) refreshes only the `ticket:` block from Linear and keeps `phases[]`, `prs[]`, the Slack threads, `time_spent` and `worktree_dir`. When the worktree is still on disk, that worktree's `state.yaml` is the one carried forward — phases advance in the worktree session, so the main-repo copy is the stale one — and the existing worktree is worked in as it stands (branch and uncommitted work untouched, `create-worktree` never runs). When the worktree was removed, `create-worktree` recreates the branch from `origin/<branch>` if it is still on GitHub (else from the current branch). With keel-board's cloud backup on (`keel-board backup-enabled`), `keel-start-ticket` first offers to restore the ticket's missing workflow files and sessions from the cloud — the workflow folder before it reads or writes `state.yaml` (restore only fills in missing files, so a fresh `state.yaml` written first would shadow the backed-up one), the sessions and time log once the worktree exists, one `Restore?` answer covering both — and `remove_worktree` backs the worktree up to the cloud before removing it (a failed backup aborts the removal; the board's Remove sets `KEEL_BOARD_BACKED_UP=1` so it isn't uploaded twice).

### Workflow Directory Layout

```
workflow/{username}/{project-slug}/
├── state.yaml              # Phase tracking (current phase, status, timestamps) + prs[] (PRs recorded at creation, review_thread filled on Slack review send)
└── resources/
    ├── user-context.md     # Phase 1
    ├── codebase-research.md # Phase 2 (incrementally updatable via re-running /keel:research_codebase)
    ├── prd.md              # Phase 3 (initial) → Phase 6 (completed with product requirements)
    ├── user-stories.md     # Phase 4
    ├── prototype.md        # Phase 5
    ├── tad.md              # Phase 7
    ├── linear-tickets.md   # Phase 8
    ├── implementation-plan-01.md # Phase 9 (iteration 1, and -02, -03, etc.)
    └── handoffs/           # Between-phase documentation
```

## Code Review (built-in)

Automated PR code review that checks for bugs, logic errors, and CLAUDE.md compliance. Run `/code-review` after creating a PR via `/keel:create_pr` (no plugin needed). `--comment` posts findings as inline PR comments; `--fix` applies them.

## External Plugin Integrations

### Serena MCP (Semantic Code Analysis)

Provides LSP-powered semantic tools for symbol navigation, reference tracing, and file structure inspection. Registered as a normal MCP server, so it is present in every session — agents must prefer Serena tools over text-based alternatives. Never re-introduce the `--mcp-config` injection (`claude-ks-serena`): servers passed that way do not reach a subagent that declares a `tools:` list, which is every research agent.

## Critical Rules

- **Linear operations**: Always use `/keel:linear` command or the `linear` CLI in `$PATH`. Never call the Linear API directly or scrape linear.app.
- **Slack operations**: Use `/keel:slack` or the `slack` CLI in `$PATH`. Two rules that cost sessions real time when broken: **`slack` must be the leading token** of the command line (the sandbox exclusion matches the first word, so `env … slack`, `cd … && slack`, and `for` loops all fall back inside and die on `listen EPERM` in the `tsx` wrapper — one call per Bash invocation, no batching); and **never supply `SLACK_TOKEN`** — the CLI loads it from `plugins/keel/scripts/.env` itself, so don't prefix, export, unset, or read it. Text with backticks (inline code) goes through `--text-file <absolute path>` (`message send|reply|update`): a backtick on the command line, even quoted, also makes the call run sandboxed. On `token_revoked` / `invalid_auth`, stop and report to the user rather than working around it.
- **PRs**: Use `/keel:create_pr`. Must reference a Linear ticket with "Closes KAR-XXX".
- **Planning**: `/keel:create_plan` runs in PLAN MODE — no task creation, no code changes. Use `ExitPlanMode` when approved.
- **Phase 9 boundary**: Planning only. Implementation happens in Phase 10.
- **ks-docs (knowledge base)**: `~/git/ks-docs`, a KarmaSuite knowledge bundle in the Open Knowledge Format (knowledge in `content/`, agent rules in its `CLAUDE.md`). Every phase uses it for business context whenever it needs some (the project-manager says so for all phases); Phase 1 (`/keel:user-context-generator`), Phase 2 (`/keel:research_codebase`) and Phase 9 (`/keel:create_plan`) look it up explicitly. Phase 1 and Phase 10's "Update ks-docs" step first pull its `main` (`git -C ~/git/ks-docs pull --ff-only origin main`), so they see what other Macs pushed. Agents read the indexes and grep, then only the matching concepts, and treat unverified concepts as leads to confirm in code. Concepts also carry a `## Known issues` section (problems not fixed yet, one bullet each, removed when fixed): research lists them for its areas, the plan says how it handles each, and the Phase 10 writer adds what the work found but didn't fix and removes what it fixed. Phase 10 (`/keel:implement-plan`, "Update ks-docs") ends each iteration, only after the user has released the change (merged and deployed; until then the iteration's `docs` is `awaiting-release` and Phase 10 stays in progress), with a subagent writing what the work taught back into it, checked against the released code, uncommitted for the user to review and commit, and records the outcome as `docs` on Phase 10's iteration in `state.yaml`. It is a substep, not an 11th phase. ks-docs is mostly product knowledge, small in detail. When no concept covers the feature, page or flow a change touched, the writer covers that whole flow at product level (reading the untouched parts first; anything unconfirmed goes under `## Open questions`); when one does, it writes only what's new or wrong, and usually nothing for a bug fix. Gotchas must pass the reusable, recurring and not-local checks, and code detail (function names, paths, CSS values, commit pins) is never written. Before committing, `/keel-master:docs-review` in the master session gives a strict review. Agents never commit in ks-docs and never set `verified`, and write nothing while `git status --porcelain -- content` there shows earlier changes still unreviewed. Write access comes from the karmasuite checkout's gitignored `.claude/settings.local.json` (`sandbox.filesystem.allowWrite`), which `create-worktree` copies into each new worktree.
- **The project list**: a folder is a project only after `keel-project add` was run in it, once per Mac (`~/.config/keel/projects.json`; a person runs it, never an agent). The one exception: the checkout named by `KEEL_PROJECT_ROOT_PATH` is added by itself, once (`ksp_import_legacy`). The `keel` plugin's hooks ask the list through `lib/project.sh` (`ksp_project_root`: jq and one git call; never `keel-project is` in a hook, which costs a node start). In any other folder the hooks do nothing. Scripts run under macOS's `/bin/bash` 3.2: inside `$( )`, a `case` pattern opens with `(`.
- **Profiles**: nothing of one project goes into the `keel` plugin. What this plugin has to read of a project (worktree folder, copies and setup; rules; sources; knowledge base) is in its profile, one `profile.json` in a profile plugin (`plugins/ks-karmasuite` for KarmaSuite; every field in `plugins/keel/scripts/README.md`, "Profiles"), found by the project's remotes or given by hand (`keel-project profile --set <folder>`). Scripts read it with `ksp_profile_get` / `ksp_profile_file` (TypeScript: `lib/profile.ts`) and do nothing for a project without that part. A new hook or script makes the same choice: nothing of one project in it → `ksp_project_root`; a project's own command or text → its profile. A profile is never read from the project's own repository: its commands are run by hooks outside the sandbox. A project's own hooks, commands, templates and skills are not profile: they are ordinary parts of its profile plugin (KarmaSuite's format and lint hooks, type check, Neon guard, deploy and Slack templates are in `ks-karmasuite`), and `plugins/keel` has no slot for them. The status line and the project pane (`hooks/register.tsx`) ask `scripts/project-context` and show nothing of the workflow outside a listed project, and inside one only the parts its `sources` call for (`linear`, `slack`, `vercel`). The same goes for where things are sent: the `slack`, `linear` and `grain` CLIs and `keel-start-ticket` call `guardSource` (`lib/source-guard.ts`) and refuse in a project on the list whose profile does not name that source (`--outside-profile` for a deliberate one-off; outside the list they run as before), and a project's Slack templates and channel ids live in its profile plugin, never in `plugins/keel`. Until keel-board reads the list, anything that hands keel-board a folder (backup, restore, a card) first asks `ksp_flow_tracks` and `ksp_switch` (TypeScript: `flowServes`).
- **Research agents are read-only**: They document what exists. Findings must be verified in actual code.
- **Watching a Grain recording**: delegate to `keel:grain-recording-watcher` rather than driving `grain` inline, then **let it finish** — don't run the same job in parallel. A silent agent is usually mid-download; ask it with `SendMessage`, and if you take over, tell it to stop first so two runs aren't writing one folder. Frames enter context as images; the agent absorbs that cost and leaves a `findings-*.md` behind. Inline `grain` use is for non-visual work (list, transcript, summary, export, tags, webhooks).
- **Format, lint and type check are not this plugin's**: `plugins/keel` has no such hook. KarmaSuite's are hooks of `ks-karmasuite` (format and lint on every Stop and SubagentStop; `quality-typecheck.sh`, too heavy for a hook, is run by agents once per phase during verification). They run wherever that plugin is switched on: it does not check which repository it is in, so it is switched on in KarmaSuite only. A repo may exclude already-broken files via `.quality-ignore` in its root (see `plugins/ks-karmasuite/README.md`) — never add a file you broke yourself.

## Environment Setup

Config is per tool (namespaces `keel`, `linear`, `slack`, `grain`, `gcs`; every key: `plugins/keel/scripts/lib/keel-config-keys.txt`). Tokens are secrets in the macOS Keychain (service `keel.<namespace>`), plain settings in `~/.config/keel/<namespace>.env`. Lookup order everywhere (`lib/keel-config.sh`, `lib/env.ts`, keel-board `lib/ksconfig.ts`): real env → the store → the legacy `plugins/keel/scripts/.env` and `plugins/keel/.config` (read only until `keel-config import-legacy`). A plain path in the home folder may be stored as `~/…`, `$HOME/…` or `${HOME}/…` (the same value on every machine whatever the user name; quote it in `keel-config set`): every reader expands it (`ksc_expand_home`, `expandHome`). Read and change with `keel-config` or `/keel:config`:
```
keel-config list                                  # what is set, and from where
keel-config set keel.KEEL_PROJECT_ROOT_PATH '~/karmasuite/karmasuite'   # a plain value (~/ and $HOME/ allowed)
! keel-config secret linear.LINEAR_API_KEY        # a token: hidden input, never in chat
```
`keel-config`, `keel-setup`, `keel-board`, `linear`, `slack`, `grain` and the other Keel commands must be sandbox-excluded when the sandbox is on: the sandbox hides `.env` files. Setup does it in two steps: you run `! keel-setup claude-settings --self` first (only `keel-setup`), then Claude, once you agree, runs `keel-setup claude-settings --yes` for the rest (`keel-board`'s entry only when keel-board is enabled in the project). It does **not** block the Keychain, so `keel-setup claude-settings` also adds the deny rules `Bash(security *)` and `Bash(/usr/bin/security *)`: the agent never runs `security` itself (the Keel CLIs do, unaffected). A guard against accidents, not a wall.

## Adding New Components

- **Commands**: Add `.md` files to `plugins/keel/commands/` → available as `/keel:filename`
- **Agents**: Add `.md` files to `plugins/keel/agents/` → reference with `subagent_type: "keel:agent-name"`
- **Skills**: Add `plugins/keel/skills/<name>/SKILL.md` (`name` + `description` frontmatter, optional `references/`) → auto-discovered, loaded when the description matches the task
- **Hooks**: Edit `plugins/keel/hooks/hooks.json` for event-driven automation. Shell (`command`) hooks go under `hooks`; in-process function-hook modules (UI bands, panes, tool-call rewrites) go under `modules`. Only use a module for what a shell script can't do. Check with `claude plugin validate plugins/keel` and `claude plugin test plugins/keel`

## Adding a New Plugin

```bash
mkdir -p plugins/<name>/.claude-plugin
# Create plugin.json with name, version, description
mkdir plugins/<name>/commands plugins/<name>/agents
# Add entry to .claude-plugin/marketplace.json
# Needs the keel plugin? add "dependencies": ["keel"] to its plugin.json
# Find a sibling plugin's files with `keel-root <name>`, never ../<name>
# Dev: /reload-plugins (the clone is a directory marketplace); others: claude plugin install <name>@keel
```

**Raise the version with every change other machines should get.** An installed plugin lives in `~/.claude/plugins/cache/keel/<plugin>/<version>/`, and `claude plugin update` (and marketplace auto-update) copies new files only when `plugin.json`'s `version` goes up: a change pushed under the same version never reaches an installed machine, even after the marketplace itself is updated. So a commit that changes a plugin also raises its version, in its `.claude-plugin/plugin.json` and its `.claude-plugin/marketplace.json` entry (patch for fixes, minor for features). keel-board's version also drives the store's `meta/settings.version` and every device's self-update.

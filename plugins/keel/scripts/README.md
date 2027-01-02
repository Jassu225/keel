# Keel Scripts

CLI scripts for Linear integration and Keel workflow management.

## Setup

`plugins/keel/init` (a first install from any clone) or a terminal (installed) — both run
`keel setup`. Tokens go in the Keychain, plain settings in `~/.keel/config`:

```bash
keel config secret linear.LINEAR_API_KEY   # hidden input; also slack.SLACK_TOKEN, grain.GRAIN_API_TOKEN
keel config set keel.KEEL_PROJECT_ROOT_PATH ~/karmasuite/karmasuite
keel config list
```

### Setup and config tools

- **`keel doctor [--json]`** — read-only check of tools, plugin folders,
  shims and PATH, config and secrets, sandbox excludes, keel-board store and
  daemon, and `keel-board:device` (info): this device's keel-board id and name
  (`keel board device-id --json`) and, with Firestore, whether the store is set up
  for [several devices](../board/README.md#several-devices) (`meta/settings`,
  through the daemon's store-check); when it isn't, the fix is the one-time
  backfill command with this data dir filled in; and `keel-board:version`: this
  device's keel-board against the store's ([Versioning](../board/README.md#versioning),
  from the daemon's `version-status.json`), an error while it is behind on the
  data format (its board is read-only), a warning when behind on the release
  or after a failed update, the fix `keel board update`; `keel-board:release`: the
  daemon's last release check (a warning when a new Keel release is out, the fix
  `keel update`); and `plugins:copies`: a warning when the Keel commands here
  run another version than Claude loads in the checkout, the fix `keel
  update`. **`keel setup apply [--dev] [--yes]`** — config folder, registry (clone roots only),
  `~/.local/bin` shims, a PATH line in the shell's startup file (zsh
  `~/.zshrc`, bash `~/.bash_profile` on macOS / `~/.bashrc`; printed when it
  can't tell or write), deps, project path, legacy import; `--dev` loads the
  clone as the keel directory marketplace. **`keel setup claude-settings
  --self`** — the first step with the sandbox on, which you run: excludes only
  `keel setup`, so Claude can run the rest of setup (the doctor's
  `sandbox:keel-setup`, an error, listed first). **`keel setup claude-settings
  [--yes] [--keel-board]`** (alias `sandbox`) — Claude runs it once you agree. With
  the sandbox on, it adds the Keel commands to `sandbox.excludedCommands`
  (`keel board` on every Mac; a plugin's command only
  where that plugin is), the
  deny rules `Bash(security *)` / `Bash(/usr/bin/security *)` (the sandbox does
  not block the Keychain, so without them the agent could print a token with
  `security find-generic-password -w`; the Keel CLIs call `security` themselves
  and are unaffected), the ask rules for `gcloud`, `vercel` and `npx vercel` (they can
  change production, so the agent asks first, in bypass mode too; a rule you deny
  instead counts as there; Codex has the same in `codex/keel.rules`) and `env.KEEL_MOD_STATUSLINE` in `~/.claude/settings.json`
  after a yes (backup
  `settings.json.bak-ks`). **`keel setup statusline`** — optional, suggested by
  `apply`: sets `statusLine` to `~/.local/bin/keel statusline` in the
  KarmaSuite checkout's `.claude/settings.local.json` (that checkout only; its
  worktrees read that file too); asks first, `--yes` from Claude's `!`.
  **`keel setup remote-control [--yes|--remove]`** — optional; suggested (a doctor
  `warn`) once 2+ devices share the keel-board board: sets `keel.KEEL_REMOTE_CONTROL=1`
  (`--remove` unsets it), so `keel session start` starts Claude with `--rc` and agents on
  different Macs can message each other. Claude honours
  `remoteControlAtStartup: true` only in user settings, never a project's. The
  marked `claude` shell function earlier versions wrote into the shell's startup
  file is no longer used: it offers to remove it (the doctor's
  `remote-control:shell` warns while it is there).
  **`keel setup version [--json]`** — each Keel plugin's version three ways: the copy
  the commands run (resolved live, as the shims do), the one Claude loads in the
  checkout, and the marketplace's newest (as of its last update), plus
  keel-board's daemon and the store, with the fix for whatever is behind (usually
  `keel update`).
  **`keel update [--check] [--no-restart] [--json] [--auto]`** — brings every
  Keel plugin on this machine (keel with its board, keel-master, keel-browser, keel-linear,
  keel-slack, keel-grain, keel-messaging) to the newest release; a project's own plugins (KarmaSuite's
  ks-karmasuite) are not Keel's and are updated by hand. Installed:
  `claude plugin marketplace update keel`, then
  `claude plugin update` for each out-of-date install entry, run from its own
  folder (the checkout and every worktree; a worktree's own record, which
  `claude plugin update` can't reach, is brought level with its checkout's). A
  Keel plugin's record whose folder is gone (a removed worktree, a deleted
  checkout: its parent folder still there, never under `/Volumes`) is removed from `installed_plugins.json`
  (`--check` only says so). A
  clone: `git pull --ff-only`, only on a clean `main`, else it refuses. Then the
  new copy rewrites the shims and, unless `--no-restart`, restarts keel-board
  (`keel board update --no-fetch`) when it changed. `--check` only looks; `--json`
  prints one JSON line. One run at a time (a lock in `~/.keel/config`), logged to
  `~/.keel/config/update.log`. Exit 0 updated / current / available, 1 refused or
  failed, 2 usage, 3 another update is running. keel-board's daemon runs
  `--check` hourly and the update itself; open sessions then reload on their own
  (see the plugin README). Last, the new copy runs `keel setup sync --auto` under the
  same lock.
  **`keel setup sync [--project <id|folder>] [--if-changed] [--auto] [--json]`** —
  applies each project's shared plugin list (`settings.keelPlugins`, `keel project
  plugins`) in every app here (`plugin-sync.ts`, what each app is asked for in
  `lib/apps/`): Claude Code's missing marketplaces and installs (`--scope local`, or
  `--scope user` on a Mac that has moved), Codex's missing plugins (those with a Codex form); only when all went
  through, the switches (the checkout's `.claude/settings.local.json`, a worktree's own
  file that names a tracked plugin, each worktree's Keel `.codex/config.toml`), then
  `keelPluginsApplied`. Never uninstalls. A list that asks for a plugin without what it
  needs is a conflict; a failed install keeps the old applied list and, with `--auto`
  or `--if-changed`, waits (15 min doubling to 6 h). `--if-changed` returns at once
  when every list is applied. Run by keel-board's daemon, the launchers and the
  SessionStart hook. Exit 0, 1 failed or conflict, 2 usage, 3 another run holds the
  lock.
  **`keel setup sync --status [--json]`** — only looks: what Claude Code and Codex here
  have of each project's plugins (`lib/plugin-status.ts`; Codex is asked for its hooks'
  approval). keel-board's daemon publishes it for Settings → Plugins.
  **`keel setup external [--auto]`** — the plugins and programs that aren't Keel's
  (`external-plugins.ts`, `lib/external.ts`), run by `keel setup sync` after the list
  (not with `--if-changed`, nor under `keel update` where keel-board's daemon runs, which
  does it itself), without changing how the sync ends: each project's
  `settings.externalPlugins` (`{ "<plugin>@<marketplace>": { "from": <git source>, "updates"?:
  false } }`, written by `keel project plugins add <owner/repo>|remove|updates`), and the
  programs declared in `keel-plugin.json` `external` (`docs/keel-plugins.md`, "Programs with
  their own installer"). `install <program> [--yes]` is the person's yes to its installer
  (`~/.keel/config/apps.json` `external.<id>`, with `updates`); `updates <program> on|off`.
  What it did, why one failed and what it switched on: `~/.keel/plugins/keel/data/external.json`.
  Does nothing in try mode.
  **`keel setup claude-installs [--yes] [--dry-run] [--json]`** — moves this Mac to
  installs for the whole user in Claude Code (once, only after a yes; without a
  terminal and `--yes` it changes nothing; a Mac where Claude Code has no record of
  a tracked plugin is moved by `sync` itself; refused where Keel doesn't run from
  its own copy, or `~/.claude/settings.json` is not valid JSON). Backup in
  `~/.keel/plugins/keel/data/claude-installs-backup/<time>/`, then keel and every
  listed plugin `--scope user`, each switched off again for the user; no record is
  removed. `~/.keel/config/apps.json` (this Mac's): `claude.installs` `moving` until
  every one has a record, then `user`; `claude.switchOff`, the keys to put back
  should an install be stopped, finished by every later sync before anything else.
  A plugin you switched on for the user stays on (the doctor names it). Undo: delete
  `claude.installs`; uninstall with `--scope user --keep-data` what should go.
  **`keel setup copies use <plugin> <version>`** — goes back (or forward) to a copy
  still here (`keel setup copies status` lists them; one is kept 14 days after it was
  last used). Held there until a release newer than the one left; naming the one left
  ends the hold (that copy is kept as long as the hold lasts). To run its board
  too: `KEEL_BOARD_ALLOW_OLDER=1 keel board restart`. keel goes back to 2.54.0 at the
  earliest (before that the board was a plugin of its own). Claude Code's own
  installs stay as they are: a session's hooks run whichever is newer.
  **`keel setup shims`** — quiet: rewrites the
  `~/.local/bin` shims and prunes the registry (what `update` runs from the new
  copy).
  **`keel setup tools [--yes] [name…]`** — installs the missing tools the doctor
  checks (node, git, jq, terminal-notifier, zstd, ffmpeg, gh) with
  Homebrew, after a yes; only those. Fixes without a leading `!` are ones
  Claude runs itself (asking first).
  **`keel setup store …`** — keel-board's store.
- **`keel config list|get|set|secret|unset|import-legacy`** — the config, per
  tool namespace (`lib/keel-config-keys.txt`). Secrets: Keychain service
  `keel.<namespace>`; plain values: `~/.keel/config/keel.env`, and a plugin's own in
  `~/.keel/plugins/<plugin>/config/<namespace>.env` (`gcs` is keel-board's). Lookup:
  real env → store → legacy `scripts/.env` / `../.config`. Readers:
  `lib/keel-config.sh` (shell), `lib/env.ts` (TS CLIs).
- **`keel root <plugin>`** — a Keel plugin's folder, resolved live on every call
  (`lib/keel-root.sh`): `KEEL_ROOT_<NAME>` → the dev marker's clone
  (`~/.keel/config/dev.json`, `keel setup dev on|off`) → Keel's own copy
  (`~/.keel/plugins/<plugin>/code/current`, resolved to its real version folder;
  `keel-copies.mjs`, `keel setup copies`) → the plugin beside the one running the resolver
  (not in the shim). That is all for a `keel` or `keel-*` plugin: Claude Code's records are
  never read for one, so without a copy it is not found (`keel setup copies ensure`, or
  `plugins/keel/init` in a clone). A project's own plugin (`ks-karmasuite`) is looked for in a
  directory marketplace's folder before its copy (copies only on a Mac without Claude Code,
  `--only others`), and after it in `installed_plugins.json`: the entry for the cwd's project
  (a worktree's own), then the KarmaSuite checkout's, then user scope, highest version first
  (an entry whose folder is gone is skipped). Never use `../<plugin>`
  paths, and never store a versioned plugin-cache or copy path: an update leaves the
  old folder behind. The `~/.local/bin` shims (`# keel-shim v4` plus `# keel-shim-rev 5` to `8`)
  carry the same resolver inline, with no folder baked in and no `claude` call; the
  SessionStart hook rewrites older ones, each only once its plugin has a copy (an older shim
  still finds Claude Code's install). `lib/fixtures/keel-root.json` is the one set of
  cases every twin (shell, shim, keel-board's) runs.
- **`keel session start [--dir <dir>] [--rc] [--local-plugin <name>]… ["<first message>"] [-- <agent args…>]`**
  — the command to start Claude for KarmaSuite. It runs `keel-claude`; with
  `--dir`, in that folder (see "New sessions" below). `--rc` turns Remote
  Control on for that session whatever the setting.
- **`keel-claude`** — the launcher behind `keel session start`, `keel session restart`,
  `keel master start` and `keel start` (not on PATH: they
  run it by its path): plain `claude`
  once the plugins are installed (in the checkout's `.claude/settings*.json` or
  user-wide), the old `--plugin-dir` launch before. An on-demand plugin
  (keel-master, and a project's own master-only plugins from its profile's
  `master.plugins`) is never installed: it loads for that session with
  `--plugin-dir` (`ksr_on_demand_root`): keel-master from Keel's own copy, through its
  `current` link, so a running master reloads itself onto a new release; a project's own
  one, and keel-master while there is no copy yet, from its marketplace's copy of the repo
  (`ksr_marketplace_root`: keel's marketplace first, then any other known one). It names the session (`--name`) after the workflow
  unit, prefixed with this Mac's keel-board device label once 2+ Macs share the
  board (`B:KAR-123`, or `B:<folder>` with no unit; `lib/peer-name.sh` reads
  `<keel-board dataDir>/device.json`), unless the caller passes `--name` (taken as
  is), `--resume` or `--continue`; and adds `--rc` when `keel.KEEL_REMOTE_CONTROL`
  is `1` and the caller didn't pass `--rc` / `--remote-control`.
- **Hooks:** `ensure-setup.sh` (SessionStart: registry for a clone, old shims
  upgraded, deps into
  `${CLAUDE_PLUGIN_DATA}/deps` for an installed copy, the Keel rules as context,
  a setup notice) and `worktree-create.sh` (WorktreeCreate: ticket names in the
  KarmaSuite checkout go through `create-worktree`, others get Claude's default
  `.claude/worktrees/<name>`).

### Moving a Mac from the old KS names (stashed)

`keel setup migrate-from-ks`, the one-time move from the KS names to Keel, is in
`plugins/keel/stash/scripts/lib/` (not loaded, not on PATH): every Mac has made
that move.

## Scripts

### Linear CLI (keel-linear)

The `linear` command and `/keel-linear:linear` are in the keel-linear plugin
(`plugins/keel-linear/README.md`). `keel start` reads Linear through it (`lib/linear.ts`: `keel root keel-linear`, then
`linear … --json`); without keel-linear they stop and say to install it.

**Relative paths are the caller's.** The `linear`, `slack` and `grain` wrappers (keel-linear, keel-slack, keel-grain)
`cd` into `scripts/` so `npx tsx` resolves, and export the caller's directory as
`KEEL_ORIGINAL_DIR`; each CLI changes back to it on startup (`restoreCallerCwd` in
keel's `lib/env.ts`, which keel-linear, keel-slack and keel-grain load from here), so `--content-file doc.md`, `slack … -f shot.png` and
`grain … -o out.mp4` resolve where you ran them.

### Slack CLI (keel-slack)

The `slack` command and `/keel-slack:slack` are in the keel-slack plugin
(`plugins/keel-slack/README.md`). `keel start` asks it for a Slack thread's channel name (`lib/slack.ts`); without it the name
stays blank.

### Grain CLI (keel-grain)

The `grain` command and the `grain-cli` and `grain-recording-watcher` skills
are in the keel-grain plugin (`plugins/keel-grain/README.md`).

### Keel Start Project (stashed)

`keel-start-project`, which wrote a Project Workflow `state.yaml` from a Linear
project, was never used and is stashed (`stash/scripts/`, keel 2.15.0). New work
starts with `keel start`. The Project Workflow itself is retired (keel 2.18.0):
its commands are in `stash/commands/`, its schema is
`schemas/v1/project-state.schema.json`, and
`/keel:project-manager` stops on a `project:` file.

### Quality checks

This plugin runs none. Format, lint and type checking are a project's own:
commands of its own plugin or its repository. The phases run the type check and the
tests; format and lint only where the project's rules, the plan or the user ask for them.

### The board (`keel board …`)

`keel board <sub> …` runs `board/bin/keel-board` of this keel by path, with no plugin
lookup and no node start: arguments, stdin, TTY and exit code pass through. With no
subcommand it prints the board's own list. `KEEL_ROOT_KEEL_BOARD` names another board
folder (trials). See
[the board's README](../board/README.md).

### Statusline, workflow lookup and session name

- **`statusline`**: the settings `statusLine` command (shim `~/.local/bin/keel statusline`; `keel setup statusline` sets it in the KarmaSuite checkout). It prints session name (`@<name>`), context, branch, the checkout's Linear ticket as an OSC 8 link, and the rate-limit windows. Under `keel session start` (`KEEL_MOD_STATUSLINE=1`, exported by `keel session start`) it stops after session, context and branch: the keel plugin draws the ticket and phase pills and the rate limits under the prompt (`hooks/register.tsx`; see the plugin README, "Statusline").
- **`workflow-unit`**: prints the keel workflow unit that owns the current checkout, tab-separated: `<state.yaml path>  <ticket|project>  <identifier or ->  <linear url>  <name>`. It matches the `state.yaml` under `workflow/` whose `worktree_dir` is the git root, else (older states) the ticket id in the branch name. Exits 1 outside a workflow checkout. The statusline and `session-title.sh` use it; the plugin's hooks do the same lookup in-process.
- **`session-title.sh`**: a `SessionStart` hook (startup, resume, clear) that sets `sessionTitle` to the ticket id (`KAR-123`), or a project's workflow folder name. It stays short and space-free because it is also the peer name `ListAgents` prints and `SendMessage` takes. That peer name is fixed at startup, before hooks run, so the hook alone only renames the transcript; `keel session start` passes `--name "$(session-title.sh --print)"` at launch (with the device label in front once 2+ Macs share the keel-board board: `B:KAR-123`; skipped when you pass `--name`, `--resume` or `--continue`) so a new session answers to that name from the start.

### Sessions (`keel session start`, `keel session restart`)

New sessions are the project master's job (keel-master's `delegate`; `rules/keel-rules-ticket.md`, "New sessions and Remote Control"); a ticket session only swaps itself for a fresh one. Remote Control can be switched on only at launch (`claude --remote-control`) or by you typing `/remote-control`, so a restart is also how an agent gets you a Remote Control session.

- **The agent's own arguments go after `--`**, in `keel session start` (with `--dir` too) and `keel start`: everything there reaches `claude` or `codex` as it is (`keel session start --app codex -- resume <id>`, `keel start "<words>" -- --model <name>`). Before it come only Keel's options and one first message; anything else there stops with a hint. `keel session restart` and `keel master` don't take it: agents may run those unasked, and it would let one start its next session with its permissions off.
- **`keel session start [--rc] [--local-plugin <name>]… ["<first message>"] [-- <agent args…>]`** (`scripts/claude-keel`) starts Claude here, named as the checkout (its unit, `KAR-123`, else the folder name, with the device label in front once 2+ Macs share the keel-board board: `B:KAR-123`) unless `--name` is given. A first message is claude's own positional prompt.
  - When the session ends, however it ends (a restart, `/exit`, its window closed, a crash), what its shells left running is stopped: `keel-claude` starts a small watcher beside every session (`session-procs.mjs watch`). See "What a session leaves running" below.
- **`keel session start --dir <dir> [--rc] ["<first message>"] [-- <agent args…>]`** (`scripts/claude-keel-start`) opens `<dir>` in a **brand-new terminal window** running such a session. `lib/terminal.sh`:
  - The window is Ghostty (a new instance that doesn't restore saved windows and quits when its window closes), else Terminal.app. A session Keel starts is in a window whenever one opens; only when none does, it starts without one (below). Never tmux.
  - The window runs `keel-window <dir> <cmd…>` and, once the session ends, is the person's shell in that folder: ending a session never takes the window away. Only when Keel ends the session itself (a restart, `keel master stop`) does it close the window (`session-procs.mjs end`). Closing the window ends the session (the conversation stays in `/resume`).
  - `open` hands the caller's environment to the app, so `CLAUDE*`, `KEEL_*` and `TMUX*` are taken out first (a ticket opened by the master must not act as the master).
  - "started" means the new window ran its command. When none does within 20 seconds, the session starts without a window: macOS's own `screen` holds its terminal, Remote Control is on (Claude Code), and the line printed says how to see it (`screen -r <name>`). Its first 20 seconds are watched: when it ends with an error by then (an app that refuses to start), that is a failure, printed with the last lines of its screen. It ends with the session, with no shell left behind; how each one ended is in `~/Library/Logs/keel-no-window.log`. When nothing starts it exits 1. A window that opens after Keel gave up on it closes by itself. The same goes for `keel session restart`, `keel master start` and the daemon's `start-ticket`, `new-session` and `restart-session`. While the Mac's screen is locked, the window is Terminal.app's: Ghostty makes none until it is the active app.
- **`keel session start --cloud "<task>" [--app claude|codex] [--name <name>] [--dir <checkout>] [--env <id>]`** (`scripts/claude-keel-cloud`) starts a **cloud** session and returns. Without `--app` the agent is the one any session in that folder gets; the ticket's `app` is never changed by it. **Codex** (0.175 or newer, signed in with ChatGPT): `codex exec --cloud --json`, ended once the cloud has the task, which goes on without it; prints the session's id and `codex resume --cloud <id>`. It works on the folder's GitHub repository (refused without a GitHub origin, unless `--env` names a Codex cloud environment) and takes no name. Not taken within 110 s, or failed at once: what Codex said, exit 1. **Claude Code**: prints the session's link. `claude --cloud` needs a terminal just to say it started one: it gets one nobody sees (macOS's `script`), so no window is left to close and no tmux is needed. No link after 90 s, or Claude ending without one: what Claude said, exit 1.
- **`keel auto-ready <dir> [--app claude|codex]`** (`lib/auto-ready.mjs`): whether a session of that agent can run in auto-mode in that folder, that is, reach the project's master by some route. Claude Code: always. Codex: keel-messaging switched on in the project here and on the Mac that runs the project's master (keel-board's `devices --json --cache`, `projectPlugins`). Exit 0 (warnings, such as no Inbox tool in Codex, on stderr) or 1 with the reason and the fix. keel-board's `writeAuto` runs it only for a ticket whose `app` isn't Claude Code.
- **`keel session restart [<ticket>] [--rc] [--local-plugin <name>]… [--dry-run]`** replaces a ticket's session. `--local-plugin` (repeatable) loads an on-demand plugin in the new session (`keel-master` is the one), as for `keel session start`. When the ticket's live `state.yaml` has `auto.on: true` (auto-mode, "Auto-mode state" below) it adds `--rc` by itself, once, and says so; `--dry-run` prints that too. The ticket defaults to this checkout's unit (`workflow-unit`).
  - It asks keel-board which Claude process works the ticket's worktree (`keel board session <ticket> --json`; the daemon matches `~/.claude/sessions/<pid>.json` to cards by cwd). It picks the calling session when `$CLAUDE_PID` is one of them, else the newest.
  - It re-checks the pid's start time and command with `ps` before signalling it.
  - It opens a new window (without taking the focus) that runs the script again as `--apply …`. After 2 s, so the agent sees the output, that window SIGTERMs the old session (SIGKILL after 10 s), stops what it left running, and then becomes the new session. If no window can be opened, the old session is left as it is. The old window closes, also when `keel session start` was typed there: the shell it was typed in is ended (SIGHUP), which closes that tab or pane and no other. The same closes the tmux window of a session started before keel 2.19.
  - `--stop-shells` (inside a Claude session) replaces nothing: it stops what the session's shells left running and prints each one (command, folder, port), for the handoff's "Was running". Agents run it before writing the handoff.
  - The new session is a **fresh** conversation whose first message is `/keel:project-manager Let's work on ./<workflow dir>/ project`, the same one `keel start` sends. It reads the latest handoff and resumes. The old conversation stays in `/resume`.
  - Log: `~/Library/Logs/claude-keel-restart.log`.

They run `open` / `osascript` (the restart also `ps` and `kill`), which the Bash sandbox blocks. For an agent to use them, list them in the sandbox's `excludedCommands` (`"keel session start *"`, `"keel session restart *"`; `keel setup claude-settings` writes them) and call them as the first words of the command.

**What a session leaves running** (`session-procs.mjs`). Claude doesn't end its Bash tool's background shells when it is signalled, and a command started with `&` whose shell has exited belongs to launchd, so nothing links it to the session any more. Only what those shells started is stopped, never an MCP server or a job another plugin's hook left running. A process counts when it is below one of the session's shells, when the watcher saw it there earlier (every 10 s, `~/.cache/keel/session-procs/<pid>.json`), or when its environment has the session's `CLAUDE_PID` (and not a hook's `CLAUDE_PLUGIN_ROOT` / `CLAUDE_PROJECT_DIR`) and no app, terminal, tmux or other Claude is above it. A pid counts only with the start time it was seen with. Left alone, with what they started: tmux, agent-browser (shared with the next session in the checkout), Plannotator, keel-board, `keel setup`, watchman, ssh-agent, gpg-agent and apps. SIGTERM, SIGKILL after 5 s. A `/clear` keeps the process, so it stops nothing.

### Codex (`--app codex`, `keel setup codex`, `keel hook`)

- **`keel start … --app codex`, `keel session start --app codex`** start a session in Codex (`scripts/keel-codex`: `codex --no-daemon`). Which agent a session gets without `--app` is decided in `lib/agents.mjs`: the ticket's own (`app` in its `state.yaml`; none = Claude Code; set at its start, and `--app` with another one is refused), else, for a command a person typed, this Mac's choice and then the project's default, else Claude Code. `keel session start --dir`, `--no-launch` and `--auto` pass the defaults over and say so.
- **`keel project agent [claude|codex|default] [--this-mac]`** shows or sets the default: for the project (`settings.agent` in `projects.json`, shared through keel-board) or this Mac (`overrides.agent`).
- **`keel project browser [<name>|none] [--browser chrome|edge|brave|vivaldi|chromium] [--sign-in]`** lists, makes or chooses the test profile keel-browser's tests use in this project (`overrides["plugins.keel-browser.testProfile"]`, this Mac only, any app; `lib/test-profiles.ts`). A new one opens in a normal window, to sign in once.
- **`keel setup codex [--yes]`** (`codex-setup.mjs`) lists what it would add to `~/.codex` and does it after a yes: the plugins, switched off (keel, and each plugin Codex's `keel` list offers that a project's shared list names, or, for a project without one, that Claude Code has installed; one no project uses any more is removed from Codex); Keel's hooks, after the ones there; `rules/keel.rules` (written for this Mac: each program an allow rule names is pinned to its `~/.local/bin` shim with a `host_executable` line, since Codex matches a program by name at any path). You approve the hooks yourself (`/hooks` in Codex). `keel doctor` checks all of it and `keel update` brings the copies level.
- **A project's own plugin** (another marketplace's, on the project's applied list) with a Codex form (`.codex-plugin/plugin.json`) goes into Codex the same way: its marketplace added (Claude Code's folder or git source here, else the project's `settings.keelMarketplaces`), installed and switched off, on in the project's worktrees. Codex loads it whole. `keel update` and each full `keel setup sync` bring it to the version this Mac runs, only upward, and wait while a Codex session that has it on is open (`codex:plugin-update` in the doctor). It is never removed from Codex. Its `bin/` goes at the end of the session's PATH. For the plugin's author: `docs/keel-plugins.md`, "In Codex too".
- **The worktree's `.codex/config.toml`**, written at each start and kept out of git, switches Keel on there and each other plugin that is on for Claude Code in the project (and in Codex), writes a plain `[mcp_servers.<name>]` table for each stdio server such a plugin's `.mcp.json` starts from its own folder (`${CLAUDE_PLUGIN_ROOT}/…`: run through `keel root <plugin>` at each start, in the worktree, tools pre-approved, the session's `KEEL_*` variables passed with `env_vars`), makes Codex read `CLAUDE.md` where there is no `AGENTS.md`, and lets it write to the profile's knowledge base. A repository that commits its own is refused.
- **The status line** (`codex-statusline.ts`, `keel codex-statusline`) shows the session's name, the model, the context and the branch, and below them the unit, its phase and AUTO, with the 5-hour and weekly limits at the far right, with the figures and colours Claude Code's has. It is a small MCP server that Codex reads about once a second. `keel-codex` passes it on Codex's command line (two `-c`), because Codex ignores the choice of a status line in a project's config; so only sessions Keel starts have it, and a plain `codex` keeps its own. The model doesn't see its tool.
- **The session's name** is the one a Claude Code session would have (`A:ABC-12`; `keel hook` sets it once the session has begun), and the first thing on the status line. `codex queue --thread "A:ABC-12" --message "…"`, typed by you or run by another Codex session on this Mac with your yes, sends it a message: at once when it is idle, else after its turn. Codex refuses a name two sessions share, so the newest session of a ticket has it and an earlier one becomes `A:ABC-12 · 3f5a`. Your own `/rename` stays and shows there too. A session without a name yet shows its id, which works as well.
- **The plan:** when the session opens the plan's skill with plan mode off, the hook tells the agent to ask you for `/plan`, which only you can type. Not in auto-mode.
- **Before each start** Keel asks Codex what it would load there. It stops when Keel is missing (the main checkout isn't trusted) or the hooks aren't approved, because Codex says nothing in either case. The same for a project's own plugin that is on there: its hooks have to be approved, and loaded (`codex:plugin-hooks` in the doctor).
- **`keel hook event`** is what every hook runs (`scripts/keel-hook`): the time log, the rules at session start, and the refusal to open the plan's or the implementation's skill in a session that ran the phase before (`phase-guard.ts`, the same rule as the keel mod's). It does nothing where Keel isn't switched on, and never fails. A new job goes in there, so nobody has to approve a new hook.
- **The live record**, for keel-board's list of running sessions (Codex keeps no `~/.claude/sessions` of its own): `keel hook event` keeps `<keel data>/codex-sessions/<session id>.live.json` (`~/.keel/plugins/keel/data/codex-sessions/`) while a session runs, written whole (temp file, then `mv`):
  ```json
  { "sessionId": "…", "pid": 12345, "procStart": "Thu Dec 18 04:58:06 2026", "cwd": "/abs/worktree",
    "startedAt": "ISO", "status": "busy|idle", "statusAt": "ISO", "name": "A:ABC-12 or null" }
  ```
  `pid` is the Codex process above the hook (the nearest ancestor whose command is `codex`), `procStart` its `ps -o lstart=` in UTC with the spaces squeezed (the form keel-board compares for Claude's `procStart`). `SessionStart` makes the record (`idle`), `UserPromptSubmit` sets `busy`, `Stop` and `Interrupt` set `idle`, `SessionEnd` removes it; tool-call events (and a subagent's) do nothing, so they cost no `ps`. `name` is the session's latest name in Codex's `session_index.jsonl`, else Keel's `.name` file, else `null`; it fills in at a later event once known. **Reader's rule:** a record counts only while `pid` is alive and that process started at `procStart`; a crashed session's record is stale and harmless (a `SessionStart` of the same id replaces it, the 30-day clean-up removes the rest). With no Codex process found above the hook there is no record, never a guess. Where Codex runs hooks from a shared server, `pid` is the server's and says only that Codex is up.
- **What it waits on**, for the card on the board: beside the live record, `<session id>.wait.json` `{ tool, since, until, key }` while the session waits on the person. `tool` is Claude Code's name for the same wait: `PermissionRequest`, `AskUserQuestion` (Codex's `request_user_input` and `request_user_input_async`) or `ExitPlanMode` (a plan-mode turn's end, not in auto-mode; in Grok Build a running `keel plan-review`, which takes the record away itself). It goes when the call has run, the session goes on, the turn ends or you write; an `…_async` question and a plan stay until you write. Codex sends no event when you allow a command, so a long one you allowed keeps "waiting" until it ends. `key` is a checksum of the call, never its text.
- **Restart:** `keel session restart`, run inside a Codex session Keel started, opens the next one in a new window and ends the old one. In any other Codex session it prints the line that starts the next one. From outside, `keel session restart <ticket>` (another terminal, or `device-run <device> restart-session <ticket>`) replaces the ticket's Codex session too (keel 2.60.0): it is found through its live record, checked, and a Claude Code session in the same worktree is left alone.
- **Auto-mode** (`docs/codex-auto-mode-plan.md`): `/keel:auto` is a skill (`$keel:auto`). A Codex session has no Remote Control, so it reaches the master by another route its own instructions give; `keel auto-ready <dir> [--app claude|codex]` (`lib/auto-ready.mjs`, the one place that decides it; exit 1 and the reason and fix on stderr) refuses turning auto on, `keel start --auto` and `keel session start --app codex` for a Codex ticket until that route is open on both Macs. `keel start --auto --app codex` also prints what an unattended run would still stop at (`codex-setup.mjs autostops`, the doctor's `codex:auto`: a rule for `git add`/`git commit` pinned to the git on PATH (or a writable `.git`), the Inbox's approval, `approval_policy`; `git push`, `gh` and the commands that write a file to a path stay questions, said but not advised away), and never refuses for it. `keel setup codex --inbox` adds the Plannotator Inbox to Codex pre-approved, for every Codex session on the Mac (asked on its own). The context nudge runs in the hooks: `keel hook event` at PostToolUse and Stop reads the last `token_count` of the session's log and, at the mod's threshold, gives the note once (`auto-nudge.ts`, `<session id>.nudged`); a Stop it blocks goes on working, so it is not logged as a stop and the live record stays `busy`.
- **What Codex may run unasked** (`codex/keel.rules`, `keel setup codex` writes it with each allowed program pinned to its `~/.local/bin` shim): reading only. A command that can write a file to a path it is given (`slack file download`, `linear … files`, `linear file download`, `grain recording transcript`) and `keel session restart` with `--master`, `--stop`, `--force`, `--handoff`, `--project`, `--apply`, `--apply-master` ask. A prefix rule can't look at a flag later in the line, so the rest is the commands' own: `lib/write-guard.ts` (loaded by the slack, linear and grain CLIs from keel's folder; `CODEX_THREAD_ID` set, or `CLAUDECODE` since keel 2.57.2) refuses an output path outside the current checkout and `$TMPDIR` (Claude Code: also its scratch folder, Grain's storage folder and `~/Downloads`), symlinks resolved and `.git`/`.claude`/`.codex` folders refused, and `claude-keel-restart` refuses `--master`, the `--apply` stages and a unit other than the checkout's own when run from Codex.

### Project masters (`keel master start`, `keel master restart`)

Every project can have its own master: the long-lived session that does the work the user hands it and, where Briefing applies, runs keel-board's Briefing (`plugins/keel-master`, contract `plugins/keel/board/docs/briefing.md`, `docs/master-per-project-plan.md`). Which project a master belongs to, its name and root come from `lib/master-project.sh`, which reads `~/.keel/config/projects.json`.

- **`keel master start [--project <id>] [--dry-run]`** (`scripts/claude-keel-master`) starts a project's master: `keel session start --local-plugin keel-master --name <name>-master --session-id <new uuid> --remote-control <name>-master "/keel-master:start"` in the project's main checkout.
  - **The project** is `--project <id>`, else `$KEEL_MASTER_PROJECT` (inside a master session), else the project of the folder it runs in (`keel project id`). Its root is the first of its `roots` that exists (`~/` expanded), its name the list's `name`. `<name>-master` is the Claude peer name and the Remote Control name (`karmasuite-master`, `agent-works-master`; every character but A-Z a-z 0-9 _ - becomes `-`). `--dry-run` prints the project, the paths and the command and starts nothing.
  - Before Claude starts it writes `<keel-board data dir>/master/<project id>/session.json` (`{ v, sessionId, pid: null, tmuxPane: null, cwd, startedAt, handoff }`). The data dir comes from `plugins/keel/board/src/lib/datadir.mjs`; `handoff` carries over from the previous file. The plugin's mod fills in `pid`.
  - It exports `KEEL_MASTER_DIR` (that project folder; an inherited value is kept only when it is this project's), `KEEL_MASTER_HANDOFFS` (`$KEEL_MASTER_DIR/handoffs`: in keel-board's data dir, no longer in the project's `workflow/`), `KEEL_MASTER_PROJECT` (the id), `KEEL_MASTER_PROJECT_NAME` and `KEEL_MASTER_NAME` (`<safe name>-master`: the peer and Remote Control name). Without `--project`, `$KEEL_MASTER_PROJECT` is used, else the folder name of `$KEEL_MASTER_DIR` — only when it is a project of this Mac's list (the old single master's folder, `<dataDir>/master`, is not) — else the project of the current folder.
  - Always in a terminal window, and closing it ends the master. Typed in a terminal it runs there; otherwise (the keel-board daemon, an agent) in a new window (`lib/terminal.sh`). When no window opens it starts without one (above); when that fails too it says so and exits 1. `--here` (internal: the restart's new window) runs in this terminal; `--pane <p>`, `--detached` and `--no-viewer` are accepted and ignored (older callers).
  - It refuses when that project's master is running or starting: `session.json`'s pid is a running Claude process; or, with no pid yet, its session id is a live interactive session in `~/.claude/sessions/*.json`; or `session.json` is under 3 minutes old (still starting). Replace a live master with the restart below.
- **`keel master restart [--project <id>] [--handoff <file>] [--force] [--stop] [--dry-run]`** replaces the project's master (`--project` as above; inside a master session it defaults to that master's own). It reads the pid from `session.json` instead of asking keel-board about a ticket; with no pid recorded yet it finds the process by session id, as above. With none found and `session.json` under 3 minutes old it exits 1 ("master is still starting"), `--force` included, rather than start a second master.
  - Graceful (the default) needs a handoff written since the master started. `--handoff <file>` records it in `session.json.handoff`; otherwise the one already recorded must be that recent. `--force` skips the check (a stuck master, when the user asks).
  - Like the ticket restart, it opens a new window, which ends the old master, stops what it left running and becomes the new one. A master whose process is already gone is started straight away.
  - **`--stop`** records the handoff the same way (the same freshness check; `--force` skips it) and ends the session and what it left running. It starts nothing: this is the end of `/keel-master:stop`, what the board's Stop master asks for.
  - Log: `~/Library/Logs/claude-keel-restart.log`.

With several keel board devices, a project's master runs on the device chosen for it in keel-board's Settings → Masters: only that device's daemon starts it, on Start only (one that is gone is marked stopped, never restarted), and a board on another device sends Brief me / Restart / Stop through the store (keel-board README, "Several devices").

The ticket form (`keel session restart [<ticket>] [--dry-run]`) is unchanged. `keel master start` needs the same sandbox exclusion as the others (`"keel master start *"`); the keel-board daemon runs it unsandboxed.

### Machine helpers (stashed)

`quit-chrome` and `mem-info` are in `plugins/keel/stash/scripts/` (not on PATH;
`keel setup` removes their old `~/.local/bin` shims).

### Time tracking (`time-log.sh`, `keel time`)

How long a ticket took, from hooks rather than a timer you remember to start.

- **`time-log.sh`**: a hook on `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Notification`, `SubagentStart`, `SubagentStop`, `Stop` and `SessionEnd`. Each event appends one line to `~/.keel/time/<project id>/<identifier>.jsonl` (`KEEL_TIME_DIR` overrides; a log from before projects, `<identifier>.jsonl` in the folder itself, is moved into the project's folder, keeping its mtime, before the unit's first write, and never over a file already there): time, event, session, subagent id, tool name (`PostToolUse`), and the phase in progress. The unit comes from `workflow-unit`, looked up when a session starts or a prompt is sent and cached per session in `~/.keel/time/.sessions/`; the phase is read from that state.yaml on every event, since a phase can start mid-turn. Sessions outside a keel workflow are not logged. It only records events; it never fails one.
- **`keel time`**: turns the log into time. `keel time` (this checkout's unit), `keel time KAR-123` (in this folder's project; elsewhere the only project that has a log for it, else it says which projects do), `keel time --all` (every project's logs, and old ones), `--idle <minutes>`, `--json`. It reads the project's folder first, then the old flat name.

```
KAR-13030
  Engaged   55m  (gaps over 10m count as away)
  Agent     49m

  By phase
  3 Plan          14m      agent 8m
  4 Implement     41m      agent 41m
  No phase        3m       agent 1m
```

**No phase** is time on the unit with no phase in progress: before the first one starts, between one ending and the next starting. It counts in the totals.

What counts (`lib/time-tracking.ts`, tested in `lib/time-tracking.spec.ts`: `node --import tsx --test lib/time-tracking.spec.ts`):

- **Agent**: Claude working. A turn runs from the prompt to `Stop`, and a subagent from `SubagentStart` to `SubagentStop`, background ones included. Only a prompt starts a turn: tool events between turns are ignored. That matters because plugins' own calls raise `PostToolUse` too — the statusline mod's Vercel check, an MCP call every 2 minutes while idle, once billed an idle session ~3 hours of "agent time" (KAR-13030, 2026-10-09).
- **Engaged**: agent time plus your gaps between turns (reading, thinking, answering a permission prompt), when a gap is under the idle cut-off (10 minutes). A gap runs from `Stop` to your next prompt; a longer one is time away and counts nothing.
- **Which phase**: each event goes to the phase whose run in state.yaml (`started_at` → `ended_at`, per iteration) covers it, where the state is at hand (`keel time` in the unit's checkout, `--write`, the pane); else the phase logged with it. Logs from before the per-event phase read stamped the phase of the last prompt, which put KAR-13178's implementation run, started mid-turn, under no phase. A turn that moves on to the next phase splits there. The statusline mod's own Vercel calls (`list_deployments`, `list_deployment_aliases`) are dropped, so they can't keep a turn with no `Stop` running.
- Both are **unions of intervals**: parallel subagents, a background agent beside the turn, or two sessions on one ticket count once.
- A turn that never reached `Stop` (Esc, a crash) counts only up to the cut-off.
- A session still going counts up to now (its running turn, or the gap you are in), if it was heard from within the cut-off. The `/keel-project` pane shows each phase's engaged time this way, then No phase (when any) and the unit's total, engaged and agent, refreshed every 60 seconds while it is open. The total is a union too, so not the sum of the phase rows.

**In state.yaml.** On `Stop` and `SessionEnd` the hook also runs `keel time --write` in the background, which writes the figures and each phase's sessions into the checkout's own `state.yaml` (only when one changed, editing those fields in place):

```yaml
phases:
  - number: 3              # 9 in a version 1 file
    ...
    engaged_minutes: 14      # this phase, all iterations
    sessions:                # who worked on it, oldest first
      - { id: "0f3c…", app: claude, started_at: "2026-10-09T05:00:00Z", ended_at: "2026-10-09T05:40:00Z" }
      - { id: "01a2…", app: codex, started_at: "2026-10-09T05:42:00Z", ended_at: null }
    iterations: …
```

and above `phases:`

```yaml
time_spent:
  engaged_minutes: 55        # the whole unit, overlaps counted once
  idle_cutoff_minutes: 10
  updated_at: "2026-10-09T06:00:00.000Z"
```

- **`sessions`**: one entry per session, from its first to its last event in the phase; `ended_at` is null while it is still there, or when its end was never seen (a crash). A window only opened or left waiting did no work and isn't listed. `app` is missing for a session logged before keel 2.46.0. An entry this Mac's log doesn't know stays: the ticket ran on another Mac.
- **The lists that grow stay last:** `phases` in the file, `iterations` in its phase. Agents add to them by appending text, and a block written after one took the new entry in and broke the file (KAR-13750).
- **A file that no longer parses** is never rewritten. The next hook tells the agent what is wrong, once per change (`lib/state-check.sh`, `state-check.mjs`; `time-log.sh` in Claude Code, `keel-hook` in Codex).

All are in the state schemas. The figures count only what the events close (no running turn), and a ticket restart (`keel start`) keeps them.

The log keeps events, not totals, so a different cut-off recounts the past. keel-board's backup sweep uploads each unit's log beside its transcripts (`time-log.jsonl.zst`).

### Auto-mode state (`auto`, `phases[].session`)

Auto-mode lets a ticket's agent run the phases after Phase 1 without waiting on the
user (design and contract: `docs/auto-mode-plan.md`). There is no command for its
state: the agent edits `state.yaml` against the schemas, as it does for phase status.

- **`auto`** (top level, all three schemas): `{ on, since, by }`; `by` is who
  changed it (`you`, `keel-start-ticket`, `board`, a peer's name). Absent means off.
  `keel start <ticket> --auto` writes it itself (`by`: `$KEEL_AUTO_BY`, else
  `keel-start-ticket`) and launches the session with Remote Control
  (`KEEL_REMOTE_CONTROL=1` in its environment, which keel-claude reads like
  `keel session start --rc`; a bare `--rc` before the first-message prompt would take the
  prompt as its name); with `--no-launch` it prints
  `KEEL_AUTO=1` beside `KEEL_WORKTREE=` and `KEEL_PROMPT=`. A restart of a ticket
  (`keel start` again) keeps the block (`lib/ticket-state.ts`).
- **`auto.lifted_ask`** is retired (keel 2.5.0): auto-mode no longer changes permission
  settings. An older file may still have it; keel-board drops it at the next change.
- **`phases[].session`** is the session id (`keel session id` prints it in either app) that
  started the phase; on the plan and the implementation each `iterations[]` entry has its own.
  Resuming a phase already in progress overwrites it (and the last iteration's) with
  the current id: the latest session to work a phase is the one the session check
  must see. `skipped_by` says who skipped a SKIPPED phase. An absent `session` is
  unknown and never refuses anything.
- **`keel session restart`** reads `auto.on` of the ticket it restarts (see "New
  sessions").
- Tests: `lib/ticket-state.spec.ts`, and the restart cases in `lib/try-windows.spec.ts`.

### Projects (`keel project`)

Which folders on this Mac the Keel plugins work in, and which project each one
is. A folder becomes a project only when a person runs `keel project add` in it,
once per Mac; nothing registers by itself. Design: `docs/multi-project-design.md`
(sections 1 and 1a).

```bash
keel project add [--name <name>] [--id <id>] [--prefix <P>] [--no-board] [--no-backup] [--yes]
keel project prefix <P> [--project <id>]   # the prefix of the project's unit ids: AGW-1, AGW-2, … (1-4 letters or digits; see "Unit ids" below)
keel project remove [<id>] [--yes]   # this Mac only; stored cards and backups stay
keel project reid <old> <new>        # this Mac's project takes the id the board's store has (run by keel-board's daemon; time logs follow)
keel project set <id> board|backup on|off   # one switch, no question (the board's "Stop showing on this Mac")
keel project list [--json]
keel project show [--json]           # the project this folder is in
keel project id | root               # one value, for scripts; exit 1 outside a project
keel project profile [--json]        # the project's profile, if it has one
keel project profile --set <folder> | --unset [--yes]
keel project is                      # exit 0 inside a project, 1 outside, no output
```

- **Optional plugins** (`lib/optional-plugins.ts`: each one's use, source and steps per Mac;
  a new plugin of Keel's marketplace needs an entry, `optional-plugins.spec.ts`): `keel project
  plugins add keel-linear@keel` (or slack, grain) also puts that source in the `keelProfile`,
  unless it names it already, and `remove` takes it out; both in one write. A project still on
  a `profile.json` keeps its sources as they are. A project without a list starts it from what
  Claude Code has on there. Until this Mac has applied the list, `profile check` takes such a
  source as good (`pluginComing`), so keel-board shares the profile at once.
- **The list** is `~/.keel/config/projects.json` (`KEEL_CONFIG_DIR` overrides the folder).
- **The id** is generated once (`<name>-<6 random characters>`) and never derived
  from a path or a remote, so a moved folder or a renamed repository keeps it.
- **Remotes** (every remote of the checkout, as `host/owner/repo`) only recognise
  a project: a second clone with a shared remote joins it, and another Mac joins
  with the same remote or with `--id`.
- **Worktrees** belong to the main checkout they were made from; `add` in a
  worktree registers the main checkout.
- **`add` and `remove` ask first** and refuse without `--yes` when there is no
  terminal to ask on, so an agent cannot add a project on its own.
- **The `KEEL_PROJECT_ROOT_PATH` checkout is added once, by itself** (the hidden
  `keel project import-legacy <folder>`, run by the session start, `keel setup
  apply` / `update` and the first hook): the one folder that becomes a project
  without `add`, because it was named by hand before the list existed. The list
  is marked (`legacyImported`), so removing it later is not undone.

**Who reads the list.** Hooks and shell scripts use `lib/project.sh` (jq and one
git call, about 15 ms; `keel project is` costs a node start):

| Function | Answers |
|---|---|
| `ksp_project_root [dir]` | the main checkout of the project `dir` is in, when it is on the list; exit 1 otherwise |
| `ksp_any_project` | whether the list holds any project |
| `ksp_profile_file [dir]`, `ksp_profile_dir [dir]` | the project's `profile.json` and its folder; exit 1 without a profile (about 25 ms) |
| `ksp_profile_get <jq filter> [dir]` | one value of the profile; exit 1 when it does not say |
| `ksp_project_id [dir]` | the registry id of the project `dir` is in; exit 1 outside one (no node, no second git call) |
| `ksp_flow_follows [dir]`, `ksp_switch board\|backup [dir]` | whether keel-board's daemon follows this project (its id is in `<keel-board data dir>/tracked.json`; the data dir is `KEEL_BOARD_DATA`, else `~/.keel/plugins/keel/data/board`), and the project's own switch. Ask both before handing keel-board a folder (TypeScript: `flowServes` in `lib/worktree.ts`) |

| Any project on the list | Only what the project's profile says |
|---|---|
| `time-log.sh`, `session-title.sh` | |
| `keel worktree remove` (from the project's main checkout) | `create-worktree`: folder, copies, setup (`worktree`); without a profile, a plain worktree |
| `lib/peer-name.sh` (the device label from `device.json` and, with 2+ projects followed, the project's name from `tracked.json`, both in keel-board's per-Mac data folder) | `worktree-create.sh`: the KarmaSuite worktree for a ticket-like name (`worktree.ticket_names`) |
| `ensure-setup.sh` and `keel-claude`: the Keel rules (`rules/keel-rules.md`; `keel-rules-ticket.md` unless it is a master; the auto-mode page while `auto.on` is set) | the status line and the project pane: only the parts the project's `sources` call for |
| `ensure-setup.sh`: the "run setup" line when the list is empty | `ensure-setup.sh`: the project's own rules (`rules`) |
| the status line and the project pane (`project-context`): nothing outside a listed project | |

keel-board, the master launchers, the plugin finder and the machine-level parts of
`keel setup` still read `KEEL_PROJECT_ROOT_PATH`.

### Unit ids (`<PREFIX>-<n>`)

A unit of work that did not come from a tracker gets the id `<PREFIX>-<n>`
(`AGW-1`, `AGW-2`, …). As with a ticket, the identifier (`unit.identifier`, the
card, the peer name, the time log's name) is upper case, and the unit's folder
under `workflow/<user>/units/`, its worktree and its branch are lower case
(`agw-1`); `unit.name` stays the title. Units made before keep their slug ids.

- **The prefix** comes from the repository's name (the last segment of its first
  remote, else the folder's), split on `-`, `_`, `.`, spaces and lower-to-upper
  case changes: 1 word, its first 3 letters; 2 words, 2 + 1; 3 words, one each;
  4 or more, the first four words' first letters; upper case (`karmasuite` KAR,
  `agent-works` AGW, `ks` KS). It is kept while it clashes with nothing: another
  project's prefix (this Mac's list and the board's store rows), or a ticket key
  of the project (`ticketPrefixes` of its profile, and the `workflow/*/tickets/`
  folders).
- **On a clash** a person gives one: 1 to 4 letters or digits, starting with a
  letter. `keel project add` asks at a terminal (`--prefix` gives it; with no
  terminal the project is added without one); `keel project prefix <P>` sets or
  changes it later. It is kept in the registry (`unitPrefix`) and on the store's
  `projects/<id>` row (`keel board projects set-prefix`, a transaction that refuses
  a prefix another project has); a Mac joining the project takes the store's.
- **`keel start`** never asks. With no prefix yet it makes the rule's one and keeps
  it when nothing clashes; on a clash it stops with the text `This project has no
  unit prefix yet, and "<P>" is taken (<why>). Ask the user for one (1 to 4
  letters or digits, starting with a letter), then run: keel project prefix <P>`.
  An agent asks the user and runs `keel project prefix` itself: it needs no
  terminal. `keel doctor` (`project:prefix`) lists the projects on this Mac
  that have none yet.
- **The number** is the store's (`keel board projects next-unit <id> --at-least
  <n>`: a counter on the project's row, in a transaction), never below the
  highest `<PREFIX>-<n>` in the project's unit folders (main checkout and
  worktrees) and local branches plus one. Without the store (keel-board not set up,
  the board switch off, offline) it is that plus one.

### Profiles in `projects.json` (`keelProfile`)

A project's profile now lives in its own entry of `~/.keel/config/projects.json`,
as `keelProfile`. keel-board's daemon shares it with every Mac through the store,
where the newest wins (`docs/project-layers.md`; exact shapes in
`docs/project-layers-contract.md`; to write a plugin a profile can use:
`docs/keel-plugins.md`). A project with no `keelProfile` still uses its
plugin's `profile.json`, the **legacy** shape below, unchanged.

```jsonc
"keelProfile": {
  "ticketPrefixes": ["EX"],
  "worktree": { "dir": "../example-worktree", "ticket_names": true, "copy": [".env", "notes"] },
  "rules": ["example-plugin:rules/example.md", "example-plugin:rules/sources/linear.md"],
  "sources": [{ "name": "linear", "can": ["start", "context"], "recognises": "^EX-[0-9]+$", "start": "keel:start-ticket" }],
  "master": { "plugins": ["example-master"], "rules": ["example-plugin:rules/master.md"] },
  "review": { "loop": "greploop", "rerequest": "@reviewer-bot review" },
  "knowledge": { "path": "~/docs/example-knowledge" }
}
```

- **No command and no prompt text.**
  - Prompt files are named `<plugin>:<path>`: a `.md` file inside a plugin
    switched on in the project.
  - The one command a profile names, a source's `start`, is
    `<plugin>:<name>`, which must be declared in that plugin's
    `keel-plugin.json` `commands`.
- **No `use` field on a source.** A source's text for the agent is one more
  rules file, loaded in every session with the others.
- **No inline setup commands.** A plugin answers the worktree itself:
  `keel-plugin.json` `events.worktree-setup.before` runs in the main checkout
  before the worktree is made, and `.after` runs in the new worktree after the
  copies. Each runs for every plugin switched on in the project, in name order,
  with the project config on stdin and `KEEL_PLUGIN_ROOT` set.
- **Edit it** on the board (Settings → Project settings), with
  `keel project profile set|unset|replace`, or by hand in the file. Every edit
  is checked (`lib/profile-check.ts`, `keel project profile check`).
  `keel project profile import` turns a legacy `profile.json` into
  `keelProfile`. It refuses until every reference resolves.
- **This Mac's own values:**
  - `overrides` (`worktree.dir`, `knowledge.path`, `plugins.<plugin>.<key>`),
    set with `keel project override set|unset|list`;
  - `roots`.

  Neither leaves the Mac.
- **`master.plugins` needs a declaration.** A keelProfile can arrive from the
  store, so the master loads a `master.plugins` entry only when a plugin switched
  on in the project lists it in its `keel-plugin.json` `"masterPlugins": [...]`;
  `keel master start` says on stderr which it left out, and the profile check
  (`keel project profile check`) reports it. A legacy `profile.json` is unchanged.
- **Writes** take a lock (`projects.json.lock`, an owner token inside, up to 15 s
  of waiting) and change only their own fields. Checking references happens
  before the lock; if the entry changed meanwhile the write is refused as
  stale (exit 3), as is a `sync-write` whose `expectKeelProfile` no longer holds.
- **If the file is broken,** readers use keel-board's last good copy,
  `projects.last-good.json`.
- **Not synced yet** (a new Mac, keel-board on): the SessionStart line says so
  and the doctor's `projects:sync` reports it. `create-worktree` stops only when
  the daemon's `projects-sync.json` exists and lacks the project; with the file
  missing altogether (a keel-board too old to write it, or not started) it warns
  on stderr and makes the worktree.

### Profiles (`profile.json`, legacy)

What is one project's own lives in a **profile**, not in this plugin: one
`profile.json` in a profile plugin (`plugins/ks-karmasuite` is KarmaSuite's).
Every field is optional; a script whose part is missing does nothing.

```json
{
  "name": "Example",
  "project": { "remotes": ["github.com/acme/example"] },
  "worktree": {
    "dir": "../example-worktree",
    "ticket_names": true,
    "before": ["a command run in the main checkout before a worktree is made"],
    "copy": [".env", "notes"],
    "setup": ["npm ci", "npm run build"]
  },
  "rules": ["rules/example.md"],
  "sources": [{ "name": "linear", "use": "how the agent uses it", "can": ["start", "context", "status", "updates"] }],
  "knowledge": { "path": "~/docs/example-knowledge" },
  "ticketPrefixes": ["EX"],
  "review": { "loop": "greploop", "rerequest": "@reviewer-bot review" },
  "master": { "plugins": ["example-master"], "rules": ["rules/master.md"] }
}
```

- **Which project a profile is for.** A project on the list uses the first
  profile that names one of its remotes (`project.remotes`, as `keel project show`
  prints them). Looked at, in order: the folders in `KEEL_PROFILE_PATH`
  (colon-separated), the plugins beside this one, every known marketplace's
  copy of its repo.
- **By hand**, for a project with no remote or a profile kept elsewhere:
  `keel project profile --set <folder>` (the folder holds `profile.json`;
  `--unset` takes it away). It asks first, and it wins over the remotes.
- **Never from the project itself.** A profile's commands are run by hooks,
  outside the sandbox, so a `profile.json` inside the project's checkout or
  worktrees is never read, and `--set` refuses such a folder. Otherwise any
  cloned repository could run commands at the end of a turn.
- **`worktree.dir`** may start with `~/` (create-worktree expands it for a legacy
  profile too).
- **Commands** (`worktree.before`, `worktree.setup`) run through `bash -c` with
  `KEEL_PROFILE_DIR` set to the profile's folder (so a profile can call its own
  scripts) and `KEEL_MAIN_DIR` set to the main checkout.
- **`rules`** are files inside the profile's folder, added to the session's
  context at session start, after the Keel rules.
- **A file that does not parse** is not "no profile": `--set` refuses it, and
  `keel project profile` and the doctor's `profile` line name the file.
- **See it:** `keel project profile [--json]` in the project. `keel doctor`
  has `profile` and `profile:plugin` lines.
- **`sources`** say where a project's work and context come from, beside its
  backlog file and the user's words: `{ name, use, can }`, where `use` is text
  for the agent (which command or MCP server, and how) and `can` lists what
  the source offers (`start`, `context`, `status`, `updates`). With
  `recognises` and `start`, `keel start` hands a matching item to that command.
  `{ "backlog": "<path>" }` names another backlog file. **`knowledge.path`** is
  the project's knowledge base. The workflow commands read both
  (`/keel:project-manager`, "Unit Workflow").
- **`ticketPrefixes`** are the keys of the project's tracker tickets (`["KAR"]`
  for `KAR-123`). A unit's id is `<PREFIX>-<n>` (`keel start`, `keel project
  prefix`), and the prefix may never be one of these keys, nor one of the
  `workflow/*/tickets/<KEY>-<n>` folders' keys. Without the field only those
  folders are looked at.
- **`review.loop`** is the name of the review-loop skill the project's agent
  runs after it opens its PR (`"greploop"`): the finish of an auto-mode run
  (PR, then the loop, then the P0 tests) and any session that wants a review
  before the PR goes to people. The commands read it with `keel project profile
  --json` (`.profile.review.loop`; TypeScript: `reviewLoopOf` in `lib/profile.ts`).
  Generic by design: the skill is the project's to install (a plugin of its
  own), and a profile without the field has no loop, so the agent skips that step.
- **`review.rerequest`** is the PR comment that asks the project's reviewer for
  a new review (a review bot's mention). The agent posts it after every push to
  an open PR's branch made outside the review loop, which asks for its own
  reviews (keel-rules, "Pull Requests"; TypeScript: `reviewRerequestOf`).
  Without the field no comment is posted.
- **`master.plugins`** are the project's own master-only plugins: the master
  session loads them for itself, after keel-master, the same way (`keel master start`
  passes `--local-plugin <name>`; `keel-claude` loads each with `--plugin-dir` from
  its marketplace's copy and switches it on as `<name>@inline` for that session).
  They are never installed and are no part of a bundle; give them
  `"defaultEnabled": false` in the marketplace. Found in any known marketplace
  (`ksr_marketplace_root`: keel's first, then the others; the marketplace.json
  entry's `source`, else `plugins/<name>`). A master started before the field was
  set picks them up at its next start or restart. A master in Codex gets their skills only
  (`codex-master.mjs` lists them in its first context; `KEEL_MASTER_PLUGINS`, their folders).
- **`master.rules`** are rules only the project's master gets: files of the
  profile plugin (paths relative to its folder, like `rules`), appended to the
  master's system prompt after the Keel rules (`keel master start` passes
  `--append-rules <file>` to `keel-claude`, which joins them into one
  `--append-system-prompt-file`). In the system prompt they survive compaction,
  and Claude records them with the session. A change reaches the master at its
  next start or restart. The top-level `rules` still go to every session in the
  project, the master included.
- **Sources are enforced** (`lib/source-guard.ts`): in a project on the list,
  `slack`, `linear`, `grain` and `keel start` refuse to run unless the
  profile names that source, and print the project's sources. A project without
  a profile names none. Outside the list they run as before, so they stay
  general tools. `--outside-profile` lets one command through for a deliberate
  one-off; it is a guard against accidents, not against intent.
- **What a profile is not.** It is only what this plugin itself has to read.
  A project's own hooks (a guard on a
  database), its own commands (a type check, a deploy), its message templates
  and its skills are ordinary parts of its profile plugin, loaded by Claude, and this plugin knows nothing
  about them. `ks-karmasuite` has all four.
- **Skills, hooks and commands** of a profile plugin are Claude's to load, so
  the plugin must be enabled in the project for those. When it is not, the
  session start says so in one line and `keel doctor` warns
  (`profile:plugin`). The profile's own parts above need no install.

TypeScript reader: `lib/profile.ts` (`profileFor`, `findProfile`).

Logic in `lib/project.ts` and `lib/profile.ts`, tested in `lib/project.spec.ts`;
`lib/project-sh.spec.ts` runs the shell lookups and the TypeScript ones over the same
folders, tests each script above, and checks that KarmaSuite's profile runs the
commands the scripts ran when they were written into them.

### Start a unit of work (`keel start`)

```bash
keel start "<what to do, in your own words>"
keel start --backlog "<entry title | #n>"     # an entry of the project's backlog file
keel start <item>                             # an item of a source the profile describes (a ticket id)
keel start --list-backlog
#   --name <title>   --id <unit id>   --no-launch (print KEEL_WORKTREE= and KEEL_PROMPT= instead of starting Claude)
```

Starts a **unit of work** in the project the current folder is in (it must be on
the list: `keel project add`). Five steps, none of which names a product: find the
project, name the unit, write its `state.yaml`, make its worktree
(`create-worktree`), start the session with the project-manager prompt. It asks
nothing on the terminal, so another session can call it.

- **Where the unit comes from** (`unit.source.kind` in its state):
  - `prompt`: the words themselves. The first sentence is the title, the whole
    text the description.
  - `backlog`: an entry of the backlog file (`docs/backlog.md`): a top-level
    list item whose bold lead sentence is its title. Chosen with `--backlog`,
    or when the words are exactly an entry's title. The entry is removed when
    the work ships.
  - **a source the profile describes** (`sources` in `profile.json`): when one
    has `recognises` (a regular expression) that matches the argument and a
    `start` command, that command gets the argument and takes over. KarmaSuite's
    profile sends `KAR-123` and Linear URLs to `keel start` this way; in a
    project without such a source the same text is plain words.
- **The unit's id** is the title's slug (`add-a-dark-mode-toggle`, `-2` when
  taken): its workflow folder, worktree and branch name, and its session name.
- **Its state** is `workflow/<user>/units/<id>/state.yaml` with a top-level
  `unit:` block where a ticket's has `ticket:` (`schemas/v2/unit-state.schema.json`).
  `identifier`, `name` and `url` carry the same names, so the status line, the
  pane, the session title and the time log read it as they read a ticket. A
  ticket's file is not changed. `<user>` is the workflow folder already there,
  else a slug of `git config user.name`.
- **Starting it again is not a reset:** the same words, or `--id`, find the unit
  and its worktree; phases, PRs and time stay. While the worktree is on disk
  its `state.yaml` is the live one and is carried into the main checkout as
  the file it is. When the worktree was removed and the branch kept
  (`keel worktree remove` without `-D`), `create-worktree` makes the worktree on
  that branch again, with its commits.
- **`workflow/` and `.claude/settings.local.json`** are ignored locally
  (`.git/info/exclude`) when the repository does not ignore them, so a
  worktree stays clean and `keel worktree remove` works. The repository's own files
  are not touched.
- **In the session** `/keel:project-manager` runs the ticket phases (1, 2, 3, 4)
  with its "Unit Workflow" rules: context from the request and the project's
  sources, no Linear or Slack step unless a source offers it, the knowledge base
  only when the profile names one.

Logic in `lib/unit.ts`, tested in `lib/unit.spec.ts` and `lib/project-sh.spec.ts`.

## Output Format

A new ticket's `state.yaml`, shortened (the full shape: `schemas/v2/ticket-state.schema.json`):

```yaml
version: 2
worktree_dir: "~/karmasuite/karmasuite-worktree/KAR-123"
ticket:
  identifier: "KAR-123"
  name: "Ticket title"
  url: "https://linear.app/..."
slack:
  project_thread: null
  release_thread: null
prs: []
phases:
  - number: 0
    name: "ticket-initialization"
    status: "COMPLETED"
```

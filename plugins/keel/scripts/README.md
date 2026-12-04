# Keel Scripts

CLI scripts for Linear integration and Keel workflow management.

## Setup

`plugins/keel/init` (clone) or the `/keel:setup` skill (installed) — both run
`keel-setup`. Tokens go in the Keychain, plain settings in `~/.config/keel`:

```bash
keel-config secret linear.LINEAR_API_KEY   # hidden input; also slack.SLACK_TOKEN, grain.GRAIN_API_TOKEN
keel-config set keel.KEEL_PROJECT_ROOT_PATH ~/karmasuite/karmasuite
keel-config list
```

### Setup and config tools

- **`keel-setup doctor [--json]`** — read-only check of tools, plugin folders,
  shims and PATH, config and secrets, sandbox excludes, keel-board store and
  daemon, and `keel-board:device` (info): this device's keel-board id and name
  (`keel-board device-id --json`) and, with Firestore, whether the store is set up
  for [several devices](../../keel-board/README.md#several-devices) (`meta/settings`,
  through the daemon's store-check); when it isn't, the fix is the one-time
  backfill command with this data dir filled in; and `keel-board:version`: this
  device's keel-board against the store's ([Versioning](../../keel-board/README.md#versioning),
  from the daemon's `version-status.json`), an error while it is behind on the
  data format (its board is read-only), a warning when behind on the release
  or after a failed update, the fix `keel-board update`; `keel-board:release`: the
  daemon's last release check (a warning when a new Keel release is out, the fix
  `keel-setup update`); and `plugins:copies`: a warning when the Keel commands here
  run another version than Claude loads in the checkout, the fix `keel-setup
  update`. **`keel-setup apply [--dev] [--yes]`** — config folder, registry (clone roots only),
  `~/.local/bin` shims, a PATH line in the shell's startup file (zsh
  `~/.zshrc`, bash `~/.bash_profile` on macOS / `~/.bashrc`; printed when it
  can't tell or write), deps, project path, legacy import; `--dev` loads the
  clone as the keel directory marketplace. **`keel-setup claude-settings
  --self`** — the first step with the sandbox on, which you run: excludes only
  `keel-setup`, so Claude can run the rest of setup (the doctor's
  `sandbox:keel-setup`, an error, listed first). **`keel-setup claude-settings
  [--yes] [--keel-board]`** (alias `sandbox`) — Claude runs it once you agree. With
  the sandbox on, it adds the Keel commands to `sandbox.excludedCommands`
  (`keel-board`'s only when keel-board is enabled in the project, or `--keel-board`), the
  deny rules `Bash(security *)` / `Bash(/usr/bin/security *)` (the sandbox does
  not block the Keychain, so without them the agent could print a token with
  `security find-generic-password -w`; the Keel CLIs call `security` themselves
  and are unaffected) and `env.KEEL_MOD_STATUSLINE` in `~/.claude/settings.json`
  after a yes (backup
  `settings.json.bak-ks`). **`keel-setup statusline`** — optional, suggested by
  `apply` and `/keel:setup`: sets `statusLine` to `~/.local/bin/statusline` in the
  KarmaSuite checkout's `.claude/settings.local.json` (that checkout only) and
  copies it to its worktrees; asks first, `--yes` from Claude's `!`.
  **`keel-setup remote-control [--yes|--remove]`** — optional; suggested (a doctor
  `warn`) once 2+ devices share the keel-board board: sets `keel.KEEL_REMOTE_CONTROL=1`
  (`--remove` unsets it), so `claude-keel` starts Claude with `--rc` and agents on
  different Macs can message each other. Claude honours
  `remoteControlAtStartup: true` only in user settings, never a project's. The
  marked `claude` shell function earlier versions wrote into the shell's startup
  file is no longer used: it offers to remove it (the doctor's
  `remote-control:shell` warns while it is there).
  **`keel-setup version [--json]`** — each Keel plugin's version three ways: the copy
  the commands run (resolved live, as the shims do), the one Claude loads in the
  checkout, and the marketplace's newest (as of its last update), plus
  keel-board's daemon and the store, with the fix for whatever is behind (usually
  `keel-setup update`).
  **`keel-setup update [--check] [--no-restart] [--json] [--auto]`** — brings every
  Keel plugin on this machine (ks-suite, keel, keel-board, keel-master, keel-browser) to the
  newest release. Installed: `claude plugin marketplace update karmasuite`, then
  `claude plugin update` for each out-of-date install entry, run from its own
  folder (the checkout and every worktree; a removed worktree is skipped). A
  clone: `git pull --ff-only`, only on a clean `main`, else it refuses. Then the
  new copy rewrites the shims and, unless `--no-restart`, restarts keel-board
  (`keel-board update --no-fetch`) when it changed. `--check` only looks; `--json`
  prints one JSON line. One run at a time (a lock in `~/.config/keel`), logged to
  `~/.config/keel/update.log`. Exit 0 updated / current / available, 1 refused or
  failed, 2 usage, 3 another update is running. keel-board's daemon runs
  `--check` hourly and the update itself; open sessions then reload on their own
  (see the plugin README). **`keel-setup shims`** — quiet: rewrites the
  `~/.local/bin` shims and prunes the registry (what `update` runs from the new
  copy).
  **`keel-setup tools [--yes] [name…]`** — installs the missing tools the doctor
  checks (node, git, jq, tmux, terminal-notifier, zstd, ffmpeg, gh) with
  Homebrew, after a yes; only those. Fixes without a leading `!` are ones
  Claude runs itself (asking first).
  **`keel-setup store …`** — keel-board's store.
- **`keel-config list|get|set|secret|unset|import-legacy`** — the config, per
  tool namespace (`lib/keel-config-keys.txt`). Secrets: Keychain service
  `keel.<namespace>`; plain values: `~/.config/keel/<namespace>.env`. Lookup:
  real env → store → legacy `scripts/.env` / `../.config`. Readers:
  `lib/keel-config.sh` (shell), `lib/env.ts` (TS CLIs).
- **`keel-root <plugin>`** — a Keel plugin's folder, resolved live on every call
  from Claude Code's own `known_marketplaces.json` and `installed_plugins.json`
  (`lib/keel-root.sh`): `KEEL_ROOT_<NAME>` → a directory marketplace's folder (a
  clone read in place) → the `installed_plugins.json` entry for the cwd's
  project (a worktree's own), then the KarmaSuite checkout's, then user scope, highest
  version first (an entry whose folder is gone is skipped) → the registry
  `~/.config/keel/plugins.json`, which keeps only clone roots → the sibling folder
  → `claude plugin list --json`. Never use `../<plugin>` paths, and never store a
  versioned plugin-cache path: an update leaves the old folder behind. The
  `~/.local/bin` shims (`# keel-shim v2`) carry the same resolver inline, with no
  folder baked in and no `claude` call; the SessionStart hook rewrites older
  shims once.
- **`claude-keel [--dir <dir> [--pane <tmux-pane>]] [--rc] [--local-plugin <name>]… [claude args…]`**
  — the command to start Claude for KarmaSuite. It runs `keel-claude`; with
  `--dir`, in that folder (see "New sessions" below). `--rc` turns Remote
  Control on for that session whatever the setting.
- **`keel-claude`** — the launcher behind `claude-keel`, `claude-keel-restart`,
  `claude-keel-master` and `keel-start-ticket` (not on PATH: they
  run it by its path): plain `claude`
  once the plugins are installed (in the checkout's `.claude/settings*.json` or
  user-wide), the old `--plugin-dir` launch before. An on-demand plugin
  (keel-master, and a project's own master-only plugins from its profile's
  `master.plugins`) is never installed: it loads for that session with
  `--plugin-dir` from its marketplace's copy of the repo (`ksr_marketplace_root`:
  keel's marketplace first, then any other known one). It names the session (`--name`) after the workflow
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

### Moving a Mac from the old KS names (`keel-setup migrate-from-ks`)

One time, per Mac, after the plugins were renamed from KS to Keel and with the old
board stopped (`ks-flow stop`; close the Claude sessions there). It is the only
code that knows the old names. Run it by its full path, since the `keel-*` shims
do not exist yet: `~/git/keel/plugins/keel/scripts/keel-setup migrate-from-ks`.
It refuses while the old board runs (the launchd job `com.ksflow.ingester[.try]`
loaded with a pid, a process in the old data folder listening on a board port, or
PocketBase serving from it), prints what it will move, asks once (`Move? [y/N]`,
read from the terminal; no `--yes`), then:

- `~/.config/ks` and `ks-try` become `keel` and `keel-try` (`ks.env` → `keel.env`,
  keys `KS_FLOW_X` → `KEEL_BOARD_X`, `KS_X` → `KEEL_X`);
- each Keychain item `ks.<ns>` is copied to `keel.<ns>` (account renamed the same
  way), read back, compared, and only then deleted; a secret is never printed;
- `~/.claude/plugins/data/ks-flow` → `keel-board` (its `.env` keys renamed; links
  into the old folder removed), `~/.claude/ks-time` → `keel-time`;
- the launchd job and its plist are removed (the new board writes its own);
- `workflow/<user>/ks-master` → `keel-master` in each listed project;
- in each listed project's checkout and worktrees, `.claude/settings.local.json`
  loses the `ks@`, `ks-flow@`, `ks-master@`, `ks-browser@`, `ks-agent-limit@karmasuite`
  entries (the rest stays); old command names in `~/.claude/settings.json`'s sandbox
  `excludedCommands` and permission rules become the new ones (backup
  `settings.json.bak-ks`);
- old `~/.local/bin` shims and the rc file's KS marks go (the PATH line stays, under
  the Keel comment), the old names leave `plugins.json`, then `keel-setup apply` runs;
- paths to the old folders inside the values of `*.env` files in `~/.config/keel[-try]` and
  the board's data folder (`FIRESTORE_CREDENTIALS=~/.config/ks/key.json`) follow the move,
  also on a Mac that already ran it; comments and keys stay.

Nothing is overwritten: where the Keel name already exists, only what is missing is
moved (`keel.env` gets the keys it lacks) and the rest is listed as kept. It does not
start the board. It lists the old `claude plugin install` entries still in Claude's
registry for you to uninstall. A second run finds nothing to do. `--dry-run` prints
the plan only. Tests: `lib/migrate-from-ks.spec.ts` (a throwaway HOME, a fake
`security` and `launchctl`; `KEEL_SECURITY_BIN`, `KEEL_LAUNCHCTL_BIN`, `KEEL_LSOF_BIN`,
`KEEL_PGREP_BIN` and `KEEL_MIGRATE_TTY` point them elsewhere).

## Scripts

### Linear CLI

Comprehensive CLI for all Linear operations.

```bash
# Show help
npx tsx linear-cli.ts --help

# List projects
npx tsx linear-cli.ts project list
npx tsx linear-cli.ts project list --json

# Get project details
npx tsx linear-cli.ts project get <project-id>
npx tsx linear-cli.ts project from-url "https://linear.app/team/project/my-project-abc123"

# List project updates
npx tsx linear-cli.ts project updates <project-id-or-url>
npx tsx linear-cli.ts project updates <project-id> --json

# Create a project update
npx tsx linear-cli.ts project update <project-id> --body "Completed sprint goals. All tests passing."
npx tsx linear-cli.ts project update <project-id> --body "On track for delivery" --health onTrack
npx tsx linear-cli.ts project update "https://linear.app/team/project/my-project" -b "Update text" -h atRisk

# List/get issues
npx tsx linear-cli.ts issue list --project <project-id>
npx tsx linear-cli.ts issue get KAR-123 --json
npx tsx linear-cli.ts issue get KAR-123 --full  # includes comments and attachments (relations always shown)
npx tsx linear-cli.ts issue list --assignee me --cycle current --sort manual  # cycle in drag-and-drop order

# Link issues (related | blocks | blocked-by | duplicate) and unlink them
npx tsx linear-cli.ts issue relate KAR-123 KAR-124 --type blocks
npx tsx linear-cli.ts issue unrelate KAR-123 KAR-124

# Move into a cycle and set manual (drag-and-drop) order
npx tsx linear-cli.ts issue update KAR-123 --cycle next --position last
npx tsx linear-cli.ts issue update KAR-123 --after KAR-124
npx tsx linear-cli.ts issue batch-get KAR-1 KAR-2 KAR-3 --json    # read many issues in one query per team (state name/type/color, priority, estimate, url)
npx tsx linear-cli.ts issue bulk-update KAR-1 KAR-2 KAR-3 --cycle next  # one issueBatchUpdate request, ≤50 issues, no sortOrder sent
npx tsx linear-cli.ts issue create --title "Follow-up" --team KAR --related KAR-123 \
  --description-file desc.md   # file form keeps backticks off the command line ("-" = stdin)

# List attachments/resources for an issue
npx tsx linear-cli.ts issue attachments KAR-123
npx tsx linear-cli.ts issue attachments KAR-123 --json

# Teams, users, documents, etc.
npx tsx linear-cli.ts team list
npx tsx linear-cli.ts user me
npx tsx linear-cli.ts document list --project <id>       # or --issue KAR-123
npx tsx linear-cli.ts document create --title "TAD" --content-file tad.md --issue KAR-123   # or --project <id>
npx tsx linear-cli.ts document update <id> --content-file tad.md
npx tsx linear-cli.ts project edit <id> --content-file prd.md   # or --description-file

# Document comments (separate from issue comments — see note below)
npx tsx linear-cli.ts document comment list <document-id-or-slug>
npx tsx linear-cli.ts document comment create <document-id-or-slug> "Body"
npx tsx linear-cli.ts document comment create <document-id-or-slug> "Reply" --parent <comment-id>

# Edit / delete a comment (issue or document — comment ids are global)
npx tsx linear-cli.ts comment update <comment-id> "Full new body"
npx tsx linear-cli.ts comment delete <comment-id>
```

**Document comments vs issue comments.** `comment list|create` take an *issue*; a
document id there fails with `Issue not found`. Document comments live under
`document comment ...` because the API hangs them off the document's
`DocumentContent` (`CommentCreateInput.documentContentId`), not the document row.
Replies nest under `replies[]` in `--json`, and inline comments carry the
`quotedText` they are anchored to. `update|delete` are the exception: they take
a comment id, which Linear keeps global, so `comment update` and
`document comment update` hit the same `commentUpdate` mutation and either works
on any comment.

**A document has one parent.** It belongs to a project *or* an issue: passing
both `--project` and `--issue` is refused, and `document update --issue` takes
the document off its project (the CLI says so). `--issue` goes through the live
API's `issueId` / `issue` filter, which the pinned `@linear/sdk` 29 types don't
list. Use `--content-file` for markdown with backticks, as with
`--description-file`.

**Relative paths are the caller's.** The `linear`, `slack` and `grain` wrappers
`cd` into `scripts/` so `npx tsx` resolves, and export the caller's directory as
`KEEL_ORIGINAL_DIR`; each CLI changes back to it on startup (`restoreCallerCwd` in
`lib/env.ts`), so `--content-file doc.md`, `slack … -f shot.png` and
`grain … -o out.mp4` resolve where you ran them.

**Slack text with backticks goes in a file.** `slack message send`, `reply` and
`update` take `--text-file <path>` (`-` for stdin) instead of the inline text. A
backtick anywhere on the command line, even quoted, stops the sandbox from
matching `slack` as excluded, and the CLI then dies with `listen EPERM` before
posting. A trailing newline in the file is dropped.

### Grain CLI

CLI for the [Grain public API v2](https://developers.grain.com/) — meeting recordings, transcripts, AI summaries, webhooks. Needs `GRAIN_API_TOKEN` in `.env` (Personal or Workspace token from <https://grain.com/app/settings/integrations?tab=api>).

```bash
# Verify the token (Grain has no whoami endpoint — this probes POST /v2/users)
./grain auth check

# Find calls
./grain recording list -s "onboarding" --after 2026-08-01 --scope external
./grain recording list -i participants,ai_summary --limit 20 --json

# One call in full, transcript, media
./grain recording get <recording-id> -i all --ai-format markdown
./grain recording transcript <recording-id> -f vtt -o call.vtt
./grain recording download <recording-id> -o call.mp4

# Archive media + transcript together, one folder per recording
./grain recording export <recording-id>                          # mp4 + vtt + metadata json
./grain recording export <id-a> <id-b> -f vtt,srt --force        # several calls, overwrite
./grain recording export <recording-id> --no-media -f txt        # transcript only
./grain recording export <recording-id> --dir ~/Archive/Grain    # one-off storage root

# Watch a call: export, then keyframes + transcript via claude-real-video
./grain recording watch <recording-id> -w "what did the demo show?"
./grain recording watch <recording-id> --from 12:30 --to 18:00     # window only
./grain recording watch <recording-id> --from 12:30                # from there to the end
./grain recording watch <recording-id> --max-frames 60 --scene 0.2
./grain recording watch <recording-id> --skip-export             # reuse an existing export

# Mutations
./grain recording update <recording-id> --title "Q3 kickoff"
./grain recording tag add <recording-id> customer-escalation
./grain recording share team <recording-id> <team-id>

# Webhooks and directory
./grain hook create https://example.com/hook --type recording_added -i participants
./grain hook list --state enabled
./grain user list -s luke
./grain team list
./grain meeting-type list

# OAuth2 (for distributable integrations, not for your own token).
# Client id/secret and refresh token come from .env — flags are for one-off use.
./grain oauth authorize-url --redirect-uri https://example.com/cb
./grain oauth token --code <code> --code-verifier <verifier>
./grain oauth refresh
```

`recording export` writes to `$GRAIN_STORAGE_DIR` (default `~/Documents/Grain`), one folder per recording named `<start-date>_<title-slug>_<id-prefix>/`, with the media, each requested transcript format, and the recording JSON all sharing that base name. Existing files are left alone unless `--force` — and the media existence check happens *before* the download, so a re-run never re-pulls gigabytes.

`recording watch` adds [claude-real-video](https://github.com/HUANGCHIHHUNGLeo/claude-real-video) on top: it exports, then runs `crv` on the media to produce `crv-out/MANIFEST.txt` + `frames/*.jpg` + `transcript.txt` inside the recording's folder — which is how an agent reads what was *on screen*. Because the export writes `<base>.vtt` next to `<base>.mp4` with the same stem, crv reuses Grain's transcript instead of running Whisper. `--from`/`--to` clip a window with ffmpeg first (crv itself has no time-range flag) and trim the sidecar to match. When a recording 406s on `.vtt`/`.srt`, the subtitle file is rebuilt locally from the JSON transcript so the sidecar is always there. Needs `crv` and `ffmpeg` on `PATH`; `./init` offers to install both.

Worth knowing before you script against it: reads are `POST` with the filters in a JSON body; `recording list` paginates by opaque cursor with **no server-side page size** (`--all` walks every page, `--pages`/`--limit` cap it) against a 300 req/min limit; transcripts are one extra request per recording; upload completion is reported **only** to an `upload_status` webhook; and there is no delete-recording endpoint. The `grain-cli` skill (`plugins/keel/skills/grain-cli/`) carries the full API reference and the documented gaps.

### Keel Start Project

Initialize a workflow state YAML from a Linear project.

```bash
npx tsx keel-start-project.ts <project-url> [output-path]

# Example
npx tsx keel-start-project.ts "https://linear.app/karmasuite/project/my-feature-abc123" ./state.yaml
```

This will:
1. Fetch project information from Linear
2. List all issues in the project
3. Prompt you to select PRD, TAD, Prototype, and Implementation Plan tickets
4. Generate a workflow state YAML file

### Quality checks

This plugin runs none. Format, lint and type checking are a project's own:
a hook or a command of its own plugin. KarmaSuite's are in `ks-karmasuite`
(`plugins/ks-karmasuite/README.md`, "Format, lint and type check").

### Statusline, workflow lookup and session name

- **`statusline`**: the settings `statusLine` command (shim `~/.local/bin/statusline`; `keel-setup statusline` sets it in the KarmaSuite checkout). It prints session name (`@<name>`), context, branch, the checkout's Linear ticket as an OSC 8 link, and the rate-limit windows. Under `claude-keel` (`KEEL_MOD_STATUSLINE=1`, exported by `claude-keel`) it stops after session, context and branch: the keel plugin draws the ticket and phase pills and the rate limits under the prompt (`hooks/register.tsx`; see the plugin README, "Statusline").
- **`workflow-unit`**: prints the keel workflow unit that owns the current checkout, tab-separated: `<state.yaml path>  <ticket|project>  <identifier or ->  <linear url>  <name>`. It matches the `state.yaml` under `workflow/` whose `worktree_dir` is the git root, else (older states) the ticket id in the branch name. Exits 1 outside a workflow checkout. The statusline and `session-title.sh` use it; the plugin's hooks do the same lookup in-process.
- **`session-title.sh`**: a `SessionStart` hook (startup, resume, clear) that sets `sessionTitle` to the ticket id (`KAR-123`), or a project's workflow folder name. It stays short and space-free because it is also the peer name `ListAgents` prints and `SendMessage` takes. That peer name is fixed at startup, before hooks run, so the hook alone only renames the transcript; `claude-keel` passes `--name "$(session-title.sh --print)"` at launch (with the device label in front once 2+ Macs share the keel-board board: `B:KAR-123`; skipped when you pass `--name`, `--resume` or `--continue`) so a new session answers to that name from the start.

### New sessions (`claude-keel --dir`, `claude-keel-start`, `claude-start`, `claude-keel-restart`)

An agent can start a session elsewhere, or swap itself for a fresh one; Remote Control can be switched on only at launch (`claude --remote-control`) or by you typing `/remote-control`, so a restart is also how an agent gets you a Remote Control session. Agents use the restart when you ask for a new session and at `/keel:project-manager` phase boundaries (`rules/keel-rules.md`, "New sessions and Remote Control").

- **`claude-keel --dir <dir> [--pane <tmux-pane>] [--rc] [claude args…]`** starts a `claude-keel` session in `<dir>`, named as there (the checkout's unit, `KAR-123`, else the folder name, with the device label in front once 2+ Macs share the keel-board board: `B:KAR-123`) unless `--name` is given. A first message is claude's own positional prompt.
  - It runs in the `--pane` tmux pane, replacing what runs there (`respawn-pane -k`), if that pane still exists.
  - Otherwise it opens a new tmux window when tmux is running, or runs in this terminal.
  - In tmux, the pane drops to a login shell when Claude exits.
- **`claude-keel-start [<dir>] [--rc] [claude-keel args…]`** opens `<dir>` (default: here) in a **brand-new terminal window** running a `claude-keel` session; **`claude-start [<dir>] [claude args…]`** does the same with plain `claude` (no Keel launcher). `lib/terminal.sh`:
  - The window is Ghostty (a new instance that doesn't restore saved windows and quits when its window closes), else Terminal.app. `claude-keel-master`'s viewer opens the same way.
  - With tmux installed, the session runs in a new tmux session named after it (`B:KAR-123` → `B-KAR-123`, `-2` when taken), so `claude-keel-restart` can replace it there, and closing the window only detaches it (`tmux attach -t <name>`). Without tmux it runs straight in the window.
- **`claude-keel-restart [<ticket>] [--rc] [--local-plugin <name>]… [--dry-run]`** replaces a ticket's session. `--local-plugin` (repeatable) loads an on-demand plugin in the new session (`keel-master` is the one), as for `claude-keel`. When the ticket's live `state.yaml` has `auto.on: true` (auto-mode, "Auto-mode state" below) it adds `--rc` by itself, once, and says so; `--dry-run` prints that too. The ticket defaults to this checkout's unit (`workflow-unit`).
  - It asks keel-board which Claude process works the ticket's worktree (`keel-board session <ticket> --json`; the daemon matches `~/.claude/sessions/<pid>.json` to cards by cwd). It picks the calling session when `$CLAUDE_PID` is one of them, else the newest.
  - It re-checks the pid's start time and command with `ps` before signalling it.
  - It hands the rest to the tmux server (`tmux run-shell -b`), because a session's own child dies with it. After 2 s, so the agent sees the output, it SIGTERMs the session (SIGKILL after 10 s). Then it stops every process the session started that is still running: Claude doesn't end its Bash tool's background shells (a dev server, a watcher) when it is signalled, and they would hold their ports and keep running under launchd. They are listed before the kill (every process below the session, with its start time) and signalled after it (MCP servers that outlive the session included), so none ends while Claude can still react; a pid now held by a newer process is skipped; SIGKILL after 5 s. tmux and agent-browser are left alone, with what they started (sessions started from this one run under the tmux server; the browser is shared with the next session in the checkout). `--dry-run` lists them. Then it runs `claude-keel --dir <worktree> --pane <pane>` (with `--rc` when asked).
  - The new session is a **fresh** conversation whose first message is `/keel:project-manager Let's work on ./<workflow dir>/ project`, the same one `keel-start-ticket` sends. It reads the latest handoff and resumes. The old conversation stays in `/resume`.
  - Log: `~/Library/Logs/claude-keel-restart.log`.

They run `tmux` (the restart also `ps` and `kill`; the window ones `open` / `osascript`), which the Bash sandbox blocks. For an agent to use them, list them in the sandbox's `excludedCommands` (`"claude-keel *"`, `"claude-keel-start *"`, `"claude-start *"`, `"claude-keel-restart *"`; `keel-setup claude-settings`) and call them as the first word of the command.

### Project masters (`claude-keel-master`, `claude-keel-restart --master`)

Every project can have its own master: the long-lived session that does the work the user hands it and, where Briefing applies, runs keel-board's Briefing (`plugins/keel-master`, contract `plugins/keel-board/docs/briefing.md`, `docs/master-per-project-plan.md`). Which project a master belongs to, its name and root come from `lib/master-project.sh`, which reads `~/.config/keel/projects.json`.

- **`claude-keel-master [--project <id>] [--detached] [--pane <tmux-pane>] [--no-viewer] [--dry-run]`** starts a project's master: `claude-keel --local-plugin keel-master --name <name>-master --session-id <new uuid> --remote-control <name>-master "/keel-master:start"` in the project's main checkout.
  - **The project** is `--project <id>`, else `$KEEL_MASTER_PROJECT` (inside a master session), else the project of the folder it runs in (`keel-project id`). Its root is the first of its `roots` that exists (`~/` expanded), its name the list's `name`. `<name>-master` is the tmux session, the Claude peer name and the Remote Control name (`karmasuite-master`, `agent-works-master`; `.`, `:` and blanks in a name become `-`, which tmux can't hold). `--dry-run` prints the project, the paths and the command and starts nothing.
  - Before Claude starts it writes `<keel-board data dir>/master/<project id>/session.json` (`{ v, sessionId, pid: null, tmuxPane, cwd, startedAt, handoff }`). The data dir comes from `plugins/keel-board/src/lib/datadir.mjs`; `handoff` carries over from the previous file. The plugin's mod fills in `pid`.
  - It exports `KEEL_MASTER_DIR` (that project folder; an inherited value is kept only when it is this project's), `KEEL_MASTER_HANDOFFS` (`$KEEL_MASTER_DIR/handoffs`: in keel-board's data dir, no longer in the project's `workflow/`), `KEEL_MASTER_PROJECT` (the id), `KEEL_MASTER_PROJECT_NAME` and `KEEL_MASTER_NAME` (`<tmux-safe name>-master`: the tmux session, peer and Remote Control name). Without `--project`, `$KEEL_MASTER_PROJECT` is used, else the folder name of `$KEEL_MASTER_DIR` — only when it is a project of this Mac's list (the old single master's folder, `<dataDir>/master`, is not) — else the project of the current folder.
  - With no flag it runs in this terminal. `--detached` always uses the tmux session `<name>-master`: a new window there when the session exists, else a new detached session of that name; it doesn't attach. Instead it makes sure the project's **viewer** is open: `keel-master-view <master-dir> <session>`, a loop on `tmux attach -t <session>` that reattaches whenever the session is replaced (a killed master, a restart into a new session), opened in Ghostty, else Terminal.app, only when `<master-dir>/viewer.pid` names no live viewer. So one window per project always shows its master; close it to stop it, and the next start reopens it. `--no-viewer` (or `KEEL_MASTER_NO_VIEWER=1`) skips it. `--pane` runs in that pane (`respawn-pane -k`), or detached when the pane is gone.
  - It refuses when that project's master is running or starting: `session.json`'s pid is a running Claude process; or, with no pid yet, its session id is a live interactive session in `~/.claude/sessions/*.json`; or `session.json` is under 3 minutes old (still starting). Replace a live master with the restart below.
- **`claude-keel-restart --master [--project <id>] [--handoff <file>] [--force] [--stop] [--dry-run]`** replaces the project's master (`--project` as above; inside a master session it defaults to that master's own). It reads the pid and pane from `session.json` instead of asking keel-board about a ticket; with no pid recorded yet it finds the process by session id, as above. With none found and `session.json` under 3 minutes old it exits 1 ("master is still starting"), `--force` included, rather than start a second master.
  - Graceful (the default) needs a handoff written since the master started. `--handoff <file>` records it in `session.json.handoff`; otherwise the one already recorded must be that recent. `--force` skips the check (a stuck master, when the user asks).
  - Like the ticket restart, the kill and relaunch run in the tmux server (`--apply-master`): SIGTERM after 2 s (SIGKILL after 10 s), then what the session left running is stopped the same way, then `claude-keel-master --project <id> --pane <pane>`. A master whose process is already gone is started straight away.
  - **`--stop`** records the handoff the same way (the same freshness check; `--force` skips it), ends the session (SIGTERM, then SIGKILL) and what it left running, and closes its tmux pane, but only when that pane is in the project's `<name>-master` tmux session, never a terminal the master was run from by hand. It starts nothing: this is the end of `/keel-master:stop`, what the board's Stop master asks for.
  - Log: `~/Library/Logs/claude-keel-restart.log`.
- **`keel-master-view <master-dir> <tmux-session>`** is the viewer above; a second one for the same project exits at once (`viewer.pid`).

With several keel-board devices, a project's master runs on the device chosen for it in keel-board's Settings → Masters: only that device's daemon starts it, on Start only (one that is gone is marked stopped, never restarted), and a board on another device sends Brief me / Restart / Stop through the store (keel-board README, "Several devices").

The ticket form (`claude-keel-restart [<ticket>] [--dry-run]`) is unchanged. `claude-keel-master` needs the same sandbox exclusion as the others (`"claude-keel-master *"`); the keel-board daemon runs it unsandboxed. A master session left over from before this change (tmux session `keel-master`, one master for the whole board) is not touched by these commands: its daemon no longer watches it, and you close it yourself.

### Machine helpers (`quit-chrome`, `mem-info`)

Small macOS scripts for things the Bash sandbox blocks (`osascript`, the process list, `sysctl`). An agent can run them only when they're in the sandbox's `excludedCommands` (`"quit-chrome"`, `"quit-chrome *"`, `"mem-info"`, `"mem-info *"`) and called as the first word of the command.

- **`quit-chrome`** quits Google Chrome cleanly (the same as Cmd+Q) and waits up to 10 s for it to exit. It prints `Chrome not running`, `Chrome quit`, or exits 1 when Chrome is still running (a dialog may be holding it open). Add it to `permissions.ask` as well, so every quit asks you first. `pgrep -x "Google Chrome"` (also excluded) confirms it on its own.
- **`mem-info [N]`** shows memory pressure (`Normal`/`Warning`/`Critical`, from `kern.memorystatus_vm_pressure_level`) and the free percentage. It breaks usage down the way Activity Monitor counts it: app, wired, compressed (with the compression ratio), cached and free. It also shows swap, and the top `N` processes by memory (default 10). Read-only.

### Time tracking (`time-log.sh`, `keel-time`)

How long a ticket took, from hooks rather than a timer you remember to start.

- **`time-log.sh`**: a hook on `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Notification`, `SubagentStart`, `SubagentStop`, `Stop` and `SessionEnd`. Each event appends one line to `~/.claude/keel-time/<project id>/<identifier>.jsonl` (`KEEL_TIME_DIR` overrides; a log from before projects, `<identifier>.jsonl` in the folder itself, is moved into the project's folder, keeping its mtime, before the unit's first write, and never over a file already there): time, event, session, subagent id, tool name (`PostToolUse`), and the phase in progress. The unit comes from `workflow-unit`, looked up when a session starts or a prompt is sent and cached per session in `~/.claude/keel-time/.sessions/`; the phase is read from that state.yaml on every event, since a phase can start mid-turn. Sessions outside a keel workflow are not logged. It only records events; it never fails one.
- **`keel-time`**: turns the log into time. `keel-time` (this checkout's unit), `keel-time KAR-123` (in this folder's project; elsewhere the only project that has a log for it, else it says which projects do), `keel-time --all` (every project's logs, and old ones), `--idle <minutes>`, `--json`. It reads the project's folder first, then the old flat name.

```
KAR-13030
  Engaged   55m  (gaps over 10m count as away)
  Agent     49m

  By phase
  9 Plan          14m      agent 8m
  10 Implement    41m      agent 41m
  No phase        3m       agent 1m
```

**No phase** is time on the unit with no phase in progress: before the first one starts, between one ending and the next starting. It counts in the totals.

What counts (`lib/time-tracking.ts`, tested in `lib/time-tracking.spec.ts`: `node --import tsx --test lib/time-tracking.spec.ts`):

- **Agent**: Claude working. A turn runs from the prompt to `Stop`, and a subagent from `SubagentStart` to `SubagentStop`, background ones included. Only a prompt starts a turn: tool events between turns are ignored. That matters because plugins' own calls raise `PostToolUse` too — the statusline mod's Vercel check, an MCP call every 2 minutes while idle, once billed an idle session ~3 hours of "agent time" (KAR-13030, 2026-10-09).
- **Engaged**: agent time plus your gaps between turns (reading, thinking, answering a permission prompt), when a gap is under the idle cut-off (10 minutes). A gap runs from `Stop` to your next prompt; a longer one is time away and counts nothing.
- **Which phase**: each event goes to the phase whose run in state.yaml (`started_at` → `ended_at`, per iteration) covers it, where the state is at hand (`keel-time` in the unit's checkout, `--write`, the pane); else the phase logged with it. Logs from before the per-event phase read stamped the phase of the last prompt, which put KAR-13178's implementation run, started mid-turn, under no phase. A turn that moves on to the next phase splits there. The statusline mod's own Vercel calls (`list_deployments`, `list_deployment_aliases`) are dropped, so they can't keep a turn with no `Stop` running.
- Both are **unions of intervals**: parallel subagents, a background agent beside the turn, or two sessions on one ticket count once.
- A turn that never reached `Stop` (Esc, a crash) counts only up to the cut-off.
- A session still going counts up to now (its running turn, or the gap you are in), if it was heard from within the cut-off. The `/keel-project` pane shows each phase's engaged time this way, then No phase (when any) and the unit's total, engaged and agent, refreshed every 60 seconds while it is open. The total is a union too, so not the sum of the phase rows.

**In state.yaml.** On `Stop` and `SessionEnd` the hook also runs `keel-time --write` in the background, which writes the figures into the checkout's own `state.yaml` (only when one changed, editing those fields in place):

```yaml
phases:
  - number: 9
    ...
    engaged_minutes: 14      # this phase, all iterations
time_spent:
  engaged_minutes: 55        # the whole unit, overlaps counted once
  idle_cutoff_minutes: 10
  updated_at: "2026-10-09T06:00:00.000Z"
```

Both are in the ticket and project schemas. They count only what the events close (no running turn), and a ticket restart (`keel-start-ticket`) keeps them.

The log keeps events, not totals, so a different cut-off recounts the past. keel-board's backup sweep uploads each unit's log beside its transcripts (`time-log.jsonl.zst`).

### Auto-mode state (`auto`, `phases[].session`)

Auto-mode lets a ticket's agent run the phases after Phase 1 without waiting on the
user (design and contract: `docs/auto-mode-plan.md`). There is no command for its
state: the agent edits `state.yaml` against the schemas, as it does for phase status.

- **`auto`** (top level, all three schemas): `{ on, since, by }`; `by` is who
  changed it (`you`, `keel-start-ticket`, `board`, a peer's name). Absent means off.
  `keel-start-ticket <ticket> --auto` writes it itself (`by`: `$KEEL_AUTO_BY`, else
  `keel-start-ticket`) and launches the session with Remote Control
  (`KEEL_REMOTE_CONTROL=1` in its environment, which keel-claude reads like
  `claude-keel --rc`; a bare `--rc` before the first-message prompt would take the
  prompt as its name); with `--no-launch` it prints
  `KEEL_AUTO=1` beside `KEEL_WORKTREE=` and `KEEL_PROMPT=`. A restart of a ticket
  (`keel-start-ticket` again) keeps the block (`lib/ticket-state.ts`).
- **`auto.lifted_ask`** is retired (keel 2.5.0): auto-mode no longer changes permission
  settings. An older file may still have it; keel-board drops it at the next change.
- **`phases[].session`** is the Claude session id (`$CLAUDE_CODE_SESSION_ID`) that
  started the phase; on phases 9 and 10 each `iterations[]` entry has its own.
  Resuming a phase already in progress overwrites it (and the last iteration's) with
  the current id: the latest session to work a phase is the one the session check
  must see. `skipped_by` says who skipped a SKIPPED phase. An absent `session` is
  unknown and never refuses anything.
- **`claude-keel-restart`** reads `auto.on` of the ticket it restarts (see "New
  sessions").
- Tests: `lib/ticket-state.spec.ts`, and the restart cases in `lib/try-windows.spec.ts`.

### Projects (`keel-project`)

Which folders on this Mac the Keel plugins work in, and which project each one
is. A folder becomes a project only when a person runs `keel-project add` in it,
once per Mac; nothing registers by itself. Design: `docs/multi-project-design.md`
(sections 1 and 1a).

```bash
keel-project add [--name <name>] [--id <id>] [--prefix <P>] [--no-board] [--no-backup] [--yes]
keel-project prefix <P> [--project <id>]   # the prefix of the project's unit ids: AGW-1, AGW-2, … (1-4 letters or digits; see "Unit ids" below)
keel-project remove [<id>] [--yes]   # this Mac only; stored cards and backups stay
keel-project reid <old> <new>        # this Mac's project takes the id the board's store has (run by keel-board's daemon; time logs follow)
keel-project set <id> board|backup on|off   # one switch, no question (the board's "Stop showing on this Mac")
keel-project list [--json]
keel-project show [--json]           # the project this folder is in
keel-project id | root               # one value, for scripts; exit 1 outside a project
keel-project profile [--json]        # the project's profile, if it has one
keel-project profile --set <folder> | --unset [--yes]
keel-project is                      # exit 0 inside a project, 1 outside, no output
```

- **The list** is `~/.config/keel/projects.json` (`KEEL_CONFIG_DIR` overrides the folder).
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
  `keel-project import-legacy <folder>`, run by the session start, `keel-setup
  apply` / `update` and the first hook): the one folder that becomes a project
  without `add`, because it was named by hand before the list existed. The list
  is marked (`legacyImported`), so removing it later is not undone.

**Who reads the list.** Hooks and shell scripts use `lib/project.sh` (jq and one
git call, about 15 ms; `keel-project is` costs a node start):

| Function | Answers |
|---|---|
| `ksp_project_root [dir]` | the main checkout of the project `dir` is in, when it is on the list; exit 1 otherwise |
| `ksp_any_project` | whether the list holds any project |
| `ksp_profile_file [dir]`, `ksp_profile_dir [dir]` | the project's `profile.json` and its folder; exit 1 without a profile (about 25 ms) |
| `ksp_profile_get <jq filter> [dir]` | one value of the profile; exit 1 when it does not say |
| `ksp_project_id [dir]` | the registry id of the project `dir` is in; exit 1 outside one (no node, no second git call) |
| `ksp_flow_follows [dir]`, `ksp_switch board\|backup [dir]` | whether keel-board's daemon follows this project (its id is in `<keel-board data dir>/tracked.json`; the data dir is `KEEL_BOARD_DATA`, else `~/.claude/plugins/data/keel-board/mac`), and the project's own switch. Ask both before handing keel-board a folder (TypeScript: `flowServes` in `lib/worktree.ts`) |

| Any project on the list | Only what the project's profile says |
|---|---|
| `time-log.sh`, `session-title.sh` | |
| `remove_worktree` (from the project's main checkout) | `create-worktree`: folder, copies, setup (`worktree`); without a profile, a plain worktree |
| `lib/peer-name.sh` (the device label from `device.json` and, with 2+ projects followed, the project's name from `tracked.json`, both in keel-board's per-Mac data folder) | `worktree-create.sh`: the KarmaSuite worktree for a ticket-like name (`worktree.ticket_names`) |
| `ensure-setup.sh` and `keel-claude`: the Keel rules (`rules/keel-rules.md`) | the status line and the project pane: only the parts the project's `sources` call for |
| `ensure-setup.sh`: the "run setup" line when the list is empty | `ensure-setup.sh`: the project's own rules (`rules`) |
| the status line and the project pane (`project-context`): nothing outside a listed project | |

keel-board, the master launchers, the plugin finder and the machine-level parts of
`keel-setup` still read `KEEL_PROJECT_ROOT_PATH`.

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
  letter. `keel-project add` asks at a terminal (`--prefix` gives it; with no
  terminal the project is added without one); `keel-project prefix <P>` sets or
  changes it later. It is kept in the registry (`unitPrefix`) and on the store's
  `projects/<id>` row (`keel-board projects set-prefix`, a transaction that refuses
  a prefix another project has); a Mac joining the project takes the store's.
- **`keel-start`** never asks. With no prefix yet it makes the rule's one and keeps
  it when nothing clashes; on a clash it stops with the text `This project has no
  unit prefix yet, and "<P>" is taken (<why>). Ask the user for one (1 to 4
  letters or digits, starting with a letter), then run: keel-project prefix <P>`.
  An agent asks the user and runs `keel-project prefix` itself: it needs no
  terminal. `keel-setup doctor` (`project:prefix`) lists the projects on this Mac
  that have none yet.
- **The number** is the store's (`keel-board projects next-unit <id> --at-least
  <n>`: a counter on the project's row, in a transaction), never below the
  highest `<PREFIX>-<n>` in the project's unit folders (main checkout and
  worktrees) and local branches plus one. Without the store (keel-board not set up,
  the board switch off, offline) it is that plus one.

### Profiles (`profile.json`)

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
  profile that names one of its remotes (`project.remotes`, as `keel-project show`
  prints them). Looked at, in order: the folders in `KEEL_PROFILE_PATH`
  (colon-separated), the plugins beside this one, every known marketplace's
  copy of its repo.
- **By hand**, for a project with no remote or a profile kept elsewhere:
  `keel-project profile --set <folder>` (the folder holds `profile.json`;
  `--unset` takes it away). It asks first, and it wins over the remotes.
- **Never from the project itself.** A profile's commands are run by hooks,
  outside the sandbox, so a `profile.json` inside the project's checkout or
  worktrees is never read, and `--set` refuses such a folder. Otherwise any
  cloned repository could run commands at the end of a turn.
- **Commands** (`worktree.before`, `worktree.setup`) run through `bash -c` with
  `KEEL_PROFILE_DIR` set to the profile's folder (so a profile can call its own
  scripts) and `KEEL_MAIN_DIR` set to the main checkout.
- **`rules`** are files inside the profile's folder, added to the session's
  context at session start, after the Keel rules.
- **A file that does not parse** is not "no profile": `--set` refuses it, and
  `keel-project profile` and the doctor's `profile` line name the file.
- **See it:** `keel-project profile [--json]` in the project. `keel-setup doctor`
  has `profile` and `profile:plugin` lines.
- **`sources`** say where a project's work and context come from, beside its
  backlog file and the user's words: `{ name, use, can }`, where `use` is text
  for the agent (which command or MCP server, and how) and `can` lists what
  the source offers (`start`, `context`, `status`, `updates`). With
  `recognises` and `start`, `keel-start` hands a matching item to that command.
  `{ "backlog": "<path>" }` names another backlog file. **`knowledge.path`** is
  the project's knowledge base. The workflow commands read both
  (`/keel:project-manager`, "Unit Workflow").
- **`ticketPrefixes`** are the keys of the project's tracker tickets (`["KAR"]`
  for `KAR-123`). A unit's id is `<PREFIX>-<n>` (`keel-start`, `keel-project
  prefix`), and the prefix may never be one of these keys, nor one of the
  `workflow/*/tickets/<KEY>-<n>` folders' keys. Without the field only those
  folders are looked at.
- **`review.loop`** is the name of the review-loop skill the project's agent
  runs after it opens its PR (`"greploop"`): the finish of an auto-mode run
  (PR, then the loop, then the P0 tests) and any session that wants a review
  before the PR goes to people. The commands read it with `keel-project profile
  --json` (`.profile.review.loop`; TypeScript: `reviewLoopOf` in `lib/profile.ts`).
  Generic by design: the skill is the project's to install (a plugin of its
  own), and a profile without the field has no loop, so the agent skips that step.
- **`review.rerequest`** is the PR comment that asks the project's reviewer for
  a new review (a review bot's mention). The agent posts it after every push to
  an open PR's branch made outside the review loop, which asks for its own
  reviews (keel-rules, "Pull Requests"; TypeScript: `reviewRerequestOf`).
  Without the field no comment is posted.
- **`master.plugins`** are the project's own master-only plugins: the master
  session loads them for itself, after keel-master, the same way (`claude-keel-master`
  passes `--local-plugin <name>`; `keel-claude` loads each with `--plugin-dir` from
  its marketplace's copy and switches it on as `<name>@inline` for that session).
  They are never installed and are no part of a bundle; give them
  `"defaultEnabled": false` in the marketplace. Found in any known marketplace
  (`ksr_marketplace_root`: keel's first, then the others; the marketplace.json
  entry's `source`, else `plugins/<name>`). A master started before the field was
  set picks them up at its next start or restart.
- **`master.rules`** are rules only the project's master gets: files of the
  profile plugin (paths relative to its folder, like `rules`), appended to the
  master's system prompt after the Keel rules (`claude-keel-master` passes
  `--append-rules <file>` to `keel-claude`, which joins them into one
  `--append-system-prompt-file`). In the system prompt they survive compaction,
  and Claude records them with the session. A change reaches the master at its
  next start or restart. The top-level `rules` still go to every session in the
  project, the master included.
- **Sources are enforced** (`lib/source-guard.ts`): in a project on the list,
  `slack`, `linear`, `grain` and `keel-start-ticket` refuse to run unless the
  profile names that source, and print the project's sources. A project without
  a profile names none. Outside the list they run as before, so they stay
  general tools. `--outside-profile` lets one command through for a deliberate
  one-off; it is a guard against accidents, not against intent.
- **What a profile is not.** It is only what this plugin itself has to read.
  A project's own hooks (format and lint at the end of a turn, a guard on a
  database), its own commands (a type check, a deploy), its message templates
  and its skills are ordinary parts of its profile plugin, loaded by Claude, and this plugin knows nothing
  about them. `ks-karmasuite` has all four.
- **Skills, hooks and commands** of a profile plugin are Claude's to load, so
  the plugin must be enabled in the project for those. When it is not, the
  session start says so in one line and `keel-setup doctor` warns
  (`profile:plugin`). The profile's own parts above need no install.

TypeScript reader: `lib/profile.ts` (`profileFor`, `findProfile`).

Logic in `lib/project.ts` and `lib/profile.ts`, tested in `lib/project.spec.ts`;
`lib/project-sh.spec.ts` runs the shell lookups and the TypeScript ones over the same
folders, tests each script above, and checks that KarmaSuite's profile runs the
commands the scripts ran when they were written into them.

### Start a unit of work (`keel-start`)

```bash
keel-start "<what to do, in your own words>"
keel-start --backlog "<entry title | #n>"     # an entry of the project's backlog file
keel-start <item>                             # an item of a source the profile describes (a ticket id)
keel-start --list-backlog
#   --name <title>   --id <unit id>   --no-launch (print KEEL_WORKTREE= and KEEL_PROMPT= instead of starting Claude)
```

Starts a **unit of work** in the project the current folder is in (it must be on
the list: `keel-project add`). Five steps, none of which names a product: find the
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
    profile sends `KAR-123` and Linear URLs to `keel-start-ticket` this way; in a
    project without such a source the same text is plain words.
- **The unit's id** is the title's slug (`add-a-dark-mode-toggle`, `-2` when
  taken): its workflow folder, worktree and branch name, and its session name.
- **Its state** is `workflow/<user>/units/<id>/state.yaml` with a top-level
  `unit:` block where a ticket's has `ticket:` (`unit-state.schema.json`).
  `identifier`, `name` and `url` carry the same names, so the status line, the
  pane, the session title and the time log read it as they read a ticket. A
  ticket's file is not changed. `<user>` is the workflow folder already there,
  else a slug of `git config user.name`.
- **Starting it again is not a reset:** the same words, or `--id`, find the unit
  and its worktree; phases, PRs and time stay. While the worktree is on disk
  its `state.yaml` is the live one and is carried into the main checkout as
  the file it is. When the worktree was removed and the branch kept
  (`remove_worktree` without `-D`), `create-worktree` makes the worktree on
  that branch again, with its commits.
- **`workflow/` and `.claude/settings.local.json`** are ignored locally
  (`.git/info/exclude`) when the repository does not ignore them, so a
  worktree stays clean and `remove_worktree` works. The repository's own files
  are not touched.
- **In the session** `/keel:project-manager` runs the ticket phases (1, 2, 9, 10)
  with its "Unit Workflow" rules: context from the request and the project's
  sources, no Linear or Slack step unless a source offers it, the knowledge base
  only when the profile names one.

Logic in `lib/unit.ts`, tested in `lib/unit.spec.ts` and `lib/project-sh.spec.ts`.

## Output Format

The generated `state.yaml` follows this structure:

```yaml
# Linear Project Information
project:
  id: "uuid"
  name: "Project Name"
  url: "https://linear.app/..."
  summary: "Project description"
  dates:
    created_at: "2026-01-01T00:00:00.000Z"
    updated_at: "2026-01-01T00:00:00.000Z"
    start_date: "2026-01-01"
  priority:
    value: 2
    name: "High"
  status:
    id: "uuid"
    name: "Planned"
  labels: []
  initiatives:
    - id: "uuid"
      name: "Initiative Name"
  lead:
    id: "uuid"
    name: "Lead Name"
  prd_ticket_id: "KAR-123"
  prototype_ticket_id: "KAR-124"
  tad_ticket_id: "KAR-125"
  implementation_plan_ticket_id: "KAR-126"

# Phase tracking
phase:
  current_phase: 0
  current_phase_state: "COMPLETED"
```

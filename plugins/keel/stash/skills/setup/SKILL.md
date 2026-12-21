---
name: setup
description: Set up or check the Keel plugins on this machine — tools, the plugin folders, command shims and PATH, the config and Keychain secrets, the sandbox excludes, keel-board's store and daemon. Use when asked to set up, install, configure or repair the Keel plugins, after a fresh install, when a keel command is not found, a token is missing, or a SessionStart note says Keel setup is incomplete; or runs /keel:setup.
---

# Set up the Keel plugins

One tool does the work: `keel setup` (the keel plugin's `scripts/keel-setup`, also
in its `bin/`). Run it alone in a Bash command, as the first word, never by
its full path and never after `&&`, `;` or before a pipe: only then does the
sandbox exclusion apply (inside the sandbox it can't read keel-board's `.env` or
ask launchd, and reports a wrong store and "daemon not loaded"). (The keel plugin's
`bin/` is on your PATH, so it is found before setup too. If it isn't, the full
path `"${CLAUDE_PLUGIN_ROOT}/scripts/keel-setup"` runs inside the sandbox: only
`doctor` works that way.)

## 1. Check

```bash
keel setup doctor --json
```

`{mode, errors, checks: [{id, level, ok, message, fix}]}`. `mode` is
`marketplace` (installed), `dev-marketplace` (a clone loaded as a directory
marketplace) or `launcher` (only keel session start loads the plugins). Report the
failing checks grouped by level (errors first), each with its fix.

**Who runs a fix.** A fix that starts with `!` is the user's: give it as a `!`
command and wait. Every other fix is a Keel command the sandbox excludes, so you
run it yourself: ask first (AskUserQuestion) when it installs something or
changes a file outside `~/.keel`, then run it with `--yes`. Never hand the
user a command you can run.

**`sandbox:keel-setup` failing comes first, before anything else.** The sandbox
is on and runs `keel setup` inside it, so nothing below can write what it needs.
Give `! keel setup claude-settings --self` (it excludes only `keel setup`), say
why in one line, and wait for it before step 2.

## 2. Run, after asking where needed

- **Project path**, when `config:KEEL_PROJECT_ROOT_PATH` failed: ask for the
  KarmaSuite checkout (the folder Claude runs in is the likely answer), then
  `keel config set keel.KEEL_PROJECT_ROOT_PATH <path>`.
- **Tools** (`tool:*`, `master`): ask, listing what is missing, then
  `keel setup tools --yes <names>` (Homebrew; it installs only the tools setup
  checks). If it says Homebrew is missing, give the user https://brew.sh: its
  installer needs their password. `tool:crv` (claude-real-video, checked only
  when Grain is set up) is `keel setup tools --yes crv`: pipx and ffmpeg from
  Homebrew, then pipx installs crv with whisper (torch, several hundred MB, so
  say so when asking). `tool:swift` (the Xcode Command Line Tools, for the
  address bar in keel-browser's test videos and keel-board's sleep watcher) is Apple's install, not Homebrew's:
  give the user `xcode-select --install`, which opens Apple's dialog.
- **`keel setup apply`**: no question needed. It creates `~/.keel/config/`, records
  a clone's plugin folders (installed ones are found live), writes command
  shims to `~/.local/bin` and adds that
  folder to PATH in the shell's startup file (zsh: `~/.zshrc`; bash:
  `~/.bash_profile` on macOS, else `~/.bashrc`), installs the CLI dependencies
  (`keel setup deps`: in place in a clone, shared in Claude's plugin data dir for an
  installed copy; run it yourself when the doctor lists them missing). For a
  clone in `launcher` mode, first ask whether to load the clone as the
  keel directory marketplace (`keel setup apply --dev --yes`), so plain
  `claude`, the desktop app and IDEs get the plugins; an installed machine
  answers no.
- **Claude's settings** (`sandbox`, `secrets:deny`, `settings:statusline`):
  ask, listing what `keel setup claude-settings` adds to `~/.claude/settings.json`:
  the Keel commands in `sandbox.excludedCommands` (only with the sandbox on;
  `keel-board`'s entry only when keel-board is enabled in the project), the deny rules
  that keep you from reading the Keychain, and the statusline env. On yes
  `keel setup claude-settings --yes` (add `--keel-board` if they want keel-board but it
  isn't enabled yet).
- **Old tokens** in `plugins/keel/scripts/.env`: ask, then `keel config import-legacy`.
- **The Keel status line**, optional: unless `statusline:project` is ok, ask
  whether they want it (session, context, branch, ticket, rate limits) in the
  KarmaSuite checkout; on yes `keel setup statusline --yes`. It sets the
  checkout's own `.claude/settings.local.json` (its worktrees read it too), never
  `~/.claude/settings.json`.
- **Remote Control in the project**, optional: the `remote-control` check. With
  2+ devices on the keel-board board it is a `warn`: suggest it, since without it
  agents on different Macs can't message each other. With one Mac it is `info`:
  mention it once as optional, don't push. Say that Remote Control keeps those
  transcripts on Anthropic's servers. On yes `keel setup remote-control --yes`:
  sets `keel.KEEL_REMOTE_CONTROL=1`, so sessions started with `keel session start` get
  `--rc` (Claude has no per-project setting for it; a plain `claude` is
  unchanged); `--remove` unsets it. `remote-control:shell` (warn): the old
  `claude` shell function an earlier setup wrote is still in the shell's
  startup file; ask, then `keel setup remote-control --yes` removes it.
- **Plannotator**, optional, suggested: the `plannotator` check.
  - **What it is:** plan and code review in the browser, and the Plannotator Inbox, where agents leave questions and finished work for later. keel-board shows a card's Inbox questions as its NEEDS YOU sash.
  - **When the check isn't ok:** suggest it once. You never install it: its installer downloads from plannotator.ai, so the user runs it.
    1. In a terminal: `curl -fsSL https://plannotator.ai/install.sh | bash` (the `plannotator` binary).
    2. In Claude: `/plugin marketplace add backnotprop/plannotator`, then `/plugin install plannotator@plannotator` (user scope: it isn't tied to a project).
    3. Restart Claude.
  - **Then:** `plannotator inbox` opens the Inbox.
- **Several Macs: one Inbox across them** (`tailscale`, `plannotator:tailnet`, `plannotator:linked`; only with 2+ Macs on the keel-board board). Each Plannotator Inbox listens only on its own Mac. Tailscale lets the Macs reach each other. Linking two Inboxes once makes each show both Macs' threads, and an answer reaches the agent on the Mac that asked. All of it is the user's to do: Plannotator leaves publishing to the person, so you only check and give the steps.
  1. **Tailscale on every Mac**, logged in with the same account: the Mac App Store, tailscale.com/download, or `brew install --cask tailscale`.
  2. **The Inbox on the tailnet, on every Mac:** the "Over the tailnet" switch in the Inbox's Settings (or `"inboxTailscale": true` in `~/.plannotator/config.json`), then `plannotator inbox restart`. It publishes over HTTPS only to the Tailscale account that owns the Mac, never to the internet.
  3. **Link once:** on one Mac `plannotator inbox link --offer --tailscale` (prints a code, valid 10 minutes); on the other `plannotator inbox link <code>`. `plannotator inbox link --list` shows the links.
  - **How long it lasts:** the link stays until `plannotator inbox unlink <machine>`. A Mac that is asleep or offline shows as away, and answers for it wait until it is back. Keep Tailscale running and step 2 on, or the other Mac can't reach this one after a restart.
- **Shared memory** (`memory`, `memory:project`, `memory:projects`; suggested only with 2+ Macs on the keel-board board, optional). Claude Code keeps its memory per Mac. With this on it lives in a private GitHub repo, one folder per project, and keel-board syncs it: a push 2 min after the last change, a pull when another Mac pushed.
  1. **The repo, once:** the user creates an empty private repo, or you run `gh repo create claude-memory --private` after a yes. Never public: memories describe their work.
  2. **On each Mac:** ask, then `keel setup memory init <repo URL> --yes` (clones it to `~/git/claude-memory`; on the first Mac it is seeded), then `keel setup memory link --yes` for the KarmaSuite checkout. Link moves this Mac's memories in without overwriting the repo's and merges the index, so the second Mac adds its own.
  3. **Other projects:** `keel setup memory status` lists this Mac's memory folders still outside the repo. Ask which to share and run `keel setup memory link <project folder>…`; leave out the ones the user wants on this Mac only.
  4. Then `keel setup claude-settings --yes` (the clone writable in the sandbox) and `keel-board restart`. New sessions use the repo; open ones keep the old folder until restarted.
- **Codex** (`codex`, `codex:hooks`), optional: Keel can also run a ticket in OpenAI's Codex.
  1. Only when the `codex` command is on this Mac. Run `keel setup codex` (it lists what it would change in `~/.codex` and changes nothing), show the user that list, ask, then `keel setup codex --yes`.
  2. The user's part: open `codex` in the project's main checkout, trust the folder when asked, type `/hooks` and approve Keel's hooks. Until then Keel refuses to start a ticket in Codex. You never approve them.
  3. **The default agent**, per project: ask which agent new work starts in, Claude Code or Codex, for each project on the list, and whether this Mac should differ. Then, in the project's folder, `keel project agent <claude|codex>` (every Mac) and, only when this Mac differs, `keel project agent <claude|codex> --this-mac`. `keel project agent` shows what is set; the board's Settings page has the same choice. With only Claude Code here, don't ask.
- **keel-board's store**, when they want the shared Firestore board: they copy the
  service-account key file onto the Mac themselves (never through chat or git)
  and tell you its path. Then, by what the doctor's `keel-board:store` line says:
  - **This Mac is on PocketBase and keel-board has run here:** they type
    `keel-board store-switch --go --project <gcp id> --credentials <key.json>`
    in their own terminal (it asks once and takes no `--yes`, so you cannot
    run it). It copies this Mac's notes, reminders, Briefing and backup
    history into Firestore, deletes nothing, switches the store and restarts
    keel-board.
  - **keel-board has never run on this Mac:** ask and run
    `keel setup store firestore --project <gcp id> --credentials <key.json>`.
- **keel-board's daemon** (`keel-board:daemon`, `keel-board:version`): ask, then
  `keel-board start` (after a store or config change, `keel-board restart`), and
  `keel-board open` for the board.
- **Updating** (`plugins:copies`, `keel-board:release`, a version behind, or asked
  to update): ask, then `keel setup update`. It updates every Keel plugin in the
  checkout and each worktree (a clone: `git pull --ff-only`, only on a clean
  `main`), rewrites the shims and restarts keel-board; `keel setup update --check`
  only looks. Exit 3 means another update is running: wait and check again.
  Open sessions reload themselves when idle; one that shows "run
  /reload-plugins" needs the user to run it.

Plugins are installed **per project, never user-wide**: inside the KarmaSuite
checkout, with `--scope local`, so only that checkout loads them (the switch
lives in its gitignored `.claude/settings.local.json`).

## 3. Steps only the user can do

Give each as a `!` command, one per line, and wait:
- **tokens**, typed with hidden input; never ask for a token in chat:
  `! keel config secret linear.LINEAR_API_KEY` (also `slack.SLACK_TOKEN`,
  `grain.GRAIN_API_TOKEN` when those checks failed);
- **`sandbox:keel-setup`**: `! keel setup claude-settings --self`;
- **a missing plugin** (`plugin:*`; `claude` is not sandbox-excluded):
  `! cd <checkout> && claude plugin install --scope local <plugin>@keel`;
- **keel-messaging not installed** (`messaging:*` whose fix starts with `!`): that
  install line; then the rest of its fix (switching on, `keel setup codex --yes`) is
  yours after asking, and restarting Codex sessions is the user's;
- **Homebrew itself**, when `keel setup tools` reports it missing (https://brew.sh).

## 4. Verify

Run `keel setup doctor` again and report what is left. For versions (asked which
version runs, or after an update), `keel setup version`: per plugin the copy the
Keel commands run, the one Claude loads and the marketplace's newest, plus
keel-board's daemon and store, each with its fix when behind. A new shell (for PATH) or
a new Claude session (for plugin changes) may be
needed; say which.

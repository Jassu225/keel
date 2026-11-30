---
name: setup
description: Set up or check the KS plugins on this machine — tools, the plugin folders, command shims and PATH, the config and Keychain secrets, the sandbox excludes, ks-flow's store and daemon. Use when asked to set up, install, configure or repair the KS / KarmaSuite plugins, after a fresh install, when a ks command is not found, a token is missing, or a SessionStart note says KS setup is incomplete; or runs /ks:setup.
---

# Set up the KS plugins

One tool does the work: `ks-setup` (the ks plugin's `scripts/ks-setup`, also
in its `bin/`). Run it alone in a Bash command, as the first word, never by
its full path and never after `&&`, `;` or before a pipe: only then does the
sandbox exclusion apply (inside the sandbox it can't read ks-flow's `.env` or
ask launchd, and reports a wrong store and "daemon not loaded"). (The ks plugin's
`bin/` is on your PATH, so it is found before setup too. If it isn't, the full
path `"${CLAUDE_PLUGIN_ROOT}/scripts/ks-setup"` runs inside the sandbox: only
`doctor` works that way.)

## 1. Check

```bash
ks-setup doctor --json
```

`{mode, errors, checks: [{id, level, ok, message, fix}]}`. `mode` is
`marketplace` (installed), `dev-marketplace` (a clone loaded as a directory
marketplace) or `launcher` (only claude-ks loads the plugins). Report the
failing checks grouped by level (errors first), each with its fix.

**Who runs a fix.** A fix that starts with `!` is the user's: give it as a `!`
command and wait. Every other fix is a KS command the sandbox excludes, so you
run it yourself: ask first (AskUserQuestion) when it installs something or
changes a file outside `~/.config/ks`, then run it with `--yes`. Never hand the
user a command you can run.

**`sandbox:ks-setup` failing comes first, before anything else.** The sandbox
is on and runs `ks-setup` inside it, so nothing below can write what it needs.
Give `! ks-setup claude-settings --self` (it excludes only `ks-setup`), say
why in one line, and wait for it before step 2.

## 2. Run, after asking where needed

- **Project path**, when `config:KS_PROJECT_ROOT_PATH` failed: ask for the
  KarmaSuite checkout (the folder Claude runs in is the likely answer), then
  `ks-config set ks.KS_PROJECT_ROOT_PATH <path>`.
- **Tools** (`tool:*`, `master`): ask, listing what is missing, then
  `ks-setup tools --yes <names>` (Homebrew; it installs only the tools setup
  checks). If it says Homebrew is missing, give the user https://brew.sh: its
  installer needs their password.
- **`ks-setup apply`**: no question needed. It creates `~/.config/ks/`, records
  a clone's plugin folders (installed ones are found live), writes command
  shims to `~/.local/bin` and adds that
  folder to PATH in the shell's startup file (zsh: `~/.zshrc`; bash:
  `~/.bash_profile` on macOS, else `~/.bashrc`), installs the CLI dependencies
  (`ks-setup deps`: in place in a clone, shared in Claude's plugin data dir for an
  installed copy; run it yourself when the doctor lists them missing) and copies the plugin switches into existing worktrees. For a
  clone in `launcher` mode, first ask whether to load the clone as the
  karmasuite directory marketplace (`ks-setup apply --dev --yes`), so plain
  `claude`, the desktop app and IDEs get the plugins; an installed machine
  answers no.
- **Claude's settings** (`sandbox`, `secrets:deny`, `settings:statusline`):
  ask, listing what `ks-setup claude-settings` adds to `~/.claude/settings.json`:
  the KS commands in `sandbox.excludedCommands` (only with the sandbox on;
  `ks-flow`'s entry only when ks-flow is enabled in the project), the deny rules
  that keep you from reading the Keychain, and the statusline env. On yes
  `ks-setup claude-settings --yes` (add `--ks-flow` if they want ks-flow but it
  isn't enabled yet).
- **Old tokens** in `plugins/ks/scripts/.env`: ask, then `ks-config import-legacy`.
- **The KS status line**, optional: unless `statusline:project` is ok, ask
  whether they want it (session, context, branch, ticket, rate limits) in the
  KarmaSuite checkout; on yes `ks-setup statusline --yes`. It sets the
  checkout's own `.claude/settings.local.json` and its worktrees, never
  `~/.claude/settings.json`.
- **Remote Control in the project**, optional: the `remote-control` check. With
  2+ devices on the ks-flow board it is a `warn`: suggest it, since without it
  agents on different Macs can't message each other. With one Mac it is `info`:
  mention it once as optional, don't push. Say that Remote Control keeps those
  transcripts on Anthropic's servers. On yes `ks-setup remote-control --yes`:
  sets `ks.KS_REMOTE_CONTROL=1`, so sessions started with `claude-ks` get
  `--rc` (Claude has no per-project setting for it; a plain `claude` is
  unchanged); `--remove` unsets it. `remote-control:shell` (warn): the old
  `claude` shell function an earlier setup wrote is still in the shell's
  startup file; ask, then `ks-setup remote-control --yes` removes it.
- **Plannotator**, optional, suggested: the `plannotator` check.
  - **What it is:** plan and code review in the browser, and the Plannotator Inbox, where agents leave questions and finished work for later. ks-flow shows a card's Inbox questions as its NEEDS YOU sash.
  - **When the check isn't ok:** suggest it once. You never install it: its installer downloads from plannotator.ai, so the user runs it.
    1. In a terminal: `curl -fsSL https://plannotator.ai/install.sh | bash` (the `plannotator` binary).
    2. In Claude: `/plugin marketplace add backnotprop/plannotator`, then `/plugin install plannotator@plannotator` (user scope: it isn't tied to a project).
    3. Restart Claude.
  - **Then:** `plannotator inbox` opens the Inbox.
- **Several Macs: link them** (`ks-flow:door`, `ks-flow:links`, `ks-flow:master`, `tailscale`; the doctor shows `tailscale` once 2+ Macs are on the ks-flow board, so also give step 1 when the user says they want to link a second Mac). Each Mac keeps its own store. Each ks-flow daemon has a door that Tailscale publishes inside the user's tailnet only, and two Macs are linked once with a code. After that each board shows both Macs' cards and sessions, and a change for the other Mac goes through the door. No Google Cloud project or key is needed for this. Linking is typed by the user: `ks-flow link` refuses without a terminal, and you never run it with `--yes`. You only check and give the steps.
  1. **Tailscale on every Mac**, logged in with the same account: the Mac App Store, tailscale.com/download, or `brew install --cask tailscale`. ks-flow touches Tailscale only for a link: it publishes its door on the first `link`.
  2. **The same ks-flow on both Macs** (`ks-flow:version`; `ks-setup update`): a Mac on an older data format has its changes refused ("needs update") until it updates.
  3. **Link once:** `! ks-flow link --offer` on one Mac (prints a code, valid 10 minutes, works once); `! ks-flow link <code>` on the other. `ks-flow link --list` shows the links and `ks-flow:links` checks them (online, away since, unlinked there, needs update).
  4. **If a check is not ok:** `ks-flow:door` says whether the door listens, has an address and is published (no Tailscale, or not running, is the usual reason; the daemon tries again every 5 minutes). `ks-flow:master` warns when the master device is neither this Mac nor linked: the user chooses this Mac as the master in the board's Settings → Devices, or links the two Macs; you never choose it for them. A Mac that is away is normal (asleep): its last copy stays on the board and changes for it wait (commands and Brief me 15 minutes, notes and Briefing changes while the master Mac sleeps; a name or label of another Mac cannot be changed while it is away).
  5. **Unlink:** `! ks-flow unlink <device>` on both Macs (it asks y/N; `--forget` keeps the last copy on the board). `ks-flow:links` says "unlinked there" when the other Mac already did.
- **Several Macs: one Plannotator Inbox across them** (`plannotator:tailnet`, `plannotator:linked`; only with 2+ Macs on the ks-flow board). A separate link, Plannotator's own. Each Plannotator Inbox listens only on its own Mac. Tailscale (step 1 above) lets the Macs reach each other. Linking two Inboxes once makes each show both Macs' threads, and an answer reaches the agent on the Mac that asked. All of it is the user's to do: Plannotator leaves publishing to the person, so you only check and give the steps.
  1. **The Inbox on the tailnet, on every Mac:** the "Over the tailnet" switch in the Inbox's Settings (or `"inboxTailscale": true` in `~/.plannotator/config.json`), then `plannotator inbox restart`. It publishes over HTTPS only to the Tailscale account that owns the Mac, never to the internet.
  2. **Link once:** on one Mac `plannotator inbox link --offer --tailscale` (prints a code, valid 10 minutes); on the other `plannotator inbox link <code>`. `plannotator inbox link --list` shows the links.
  - **How long it lasts:** the link stays until `plannotator inbox unlink <machine>`. A Mac that is asleep or offline shows as away, and answers for it wait until it is back. Keep Tailscale running and step 1 on, or the other Mac can't reach this one after a restart.
- **Shared memory** (`memory`, `memory:project`, `memory:projects`; suggested only with 2+ Macs on the ks-flow board, optional). Claude Code keeps its memory per Mac. With this on it lives in a private GitHub repo, one folder per project, and ks-flow syncs it: a push 2 min after the last change, a pull when another Mac pushed.
  1. **The repo, once:** the user creates an empty private repo, or you run `gh repo create claude-memory --private` after a yes. Never public: memories describe their work.
  2. **On each Mac:** ask, then `ks-setup memory init <repo URL> --yes` (clones it to `~/git/claude-memory`; on the first Mac it is seeded), then `ks-setup memory link --yes` for the KarmaSuite checkout. Link moves this Mac's memories in without overwriting the repo's and merges the index, so the second Mac adds its own.
  3. **Other projects:** `ks-setup memory status` lists this Mac's memory folders still outside the repo. Ask which to share and run `ks-setup memory link <project folder>…`; leave out the ones the user wants on this Mac only.
  4. Then `ks-setup claude-settings --yes` (the clone writable in the sandbox) and `ks-flow restart`. New sessions use the repo; open ones keep the old folder until restarted.
- **ks-flow's store**: PocketBase, the default, needs nothing. Firestore is a
  choice of where this Mac keeps its own rows (it is not what several Macs
  share: they are linked, above). When they want it: they copy the
  service-account key file onto the Mac themselves (never through chat or git)
  and tell you its path; then ask and run
  `ks-setup store firestore --project <gcp id> --credentials <key.json>`.
  **Once a store is chosen for all Macs** (the board's Settings → Store has
  been used), `ks-setup store` changes nothing and says so: "Change it on the
  board, Settings → Store, then run ks-flow store-switch --go on each Mac." The
  user chooses the store on the board (that moves no Mac), then moves each Mac
  by running `ks-flow store-switch --go` in a terminal on it. It is the user's
  to run, not yours: it needs a terminal and takes no `--yes`, it stops ks-flow
  while it runs and the person decides it (`--carry-this-store` asks the person
  to type yes). It has never run on real hardware: tell the user not to run it
  on real data before it was tried on a Mac whose data can be lost. A Mac without the
  Firestore key is refused before anything changes, and the command says so:
  the user copies the key file onto the Mac, puts its path in
  `FIRESTORE_CREDENTIALS` in that Mac's ks-flow `.env` (Settings → Edit .env),
  and runs it again. You only check and give the step. `ks-flow store-switch
  --status` shows where it stands. The doctor's `ks-flow:store` warns while a
  Mac is not on the chosen store (fix: `ks-flow store-switch --go`, in a
  terminal on that Mac) and is an error when this Mac's daemon started on a
  store it left (the user puts the store lines of the store it moved to back in
  that Mac's ks-flow `.env` and runs `ks-flow restart`, or runs `ks-flow
  store-switch --go --carry-this-store`). It is also an error while a move's
  lock is there (a move runs, or was cut off: if no move runs, the user runs
  `ks-flow store-switch --back` in a terminal), when this Mac ran 0.9 after its
  data was copied (the user runs `ks-flow stop`, then `ks-flow port-store
  recopy`), and when a provider line in that Mac's `.env` names no store (the
  user corrects the line and runs `ks-flow restart`). `ks-flow:firestore-key`
  speaks only for a Mac already on Firestore, when its key file is not readable.
- **ks-flow's daemon** (`ks-flow:daemon`, `ks-flow:version`): ask, then
  `ks-flow start` (after a store or config change, `ks-flow restart`), and
  `ks-flow open` for the board.
- **Updating** (`plugins:copies`, `ks-flow:release`, a version behind, or asked
  to update): ask, then `ks-setup update`. It updates every KS plugin in the
  checkout and each worktree (a clone: `git pull --ff-only`, only on a clean
  `main`), rewrites the shims and restarts ks-flow; `ks-setup update --check`
  only looks. Exit 3 means another update is running: wait and check again.
  Open sessions reload themselves when idle; one that shows "run
  /reload-plugins" needs the user to run it.

Plugins are installed **per project, never user-wide**: inside the KarmaSuite
checkout, with `--scope local`, so only that checkout loads them (the switch
lives in its gitignored `.claude/settings.local.json`).

## 3. Steps only the user can do

Give each as a `!` command, one per line, and wait:
- **tokens**, typed with hidden input; never ask for a token in chat:
  `! ks-config secret linear.LINEAR_API_KEY` (also `slack.SLACK_TOKEN`,
  `grain.GRAIN_API_TOKEN` when those checks failed);
- **`sandbox:ks-setup`**: `! ks-setup claude-settings --self`;
- **a missing plugin** (`plugin:*`; `claude` is not sandbox-excluded):
  `! cd <checkout> && claude plugin install --scope local <plugin>@karmasuite`;
- **Homebrew itself**, when `ks-setup tools` reports it missing (https://brew.sh).

## 4. Verify

Run `ks-setup doctor` again and report what is left. For versions (asked which
version runs, or after an update), `ks-setup version`: per plugin the copy the
KS commands run, the one Claude loads and the marketplace's newest, plus
ks-flow's daemon and store, each with its fix when behind. A new shell (for PATH) or
a new Claude session (for plugin changes) may be
needed; say which.

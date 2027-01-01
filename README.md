# Keel

Why Keel: a keel is a ship's backbone. It runs the length of the hull and keeps the ship upright and on course. Keel does that for work with Claude: the phased workflow, the board over every session, and the master session, on every Mac.

Monorepo for Claude Code plugins (marketplace `keel`):

- **`keel`** — phased development workflows: a ticket or a unit of work goes through context, research, plan and implementation, with slash commands and agents.
- **`keel-linear`** — Linear: the `linear` CLI and `/keel-linear:linear`; keel starts Linear tickets through it. Installed per project, only where the profile names Linear.
- **`keel-slack`** — Slack: the `slack` CLI and `/keel-slack:slack`; the master's Briefing reads Slack through it. Installed per project, only where the profile names Slack.
- **`keel-grain`** — Grain: the `grain` CLI and the `grain-cli` and `grain-recording-watcher` skills (meeting recordings, transcripts, what was shown). Installed per project.
- **The board** (`keel board`, part of `keel`) — a per-project Kanban board over your Claude Code sessions, with macOS notifications when a session blocks waiting for you. One board can span several devices on a shared Firestore store: each card belongs to one device, settings are shared, the master runs on the device you choose. See `plugins/keel/board/README.md` ("Brand-new setup", "Several devices").
- **`keel-master`** — the master session (Briefing over Slack, log-in / log-off); on demand, started by `keel master start`, on the one device chosen in keel-board's Settings → Devices.
- **`keel-browser`** — browser testing and test videos; installed per project.

### The board

The board: a card for each ticket in the column of its workflow phase, with its Linear status, PRs, auto-mode, backups and the device it runs on.

![keel-board: tickets by phase](docs/images/keel-board-board.jpg)

The Desk: what needs you from Slack (asks, your promises, FYIs), each with a due time that turns red when it passes, beside the master session and the sessions it follows.

![keel-board Desk](docs/images/keel-board-desk.jpg)

The Activity Log: everything keel-board and the master do in the background (backups, Slack briefings, master starts and requests), on every device.

![keel-board Activity Log](docs/images/keel-board-activity.jpg)

The project and data in these screenshots are made up.

A project's own rules, hooks and commands live in its profile plugin, in its own repo (KarmaSuite's: `ks-karmasuite`, https://github.com/karmasuite/ks).

## Setup

Two ways in, one end state (checked by `keel doctor`). Keel runs its sessions
in Claude Code, Codex or both: a Mac needs at least one of them.

**First install** (any Mac, from a terminal):

```bash
d="$(mktemp -d)" && git clone --depth 1 https://github.com/Jassu225/keel "$d/keel" && "$d/keel/plugins/keel/init"
```

`init` makes Keel's own copy of its plugins (`~/.keel/plugins/<plugin>/code`, from
its own clone of this repository), then runs that copy's `keel setup apply --first`:
the `keel` command on PATH, your projects (`keel project add` in each checkout),
keel-board's daemon, and each app present (Codex: `keel setup codex`; Claude Code:
its settings). The clone you typed isn't used again. A project's plugins then
follow its shared list (`keel project plugins`), which `keel setup sync` applies in
every app.

**A project's plugins**, from inside its checkout:

```bash
keel project plugins seed                       # once, where the project has no list yet
keel project plugins add keel-browser@keel      # browser testing (optional)
keel project plugins add keel-linear@keel       # Linear: the linear CLI, Linear tickets (optional)
keel project plugins add keel-slack@keel        # Slack: the slack CLI, the master's Briefing (optional)
keel project plugins add keel-grain@keel        # Grain: the grain CLI, recording watcher (optional)
keel setup sync                                 # installs what is missing and switches the list on
```

The same with one click: the board's Settings → Plugins, "Available from Keel".
Adding `keel-linear`, `keel-slack` or `keel-grain` also makes it one of the project's
sources, and shows what is left to do once on each Mac (its token). A Mac has one
token per service, so every project that adds it uses the same account. Without them,
keel works on units of work (`keel start`) with no tracker or chat.

The board comes with keel, so it is not on the list: `keel board open` builds and
opens its page (`keel project add --no-board` keeps a project off it on this Mac).

A Mac that joins a board where the project already is gets its list from there
(see [Add an existing project on another Mac](#add-an-existing-project-on-another-mac)).
A project's own plugin (KarmaSuite's
`ks-karmasuite`) goes on the list with the repository it comes from:
`keel project plugins add ks-karmasuite@karmasuite --from https://github.com/karmasuite/ks`.

**Plugins that aren't Keel's** go on the same project's list by their repository:
`keel project plugins add <owner/repo>` (`--plugin <name>` when it has several), or
Settings → Plugins on the board. Every Mac of the project installs, switches on and updates
them, in Claude Code and, when they have a Codex form, in Codex. Plannotator, which Keel
needs, is installed, its Inbox turned on and then kept updated after one yes per Mac:
`keel setup external install plannotator`. All of these are updated once a day, or at once with
`keel setup external update`.

`keel-master` is not installed: `keel master start` loads it for its own session from Keel's own copy (`~/.keel/plugins/keel-master/code/current`; the marketplace's copy of this repo while there is none).

Then, in a terminal: `keel setup apply` (it says what is left; `keel doctor` checks).

Claude Code installs per checkout, until the Mac moves to installs for the whole
user (`keel setup claude-installs`, once per Mac, only after your yes; a Mac
with no Keel install in Claude Code moves by itself): keel and every listed
plugin is then installed once, switched off for the user, and each project
switches its own on. Either way the plugins are on only where a checkout's
gitignored `.claude/settings.local.json` says so; other repos don't load them, and
nothing is committed. Its worktrees read that file too (Claude Code reads the
main checkout's `settings.local.json` in every worktree), so nothing is copied
into them; a worktree's own file holds only its task list. Tokens and other Keel settings never go there
(Keychain and `~/.keel/config`).

**Development** (a clone, edits live):

```bash
git clone <this repo> && plugins/keel/init-dev
```

`init-dev` loads the clone as the `keel` directory marketplace, installed
the same way (Claude reads the plugins in place; edits apply on
`/reload-plugins`), installs the CLI dependencies, and runs the same `keel setup apply`
steps, with the dev marker so every Keel command runs the clone.

After either, start Claude in the checkout with `keel session start`: it names the
session after the ticket (`B:KAR-123`, with this Mac's keel-board device label once
2+ Macs share the board, so agents can message each other across Macs), turns
Remote Control on when `keel setup remote-control` set it, and loads on-demand
plugins. A plain `claude` — and the desktop app and IDEs — still gets the
plugins, the Keel rules (SessionStart context), a task list per worktree
(`.claude/settings.local.json`) and the tokens.

**Updating.** `keel update` brings every Keel plugin on the machine to the
newest release: installed, each out-of-date install (the checkout and every
worktree) through `claude plugin update`; a clone, `git pull --ff-only` on a
clean `main` only. It then rewrites the command shims and restarts keel-board.
`keel update --check` only looks. You rarely run it: keel-board's daemon checks
for a release hourly and runs the same update, and open sessions reload
themselves (`/reload-plugins`) at the next idle moment, or show a "run
/reload-plugins" pill when they can't.

### Add an existing project on another Mac

For a project Keel already works in on one Mac, when you clone it on a second one. Keel has to be
set up there (the first install above) and on the same keel-board board. In a terminal:

1. **Clone the project** and go into the folder: `cd <the clone>`.
2. **Prepare it as its own README says:** install its packages, and copy the files git doesn't
   have, such as `.env.local`, from the first Mac.
3. **Add it to Keel:** `keel project add`. Before you answer yes, look for *"The board's store has
   this project already … joining it with its id …"*. If the line isn't there, answer no, run
   `keel project show` in the project on the first Mac, and give its id here:
   `keel project add --id <id>`. Otherwise the project would be there twice.
4. **Switch its plugins on:** `keel setup sync`. The project's settings and plugin list come from
   the board within a minute or so, and keel-board then applies the list by itself; the command
   does it now. If it finds no list yet, run it again a minute later.
5. **Only if you use Codex there:** `keel setup codex`, then `/hooks` in Codex when it asks you to
   approve hooks.
6. **Check:** `keel doctor`.
7. **Start a session:** `keel session start`.

**What comes over:** the project's Keel settings, plugin list, profile and unit prefix, and its cards.

**What doesn't:**

- **Ticket files** (`workflow/`) that git doesn't have. With the project's cloud backup on, the
  board's **Restore** and `keel start` bring back what was backed up; without it they stay on the
  first Mac.
- **Tokens and this Mac's own settings:** `keel doctor` names what is missing (`keel config secret`
  for a token).
- **The master:** it stays on the Mac chosen in the board's Settings → Master. To run it on this one,
  pick this Mac there and press **Start**. `keel-master` needs no install and no switching on: the
  launcher loads it for the master's session only.
- **Codex's own settings** (`~/.codex/config.toml`): each Mac has its own.

### Where Keel keeps its files

Everything is in `~/.keel` (since keel 2.20 and keel-board 0.33; `plugins/keel/scripts/lib/keel-home.mjs`
knows the paths):

```
~/.keel/
├── config/                    # used by all: keel.env, projects.json, plugins.json, device.json
├── time/                      # used by all: the time logs
└── plugins/<plugin>/
    ├── config/                # that plugin's settings (keel: board/ with .env, board-settings.json, gcs.env)
    └── data/                  # its data (keel: board/ with outbox, daemon, caches, logs; keel-master: a folder per project)
```

Tokens stay in the Keychain; sessions, transcripts and installed plugins stay in
Claude Code's folder. Since keel 2.56 nothing is moved from the earlier places any
more: on a Mac whose Keel is older than 2.54, first move `~/.keel/plugins/keel-board/data`
to `~/.keel/plugins/keel/data/board` and its `config` to `~/.keel/plugins/keel/config/board`
by hand, with the board stopped.

### How config and secrets work

| What | Where | Read by |
|---|---|---|
| Tokens (Linear, Slack, Grain, backup key) | macOS Keychain, service `keel.<tool>` | the CLIs, the keel-board daemon and board |
| Plain settings (project path, …) | `~/.keel/config/keel.env`, a plugin's own in `~/.keel/plugins/<plugin>/config/` | the same, plus hooks and launchers |
| keel-board store settings | `~/.keel/plugins/keel/config/board/.env` | keel-board |
| Plugin folders | Keel's: its own copies, `~/.keel/plugins/<plugin>/code/current` (a clone: the dev marker, `~/.keel/config/dev.json`); a project's own plugins: Claude Code's `known_marketplaces.json` and `installed_plugins.json` | `keel root`, the `~/.local/bin` shims, keel-board |

`keel config` (and the `/keel:config` skill) reads and changes them; tokens are
typed with hidden input (`keel config secret linear.LINEAR_API_KEY`), never in
chat. Lookup order: real env, then the store, then the old
`plugins/keel/scripts/.env` / `plugins/keel/.config` (until `keel config import-legacy`).

Why not Claude Code's `userConfig`: its values reach hooks, MCP servers and
skill text, but not commands run through Bash, the launchd daemon or the
terminal. Once a CLI becomes its own plugin with an MCP server, its token can
move to a `sensitive` `userConfig` value.

## Keel in Codex

Keel can also take a ticket through its four phases in OpenAI's Codex CLI, in auto-mode too, and
a project's master can run there. `docs/apps-compared.md` has every feature, how each app does it, and
what is still missing.

**Setup, once per Mac:**

```bash
keel setup codex                  # Keel's plugins, hooks and command rules in ~/.codex
keel project agent codex          # optional: new work in this project starts in Codex
keel project agent codex --this-mac   # or only on this Mac
keel start "<what to do>" --app codex # or choose per start
```

Work stays in the app it was started in: `--app` chooses for new work only.

Keel's plugins are installed in Codex switched off; each Keel worktree switches them on
for itself. Codex reads a worktree's settings only when the project's main checkout is
trusted: answer yes when Codex asks, the first time you run it there. Arguments for Codex
itself go after `--`: `keel start "<what to do>" --app codex -- --model <model>`.

### Plannotator in Codex

Plannotator's installer adds Codex's part too, and none of it is a Codex plugin or shows in
`codex plugin list`:

- **Plan review** is a hook in `~/.codex/hooks.json` (see `/hooks` in Codex). In phase 3,
  switch plan mode on with `/plan`; when Codex proposes the plan, the review opens in the
  browser as the turn ends. Your notes go back to Codex. An approval only ends the review:
  then switch plan mode off and tell Codex the plan is approved.
- **The Inbox** is an MCP server. `keel setup external install plannotator` turns the Inbox on
  and adds the server; it shows in `/mcp` from the next session on. Codex asks before each of
  its calls until you say yes to `keel setup codex --inbox`, which lets them run unasked in
  every Codex session.

### Permissions in Codex

Codex doesn't read Claude Code's permission settings. Put the same limits into
`~/.codex/config.toml` yourself; they are yours, and Keel writes into them only when you say
yes (see below). A permission profile is the counterpart of Claude Code's sandbox settings:

```toml
approval_policy = "on-request"          # Codex asks before it leaves the sandbox
default_permissions = "project"

[permissions.project]
extends = ":workspace"                  # read everywhere, write in the worktree and tmp

[permissions.project.filesystem]
"~/.ssh" = "deny"
"~/git/<knowledge base>" = "write"      # Claude Code's sandbox.filesystem.allowWrite

[permissions.project.filesystem.":workspace_roots"]
"**/.env" = "deny"                      # Claude Code's denyRead

[permissions.project.network]
enabled = true                          # off in ":workspace"; on, commands reach every host
```

The counterpart of Claude Code's `excludedCommands` is a rules file in `~/.codex/rules/`
of your own (`keel.rules` there is Keel's and is replaced on updates):

```python
prefix_rule(pattern=["git", ["status", "log", "diff", "show"]], decision="allow")
prefix_rule(pattern=["git", "push"], decision="prompt")
```

Mind one difference. In Claude Code an excluded command only leaves the sandbox, and your
permission rules still decide whether you are asked. In Codex `decision="allow"` does
both: the command runs outside the sandbox **and without a question**. So give `allow`
only to commands that read, and `prompt` to anything that changes or runs code: `git push`,
`gh pr merge`, `npx`, `tsx`, database clients, `gcloud`, deploy tools. A project's own hooks
don't run in Codex either; in KarmaSuite that includes the Neon guard, so nothing else
stops a database command there.

Keel's own commands need no rule of yours: `keel setup codex` writes `keel.rules`, where
reading Keel commands run freely and changes ask.

A profile with a `deny` or `none` entry keeps every command inside the sandbox, the ones a
rule allows too. So Keel's commands need the network on there (`enabled = true` above, yours to
set), and each project's knowledge base writable, with its `.git` writable and its
`.git/hooks`, `.git/config` and `.git/config.worktree` read-only so a `git pull` works.
A ticket worktree's `git add` and `git commit` write the main checkout's `.git`, so each
project's main checkout gets its `.git/objects`, `.git/refs` and `.git/logs` (and `.git/reftable`
where the repository has one) writable (once per git common dir, never a glob; hooks, config and the rest stay read-only), and the worktree's own
`.codex/config.toml`, which `keel-codex` rewrites at every launch, names that worktree's git
dir (`.git/worktrees/<name>`) writable, with its `commondir`, `gitdir` and `config.worktree`
read-only (Codex keeps `.codex/` read-only in the sandbox, so a session can't widen it).
Without them Codex asks at every add and commit; `keel doctor` (`codex:auto`) says when an auto run
would stop there. Two things stay open: a writable worktree git dir lets a rebase todo carry an `exec`
line, so look at it before you continue a rebase; and a nested repository made in a worktree can carry a
`core.fsmonitor` or filter that runs at the next `git status` outside the sandbox. Keel's guard unstages
one that was staged (Keel's Codex hook after each tool call, prompt and turn, the `keel-codex` and
`keel-claude` launchers, `keel worktree remove`; the folder stays, and it says so). It does not cover a
command that stages one after a turn's last hook, `codex resume` or a plain `codex` in the folder (only
that app's own start hook runs it, maybe after the app's first git call), or the board's own worktree
removal command; and a repository left unstaged in the folder is only reported: delete it. `keel setup codex` asks
about this **separately** from the rest (`--sandbox` answers yes; it is never done by
`keel update`): it lists every folder with why, and on yes adds only the lines your profile lacks, keeping a copy of the old file
(`config.toml.keel-bak-<YYYYMMDD-HHMMSS>`, a new one each time) and putting it back if Codex can't read the result. It writes only
into a plain profile (`default_permissions = "<name>"` and an ordinary `[permissions.<name>.filesystem]`
table; no inline table or dotted keys); for any
other, `keel doctor` (the `codex:sandbox` line) prints the lines to add by hand. A key
you already have with another value stays as it is and is reported. **With no profile at all** (and no
`sandbox_mode`, `[sandbox_workspace_write]` or `[profiles.x]` of your own), the same question offers to make
one: `keel`, which is Codex's own `:workspace` plus those folders, no network. It also lets a session write
in a folder you haven't marked as trusted in Codex, where it could only read before; the question says so.

Codex can also limit which hosts sandboxed commands reach, with a proxy of its own
(`[features] network_proxy = true` and a `[permissions.<name>.network.domains]` list). Keel
doesn't set that up or check it: with it on, a command of Keel's that a host is missing for
fails, and the list is yours to fill.

Claude Code's sandbox gets the same folders: `keel setup claude-settings` adds each project's
knowledge base to `sandbox.filesystem.allowWrite` of the project's own
`.claude/settings.local.json` (its worktrees read it too), merging, never twice
(`keel doctor`: `claude:sandbox`).

## Statusline

**Optional, turned on by setup.** `keel setup apply` suggests it, and Claude runs `keel setup statusline --yes` once you agree: it sets `statusLine` to `~/.local/bin/keel statusline` (a shim to the plugin's script, so it follows plugin updates) in the KarmaSuite checkout's own `.claude/settings.local.json` and its worktrees' copies. Only that checkout uses it: a status line of your own in `~/.claude/settings.json` stays for every other folder. `keel doctor` reports it (`statusline:project`, info).

The `keel` plugin includes a custom statusline script (`plugins/keel/scripts/statusline`) that displays the session name, context window usage, git branch, and rate limit info (5-hour and 7-day windows with reset countdowns). Color-coded: green < 50%, yellow 50-79%, red >= 80%. When the session name plus branch name exceeds 32 characters, rate limits wrap to a second line.

The session name is shown as `@<name>` — the peer-addressable name that `ListAgents` prints and `SendMessage` takes, read live from the session registry (`~/.claude/sessions/<pid>.json`), so it can be quoted directly when telling one session to message another. It is not the payload's `session_name`, which is the auto-generated conversation title.

When the checkout belongs to a keel workflow, the line also shows the Linear ticket (`KAR-123`) or `project` as a clickable OSC 8 link to Linear. The owning `state.yaml` is the one under `workflow/` whose `worktree_dir` is this checkout's git root. Older ticket states that predate `worktree_dir` are found by the ticket id in the branch name (`workflow/*/tickets/<id>/state.yaml`). Terminals without OSC 8 support show plain text.

When `KEEL_MOD_STATUSLINE=1` (set in `~/.claude/settings.json` env by `keel setup claude-settings`, and by the launchers) the statusline is split: this script prints only the static half (session name, context, branch), and the keel plugin draws the interactive half, the ticket and current phase as pills, `≡ more` and the rate limits, in the prompt's hint line (see `plugins/keel/README.md`, "Statusline"). Plain `claude` sessions keep this script's full output.

## Adding a New Plugin

```bash
mkdir -p plugins/<name>/.claude-plugin
# Create plugins/<name>/.claude-plugin/plugin.json
mkdir plugins/<name>/commands plugins/<name>/agents
# Add entry to .claude-plugin/marketplace.json
# Declare "dependencies": ["keel"] when it needs the keel plugin
# Dev: /reload-plugins picks it up (the clone is a directory marketplace)
# Then: keel project plugins add <name>@keel && keel setup sync
```

## Plugging into Keel

Any plugin, in any marketplace, can extend Keel without changing it: a
`keel-plugin.json` at its root gives keel worktree-setup scripts, commands a
project's profile may name, master-only plugins, and background jobs that
keel-board's daemon runs. The guide: [`docs/keel-plugins.md`](docs/keel-plugins.md).

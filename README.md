# Keel

Why Keel: a keel is a ship's backbone. It runs the length of the hull and keeps the ship upright and on course. Keel does that for work with Claude: the phased workflow, the board over every session, and the master session, on every Mac.

Monorepo for Claude Code plugins (marketplace `keel`):

- **`keel`** — phased development workflows: a ticket or a unit of work goes through context, research, plan and implementation, with slash commands and agents.
- **`keel-linear`** — Linear: the `linear` CLI and `/keel-linear:linear`; keel starts Linear tickets through it. Installed per project, only where the profile names Linear.
- **`keel-slack`** — Slack: the `slack` CLI and `/keel-slack:slack`; the master's Briefing reads Slack through it. Installed per project, only where the profile names Slack.
- **`keel-grain`** — Grain: the `grain` CLI, the `grain-cli` skill and the `grain-recording-watcher` agent (meeting recordings, transcripts, what was shown). Installed per project.
- **`keel-board`** — a per-project Kanban board over your Claude Code sessions, with macOS notifications when a session blocks waiting for you. One board can span several devices on a shared Firestore store: each card belongs to one device, settings are shared, the master runs on the device you choose. See `plugins/keel-board/README.md` ("Brand-new setup", "Several devices").
- **`keel-master`** — the master session (Briefing over Slack, log-in / log-off); on demand, started by `keel master start`, on the one device chosen in keel-board's Settings → Devices.
- **`keel-browser`** — browser testing and test videos; installed per project like `keel-board`.

### keel-board

The board: a card for each ticket in the column of its workflow phase, with its Linear status, PRs, auto-mode, backups and the device it runs on.

![keel-board: tickets by phase](docs/images/keel-board-board.jpg)

The Desk: what needs you from Slack (asks, your promises, FYIs), each with a due time that turns red when it passes, beside the master session and the sessions it follows.

![keel-board Desk](docs/images/keel-board-desk.jpg)

The Activity Log: everything keel-board and the master do in the background (backups, Slack briefings, master starts and requests), on every device.

![keel-board Activity Log](docs/images/keel-board-activity.jpg)

The project and data in these screenshots are made up.

A project's own rules, hooks and commands live in its profile plugin, in its own repo (KarmaSuite's: `ks-karmasuite` and the `ks-suite` bundle, https://github.com/karmasuite/ks).

## Setup

Two ways in, one end state (checked by `keel setup doctor`).

**Install** (standard Claude Code plugins), **per project**, from inside your
project's checkout:

```bash
cd <your checkout>
claude plugin marketplace add https://github.com/Jassu225/keel
claude plugin install --scope local keel@keel
claude plugin install --scope local keel-board@keel      # the board (optional)
claude plugin install --scope local keel-browser@keel    # browser testing (optional)
claude plugin install --scope local keel-linear@keel     # Linear: the linear CLI, Linear tickets (optional)
claude plugin install --scope local keel-slack@keel      # Slack: the slack CLI, the master's Briefing (optional)
claude plugin install --scope local keel-grain@keel      # Grain: the grain CLI, recording watcher (optional)
```

Install `keel-linear`, `keel-slack` or `keel-grain` where the project's profile
names that source; `keel setup doctor` says when one is missing. Without them,
keel works on units of work (`keel start`) with no tracker or chat.

In KarmaSuite, install its bundle instead, which brings all of them: add this
marketplace, then `https://github.com/karmasuite/ks`, then
`claude plugin install --scope local ks-suite@karmasuite`.

`keel-master` is not installed: `keel master start` loads it for its own session from the marketplace's copy of this repo.

Then, in Claude: `/keel:setup`.

`--scope local` switches the plugins on only for that checkout, in its own
gitignored `.claude/settings.local.json`; other repos don't load them, and
nothing is committed. Its worktrees read that file too (Claude Code reads the
main checkout's `settings.local.json` in every worktree), so nothing is copied
into them; a worktree's own file holds only its task list. Tokens and other Keel settings never go there
(Keychain and `~/.keel/config`).

**Development** (a clone, edits live):

```bash
git clone <this repo> && plugins/keel/init-dev
```

`init-dev` loads the clone as the `keel` directory marketplace, installed
the same per-project way (Claude reads the plugins in place; edits apply on
`/reload-plugins`), installs the CLI dependencies, and runs the same `keel setup`
steps as `/keel:setup`.

After either, start Claude in the checkout with `keel session start`: it names the
session after the ticket (`B:KAR-123`, with this Mac's keel-board device label once
2+ Macs share the board, so agents can message each other across Macs), turns
Remote Control on when `keel setup remote-control` set it, and loads on-demand
plugins. A plain `claude` — and the desktop app and IDEs — still gets the
plugins, the Keel rules (SessionStart context), a task list per worktree
(`.claude/settings.local.json`) and the tokens.

**Updating.** `keel setup update` brings every Keel plugin on the machine to the
newest release: installed, each out-of-date install (the checkout and every
worktree) through `claude plugin update`; a clone, `git pull --ff-only` on a
clean `main` only. It then rewrites the command shims and restarts keel-board.
`keel setup update --check` only looks. You rarely run it: keel-board's daemon checks
for a release hourly and runs the same update, and open sessions reload
themselves (`/reload-plugins`) at the next idle moment, or show a "run
/reload-plugins" pill when they can't.

### Where Keel keeps its files

Everything is in `~/.keel` (since keel 2.20 and keel-board 0.33; `plugins/keel/scripts/lib/keel-home.mjs`
knows the paths):

```
~/.keel/
├── config/                    # used by all: keel.env, projects.json, plugins.json, device.json
├── time/                      # used by all: the time logs
└── plugins/<plugin>/
    ├── config/                # that plugin's settings (keel-board: .env, board-settings.json, gcs.env)
    └── data/                  # its data (keel-board: outbox, daemon, caches, logs; keel-master: a folder per project)
```

A Mac from before moves itself when it updates: each folder is renamed, and its
old path (`~/.config/keel`, `~/.claude/keel-time`,
`~/.claude/plugins/data/keel-board/mac`) stays as a link to the new one, so open
sessions keep working. `keel setup doctor` (`home`) says when something has not
moved. Tokens stay in the Keychain; sessions, transcripts and installed plugins
stay in Claude Code's folder.

### How config and secrets work

| What | Where | Read by |
|---|---|---|
| Tokens (Linear, Slack, Grain, backup key) | macOS Keychain, service `keel.<tool>` | the CLIs, the keel-board daemon and board |
| Plain settings (project path, …) | `~/.keel/config/keel.env`, a plugin's own in `~/.keel/plugins/<plugin>/config/` | the same, plus hooks and launchers |
| keel-board store settings | `~/.keel/plugins/keel-board/config/.env` | keel-board |
| Plugin folders | found live from Claude Code's `known_marketplaces.json` and `installed_plugins.json`; `~/.keel/config/plugins.json` records only clones | `keel root`, the `~/.local/bin` shims, keel-board |

`keel config` (and the `/keel:config` skill) reads and changes them; tokens are
typed with hidden input (`keel config secret linear.LINEAR_API_KEY`), never in
chat. Lookup order: real env, then the store, then the old
`plugins/keel/scripts/.env` / `plugins/keel/.config` (until `keel config import-legacy`).

Why not Claude Code's `userConfig`: its values reach hooks, MCP servers and
skill text, but not commands run through Bash, the launchd daemon or the
terminal. Once a CLI becomes its own plugin with an MCP server, its token can
move to a `sensitive` `userConfig` value.

## Statusline

**Optional, turned on by setup.** `/keel:setup` (and `keel setup apply`) suggests it, and Claude runs `keel setup statusline --yes` once you agree: it sets `statusLine` to `~/.local/bin/keel statusline` (a shim to the plugin's script, so it follows plugin updates) in the KarmaSuite checkout's own `.claude/settings.local.json` and its worktrees' copies. Only that checkout uses it: a status line of your own in `~/.claude/settings.json` stays for every other folder. `keel setup doctor` reports it (`statusline:project`, info).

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
# Then: claude plugin install <name>@keel
```

## Plugging into Keel

Any plugin, in any marketplace, can extend Keel without changing it: a
`keel-plugin.json` at its root gives keel worktree-setup scripts, commands a
project's profile may name, master-only plugins, and background jobs that
keel-board's daemon runs. The guide: [`docs/keel-plugins.md`](docs/keel-plugins.md).

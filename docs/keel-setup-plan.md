# One `keel setup`

Proposed 2026-12-18 (user's direction), not built.

## Why

Setup is a set of subcommands today (`keel setup apply`, `doctor`, `codex`, `claude-settings`,
`statusline`, `remote-control`, `memory`, `update`…): a person has to know which to run, plugins
are chosen through a bundle (`ks-suite`, which Codex can't read: its plugin manifest has no
`dependencies`), and Codex follows a fixed list of plugins. `keel setup` should explain itself and
do the whole setup in one go.

## What `keel setup` does

1. **Look, change nothing:** the projects on this Mac; the apps here (Claude Code, Codex); every
   Keel plugin the known marketplaces offer and which apps each supports (a Claude manifest, a
   Codex one: the root `plugin.json`); what is installed, and what is on per project and per app;
   everything `keel setup doctor` checks today (shims, sandbox settings, status line, tools,
   tokens, Codex hooks and rules).
2. **Ask only what is open:** which projects; a list of plugins to tick, per app where a plugin
   supports both; the optional features (status line, Remote Control, Plannotator, shared memory).
3. **Show every change it will make,** then one yes.
4. **Apply,** then run the doctor once.

**As close to atomic as it can be:** every file it changes is copied first and put back if a
later step fails; plugins it installed in this run are uninstalled again; installs come before
the settings that switch them on; every step checks before it acts, so running it again finishes
or repairs.

**Codex is part of it** (user): its plugins, hooks entry, command rules (keel-messaging's only
when that plugin is installed) and status line. `keel setup codex` stops being a command of its
own. `keel setup --app claude|codex` limits a run to one app's setup (user: for app-specific
setup); without it, a run covers every app on the Mac, proposing only what is missing.

**Codex follows the project's choice:** a worktree switches on, in Codex, the plugins chosen for
the project that have a Codex manifest. No list of plugins in Keel's code.

## The command and the skill do the same

The command is for a terminal; `/keel:setup` is the non-technical way (user), one engine:
- the skill runs `keel setup --plan --json` (look only), asks the questions in the chat, then runs
  `keel setup --yes --project … --plugins …` with the answers;
- what the command refuses without a terminal, it hands to the person as one line to run
  (`! keel setup …`).
All setup logic lives in the command; the skill holds no rules of its own.

Without a terminal and without `--yes`, the command only lists what it would do.

## What it replaces

- The `ks-suite` bundle for choosing plugins (it may stay as a one-command first install).
- The fixed plugin list in `codex-setup.mjs`.
- The separate subcommands as a person's way in; they stay for scripts, the doctor's fixes and
  keel-board's daemon, and `keel setup` calls them.

## To decide (the user's leaning, 2026-12-18: yes, shared profile, after the try)

1. **Installs:** `keel setup` installs plugins itself, from a person's terminal only (agents
   still can't). Today the person types each install.
2. **Where the choice lives:** in the project's shared profile (every Mac offers the same set)
   or per Mac.
3. **When:** before or after the keel-messaging try.

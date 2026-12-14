---
date: 2026-12-15
topic: keel <subcommand> front door (keel 2.14.0)
status: committed on main, NOT pushed
plan: ~/.claude/plans/delightful-chasing-grove.md (v9, approved)
---

# keel 2.14.0: one `keel <subcommand>` command

## State

One commit on `main`, not pushed (the user decides when). It covers keel 2.14.0, keel-board 0.26.1, keel-master 0.5.7,
keel-linear/slack/grain 0.1.1 and keel-browser 0.7.1. Pushing is the deploy: the other Mac's daemon
self-updates within the hour.

## What changed (not obvious from the diff)

- **Only the typed names changed.** `scripts/<name>` file names are the same, because keel-board and the hooks run them
  by path. `scripts/keel` dispatches. The old `bin/<name>` files forward with a stderr
  notice (keel-root, statusline and workflow-unit are silent).
- **Transition guard** (`keel-setup` `old_names_may_go`):
  - Old shims and old sandbox entries are removed, and the status line moves, only once `keel setup` is excluded (or the sandbox is off).
  - Before that, the doctor's `sandbox` fix is `keel-setup claude-settings --yes`, the old name on purpose, because that is the excluded one. The setup skill says to run it first.
  - That one call adds the new entries and drops the old ones.
  - Covered by a spec: "keel 2.14.0 transition".
- **`keel-root` shim kept one more release.** The KS rules (`karmasuite.md`, `sources/loom.md`, the Loom `use` text in
  `profile.json`) and older keel-linear/slack/grain call it by name.
- **keel-board calls keel scripts by path now** (the update check, "stop showing on this Mac", the profile editor), so no
  shim on PATH is needed: `liveRoot('keel', rootContext())`.
- **`RC_BEGIN` keeps the old text byte for byte** (it marks blocks in users' rc files).
- **Two in-repo test quirks.** 9 keel-setup.spec tests fail only when run from `plugins/keel/scripts` in the repo: the 8 `keel-board:*` and the transition test. The sandbox blocks here-doc temp files when node spawns a script from that protected folder. Copy `plugins/` to `$TMPDIR` and run there to see them pass (325/325).

## After the push (per Mac, once)

1. `keel setup update` (or wait for the daemon). This writes the `keel` shim; the old ones stay.
2. Claude runs `keel-setup claude-settings --yes` (old name) once the user agrees. It adds the per-subcommand entries.
   Until then, agents told to run `keel session restart` / `keel master stop` run sandboxed on that Mac, so do it early,
   especially before auto-mode runs on the other Mac.
3. Next `keel setup apply` / update: old shims go (keel-root stays), the status line becomes `~/.local/bin/keel statusline`.

## KS repo (~/git/ks): not done, nothing breaks meanwhile

- Rules `plugins/ks-karmasuite/rules/karmasuite.md:96,100` and `rules/sources/loom.md:3`, plus the `use` text at
  `profile.json:76`: `keel-root ks-karmasuite` → `keel root ks-karmasuite`.
- `scripts/memory-push.sh:25` and `memory-pull.sh:25` messages: `keel-setup memory init` → `keel setup memory init`.
- README mentions (`keel-project add`, `keel-setup doctor|update`, `claude-keel-master`).
- `profile.json:45` `"start": "keel-start-ticket"` can stay: `keel start` resolves a bare keel script name to its path.

## Next release (keel 2.15): delete

- the `plugins/keel/bin/<old>` forwarders (keel-root last, after the KS rules move) and any old shims still on disk
- `plugins/keel/skills/start/` and `skills/start-ticket/` (deprecated in 2.14.0)
- keel-board `src/lib/master.ts`: the `command -v claude-keel-master` PATH fallback in `ksScriptsDir`, and the
  `--detached` it still passes to `claude-keel-master` (accepted and ignored since 2.14.0)
- the old-name branch in keel-setup (`is_excluded keel-setup`, `OLD_KEEL_NAMES` pruning) once both Macs show
  `keel setup` excluded
- keel-board `web/lib/removeCommand.ts` `normalizeRemoveCommand` (a stored `remove_worktree`)
- keel-linear/slack/grain: the `keel-root` fallback in `scripts/<cli>` and `lib/keel.ts`

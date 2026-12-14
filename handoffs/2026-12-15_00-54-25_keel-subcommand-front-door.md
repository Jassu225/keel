---
date: 2026-12-15
topic: keel <subcommand> front door (keel 2.14.0)
status: 2.14.0 pushed (e7b6762); 2.15.0 committed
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

## KS repo (~/git/ks): DONE 2026-12-15 (9f16c32: ks-karmasuite 0.11.3, ks-suite 1.4.1, ks-master 0.1.2)

- Rules `plugins/ks-karmasuite/rules/karmasuite.md:96,100` and `rules/sources/loom.md:3`, plus the `use` text at
  `profile.json:76`: `keel-root ks-karmasuite` → `keel root ks-karmasuite`.
- `scripts/memory-push.sh:25` and `memory-pull.sh:25` messages: `keel-setup memory init` → `keel setup memory init`.
- README mentions (`keel-project add`, `keel-setup doctor|update`, `claude-keel-master`).
- `profile.json:45` `"start": "keel-start-ticket"` can stay: `keel start` resolves a bare keel script name to its path.

## keel 2.15.0 (2026-12-15): the cleanup, done

Committed after both Macs were clear: Mac A by this session; Mac B by karmasuite-master, with the user's yes in its Inbox
thread "Keel 2.15 cleanup on Mac B". On both, only `keel` and `keel-root` were left of keel's shims, the statusLine was
`~/.local/bin/keel statusline`, the removal commands used `keel worktree remove`, `kst` = `keel start` and `ksp` was removed.

- Deleted: the 20 old `bin/` forwarders (only `bin/keel` left), `scripts/claude-start`, `scripts/resolve-plugin-dir`,
  and the `/keel:start` and `/keel:start-ticket` skills.
- keel-setup: no transition guard any more. `apply` always removes any old shim (`keel-root` included) and moves an old
  status line. `claude-settings --yes` still prunes the old sandbox entries. ensure-setup upgrades shims when it sees
  `~/.local/bin/keel`.
- keel-board 0.27.0: the master starts without `--detached`; the scripts folder is never looked up on PATH;
  `normalizeRemoveCommand` rewrites `remove_worktree` wherever it stands as a command (after `&&`, `;` …), and stays.
- keel-linear/slack/grain 0.1.2: keel is found only through `keel root keel`.
- `keel-start-project` (never used) moved to `stash/scripts/` (not loaded). Still there on purpose: `claude-keel-master`
  accepts `--detached` and ignores it.

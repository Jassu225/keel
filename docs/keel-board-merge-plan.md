# Merge keel-board into keel

Asked for by the user on 2026-12-24: one plugin instead of two; the daemon and the board
come with Keel. No separate background job for updates. Checked against the code by a Fable
agent on 2026-12-25; its findings are worked in. Status: **built, tested and
reviewed (2026-12-26)**; the user tried it in dev mode the same day; released as keel 2.54.0.
**keel 2.56.0 removed what this plan kept for older code:** the links, the old command name, the
resolver's second look, the code that moves the folders, and what ignored a leftover
`keel-board@keel`.

## What changes for a person

- One plugin, one version. A keel release is a board release.
- The command is `keel board` (`keel board open`, `keel board status`, …). The page and the
  data stay the same.
- The daemon runs on every Mac that has Keel and a project on its list. The board's page is
  still built and opened only on `keel board open` / `start`.
- `keel-board@keel` leaves the projects' plugin lists. Keeping a project off the board stays
  possible with the switch that is there today (`keel project add --no-board`), which is per
  Mac; the list entry was shared. The daemon already follows only this switch
  (`src/lib/projects.ts`); the hooks and notices now do too.

## Decisions

1. **The code moves as it is**, to `plugins/keel/board/`. Still two npm projects, still built
   into the data folder. No mixing with `plugins/keel/scripts`.
2. **`board/` keeps a small manifest**, `board/.claude-plugin/plugin.json`, with the name
   `keel-board` and keel's version (`plugin-files.spec.ts` checks that they match). The
   resolvers, `newer-build.sh`, the build and the web page all read name and version there,
   the ones already on the Macs included. It has no hooks and isn't in any marketplace.
3. **The command becomes `keel board <sub>`** (user, 2026-12-25). `keel board` runs
   `board/bin/keel-board`. The old `keel-board <sub>` stays as a shim onto the same file, for
   open sessions and plugins outside this repo; it goes when nothing calls it any more. What
   people and agents read or type is renamed. Strings that programs match on are not
   (`keel-board: refused:` in `flow-projects.ts`, `backupStreams.ts`, the Processes page's
   and `session-procs.mjs`' patterns).
4. **The board's files move too** (user, 2026-12-25): `~/.keel/plugins/keel-board/data` to
   `~/.keel/plugins/keel/data/board`, `config` to `~/.keel/plugins/keel/config/board`. Each is
   one atomic swap with a prepared link (`renameatx_np`, `RENAME_SWAP`), so the old path is
   never missing, not even for a session that writes to it at that moment. Done by the new
   `bootstrap.sh`, only while neither the daemon nor the board runs; the link stays at the old
   path for older code and for going back. No swap possible: everything stays where it was.
   When both places hold real files it stops and says so; it never merges or deletes. This is
   per Mac; the shared store isn't touched.
   **Names that stay:** the launchd job `com.keel.board` and `KEEL_BOARD_DATA`.
   `keel root keel-board` prints `<keel>/board`.
5. **The store is always there.** No store chosen means PocketBase on this Mac, as today.
6. **The version in the store becomes keel's** (`meta/settings.version`, `daemonVersion`:
   0.53.1 → 2.54.0). It only goes up, so an old Mac reads it as "behind". No new data format.
7. **The plugin options go** (`userConfig`). `bootstrap.sh` writes the launchd job from its
   environment on every run, so values found in the job are saved once to a file in the
   board's config folder that every run reads.
8. **`keel update` does the whole update** (fetch, rebuild, restart). The daemon notices the
   release and starts it; `keel board update` stays as another name for it. The rebuild is
   decided by keel's own version now, not by a plugin called `keel-board`. When nothing under
   `board/` changed, the daemon isn't restarted: only the version in `build.json` and in the
   store moves on. A restart cuts off a device command that is running.

## The way over: a link, no forwarder

`~/.keel/plugins/keel-board/code/current` becomes a link to
`../../keel/code/current/board`. The new copy's `keel setup shims` writes it, and today's
`keel update` already runs that. With the manifest of decision 2, everything already on a Mac
that asks for keel-board (the old daemon, the old shim, `keel root`, hooks of sessions not
reloaded yet) then ends up in keel's board. So keel-board can leave the marketplace in the
same release, with no second release needed. The link, the old command name and the resolver's
second look in the old place go later, together (`docs/backlog.md`).

This must therefore also be in the same release:

- **Lists:** a leftover `keel-board@keel` on a project's list counts as not there. Today a
  listed plugin the marketplace lacks stops the project's whole list. Sync then switches the
  leftover Claude Code install off. The entry itself stays on the shared list until both Macs
  are over, since the older one still needs it.
- **Dependencies:** keel-master and keel-messaging depend on `keel` only, with
  `requires keel >=2.54.0`. `requires keel-board >=…` (`ks-karmasuite`) keeps being answered,
  by the board's version.
- **Checks that ask for the plugin:** `claude-keel-master` (install record of keel-board) and
  `messagingDue` (`keel-board@keel` on the list).
- **keel-copies:** keel-master is copied wherever keel is; the link is never taken for a
  version; `keel setup copies use keel <before 2.54.0>` also puts keel-board's `current` back
  on its own newest copy. That Mac then says it is behind, which is true.
- **Sandbox:** `keel board` goes on the exclude list; the `keel-board` entries stay.
  `keel update` never writes that list, so `keel setup claude-settings` is part of the upgrade.
- **Codex rules:** each `keel-board` rule gets a twin for `keel board` with the same
  subcommands, never a bare `keel board` allow. The old ones stay as long as the shim.

## Steps

1. **Move** the folder; manifest; resolver, its twins and its fixture (the dev marker's clone
   too); path depths; dev mode. Tests of both npm projects pass and the board builds.
2. **Join keel:** the six Claude Code hook events; `keel hook event` calls the scripts in place
   (`codex/hooks.json` untouched, so nobody approves hooks again); board switch instead of
   plugin checks; lists, dependencies, doctor, Plugins table, first install, keel-copies and
   the link.
3. **Updating is keel's** (decision 8); notices, banner and doctor lines say Keel.
4. **`keel board`:** dispatcher, shim, sandbox entries, Codex rules, then the texts.
5. **Move the board's files** (decision 4), its own step so it can be tested by itself: the
   launchd job's paths, the sandbox and Codex folders that name the old path, and the masters'
   links included.
6. **Upgrade test** in a throwaway home on today's release (keel 2.53.3, keel-board 0.53.1),
   by the old updater: Claude Code and Codex, Codex only, keel's copy failing, a file move
   cut off halfway, going back.
7. **One review**, then the user tries it on this Mac in dev mode.
8. **Release** keel 2.54.0 with the plugins that depend on it, on the user's "push".

## The release

The user turns Keel off on both Macs first (2026-12-25), so neither updates by itself while the
other is being done. Stopping isn't enough: any session start, `keel-board start|restart|update`,
`keel setup apply` or a login loads the job again. On each Mac, with the masters stopped and
every Claude Code and Codex session in a Keel project closed:

    keel-board stop
    launchctl disable gui/$(id -u)/com.keel.board

After the push, one Mac fully, then the other, in a plain terminal:

    keel update
    keel setup claude-settings --yes      # where Claude Code is
    keel board start
    keel doctor

That first `keel update` is the old keel's: it makes keel's new copy, the link and the new shims,
and leaves the board alone (the job stays disabled, nothing is built). `keel board start` builds
the board, moves its folders, and enables and loads the job: no `launchctl enable` by hand.

The upgrade test runs this sequence too (`upgrade-release.spec.ts`). A session opened by mistake does no harm: the old
updater takes the same way over.

Until both Macs are over, add no project and change no plugin list: a list made by the new keel
has no `keel-board@keel`, so the Mac still on the old one would show no board for that project.

## What the review found (2026-12-26)

A Fable agent read the whole change; nothing that loses or splits data.

- Fixed: `keel setup sync` switched a leftover `keel-board@keel` off even where Claude Code still
  loads a keel without the board (dev mode on an old install, or a release whose Claude Code
  part failed), so sessions there had no board hooks. It now stays on until that keel has
  `board/` (`boardApart` in `lib/apps/claude.ts`).
- Left: going back to an old release and forward again reads the day's events once more. Taking
  the largest saved position instead could skip new ones, since the events file starts over daily.
- Left: keel-messaging 0.3.0 beside a keel from before 2.54.0 (an update that half failed) can't
  send until the next update.
- Dev mode moves the two folders for good; `keel-board-dev off` leaves them, and the installed
  release reads them through the links.

## Risks

- The two Macs are on different versions for a while. The store's records don't change.
- Every board fix is a keel release, so open sessions reload keel's module for it, as they do
  for a keel-board release today.
- keel's copy per release grows by about 5 MB.

## Settled on the way

- Claude Code's validator accepts the second manifest inside the plugin.
- Both Macs run Keel from its own copy, with Claude Code's marketplace beside it.

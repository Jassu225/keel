# One home for Keel's files: `~/.keel`

Asked for by the user on 2026-12-17, while planning Codex support: Keel's data
should not sit inside Claude's folder. Built on 2026-12-17 (keel 2.20.0,
keel-board 0.33.0), before the first Codex version, as its own release.
**The move itself is gone since keel 2.56.0** (`keel-home-move.mjs`, the "old folder while only
that one is there" rule, the doctor's `home` checks): `keel-home.*` know only `~/.keel`.

**As built, where it differs from the plan or settles it:**
- `keel-home.mjs` and `keel-home.sh` know the paths, one copy per plugin that needs
  them, kept the same by a test. They answer with the new folder when it exists,
  else the old one when that exists, so the code is right before and after the move.
- `keel-home-move.mjs` moves. `config/` and `time/`: `keel setup shims` (the update
  runs it) and `apply`, else the next session start. keel-board's folder: its
  `bootstrap.sh`, after the build, with the daemon stopped only for the rename.
- A file that older code saved over its link is put right by the next run: the
  newer one is kept, the other stays beside it as `<name>.before-<time>`.
- `KEEL_BOARD_DATA` set to the old path is no override: keel-board hands it to its
  own children, the update among them.
- Try mode (deprecated) stays where it was, not in `plugins/keel-board/try/`.
- The links and the code for the move go once every Mac has moved (backlog).

## Layout

The user's rule: what all of Keel uses sits at the top; what belongs to one
plugin sits in `plugins/<plugin>/`, split into `config/` and `data/`.

```
~/.keel/
├── config/                    # used by all: keel.env, projects.json, plugins.json, device.json
├── time/                      # used by all: time logs, one per ticket or unit
└── plugins/
    ├── keel-board/
    │   ├── config/            # .env (store), board-settings.json, gcs.env (backup)
    │   └── data/              # outbox, built daemon, caches, status files, logs
    ├── keel-master/
    │   └── data/<project id>/ # each project's master: session, requests, handoffs
    ├── keel-grain/
    │   └── config/grain.env   # the same for keel-linear and keel-slack when they have plain settings
    └── <any plugin that builds on Keel>/
        ├── config/
        └── data/
```

| New | Today |
|---|---|
| `config/` | `~/.config/keel/` (its `grain.env` and `gcs.env` go to their plugins) |
| `config/device.json` | `device.json` in keel-board's folder; keel reads it too |
| `time/` | `~/.claude/keel-time/` |
| `plugins/keel-board/` | `~/.claude/plugins/data/keel-board/mac/` |
| `plugins/keel-master/data/` | the `master/` folder inside keel-board's |

- A few of keel-board's files are read by keel as well (`tracked.json`,
  `projects.last-good.json`). They stay keel-board's, because it alone writes
  them.
- Tokens stay in the Keychain. What belongs to Claude Code stays in its folder:
  sessions, transcripts, installed plugins.
- Try mode (deprecated) keeps its separate folder, where it is today.

## How to move without losing anything

1. **One place that knows the paths.** Up to 80 code files name one of the three
   folders today, and up to 70 tests and docs. They should ask one function
   per language (shell, TypeScript, the dependency-free `datadir.mjs`), by plugin
   and kind (`config` or `data`), so a new plugin gets its folder for free.
   `KEEL_CONFIG_DIR`, `KEEL_TIME_DIR` and `KEEL_BOARD_DATA` keep overriding it.
2. **Move by renaming, then leave a link** at the old path pointing to the new
   one. Sessions already open, older shims and other plugins keep reading and
   writing the same files. Nothing is copied or deleted. keel-board's old folder
   links to its new `data/`, which needs links of its own to the parts that went
   elsewhere (`.env`, `board-settings.json`, `device.json`, `master/`).
3. **keel-board moves with its daemon and board stopped**, then its launchd file
   is rewritten with the new paths and it starts again. If any step fails, the
   rename is undone and it starts from the old place.
4. **If both old and new exist** as real folders, change nothing and let
   `keel setup doctor` report it.
5. **Each Mac moves itself** when it updates. The folders are local to a Mac and
   the store isn't touched, so Macs on different versions are fine.

## To check while building (done)

- What runs the move: `keel setup apply` (it runs on install and update), with
  the doctor showing the result.
- The update itself runs inside keel-board's daemon, whose folder is being
  moved. The move has to run from a process that outlives the daemon.
- A hook writing a time log at the moment of the rename.
- Code that saves a file by replacing it turns a link back into a real file.
  Only old code still writes to the old paths, but the doctor should look for it.
- Command shims and the launchd file hold full paths.
- `.env` files stay hidden from sandboxed commands at the new place.
- Try it first on a copy of the folders, then on this Mac, then Mac B.

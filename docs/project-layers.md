# Projects: one `projects.json` per Mac, synced through the store

A draft for discussion, not built yet. It covers:
- where a project's setup lives;
- how the Macs share it, and what happens when two edits meet;
- what that looks like in KarmaSuite (Mac A and Mac B) and in AgentWorks (Mac A only);
- how memory sync works once it is two jobs of `ks-karmasuite` instead of keel-board's own code.

Decided so far:
- **One `projects.json` per Mac, one entry per project, holding everything:**
  the profile, the shared settings and this Mac's own values. Every hook reads
  only this file, with `jq`, as today. There is no second cache file.
- **The profile leaves the plugin's `profile.json`** and lives in that entry.
  It holds no command and no prompt text.
- **The store is only the way the Macs share it.** The newest profile wins,
  timed by the store's clock.
- **Every setting can be edited three ways**, and they are equal: board
  Settings, `keel project`, or by hand in the file. On the board each is
  labelled **profile**, **store** or **device**.
- **Keel works without keel-board.** Without it, nothing syncs; the file is
  edited by hand or with `keel project`.
- **One person's Macs.** Several people sharing one store is out of scope, as it
  is for keel-board today.

## The file

`~/.keel/config/projects.json` on each Mac. The fields that exist today stay as
they are, so older code keeps reading it; the rest are new.

```jsonc
{
  "v": 1,
  "projects": {
    "karmasuite-kvvy5y": {
      // ── shared: the same on every Mac, synced through the store ──
      "id": "karmasuite-kvvy5y",
      "name": "karmasuite",
      "remotes": ["github.com/karmasuite/karmasuite"],
      "unitPrefix": "KS",
      "keelProfile": { … },                   // below (`profile`, a string, stays the hand-given folder of older code)
      "keelProfileUpdatedAt": "2026-12-14T09:12:03Z",
      "keelProfileUpdatedBy": "86a12f3689ceb5ad",
      "settings": {                           // the store's projectSettings: master, backup, Reminders, Briefing
        "board": true, "backup": true,
        "plugins": { "ks-karmasuite": { "memory": { "dir": "~/git/claude-memory" } } }
      },
      // ── this Mac: written only here, never leaves it ──
      "roots": ["~/karmasuite/karmasuite"],
      "addedAt": "…",
      "overrides": {},                        // e.g. { "worktree.dir": "~/wt/karmasuite" }
    }
  }
}
```

| Part | Board label | Written by | Shared |
|---|---|---|---|
| `keelProfile` (and `name`, `remotes`, `unitPrefix`) | **profile** | board, `keel project`, hand; the daemon brings in other Macs' edits | yes, newest wins |
| `settings` | **store** | board, `keel project`, hand; the daemon brings in other Macs' edits | yes, as keel-board's settings are today |
| `roots`, `overrides` | **device**, shown only on that Mac's board | board, `keel project`, hand | no |

The board shows each setting with its label and which part won, for example:
*Worktree folder: `~/wt/karmasuite` · device (overrides profile:
`../karmasuite-worktree`)*. Prompt fields are pickers over the `.md` files of
the project's plugins, and each opens its file read-only. The worktree section
also lists each plugin's `events.worktree-setup`, read-only.

A folder is a project once `keel project add` (or the board's Add project) has
listed it on this Mac, as today.

## What the profile holds

Plain values and references, never a command or prompt text. The exact shapes are in `docs/project-layers-contract.md`.

```jsonc
"keelProfile": {
  "ticketPrefixes": ["KAR"],
  "worktree": {
    "dir": "../karmasuite-worktree",
    "ticket_names": true,
    "copy": ["apps/www/.env", "packages/prisma/.env", "thoughts", "CLAUDE.local.md", ".mcp.json", "hack", ".scripts"]
  },                                                  // setup: ks-karmasuite's events.worktree-setup
  "rules": [                                          // every session in the project
    "ks-karmasuite:rules/karmasuite.md",
    "ks-karmasuite:rules/sources/linear.md",          // today's `use` texts, one file each
    "ks-karmasuite:rules/sources/slack.md",
    "ks-karmasuite:rules/sources/grain.md",
    "ks-karmasuite:rules/sources/vercel.md",
    "ks-karmasuite:rules/sources/loom.md"
  ],
  "sources": [                                        // name and what each offers; no text
    { "name": "linear", "can": ["start", "context", "status", "updates"],
      "recognises": "^([A-Za-z]+-[0-9]+|https://linear\\.app/…)$",
      "start": "keel:start-ticket" },
    { "name": "slack", "can": ["context", "updates"] },
    { "name": "grain", "can": ["context"] },
    { "name": "vercel", "can": ["status"] },
    { "name": "loom", "can": ["context", "updates"] }
  ],
  "master": { "plugins": ["ks-master"], "rules": ["ks-karmasuite:rules/master.md"] },   // master session only
  "review": { "loop": "greploop", "rerequest": "@greptileai" },
  "knowledge": { "path": "~/git/ks-docs" }
}
```

Checks, run on every edit whichever way it was made:
- **Prompt files** are named as `<plugin>:<path>`: a `.md` file inside a plugin
  switched on in the project, with no symlink leading out. They need no
  declaring: the plugin already runs its own code in the project.
- **The one command** the profile names is a source's `start`, as
  `<plugin>:<name>`: an entry the plugin declares, with no arguments and no
  inline shell. Commands are declared because naming any script in a plugin
  could run the wrong one (a removal script, say).
- **Paths:** `worktree.copy` entries are relative and stay inside the checkout
  (no `..`, no absolute path). The worktree folder and knowledge base are paths,
  never run.
- **Only keel's fields.** A value only one plugin reads lives under
  `settings.plugins.<plugin>` (the memory folder), or in that plugin's own files
  (KarmaSuite's `neon` moves to `ks-karmasuite/neon.json`).
- **Overrides go up, never commands.** This Mac's `overrides` change paths and
  plugin values only.
- **`rules`** is loaded in every session in the project. **`master.rules`** is
  loaded only in the master session. `project-manager`'s "as its `use` says"
  becomes "as the project rules say".

An edit that fails a check is not used or shared. The Errors page names the
field and the reason, and the other Macs keep the old profile.

## What a plugin declares (`keel-plugin.json` at its root)

```jsonc
{
  "events": {                          // keel events this plugin answers, in every project it is switched on in
    "worktree-setup": {                // each new worktree
      "before": "scripts/strip-tracked-claude.sh",   // in the main checkout, before the worktree is made
      "after":  "scripts/worktree-setup.sh"          // in the new worktree, after the profile's copies
    }
  },
  "commands": { … },                   // entries a profile may name (keel: start-ticket, start)
  "jobs": [ … ]                        // daemon jobs, below
}
```

Like a Claude hook, an event runs because the plugin is switched on in the
project; the profile doesn't name it. With several plugins answering one event,
each plugin's runs in turn, and the first failure stops it. A path must resolve
inside the plugin's folder. A script gets the merged project config on stdin,
the same object a job gets.

## Syncing between Macs

The store keeps one copy of each shared part:
- the profile in `projects/<id>.profile`, with `profileUpdatedAt` and
  `profileUpdatedBy` (new, optional fields);
- the settings in `meta/settings.projectSettings[<id>]`, as today.

### Newest wins

1. An edit to the profile on any Mac (board, `keel project` or by hand) is sent
   to the store whole, as one write.
2. The store stamps it with **its own clock** (Firestore's server time), not the
   Mac's. Two Macs' clocks can disagree, and a wrong clock would always win or
   always lose. An offline edit waits in the outbox, as every write does today,
   and is stamped when it arrives.
3. Every daemon already listens to `projects`. When a profile newer than its own
   arrives, it writes it into this Mac's `projects.json` within seconds.
4. At start and at a full wake, the daemon also compares its file with the
   store and keeps whichever is newer. That catches up on what happened while it
   was down or asleep.
5. The board shows *Profile updated by B, 2 min ago*.

### Nothing lost silently

- The store keeps the last 10 versions of each profile
  (`projects/<id>/profileVersions`).
- When a newer profile replaces an edit this Mac had not yet sent, the Mac shows
  a notice ("B's profile replaced your edit to `copy`"), and the board offers
  **Restore**.

Newest-wins can still lose one case: A edits `copy` and B edits `rules` within
moments of each other. One edit is replaced, and can be restored. If that ever
bites, the same scheme works with one timestamp per top-level field (`worktree`,
`rules`, `sources`, …) instead of one for the whole profile.

### Hand edits

1. The daemon watches `projects.json`, and keeps what it last synced in
   `<dataDir>/projects.synced.json`.
2. When the file changes, it compares the two:
   - a **device** field changed: nothing to do; it stays on this Mac;
   - the **profile** or **settings** changed: it is an edit from this Mac. The
     daemon runs the checks and sends it, as if it came from the board.
3. **Broken JSON:** nothing is sent, and the Errors page names the line. Hooks
   read the last good copy the daemon keeps (`projects.last-good.json`), and
   the SessionStart line says the file is broken.
4. **Edited while the daemon was down:** at its next start it compares the file
   with its copy, so the edit still goes out.
5. **One Mac, two writers at once** (the board and `keel project`): a file lock,
   then write a temp file and rename it over the old one.

### Never silent

A Mac where the file lacks a project's profile (a new Mac, before its first
sync) is caught, not run as a bare project:
- the SessionStart line says so, with the fix (`keel-board start`);
- `create-worktree` stops instead of making a worktree with no copies or setup,
  when the daemon's `projects-sync.json` exists and lacks the project; with the
  file missing altogether (a keel-board too old to write it) it only warns;
- a doctor check, `projects:sync`, reports a profile missing, or old while the
  daemon is down.

## KarmaSuite (Mac A and Mac B)

**`projects.json`:** the entry above. It's the same on both Macs except the
**device** part. Both Macs have the same folders, so neither needs an override:

| Value | Mac A | Mac B |
|---|---|---|
| `roots` | `~/karmasuite/karmasuite` | `~/karmasuite/karmasuite` |
| Worktrees (profile) | `~/karmasuite/karmasuite-worktree` | same |
| Knowledge base (profile) | `~/git/ks-docs` | same |
| Memory folder (settings) | `~/git/claude-memory` | same |

**Settings** (the store's `projectSettings["karmasuite-kvvy5y"]`, mirrored into
the file):
- master device B;
- backup, Reminders, Briefing;
- `board`;
- `plugins.ks-karmasuite.memory.dir`.

**Plugins switched on in the checkout:**

| Plugin | Declares (`keel-plugin.json`) | Claude add-ons |
|---|---|---|
| `keel` | commands `start-ticket`, `start` | SessionStart rules, time log, status line, phase guards, `/keel:*` |
| `ks-karmasuite` | `events.worktree-setup` (`before`, `after`); jobs **`memory-push`, `memory-pull`** (its rules files need no declaring) | format and lint on Stop, Neon guard, skills, deploy, Slack templates |
| `keel-board` | none: its own jobs are the daemon itself | session notices |
| `keel-linear`, `keel-slack`, `keel-grain`, `keel-browser`, `ks-suite` | none | CLIs, MCP server, skills, the bundle |

## AgentWorks (Mac A only)

- **Profile:** none today.
  - It can get one on the board or by hand, with no plugin of its own.
  - Plain values such as ticket prefixes, a copy list or a knowledge path need
    no script.
  - Until then, worktrees go to keel's default folder,
    `../<checkout folder>-worktree` (`~/git/agent-works-worktree`, holding
    `agw-3` today), as plain worktrees.
- **Settings:** master device A, `board` and `backup` on.
- **Device:** `roots: ["~/git/agent-works"]`, no overrides.
- **Plugins:** `keel` and `keel-board` only, so there are no jobs beyond the
  daemon's own.

## Daemon jobs

### Declaring a job (`jobs` in `keel-plugin.json`)

| Field | Meaning |
|---|---|
| `name` | unique within the plugin |
| `enabled` | whether the job runs, wherever the plugin is switched on; the only switch (no per-Mac one) |
| `run` | the script, relative to the plugin's folder |
| `on` | its triggers (below); a job runs on any of them |
| `lock` | jobs with the same lock never run at the same time |
| `timeout` | the daemon kills a run that takes longer; default 5 min |
| `retry` | after a failure, run again this much later |

### Triggers

| Trigger | Fires when | Example |
|---|---|---|
| `every` | the time has passed (on the daemon's 15 s clock, so a multiple of 15 s) | a pull every 30 min |
| `watch` | files under the paths changed, then nothing changed for `quiet` | memory push |
| `peer` | the named job on another Mac published a new signal | memory pull |
| `start` | the daemon started | catch up on changes made while it was down |
| `wake` | the Mac fully woke from sleep | catch up after a night's sleep |
| `manual` | someone pressed Run now on the Processes page | |

`peer` is the only store trigger, and it is narrow:
- A job's last line of output can carry `{"signal": "<value>"}`.
- The daemon publishes that value on its device record, in a new optional field:
  `devices/<id>.jobSignals["<plugin>/<job>/<project>"]`.
- Other Macs see it through the devices listener every daemon already has.

No new listener is needed, and a plugin can't listen to anything else in the
store. Nothing runs while the Mac sleeps.

### What the daemon gives the script

One JSON object on stdin. A command-line argument would have a length limit and
would show in `ps`.

```json
{
  "job": "memory-push",
  "plugin": "ks-karmasuite",
  "pluginRoot": "~/.claude/plugins/cache/karmasuite/ks-karmasuite/0.11.0",
  "trigger": "watch",
  "changedPaths": ["karmasuite/MEMORY.md"],
  "peerSignal": null,
  "project": {
    "id": "karmasuite-kvvy5y",
    "name": "karmasuite",
    "root": "~/karmasuite/karmasuite",
    "config": {
      "worktree": { "dir": "../karmasuite-worktree", … },
      "knowledge": { "path": "~/git/ks-docs" },
      "plugins": { "ks-karmasuite": { "memory": { "dir": "~/git/claude-memory" } } },
      …
    }
  },
  "device": { "id": "c87e533f47cf9dd0", "label": "A", "isMaster": false },
  "stateDir": "<dataDir>/jobs/ks-karmasuite/memory-push/karmasuite-kvvy5y",
  "lastOk": "2026-12-14T05:20:51Z",
  "failures": 0
}
```

`project.config` is the merged config: the profile and settings, then this
Mac's overrides. No tokens or store keys are passed: a script that needs a token
reads it itself with `keel config`.

### What the script gives back

- **Exit code:** 0 is ok, anything else is a failure.
- **Last line of stdout (optional):** `{"summary": "pushed 3 files", "signal": "<value>"}`.
  The summary shows on the Processes page; the signal goes to `peer` jobs on
  other Macs.
- **On failure:** the end of stderr is the problem text. The third failure in a
  row goes to the Errors page as `job:<plugin>/<job>:<project>`.

## Memory sync in KarmaSuite

### What changes

| Today | New |
|---|---|
| keel-board's daemon code (`src/lib/memory-sync.ts`) | two jobs of `ks-karmasuite`: `memory-push`, `memory-pull` |
| `keel.KEEL_MEMORY_DIR` (a keel setting) | `settings.plugins.ks-karmasuite.memory.dir`; this Mac may override it |
| the daemon's own file watcher | `memory-push`'s `watch` trigger |
| `devices/<id>.memoryHead` and the daemon's check of it | `memory-push`'s signal and `memory-pull`'s `peer` trigger |
| `keel setup memory init/link`, doctor `memory*` checks (keel) | later, one at a time, to ks-karmasuite |

### The declaration

```json
"jobs": [
  {
    "name": "memory-push", "enabled": false, "run": "scripts/memory-push.sh",
    "lock": "memory", "timeout": "2m", "retry": "2m",
    "on": {
      "start": true,
      "watch": { "paths": ["{plugins.ks-karmasuite.memory.dir}"], "ignore": [".git/", ".DS_Store"], "quiet": "2m" }
    }
  },
  {
    "name": "memory-pull", "enabled": false, "run": "scripts/memory-pull.sh",
    "lock": "memory", "timeout": "2m", "retry": "2m",
    "on": { "start": true, "peer": "memory-push" }
  }
]
```

`{plugins.ks-karmasuite.memory.dir}` is read from the project config, so the
folder is set in one place.

### What the scripts do

```
memory-push.sh
  dir = project.config.plugins.ks-karmasuite.memory.dir
  nothing changed (git status --porcelain is empty) → exit 0, no network
  rewrite home paths in changed memories as ~/…
  git add -A; git commit -m "memory: <device label>, <n> file(s)"
  git pull --rebase --autostash        conflict → name the files on stderr, exit 1
  git push
  print {"summary": "pushed <n> file(s)", "signal": "<HEAD commit id>"}

memory-pull.sh
  dir = the same
  trigger is peer and the clone already has peerSignal → exit 0, no network
  git pull --rebase --autostash        conflict → name the files on stderr, exit 1
  print {"summary": "pulled to <HEAD commit id>"}
```

The shared lock means a pull never runs in the middle of a push on the same Mac.

### A change on Mac A reaching Mac B

1. A session on A writes `karmasuite/MEMORY.md` in the clone.
2. A's daemon sees the change (`watch`) and waits until 2 min pass with no more
   changes.
3. A runs `memory-push`: commit, pull, push. It prints `signal: abc123`.
4. A's daemon writes `abc123` to its device record in the store.
5. B's daemon sees A's record change. `memory-pull` is on there and the signal is
   new, so it runs it with `trigger: peer, peerSignal: abc123`.
6. B doesn't have `abc123`, so it pulls.
7. B's next Claude session reads the new memory.

## Rollout

Both Macs update together. Every change is additive: the store gets only new
optional fields, and `projects.json` keeps its old fields as they are.

1. **keel: the file.**
   - `lib/project.sh` and `lib/profile.ts` read the profile from the entry, and
     fall back to the plugin's `profile.json` while the entry has none.
   - The checks.
   - `keel project` edits for every field.
   - The SessionStart and doctor warnings.
   - `create-worktree` runs each switched-on plugin's `events.worktree-setup`.
2. **keel-board: sync.**
   - On first start, import once: the matching plugin's `profile.json` into the
     store and the file, without `worktree.before` and `setup` (they become the
     plugin's `events.worktree-setup`).
   - Then sync both ways as above: newest wins, versions kept, hand edits picked
     up.
   - Board Settings: every field, with its labels and pickers.
3. **ks-karmasuite:**
   - `keel-plugin.json` with `events.worktree-setup` (`before`, `after`).
   - `scripts/worktree-setup.sh`, built from today's inline setup commands.
   - `rules/sources/<name>.md`, one per source, from today's `use` texts.
   - `neon.json`.
   - Then delete `profile.json`.
4. **keel-board: the job runner.** It covers:
   - triggers and locks;
   - stdin input;
   - job signals;
   - the Processes page's Jobs section.

   ks-karmasuite's two memory jobs are added with `enabled: false`.
5. **Switch the memory jobs on.** Set `enabled: true` in ks-karmasuite and release it, and release
   keel-board without its built-in memory sync in the same step.
6. **Later:**
   - Rename the memory repo to `cloud-karmasuite-memory`. Only the setting and
     each Mac's `autoMemoryDirectory` change.
   - Move `keel setup memory` and the doctor's memory checks to ks-karmasuite.
   - Update CLAUDE.md and the keel README's "Profiles" section. CLAUDE.md's
     "commands and prompt text never come from the store" stays true: the
     profile holds neither.

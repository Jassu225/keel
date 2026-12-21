# Project layers: implementation contract

The shapes every part of the build follows. Design and reasons are in
`docs/project-layers.md`. Where the two differ, this file wins.

## 1. `projects.json` entry (keel `ProjectEntry`, `lib/project.ts`)

These fields stay exactly as today: `id`, `name`, `roots`, `remotes`, `board`,
`backup`, `profile` (a string: the folder of a profile plugin given by hand),
`unitPrefix`, `addedAt`. `v` stays 1. New fields are all optional:

| Field | Type | Written by |
|---|---|---|
| `keelProfile` | `KeelProfile` object (section 2) | `keel project`, by hand, the daemon (from the store) |
| `keelProfileUpdatedAt` | ISO string: the store's server time of the version in the file | the daemon only |
| `keelProfileUpdatedBy` | device id | the daemon only |
| `settings` | object: a copy of the store's `meta/settings.projectSettings[<id>]` | the daemon (from the store); by hand (pushed back) |
| `settings.keelPlugins` | string[]: the shared plugin list, `<plugin>@<marketplace>` each, only plugins Keel tracks (the keel marketplace's, and others whose manifest depends on keel); absent = none yet (docs/app-neutral-setup-plan.md, section 2) | `keel project plugins`, by hand; synced as part of `settings` |
| `keelPluginsApplied` | string[]: the shared list as this Mac last brought every app in line with it; this Mac's own, never synced; what Keel's readers follow (absent = Claude Code's switches) | `keel setup sync` only |
| `settings.keelMarketplaces` | `{ <marketplace>: <source> }`: where each non-keel marketplace of the list comes from (Claude Code's `known_marketplaces.json` `source` shape) | `keel project plugins` |
| `overrides` | `Record<string, string>`, dotted keys: `worktree.dir`, `knowledge.path`, `plugins.<plugin>.<key…>` | `keel project`, by hand |

`profile` (the string) and `keelProfile` (the object) are different keys on
purpose: older code reads `profile` as a folder.

**The effective profile of a project:**
- **New shape:** `keelProfile`, when it is an object, with `overrides` applied
  on top (`worktree.dir`, `knowledge.path`; `plugins.*` goes to `settings.plugins`).
- **Legacy shape** (no `keelProfile`): today's lookup of the plugin's
  `profile.json` (by hand-given folder, else by remotes), unchanged in every
  respect: inline `before`/`setup`, `use`, rules relative to the plugin folder.

Every reader asks one function for the profile and its `kind`, `new` or
`legacy`, and branches only where the two shapes differ (rules, setup, source
text, `start`).

**Writing the file.** All writes go through keel's code:
- `writeRegistry` in `lib/project.ts`;
- `keel project` for the daemon, so no second implementation exists.

Each write:
1. Takes a lock: `mkdir <file>.lock`, with an owner token (`<pid>-<random>`) in
   `<file>.lock/owner`. It waits up to 15 s. A lock older than 30 s is broken by
   renaming it to a unique name and checking, after the rename, that what was
   renamed is the stale lock that was seen (a fresh lock taken by mistake is put
   back, never deleted).
2. Reads the file again.
3. Merges only the fields it changes. An entry another writer removed meanwhile
   is not brought back as a partial entry: this writer's change to it is dropped
   and reported (`keel project` exits 3, "stale").
4. Writes a temp file and renames it over the old one.
5. Removes the lock, only when the token in it is still its own.

Anything slow (resolving references, which starts `keel root`) is done before
the lock is taken. `keel project profile set|unset|replace` check the profile
first, then take the lock and read the entry again: if its `keelProfile` is no
longer the one that was checked, nothing is written and the exit is 3 ("stale").

**Broken JSON.** When `projects.json` doesn't parse:
- readers use `<keel-board dataDir>/projects.last-good.json`, which the daemon
  writes every time the file parses;
- the SessionStart line says the file is broken;
- nothing is pushed.

## 2. `KeelProfile` (new shape)

```ts
interface KeelProfile {
  ticketPrefixes?: string[];
  worktree?: { dir?: string; ticket_names?: boolean; copy?: string[] };
  rules?: string[];                       // "<plugin>:<path>", .md, loaded in every session
  sources?: { name: string; can?: string[]; recognises?: string; start?: string }[];  // start: "<plugin>:<command>"
  master?: { plugins?: string[]; rules?: string[] };   // rules: "<plugin>:<path>", master session only
  review?: { loop?: string; rerequest?: string };
  knowledge?: { path?: string };
}
```

Any other key is a problem (section 4), including the following:
- `name` and `project`: the entry's `name` and `remotes` are the ones used;
- `worktree.before` and `worktree.setup`;
- `sources[].use`;
- `neon`.

## 3. References

**Prompt file:** `<plugin>:<relative path>`, e.g.
`ks-karmasuite:rules/karmasuite.md`. It resolves when:
- the plugin is switched on in the project;
- its folder is found (`keel root <plugin>`);
- the path is relative, ends in `.md` and has no `..`;
- the file exists;
- its real path is inside the plugin's real folder.

**Command:** `<plugin>:<name>`, e.g. `keel:start-ticket`. The plugin's
`keel-plugin.json` must list `commands.<name>`, a relative path to an executable
inside the plugin. It runs with no extra arguments beyond what keel passes
today (for `start`: the item).

**Switched on in the project:** once this Mac applied the project's shared plugin
list (`keelPluginsApplied`, section 1), exactly the plugins it names. Until then: a plugin is switched on when any of these settings files sets
`enabledPlugins["<name>@<marketplace>"]` to `true`:
- `<root>/.claude/settings.local.json`;
- `<root>/.claude/settings.json`;
- `~/.claude/settings.json`.

The readers, kept equal by `lib/project-sh.spec.ts`: `ksp_plugin_on`/`ksp_plugins_on`
(`lib/project.sh`), `pluginsOn` (`lib/plugin-refs.ts`), `lib/plugin-list.mjs` (codex-setup,
auto-ready), keel-board's `enabledPluginKeys` (`src/lib/plugin-jobs.ts`, `web/lib/pluginFolders.ts`).
What a Claude Code session loads is another question: keel-board `claudePluginKeys`.

`keel` counts as switched on wherever keel's own hooks run.

**Bash helpers** (in `lib/project.sh`, jq only, no node):
- `ksp_plugin_on <plugin> [dir]`
- `ksp_ref_file <plugin:path> [dir]`: prints the absolute path, or exits 1.
- `ksp_profile_json [dir]`: prints the effective profile as JSON.
- `ksp_profile_kind [dir]`: prints `new` or `legacy`; exits 1 when there's no
  profile.

`ksp_profile_get` reads through `ksp_profile_json`. `ksp_profile_file` and
`ksp_profile_dir` stay, and mean the legacy shape only.

**TypeScript** (`lib/plugin-refs.ts`): the same functions:
- `pluginOn`
- `resolvePromptRef`
- `resolveCommandRef`
- `pluginsOn(root)`

## 4. Checks (`lib/profile-check.ts`)

`checkProfile(profile: unknown, ctx: { root?: string; resolveRefs: boolean }): string[]`.
It returns problems, each one line naming the field. Empty means good.

- The shape is as in section 2, and there are no unknown keys.
- `worktree.copy`: each entry is relative, with no `..` and no leading `/` or `~`.
- `rules`, `master.rules`: each entry has the `<plugin>:<path>` form. When
  `resolveRefs`, each must also resolve.
- `sources[].start`: the `<plugin>:<name>` form. When `resolveRefs`, it must be
  declared.
- `sources[].name` `linear`, `slack` or `grain`: when `resolveRefs`, its Keel
  plugin (`keel-linear`, `keel-slack`, `keel-grain`) must be installed (found by
  `keel root`) and switched on in the project (`sourcePluginProblem`). Read
  side: `scripts/project-context`, the source guard and so everything that asks
  them (status line, pane, keel-board's `projects/<id>.sources`, Briefing) leave
  such a source out while its plugin is not on; `keel setup doctor` names it
  (`plugin:keel-<name>`).
- `master.plugins`: strings. When `resolveRefs`, each (but `keel-master`) must be
  in the `masterPlugins` of a plugin switched on in the project (section 5).
- `worktree.dir`, `knowledge.path`: strings (`~/` allowed).

Who uses it:
- `keel project` refuses a write that has problems.
- The daemon refuses to push a hand edit that has problems.
- A profile arriving from the store is written even if its references don't
  resolve on this Mac. That's reported as a problem, not refused.

## 5. `keel-plugin.json` (at a plugin's root, optional)

```jsonc
{
  "autoUpdate": true,
  "requires": { "keel-board": ">=0.26.0" },
  "events": {
    "worktree-setup": { "before": "scripts/a.sh", "after": "scripts/b.sh" }
  },
  "commands": { "start-ticket": "scripts/keel-start-ticket" },
  "masterPlugins": [ "example-master" ],
  "jobs": [ { "name": "…", "enabled": false, "run": "…", "on": { … }, "lock": "…", "timeout": "5m", "retry": "2m" } ]
}
```

**Events** run only for a project whose profile has the new shape. A legacy
profile runs its inline `before`/`setup` exactly as today, never both.
- `create-worktree` runs `worktree-setup.before` in the main checkout before
  `git worktree add`.
- It runs `worktree-setup.after` in the new worktree after the copies.
- If several plugins have one, they run in plugin-name order. The first
  failure stops the worktree, as an inline step failing does today.
- Each script gets the merged project config on stdin (section 7) and
  `KEEL_PLUGIN_ROOT` in its environment.

**`masterPlugins`** is a top-level list of plugin names (strings) this plugin
allows a project's master to load besides `keel-master`. A profile of the new
shape can arrive from the store, from any device or the board, so its
`master.plugins` is not trusted by itself:
- `keel master start` loads a `master.plugins` entry only when a plugin
  **switched on in the project** lists it in its `masterPlugins`. A refused name
  gets a note on stderr and is not loaded. (`keel-master` itself needs no entry.)
- `checkProfile` with `resolveRefs` reports an entry no switched-on plugin
  declares, naming the field (`master.plugins[1]`).
- A **legacy** profile (a plugin's own `profile.json`) is unchanged: the plugin
  that holds the file is trusted as it was.
- Bash: `ksp_master_plugin_declared <name> [dir]`; TypeScript:
  `declaredMasterPlugins(root)` in `lib/plugin-refs.ts`.

**`autoUpdate`** (boolean, default false) and **`requires`** (object, plugin
name → `">=x.y.z"`) are about the plugin's own updates (`docs/keel-plugins.md`,
"Updates"):
- `keel setup update` (`update_dependents`) updates, after the Keel plugins,
  every plugin that is not Keel's, is switched on in a listed project, has an
  `installed_plugins.json` record (not from a directory marketplace) and whose
  installed copy has `"autoUpdate": true`. It refreshes the plugin's marketplace
  and updates each record as for a Keel plugin (worktree records levelled).
- `requires` is read from the copy the marketplace offers. Unmet (older,
  missing, or not `>=x.y.z`), counting the Keel versions this run brings: held
  back. The `--json` entry then has `from == to`, `held` (why) and `offered`;
  every such entry has `dependent: true`. A held entry is not "available".
- keel-board's daemon (`discoverProject`, `unmetRequires`): unmet `requires`
  makes each enabled job of the plugin not armed (`held back: …`), on the
  Errors page under the job's refused key. `keel-board` is compared with the
  daemon's running version, any other plugin with the copy the project loads.
- `meta/settings.releases` (the cross-Mac announce) stays Keel's plugins only.

**Events that cannot run are failures.** `ksp_event_script` returns 1 only for
"no such event declared": not switched on, no `keel-plugin.json`, no entry, or
a plugin switched on only user-wide (`~/.claude/settings.json`, often an inline or
built-in one) with no folder on this Mac, which also prints a warning. It returns
2, with the reason on stderr, when a plugin switched on in the project's own
settings has no folder on this Mac, its folder cannot be entered, its `keel-plugin.json` is not one JSON
object, or the declared script cannot be run. `create-worktree` stops on a 2,
like a failing step.

**Job ids** are `<plugin>/<name>`.
- `name` is unique within the plugin; a duplicate is refused, with the reason
  on the Errors page.
- Two plugins with the same name switched on in one project: the first (in
  plugin-key order) wins, and the second's jobs are refused, with the reason on
  the Errors page.
- Locks belong to the plugin: `"lock": "x"` means `<plugin>:x`. A `peer` without
  a `/` means a job of the same plugin.
- Whether a job runs is its `enabled` in `keel-plugin.json`, and nothing else: there is no per-Mac or per-project switch.
- Errors key: `job:<plugin>/<name>:<project>`. Built-in daemon jobs keep their
  bare names, so they can never clash with a plugin's.

Keel's own `keel-plugin.json`:
`{ "commands": { "start-ticket": "scripts/keel-start-ticket", "start": "scripts/keel-start" } }`.

## 6. Store (keel-board), all additive

- `projects/<id>` gains `profile?: KeelProfile`, `profileUpdatedAt?: string`
  (the server's time) and `profileUpdatedBy?: string`. They're always written
  as a merge, never a whole-record rewrite.
- **New flat collection `profileVersions`:**
  - doc id `<projectId>-<ms>`;
  - fields `{ uid, projectId, profile, updatedAt, updatedBy, replaced?: boolean }`;
  - the newest 10 per project are kept. Older ones may be deleted: they are the
    daemon's own copies, so this is the one delete allowed.
- **PocketBase:** a migration adds `profile`, `profileUpdatedAt` and
  `profileUpdatedBy` to `projects`, and the `profile_versions` table.
- **`devices/<id>.jobSignals`:** `Record<"<plugin>/<job>/<project>", string>`,
  merge-written.

## 7. Sync (keel-board daemon, `src/lib/profile-sync.ts`)

For each project on this Mac's list, three things are compared:
- **F:** the file's `keelProfile` (and `settings`);
- **S:** `<dataDir>/projects.synced.json`, what was last synced;
- **T:** the store's `projects/<id>.profile` plus `profileUpdatedAt`.

| Case | Action |
|---|---|
| F == S, T newer than S | Write T into the file and into S. |
| F != S, T not newer than S | Check F. If it's good, push it, with server time. On ack, write `keelProfileUpdatedAt`/`By` into the file and update S. If it's bad, don't push; report the problem. |
| F != S, T newer than S | T wins. Save F as a `profileVersions` row with `replaced: true`, write T into the file and S, and raise a notice. The board offers Restore. |
| T empty, F empty, legacy `profile.json` found | Import with `keel project profile import`. It refuses until every reference resolves, and the reason goes on the Errors page. |
| T empty, F set | Push F. |

Before every push, the current T goes into `profileVersions`.

**When it runs:**
- on the projects listener;
- on a change to `projects.json` (watched, 1 s debounce);
- at daemon start;
- at a full wake.

**Its own writes:** each daemon write updates S in the same step, so the watcher
sees F == S and does nothing.

**A stale write is refused.** The daemon writes the file through
`keel project sync-write` (JSON on stdin: `{id, keelProfile?, keelProfileUpdatedAt?,
keelProfileUpdatedBy?, settings?}`). It may add `expectKeelProfile`: the
`keelProfile` value it compared (F), or JSON `null` meaning "the entry had none".
Under the lock `keel project` compares the entry's current `keelProfile` with it
(deep equality, absent = null); if they differ it writes nothing and exits **3**
with "stale". The daemon then re-reads the file and decides again. Without
`expectKeelProfile` nothing is compared. A value that is neither an object nor
null is a bad argument (exit 2).

**Settings** follow the same rule, using `projectSettings[<id>].updatedAt`. A
hand edit to `settings` merge-writes only the top-level keys that changed.

**Sync status:** the daemon writes `<dataDir>/projects-sync.json`
(`{ lastSyncAt, projects: { <id>: { hasProfile, problems: [] } } }`). Keel's
warnings read it.

## 8. Never silent (keel)

The warnings apply when keel-board is switched on in the project and the
effective profile is missing.

| Sync status | SessionStart line | `create-worktree` |
|---|---|---|
| `projects-sync.json` **exists** and doesn't list the project (a daemon that writes it ran here and hasn't synced this project) | "Keel: this Mac hasn't synced project settings yet; run `keel-board start`." | stops, with the same text, before making anything |
| `projects-sync.json` **missing** (a keel-board too old to write it, or not started) | the same line | runs, with the same text as a warning on stderr (an older keel-board must never block making a worktree) |
| Synced, but the project has no profile | nothing (a project may have none) | runs as today |

`--print-path` makes nothing, so it is never stopped. Bash: `ksp_sync_missing`
says the message in both first rows; `ksp_sync_stops` only in the first.

Doctor check `projects:sync`:
- **error:** the file is broken, or the project is listed with problems;
- **warn:** the file is missing (keel-board hasn't synced this Mac, or is too
  old to write it); `projects-sync.json` is older than 1 h while the daemon isn't
  running.

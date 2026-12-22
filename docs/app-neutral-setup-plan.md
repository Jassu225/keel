# App-neutral setup: Keel with Claude Code, Codex, or both

Proposed 2026-12-21 (user's direction, memory `project-codex-independent`). Revised the same
day after a Fable review that checked it against the code, and after the user's answers (Inbox
thread "App-neutral setup"). Every decision for stage 1 is made; nothing is built yet.

Supersedes two decisions of `docs/keel-setup-plan.md` (2026-12-18): "Nothing new is stored"
(Claude Code's `enabledPlugins` as the record) and "Claude Code is required; a Mac with Codex
alone is not supported". The rest of that plan (one `keel setup`: look, ask, show, apply, say
what is left) stays and is built on top of this.

## Goal

- A Mac with only Codex, a Mac with only Claude Code, and a Mac with both all run Keel.
- A project's choices (which plugins it uses, its default app) are Keel's, kept once, shared
  between the Macs as the profile is today; each app is set up from them.
- One CLI (`keel setup`) reads them and sets up every app present; `keel setup update` updates
  every app present. A later app is one more adapter, not a rewrite.
- Try mode (the user's alone, always both apps) may keep hardcoded assumptions; production
  may not.

## Today (mapped 2026-12-21)

Every decision about a plugin is read from Claude Code's files:

| Question | Read from | Where (main readers) |
|---|---|---|
| Where is plugin X's folder? | `~/.claude/plugins/known_marketplaces.json`, `installed_plugins.json`, `claude plugin list`; Keel's `plugins.json` for clones | `lib/keel-root.sh` (`KSR_JQ`, the shims) and five twins: keel-board `src/lib/ksroot.ts`, `web/lib/ksroot.ts`, `plugin-jobs.ts findPluginFolder`, `web/lib/pluginFolders.ts`, `scripts/plugin-pages.mjs`; keel `hooks/reload/installed.ts` |
| Is plugin X on in project P? | `enabledPlugins` in `<main>/.claude/settings{,.local}.json`, `~/.claude/settings.json` | `ksp_plugin_on`/`ksp_plugins_on` (`lib/project.sh`), `plugin-refs.ts pluginsOn`, `project-context`, `codex-setup.mjs` (`enabledNames`, `worktree()`, `autoProjects`), `auto-ready.mjs`, `keel-messaging.mjs`, keel-board `enabledPluginKeys`, `pluginFolders.ts` |
| Which plugins does Codex get? | Claude Code's installs (`claudeHasInstalled`) | `codex-setup.mjs wanted()/staleInCodex()` |
| How is Keel updated? | `claude plugin marketplace update` / `claude plugin update`, edits to `installed_plugins.json`; Codex only after a Claude change | `keel-setup update` (refuses without `claude`), keel-board `update.ts` |
| Where do CLI dependencies go? | `CLAUDE_PLUGIN_DATA` for a Claude cache copy, else `npm ci` in place | `ensure-setup.sh`, `keel setup deps`, the CLI plugins' `ensure-deps.sh` |
| Who starts keel-board? | Claude Code's SessionStart hook (`bootstrap.sh`) | keel-board `hooks/hooks.json` |
| Who runs the master? | Claude Code only (Remote Control, the `register.ts` module) | `claude-keel-master`, keel-board `master.ts` |

So on a Codex-only Mac: the shims don't resolve (every Codex hook runs `keel hook event`
through one, so all hooks silently do nothing), only `keel` counts as on, no plugin job runs
(keel-messaging's `deliver` included), keel-board never starts, `keel` itself is never put on
PATH (nothing runs `init`; by path an update would take clone mode and refuse), a plain `codex`
gets nothing (`kcx_on`), and `agents.mjs` falls back to `claude`. `$keel:setup` can't do setup
from a Codex session under a deny profile: it runs sandboxed and can't write `~/.keel`,
`~/.local/bin` or launchd.

Readers the table leaves out, which follow the same change: `_ksp_profile_files` and
`ksr_marketplace_root` (legacy profile and keel-master's copy through `known_marketplaces.json`),
`keel-claude` (plugins to load), keel-board `web/lib/installedPlugins.ts` and `/api/processes`,
`ensure-setup.sh`'s own `switched_on` and its hardcoded `@karmasuite` install line.
`hooks/reload/installed.ts` stays on Claude Code's records on purpose: it answers "what would
`/reload-plugins` load".

Already app-neutral: `~/.keel/config/projects.json` (`keelProfile`, `settings`, per-Mac
`overrides`, `settings.agent`), its sync through the store, `keel-plugin.json` (`jobs`,
`sandbox.hosts`, `events`, `commands`, `requires`, `autoUpdate`), `lib/agents.mjs`, `lib/terminal.sh`,
keel-board's Codex session records (`codex-sessions/*.live.json`) and Codex plugin read-back
(`session-plugins.ts`).

## Design

Two stages. Stage 1 makes a Codex-only Mac work and can't break a Claude Code Mac (every new
lookup falls back to today's). Stage 2 removes the fallbacks and the Claude-only pieces.

### 1. Install like Plannotator (user, 2026-12-21)

**Keel's core is installed once per Mac, outside any app; each app installs Keel's plugins for
the whole user, switched off, and Keel switches them on only in registered projects.** As
Plannotator has one program in `~/.local/bin` and a thin hookup per app, installed for the user.

- **Apps, user-wide:** Claude Code: `claude plugin install --scope user`, `enabledPlugins` `false`
  in `~/.claude/settings.json`, `true` in each registered project's `.claude/settings.local.json`
  (`claude plugin enable --scope local`; the most specific file that names a plugin wins, per
  Claude Code's docs, "Find where a plugin is enabled"). Codex: already so (installed, off for the
  user, on per worktree). Today's local-scope installs (one record per project and per worktree,
  worktree records left at old versions) are removed by the migration, with the person's yes.
- **Core:** Keel's own copy, below.

- `~/.keel/marketplaces/<mk>/` is a git clone of each marketplace Keel uses (`keel`; and, with a
  person's yes, e.g. `karmasuite`). Each marketplace's URL is this Mac's, recorded at that yes,
  never synced. Fetches over HTTPS through `gh` where the sandbox hides `~/.ssh` (memory
  `project-ssh-hidden-use-https`).
- From it, a copy per release: `~/.keel/plugins/<plugin>/code/<version>/` (paths from
  `keel-home.*`, never written in code), and a **`current` pointer** per plugin written last, so
  a reader never picks a half-written copy and a rollback is one pointer. Older copies are kept
  14 days (a running script never loses its folder; Codex keeps one version folder and replaces
  it). One version per Mac (today a plugin can be per project).
- Dependencies install once per `package-lock` hash, not per version (Keel's are ~52 MB; Claude
  Code's cache already holds 29 keel-board versions here). keel-board's daemon and web builds stay
  in its `dataDir` as today; only the source moves.
- **`keel root <plugin>`** = `KEEL_ROOT_<NAME>` → a dev clone, only under an explicit **dev
  marker** (written by `init-dev` and `keel-board-dev`, never by a hook) → `current` → (stage 1
  only) today's Claude Code lookup. Today's registry step goes: this Mac's `plugins.json` has
  `mode: local` entries for the dev clone that `ensure-setup.sh` wrote by itself, and promoting
  it would run the clone in production. The migration moves real dev entries to the marker and
  clears the rest; hooks stop registering roots.
- The shims, keel-board's daemon (launchd), keel-master (`--plugin-dir`) and plugin jobs run from
  it. One shared fixture test keeps the five twins (`keel-root.sh`, keel-board `ksroot.ts` ×2,
  `plugin-jobs.ts findPluginFolder`, `pluginFolders.ts`, `plugin-pages.mjs`) on one rule.
- **Claude Code's hooks become trampolines**, as Codex's are: `hooks.json` runs `keel hook event`
  (or the shim of the script), so the scripts run from Keel's copy whatever version Claude Code
  loaded. Claude Code's modules (`register.tsx`, keel-messaging's, keel-master's) still load from
  its cache: they are that app's. The doctor checks per app that its installed version is Keel's.
- **keel-board's build mode** gains a third value, decided by the keel-home path (`build-info.ts`,
  `update.ts`), shipped in the same release as the resolver: a copy that is neither under Claude
  Code's cache nor a git tree is `unknown` today, which stops its release check and its updater.
- **Upgrade from today:** the new `keel-setup shims` (which the old updater runs from the new
  copy) creates the first copy before it writes a shim, and the shim keeps the Claude Code
  fallback through stage 1, so no Mac is left with a `keel` that exits 127.

Why not **A** (teach every resolver both apps' caches): keel-board and keel-master belong to no
app, every resolver would read two apps' files, and a third app adds a third.

### 2. A project's plugins are a Keel setting (user, 2026-12-21)

**One shared record per project, followed by every Mac and every app.** Keel checks and fixes
each Mac against it: when a daemon starts, when a session starts, and at each update.

- In `projects.json`, in the entry's `settings` (not in `keelProfile`): `keelPlugins: ["keel-board@keel",
  "keel-linear@keel", …, "ks-karmasuite@karmasuite"]` and `keelMarketplaces`, synced with the rest of
  `settings` (top-level keys merge-written; older code keeps them, so no data format raise). Not in `keelProfile`: every released copy refuses a
  profile with an unknown key (`profile-check.ts`, `profile-shape.ts`), so older Macs would stop
  receiving profile edits; and a `keelProfile` makes a legacy project "new shape".
- `keel` is always on and never listed; `keel-master` is never listed.
- **The record covers** the plugin list, which plugins are on, and each plugin's settings
  (`settings.plugins.<plugin>`, already synced).
- **Reconcile** (one function, `keel setup sync`, idempotent, holding `update.lock`): compare this
  Mac against the record and fix what differs in every app present (install, remove, switch,
  plugin settings). Runs at daemon start, at each update, in the launchers before the app starts
  (`keel start`, `keel session start`, restarts: the session opens matching), and in the
  SessionStart hook of a session opened by hand (switches fixed at once; a newly installed plugin
  loads at the next session or `/reload-plugins`). The hook path stays fast: it compares a stamp
  of the record with the last one applied and only then runs the fix.
- **Scope (user, 2026-12-21):** only Keel's marketplace plugins and plugins of other marketplaces
  that declare a dependency on Keel (today `ks-karmasuite`, and the `ks-suite` bundle until stage 2
  settles it). Everything else (Plannotator, Neon, caveman, …) stays each Mac's own; Keel never
  installs, removes or switches it. A tracked plugin's marketplace is stored in the record and added
  on a Mac that lacks it, without asking. Outside plugins Keel or a person wants synced: backlog.
- **Trust:** being on gates code outside the sandbox (rules, `sources[].start`,
  `events.worktree-setup`, daemon jobs, `masterPlugins`), so the shared store now decides what
  runs on every Mac (the user's choice: one person's Macs, one store); whoever holds the store key
  can list any plugin that declares a dependency on Keel.
- **Two questions, two readers.** *Wanted and armed here* (rules, sources, events, jobs,
  `devices/<id>.projectPlugins`): `ksp_plugins_on` (shell), `pluginsOn` (keel TS), keel-board's
  `enabledPluginKeys` and its web twin, all reading the entry, falling back to Claude Code's
  `enabledPlugins` while the entry has no list. *Loaded by this session's app* (keel-messaging's
  routes, `auto-ready.mjs`, `session-plugins.ts`, `codex-setup.mjs enabledNames`): the adapter's
  `loaded(project)`.
- **Profile checks:** the write-side check ("a profile naming source `linear` needs keel-linear")
  uses the shared list, so a Mac with keel-linear off can still edit the profile; the read side
  leaves that source out where it is off, as today.
- **Seed:** once per project, from project-scope `enabledPlugins` only (not `~/.claude/settings.json`,
  which here would bring plannotator, caveman, tokeneconomizer and `ks-suite`), and only plugins of
  the keel marketplace or with a `keel-plugin.json`. Created if absent, in a transaction like the
  settings seed; a later Mac follows it like any change.

### 3. App adapters (stage 2)

One module per app, same verbs, in `plugins/keel/scripts/lib/apps/` (Node; the shell asks it):

| Verb | Claude Code | Codex |
|---|---|---|
| `present()` | `claude` on PATH | `codex` on PATH |
| `marketplace(mk)` | directory marketplace at Keel's clone (`claude plugin marketplace add`) | local marketplace at Keel's clone (`source()` already takes a folder) |
| `install(p)` / `remove(p)` | `claude plugin install --scope local` per project root | `codex plugin add/remove`, then off user-wide (today's `switchOff`) |
| `switch(project)` | `enabledPlugins` in the checkout's `.claude/settings.local.json` | each worktree's `.codex/config.toml` (today's `worktree()`) |
| `loaded(project)` | `enabledPlugins` | the worktree's `[plugins]` |
| `update()` | today's `update_marketplace` path | today's `codex-setup.mjs update` |
| `checks()` | sandbox excludes, Keychain deny, status line, Plannotator, Remote Control | hooks approval, folder trust, permission profile, rules |

Pointing both apps at Keel's clone leaves one fetcher of each repo instead of three. Open in
stage 2: a directory marketplace makes Claude Code read plugins in place (no versioned cache), so
it may stay a git marketplace. `codex-setup.mjs` loses its fixed `@keel` (the list has
`@karmasuite` entries). Only plugins with a manifest for the app are installed there.

In stage 1 there is no adapter module: `codex-setup.mjs` reads the list (`wanted()` = listed,
armed, with a Codex manifest, union over this Mac's projects; `staleInCodex()` only Keel plugins
no project wants, removed with a yes).

### 4. Update

`keel setup update`, holding `update.lock`: fetch each clone → new copies (+ deps) → `current` →
re-exec the new `keel-setup` under the same lock → each present app's update → dependents
(`autoUpdate`, `requires`, read from Keel's copies) → shims → `keel-board restart`. Codex's
"an updated plugin is on everywhere" window stays, once per release, healed as today. Hooks stay
approved only while they remain the one fixed command.

### 5. keel-board and first install without Claude Code

- **First install** (user, 2026-12-21): typed in a terminal,
  `git clone https://github.com/Jassu225/keel ~/.keel/marketplaces/keel` then its `init`, which
  makes the first copy, the shims, the daemon, registers projects, and asks which apps to set up.
  A Codex session can't do it (sandbox). **`/keel:setup` goes to the stash:** with the plugins off
  outside registered projects, the skill shows up only after a project is registered, which is
  done in the terminal, where `keel setup` does all the skill did. The doctor's fix lines and
  READMEs that name `/keel:setup` change to `keel setup`.
- `keel setup` and `update` build and load the daemon from Keel's copy. The Claude Code
  SessionStart `bootstrap.sh` stays as a repair path; `keel hook event` repairs too only if Codex
  hooks can reach `launchctl` (not verified), else the doctor says to run `keel setup`.
- Out of this work ("Later"): Codex transcripts on cards and their backup, waiting/stop notices for
  Codex sessions.

### 6. Smaller fixes

- `agents.mjs`: the built-in fallback is the one app present when only one is; `claude` only when
  both or neither.
- `keel setup doctor` and `init`: app checks from each present app; no Claude Code check on a Mac
  without it, and `init` no longer creates `~/.claude/settings.json` there.
- `keel session restart --stop-shells` without `CLAUDE_PID`: from the Codex record.

## Decided (reversible; told to the user)

- **The master's app is a choice** (user): Settings → Master gets App (Claude Code, Codex, room for
  more) beside Device, per project. Stage 2: its turns (requests, schedule) come through
  keel-messaging's delivery (`codex queue` for Codex) instead of the Claude Code module, and auto
  sessions reach it by `keel-messaging send` (no Remote Control in Codex).
- **keel-messaging treats the master like any session** (user): `ask-master` is gone (keel-messaging
  0.2.0); the 20-minute fallback is `send --wait-reply`, for any target.
- **Claude Code's hooks become trampolines** (above), not two dependency installs.
- **One version per Mac** of each Keel plugin.
- **Rollback in stage 1:** remove the `current` pointers; every lookup falls back to today's.

## Open decisions (in the user's Inbox)

- (asked in stage 2, when it matters) Retire `ks-suite` once the Claude Code adapter
  installs from the list (it is only a `dependencies` list and puts back a plugin switched off
  here), or keep it and have the doctor flag differences.
## Steps

Stage 1:
1. **Done (keel 2.27.0, keel-board 0.38.0):** the list as `settings.keelPlugins` (with
   `settings.keelMarketplaces`), synced by the existing settings sync (merge writes, so older
   devices keep it: no data format raise), not a new store field; the readers with fallback (shell,
   TS, Node, keel-board's daemon and board; `claudePluginKeys` kept for what a Claude Code session
   loads); the profile checks follow through `pluginOn`; `keel project plugins list|add|remove|seed`.
   No per-Mac off (the user: everyone follows the list). **Readers follow the list only as this
   Mac applied it** (`keelPluginsApplied`, the entry's own, never synced), so a Mac never acts on a
   list its apps don't match yet; until then, Claude Code's switches, as before.
2. **Done (keel 2.28.0, keel-board 0.39.0): the daemon enforces the list (user, 2026-12-21: "the daemon has to ensure the shared
   list is honoured in every project and every worktree where Keel is enabled").** `keel setup
   sync` (one function, idempotent, under `update.lock`): for every listed project and each of its
   worktrees, in every app present, install, switch on or off, and write the plugin settings; then
   `keelPluginsApplied`. keel-board's daemon runs it at start, on a change of the list (its
   settings listener), and on a timer as a backstop; the launchers before a session starts; the
   SessionStart hook as a check. Claude Code: installs for the user, switches in the checkout's
   `.claude/settings.local.json` (its worktrees read it); Codex: each worktree's `.codex/config.toml`.
   **Step 2 design (2026-12-21):** see "Step 2: `keel setup sync`" below.
3. **Done (keel 2.29.0, keel-board 0.40.0):** Keel's copy: clone, versioned copies, `current`, deps
   by lock hash, cleanup; the dev marker and the `plugins.json` migration; `keel root`, shims and the
   twins with the Claude Code fallback; keel-board's third build mode, same release; fixture test.
   See "Step 3: Keel's own copy" below.
4. **Done (keel 2.30.0, keel-board 0.41.0, keel-messaging 0.2.1):** Claude Code's hooks as trampolines.
   Every command hook runs `"${CLAUDE_PLUGIN_ROOT}/hooks/run.sh" <plugin> <script>`: the script
   from `KEEL_ROOT_<PLUGIN>`, the dev marker's clone or Keel's copy (`current`, real folder; skipped
   when older than the plugin Claude Code loaded, so a failed copy update never puts older scripts
   beside a newer module), else the plugin Claude Code loaded (about 4 ms per hook). Plain bash (no jq, no node, the version read in bash: it runs on every tool call), the
   same file in keel, keel-board and keel-messaging. Not the CLI plugins' `ensure-deps.sh`, and
   `ensure-setup.sh` still installs the loaded copy's dependencies (`CLAUDE_PLUGIN_ROOT`), since
   the keel module reads them there; its code and rules come from its own folder. The modules stay
   Claude Code's. The doctor's `keel:copy` already warns when Claude Code's version and Keel's differ.
5. **Done (keel 2.31.0, keel-board 0.41.1):** `agents.mjs`; doctor/init per app; `keel setup update`
   and the first install with no `claude`; `/keel:setup` to the stash. See "Step 5" below.
5b. **Done (keel 2.32.0, keel-board 0.42.0):** copies from other marketplaces (`ks-karmasuite`), on a
   Mac without Claude Code, so it runs a project plugin's rules, worktree setup and jobs. See
   "Step 5b" below.
6. **Done (keel 2.32.1):** the tests. `lib/upgrade.spec.ts`: a fake Mac set up by the real code of
   keel 2.28.1 / keel-board 0.39.0 (from git history; skipped in a shallow clone), only Claude Code,
   brought to the working tree by its own old updater as its daemon starts it (copies, shims, registry,
   worktree record, daemon rebuilt from Keel's copy), then a session still on the old release (its hooks
   undo nothing), then a next release in `keel` mode. `codex-test/codex-only.test.ts` (`npm run
   test:codex`, the real Codex): no `~/.claude`, first install, `keel setup codex`, the shared list, `keel
   start`, a session with the rules, `keel setup update`. Found and fixed: messages that offered
   `--app claude` on a Mac without Claude Code. Stubbed, so not covered: launchd, the real `claude`, a
   terminal window, GitHub.

## Step 2: `keel setup sync`

Written 2026-12-21 before building, revised after a Fable review against the code (13 findings,
all taken); built the same day as written here, except: the applied list is written in-process
through `updateProject` (plugin-sync.ts is TypeScript), so no `keel project applied-write`. After an
Opus review of the code (10 findings, all fixed): a plugin missing from this Mac's marketplace copy
gets one refresh before it counts as missing; a failed phase 1 puts back what `claude plugin install`
switched on by itself; Codex's `wanted()`/`staleInCodex()` follow `keelPluginsApplied`, not the raw
list (nothing is removed from Codex before the list is applied here); masterPlugins declared in a
listed plugin's `keel-plugin.json` are kept too; a project with no checkout here is skipped; the
daemon kills the whole run at its 5 min cap; `--dry-run` added. One idempotent pass, `plugins/keel/scripts/plugin-sync.ts`, its decisions in a pure
planner (`lib/plugin-sync-plan.ts`: the list, what each app has, the files → actions), so the tests
need no app. `keel setup sync [--project <id|folder>] [--if-changed] [--json]`.

**Locks.** `--if-changed` compares the list with the applied one before any lock (nothing to do →
exit 0 at once). The run takes `update.lock`, or runs under it when the caller holds it
(`KEEL_UPDATE_LOCK_PID`, as `keel setup update` hands the new copy's `shims`), else exit 3 (busy;
a lock folder that can't be made says so, not "busy"). The registry lock is taken only for the
one write at the end, through `updateProject` (internal `keel project applied-write`); it is never
held across installs (it breaks after 30 s).

Per listed project (`settings.keelPlugins` present; without one, nothing, as today):

1. **Check the list.** Each entry valid (`keyProblem`); scope re-checked on this Mac: a listed
   plugin of another marketplace must declare a dependency on keel in its manifest here, else it
   is not installed. Closed under dependencies, by name, `keel` and `keel-master` left out: a
   listed plugin naming a tracked plugin that isn't listed is a conflict (reported; this Mac keeps
   what it had), since Claude Code switches a plugin's dependencies on with it (`ks-suite`).
   `keel project plugins add` and `seed` add the tracked dependencies; `remove` refuses one a
   listed plugin needs; `add` refuses a non-keel plugin that doesn't depend on keel; `seed` and
   `remove` print what goes off.
2. **Phase 1, installs** (nothing switched yet):
   - Claude Code (where `claude` is on PATH): a listed plugin's marketplace unknown here →
     `claude plugin marketplace add` from `settings.keelMarketplaces` (only `git`/`github` sources;
     an SSH URL that fails is retried as `https://github.com/<owner>/<repo>`; the registered name
     must be the listed one; a name this Mac knows is never re-pointed); a listed plugin with no
     install record serving the main checkout (`_installed_for`'s rule) → `claude plugin install
     --scope local <key>` there, after one marketplace refresh when it isn't offered. **Local
     scope stays in step 2:** the move to user-wide installs is step 3's migration, which needs the
     person's yes.
   - Codex (where Keel is set up for it, `isSetUp`): a listed `@keel` plugin with a Codex
     manifest that Codex lacks → `addPlugin` (installed, off for the user). Other marketplaces
     have no Codex form yet: skipped, said once.
   - Any failure → stop here: no switch written, `keelPluginsApplied` kept as it was.
3. **Phase 2, switches:**
   - Claude Code, each root's `.claude/settings.local.json` and each worktree's own one that names
     a tracked plugin: `enabledPlugins` listed → `true`, `keel@keel` → `true`, a tracked plugin
     not listed → `false` only where the file already names it or it is installed for that root;
     never `keel-master` or a profile's `masterPlugins`. Written only when a value differs,
     re-read just before an atomic rename, nothing else of the file touched.
   - Codex, each worktree (`git worktree list` of each root) with Keel's `.codex/config.toml`: only
     its `[plugins."…@keel"]` tables patched to the list (`withPluginEnabled`, the list passed in,
     not read through `pluginsOn`); the launcher keeps writing the whole file (its `env_vars` are
     the session's). `wanted()`/`staleInCodex()` follow the lists in the same release (union over
     projects; Claude Code's installs only while no project has a list); removing a plugin from
     Codex stays `keel setup codex`'s question; sync never uninstalls anywhere.
4. **Applied.** `keelPluginsApplied` = the list. A first application that turns something off
   that was on here raises a notice. **Never removed** on a failure or conflict: falling back to
   Claude Code's switches would be worse (on a Mac without Claude Code only `keel`; a user-scope
   `true` beats the new `false`; a recurring failure would make the published sources flap).
5. **Attempts.** `<keel data>/plugin-sync.json` keeps per project the list hash, result and time
   of the last attempt: a failed list is retried with backoff (15 min doubling to 6 h; a new list
   at once), and one notice per list, not per try.

Plugin settings (`settings.plugins.<plugin>`) are already read from the entry: nothing to write.

**When it runs:**
- keel-board's daemon: its `projects` job already re-reads `projects.json` every tick, which is
  where a list pulled from the store lands (profile-sync's `sync-write`); a project whose list
  differs from the applied one (and is not backing off) starts a sync, and a full pass runs at
  start and every 15 min against hand changes. An async spawn through the login shell with
  `childEnv()`, `GIT_TERMINAL_PROMPT=0` and SSH in batch mode, 5 min timeout; exit 3 → next tick,
  exit 2 → this keel has no `sync` (an older keel); a failure on the Errors page and as a notice.
- `keel setup update`: last, under its own lock, after `update_deps`.
- The launchers (`keel-claude`, `keel-codex`: `keel start`, `keel session start`, restarts, the
  master): `keel setup sync --project <checkout> --if-changed` before the app starts; a failure or
  busy is one warning line and the session starts anyway.
- The keel SessionStart hook (Claude Code; Codex's `keel hook event`): the cheap check only; when
  the lists differ, one line, and the sync is started fully detached (as `keel-hook`'s background
  jobs) only where no keel-board daemon runs (which takes it within a tick).
- `keel setup doctor`: `plugins:applied` warns while a listed project's applied list differs.

**Turning it on:** a project has no list until a person runs `keel project plugins seed` there,
once, on any Mac (decided: the daemon never seeds); every Mac's daemon then applies it.

**Trust** (beside "No free text" in the keel-board notes): marketplace sources in the list are
added without asking, so whoever holds the store key can make every Mac run a plugin's code outside
the sandbox. The user's choice for one person's Macs and one store; only `git`/`github` sources.

Versions: keel 2.28.0, keel-board 0.39.0; no data format raise (no new store field).

Stage 2: app adapters; the master's app choice; both apps' marketplaces on Keel's clone (if Claude
Code allows a versioned cache from it); drop the fallbacks; `ks-suite`.

Versions: keel minor, keel-board minor per stage (no data format raise: new optional fields only).

## Step 3: Keel's own copy

Written 2026-12-21 before building, revised after a Fable review against the code (2 blockers,
9 should-fix, 2 nits; all taken), built the same day as written here, except: `ensure` never goes
to the network (only Claude Code's clone; `update` fetches), and the shims also check the declared
name of a dev-marker, directory-marketplace or copy folder (one `jq` call more per run). keel 2.29.0, keel-board 0.40.0 (and keel-linear, keel-slack,
keel-grain patch raises: their `ensure-deps.sh` changes); no store change. One program,
`plugins/keel/scripts/keel-copies.mjs` (Node built-ins only: it runs before any `npm ci`), its
decisions in pure functions, so its tests run in a fake `HOME` with a local bare repository as the
marketplace. Only the `keel` marketplace: other marketplaces (`ks-karmasuite`, private, its own
dependent rules on Claude Code's records) wait for step 5.

**Layout** (paths only from `keel-home.*`, which gains them and the lookup below):
- `~/.keel/marketplaces/keel.git`: a bare clone, Keel's alone. The first one is cloned from Claude
  Code's own copy of the marketplace (`~/.claude/plugins/marketplaces/keel`: local, no network, no
  sign-in), then its `origin` is set to that copy's remote (HTTPS; keel is public) or
  `https://github.com/Jassu225/keel.git`. Fetches run with `GIT_TERMINAL_PROMPT=0`, ssh in batch mode
  and a timeout. A clone git can't read (a cut-off fetch) is cloned again, once.
- `~/.keel/plugins/<plugin>/code/<version>/`: one copy per release, `git archive <commit>
  plugins/<plugin>` extracted into `code/.tmp-<version>-<pid>` and renamed in. A version folder
  already there is reused (a released version never changes). Its record is beside it, outside the
  copy: `code/.meta/<version>.json` (`version`, `commit`, `madeAt`, `retiredAt`).
- `~/.keel/plugins/<plugin>/code/current`: a relative symlink to `<version>`, replaced by a rename,
  **per plugin** once that plugin's copy and dependencies are ready (one failed `npm ci` holds back
  only its plugin), and only upward (a pointer never moves to an older version except by a person).
- `~/.keel/plugins/<plugin>/deps/<hash>/node_modules`: `npm ci` once per `scripts/package-lock.json`
  hash, built in a temp folder and renamed in; the copy's `scripts/node_modules` links to it. Only
  `scripts/` (keel, keel-linear, keel-slack, keel-grain); keel-board's `src/` and `web/`
  dependencies stay where `bootstrap.sh` and `keel-board open` put them.
- `~/.keel/config/dev.json`: the dev marker, `{ root: <clone top>, since, by }`.
- One lock, `~/.keel/plugins/keel/data/copies.lock` (a folder, with pid; a dead pid's is taken over),
  so two runs never build the same copy or `deps/<hash>`. Independent of `update.lock` (a 2.28.x
  updater hands its lock to nobody).

**What is copied.** From the keel marketplace: `keel`, and each other Keel plugin that Claude Code has
an install record of on this Mac or that a listed project's `keelPluginsApplied` names. (Not every
plugin: several readers take "resolves" as "installed": the shims, `want_excluded`, `master-project.sh`,
`register.tsx`.) `keel-master` is not copied in stage 1 (below).

**`keel root <plugin>`, one rule** for the shims and the five twins. Steps 2–4 live once, in
`keel-home.mjs` (`keelCopyRoot`, `devRoot`) and `keel-home.sh`, which are already kept identical
by `keel-home.spec.ts`; each twin calls them and keeps its own rest:
1. `KEEL_ROOT_<NAME>`;
2. the dev marker's `<root>/plugins/<name>` (must declare the name);
3. a directory marketplace (stage 1 only: Claude Code reads that clone in place, so the commands
   keep running what the app loads; how `init-dev` Macs work today, so they need no move);
4. `~/.keel/plugins/<name>/code/current`, resolved to its real `<version>` folder (a running script
   never sees the pointer move under it; the folder stays 14 days), must declare the name;
5. today's rest: `installed_plugins.json`, the registry's `mode: local` entries, the sibling.
One fixture (`plugins/keel/scripts/lib/fixtures/keel-root.json`: a fake home's files and the folder
expected per case) is run by each twin's test. **Shims:** the line `# keel-shim v4` stays verbatim (a
2.28.x SessionStart rewrites any shim without it, which would undo this) and a new line
`# keel-shim-rev 5` is what new code checks; the loop resolves a symlink with `pwd -P`.

**On-demand plugins stay on Claude Code's marketplace clone** in stage 1 (`ksr_marketplace_root`
unchanged): the master is Claude Code only until stage 2, `--plugin-dir` on that clone keeps
`/reload-plugins` working, and a versioned copy would freeze it and be deleted under a long run.

**Dependencies.** A Keel copy is a third kind of root, beside a clone and Claude Code's cache:
`deps_install`, `ensure-setup.sh` and the three `ensure-deps.sh` never `npm ci` inside one (they ask
`keel-copies deps <root>`). `update_deps` and `deps_cmd` cover Claude Code's installed keel (and the
CLI plugins) too while `claude` is present: its module reads `scripts/node_modules` from the cache
copy (`register.tsx`), whatever the shims run.

**The registry.** `ks_register_root` refuses a Keel copy (as it refuses Claude's cache);
`ensure-setup.sh` and `bootstrap.sh` stop registering. In `keel setup shims`, an entry is dropped only
once that plugin has a `current`; a `keel` directory marketplace with no marker becomes the marker.
Try mode (its own `KEEL_CONFIG_DIR`) is left alone.

**The dev marker.** `init-dev` writes it; `keel setup dev on|off` writes or removes it (`off` makes
the copies first). `keel-board-dev` keeps its own marker in the data folder (deviation from Design
§1: writing Keel's would move every plugin onto the clone); its `off` goes back to what the resolver
names, and its "runs from a clone" check knows a Keel copy.

**`keel setup update`.** The mode is decided before any git call, by the real path:
- `clone` (the dev marker or a directory marketplace): today's `git pull --ff-only`; no copies (a
  clone may be ahead of its upstream; copies are made at `dev off`).
- `keel` (keel's resolved root is under `~/.keel/plugins/keel/code/`): `keel-copies update` (fetch,
  copies, deps, pointers, cleanup); then, where `claude` is on PATH with Keel install records, today's
  `update_marketplace` for the app; dependents as today; then the new copy's `keel-setup shims`,
  deps, codex, sync, and `keel-board update --no-fetch` when keel-board's `current` (or Claude Code's
  install of it) moved. A pointer that moved plus a failed app update is `updated` with the reason;
  a failed fetch with nothing moved is `failed`. `--check` fetches and compares: `available` when a
  newer release is out or a Claude Code record is behind `current`. JSON `mode: "keel"`.
- `marketplace` (no copy yet: a Mac on 2.28.x): today's path; the new copy's `keel-setup shims` makes
  the first copies (`keel-copies ensure`) before writing a shim. **Every run tries again** when keel
  has no `current` (the "nothing new" branch too), so a failed first copy doesn't wait for a release.
  Until a copy exists everything keeps today's lookup.

**Cleanup** (end of each `keel-copies update`): a copy that is not `current` gets `retiredAt` when the
pointer leaves it (cleared if the pointer comes back), and is removed 14 days later; a `deps/<hash>`
no kept copy links to goes with it; `.tmp-*` folders older than a day go.

**keel-board** (same release): mode `keel` decided by the real path before any git call
(`build-info.ts`, `update.ts`, `/api/processes`' twin; a `$HOME` inside a dotfiles work tree would
otherwise make a copy a clone); the Processes page says "Keel's copy". `update.ts`: a `keel` root →
the `keel setup update` step (no old-steps fallback), the new root = `current` resolved.
`bootstrap.sh` and `bin/keel-board` take their folder with `pwd -P`; a Claude Code cache copy whose
version is not newer than Keel's `current` hands over to it (`newer-build.sh kb_keel_copy_root`),
except under either dev marker, so the daemon and board stop flipping between two folders of one
release at each session start.

**Doctor.** `keel:copy`: each copied plugin's `current` against Claude Code's install of it (warn when
they differ), the dev marker when set, and a warning when a sandbox write allowance covers
`~/.keel/plugins/*/code`, `deps` or `~/.keel/marketplaces` (code run outside the sandbox; nothing
guards it as Claude Code guards its cache).

**Not in step 3:** other marketplaces (step 5); `keel-master` from Keel's copy (stage 2); Claude
Code's user-wide installs and the removal of local records (asked in the Inbox, with the Claude Code
adapter); hook trampolines (step 4); first install with no `claude` (step 5).

## Step 5: a Mac with only one app

Written 2026-12-21 before building, revised after a Fable review against the code (3 blockers, 7
should-fix, 6 nits; all taken, except where said), built the same day as written here, then an Opus
code review (2 blockers in `apply`'s questions, 5 minor; all fixed). keel 2.31.0,
keel-board 0.41.1 (texts only); no store change. What a Mac has is told by one helper,
`lib/apps.mjs` (shell twin `lib/apps.sh`, the same folders and overrides): an app is **present**
when its command is found (PATH, then `~/.local/bin`, `~/.claude/local`, Homebrew's;
`KEEL_CLAUDE_BIN` / `KEEL_CODEX_BIN` override, `KEEL_APPS=claude,codex|codex|claude|none` overrides
both for tests); Claude Code also when it is what runs the script (`CLAUDECODE` or
`CLAUDE_PROJECT_DIR`: the desktop app or an IDE may have no CLI on PATH). Not the folders `~/.claude`
or `~/.codex`: an uninstalled app leaves them. The
same answer runs the app: `keel-claude`, `keel-codex`, `codex-setup.mjs` and `plugin-sync.ts` take
the path from it, and `keel-setup`'s `has_claude`, `_have_codex` and `U_CLAUDE` ask it.

**1. Which agent.** `pickAgent` gains `present`: the built-in is the one present app when exactly
one is, else `claude`. `--app` or a ticket's own app that isn't present is refused before anything
opens (`requireAgent`, `agents.mjs session`); a default (this Mac's or the project's, which is
shared by every Mac) naming an absent app falls back to the built-in with a note, as an unknown one
does. The "untyped session" rule passes a default over for the built-in. `claude-keel-master`
refuses on a Mac without `claude` (Settings → Master picks another device). keel-board's own label
for an unset default stays "Claude Code" (the shared value; a Codex-only Mac's fallback differs).

**2. `keel setup doctor` per app.** An `apps` check first (`error` when neither is here). Claude
Code's checks only where it is: `sandbox:keel-setup`, `load` (mode `none`), `plugin:keel-master*`,
`plugins:copies`, `sandbox`, `secrets:deny`, `claude:sandbox`, `settings:statusline`, `statusline`,
`remote-control`, `memory*`, `profile:plugin`, `messaging:*` (both apps only), and Plannotator's
plugin half. Fix lines follow the app: a missing Keel plugin says `keel setup copies update` where
Keel's copy is the way in, and keel-board or keel-browser not there is `info` ("a project's shared
plugin list brings it"); `plugin:keel-<source>` and `messaging:*` say `keel project plugins add`.
Codex's own line warns when Codex is the only app and isn't set up. New: `plugins:list:<id>` (a
project with no shared list: `info` with Claude Code, `warn` without) and `plugins:other:<id>` (a
project's own plugins from another marketplace can't run on a Codex-only Mac until 5b).
`config:KEEL_PROJECT_ROOT_PATH` is `info`; `projects:none` is the error when the list is empty.
Setup's readers of that path (`statusline`, `sandbox_enabled`, `installed_root`, memory, the
profile check, update) fall back to the first listed project with a checkout here
(`setup_project_root`). Nothing writes `~/.claude` or a project's `.claude/` without Claude Code:
`claude_settings`, `statusline_settings`, `remote_control_settings`, `migrate_statusline`,
`memory link` say so and stop; `create-worktree` writes the task-list file only with Claude Code.

**3. First install, from a terminal.** The command (README, Setup):

    d="$(mktemp -d)" && git clone --depth 1 https://github.com/Jassu225/keel "$d/keel" && "$d/keel/plugins/keel/init"

Changed from Design §5 (`git clone … ~/.keel/marketplaces/keel`): step 3 made Keel's clone
`~/.keel/marketplaces/keel.git`, bare, which `keel-copies` makes itself; a work tree there would be a
second clone nothing updates. The typed clone is only a starter: `init` (no `--dev`) checks node,
npm, git and jq, runs its `keel-copies update --with keel-board` (network; the starter's https
origin as the URL, so a fork stays a fork), stops when keel has no copy, then `exec`s the copy's
real folder's `keel-setup apply --first` and never uses the starter again. `init --dev` keeps
today's path (dev marker, the clone itself). `apply` (first or not), each step only what is missing:
- config folder, the copy, shims, PATH line, dependencies, as before;
- **the board's store, before any project:** where keel-board is here and no store is chosen, it
  asks to join a board other Macs share (the key file's path, the Google Cloud project id →
  `keel setup store firestore`); an empty answer writes nothing, and a Mac whose board daemon is
  loaded is never asked (its store may come from plugin options). Joining first is
  what brings a project's settings, its shared plugin list included, onto this Mac: the daemon
  realigns a new entry's id by remote and pulls its `settings`, and `keel project add` joins the
  store's id;
- **projects:** lists them and asks for checkouts to add (`keel project add` in each); no longer
  asks for "your KarmaSuite checkout" (a `KEEL_PROJECT_ROOT_PATH` already set is still imported once);
- **keel-board:** once a project is listed and the daemon isn't loaded, `keel-copies ensure` and
  `keel-board start` from Keel's copy (its
  `bootstrap.sh`, as the SessionStart hook did, Claude Code only);
- **apps:** Claude Code → `claude-settings` (asks; `init` no longer runs it itself); Codex →
  `keel setup codex` (asks); with both apps, the default agent per project that has none (asked);
  then `keel setup sync` where a project has a shared list;
- the doctor's failing `info` lines with a fix (Plannotator, Tailscale, shared memory, …) are listed
  under "optional", so what the setup skill guided still shows.

**What is copied** (`wantedPlugins`): as before, plus each keel-marketplace plugin a listed
project's **shared list** names (projects with a checkout here), and what `--with` names (`init`:
keel-board). Not keel-board always, nor for a project's board switch (on in almost every project,
and a copy once made is kept): "resolves" reads as "installed" (its shim, its doctor block, the
update's restart, which would start a daemon nobody asked for). `keel setup sync` runs `keel-copies
ensure` first (from the bare clone; `npm ci` for a CLI plugin's dependencies; a plugin added upstream
since the last fetch waits for an update), so Codex can install a listed plugin. **Sync from Keel's
copy:** with no marketplace folder (no Claude Code clone; keel runs from a copy), `plugin-sync.ts`
reads the bare clone's listing and each plugin's manifest from its copy. **An empty list:** the keel
marketplace is always added where Claude Code lacks it (`keel@keel` is installed for every checkout).

**`keel setup update` with no `claude`:** `keel` mode once a copy exists; `update_dependents` returns
at once; a leftover Claude Code cache root with no `claude` takes `keel` mode (no refusal).

**4. `/keel:setup` to the stash** (Design §5; the review called it premature, since the skill guided
more than `apply` did: answered by the store question, the default-agent question and the "optional"
list above): `plugins/keel/stash/skills/setup`. The fix lines, errors, README and `ensure-setup.sh`
say `keel setup apply` in a terminal. Not the shims' not-found line: changing a shim's text needs a
shim revision raise (later, with the next shim change).

**5. Tests:** `agents.spec.ts` (built-in, absent, `KEEL_APPS`, both twins), `keel-copies.spec.ts`
(`--with`, shared lists, board off), `plugin-sync.spec.ts` (empty list adds the keel marketplace),
and `first-install.spec.ts`: this working tree as the remote, a fake home with no `~/.claude` and
only Codex, `init` from a starter clone → copies of keel and keel-board, the shim resolving to the
copy, a Codex hook through it, the doctor with no Claude Code check and nothing written to
`~/.claude`, a project, `keel setup update` in `keel` mode; and the doctor with only Claude Code. The
upgrade run (step 6) stays.

**Not in step 5:** other marketplaces (5b); the master in Codex, Claude Code user-wide installs
(stage 2); keel-board's daemon started by a Codex hook (not verified it can reach `launchctl`; the
doctor says `keel-board start`); `--stop-shells` in Codex (`session-procs.mjs` finds a session's
shells by `CLAUDE_PID` in their environment, which Codex's commands don't carry: later); the
Linear and Slack token checks still assume a project that uses them (older behaviour).

## Step 5b: copies from other marketplaces

Written 2026-12-22 before building, revised after a Fable review against the code (1 blocker, 7
should-fix, 8 nits; all taken, the first design's "every Mac makes these copies" dropped for the
review's simpler rule). A project's own plugins (today `ks-karmasuite`, and the `ks-suite` bundle,
from the private `karmasuite` marketplace) get Keel's own copy **on a Mac without Claude Code**, so a
Codex-only Mac runs their rules (the profile's prompt files), worktree setup, source commands and daemon jobs.
Not what is Claude Code's form of such a plugin (its hooks, skills, `.mcp.json`, `bin/`; for
`ks-karmasuite` the format/lint hooks, the Neon connections and their guard): its Codex form is that
plugin's own work ("Later"), and the doctor says so. keel 2.32.0, keel-board 0.42.0; no store change.

**1. One source at a time.** Where Claude Code is present, its install serves both apps, as today: no
copy is started, and one from before (Claude Code was added later) loses its `current` once Claude
Code has a live install record of that plugin (the folder stays the usual 14 days). So a copy can
never sit behind Claude Code's install, and `keel setup update` reports one entry per plugin. Without
Claude Code: the keys of `keelPluginsApplied` and `settings.keelPlugins` whose marketplace isn't
`keel`, of each project with a checkout here, and every plugin that has such a copy already. Stage 2
(Claude Code's user-wide installs) decides whether every Mac makes them.

**2. Where a marketplace comes from.** `~/.keel/marketplaces/<mk>.git`, bare, as `keel.git`. Its URL:
the clone's own `origin` (never re-pointed), else the list's `settings.keelMarketplaces.<mk>`: git and
GitHub sources only (`lib/market-source.mjs`, which `marketplaceArg` uses too; nothing starting with
`-`). Two projects naming different repositories: refused, said. The clone's `marketplace.json` must
name itself `<mk>` (Claude Code's own check), else it is removed and refused. A private repository, in
this order: HTTPS with the person's git config; HTTPS with only `gh auth git-credential` (github.com,
`gh` found; the other helpers are left out, so its token is not stored in the Keychain by them); SSH in batch mode. No prompt
of any kind (`GIT_TERMINAL_PROMPT=0`, an askpass that fails). Trust is the shared list's (Design §2).

**3. Names, since they become folders and arguments.** `~/.keel/plugins/<p>/` is per plugin name:
- `keel` and `keel-*`, in any case, are the keel marketplace's: refused from any other;
- `.meta/<version>.json` gains `marketplace` (none = `keel`); a name whose `current`, or whose folder
  of that version, is another marketplace's is refused;
- names match the list's `KEY_RE`, a version is `x.y.z` with an optional `[-+.\w]` tail, a `source` is
  plain segments (none starting with `-` or `.`), and `git archive` gets it after `--`.

**4. `keel-copies --only keel|others`** (default both). For `others` one function decides, for `check`,
`ensure` and `update` alike, so a check never offers what an update won't do (keel-board would rebuild
and restart every hour):
- a plugin with no copy gets one; a newer release only when the copy in use says `"autoUpdate": true`
  or `--with <plugin>` names it (a person asking);
- **held** (`from == to`, with why): it doesn't depend on keel, a refused name or path, not in the
  marketplace, no usable source, or the offered release's `requires` isn't met: checked against
  `KEEL_COPIES_VERSIONS` (what this update run reported), else Keel's copy, else the dev clone;
- `ensure` makes only what has no copy, and fetches a missing clone over the network (nothing else
  could: a Codex-only Mac has no other clone). A failed fetch waits 15 min doubling to 6 h; the attempt
  is written before it starts, since keel-board's daemon kills a sync after 5 min: a run's network calls have 4 min together (`update`
  8). `update` always tries. Only the newest commit of the default branch is fetched;
- `~/.keel/plugins/keel/data/marketplaces.json` keeps the attempts and each held plugin's reason, for
  the doctor and `keel setup sync`.

**5. Lookup.** `keelCopyRoot(name, home, fs, market)` / `kh_copy_root <name> [<market>]`: with a
market, the copy must be that marketplace's. The three `findPluginFolder` twins ask with the key's
marketplace. The name-only lookups (`keel root`, the shims) already take any copy; their text and
the shim revision stay.

**6. When.** `update_dependents` (every mode; never after a Keel update that failed) runs `update
--only others`, then with Claude Code today's update of its installs. `keel setup sync` runs `ensure
--only others` before it reads the lists, whatever way keel itself runs. A Mac updated from 2.31.0,
whose list already counts as applied, gets them in that same update (its sync runs without
`--if-changed`), else at the daemon's next 15-minute pass or hourly check.

**7. `keel setup sync` without Claude Code** still applies a list whose other-marketplace plugin has no
copy (one unreachable repository must not keep keel-linear and the rest off), with a note saying why.
`masterPluginsOf` reads the copy. **Worktree setup is never skipped quietly:** a plugin the applied
list names whose folder isn't found makes `ksp_event_script` stop, as one switched on in the
project's own settings does.

**8. `keel project plugins add <p>@<mk> --from <git URL or owner/repo>`** for a marketplace the list
doesn't name yet: `--from`, else Claude Code's source, else another project's here, else Keel's own
clone's origin.

**9. Doctor, without Claude Code.** `plugins:other:<id>`: per plugin its copy's version, or why there is
none (fix: `gh auth login`, then `keel setup copies update --only others`). A copy that holds
parts only Claude Code runs (`hooks/hooks.json`, `.mcp.json`, `skills/`, and no Codex manifest) keeps it a
warning that names them.

**Tests:** `keel-copies.spec.ts` (a second local repository: first copy, `autoUpdate`, `requires`,
names, paths, a wrong marketplace name, back-off, check and update agreeing, Claude Code taking over),
`market-source`, `keel-home.spec.ts` (the market argument, both twins), `plugin-jobs`, `project-sh.spec.ts`,
`plugin-list-edit.spec.ts` (`--from`), and `first-install.spec.ts`, Codex only: list → sync → copy → its
worktree setup found, update to a newer release, the doctor.

**Not in 5b:** `ks-master` and other `masterPlugins` (the master is Claude Code's until stage 2);
legacy profiles found through Claude Code's marketplaces; removing a copy no list names any more.

## Later

Codex transcripts and backup on the board; Codex notices; `ks-karmasuite`'s Codex
form (its skills, format/lint hooks, Neon guard) — KarmaSuite's own repo.

## Not verified

Whether Codex hooks run inside its sandbox (decides if `keel hook event` can call `launchctl`);
whether the daemon's `git fetch` of a private marketplace works over SSH or must use HTTPS.

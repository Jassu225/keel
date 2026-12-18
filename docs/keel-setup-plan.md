# One `keel setup`

Proposed 2026-12-18 (user's direction); revised the same day after a Fable review and the user's
answers. Not built; to be built after the keel-messaging try.

## Why

Setup is a set of subcommands today (`keel setup apply`, `doctor`, `codex`, `claude-settings`,
`statusline`, `remote-control`, `memory`, `update`…): a person has to know which to run, and
Codex follows a fixed list of plugins. `keel setup` should explain itself and do the whole setup
in one go.

## Decisions (user, 2026-12-18)

- **Nothing new is stored.** Each app keeps its plugins in its own places: Claude Code's
  per-project switches (`enabledPlugins` in the project's settings, `installed_plugins.json`) are
  the record; Codex's per-worktree `.codex/config.toml` is written from them, as today. No list in
  the shared profile or the store.
- **One choice per project, both apps in sync.** No per-app tick: the same project behaves the
  same in both apps. Setup writes Codex's side from Claude Code's, and the doctor flags any place
  they differ. `--app claude|codex` only limits which app's files a run touches.
- **Installs:** the agent (in `/keel:setup`) runs the real commands itself, each through Claude
  Code's permission prompt like any command; where it can't (no access, refused), it hands the
  person the commands one at a time.
- **`ks-suite` stays** (it carries KarmaSuite's own parts: Neon MCPs and the rest). Setup leaves
  non-Keel parts alone; installing those in Codex is the person's. While the bundle is installed,
  Claude Code puts back any plugin it lists, so in KarmaSuite the bundle's list is the choice.
- **Order:** release, the keel-messaging try, then this.

## What `keel setup` does

1. **Look, change nothing:** the projects on this Mac; the apps here; the Keel plugins (the keel
   marketplace's, v1) and which apps each supports (a Claude manifest; a Codex one: the root
   `plugin.json`); what is installed and on per project; everything `keel setup doctor` checks
   today. Not instant: the Codex part asks `codex app-server` (up to 20 s).
2. **Ask only what is open:** which plugins per project (a plugin the profile's `sources` names
   is shown as required, not as a tick; keel-master and `masterPlugins` are never offered); the
   optional features (status line, Remote Control, Plannotator, shared memory).
3. **Show every change,** then one yes. The plan is computed from the chosen set, not from what
   is installed now; `--plan --json` returns an id and the apply refuses when the plan changed
   since (like `keel project`'s exit 3 "stale").
4. **Apply,** holding `update.lock` (the daemon's hourly `keel setup update` takes it too), then
   run the doctor once.
5. **Say what is left:** an ordered list of what is the person's (below) and "run `keel setup`
   again". A new Mac takes two passes.

**No rollback.** Shared files (`~/.claude/settings.json`, `installed_plugins.json`) are written
by open sessions and the daemon too, so restoring a copy would lose their writes; much of setup
isn't files (Homebrew, launchd, Keychain, Codex marketplace). Instead every step checks before it
acts, the run stops at the first failure and says what is done and what is left, and a second run
finishes.

**The person's part, never done for them:** the first `keel setup claude-settings --self` with
the sandbox on; `keel project add`; tokens (`keel config secret`); the Firestore key and
`store-switch`; Codex's `/hooks` approval and folder trust; Homebrew and Plannotator's installer;
`/reload-plugins` after new plugins. Before `keel` exists (a new Mac): the marketplace add and
the keel install.

## Codex

Part of the same run: its plugins (the chosen ones with a Codex manifest, installed off for the
user; Codex's set is the union over this Mac's projects, since Codex installs per user and
switches per worktree), hooks entries, command rules (`keel.rules`; `keel-messaging.rules` only
where keel-messaging is on in a project on this Mac: today's gate, "installed for Claude Code",
becomes that). The status line needs nothing: `keel-codex` passes it with `-c`. Claude Code is
required; a Mac with Codex alone is not supported.

## The command and the skill do the same

One engine, in the command: `/keel:setup` runs `keel setup --plan --json` (look only), asks in the
chat, then applies the answers (passed as JSON, not flags: several projects). What it can't run
it hands to the person, one command at a time. Exit 2 stays "usage error" only (keel-board reads
it as "an older keel"), and the skill falls back to `doctor --json` when `--plan` exits 2 (an
older command than the skill).

## Kept working

- `keel setup codex` as an alias (printed as a fix by the doctor, READMEs, keel-messaging);
  `codex-setup.mjs` and its verbs (called by `keel-codex`, `keel-hook`, `lib/agents.mjs`,
  `lib/worktree.ts`, an older running update by path).
- Plain `keel setup` without a terminal: the doctor and the plan, with the doctor's exit code.
- The subcommands, for scripts, the doctor's fixes and keel-board's daemon; `keel setup` calls
  them.

## Scope of v1

Per project: the plugin table, the profile check, the Codex sync. Per Mac, as today: mode,
sandbox, status line, the installed copy, Remote Control (these read `KEEL_PROJECT_ROOT_PATH`;
making them per project is its own step). Only the keel marketplace (`@keel` is fixed in
`codex-setup.mjs`; a "Keel plugin" is one in that marketplace).

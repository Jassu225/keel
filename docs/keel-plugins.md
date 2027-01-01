# Writing a plugin that plugs into Keel

Any Claude Code plugin can extend Keel. It needs no change to Keel itself and
can live in any marketplace. Put a `keel-plugin.json` at the plugin's root. Keel
reads it in every project where the plugin is **switched on**: the project's
shared plugin list names it (`keel project plugins add <plugin>@<marketplace>`,
`--from <repo>` for a new marketplace) and this Mac has applied the list
(`keel setup sync`, which keel-board's daemon runs by itself). Your plugin must
depend on `keel` to be on a list. A plugin switched on only in Claude Code's own
settings loads there, but Keel doesn't read its `keel-plugin.json`.

A plugin can give Keel these things:

| Key | What it does | Who runs it |
|---|---|---|
| `events` | scripts run at a Keel event (today: a new worktree) | keel (`create-worktree`) |
| `commands` | scripts a project's profile may name (a source's `start`) | keel (`keel start`) |
| `apps` | the apps the plugin is for; left out: every app. Without `claude` in it, Keel neither installs it in Claude Code nor switches it on there, and the board's table says "not needed" (keel-tasks: `["codex"]`). To leave Codex out, give the plugin no Codex form | keel (`keel setup sync`) |
| `masterPlugins` | master-only plugins a profile may load into the project's master session | keel (`keel master start`) |
| `jobs` | background jobs | keel-board's daemon |
| `data` | its own records in the board's shared store | keel-board (`keel board data`, the daemon) |
| `board` | its own pages on the board | keel-board's board |
| `userHooks` | the entries it needs in the person's own hooks file of an app (see "Hooks that keep their approval") | keel (before a Codex session starts, `keel doctor`, the board's Plugins table) |
| `sandbox` | the folders of its own its commands write, for a Codex permission profile (see "Sandbox folders") | keel (`keel setup codex`, its doctor) |

And two keys about its own updates:

| Key | What it does | Who reads it |
|---|---|---|
| `autoUpdate` | `true`: `keel update` (and keel-board's hourly self-update) updates this plugin too, after the Keel plugins | keel (`keel update`) |
| `requires` | `{ "<plugin>": ">=x.y.z" }`: the versions of other plugins (usually Keel's) this release needs | keel (`keel update`), keel-board's daemon |

Its ordinary Claude parts (hooks, skills, commands, agents, MCP servers) stay as
they are. Claude Code loads those, not Keel.

Design and reasons: `docs/project-layers.md`. Exact shapes:
`docs/project-layers-contract.md`.

## A full example

```text
my-plugin/
├── .claude-plugin/plugin.json
├── keel-plugin.json
├── rules/my-project.md          # a prompt file a profile can name
└── scripts/
    ├── worktree-before.sh
    ├── worktree-after.sh
    ├── start-item.sh
    └── nightly-sync.sh
```

```jsonc
// keel-plugin.json
{
  "autoUpdate": true,                           // keel update keeps it at its newest release
  "requires": { "keel-board": ">=0.26.0" },      // ...but never ahead of the keel-board it needs
  "events": {
    "worktree-setup": {
      "before": "scripts/worktree-before.sh",   // in the main checkout, before the worktree is made
      "after":  "scripts/worktree-after.sh"     // in the new worktree, after the profile's copies
    }
  },
  "commands": {
    "start-item": "scripts/start-item.sh"       // a profile names it as "my-plugin:start-item"
  },
  "apps": ["codex"],                            // only for an app that lacks something; leave it out otherwise
  "masterPlugins": ["my-master"],               // a profile's master.plugins may then load "my-master"
  "jobs": [
    {
      "name": "nightly-sync",
      "enabled": true,
      "run": "scripts/nightly-sync.sh",
      "on": { "every": "30m", "start": true, "wake": true },
      "lock": "sync",
      "timeout": "5m",
      "retry": "2m"
    },
    {
      "name": "deliver",
      "enabled": true,
      "run": "scripts/deliver.mjs",
      "on": { "record": "notes" }               // a record of its "notes" for this Mac arrived
    }
  ],
  "userHooks": { "codex": [{ "event": "PreToolUse", "command": "…", "setup": "…" }] },  // entries it needs in ~/.codex/hooks.json
  "sandbox": { "write": ["data/cache"] },       // folders of its own its commands write: offered to a Codex permission profile
  "data": { "collections": ["notes"] },          // records in the shared store: my-plugin/notes
  "board": {
    "pages": [{ "id": "notes", "title": "Notes", "entry": "board/notes.tsx" }]
  }
}
```

## Sandbox folders: `sandbox.write`

A person's Codex permission profile (`default_permissions`, `[permissions.<name>]`) with a deny
entry keeps every command inside the sandbox, the ones a rule allows too, so it can't write outside
the worktree. A plugin whose commands write files of their own, run from a session, lists those
folders:

```jsonc
"sandbox": { "write": ["data/waits"] }
```

- **Only its own Keel folder:** `data/<folder…>` or `config/<folder…>`, inside
  `~/.keel/plugins/<plugin>/` (`keel-home`'s `pluginDir`); no `..`, no absolute path. Anything else is
  left out, and the doctor says which plugin named it.
- **Who reads it:** `keel setup codex`, for every plugin switched on in a listed project: it makes each folder
  when missing and offers it as a `write` entry in a question of its own (`--sandbox` answers it). It
  writes only on a yes, only into a plain profile, only the keys that are missing, and never from
  `keel update` (keel-board's daemon runs that unattended). `keel doctor` shows a `codex:sandbox`
  line. Claude Code needs none of this (Keel's commands are excluded from its sandbox), nor does a
  daemon job, which runs outside any sandbox.
- **Declared so far:** `data/waits` (keel-messaging: `send --wait-reply`'s reminders).
- **`sandbox.hosts` is retired** (keel 2.49.0) and ignored: which hosts a sandboxed command reaches is
  the person's own setting.

## Rules for every script

- **Paths** are relative to the plugin's folder, with no `..`. The real path must
  stay inside the plugin (no symlink leading out), and the file must be
  executable. A script that breaks these rules is refused, with the reason.
- **Input** is one JSON object on stdin, never command-line arguments, which
  have a length limit and show in `ps`. Read it with `jq`.
- **`KEEL_PLUGIN_ROOT`** is set to the plugin's folder.
- **No secrets are handed over.** A script that needs a token reads it itself
  (`keel config`). Jobs never get the store's keys.
- **Any language** works: a script is any executable.

## Events: `events.worktree-setup`

Runs for every new worktree of a project whose profile is the new shape
(`keelProfile` in `projects.json`).

| Phase | Runs in | When |
|---|---|---|
| `before` | the main checkout | before `git worktree add` |
| `after` | the new worktree | after the profile's `worktree.copy` files are copied in |

How the scripts run:
- **Several plugins:** each plugin's script runs in turn, in plugin-name order.
- **Failure:** the first non-zero exit stops the worktree.
- **Input:** stdin is the project config. That's the effective profile, merged
  with the project's shared `settings`, then this Mac's `plugins.*` overrides,
  plus `id`, `name` and `root`.
- **Output:** stdout goes to stderr, because `create-worktree` keeps its own
  stdout for the worktree path.

A plugin on the project's list but missing on this Mac stops the worktree. So
does a list this Mac has not applied yet (`keel setup sync`).

## Commands: `commands`

A profile can never hold a command line. It names an entry a plugin declares,
as `<plugin>:<name>`. Today only a source's `start` does:

```jsonc
"sources": [{ "name": "jira", "can": ["start", "context"], "recognises": "^PRJ-[0-9]+$", "start": "my-plugin:start-item" }]
```

`keel start PRJ-12` then runs `scripts/start-item.sh PRJ-12`, with no shell in
between. Keel declares its own commands the same way (`keel:start-ticket`,
`keel:start`).

## Prompt files

These need no declaring. A profile names any `.md` file inside a plugin that is
switched on in the project, as `<plugin>:<path>`:

- `rules: ["my-plugin:rules/my-project.md"]` is loaded in every session in the
  project.
- `master.rules: ["my-plugin:rules/master.md"]` is loaded in the master session
  only.

Put a source's instructions for the agent (which CLI or MCP server, and how) in
one of these files. A source itself keeps only its `name` and what it `can` do.

## Updates: `autoUpdate` and `requires`

Claude Code updates a plugin only when someone runs `claude plugin update` (or
its marketplace auto-update catches it). Keel's own plugins are kept current
by `keel update`, which keel-board's daemon runs by itself when a release
is out. A plugin that sets `"autoUpdate": true` rides along:

- **Who counts.** A plugin that is switched on in a project on the list
  (`keel project list`), has an install record (`claude plugin install`), and
  whose **installed** copy says `"autoUpdate": true`. So the release that first
  sets it is installed by hand, once, on each Mac. A plugin from a directory
  marketplace is read in place and has nothing to update.
- **When.** Every `keel update`, after the Keel plugins, and only when
  their update went through. `keel update --check` reports a newer release
  too, so each Mac's keel-board daemon finds it within the hour and runs the
  update. Its marketplace is refreshed, and every install record (the
  checkout's and each worktree's) is updated like a Keel plugin's. keel-board is
  not restarted for it: the daemon picks up a plugin's new jobs within a minute.
- **`requires`.** Read from the copy the marketplace **offers**, before it is
  installed. Each entry is `">=x.y.z"` (nothing else is understood). When a
  named plugin is older than that, or missing, even counting what this same run
  installs, the release is **held back**: one log line says why, and the check
  does not call it available. Name the Keel plugin your jobs or scripts depend
  on, so a Mac never runs your new jobs on a keel-board that can't run them.
  The board is part of keel: a `keel-board` requirement is still answered, by
  the board's version, which is keel's.
- **The daemon checks it too.** A copy installed some other way (by hand, by
  Claude's auto-update) whose `requires` is not met runs no jobs: each enabled
  job is **held back**, shown as not armed on the Processes page and on the
  Errors page, until the named plugin is updated. For `keel-board` the version
  that counts is the daemon's running code.
- Off: leave `autoUpdate` out or set it `false`. There is no per-Mac switch.
- **On a Mac without Claude Code** there is no install record. Keel makes its own
  copy of each plugin a project's shared list names (`keel project plugins add
  my-plugin@my-market --from owner/repo`) from the marketplace's repository, the
  first one without `autoUpdate`; after that the same two rules hold. The plugin
  must depend on `keel`, be a folder of its marketplace's repository (a plain
  path), have an `x.y.z` version, and not be named `keel` or `keel-…`; `git` or `gh`
  there must be able to read a private repository. Keel runs its prompt files,
  `commands`, `events` and `jobs`. Its hooks, skills and MCP servers run there
  only when it has a Codex form (next section): `keel doctor` names them otherwise.

## Programs with their own installer: `external`

A project's shared list takes plugins from GitHub, never a script: it goes to every
Mac, and whoever can write to it must not be able to run a command there. For a
program that is installed with a script, write a plugin that builds on Keel and
declares it. Keel's own `keel-plugin.json` declares Plannotator this way:

```json
{ "external": { "plannotator": {
  "title": "Plannotator",
  "does": "run its own installer (plannotator.ai) where something is missing, turn its Inbox on …",
  "script": "scripts/external/plannotator.sh"
} } }
```

`does` is what a yes covers: Keel asks "<title>: <does>, and keep it updated?".
The script (executable, a path inside the plugin) is called with one word:

| Word | What it does |
|---|---|
| `status` | Prints `version=` (empty: not installed), and `claude=` and `codex=` for the apps here: `ok`, `off` (`enable` puts it right) or `missing` (only `install` does; words after it say what is missing: `missing its Inbox is off`). Changes nothing |
| `install` | Does what is missing: the program's own installer (the command in its README), its set-up in every app here, then what `enable` does. It is run again after a failure, so it skips what is there |
| `enable` | Switches on, in every project here, what is installed. It must install nothing: Keel runs it without asking |
| `update` | Brings it to its newest version |

`KEEL_APPS` holds the apps on this Mac (`claude codex`), `KEEL_PROJECTS` the main
checkouts it is for, one per line: every project for Keel's own, else those where your
plugin is on. Exit 0 when it went through; otherwise the last lines it printed are what
the Plugins table shows. `plugins/keel/scripts/external/plannotator.sh` is the example.

`install` and `update` run only after the person's yes, asked once per Mac (`keel setup
external install <id>`), also where the program was there before Keel. After it,
`keel setup sync` runs `install` while something is missing (after three failures once a
day) and `update` once a day (`keel setup external update`: now), unless `keel setup external
updates <id> off`. `enable`
needs no yes.

## In Codex too: `.codex-plugin/plugin.json`

A plugin with a Codex form is installed in Codex on every Mac that has it, off for the
person and on in the worktrees of the projects that list it. Codex loads the plugin
whole; Keel runs none of its hooks and writes none of its connections.

```jsonc
// .codex-plugin/plugin.json, beside .claude-plugin/plugin.json
{
  "name": "my-plugin",
  "version": "1.2.0",              // the same as in .claude-plugin/plugin.json
  "description": "…",
  "skills": "./skills/",
  "hooks": "./hooks/hooks.json",
  "mcpServers": "./.mcp.json"
}
```

What Codex 0.179.0 does with it (measured):

- **No `plugin.json` at the plugin's root:** it would win, and Codex then loads none of the
  plugin's MCP servers.
- **The marketplace** needs no file of its own for Codex: `.claude-plugin/marketplace.json` is read.
- **Hooks have to be approved** by the person (`/hooks`), and again after any change to the
  plugin, a skill's text or the version alone included. Codex skips the others without a word.
  Keel therefore starts no Codex session where such a plugin's hooks aren't approved or
  aren't loaded. So a plugin released often asks for approval often; the next section has the way out.
- **A guard needs `"onFailure": "block"`** on its hook entry (Claude Code knows it too):
  without it a hook that crashes or times out lets the call through. An unknown value there
  makes Codex drop the whole hooks file. A hook can deny or block, not ask.
- **An update waits** while a Codex session Keel started has the plugin on: Codex deletes the old
  version's folder, and the open session's hooks would point at nothing. `keel setup sync` brings
  it in later (keel-board's daemon runs it every 15 minutes).
- **`bin/`:** Codex doesn't put it on PATH. Keel does, at the start of a session.
- **MCP tools** are named `mcp__<server>__<tool>`, without the plugin's name, `-` as `_`.

### Hooks that keep their approval: `userHooks`

An entry in the person's own `~/.codex/hooks.json` is approved by its text and its place in the file, not by
what it runs. So a plugin can have one fixed entry there, calling a small launcher of its own that finds the
plugin's current folder (`keel root <plugin>`) and runs the hook. The person approves it once, and releases
don't ask again. **What that gives up:** changed hook code then runs without Codex asking.

```jsonc
// keel-plugin.json (keel 2.61.0)
"userHooks": {
  "codex": [{
    "event": "PreToolUse",
    "command": "\"$HOME/.local/bin/my-hook\" guard",                        // as it stands in hooks.json
    "setup": "run `! my-plugin-hooks install`, then approve it in Codex's /hooks"  // what the person is told when it is missing
  }]
}
```

- **Keel only checks.** Where the plugin is on, no Codex session starts while an entry is missing, not approved or
  switched off, or while this part of the file can't be read. Putting the entry there is the plugin's own command, run by the person.
- **The plugin's side:** `"hooks": {}` in `.codex-plugin/plugin.json` (left out, Codex loads `hooks/hooks.json` and asks at
  each release). Append the entry at the end: one put before another takes that one's approval. `"onFailure": "block"` for a
  guard. The launcher runs in every folder, so it leaves at once where the plugin is off, and refuses where the plugin is on but can't be found.
- **An older Keel doesn't know this key** and would start a session without the check: add `"requires": { "keel": ">=2.61.0" }`.

## Master-only plugins: `masterPlugins`

A profile's `master.plugins` loads a plugin into the project's master session
only, never anywhere else. The profile can come from the store, so keel loads a
name only if a plugin switched on in the project lists it in `masterPlugins`.

In Claude Code the master loads the whole plugin. In Codex it gets the plugin's
skills only: keel tells it each one's name, description and file at the start, so
its hooks and MCP servers don't run there. For a Mac without Claude Code the plugin
must depend on keel, be in the same marketplace as the plugin that declares it, and
have `"autoUpdate": true` in its own `keel-plugin.json` to get newer releases.

## Jobs: `jobs`

The daemon runs them on each Mac, for each project the plugin is switched on in.

| Field | Meaning |
|---|---|
| `name` | unique within the plugin. The job's id is `<plugin>/<name>`, so two plugins can both have a `sync` job. |
| `enabled` | the only switch. A missing value counts as `false`. To change it, release the plugin. |
| `run` | the script |
| `on` | triggers (below); the job runs on any of them |
| `lock` | jobs of this plugin with the same lock never run at once (locks don't cross plugins) |
| `timeout` | default `5m`; the script's whole process group is killed after it |
| `retry` | after a failure, ask again this much later |

Durations are strings: `"30s"`, `"5m"`, `"2h"`.

### Triggers

| Trigger | Form | Fires when |
|---|---|---|
| `every` | `"30m"` | the time has passed. It runs on the daemon's 15 s clock, so it must be at least 15 s and a multiple of it. |
| `watch` | `{ "paths": [...], "ignore": [...], "quiet": "2m" }` | files under the paths changed, then nothing changed for `quiet` (default `30s`) |
| `peer` | `"other-job"` or `"other-plugin/job"` | that job on another Mac published a new signal. Runs are at least 60 s apart, and a job can't name itself. |
| `start` | `true` | once per daemon start |
| `wake` | `true` | the Mac fully woke from sleep |
| `record` | `"<collection>"` (one of its own `data.collections`) | a record of that collection addressed to this Mac (`device` is this Mac's id) was added; within seconds, from the daemon's live listener. The new records come on stdin as `records` |
| Run now | (always) | someone pressed Run now on the board's Processes page (enabled jobs only) |

A `watch` path may hold `{dotted.key}` placeholders, filled from the project
config. For example, `{plugins.my-plugin.folder}` is filled from the project's
settings. `~/`, `$HOME/` and `${HOME}/` work, and a relative path starts at the
project's root.

Nothing runs while the Mac sleeps.

### What the script gets on stdin

```json
{
  "job": "nightly-sync",
  "plugin": "my-plugin",
  "pluginRoot": "/…/my-plugin",
  "trigger": "every",
  "changedPaths": [],
  "peerSignal": null,
  "project": { "id": "…", "name": "…", "root": "/…", "config": { "…": "the merged project config" } },
  "device": { "id": "…", "label": "A", "isMaster": false },
  "stateDir": "<keel-board data>/jobs/my-plugin/nightly-sync/<project id>",
  "lastOk": "2026-12-14T05:20:51Z",
  "failures": 0,
  "records": []
}
```

`records` is filled only for the `record` trigger: the records added for this Mac
since the job last saw that collection, oldest first, each as `keel board data get`
prints it. A record is handed over once per Mac; the job marks what it did with
`keel board data update`.

`stateDir` is the job's own folder for anything it keeps between runs.

### What the script gives back

- **Exit code:** 0 is ok; anything else is a failure. The third failure in a
  row goes on the board's Errors page as `job:<plugin>/<name>:<project>`, and a
  success clears it.
- **Last line of stdout (optional):** `{"summary": "…", "signal": "…"}`.
  - The summary shows on the Processes page.
  - A signal is published for this Mac, and wakes `peer` jobs on the other
    Macs. Use it for "I changed something, come and get it", such as a commit
    id after a push.
- **On failure:** the end of stderr is the problem text.

## Data: `data`

A plugin keeps records in the board's shared store, the one every Mac of the board
reads (a shared Firestore, or a Mac's own store). The store's key stays with
keel-board: a plugin never opens the store itself, it runs `keel board data`.

```jsonc
"data": { "collections": ["notes"] }    // names: lowercase letters, digits, hyphens
```

A record is JSON with these fields, the rest of it the plugin's own (`data`):

| Field | Meaning |
|---|---|
| `uid` | its id, given by keel-board |
| `plugin`, `collection` | whose it is |
| `projectId` | the project it belongs to |
| `device` | optional: the Mac it is for (a device id, `keel board device-id`). The `record` trigger and `--device` filter on it |
| `data` | the plugin's own JSON object (up to 900,000 bytes as JSON) |
| `createdAt`, `updatedAt`, `createdBy` | set by keel-board (`createdBy`: the Mac that added it) |

```bash
keel board data add my-plugin/notes --project <id> [--device <id>] < data.json   # prints the record
keel board data update my-plugin/notes <uid> < patch.json    # merges into data, never replaces
keel board data get my-plugin/notes <uid>
keel board data list my-plugin/notes [--project <id>] [--device <id>] [--since <iso>] [--limit <n>]
```

All print JSON. A plugin may only name its own collections, and only while it is
switched on in the project. Offline, `add` and `update` wait in the daemon's outbox
like the board's own writes. Records are not removed yet (store-wide TTLs are in the
backlog). Add only fields: older copies of your plugin on other Macs read the same
records.

## Board pages: `board`

A plugin can add pages to the board. Each gets a tab, shown only for projects where
the plugin is switched on. The board takes that from its own Mac: each daemon writes
the plugins its settings files switch on in every project it follows to its device
record (`devices/<id>.projectPlugins`, `{ <projectId>: [names] }`, written when the map
changes), and the board reads its own device's entry. Other tools read the same map,
with every device's sessions, from `keel board devices --json --cache` (the daemon's
local cache, never the store).

```jsonc
"board": {
  "pages": [{ "id": "notes", "title": "Notes", "entry": "board/notes.tsx" }]
}
```

- **The page** is a React client component, the file's default export, given
  `{ projectId, plugin }`. It may import `react`, `@keel-board/sdk` and its own files in
  the same folder, nothing else: it is compiled with the board.
- **`@keel-board/sdk`** gives the page what the board's own pages use:
  - `usePluginRecords(collection, { projectId, device? })`: the plugin's records, live,
    newest first;
  - the board's look: `PageShell`, `EmptyState`, `Badge`, `TimeAgo`;
  - `useProjects()`, `useDevices()`: names for ids.
  Read-only: a page shows records, it doesn't write them.
- **Where it shows:** `/p/<plugin>/<id>`, with a tab after the board's own.
- **Building:** keel-board copies every switched-on plugin's pages into the board and
  rebuilds it when one changes (`keel board open`, an update). A page that doesn't
  compile is left out, with the error on the board's Errors page; the rest of the board
  still builds.
- Set `requires` to the keel-board you wrote the page for (`>=0.35.0`): the SDK grows,
  and an older board doesn't have the newer parts.

## Where a plugin keeps its files

In its own folder under `~/.keel`, nobody else's: `~/.keel/plugins/<plugin>/config/`
for settings a person may edit, `~/.keel/plugins/<plugin>/data/` for everything it
writes. Nothing creates them for you (`mkdir -p`). Not in Claude Code's folder, and
not in the plugin's own: an update replaces that one.

## Values a plugin reads

- **Shared:** a plugin's own settings live in the project's shared settings,
  under `settings.plugins.<plugin>`. They're the same on every Mac. Set them by
  hand in `projects.json`; the daemon shares them.
- **One Mac:** that Mac overrides a value with
  `keel project override set plugins.<plugin>.<key> <value>`, or on the board.
- **Keel never reads them:** they reach your scripts in the project config.
- **Values only:** never put a command or prompt text there. Commands are
  `commands` entries; text is a prompt file.

## Trying it

1. Switch the plugin on in a project, and add it to the project's profile where
   it's needed: a rules file, a source's `start`, `master.plugins`. Edit on the
   board (Settings → Project settings), with `keel project profile set`, or by
   hand.
2. `keel project profile check` resolves every reference and lists what's wrong.
3. Events: create a worktree (`keel start "try it" --no-launch`) and watch its
   output.
4. Jobs: the Processes page lists them with their last run, summary and
   failures; press Run now. The daemon log
   (`<keel-board data>/daemon.log`) has the details.
5. keel-board picks up a new or updated plugin on its own: a change to Claude
   Code's installed plugins triggers a sync on the next 15 s tick.

KarmaSuite's own plugin (`ks-karmasuite`, in its own repo) is a complete
example: worktree setup, source rules files, `masterPlugins`, and two memory
jobs.

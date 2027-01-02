# The app registry: every place that lists or branches on apps

There is no single registry. The apps are named in about 130 code files (2027-01-01, keel 2.59.1), plus 60 test files. Some hold a list to add an entry to; most branch on `codex` and need a third case, or a decision that the new app takes one of the two paths. Miss one and the failure is quiet: a card without a logo, a guard that doesn't guard, a message that advises an app that isn't there.

**Rebuild this list before you start; don't trust it.** Files move. Run from the repo root:

```bash
# 1. Lists of apps (add an entry)
git grep -n -E "'claude' *\| *'codex'|\['claude', *'codex'\]|\"claude\", *\"codex\"|claude\|codex|codex\|claude" -- plugins ':!*.spec.ts' ':!*.test.*' ':!*.md'
# 2. Every file that knows about Codex (add a case, or decide)
git grep -l -i codex -- plugins ':!*.spec.ts' ':!*.test.*' ':!*.md' ':!*package-lock.json' ':!plugins/keel/stash/*'
# 3. Branches by environment marker
git grep -n -E "KEEL_APP\b|CODEX_THREAD_ID|CODEX_HOME|CLAUDE_CODE_SESSION_ID|CLAUDE_PID|CLAUDECODE" -- plugins ':!*.md' ':!*.spec.ts' ':!*.test.*'
# 4. Two-way switches: "not codex" means Claude Code (a third app would take that branch without an error)
git grep -n -E "[!=]==? *'codex'|'codex' *\?|[!=]= *codex *\]|== *\"codex\"|:-claude\}|\?\? *'claude'|\|\| *'claude'" -- plugins ':!*.spec.ts' ':!*.test.*' ':!*.md'
# 5. Code that assumes the first app: a process or path test, a message that names an app
git grep -n -E "\*claude\*|/claude\b|\.claude/|--app claude|Claude Code" -- plugins ':!*.md' ':!*.spec.ts' ':!*.test.*'
# 6. Tests that pin any of it
git grep -l -i codex -- 'plugins/*.spec.ts' 'plugins/*.test.*'
```

Keep the output of 2 and 4 as a checklist in the plan: each file gets "entry added", "case added", "same as Codex", "same as Claude Code" or "not for this app", with one line of why. When the app ships, run the greps again with the new app's id: every file in the Codex list that is not in the new list is explained.

Grep 5 is the one nobody ran for Codex. It would have found, early: five places that decided whether the master was alive by looking for `claude` in a process's command, and six refusals that told a person on a Mac with only Codex to use `--app claude`. Also ask the opposite question of the existing code: **what would it harm in the new app?** (A restart that kills by pid, a restore that puts every file into Claude Code's folder, a cleanup that removes what it doesn't know.)

## 1. Lists: add the app

| File | What |
|---|---|
| `plugins/keel/scripts/lib/agents.mjs` | `AGENTS` (id and name). The lock and the "not on this Mac" note follow from it; the built-in choice does not ("Logic that counts apps", below) |
| `plugins/keel/scripts/lib/apps.mjs` | `APP_BINS` (the command), `OVERRIDE` (`KEEL_<APP>_BIN`), `extraDirs` (where its installer puts it), the `KEEL_APPS` values |
| `plugins/keel/scripts/lib/apps.sh` | The same for shell: the `case` and the loop over ids |
| `plugins/keel/scripts/schemas/v1/*.schema.json`, `v2/*.schema.json` | `"enum": ["claude", "codex"]` for a ticket's `app` and for each session's `app` |
| `plugins/keel/board/web/lib/agents.ts` | `AGENTS` with `binary`, for the board's pickers |
| `plugins/keel/board/web/components/icons.tsx` | `AGENT_LOGOS`: the app's logo, in its own colour |
| `plugins/keel/board/src/lib/device-commands.ts` | `APPS`, checked for `start-ticket … --app` |
| `plugins/keel/board/src/lib/db/types.ts` | `PeerApp` |
| `plugins/keel/board/web/lib/types.ts`, `web/lib/pluginStatus.ts` (`AppId`, `APP_NAME`, a hard-coded pair), `web/lib/cardDetails.ts` (`RESUME_ARGS`), `web/lib/projects.ts`, `web/app/api/settings/route.ts` (`masterApp`), `web/app/settings/page.tsx` | The board's types, names, the command to continue a session, the pickers for the default app and the master's app |
| `plugins/keel-messaging/board/threads.ts` (`App`), `board/messages.tsx`, `scripts/lib/routes.mjs` (`appOf`, `appName`) | Messaging's view of apps. `appOf` today says "codex, else claude": a third app needs a real list |
| `plugins/keel/scripts/lib/plugin-status.ts`, `lib/plugin-sync-plan.ts` (`Action`'s `app`, `CodexState`, `forClaude`), `scripts/plugin-sync.ts`, `lib/apps/` | The shared plugin list applied per app. Add `lib/apps/<app>.ts` with the `AppAdapter` verbs (`types.ts`) |
| `plugins/keel/scripts/lib/external.ts`, `scripts/external-plugins.ts`, `scripts/external/plannotator.sh` | Programs with their own installer (Plannotator), per app |
| `plugins/keel/scripts/keel-setup` | `apply` per app present, the default-agent question (it accepts only the ids it names), the doctor's per-app checks, `update`'s per-app part, and the `codex` subcommand as the model for `keel setup <app>` |
| Usage texts: `plugins/keel/scripts/keel`, `claude-keel`, `claude-keel-cloud`, `claude-keel-master`, `keel-start-ticket.ts`, `lib/auto-ready.mjs`, `plugins/keel/board/src/device-cli.ts` | `--app codex\|claude` in help and errors |

**`"apps"` in `keel-plugin.json` works one way today.** It is read only to keep a plugin out of Claude Code (`forClaude` in `lib/plugin-sync-plan.ts`). `["claude"]` would not keep a plugin out of Codex, and a third app is not asked at all. Make it a real filter per app as part of adding the app; an older Keel ignores the field.

## 2. Branches: add a case or decide

| Area | Files |
|---|---|
| Launch and restart | `plugins/keel/scripts/claude-keel`, `claude-keel-start`, `claude-keel-cloud`, `claude-keel-master`, `claude-keel-restart`, `keel-claude`, `keel-codex`, `lib/worktree.ts`, `lib/terminal.sh`, `lib/session-env.sh`, `session-procs.mjs`, `lib/codex.sh`, `keel` (`session id`, `codex-statusline`) |
| Hooks | `plugins/keel/scripts/keel-hook`, `time-log.sh` (`KEEL_APP`), `ensure-setup.sh`, `phase-guard.ts`, `auto-nudge.ts`, `plugins/keel/hooks/auto/nudge.ts`, `hooks/run.sh`, `lib/gitlink-guard.sh`, `lib/state-check.sh` |
| Setup | `plugins/keel/scripts/codex-setup.mjs` (the whole of Codex's setup: the model for `<app>-setup.mjs`), `keel-copies.mjs`, `lib/auto-ready.mjs`, `lib/setup-done.ts`, `lib/optional-plugins.ts`, `lib/plugin-list.mjs`, `keel-project.ts`, `keel-start.ts`, `init` |
| Guards keyed on an app's marker | `plugins/keel/scripts/lib/write-guard.ts` and each CLI plugin's `scripts/lib/keel.ts` (keel-linear, keel-slack, keel-grain). **A new app is unguarded until its marker is added** |
| Master | `plugins/keel/scripts/codex-master.mjs`, `lib/master-live.mjs` and its two copies in `plugins/keel/board/src/lib/` and `board/web/lib/`, `plugins/keel/board/src/lib/master-codex.ts`, `master.ts`, `plugins/keel-master/hooks/master.ts` |
| Board daemon | `plugins/keel/board/src/daemon.ts`, `src/lib/codex-sessions.ts`, `claude-sessions.ts`, `peers.ts`, `session-plugins.ts`, `plugin-status.ts`, `plugin-sync.ts` (`messagingDue`, `tasksDue`), `tasks.ts`, `auto-state.ts`, `auto-ready.ts`, `transcript-archive.ts`, `archive-index.ts`, `src/transcript-restore.ts`, `src/session-info.ts`, `src/briefing-cli.ts`, `src/device-cli.ts`, `src/lib/child-env.ts` |
| Board pages and scripts | `plugins/keel/board/web/lib/sessionState.ts`, `web/lib/backupStatus.tsx`, `web/components/TranscriptBackup.tsx`, `AutoSwitch.tsx`, `PluginsSettings.tsx`, `plugins/keel/board/scripts/_common.sh` (the app's name in a notice), `scripts/bootstrap.sh` |
| Messaging | `plugins/keel-messaging/scripts/keel-messaging.mjs`, `deliver.mjs`, `lib/routes.mjs`, `lib/waits.mjs`, `hooks/session-start.sh` |
| What only one app loads | `plugins/keel/codex/` (`hooks.json`, `keel.rules`), `plugins/keel-messaging/codex/`, `plugins/keel/rules/codex*.md`, each plugin's root `plugin.json`, `.agents/plugins/marketplace.json`; for Claude Code `hooks/hooks.json`, `hooks/register.tsx`, each `.claude-plugin/` |

### The two-way switches

Grep 4 finds about 50 lines in 25 files (2027-01-01); a reading of the code found a few more, so read each area below as well where the code asks "is it Codex?" and treats every other answer as Claude Code. These are the places a third app breaks quietly. By area:

| Area | Files | What goes wrong for a third app |
|---|---|---|
| Messaging | `plugins/keel-messaging/scripts/lib/routes.mjs` (`appOf`, `appName`, the route choice, the label), `deliver.mjs`, `keel-messaging.mjs`, `board/threads.ts`, `board/messages.tsx` | It is offered Claude Code's routes and named "Claude Code" in labels |
| Board daemon | `plugins/keel/board/src/daemon.ts`, `src/lib/peers.ts`, `auto-state.ts`, `archive-index.ts`, `master-codex.ts`, `master-live.mjs` (three copies) | A notice says "Claude"; the peer row, the auto switch and the master check take Claude Code's path |
| Board pages | `plugins/keel/board/web/lib/sessionState.ts`, `projects.ts`, `agents.ts` (`agentId` turns an unknown app into Claude Code), `web/app/settings/page.tsx`, `plugins/keel/board/scripts/_common.sh` | Wrong logo, wrong name in a notice |
| Launch | `plugins/keel/scripts/lib/worktree.ts` (which launcher), `claude-keel-start`, `claude-keel`, `claude-keel-cloud`, `claude-keel-master` | `keel-claude` starts for the new app's ticket |
| Hooks and time | `plugins/keel/scripts/time-log.sh` (`${KEEL_APP:-claude}`) | Time is logged under the wrong app |
| Setup | `plugins/keel/scripts/keel-setup`, `plugin-sync.ts`, `lib/external.ts`, `lib/external-repo.ts`, `lib/auto-ready.mjs`, `codex-setup.mjs`, `codex-statusline.ts` | Checks and messages for the wrong app |

**The rule for each rewrite:** decide by id through one table or one function, and treat an id the code doesn't know as an error or as "unknown", never as Claude Code. The one exception is a record written before `app` existed: absent means Claude Code.

**Two things no grep shows:**
- `plugins/keel/scripts/lib/apps.sh` assumes the command's name is the app's id (`[ -e "$d/$id" ]`, a loop over two ids), while `apps.mjs` has a map. An app whose CLI is named differently from its id can't be expressed there today. Make the shell side read the same map.
- `plugins/keel/scripts/lib/shared-texts.spec.ts` looks for `/codex|keel-messaging/i` in the shared texts, and its `TOOLS` pattern and size limits know two apps. Until the new app's name, its own tools' names and its page's limit are added, "shared texts name no app" is not enforced for it.

**Make the next app cheaper:** add one spec that walks `AGENTS` and asserts that every list above has each id (the board's lists, the schemas, `APPS`, the adapters, the setup subcommands). It fails by itself when a fourth app is added to one list only.

### Logic that counts apps

A third kind of place, which no grep for an app's name finds: code whose reasoning is only right for two apps.

| Where | Today | With three apps |
|---|---|---|
| `builtinAgent` in `plugins/keel/scripts/lib/agents.mjs` | "The one app present when exactly one is, else Claude Code" | On a Mac with Codex and the new app, it picks Claude Code, which isn't there |
| `messagingDue` in `plugins/keel/board/src/lib/plugin-sync.ts` | keel-messaging goes on a project's shared list when a Mac "has Codex" (`codexUsed`) | The rule the user gave is "more than one app": a Mac with Claude Code and the new app gets nothing |
| `tasksDue`, same file | keel-tasks goes on the list when a Mac has Codex | It should follow "an app without a good task list of its own" |

Look for more: `present.length`, `DEFAULT_AGENT`, `codexUsed`, `.apps?.includes(`, and any sentence in a comment that says "both apps" or "the other app". Give each a spec case for every pair and triple of apps.

**Presence is a switch, so guard it.** "The app is on this Mac" means only that its command was found (`lib/apps.mjs`), and that answer drives setup (`keel setup apply`: each app present), the doctor, `devices/<id>.apps`, the built-in choice above, and the two auto-adds, which change a project's shared plugin list on every Mac. So the release that adds the id changes every Mac that merely has the binary, before the app is supported and for people who never asked. Until the first version is released, the new app counts as present only when switched on on purpose (a variable, or the dev marker), and the plan has a section "what changes on a Mac that merely has the app installed", with "nothing" as the goal. Whether a supported app is then set up by presence alone or after a question is the user's decision (stage 3).

### One core, an adapter per app

Don't build a third copy of Codex's pieces. `codex-setup.mjs` (about 1,600 lines), `keel-hook` (about 440), `codex-sessions.ts`, `master-codex.ts`, `codex-master.mjs`, `lib/codex.sh` were written for the second app; most of what they do is Keel's own mechanism (a live record, a wait record, a session's name, a request queue, context fill from the session log) and would serve any app that lacks its own. The shape agreed in `docs/backlog.md` (the entry on Cursor and Gemini CLI) is a core that knows no app and a small adapter per app.

So for each such piece decide, in the plan: **the same mechanism with a per-app adapter** (the default), or a copy (only when the app's way is truly different). The shared shapes to aim for:

- One hook script, `scripts/keel-hook`, with an entry per app in `scripts/lib/hook-apps.sh` (built with Grok: its events and tools, session log, process, pages, record folder). The app's own hook file runs `keel hook event <app>`.
- One live-record and wait-record format, in one folder, with `app` in the record.
- One setup entry (`keel setup <app>`) over the `AppAdapter` verbs in `lib/apps/`.
- New store fields keyed by app where that stays additive (`codexSessions` stays readable by older boards).

This refactor touches Codex. Two limits: Codex's behaviour must not change, and **no entry of `plugins/keel/codex/hooks.json` may change** (every user would have to approve it again; the command it runs can stay and do more behind it). Its size and this risk go to the user in the stage 3 questions, with your recommendation.

What stays per app: its folder for what only it loads (`plugins/keel/<app>/`), its page (`plugins/keel/rules/<app>.md`), its launcher (`plugins/keel/scripts/keel-<app>`), its adapter.

## 3. Tests that pin the lists

`plugins/keel/scripts/lib/agents.spec.ts`, `shared-texts.spec.ts` (its pattern of app names and of apps' own tool names must learn the new app's), `plugin-files.spec.ts` (versions level in every manifest; no `agents/` or `commands/`), `codex-sandbox.spec.ts`, `keel-hook-guard.spec.ts`, `keel-hook-nudge.spec.ts`, `master-live.spec.ts`, `keel-cloud.spec.ts`, `auto-ready.spec.ts`, `session-env.spec.ts`, `write-guard.spec.ts`; `plugins/keel/board/web/test/agents.spec.ts`; `plugins/keel/board/src/lib/codex-sessions.spec.ts`, `codex-backup.spec.ts`, `master-codex.spec.ts`; keel-messaging's `scripts/lib/routes.test.mjs`, `scripts/deliver.test.mjs`, `scripts/codex-rules.test.mjs`; and `plugins/keel/scripts/codex-test/`.

## 4. The store, and a Mac one release behind

The board's store is shared by every Mac, some on an older Keel. Anything a new app adds to a record is a new optional field (`codexSessions` beside `liveSessions` is the model), never a changed meaning of an old one. A new value in a field an older board reads (`app: "<app>"` on a card, in `devices/<id>.apps`, in a device command) must be tried against the oldest released reader: it should show the card without a logo, not break. `CLAUDE.md`, "Store changes are additive", has the rule; say to the user before anything that can't be additive (it raises `SCHEMA_VERSION`, and an older Mac goes read-only).

What older code does with a new app's records today (2.59.1), so you know what to try: the board's `agentId` shows it as Claude Code; keel-messaging's `appOf` offers it Claude Code's routes; the daemon's notice names it "Claude"; `APPS` in `device-commands.ts` refuses `start-ticket --app <app>`; `pickAgent` calls the id unknown and falls back. The plan has a section for this (`flow.md`, stage 4), and one check runs the previous release against the new records.

**First find what existing code would harm in the new app.** Code written for the first app acts on whatever it finds: a restart that ends "the session" and opens a terminal, a sweep that treats an unknown session file as Claude Code's, a setup step that switches off what it doesn't know. Before building, read the two-way switches above for what each would do to a session of the new app as the code stands today.

## 5. After the lists: find what was missed

1. On a throwaway Mac state with `KEEL_APPS=<app>` only: first install, `keel setup <app>`, a project, `keel start`, a session, `keel update`, `keel doctor`. Read every message for another app's name.
2. The same with all apps present.
3. `npm test` in `plugins/keel/scripts`, the board's tests, each plugin's tests.

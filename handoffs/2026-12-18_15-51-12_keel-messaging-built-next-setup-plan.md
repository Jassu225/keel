---
date: 2026-12-18T15:51:12+05:30
git_commit: 9e4ba49 (main, 4 commits ahead of origin, nothing pushed)
branch: main
task: keel-board plugin data/pages and keel-messaging built, reviewed twice and committed; next: review and build "one keel setup", keel-messaging only where installed, then the tries and the release
---

# Handoff: keel-messaging built; next, one `keel setup`

> See CLAUDE.md, `docs/keel-messaging-plan.md`, `plugins/keel-messaging/README.md`, `docs/keel-plugins.md` ("Data", "Board pages", the `record` trigger), `docs/keel-setup-plan.md`, `docs/pocketbase-gaps.md`. The Codex work before this: `2026-12-17_23-30-31_codex-second-try-in-phase-4.md`.

## What Happened
- **Codex v1 committed** (`345f5d0`, keel 2.21.0, keel-board 0.34.0) after `npm test` 378 and `test:codex` passed. User fixed `~/.codex/config.toml` themselves; README got "Keel in Codex" (setup, Plannotator, permissions); `docs/codex-support.md` "Still pending" is the list of open Codex work.
- **keel-board platform features** (`7dc0a0b`, keel-board 0.35.0): plugin records in the shared store (`keel-board data add|update|get|list`, Firestore `pluginRecords` / PocketBase `plugin_records`), job trigger `"on": { "record": "<collection>" }`, plugin board pages (`board.pages`, `@keel-board/sdk`, built in by `keel-board open`, a failing page left out).
- **keel-messaging** (`05d93c7`, keel 2.22.0, keel-messaging 0.1.0): `keel-messaging peers` (routes from the asking session: the app's own way on the same Mac, Remote Control within one Claude account, else the board where keel-messaging is on for both; Recommended + Routes columns), `send`, the `deliver` job, the Claude Code module (inbox folder checked every 3 s, `$.prompt.submit` when idle), the Messages page. keel: live record per Codex session (`codex-sessions/<id>.live.json`). keel-board peers: Codex sessions, each session's `plugins`, `app`, a hash of the Mac's Claude `account`.
- **Two Fable reviews and their fixes** (`9e4ba49`): one writer (only `deliver.mjs` updates records; the module writes local files), receiving Mac builds the label, module marker, no job `retry` (it doubled deliveries), refused updates final, Codex timeout = delivered with a note, `devices/<id>.projectPlugins` per Mac, `keel-board devices --json --cache`, PocketBase 3 s local check. Second review found no way for a stored record to run a command.
- **Uncommitted, tested** (keel 379, codex 23, messaging 86): keel-messaging is invisible where it isn't installed. `keel-rules.md` and `rules/codex.md` no longer mention it; its own SessionStart note adds the rule (and says its route replaces "SendMessage to the peer"); in Codex `keel hook event` adds the same lines only when the worktree has it on; `keel setup codex` installs it in Codex only when Claude Code has it installed.
- **`docs/keel-setup-plan.md`** (uncommitted): one `keel setup` (look, ask, one list, one yes, apply, doctor), Codex merged in, `--app claude|codex` for app-specific setup (user), `/keel:setup` = same engine for non-technical use, the plugin choice replaces the `ks-suite` bundle (Codex can't read bundles: its manifest has no `dependencies`).

## Key Decisions Made
- Everything about messaging lives in keel-messaging; keel-board offers generic plugin data, trigger and pages (user).
- Routes are worked out by code; the peers table shows all routes by default (user).
- Limits are never told to the model up front (user); `send` refuses with the reason.
- Claude Code delivery stays the module's folder check; a watcher process was rejected as a hack; Channels is in the backlog (user).
- PocketBase security and technology gaps are shelved to `docs/pocketbase-gaps.md` + backlog (user: make the system work first).
- Keel's own texts assume keel-messaging is not installed; the plugin adds its instructions only where on (user).
- Work on `main`, no branches (user). Subagents: Sonnet 5.5 high to build, Fable high to review (user).

## Deviations from Plan
- `projects/<id>.plugins` (never released) replaced by `devices/<id>.projectPlugins`.
- The plan doc's "First step" section (prove the module first) is stale: the module is built and unit-tested, never run in a real session.

## Uncommitted Changes
`plugins/keel-messaging/hooks/session-start.sh`, `plugins/keel/rules/codex.md`, `plugins/keel/rules/keel-rules.md`, `plugins/keel/scripts/codex-setup.mjs`, `plugins/keel/scripts/codex-test/codex.test.mjs`, `plugins/keel/scripts/keel-hook`, `plugins/keel/scripts/lib/codex.sh`, `docs/keel-setup-plan.md`, and this handoff. `codex-try.sh` stays out of git (`.git/info/exclude`).

## Known Issues
- **Never run for real:** the module in a live Claude session, delivery through a real store, the Messages page in a browser, a Codex session receiving a message. Delivery is at-least-once (a crash between submit and report can repeat a message).
- `plugins/keel/codex/keel.rules` still holds the two `keel-messaging` command rules, so Codex lists the name even where it isn't installed. Planned: move them to their own `keel-messaging.rules`, written only when installed.
- **"keel-messaging info only when installed" (user):** they meant the rules, and that is done in the uncommitted set (Keel's rules don't mention it; the plugin's SessionStart note in Claude Code and `keel hook event` in Codex add it only where it is on). Nothing more to do there.
- keel-board 0.35.0 and keel 2.22.0 are unreleased; another Mac has none of this. The installed keel marketplace is GitHub, so keel-messaging can't be switched on for a project until a release or until this Mac runs from the clone (`plugins/keel/init-dev`).
- Backlog added: PocketBase gaps, store-wide TTLs, Channels for delivery, a waiting message following its ticket to another Mac.

## Resume Point
1. Commit the uncommitted set above (tests passed: `npm test` 379 and `npm run test:codex` 23 in `plugins/keel/scripts`, `node --test` 86 in `plugins/keel-messaging/scripts`).
2. Move the keel-messaging Codex command rules out of `codex/keel.rules` into their own file, written by setup only when the plugin is installed.
3. **keel-messaging's own rules file** (user): `plugins/keel-messaging/rules/messaging.md` as the one source of its rules (today the same three sentences are inline in `hooks/session-start.sh` and in `keel-hook`), injected into the prompt only where the plugin is on: Claude Code through its SessionStart hook reading the file (or the launcher's `--append-system-prompt-file`, as Keel's rules go in); Codex through the launcher, `keel-codex` appending it to the `developer_instructions` it passes (one value per session, so joined with Keel's), else `keel hook event` at SessionStart. Remove the inline copies.
4. **One `keel setup`:** get `docs/keel-setup-plan.md` reviewed by a Fable high agent (give it the plan and the code: `scripts/keel-setup`, `codex-setup.mjs`, `skills/setup`, the doctor); confirm the three decisions with the user (installs from a terminal only; choice in the shared profile; after the messaging try — user leaning yes/shared/after); then create tasks and build with Sonnet 5.5 high subagents (at most three at once), review once with Fable high, fix once, commit.
5. **Try:** the user chooses A (release: push, `keel setup update` on both Macs) or B (this Mac from the clone, `plugins/keel/init-dev`; recommended). Try Claude ↔ Codex messaging on one Mac, then finish the Codex tries (AGW-5 phase 4 review, a Claude Code ticket with the shortened skills, a KarmaSuite ticket in Codex that doesn't touch the database), then release everything together.

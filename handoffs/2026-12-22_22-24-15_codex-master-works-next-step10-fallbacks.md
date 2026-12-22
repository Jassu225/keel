---
date: 2026-12-22T22:24:15+05:30
git_commit: 31d686445bee0d617ac9f6956831f3f1d49cf7b9
branch: main
task: App-neutral setup, stage 2 steps 7 to 9 released; next step 10 (the Claude Code fallbacks go)
---

# Handoff: a master runs in Codex, next step 10

> See docs/app-neutral-setup-plan.md ("Stage 2", steps 7 to 11, each with its Built note) for the plan, plugins/keel/RELEASES.md for what each release changed, and CLAUDE.md for dev guidance.

## What Happened
- Stage 2 was designed, reviewed and built up to step 9, each released and pushed alone: step 7 installs for the whole user (keel 2.33.0), step 8 the master from Keel's own copy (2.34.0), step 9a one master record for any app (2.35.0), step 9b a master in Codex (2.36.0, keel-board 0.44.0).
- The user ran a Codex master on agent-works (Mac A) in a real window: start, restart, stop and start from the handoff all work. It asked for approval on a restart once; since 2.36.1 `keel-hook` turns that request down with the reason, seen working in Codex's log.
- keel 2.37.0 (`d1fdb5c`, keel-board 0.44.2): a Codex master gets the skills of the project's own `master.plugins`, listed by the SessionStart hook (`codex-master.mjs`), nothing installed in Codex. Without Claude Code, `keel-copies` copies such a plugin.
- keel 2.38.0 (`31d6864`): `keel session start --cloud "<task>" [--name] [--dir]` (`claude-keel-cloud`) starts a Claude Code cloud session with no window and prints its link. Made for KarmaSuite's `pr-review`, which had needed tmux.
- KS repository: `d21590b` (ks-master 0.1.4, ks-karmasuite 0.11.5): `pr-review` uses that command; ks-master depends on `keel@keel` and has `autoUpdate`.

## Key Decisions Made
- User: if they switch a plugin off, Keel never switches it on again; Keel undoes only what its own install switched on.
- User: no tmux in `pr-review`, and no window left for them to close.
- A project's master plugins are not installed in Codex (it can't load a folder for one session, and has no key for one more skill folder): their skills are told to the master instead. Skills only, no hooks or MCP servers.
- Codex cloud sessions, and `pr-review` from a Codex master, are in `docs/backlog.md` (codex-cli 0.179.0 has no command that starts a cloud session).

## Deviations from Plan
The project's own master plugins in Codex and `--cloud` were not in the plan; the first is noted there under step 9.

## Uncommitted Changes
- `docs/backlog.md` (the Codex cloud entry)
- This handoff (both go with the next commit)

## Known Issues
- Mac B's keel version is not confirmed. It answered `ping` with keel-board 0.44.2, which 2.37.0 also has; `pr-review` needs 2.38.0. The user was asked to run `keel setup version` there and to hold PR reviews until it says 2.38.0. Mac A was still on 2.37.0 at 22:23.
- No full `pr-review` has run with the new skill. The clean-up part of `claude-keel-cloud` changed after the user's successful real run (tests only since).
- Not tried in a real Codex master: a Briefing (agent-works has none), starting tickets, messages from other sessions, a project's own master skill. KarmaSuite's master stays in Claude Code for now.
- `npm run test:codex` from a Claude Code session: three older subtests of `codex.test.mjs` fail, on earlier commits too, because of that session's own sandbox. Timing tests (`master-pid.mjs`, "loses no line", keel-board's `loginExec`) can fail under load and pass alone.
- Small old race left alone: `lib/keel-home-move.mjs:71` can lose one time-log line in the one-time move.
- KS repository: push to `jassu` first, then `origin`. This session's sandbox can't write there; the session `ks-1` in ~/git/ks applied the last patch.

## Resume Point
1. `keel setup version` on this Mac: 2.38.0 expected. Ask the user for Mac B's, and whether a PR review has gone through.
2. Step 10 in docs/app-neutral-setup-plan.md ("the Claude Code fallbacks go"). Its condition: both Macs have moved and run step 8 (2.34.0 or newer), and each change still checks its own Mac. Read the step against the code first: 2.35 to 2.38 came after it was written, and `claude-keel-master` now also uses `ksr_on_demand_root` / `ks_root` for a Codex master's plugins, which must keep finding a plugin of another marketplace.
3. Build it, one check round, then a report; release only on the user's "push" (one approval per release).
4. Then step 11, retiring `ks-suite`, in the plan's order; it has commands only the person runs.
5. Inbox thread for this work: "App-neutral setup" (msg_01MABZRZM9H6A284PC6VDRTXT1); its checklist has these two steps left.

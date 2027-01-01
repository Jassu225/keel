---
date: 2027-01-01T22:50:00+05:30
git_commit: 9b5b926a518376662d43104672ca6b1bcae028e4
branch: main
task: Codex wrapped up (keel 2.60.0); next, add the Grok Build CLI with the skill add-new-app
---

# Handoff: next is Grok Build (Cursor's CLI), led by the skill `add-new-app`

> See `.claude/skills/add-new-app/SKILL.md` for how the work goes, `docs/apps-compared.md` for every feature and how each app does it, `docs/backlog.md` for what is open, and CLAUDE.md for dev guidance.

## What Happened

- **The skill `add-new-app`** is in the repo (`e10ee3f`): 8 stages from research to release, written from the Codex sessions and the code, reviewed by a second agent. It has not been tried on a real app; this is its first use. Updated today with the user's choice of app, Grok Build's docs pages and what 2.60.0 taught.
- **`docs/apps-compared.md`** (`ec9ea98`): one table of every feature, a column per app. Grok Build becomes the third column.
- **keel 2.60.0** (`9b5b926`, pushed): `keel session restart <ticket>` replaces a Codex session from outside too; `keel setup codex` offers a permission profile where there is none. Before it: 2.59.x (Firenook is every board's default store, PocketBase is gone).
- **Codex's open list is nearly empty:** `docs/codex-support.md`, "Still pending".

## Key Decisions Made

- **The app is the Grok Build CLI (`grok`), the latest** (user). Not the editor, not the legacy `cursor-agent`.
- **No guard against code before the plan is approved** (user): the agent asks for plan mode in a normal run; auto-mode has none in any app.
- **KarmaSuite's plugins keep their Codex hook approval through one fixed entry** in `~/.codex/hooks.json`, built in the KS repo by the session `ks-1`, not here.

## Deviations from Plan

None.

## Uncommitted Changes

None in this repo once this handoff, the skill's update and the backlog are committed. `~/git/ks` belongs to the session `ks-1`: don't touch it.

## Known Issues

- **`grok` is not on Mac A** (checked 2027-01-01): updating the Cursor app didn't bring the CLI. Mac B wasn't looked at. Install commands from the docs: `references/cursor-start.md`.
- **Waits on the user: Keel's part of the KarmaSuite hook change.** `ks-karmasuite` 0.15.0 is built and held back: a Codex session would start without its production guard when the entry is missing or not approved. Two ways are in `docs/backlog.md`, "Plugins that aren't Keel's"; recommended: the plugin names the entry in `keel-plugin.json`, and `codex-setup.mjs ready` refuses the session without it. Ask before building, then tell `ks-1`.
- **Both boards are stopped.** Each Mac needs `keel update`, then `keel board start` (the user runs them). Then check Mac A's daemon.
- **Not tried for real:** `keel session restart <ticket>` on an open Codex session from outside (only with simulated processes; `--dry-run` first). Also open from 2.59: a ticket from start to finish on a Firenook board.
- **`npm run test:codex` needs the user's own terminal:** 74 of 74 pass there; inside Claude Code's sandbox three permission-profile tests fail.
- **Bash can't write `.claude/skills`** in this sandbox; the Edit tool can.

## Resume Point

1. Load the skill `add-new-app` and follow it for **Grok Build**. Read `references/cursor-start.md` first. Which app is meant is settled: don't ask again.
2. Run `command -v grok`. If it is missing, give the user the install line and the sign-in to do in their own terminal, and start stage 1's docs part meanwhile.
3. Stage 1, first measurements: can the CLI take another model endpoint (`settings/reference#modelid`; it decides how everything is tested), what it loads from a checkout already set up for Claude Code and Codex, and whether Keel's root `plugin.json` loads as it is. Write to `docs/grok-support.md` and a third column in `docs/apps-compared.md`.
4. Every trial in a throwaway home and a scratch repository. Nothing is built before the user approved the plan (stage 4).
5. Before or beside it, get the user's answer on the KarmaSuite hook check above: it is small and a release waits for it.

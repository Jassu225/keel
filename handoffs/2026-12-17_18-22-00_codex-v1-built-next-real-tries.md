---
date: 2026-12-17T18:22:00+05:30
git_commit: edec13e (nothing of this session is committed)
branch: main
task: First Codex version of Keel built in the working tree; next, the user's look at the board, the real Codex tries, then release
---

# Handoff: Codex version built, next are the real tries

> See CLAUDE.md for dev guidance (it has a new "Codex" section). Read `docs/codex-v1-plan.md` first: the approved plan, which agent a ticket gets, "As built". Previous handoff: `2026-12-17_16-49-36_keel-home-shipped-next-codex-plan.md`.

## What Happened
- The plan was written, checked by a Fable agent, fixed, and **approved by the user** in the Inbox thread "Keel in Codex" (`msg_01MA1AF16KGGGQTGM6NKBH46BY`).
- **Steps 1 to 7 of the plan file are built, all uncommitted:** commands and agents as skills, the Codex manifests and hooks, `keel setup codex`, `--app codex`, the default agent per project (and per Mac), the logo on the cards. Versions are raised already: keel 2.21.0, keel-linear 0.2.0, keel-board 0.34.0.
- **Added after the approval, with the user's yes:** Keel refuses the plan in the research session and the implementation in the plan session in Codex too (`scripts/phase-guard.ts`, the mod's own rule).
- **From the user's look at the board:** the logos keep their own colours (Claude orange, OpenAI white) instead of the status colour; the card's details drawer shows the logo too, after the status.

## Key Decisions Made
- **The default agent** is per project, shared, with an optional choice per Mac that wins (agent's advice, user approved). Code picks it (`scripts/lib/agents.mjs`), never a prompt (user asked). In this version it counts only for what a person types; the master, the board and auto-mode start Claude Code.
- **Every Codex hook runs one command, `keel hook event`** (`scripts/keel-hook`), so later jobs, such as the half-full reminder, need no new approval. Don't change `codex/hooks.json` once the user has approved it.
- **The KarmaSuite try runs without KarmaSuite's own hooks** (format, lint, Neon guard); **reading Keel commands run freely, changes ask** (both approved with the plan).
- **agent-works goes first,** then a KarmaSuite ticket (in the approved plan).

## Deviations from Plan
- The separate-session check moved from the auto-mode version into this one (above).
- The event mapping is in `keel-hook`, so `time-log.sh` is unchanged. No new store field for the logo.
- The setup question is in the `/keel:setup` skill; `keel project agent` is the command behind it.

## Uncommitted Changes
Everything of this session: `git status` lists about 80 paths under `plugins/keel`, `plugins/keel-linear`, `plugins/keel-board`, `.agents/`, `.claude-plugin/marketplace.json`, `CLAUDE.md`, `docs/`, plus this handoff and the previous one. Nothing is committed on purpose: the plan's order is the tries first, then the release.

## Known Issues
- **Tests after the last edits:**
  - Passed: the Codex tests (14 of 14), the board's web tests (185) and its type check.
  - Not finished: keel's own full run (`npm test`), stopped for this handoff. Its last full run had 368 of 369; the one failure (`try-windows.spec.ts`) was an outdated expectation, fixed and passing on its own.
  - Not measured: how long `keel hook event` takes per call. It now also runs before every command Codex runs (`PreToolUse`).
- **The running dev board doesn't have the colour fix or the drawer logo yet:** dev mode is on (`dev-mode.json`), built before both. `keel-board-dev on` has to be run again, by the user.
- "On this Mac" in Settings fails in dev mode until keel 2.21 is installed: the installed `keel` doesn't know the `agent` override.
- The tests use a fake model, so how a real model follows the phase texts in Codex is unknown. Also unknown: the Keychain token from a real Codex session, and the events when a turn is stopped half way.
- `~/.codex` has nothing of Keel's yet: the user was asked to hold off on `keel setup codex` while the session check was built, and **hasn't been told it is ready**.

## Resume Point
1. Run `npm test` in `plugins/keel/scripts` (about 2 min), `claude plugin test plugins/keel`, and time `keel-hook event` (`PreToolUse`, in a folder whose `.codex/config.toml` switches Keel on).
2. Tell the user both are ready:
   - **Board:** run `~/git/keel/plugins/keel-board/bin/keel-board-dev on` again and look at the cards and the drawer.
   - **Codex try in agent-works:** the commands are in the Inbox message `msg_01MA204XWJW7YFK0FY7MQ6JH9H`, and they still hold: the two `export KEEL_ROOT_…` lines, `keel setup codex --source ~/git/keel`, `codex` (trust, `/hooks`), `keel start "<what to do>" --app codex`.
3. Fix what the tries show, then a KarmaSuite ticket in Codex.
4. Release, after the user's yes: `keel-board-dev off`, commit, push, `keel setup update` on both Macs, then `keel setup codex` again without `--source`, so Codex reads the plugins from GitHub instead of the clone.
5. After that, the next two versions in the plan: the master starting Codex tickets, then auto-mode.
6. Keep the checklist in the Inbox thread current (4 of 8 done). Still open from before: the phone test once remote control is allowed (asked Jon), and Mac B's leftovers in the previous handoff.

**Test rigs** (temporary, may be gone): `/private/tmp/claude-501/s/816877647749/scratchpad/claude-rig` runs the real Claude Code with a fake model (`run2.sh old|new <session id> <tool json|null> <prompt>`), for comparing plugin versions without an account. The Codex one is in the repo: `npm run test:codex`.

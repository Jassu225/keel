---
date: 2026-12-02T13:14:15+05:30
git_commit: 7a33ed3
branch: main
task: Build auto-mode per ticket, the plan-in-its-own-session rule, and master handoffs through the store (docs/auto-mode-plan.md, approved)
---

# Handoff: auto-mode plan approved; build it

> See CLAUDE.md for dev guidance. The plan is `docs/auto-mode-plan.md` (approved by the user 2026-12-02, Plannotator Inbox thread "Auto-mode per ticket", `msg_01M8TSMX4HA1QH89QR9FDFCAS9`). Report progress and ask anything there.

## What Happened
- **Master per project** shipped. These are on `main` and on Mac A:
  - `d8c22f4`: keel 2.1.0, keel-board 0.15.0, keel-master 0.4.0;
  - `27c6950`: keel-board 0.15.1, `open` clears `web/test`;
  - `7a33ed3`: keel-board 0.15.2, `open` rebuilds when `.next/BUILD_ID` is missing.
- **After the first test run**, two decisions on masters:
  - A master never starts on its own. New and moved masters start stopped.
  - A master that is gone (crash, exit, reboot, failed start) is marked stopped by its device's daemon, and stays down until Start.
- **Current master state:**
  - KarmaSuite's master is on **Mac B** (86a12f…), stopped.
  - agent-works' master is on Mac A, stopped.
  - The user still has an Inbox action open: update Mac B, optionally copy the 3 handoffs to Mac B, press Start.
- **`~/bin/kb-switch dev|prod|status`** is the user's own script, not in the repo. It switches this Mac's board and daemon between the clone and the installed release; `status` reads `daemon/build.json` and `web/.keel-board-build.json`. The Processes page shows a **dev** label for a clone build.
- **Auto-mode** was designed with the user through the Inbox: 3 rounds of questions, then a final "Yes, build it". All decisions are in `docs/auto-mode-plan.md`.

## Key Decisions Made
All of these are in the plan file. The ones most easily lost:
- **Plan session:** the plan phase always gets its own session, **on every ticket, auto or not**, and it is enforced. Phase 9 never runs in the session of Phase 1 or 2. Phase 10 never runs in Phase 9's session.
- **Questions:** in auto-mode, questions and the plan go to the project's **master**, which answers with subagents. It uses `approve-plan`, a new keel-master skill, and asks the user in the Inbox only when it is unsure itself. With no master running, everything goes to the Inbox.
- **Phase skips** are the master's call.
- **The context nudge** is at **60%**, once per session, added to a tool result. It acts only while auto is on.
- **P0 requirements** go in the Phase 9 plan, in both modes, and replace the manual verification steps. Auto-mode tests them with keel-browser `test-video`.
- **The finish:** PR → review loop → P0 browser tests → an Inbox report with the videos → stop. Never merge or release, and no Slack review request.
- **Greptile:** the user installs `greptileai/skills` in the KarmaSuite checkout. keel only reads the profile field `review.loop`; KS's profile sets `"greploop"`. Nothing of KarmaSuite goes in this repo.
- **Turning it on:** `/keel:auto`, `keel-start-ticket --auto` (plus `device-run start-ticket --auto`), and a board card switch (another Mac's card uses a new fixed `auto` command).

## Deviations from Plan
None.

## Uncommitted Changes
- `docs/auto-mode-plan.md` (new) and this handoff. They ride the build's commit.

## Known Issues
- **The installed keel-board hook:** its SessionStart hook rebuilds the daemon from the installed copy, so a dev daemon reverts when a KarmaSuite session starts. `kb-switch` warns about this; no fix was asked for.
- **Handoffs per Mac:** master handoffs live on each Mac (`<dataDir>/master/<id>/handoffs/`). A master moved to another Mac loses them. The user said fix it: plan part **F**, built in this session too.

## Resume Point
1. **Read `docs/auto-mode-plan.md` first.** Do part **E**, the checks, before designing:
   - **Cross-Mac messages to `<project>-master`:** KarmaSuite's master is on Mac B. If an agent on Mac A can't reach it and get an answer back, design the question channel on what works and tell the user in the Inbox thread.
   - **Plannotator** with no plan mode and no `AskUserQuestion`.
   - **The session id** for `phases[].session`.
   - **`device-run`** argument checks in `plugins/keel-board/src/lib/device-commands.ts`.
2. **Build by part:**
   - A: the plan-session rule;
   - B: the switches;
   - C: the gates in the keel commands, `approve-plan` and the master's answering;
   - D: the mod nudge in `plugins/keel/hooks/register.tsx`, with the once-flag as a state atom;
   - F: master handoffs through the store; build it first, since it is small, self-contained and keel-board only;
   - then the versions.
   Implementation subagents: Sonnet at high effort.
3. **Standing constraints:**
   - Excluded commands (git, gh, slack, linear, keel-*): the bare first word, one per Bash call. No `cd`, `-C`, `env`, pipes or `&&`. A `git -C` slipped in last session; don't repeat it.
   - Commit or push only when the user asks.
   - Nothing of KarmaSuite in this repo. The ks-karmasuite profile change goes in `~/git/ks`, as its own commit when asked.
   - One review round at most.
   - Raise each changed plugin's version, in `plugin.json` and `.claude-plugin/marketplace.json`.
   - Don't run `next build` in place.
   - The user tests with `kb-switch dev`, then `kb-switch prod` after a push and `keel-setup update`.
4. **When it's built:** report in the Inbox thread "Auto-mode per ticket" and ask whether to commit and push.

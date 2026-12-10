---
date: 2026-12-10T11:04:56+05:30
git_commit: f8628f8
branch: main
task: Shipped per-project settings, card details panel and more; next: make try mode a safe way to test new features
---

# Handoff: card details shipped; next, testing new features without real data

> See CLAUDE.md for dev guidance, `plugins/keel-board/README.md` for the board, and `docs/backlog.md` for open ideas.

## What Happened
All pushed to `main` (e82ba98 … f8628f8):
- **keel 2.7.1**: `claude-keel-master` refuses when keel/keel-board isn't installed for the project, and switches on a disabled one in the settings file that turned it off.
- **keel 2.7.2**: `slack file download <id…> | --channel <ch> --thread <ts> [--out] [--json]` (url_private needs the token, which now lives in the Keychain); `/keel:slack` doc and CLAUDE.md say the token comes from keel-config, not `.env`.
- **keel-board 0.18.0**: settings per project (`meta/settings.projectSettings[<id>]`, data format 5), removal command per project and device (`removeCommands`), Settings page split into Global / Project.
- **keel-board 0.18.1**: a card glows while its session's subagents work (`SessionDoc.subagentActivity`, daemon `subagentTick`).
- **keel-browser 0.6.0**: agent-browser runs `@latest` (`KEEL_AGENT_BROWSER_VERSION` pins). Not yet seen running (sandbox had no npm registry).
- **keel-board 0.19.0**: ☰ on each card's status ribbon opens a details panel from the right (`web/components/CardDetails.tsx`, `web/lib/cardDetails.ts`); action stream panels now sit side by side along the bottom, first at the right edge, row scrolls (`StreamPanel.tsx`). Design canvas: https://claude.ai/artifact/Gr9EKX2D5mMTmhQ4QCk2Qk
- Backlog entries added: master throttle on 7-day usage pace, Slack streaming (`slack listen`), KarmaSuite leftovers to move out, Cursor support (Claude-specific parts listed).

## Key Decisions Made
- Details panel covers everything (top bar and log panels); an action started in it closes it so its stream panel shows.
- Panel sections follow the project's profile `sources` (like the `/keel-project` pane); time per phase comes from state.yaml's `engaged_minutes` / `time_spent` (works for the other Mac's cards); no agent time, no Vercel, no Refresh button in the panel.
- Log panel overflow: horizontal scroll, no "+N more" tray.
- Master wake-ups stay `$.command.run` slash commands (not plain messages) for now.

## Deviations from Plan
None.

## Uncommitted Changes
This handoff only.

## Known Issues
- 0.19.0 (details panel, log row) is built, typechecked, 152 web tests + `next build` pass, but **never seen in a browser**.
- keel-browser 0.6.0 untested: reconnect agent-browser in `/mcp` in the KarmaSuite checkout once updated.
- `ArtifactComments` stays on TokenEconomizer's deny list in this repo (user's choice): ask the user to paste artifact comments.

## Resume Point
Goal: a safe way to test new keel / keel-board features **without touching real data**.

Today's options and why they fall short:
- `plugins/keel-board/bin/keel-board-try start <folder>`: separate board (port 4318), data folder, config, fresh PocketBase, filled from that project's disk (state.yaml, transcripts). It refuses any folder where keel / keel-board / ks-suite is installed (`plugins/keel/scripts/lib/try-guard.sh`: the installed copy would win over `--plugin-dir` and its hooks would bootstrap the live board). KarmaSuite and AgentWorks both have Keel installed, so they can't be tried; only a Keel-free folder like `~/git/docs` works, and the store lacks everything that only lives in the shared store (the other Mac's cards, reminders, Desk, backup index).
- Clone swap: `~/git/keel/plugins/keel-board/bin/keel-board restart` runs the real daemon and board from the clone (dev build: no self-update, never raises the data format) but on the real shared Firestore store, so actions are real. Back: `~/.claude/plugins/cache/keel/keel-board/<version>/bin/keel-board restart`.

Start by discussing with the user what "test properly" needs, then design. Ideas to weigh:
1. Try mode on a real project read-only: let the try board read the real store (or a snapshot) but never write it.
2. A snapshot copy: copy the real store (Firestore → try PocketBase via the `store-switch` copy logic in `src/lib/store-switch.ts`) so try mode starts with real cards, reminders and Desk items, then works on the copy.
3. Lift the installed-plugin refusal for board-only testing (try board without a try Claude session), since the refusal exists for the session's hooks.
4. A seeded fixture project for UI work.

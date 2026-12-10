---
date: 2026-12-10T12:49:49+05:30
git_commit: cad363d
branch: main
task: Dev mode for testing on the real board; card details rebuilt as a UI SDK drawer on Tailwind 4; pointer cursors
---

# Handoff: dev mode shipped; board on Tailwind 4 + UI SDK

> See CLAUDE.md for dev guidance, `plugins/keel-board/README.md` ("Dev mode", "Board UI: Tailwind 4 and UI SDK") and `docs/backlog.md` for open ideas.

## What Happened
All pushed to `main` (80b8959 … cad363d):
- **keel-board 0.20.0 / keel 2.7.3 — dev mode.** `plugins/keel-board/bin/keel-board-dev on|off|status` runs the daemon and board from the clone on the real data folder and Firestore store (port 4317), and back. Marker `<dataDir>/dev-mode.json` makes the installed copy hand `start/restart/open/install-daemon` to the clone and skip `update` and the SessionStart build; the daemon counts as a dev build (no self-update, release check, release announce or version raise, `src/lib/build-info.ts`); the board shows an amber DEV chip and hides Check for updates (`/api/update/*` → 409). `on` asks for a typed yes when the clone's `SCHEMA_VERSION` is above the installed copy's. Try mode is deprecated: `keel-board-try` moved to `stash/bin/` (off PATH), `KEEL_TRY` paths kept. CLAUDE.md gained "Store changes are additive".
- **keel-board 0.21.0 — board UI.** Tailwind 3.4 → 4 (official upgrade tool; compat rule keeps v3's border colour). UI SDK (`@ui-sdk/react` + `@ui-sdk/core` `0.1.0-beta.24`, exact pin, Apache-2.0; docs in `web/node_modules/@ui-sdk/react/docs/`; only `@ui-sdk/core/layer.css` loaded). Card details panel is now a modal `Drawer` (`web/components/CardDetails.tsx`): dimmed inert board, focus trapped and returned, sticky header, drag off (`data-drawer-no-drag`) so text selects, open card outlined. Remove/Restore confirms moved to `web/components/ui/ModalDialog.tsx` (UI SDK Dialog, top layer, so they open above the drawer; it restores focus itself since callers unmount it). `bin/keel-board` no longer diffs `tailwind.config.ts`.
- **0.21.1 / 0.21.2 — cursors.** Tailwind 4 dropped the button pointer; `app/globals.css` restores it for buttons and `role=button`, plus selects, summaries, checkboxes/radios and their labels. Panel copy buttons read "⧉ copy" (`CopyPath` `label`/`what` props; cards keep "⧉ path").
- Verified in the "Personal" Chrome (this Mac) through dev mode's first real run; a scan of every page found 0 enabled clickables without a pointer once the rule is in.
- User-level `~/.claude/settings.json` `sandbox.excludedCommands` now holds `keel-board-dev` (`~/` and `/Users/jassu/` forms, each with ` *`), so a new session can run `keel-board-dev on|off` itself.

## Key Decisions Made
- Test on the real board with dev mode rather than a copied store; try mode kept but stashed.
- UI SDK over shadcn/ui (user's pick): agent docs in the package, agent bridge for later; beta risk handled by the exact pin. shadcn's Sheet stays the fallback.
- Version bumps and pushes only after the user has looked (both Macs self-update).

## Deviations from Plan
None.

## Uncommitted Changes
This handoff only.

## Known Issues
- This Mac was on 0.21.0 at the end; `keel-board update` brings 0.21.1 + 0.21.2 (or the daemon's hourly update).
- The sandbox exclusion for `keel-board-dev` only applies from a new session (this one still ran it sandboxed).
- `keel-browser` 0.6.0 (agent-browser `@latest`) still never seen running.
- Other popovers (Check for updates, project switcher, reminders, Desk dialogs) are still hand-made; only the drawer and the two confirms use UI SDK.

## Resume Point
1. `keel-board-dev status` / `curl -s localhost:4317/api/version | jq .board`: confirm 0.21.2 installed (else `keel-board update`).
2. Optional next: move the remaining hand-made popovers and dialogs (`UpdateCheck.tsx`, `ProjectSwitcher.tsx`, `briefing/Dialogs.tsx`, `briefing/AddDialogs.tsx`, Activity Log's row dialog) onto UI SDK, one at a time, each tested with `keel-board-dev on` → Chrome → `keel-board-dev off` → push.
3. Before any store-shape change, follow CLAUDE.md "Store changes are additive".

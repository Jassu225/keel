---
name: add-new-app
description: Add another agent app to Keel (Cursor, Gemini CLI, Grok Build, any coding agent with a CLI), the way Codex was added beside Claude Code. Use when asked to "add Cursor", "port Keel to <app>", "support another agent/app/harness", "make Keel work in <app>", or to continue such work. Covers the research on the new app, the fit decision for every part of Keel, the questions for the user, the plan, the build, the tests, the real try, the docs and the release.
---

# Add a new app to Keel

You direct this work. The user answers real doubts and decisions, runs what only a person can run, and says when to commit and push. Everything else is yours: the research, the measuring, the fit decisions, the plan, the build, the checks.

Keel runs a ticket through four phases in an agent app. It was built on Claude Code and extended to Codex in December 2026. The goal for a new app is the one Codex had: **a ticket runs from start to finish in the new app, on a Mac that has only that app, and beside the other apps on a Mac that has several.**

## Before anything

1. Read `CLAUDE.md` (the "Codex" part of "Adding New Components" is the shortest map of what an app touches).
2. Read `docs/apps-compared.md`: every feature of Keel, and how each app does it today. Your research adds a column to it.
3. Look for earlier work on this app: `docs/<app>-support.md`, `docs/<app>-v1-plan.md`, a handoff in `handoffs/` that names it, its entry in `docs/backlog.md`. If any exists, you are resuming: "Resuming" in `references/flow.md`.
4. Read `references/decisions.md` once. It holds what is already decided, so you don't ask it again, and how to ask what is left.

## Ground rules

- **Docs are leads, measurements decide.** A claim about the app counts once it was measured on the real CLI, and it is written down with the app's version and the date. Say "read in the docs, not tried" where that is all you have.
- **Never the person's own config.** Every trial runs in a throwaway home and a scratch repository.
- **The app stands alone from the first commit.** Nothing of it reads another app's files or needs another app installed.
- **Installed is not switched on.** Until the first version is released, a Mac that merely has the app's command changes in nothing.
- **Every change is built and checked for all apps.** Claude Code and Codex behave as before; each step ends with a check in them too.
- **A Mac one release behind keeps working.** Every Mac shares one store: what the new code writes must not break older code that reads it.
- **One core, an adapter per app.** Don't make a third copy of what Codex got; share the mechanism and give each app a small adapter.
- **The app keeps its own good way.** Keel supplies one only where the app has none, or one too weak. No hybrids, no hacks; when the only way is a hack, ask first.
- **Shared texts name no app and no app's tool.** What differs in the new app goes on one short page for it.
- **Name no project and no person** in Keel's code or texts.
- **Nothing is committed or released without the user's word.**

## The stages

Detail for each is in `references/flow.md`. Don't start a stage before the one above met its exit condition.

| # | Stage | You produce | Done when |
|---|---|---|---|
| 1 | **Research** the app: the web first, then the real CLI | `docs/<app>-support.md`; its **settings and plugin files** map; a new column in every table of `docs/apps-compared.md`: the mechanism, and whether it was measured or only read | Every part of the inventory has an answer or a named unknown |
| 2 | **Fit decision** per part | The table's mark in each cell (**App**, **Keel**, **Partly**, **Missing**, **Not needed**); for **Keel** which kind, and shared with an adapter or the app's own | No cell is `?`, or it is a question for the user |
| 3 | **Questions** to the user, in one go | One Inbox message: each question with your recommendation first | Every question has a pick |
| 4 | **Plan** the first version | `docs/<app>-v1-plan.md`, reviewed once by an independent agent | The user approved it |
| 5 | **Build**, in the order that gets one ticket through its phases first | Code, tests, the app's page of differences | Every suite passes, with only this app present and with all |
| 6 | **Real try** with the user, under their real settings | Fixes from what the try showed | A small unit went through all four phases in the app |
| 7 | **Widen**: other plugins, messaging, auto-mode, permissions, master, board, project plugins | One release per part | No **Missing** or **Partly** that the user didn't decide to leave |
| 8 | **Docs and release** | The column corrected to what was built; README, `CLAUDE.md`, `RELEASES.md`, versions | Every Mac updated, `keel doctor` clean |

## Where to read

| When | File |
|---|---|
| Running any stage; resuming | `references/flow.md` |
| Stage 1: where to look on the web, how to measure, what to write down | `references/research.md` |
| Stages 1 and 2: every part of Keel an app touches, the question to answer, how to check, where the code is | `references/inventory-session.md` (a session and a ticket), `references/inventory-system.md` (master, messages, board, permissions, plugins) |
| Stages 1, 4 and 5: every place in the code that lists or switches on apps | `references/registry.md` |
| Before asking the user anything; before proposing a design | `references/decisions.md` |
| Before trusting a doc, before each trial, before calling a step done | `references/traps.md` |
| Stages 1, 5 and 6: the four kinds of test, a fake model, what only the user can run | `references/testing.md` |
| The app is Cursor or Grok Build (the same one now) | `references/cursor-start.md` |

## What the user does

Only these. Gather them, don't drip them.

- Says which app and surface is meant, installs it and signs in; trusts a folder or approves hooks inside the app when it asks.
- Says which external marketplaces this system depends on, when they want to. Ask for every new app, at the start of stage 1, as a nudge that those plugins need work too; then help coordinate with the sessions that work on them (`references/flow.md`).
- Runs a command in their own terminal when your sandbox can't (a real session needs a window; a sandbox inside a sandbox proves nothing). Give the exact steps, and read the result yourself.
- Types tokens. You never see one.
- Decides: what the first version covers, what becomes shared code, a trade-off in their own config of the app, a workaround that isn't clean, a gap to leave open, test runs that cost usage, when to commit and release.

Ask through the Plannotator Inbox, in a thread named "Keel in <app>", with a checklist you keep current. Recommendation first, few options, plain words, a table when comparing. Explain a design and get a yes before you build it.

## Keeping the state

A later session must be able to go on without this one.

- `docs/<app>-support.md` starts with a **Status** block: stage, date, the app's version measured, what is next, what waits on the user. It holds **Still pending**, the one list of open work; remove a line when it ships.
- `docs/<app>-v1-plan.md` ends with **As built**, changed as you build.
- `docs/apps-compared.md`: the column says what is true today.
- A handoff in `handoffs/` at the end of each session.

## Saying how it went

In every report say what was tried in the real app with a real model, what with a stand-in model, what with no app, and what not at all. A thing that was not measured is reported as not measured.

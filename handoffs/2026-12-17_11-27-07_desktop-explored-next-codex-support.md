---
date: 2026-12-17T11:27:07+05:30
git_commit: 04efd8f (the docs below are in the commit that adds this file)
branch: main
task: Claude Desktop support explored and set aside; next, work out how Keel can run in Codex
---

# Handoff: Desktop set aside, next is Codex

> See CLAUDE.md for dev guidance and `docs/backlog.md` ("Make Keel work in Cursor too") for what in Keel is Claude Code's. Previous handoff: `2026-12-17_01-40-00_no-tmux-windows-shell-cleanup-one-nudge.md`.

## What Happened
- The session planned full Claude Desktop support. No shipped code changed.
- The user then changed direction: Keel should work in **different AI harnesses** (Claude Code, Codex, Gemini CLI, Cursor and the like). Claude is already covered by the CLI, so the next one is **Codex**, not a second Claude app.
- No Codex research has been done: the first web searches were stopped for this handoff. `codex` was not found on this Mac's PATH.

## Key Decisions Made
- **Desktop is set aside** (user). Its test plugin was never run and is deleted (user).
- **Next harness: Codex** (user).
- **No hybrid** (user, said about Desktop): each app does everything its own way, with different approaches where needed.
- **Master in its own worktree**, in the CLI too (user, before the change of direction): `keel-master` switched on only there, the mod keeping it at the latest `main`. Not built; now a backlog entry (user).

## Found Along the Way
- **Keel's rules are cut off in sessions not started by Keel's launcher**, plain `claude` included. Hook text is capped at 10,000 characters and `keel-rules.md` is about 15,500, so such a session gets a short preview and a file path (seen 2026-12-14 in KarmaSuite). Not fixed. The backlog has a new entry to review the rules; an output style shipped in the plugin would also deliver them whole (from the docs, untested).
- **Plugin switches in a worktree** (tested with `claude plugin list`, CLI 2.1.351): a worktree reads the main checkout's `.claude/settings.local.json` and its own, and nothing flows back. When both name a plugin, the main checkout wins. `claude plugin install --scope local` run inside a worktree wrote `keel-master: false` into the **main** checkout's file, so Keel must remove that line and write the worktree's file itself.
- **A restart of a Desktop session** would, from reading `claude-keel-restart`, end the Desktop process and open a terminal window. Not tried.
- **Shape proposed for several apps, not agreed or built:** shared code decides what to do; one small adapter per app knows how (start, restart, stop, name, rules), chosen in `scripts/lib/host.sh` with `scripts/lib/hosts/<app>` behind it, and the same split in `hooks/host/`. First step: move today's terminal code behind it with no change in behaviour. It was drawn for CLI and Desktop, so check it against Codex first; new scripts in Node/TypeScript, not bash (previous handoff).

## Deviations from Plan
- The session began as "resume", then became the Desktop plan at the user's request. The previous handoff's items were not worked on.

## Uncommitted Changes
None: this file, the previous handoff's update and two new `docs/backlog.md` entries (the master's own worktree, "Revisit the Keel rules"; both asked for by the user) are in the commit that adds this file.

## Known Issues
- The rules cut-off above.
- The backlog's Cursor entry covers only Cursor and is out of date (Cursor is now Grok Build; tmux is gone from Keel).

## Resume Point
1. **Find out what Codex offers today**, from its official docs: instructions file and size limits, hooks, plugins or skills, slash commands, subagents, MCP, command-line flags (first message, extra instructions, resume), session files on disk, messages between sessions, sandbox and approvals.
2. **Show the user a compatibility table**: each part of Keel, how it works in Claude Code, whether Codex can do it, and the change needed (the backlog's Cursor entry lists the parts). Mark what is documented and what was tried. They asked for this format for Desktop.
3. **Then agree the shape** with Gemini CLI and Cursor in mind, so Codex isn't a one-off, and widen the backlog's Cursor entry to all of them.
4. Trying anything needs Codex installed: ask the user first.
5. Ask the user: fix the rules cut-off now?
6. Still open from the previous handoff: `keel setup version` on Mac B, its first real ticket restart, any `command = …/tmux` in its `~/.config/ghostty/config`, and the `test-video` data entry in the backlog.

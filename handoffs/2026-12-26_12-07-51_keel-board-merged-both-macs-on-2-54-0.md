---
date: 2026-12-26T12:07:51+05:30
git_commit: 633dfe0b8c5bd58797986a32912fd0dd3e12d3f9
branch: main
task: Merge the keel-board plugin into keel, release it, upgrade both Macs
---

# Handoff: keel-board is part of keel; both Macs run 2.54.0

> See `docs/keel-board-merge-plan.md` for the design, the decisions and the review, `docs/backlog.md` for what is open, and CLAUDE.md for dev guidance.

## What Happened

- **Merge finished and released** as keel 2.54.0, keel-master 0.11.0, keel-messaging 0.3.0 (`633dfe0`, pushed). It goes on from `2026-12-25_06-03-19_keel-board-merge-three-agents-paused.md`; everything listed there is done.
- **Upgrade tests** from keel 2.28.1 and 2.53.3 pass, with Codex only, with a new copy that can't be made, with a leftover `keel-board@keel`, and with the release commands as typed (`upgrade.spec.ts`, `upgrade-merge.spec.ts`, `upgrade-release.spec.ts`).
- **One Fable review:** nothing that loses or splits data. One fault fixed: `keel setup sync` switched the old board plugin off while Claude Code still loaded a keel without the board (`boardApart`, `lib/apps/claude.ts`).
- **Tried by the user** in dev mode on Mac A, then both Macs upgraded. On Mac A: daemon and board on 2.54.0, store raised to 2.54.0 (data format still 5), data and config folders moved with links at the old places, old plugin switched off, a question notice from keel's own hooks seen. On Mac B: `keel doctor` shows no problem from the merge, and its daemon checks in.
- **Backlog brought in line:** the two merge entries are gone, and the removal entry names every leftover.

## Key Decisions Made

- The old `keel-board` command, links, resolver fallback and leftover handling stay until both Macs have run without trouble for a while. The user says when; the leftover Codex proxy clean-up goes with it.
- Two review suggestions were not taken (reasons in the plan, "What the review found"): the events position after going back and forward, and a keel-messaging fallback for an older keel.

## Deviations from Plan

`launchctl enable` is not needed in the release commands: `keel board start` enables the job itself.

## Uncommitted Changes

None in this repo once this handoff and the backlog are committed.

In `~/git/ks`, held on purpose until a real Codex PR review has worked: `plugins/ks-master/skills/pr-review/SKILL.md`, `plugins/ks-master/README.md`, `docs/claude-code-vs-codex.md`. `docs/neon-mcp-tools.*` and `plugins/ks-flow/` there are not from this work.

## Known Issues

- **`npm run test:codex`: run it in a plain terminal.** 73 of 73 pass there (2026-12-26, Codex 0.179.0, about 6 minutes). Inside Claude Code's sandbox three permission-profile tests fail and two are skipped, before the merge too. In a terminal nearly all failed until the tests switched colours off (`FORCE_COLOR`, set by node's test runner): a coloured port number ended up in Codex's config.
- **`loginExec (real)`** (board/src) is timing-sensitive: it can fail in a full run and passes alone.
- **Open on Mac B, the user's to do, not from the merge:** Keel doesn't update Plannotator there until `keel setup external install plannotator`; the Codex hooks of ks-karmasuite and ks-neon need approval (`/hooks`), and until then no Codex session starts in karmasuite there; the Codex profile lacks agent-works' `.git` folders (`keel setup codex`).
- "Finished" notices are off on purpose: Reminders are off in both projects, and they need a ticket or unit. Question and permission notices don't depend on that.

## Resume Point

Nothing is half done. Next, whichever the user picks:

1. `docs/backlog.md`: the newest requests are "Improve the keel workflow from Anthropic's articles" and "Architect: check every implementation plan before it is approved".
2. Once the user says both Macs have run fine: "Remove what the merge of keel-board into keel left for older code", with the Codex proxy clean-up. Point the two links inside the data folder at `keel/config/board` before removing the old links.
3. Codex cloud and PR review: waits for an admin to approve GitHub access.

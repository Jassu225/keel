---
date: 2026-12-25T06:03:19+05:30
git_commit: 53e00fd (keel 2.53.3); all of the merge is uncommitted on top of it
branch: main
task: Merge keel-board into keel; three agents paused near their end because the internet went away
---

# Handoff: the keel-board merge, paused with three agents near their end

> The design, its decisions and steps: docs/keel-board-merge-plan.md (read it first). CLAUDE.md for dev guidance.

## What Happened

- The user approved the plan in the chat after a Fable agent checked it against the code. Its findings are in the plan: a small manifest in `board/`, and a link instead of a forwarder plugin.
- Built by Sonnet agents in the shared working tree. `plugins/keel-board` is now `plugins/keel/board` (moved with `git mv`).
- **Finished:** step 1 (paths, resolver, shim revision 7); `keel-copies.mjs`, the link, the lists and the dependents; `keel board` (dispatcher, shim, sandbox entries, Codex rules, texts outside `board/`).
- **Stopped by me near their end, no final report from any of the three:**

| Agent | Part | Where it stopped |
|---|---|---|
| `ae7ae06409d0a6607` | Step 2: hooks joined, board switch instead of plugin checks, doctor and `keel-setup` lists | Running `npm run test:codex` (log `$TMPDIR/codex.log`). Had written `board-hooks.spec.ts`; `board/hooks/` is gone. |
| `ae2e37d58daea57d6` | Step 5: moving the data and config folders | Code written (`keel-home.*`, `keel-home-move.mjs`, `bootstrap.sh`), and it had checked that the web build runs from either path. Was updating older tests to the new path. |
| `a43c0c7c11483162d` | Step 3: updating is keel's; the saved plugin options (`board/scripts/options.sh`) | Its own upgrade test passed (`upgrade-merge.spec.ts`, 4 of 4: the old daemon's updater gets over, an unchanged board isn't restarted, going back is left alone). Was looking at failures in `board/src`'s full run. |

- Checked by me right after stopping: every changed shell, `.mjs` and JSON file parses; `tsc --noEmit` is clean in `scripts`, `board/src` and `board/web`; the copies of `keel-home.sh`, `keel-home.mjs` and `keel-home-move.mjs` are identical. The full test suites have **not** been run on this state.

## Key Decisions Made

By the user:
- The command becomes `keel board`; the old `keel-board` keeps working for a while.
- The data and config folders move too, in this release.
- What is only there for older code is removed later, together with the leftover Codex proxy clean-up (`docs/backlog.md`, "Remove what the merge of keel-board into keel left for older code").
- The user turns Keel off on both Macs before the push, so the Macs updating by themselves is no worry.

By me:
- The rename goes out in the same release as the merge.
- The `~/.local/bin/keel-board` shim stays written for plugin `keel-board` (not `keel`), so going back to an older keel needs no rewriting. Step 2's agent was told to set this; check it.
- `keelPluginsApplied` keeps a leftover `keel-board@keel`, because every reader compares the two lists as they are. Nothing may gate on it.
- `options.sh` was begun by step 2's agent and handed to step 3's.

## Deviations from Plan

- The data move is one atomic swap of the folder with a prepared link (perl, `renameatx_np`), not a rename followed by a link. I tried it with a process writing to the old path: no write failed.
- Steps 2 to 5 were built side by side, not one after the other.

## Uncommitted Changes

Everything: about 440 moved files, about 145 changed and 10 new ones. No version is raised yet. Don't stash, reset or check out anything. `docs/backlog.md` and `docs/keel-board-merge-plan.md` belong to this work. In `~/git/ks`, still held on purpose: `plugins/ks-master/skills/pr-review/SKILL.md`, `plugins/ks-master/README.md`, `docs/claude-code-vs-codex.md`.

## Known Issues

- Failures last seen: in `board/src`, tests that still expect `~/.keel/plugins/keel-board/data` (`trymode-shell.test.ts`), and "bootstrap.sh: a run that ends right after the move still loads the daemon again". **Look at the second one closely:** it may be a real fault where a Mac is left without its daemon. In `project-sh.spec.ts` (line 737) and `web/test/tryMode.test.ts:24` the old path is still expected.
- `loginExec (real)` fails only under load; alone it passes.
- Four tests in `upgrade.spec.ts` failed after step 1, since they expect a separate keel-board copy. They start from releases before Keel had its own copies. Not rechecked.
- `claude plugin test plugins/keel` now also picks up the board's `*.test.ts` files and can't load them. It already ended with an error before (`codex-only.test.ts`). Not decided.
- About 370 mentions of `keel-board <sub>` inside `plugins/keel/board/**` still have to become `keel board`. Strings that programs match on stay (plan, decision 3).
- A Mac on the new keel may put keel-messaging on a list without keel-board; a Mac still on the old keel reports that as a conflict until it is updated.
- The user's own sandbox entries and `codex-try.sh` (repo root, ignored by git) name `plugins/keel-board/bin/keel-board-dev`; the path is now `plugins/keel/board/bin/keel-board-dev`.
- How the other Mac runs Keel isn't known: `keel setup version` there before the release.

## Resume Point

1. **In the same session** (`keel-45c`, id `0e148e77-5ef4-4bae-b7d7-4d4b733be9b4`): message each agent by its id with `SendMessage`; it goes on from its own history. Tell each one it was stopped mid-run, that the other two are going on as well, and to look at the current files before editing. **In a new session,** or if that doesn't work: start new Sonnet agents (high effort). The brief is the first message in `~/.claude/projects/-Users-jassu-git-keel/0e148e77-5ef4-4bae-b7d7-4d4b733be9b4/subagents/agent-<id>.jsonl`, and the work so far is in the tree.
2. When all three have reported, run the suites at the same time: `npm test` in `plugins/keel/board/src`, `plugins/keel/board/web` and `plugins/keel/scripts`, plus keel-messaging's tests and `npm run test:codex`. Before the merge: 1,013 passed and 1 skipped, 254, and 655.
3. Read the data move and the update part myself; they carry the most risk.
4. Rename the last `keel-board <sub>` texts inside `board/`.
5. The rest of the upgrade test (plan, step 6): both apps, Codex only, keel's copy failing, a move cut off halfway, going back, and no notice coming twice while the old install is still on.
6. One review (Opus or Fable: this is a big architectural change), one round of fixes.
7. Bring CLAUDE.md, RELEASES.md and the READMEs in line, raise the versions (keel 2.54.0 with `board/`'s manifest, keel-master, keel-messaging), then the user tries it on this Mac in dev mode.
8. Release only when the user says "push". Before that, give the commands for turning Keel off (plan, "The release").

The user follows along in the Inbox thread "Merge keel-board into keel" (`msg_01MAMJJ6YTCEFKDN978Q2NTJZ6`); keep its checklist current.

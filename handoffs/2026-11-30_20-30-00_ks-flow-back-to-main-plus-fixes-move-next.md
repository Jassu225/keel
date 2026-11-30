---
date: 2026-11-30T20:30:00+05:30
git_commit: 9b58ce4 (on top of 5d2abf5 and the variant commit 41c4f85); pushed to jassu
branch: multi-project
task: ks-flow for more than one Mac = one shared Firestore (spec sections 39 and 40). ks-flow is main's 0.9.2 plus eleven fixes and a small store move (0.10.0); the link parts are out of the ks plugin; one check round done and its High fixed; docs done. Next: the owner's word on the commit, then the two-Mac try.
---

# Handoff: ks-flow back to `main` plus fixes; the store move is next

> **Read first, in this order:**
> 1. This file.
> 2. `docs/ks-flow-links-spec.md` **section 40** (the design, the kept list, the move, the slices, and the "as built" blocks 40.5 and 40.6). Section 39 is the owner's decision. Sections 1 to 38 are history.
>
> This replaces `2026-11-30_18-30-00_ks-flow-shared-firestore-for-multi-mac.md`. Its working rules still hold (short form below).

## Where things stand

- **The design decision (designer, section 40):** `main`'s ks-flow 0.9.2 already is what the owner decided in section 39 (several Macs on one shared flat Firestore, one Mac on PocketBase). So the link build was not stripped down: `plugins/ks-flow` and `plugins/ks-master` were put back to `main`'s content, and a short list goes on top. The link build lives only in the variant commit `41c4f85`.
- **Flat layout, `schemaVersion` 1.** No per-Mac parts, no first-start copy, gate, mark, `recopy`, no links, doors or Tailscale, no take-over, no hand-over rule, no `.env`-wins rule. Updating a Mac from 0.9.2 moves no data.
- **Done, uncommitted** (the ks-flow reset is staged; everything after it is unstaged):
  - Slice V: `git restore --source=main --staged --worktree -- plugins/ks-flow` and the same for `plugins/ks-master`; marketplace file: ks-flow 0.9.2, ks-master 0.1.1.
  - Slice X: eleven fixes ported onto `main`'s code (list and details: spec 40.2 and 40.5).
  - Slice W: every link-build hunk outside `plugins/ks-flow` back to `main`'s text (`ks-setup`, `ks-config.sh`, `ks-setup.spec.ts`, `worktree.ts`, `peer-name.sh`, rules, setup and config skills, scripts README, root `CLAUDE.md`); multi-project step 1 untouched (spec 40.6).
- **Suites, measured by the designer after the slices:** `plugins/ks-flow/src` 326 tests, all pass, type check clean; `plugins/ks-flow/web` 7 tests, all pass, type check clean, `next build` compiles; `plugins/ks/scripts` 146 tests, 145 pass (the one failure is the old shim test, "shims: rewrites the v2 shims…").
- **How the kept list was made:** three inventories of the branch against `main`, then (after the owner's side agent pointed out that `daemon.ts` had only been skimmed) a line-by-line pass of the `daemon.ts` diff and of the 25 other modified files under `src/`, which added fixes 9 to 11 and found nothing else. The board's modified files were read in full by the first inventory; its new link-only files were not.
- **Never tried on real hardware:** the eleven fixes, and the move once built. `main`'s code itself runs on the owner's two Macs.

## Since this file was first written (same day)

- **Slice Y is built:** `ks-flow store-switch --go --project <id> --credentials <key.json>` (spec 40.3, 40.7), `migrate-store` gone, ks-flow 0.10.0. The owner chose the smaller move in the Inbox.
- **Round 23 is done** (the one check round; spec 40.8): the revert and the eleven fixes read clean; in the move one High and several smaller findings. Fixed: an absolute key path, reading again after the yes, **the move only adds** (no "replace when newer"; the designer's choice, the owner is asked whether they want the old rule back), `DB_PROVIDER` written last, the `.env` read back after `ks-setup`. L3 to L7 are logged, not fixed. No second round.
- **A slice deleted four cases from `bin/ks-flow`** (`stop`, `restart`, `set-project`, `install-daemon`); the designer found it reading the diff and restored them. Lesson: after every slice, read `git diff main --numstat` for files the slice touched; no test reads the shell scripts.
- **Docs are done for what changed** (`RELEASES.md`, ks-flow README, root `CLAUDE.md`, the setup skill, a note in the design file).
- **Suites after the last change:** `plugins/ks-flow/src` 361, all pass; `web` 7, all pass; `plugins/ks/scripts` 147, 146 pass (the old shim test).

## Next steps

1. **Committed and pushed on the owner's word (2026-11-30):** `5d2abf5` (ks-flow and ks-master back to `main`, the link parts out of `ks`) and `9b58ce4` (the eleven fixes, the move, the docs), on top of `41c4f85`; pushed to `jassu` only, not to `origin`. The owner also confirmed "only add". This line itself is an uncommitted edit of the handoff: let it ride with the next commit.
2. **The two-Mac try:** both Macs on the branch from `jassu`. They are both on Firestore already, so the move command is not part of that try; it needs a Mac (or a throwaway data folder) on PocketBase.
3. Later, not this work: multi-project step 3 (ks-flow reads the project list; decision 4's one-time migration of card ids, backup paths and time-log names).

## Open with the owner

Inbox thread **"Multi-project KS"** (`msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`):

1. Nothing new: the commit question and the "only add" choice were answered (yes, two commits, push to `jassu`; only add).
2. `msg_01M8K1SGQQMVQXVJC08Q5KPZ2A/q-8df27154`: the read-only Neon role, from earlier.

## Working rules (short)

- This session designs; subagents write code (Sonnet, high effort; Opus only for a complicated slice, and say why); the designer reruns every suite after each slice and writes an "as built" block into the spec.
- Never run a daemon, a board, a real store, `bootstrap.sh` or `tailscale` from a session. Tests that spawn a process set `KS_MEMORY_DIR=` empty and throwaway `HOME`, `KS_CONFIG_DIR`, data folder.
- Bare git commands (start with `git`, one per call). Commit and push only on the owner's word.
- Docs stay paused until everything works (reverting text to `main`'s is not a docs pass). Reports to the owner in the Inbox thread in plain words. Caveman mode for chat only.
- Checks: `cd plugins/ks-flow/src && KS_MEMORY_DIR= npm test` and `npx tsc --noEmit -p .`; `cd plugins/ks-flow/web && npm run typecheck && npm test && npx next build`; `cd plugins/ks/scripts && npm test`; `/bin/bash -n` on `plugins/ks-flow/bin/ks-flow`, `plugins/ks-flow/scripts/bootstrap.sh`, `plugins/ks/scripts/ks-setup`, `plugins/ks/scripts/lib/ks-config.sh`. npm may need `--cache "$TMPDIR/npm-cache"`.

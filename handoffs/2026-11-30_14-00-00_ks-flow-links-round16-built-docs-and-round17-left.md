---
date: 2026-11-30T14:00:00+05:30
git_commit: 6463071
branch: multi-project
task: ks-flow links (decision 12 of the multi-project design). All code from review rounds 14, 15 and 16 is built and tested in the working tree, uncommitted. Left - a docs pass, two small code points, then round 17 to the checking session. The owner decides the commit and tries it on two Macs
---

# Handoff: ks-flow links, round 16's code built; a docs pass and round 17 are left

> **Read first, in this order:**
> 1. This file.
> 2. `docs/ks-flow-links-spec.md`: the "State" block at the top (its counts are older than this file: trust this file), then sections **26** (round 16: findings and the decision on each), **27** (back to 0.9 after a trial), **29** and **30** (what was built last). For the design as a whole: 13 (each Mac in its own part of Firestore), 17 (becoming the master), 25 (the move; section 30 replaces its gate, undo, `--yes` and outbox parts). Sections 20 and 21 describe an automatic store switch that was taken out.
> 3. `docs/multi-project-design.md`: decision 12 in the table, and the last section.
> 4. `plugins/ks-flow/README.md`: "Several devices". **It is behind the code** (see "Left to do", 1).
>
> This file replaces `2026-11-30_02-40-00_ks-flow-links-round16-out.md`. The handoff `2026-11-29_18-43-22_…` is still right about step 1 (committed as `6463071`), the Neon guard and the older working rules.

## Where things stand

- **Step 1 is committed**: `6463071` on `multi-project`. Not pushed.
- **Everything after it is uncommitted** in this worktree (about 120 changed files, about 125 new ones). **The owner has not asked for a commit of it.**
- **Checks, run by the designer after the last slice:**
  - `plugins/ks-flow/src`: `KS_MEMORY_DIR= npm test` 903 pass, 0 fail; `npx tsc --noEmit -p .` clean.
  - `plugins/ks-flow/web`: `npm run typecheck` clean; `npm test` 71 pass. `npx next build` passed in the last slice.
  - `plugins/ks/scripts`: 166 tests, 165 pass. The one failure is the old `lib/ks-setup.spec.ts` "shims: rewrites the v2 shims…".
  - `/bin/bash -n` clean on `plugins/ks-flow/bin/ks-flow`, `plugins/ks-flow/scripts/bootstrap.sh`, `plugins/ks/scripts/ks-setup`, `plugins/ks/scripts/lib/ks-config.sh`.
- **Versions on the branch only:** ks-flow 0.10.0, ks 1.5.1, ks-master 0.1.2, ks-karmasuite 0.1.0, ks-suite 1.1.0.
- **Never tried on real hardware:** two real Macs; Tailscale itself; the first-start copy, the mark, `unmark` and `recopy` on a real Firestore; a real store move (its stop and start, launchd, bootstrap); a daemon holding on a real Mac; a master take-over between two real Macs. No test starts `daemon.ts`, and nothing reaches Firestore or its emulator.

## What the owner decided (chat and Inbox, 2026-11-29 and 30)

- The communication moves out of the database, the way Plannotator links Inboxes; Tailscale only for now; PocketBase and Firestore equal; the existing data is ported.
- "You design only"; subagents write the code (Opus high or Sonnet high).
- Notes, reminders and Briefing live **on the master Mac only**.
- The store: PocketBase by default, the user can switch to Firestore, one choice "for all projects in all connected systems".
- **"One command per Mac is how it should be"**: a Mac never moves to the chosen store by itself. The automatic version is not to be built again.
- ks-works: "I am not sure; check its code". Checked (spec section 28): it uses only its own collection `slack_user_tokens`. Nothing of ks-works holds up 0.10.

## What is built (all in the working tree)

1. **Links** (`plugins/ks-flow/src/lib/peer/`): door, link codes, follower, last copies, the queue for a Mac that is away; `ks-flow link --offer | <code> | --list`, `unlink`.
2. **Each store holds one Mac's rows.** On Firestore under `ksFlowDevices/<deviceId>/…`; the first-start copy from the old layout (`first-copy.ts`), read back, then the mark by a release build; `ks-flow port-store unmark | mark`; a branch build never marks. The copy gate (`copy-gate.ts`): nothing writes into a part before the copy is done, and a held write fails loudly.
3. **Back to 0.9 after the copy is caught** (`recopy.ts`): the daemon holds (`store:recopy`) and `ks-flow port-store recopy` copies again with the old layout's rows winning.
4. **The master Mac**: take-over (`master-takeover.ts`, the op `person.export` with `complete`), notes that waited for the old master (`peer/person-queue.ts`), a take-over from an incomplete set only adds.
5. **`ks-flow port-store export | import | unmark | mark | recopy`.** `ks-flow migrate-store` is retired.
6. **The store move** (`store-switch.ts`, `move-lock.ts`, `move-journal.ts`): `ks-flow store-switch --go | --back` in a terminal only (no `--yes`), `--status`. A lock (`store-move.lock`) that the daemon, the board and every CLI respect; a journal written before each act; one undo (`undoFromJournal`) for failure, Ctrl-C, `--back` and a move that stopped half way. Each store carries `meta/port` and `meta/left`; a daemon on a store it left holds (`store:left`).
7. **One rule for reading `.env`** in the daemon, the board, `bootstrap.sh` and `ks-config.sh`; for the store names and the key file's name a line in the data folder's `.env` wins over the environment.
8. **Commands run only when handed over**, with a digest of the command and its arguments.
9. **Clocks**: `hello` carries the door's time; more than five minutes apart raises `clock:<deviceId>`.
10. **The board** (`plugins/ks-flow/web/`) and the doctor's checks (`ks-flow:door`, `links`, `master`, `store`, `device`).

## Left to do, in this order

1. **Docs pass 3.** The docs describe the state before round 16's code. What is false now is listed in spec sections 26 (part 2a, items 3 to 12; "Round 16 part 1 as built"), 27, 29 and 30, and at the end of the last four subagent reports (their "doc sentences" lists are summarised in those sections). In short:
   - the move: terminal only, no `--yes`; the lock and `store:moving`; the journal (`store-switch.json` v2); the gate closes at step 3; Ctrl-C undoes; after a cut-off move the way on is `--back`; no `outbox-not-sent/`; `removed-<time>.json` holds `{ removed, replaced }`; the probe reads every collection; the stronger guards;
   - `ks-flow port-store recopy`, `store:recopy`, and in "Updating from 0.9": **try the branch with `FIRESTORE_ROOT=ksFlowTrial` in the data folder's `.env`, and remove the line before going back to 0.9 or updating for real** (the owner was told this in the Inbox);
   - `ks-flow migrate-store` is retired; the by-hand recipe;
   - `exact` is reached from three places (the move, a take-over from a linked old master whose set is complete, `recopy`); the `add` mode; `merged` and `incomplete` in `master-takeover.json`;
   - a command's digest; "changed after it was handed over";
   - the take-over applies waiting notes before it is `done`;
   - the clock rule (from the hello, both directions, neutral wording);
   - the `.env` rule and the pinned names; `device.json`'s `store` is display only;
   - the files table, the Errors table, the commands table, "Not tried yet" (say exactly what the tests are: see spec section 26 part 2a item 11, and section 30's list of what could not be tested);
   - **the README must say: do not run `ks-flow store-switch --go` on real data before it was tried on a Mac whose data can be lost.**
   Brief it like the two earlier docs passes: no sentence unchecked against the code; a self-check line per item; the grep accounting. Sonnet high did both.
2. **Two small code points** from the last slice (spec section 30, "Left open"): an empty `DB_PROVIDER=` line must count as no line (today it is refused); and decide whether bootstrap's append of the PocketBase admin lines to `.env` can race a move's rewrite (not decided). One small Sonnet slice, or with the next fixes.
3. **Round 17 to `ks-7c`**: a frozen snapshot (`git diff 6463071 --binary --output=<file>` plus a tar of `git ls-files --others --exclude-standard`, both in the scratchpad), with what changed since round 16 and what to look at first: the move under a kill at every act; the lock held against the daemon, the board and the CLIs; `recopy`; the complete-set rule; the `.env` rule in bootstrap. Reply to the `from` address of its last message with `SendMessage`.
4. Then decide each of its findings as the designer, write the decisions into the spec as a new section, hand the fixes to a subagent, run every suite again yourself.

## Open with the owner

Inbox thread **"Multi-project KS"** (thread id `msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`). The last message sent from this worktree is `msg_01M8N2A0V07NQ0R0ZSJD7MEXFF` (it told them not to run `--go` on real data yet).

1. **A commit of this work.** Theirs to ask for.
2. **Their try on two Macs**, from the branch, with `FIRESTORE_ROOT=ksFlowTrial` in each Mac's ks-flow `.env`. No store move is needed for it. "Updating from 0.9" in the README is the order (after the docs pass).
3. The read-only database role for Neon (`msg_01M8K1SGQQMVQXVJC08Q5KPZ2A/q-8df27154`, open), and the older handoff's "Open with the owner", 2 to 6.

## Known issues and limits

- Everything under "Never tried on real hardware". The store move has the most findings of all three review rounds and is the part that can be tested least from a session.
- PocketBase's `device_commands` table can be read and written locally without a key; what protects it is the hand-over rule with its digest.
- Announcements of commands live in memory: one that came through the door and had not run when the daemon restarts is refused and is posted again.
- A Mac marked `incomplete` passes on only adding take-overs, so a note deleted there can come back on the next master.
- If every note is deleted on the new master and the master is switched back, the old master's notes return.
- A Firestore write that timed out during a move can land after the undo looked; the daemon then holds with `store:left`.
- A lock whose pid was reused by another `store-switch` process is deleted by hand.
- `docs/multi-project-design.md` section 3 (step 3, the project id in card ids) still speaks of a shared store format and a backfill; not rewritten.

## What went wrong once, and the rule from it

A subagent's smoke daemons inherited `KS_MEMORY_DIR` from the shell and ran the shared-memory sync on the owner's real `~/git/claude-memory`. Since then every brief says: start no daemon; a test that spawns a process sets `KS_MEMORY_DIR=` empty and throwaway `HOME`, `KS_CONFIG_DIR`, `KS_FLOW_DATA`, and stops it in the same test; never run `bootstrap.sh` as a whole.

## How a slice is handed to a subagent

Each brief had: the background in a paragraph; "read first" (the spec sections and the files); the items, each with the tests it must leave; hard limits (never a real store, data folder, `.env`, launchd, Tailscale; which folders may be touched; no docs in a code slice; no commit); how to check (the commands and the baseline counts); "when in doubt" (design doubts go to the top of the report); the report's sections. Afterwards the designer runs every suite again, writes an "as built" block into the spec, and answers the subagent's questions there.

## How to check a change

- `cd plugins/ks-flow/src && KS_MEMORY_DIR= npm test` and `npx tsc --noEmit -p .` (this worktree has `node_modules`; npm itself needs `--cache "$TMPDIR/npm-cache"`).
- `cd plugins/ks-flow/web && npm run typecheck && npm test`, and `npx next build`.
- `cd plugins/ks/scripts && npm test` and `npx tsc --noEmit -p .`.
- `/bin/bash -n` on the four shell files named above.
- Never run a daemon, a board, a real store, `bootstrap.sh` or `tailscale` from a session. A hand-run `plugins/ks` script needs `env -i` with a throwaway `HOME` and `KS_CONFIG_DIR`, and `/bin/bash`.

## Working rules the owner has set

- The session designs; subagents write the code. The designer runs every suite again after each slice.
- Bare git commands (start with `git`, one per call, no `-C`, `cd`, pipes or `&&`). Commit and push only on the owner's word; a push goes to `jassu` first, then the same state is force-pushed to `origin`.
- Nothing of one project in `plugins/ks`. Reports to the owner in the Inbox thread in plain words; a decision that is in the Inbox stays there. Never edit the owner's settings.
- Caveman mode for chat replies only; Inbox messages, code, commits and docs are written normally.

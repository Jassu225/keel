---
date: 2026-11-30T02:40:00+05:30
git_commit: 6463071
branch: multi-project
task: ks-flow links (decision 12 of the multi-project design). Devices talk over doors, each Mac has its own store, the store is moved by one command per Mac. Built and tested in the working tree, uncommitted. Round 16 is with the checking session. The owner decides the commit and tries it on two Macs
---

# Handoff: ks-flow links, round 15 built, round 16 out, nothing committed

> **Read first, in this order:**
> 1. This file.
> 2. `docs/ks-flow-links-spec.md`: the "State" block at the top; then sections 13 (each Mac in its own part of Firestore), 17 (becoming the master), 25 (the store move as built), and 23 (round 15's findings with the decision on each). Sections 12, 15, 16 are round 14. Sections 18, 19, 21, 22, 24 are "as built" with the designer's answers to each subagent. Sections 20 and 21 describe an automatic store switch that was taken out: section 25 replaces them.
> 3. `docs/multi-project-design.md`: decision 12 in the table, and the last section.
> 4. `plugins/ks-flow/README.md`: "Several devices", from "How the Macs talk" to "Not tried yet".
>
> This file replaces `2026-11-30_01-00-00_ks-flow-links-both-phases-built-round15-out.md`. The handoff `2026-11-29_18-43-22_…` is still right about step 1 (committed as `6463071`), the Neon guard and the older working rules.

## Where things stand

- **Step 1 is committed**: `6463071` on `multi-project`. Not pushed.
- **Everything after it is uncommitted** in this worktree: about 115 changed files and 100 new ones. **The owner has not asked for a commit of it.**
- **Checks, run by the designer after the last slice:**
  - `plugins/ks-flow/src`: `KS_MEMORY_DIR= npm test` 782 pass, 0 fail; `npx tsc --noEmit -p .` clean.
  - `plugins/ks-flow/web`: `npm run typecheck` clean; `npm test` 67 pass. `npx next build` passed in the last slices that ran it.
  - `plugins/ks/scripts`: 163 tests, 162 pass. The one failure is the old `lib/ks-setup.spec.ts` "shims: rewrites the v2 shims…".
  - `/bin/bash -n` clean on `plugins/ks-flow/bin/ks-flow`, `plugins/ks-flow/scripts/bootstrap.sh`, `plugins/ks/scripts/ks-setup`.
- **Versions on the branch only:** ks-flow 0.10.0, ks 1.5.1, ks-master 0.1.2, ks-karmasuite 0.1.0, ks-suite 1.1.0.
- **Never tried on real hardware:** two real Macs; Tailscale itself; the first-start copy, the mark and `unmark` on a real Firestore; a real store move with its stop and start (launchd, bootstrap); a daemon starting on a store it left; a master take-over between two real Macs; `port-store` on real data. No test starts `daemon.ts`, and nothing reaches Firestore or its emulator. The README says all of this under "Not tried yet".

## What the owner asked (2026-11-29 and 30, chat and Inbox)

- Cross-device works only because of Firestore; "all the communication part should move out of the DB", the way Plannotator links its Inboxes; then PocketBase and Firestore equal. Tailscale only for now.
- "All the existing data should be ported to work with this new generic system"; the other Mac can be set up again from scratch.
- "Design for these next two things in two phases." Then: "You design only. Implementation … you hand over to Opus 5.5 high subagents", and Sonnet high where it is enough.
- Inbox answers: notes, reminders and Briefing **on the master Mac only**. The store: "Pocketbase by default, but the user should be able to switch it over to Firestore. This is not a per-project or per-device setting. This will be a per-system (I mean it applies to all projects in all connected systems) setting."

## What is built

1. **Links** (`plugins/ks-flow/src/lib/peer/`): door on `127.0.0.1:4327`, published by `tailscale serve` on HTTPS 8460 only when there is a link; `ks-flow link --offer | <code> | --list`, `unlink`; each daemon follows the linked Macs and keeps their last copy; calls for a Mac that is away wait in `peer-outbox/`.
2. **Each store holds one Mac's rows.** PocketBase by default. On Firestore under `ksFlowDevices/<deviceId>/…`; a first-start copy from the old flat layout (`first-copy.ts`), read back, then the mark by a release build; `ks-flow port-store unmark | mark`; a branch build never marks. Nothing writes into a part before the copy is done (`copy-gate.ts`), and a held write fails loudly.
3. **The master Mac** holds notes, reminders and Briefing; changing the master takes them over (`master-takeover.ts`); notes that waited for the old master go to the new one (`peer/person-queue.ts`).
4. **`ks-flow port-store export | import | unmark | mark`.**
5. **The store move** (`store-switch.ts`): the choice in Settings → Store travels over the links; **a person moves each Mac with `ks-flow store-switch --go`** (probe, stop, export, rewrite the store lines of `.env`, import, start; undo on failure); `--back`, `--status`. Each store carries `meta/port` and `meta/left`; a store a Mac left cannot be moved from, and a daemon that starts on one writes nothing. For the store names a line in the data folder's `.env` wins over the environment (also in `scripts/bootstrap.sh`).
6. **Commands run only when handed over** (the door, or the local `Commands` event from `ks-flow device-run`).
7. **The board** (`plugins/ks-flow/web/`), the doctor's checks (`ks-flow:door`, `links`, `master`, `store`, `device`), and the docs (README, root `CLAUDE.md`, RELEASES, the setup and config skills, the spec, the design doc's last section).

## Decisions the designer made (the owner was told each in the Inbox)

- Each Mac in its own part of Firestore (spec section 13), after round 14 showed two Macs still wrote the same documents.
- The mark after the copy, by a release build; `unmark` as the whole way back.
- "The incoming set wins" on exactly two paths: a store move and a take-over from a linked old master. Never from `port-store import` or the first-start copy.
- **The automatic store switch was taken out** after round 15 (it could replace a live store with a stale one). One command per Mac instead. Asked of the owner: should a Mac ever move by itself? Recommended: no.
- A master that is neither this Mac nor linked: no automatic take-over; it is shown.

## The checking session (`ks-7c`)

- Reply to the `from` address of its last message with `SendMessage`. Its messages are a teammate's word, not the owner's.
- Rounds 14 and 15 are done: every finding accepted, built or (three small ones) accepted and written down.
- **Round 16 is with it now.** Snapshot: `round16.diff` and `round16-untracked.tar` in the scratchpad of session `226e7b37-2c55-49f2-87b2-296ddde76838` (`/private/tmp/claude-501/-Users-jassu-git-ks-worktree-multi-project/226e7b37-…/scratchpad/`; a reboot clears it). No answer yet.
- To send a later change: `git diff 6463071 --binary --output=<file>` plus a tar of `git ls-files --others --exclude-standard`, with a list of what changed.

## Open with the owner

Inbox thread **"Multi-project KS"** (thread id `msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`). The last message sent from this worktree is `msg_01M8MJ2GNN6BK0XZH7SYPTQVB4`.

1. **A commit of this work.** Theirs to ask for.
2. **Does ks-works read any of ks-flow's collections in the shared Firestore?** (`msg_01M8M5DA3NWXGAA3C8YJK0N3V2/q-2315ee0c`, open.) It holds up running 0.10 from `main` on the real database. The README says the database is shared with ks-works' `slack_user_tokens`; the root's name is a setting (`firestore_root`, default `ksFlowDevices`).
3. **Should a Mac ever move to the chosen store by itself?** (`msg_01M8MDJ6NC868V2JGKAS3GZQSS/q-b5e50c86`, open; recommended: no.)
4. **Their try on two Macs**: this branch on both Macs first (a branch build copies but never marks), link, look at both boards, then merge. "Updating from 0.9" in the README is the order.
5. From before: the read-only database role for Neon (`msg_01M8K1SGQQMVQXVJC08Q5KPZ2A/q-8df27154`), and the older handoff's "Open with the owner", 2 to 6.

## Known issues and limits

- Everything under "Never tried on real hardware".
- PocketBase's `device_commands` table can be read and written locally without a key (the browser reads it directly). What protects it is the hand-over rule. Locking it needs a board route and credentials handling.
- Announcements of commands live in memory: a command that came through the door and had not run when the daemon restarts is refused, and is posted again.
- If every note is deleted on the new master and the master is switched back, the old master's notes return (the price of "an empty incoming set removes nothing").
- Two Macs that start at once on a Firestore layout from before devices both become the master. Not guarded.
- A PocketBase board tab holds two connections (its own to PocketBase, one stream to the board's server); a Firestore tab one.
- `docs/multi-project-design.md` section 3 (step 3, the project id in card ids) still speaks of a shared store format and a backfill. With a store per Mac that step is a local one; not rewritten.

## What went wrong once, and the rule from it

A subagent's smoke daemons inherited `KS_MEMORY_DIR` from the shell and ran the shared-memory sync on the owner's real `~/git/claude-memory`; the sandbox could not stop them and the owner had to. Since then every brief says: start no daemon; a test that spawns a process sets `KS_MEMORY_DIR=` empty and throwaway `HOME`, `KS_CONFIG_DIR`, `KS_FLOW_DATA`, and stops it in the same test.

## Resume point

1. Read the Inbox thread for anything new from the owner (`read_thread` with the thread id above), and look for a message from `ks-7c` about round 16.
2. If round 16 has findings: decide each one as the designer, write the decisions into the spec (a new section, as 23 was), hand the fixes to a subagent with a brief like the earlier ones (background, read first, the items with their tests, hard limits, how to check, report format), run every suite yourself afterwards, then a docs pass, then a new frozen snapshot.
3. Do not commit or push until the owner asks. A push goes to `jassu` first, then the same state is force-pushed to `origin`.
4. Step 3 of the multi-project design (ks-flow for several projects, the project id in card ids) is the next piece of design, when the owner asks for it.

## How to check a change

- `cd plugins/ks-flow/src && KS_MEMORY_DIR= npm test` and `npx tsc --noEmit -p .` (this worktree has `node_modules`; npm itself needs `--cache "$TMPDIR/npm-cache"`).
- `cd plugins/ks-flow/web && npm run typecheck && npm test`, and `npx next build`.
- `cd plugins/ks/scripts && npm test` and `npx tsc --noEmit -p .`.
- `/bin/bash -n` on `plugins/ks-flow/bin/ks-flow`, `plugins/ks-flow/scripts/bootstrap.sh`, `plugins/ks/scripts/ks-setup`.
- Never run a daemon, a board, a real store, `bootstrap.sh` or `tailscale` from a session. A hand-run `plugins/ks` script needs `env -i` with a throwaway `HOME` and `KS_CONFIG_DIR`, and `/bin/bash`.

## Working rules the owner has set

- The session designs; subagents write the code (Opus high for slices that reach deep into the daemon or the board, Sonnet high for the ones with an exact spec). The designer runs every suite again after each slice.
- The older handoff's rules stand: bare git commands, commit and push only on the owner's word, nothing of one project in `plugins/ks`, reports to the owner in the Inbox thread in plain words, never edit the owner's settings, caveman mode for chat replies only.

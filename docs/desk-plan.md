# Desk: one page for what needs you

Owner's decisions (Inbox thread "Notes backfill, Briefing + Daily log as one
page", 2026-12-01):

- Briefing, the Daily log and Notes become **one page, Desk**.
- Every entry is a **Briefing item**: a due time that escalates calm → warm →
  hot → overdue; the sections Next up, Overdue, Hot, Quick replies, Due today,
  Later, Worth knowing; agent evidence; only the user archives.
- An item comes **from Slack** (the master's pass, or a Slack link the user
  pastes) or is **typed** by the user. There are no personal items, and old
  personal notes stay hidden in the store.
- **Every project shows Desk.** The Slack pass and pasting Slack links work only
  where Briefing is on and the project's profile names Slack as a source.
- The Daily log goes: log-in and log-off are stashed, and old daily logs stay
  in the store untouched (owner, same thread).

Release: keel-board 0.14.0 and keel-master 0.3.0. The store's data format goes
from 2 to 3, because a typed item has no Slack `source` and the 0.13 Briefing
page reads `item.source.*`. An older device goes read-only until it updates
(within the hour, or `keel-setup update`).

## Store

1. **`BriefingItemDoc` gains `projectId`, and `source` becomes optional.**
   - A typed item has no `source`, with `createdBy: 'you'` and `dueRule: 'manual'`.
   - The tag on the card comes from the data: `source` present = Slack, absent =
     Typed. No new field is needed.
   - Collection and table names stay (`briefingItems` / `briefing_items`). Only the
     page is renamed, so nothing has to be moved.
2. **Ids:**
   - Slack items: as today (one card per thread).
   - Typed items: `typed:<uuid>`, through `itemUid`.
3. **`SCHEMA_VERSION` 2 → 3** (`src/lib/versioning.ts`).
4. **Daily logs and runs are unchanged.** Runs stay with the master project.

## Which projects use Slack

5. **The daemon writes each followed project's profile `sources` into that
   project's store row** (`projects/<id>.sources`), using the same profile lookup
   as `keel` (`lib/profile.ts`).
   - It rewrites them only when they change.
   - The board reads `slack` from the row, so a Mac that doesn't follow the
     project still knows.

## Briefing CLI (`keel-board briefing …`)

6. **`add` stamps `projectId` from the current folder's project**, and refuses
   outside a followed project. The master runs in its project's checkout, so its
   items land in that project.
7. **`context` and `find` read only that project's items.** `evidence` works on
   any item, typed ones included, so any session can add evidence.

## Board: the Desk page (`/desk`)

8. **Built from today's `BriefingPage`, filtered to the selected project.** Each
   card shows a small **Slack** or **Typed** tag.
9. **`+ Add`:**
   - **Typed:** text, with an optional due time. Without one, the item is
     `kind: 'fyi'`: it sits in Worth knowing and never passes warm.
   - **Slack link:** only where Briefing is on and the project uses Slack. It is
     resolved as Notes did, by `conversations.history` / `replies`. If a card for
     that thread already exists, the link is added to it as evidence instead of a
     second card.
10. **Typed items can be edited** (text, due). Slack items stay as the master
    wrote them. Due changes and archiving keep their existing dialogs and routes.
11. **No Daily log on Desk.** Log-in and log-off are stashed (see keel-master
    below), so no new daily logs are written. The existing ones stay in the
    store untouched and nothing shows them. The master card (Brief me, Restart,
    Start) stays on Desk for the master project.
12. **Tabs become Board · Desk · Activity Log · Commands.**
    - `/briefing`, `/daily` and `/notes` redirect to `/desk`.
    - The bell links to `/desk` and still counts hot and overdue items on every
      project.
13. **Removed:** the Notes page and its routes, and the Notes section in Settings.
    - Slack name lookup moves to `/api/desk/slack/names`, and permalink
      resolution to `/api/desk/slack`.
    - Settings → Briefing stays: it controls the Slack pass.

## Daemon

14. **Note reminders end:** the reminders job's `kind: 'note'` branch is removed.
    - Desk items notify the way Briefing items do today: once when hot, once when
      overdue, then a nag at each schedule slot.
    - Per-card custom reminders and pauses are unchanged.

## Moving the old notes (one-off, by hand)

15. **`scripts/one-off/notes-to-desk.ts --project <id> [--dry-run]`**, run once
    from a terminal outside Claude's sandbox, after both Macs run 0.14.0. It only
    adds and never edits or deletes a note, so a second run does nothing new.
    - **Slack notes** (not personal, not in Trash) → Slack items. One card per
      thread; the note's text, link, date and due time are kept.
    - **Plain notes** (not personal, not in Trash) → typed items. A note with no
      due time becomes `fyi`.
    - **Archived notes** → archived items, `resolution: 'done'`.
    - **Personal notes and notes in Trash:** not moved; they stay hidden in the
      store.
    - **Existing Briefing items without a `projectId`** get the named project
      (KarmaSuite).

## keel-master

16. **Stash `log-in` and `log-off`.** They move to
    `plugins/keel-master/stash/skills/`, which Claude Code doesn't load (the way
    `plugins/keel/stash/skills/` works). Kept for later, not deleted.
    - `instructions.md` and `start` drop them.
    - The master's restart after log-off goes too; the restart past 70% context stays.
    - `keel-board briefing daily set|get` stays in the CLI, unused, so a stashed
      skill still works if it comes back.
17. **Skills say "Desk"** wherever they send the user to the board.
18. **No change to what `briefing` writes.** The CLI adds `projectId`.

## Docs and tests

19. **Docs:**
    - `plugins/keel-board/docs/briefing.md`: the Data, Board and Decisions sections.
    - The keel-board README: the Notes, Briefing and tabs sections.
    - The spec's D4 (`docs/ks-flow-multi-project-spec.md`): items now have a project.
    - The `CLAUDE.md` lines on Notes, Briefing and the Daily log.
20. **Tests:**
    - `cli.test.ts`: `projectId` stamped, `context` per project, refused outside a project.
    - `web/test`: Desk per project, the Slack/Typed tag, Slack link gating.
    - The `notes-to-desk` mapping (pure function, tested).
    - The escalation copy check stays.

## Decided without asking (say if any is wrong)

- The collection names don't change (no store move).
- A typed item without a due time is `fyi`: Worth knowing, no escalation past
  warm.
- Notes in Trash and `linear` notes (none exist) are not moved.

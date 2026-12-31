---
name: approve-plan
description: Check the implementation plan of an auto-mode ticket session against the ticket brief, the Phase 1 user context and the Phase 2 research, and answer approve or changes (with reasons) to the session that sent it. Use when a message starting `[auto <unit id>] plan` arrives from a session. The message carries the plan's path and full content.
argument-hint: "[auto <unit id>] plan message"
---

# Approve an auto session's plan

The message's first line is `[auto <unit id>] plan`; the body is the plan file's
path and its full content. The sender is a session working that ticket or unit
with nobody to ask. Your answer decides whether it starts implementing. The plan
may sit on another Mac: work from what the message carries, and add what you can
reach yourself.

Every `keel-*`, `git`, `gh` and `linear` command is the first word of its own
Bash call: no `cd`, `-C`, `env`, pipes, loops or `&&`.

## 1. Gather what the plan answers to

- **The ticket brief:** `linear issue get <id>` when the project's tracker is
  Linear and the id is a ticket; for a unit, the request as the message or the
  card (the unit's card on the board) gives it.
- **Phase 1 user context** and **Phase 2 research:** the plan's References name
  them. Read them only if the worktree is on this Mac (the card gives its path;
  `keel board peers --md` shows the device). If it is not, judge the plan on its
  own "Current State Analysis", the brief and this checkout, and say in the
  answer which inputs you could not check.
- **The code:** when this checkout is the same repository, run `git fetch origin`
  and check on `origin/main` what the plan says exists (the rule "Code" in the
  instructions; this folder's own files may be old). For anything beyond a few lookups, hand it to a subagent
  (read-only) with that rule and the plan's file and symbol claims, and read its verdict, not
  its trail.

## 1b. More context, when a check needs it

When the brief, the plan and the research leave a check open (a business rule,
a decision made in a discussion, a known issue, what the user really asked
for), look further before you answer. Read the project's profile once
(`keel project profile --json`; `{}` when it has none) and use what it names:

- **The knowledge base** (`knowledge.path`): start at its index or grep its
  content for the feature, page, terms and business rules the plan touches,
  then read only the matching concepts. The open issues they list are what the
  "Grounded" check expects the plan to name. A concept without `verified` is a
  lead to confirm in the code, not a fact.
- **The ticket in full:** its comments, attachments and related issues, through
  the tracker source the profile names, often hold decisions the brief leaves out.
- **The discussions linked to the ticket** (the threads in the ticket's
  attachments, or in the unit's `state.yaml` when the worktree is on this
  Mac), when the profile names that source.
- **Every other source** in `sources` whose `can` has `context`, as its `use`
  says, or, when the source has no `use`, as the project rules say.

Hand anything beyond a few lookups to a read-only subagent with the question
the check needs answered, and read its verdict, not its trail. A source the
profile doesn't name is not used; one you cannot reach is named in the answer
as an input you could not check.

## 2. Check

The plan is approved when none of these blocks it:

- **Scope:** every part of the brief and of the user context is planned; nothing
  is added that they do not ask for; "What We're NOT Doing" is consistent with them.
- **Feature consistency** (it wins over a smaller change): where the plan changes how
  a view is filtered, scoped or sorted, everything that acts on that view follows
  (downloads, "open in…" links, totals, bulk actions). That is not an addition nobody
  asked for, and leaving it out blocks the plan, also when an earlier answer of yours
  allowed it. A sibling feature with the same gap is included when cheap, else named
  as an open gap.
- **Grounded:** the files, functions and patterns it names exist as it says
  (research, or a lookup); known issues in its area are named with what the plan
  does about each.
- **P0 requirements:** present; each is one requirement with a test that someone
  can follow in a browser with nothing else (where to start, who is signed in,
  what to do, what they should see); together they cover the brief's acceptance
  criteria. A P0 marked `(no video)` is tested by a query or command instead of
  in a browser; that is fine only when nothing shows on screen. A P0 that cannot
  be run, or a brief criterion with no P0, blocks. So does a P0 that names no
  needs (its data, and a setting, sign-in or tool when it takes one) or leaves
  out how to get one that isn't there yet; something only the user can give is
  fine once the plan says they were asked.
- **Complete:** no open questions; phases small enough to verify one by one;
  automated checks named; migrations and rollbacks considered where the change
  has any.

Style, wording and taste do not block. Mention them as notes in an `approve`.

On a second or later round of the same plan, check that each earlier reason was
addressed and look for new blockers only, not new preferences.

## 3. Answer

Reply the way the message came, or the way its label says (a message to the
sender's Address, the reply to its message; else its row in `keel board peers
--json`, by ticket or peer name). First line of your own text:

- `[auto <unit id>] approve`, then any non-blocking notes; or
- `[auto <unit id>] changes`, then numbered reasons. Each says what is wrong,
  where in the plan, and what would fix it, tied to the brief, the context or the
  research line it contradicts.

If you cannot decide (the brief is ambiguous in a way that changes the plan), ask
the user in the Plannotator Inbox as the instructions say, then answer with the
user's decision. Never edit the plan or the session's files.

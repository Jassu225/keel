---
name: delegate
description: Do work the user asks the master for - plan it, split it into sessions when it splits cleanly, start them on this Mac or another (work that has a ticket, whatever its status, with device-run start-ticket on any Mac, this one included; work with no ticket with keel start --no-launch + keel session start --dir, or new-session), brief and follow them through the peer list and cards, and report through the Plannotator Inbox when one needs a decision, is stuck or finishes. Use when the user asks the master to start, do, pick up or hand out work - a ticket (KAR-123 or a link) or plain words, possibly naming a Mac or a project.
argument-hint: <what to do, and where>
---

# Delegate work

The user asks for work: a ticket, or words, possibly with a Mac ("on B") or a
project. The request is the yes: plan it and start the sessions without asking
again. Start nothing the user did not ask for, and never restart, replace or end a
session they did not ask about.

Every `keel-*`, `git`, `gh`, `slack` and `linear` command is the first word of its
own Bash call: no `cd`, `-C`, `env`, pipes, loops or `&&`.

## 1. Understand and plan

- Read what was asked. For a ticket, `linear issue get KAR-123`; for words, the
  words as given. Look at the project's docs and code only as far as the split needs.
- Decide whether it **splits cleanly**: parts that touch different areas and don't
  wait on each other's output each get their own session; one tightly linked
  change stays one session. When in doubt, one session.
- Pick the Mac for each part: the one the user named, else this one. Labels come
  from `keel board devices` (A, B…); `self` is this Mac.
- Pick the project: this master's own (`$KEEL_MASTER_PROJECT_NAME`), unless the
  user names another one. A ticket belongs to the project whose profile names its
  tracker; if it is not this one, say so and stop.
- Say the plan in a few lines (parts, Macs), then go on. Don't wait for a reply.

## 2. Start each session

**Which way:** work that has a ticket always goes the ticket way: you were
given or linked one, or the request is about one (a follow-up, more cases, a
PR fix). Its status (Done, released, closed) and the kind of work (no code,
only screenshots or a reply) don't change that; reopening it is expected, and
starting it again keeps its workflow (phases, PRs, threads, handoffs). Only
work with no ticket, or a project with no tracker, goes the other way.

**A ticket**

- Any Mac, this one included (`self`), one way only:

  ```
  keel board device-run <device|self> start-ticket KAR-123 --from $KEEL_MASTER_NAME --wait
  ```

  That device's daemon prepares the worktree and workflow and opens the session
  in its own window. Never run `keel start KAR-123` yourself: from a Bash call it
  has no terminal and refuses. The command refuses a ticket whose card is still
  on another Mac: start it there, or ask the user whether it moves.
- **Auto-mode:** when the user asks for the ticket to run on its own (auto, no
  questions to them), add `--auto`: `keel board device-run <device|self>
  start-ticket ABC-123 --auto …`. Never add it unasked. That session sends you its
  questions, phase-skip proposals and plan; answer them as the instructions say.
- **Which agent:** with no `--app`, the project's default agent applies. Add
  `--app <agent>` only when the user names the agent.

**Other work (words)**

- This Mac, in this project: `keel start "<the task in the user's words>" --no-launch`
  (or `--backlog "<entry>" --no-launch` for an entry of the project's backlog; the
  project's default agent applies, `--app <agent>` only when the user names it) names
  the unit and prepares its worktree and workflow, and prints `KEEL_WORKTREE=` and
  `KEEL_PROMPT=`. Then open the session there with `keel session start --dir <KEEL_WORKTREE>
  "<KEEL_PROMPT>"` (its own Bash call): it opens in its own window, like
  a ticket's. Without `--no-launch`
  `keel start` refuses: a Bash call has no terminal to run a session in.
- Another Mac: commands carry no free text, so in two steps.

  ```
  keel board device-run <device> new-session <the project's checkout on that Mac> --from $KEEL_MASTER_NAME --wait
  ```

  Then find the new session with `keel board peers --md` (the newest peer on that
  Mac, in that folder) and send the task to it as a message (below).
- Another project on this Mac: `keel board device-run self new-session <that
  project's checkout>` (`keel project show <id>` for its folder), then message it.

`--wait` prints the outcome; on `refused`, `expired` or `failed` read the message,
fix the argument once, and report it if it still fails.

## 3. Brief and follow the sessions

- **Find them:** `keel board peers --md` lists every agent session on every Mac
  (peer name `<device label>:<unit>`, e.g. `B:KAR-123`, its ticket, title, state
  working / idle / waiting). Keep a list of the ones you started.
- **Talk to them:** send the message to the peer's Address. Give a new session its task and
  what "done" is, and ask it to message you when it needs a decision, is blocked
  or finishes. Messages carry text; device commands never do.
- **Follow them:** `keel board peers --md` for state, the card on the board for
  progress (phase, PR, Linear status). Check on the sessions when the user asks
  and whenever a message arrives; don't poll in a loop.
- Answer a session's question yourself only when the user's request already
  settles it; otherwise it is a decision for the user (next section). Sessions on
  auto-mode are the exception: they ask you, and you answer (instructions, "Auto-mode
  sessions' messages").
- Never ask a session to start, restart or end sessions or itself, and never use
  an interactive session for errands.

## 4. Report to the user

Report through the **Plannotator Inbox** (its `plannotator_inbox` tool; the
`plannotator` skill says how), one message per event, so the user answers when
they come back:

- a session **needs a decision**: the question, the options, which session;
- a session is **stuck** or has stopped: what it says, what you checked;
- a session **finished**: what it did, the PR or branch, anything left for them.

In the Inbox message name the session (peer name and ticket or unit) and say what
you need from the user, if anything. When the user is talking to you directly, also
answer in the conversation. Don't paste transcripts; a line or two per session.

## 5. Remember what you follow

The sessions you started and have not seen finish go into your next handoff (the
restart and stop skills list them), so the next master carries on following them.

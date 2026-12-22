---
name: briefing
description: Run one Briefing pass for this project — read the sources checked under the board's Settings → Briefing → Read from since the last cursor (Slack - DMs and group DMs, @mentions, the user's name written anywhere, their own messages for promises; Grain - the action items of their calls), and put everything that needs the user on the keel-board board as items with due times. The project master's job on every scheduled slot, after it was stopped and missed some (catchup), and the Desk page's "Brief me now". Arguments - <trigger> [slot] [--since <date>] [--only <source>], trigger one of schedule, catchup, button, log-in, log-off, manual.
argument-hint: <schedule|catchup|button|log-in|log-off|manual> [HH:MM] [--since YYYY-MM-DD] [--only slack|grain]
---

# Briefing pass

One pass reads the project's sources from the last cursor up to now and leaves
the board holding one item per message that needs the user: what is asked of them
(`ask`), what they said they would do (`promise`), and what they should know
(`fyi`), each with a due time. You (the master) open and close the run; **one
subagent per source does the reading**, so the source text never fills your
context.

Rules that apply throughout (the master instructions have the rest): the only
write path is `keel-board briefing …`; there is no archive and you never ask for
one; a due time the user set (`dueSetByYou`) is never changed; `slack`, `grain`
and `keel-board` are the first word of each Bash command, one call per command,
no pipes or loops; never supply `SLACK_TOKEN` or Grain's token.

## 0. Which sources (you)

Run `keel-board briefing context --json` and read `settings.sources`: the
sources this run reads, in order (`slack`, `grain`). The board works them out:
the ones checked under Settings → Briefing → Read from (Slack when never saved)
that the project can use (keel's `project-context` lists them: its plugin is
installed and switched on in the project).

- `settings.sources` is missing (an older keel-board): read Slack only, and only
  if keel's `project-context` lists `slack` (`keel root keel` prints the plugin
  folder, a Bash call of its own; then run `<that folder>/scripts/project-context`
  in this folder; it prints one line of JSON with `sources`).
- `--only <source>` in the arguments: read only that one, and only if it is in
  the list.
- Nothing to read: do not open a run. Say in one line that Briefing has nothing
  to read for this project, and stop.

## 1. Open the run (you)

Arguments: `$ARGUMENTS` — the first word is the trigger (`schedule`, `catchup`,
`button`, `log-in`, `log-off`, `manual`; anything else or nothing: `manual`), the
second a slot `HH:MM` (scheduled runs only). Two options, for a pass over an
older window the user asks for (a source just turned on, a missed call):
`--since <YYYY-MM-DD>` reads from that local date's start, and `--only <source>`
reads one source. Either one makes the run a **back-fill**: it closes with
`--keep-cursor`, so the next scheduled pass still starts where the last one
ended.

`catchup` is a scheduled pass the board asks for when the master was started
again after being stopped and a scheduled run was missed in between: it reads
from the last finished run's cursor like any pass, so one run covers everything
missed. Open it with `--trigger catchup` and no slot.

```bash
keel-board briefing run start --trigger <trigger> [--slot <HH:MM>] --json
```

Note `uid` (the run id), `startedAt` and `previousCursor`. The window to read:

- **from** = `--since` (that local date's midnight, as ISO) when given; else
  `previousCursor`, or `startedAt` minus 24 hours when there is none (the first
  run).
- **to** = `startedAt`. The cursor moves only this far, so a message that
  arrives while you read is read next time.

## 2. Delegate the reading (subagents)

For each source to read, start **one** `general-purpose` subagent with the Agent
tool, all in the same message so they run side by side. Its message is short: the
absolute paths of two files in this skill's folder to read whole and follow, and the
values they need. The files: `references/reader.md` (the brief every reader gets) and its source's
part, `references/reading-slack.md` or `references/reading-grain.md`.

> Read these two files whole and do what they say: `<skill folder>/references/reader.md`,
> `<skill folder>/references/reading-<source>.md`. SOURCE = `<source>`, RUN = `<uid>`,
> FROM = `<from>`, TO = `<to>`.

You don't need to read them yourself. Wait for every report. Do not read a source yourself, and never start a
second reader for the same source in one run.

If any reader fails, or its report says it could not finish (Slack or Grain
errors, the store unreachable), go to step 3 with `--failed`: the next pass reads
the whole window again, which is safe (`add` only updates an item it already
has).

## 3. Close the run (you)

```bash
keel-board briefing run finish <RUN> --cursor <TO> --added <created> --updated <updated> --summary "<one line>"
```

A back-fill (`--since` or `--only`) closes with `--keep-cursor` in place of
`--cursor <TO>`.

`--added` = items created, `--updated` = items updated (the readers' counts,
added up). On a failure leave the cursor where it was, so the next pass reads
the window again:

```bash
keel-board briefing run finish <RUN> --added <n> --updated <n> --failed "<what went wrong, one line>"
```

## 4. Report

For `log-in` and `log-off` triggers, return only the counts and the readers'
"most urgent" lines: the calling skill reports. Otherwise tell the user, in at
most six lines:

- `Briefing <HH:MM>: N new, M updated` (plus "nothing new" when both are 0; `catchup` instead of the time for a catch-up pass).
- Anything overdue or due within two hours, one line each: title — who — due.
- Their promises due today.
- Evidence added ("looks done — archive on the board if so").

Then stop. Do not offer to do the items, and never archive.

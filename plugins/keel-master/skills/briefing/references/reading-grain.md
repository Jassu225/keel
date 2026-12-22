# Reading Grain

The Grain part of the brief in `reader.md`.

**B. Read Grain in the window.** Grain writes a call's AI action items some
time after the call ends, so look back a day: list the calls from
`<FROM>` minus 24 hours to `<TO>`:
`grain recording list --after <FROM minus 24 h, ISO> --before <TO> -i ai_action_items,participants --all -j`.
The answer is long (every call in the workspace): when the Bash tool saves it
to a file instead of showing it, read that file with the Read tool, in parts,
rather than running the command again or piping it anywhere.
Keep a call when it ended before `<TO>` and the user was on it: a participant
or recorder whose name matches one of `settings.names` (first names count:
"Jaswanth" matches "Jaswanth Sattenapalli"). A call already read in an
earlier window is read again; its items' keys keep them from repeating (F).
Skip a call with no action items yet; the next pass sees it again while it is
inside the look-back.

**C. Build each candidate's source.** One candidate per action item of a kept
call whose `status` is not done:

- `kind`: `"grain"`.
- `channel`: the recording `id`. `channelName`: the call's `title`.
- `ts`: the action item's `timestamp` (milliseconds into the call), as a
  string. It is the item's identity: never number the items yourself.
  `threadTs`: `null`.
- `messageUrl` and `threadUrl`: the call's `url`.
- `from`: who it came from — `{ id, name }` of the other attendee, or for more
  than one, the recording `id` and up to three names joined by ", ".
- `text`: the action item's `text`. `sentAt`: the call's `end_datetime`.

**D for Grain.**

- **promise**: an action item whose `assignee.name` matches one of
  `settings.names` (they took it on in the call). Title: what to do, and for
  whom ("Prepare Monday audit samples for Jon").
- **fyi**: an action item for someone else that is due to them or about their
  work ("update Jaswanth", "send Jaswanth the numbers"): they should know it is
  coming.
- **skip**: everything else, unassigned items included (unless the text names
  them).

**E for Grain.** A promise whose text names a time ("Monday", "by Friday",
"before the demo"): `dueRule: "promise"`, `promise: "<ISO time>"` (that day
12:00 local when only a day is named). With no time: `promise: "none"`. An
fyi: `dueRule: "fyi"`. The clock starts at the call's end (`sentAt`), so an
item from a call days ago may already be overdue: that is right, keep it.

**G for Grain:** no evidence; Grain does not say when an item is done.

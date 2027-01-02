---
name: test-video
description: Test a web app change in the browser with the agent-browser MCP tools and record the run as a short review video, with a title card before each check, PASS/FAIL/REPRODUCED banners, still stretches cut, and MP4 chapter markers. Use when asked to test a change in the browser, record a test run, or make a video of a flow.
---

# Test video

Run browser checks with the agent-browser MCP tools
(Claude Code: `mcp__plugin_keel-browser_agent-browser__agent_browser_*`;
Codex: the `agent-browser` server's tools, `mcp__agent_browser__agent_browser_*`
as the tool list shows them; called `ab_*` below) and turn the recording into
a review video the user can watch fast: title cards mark each check, still
stretches play 8x faster, and the video's chapter list jumps straight to each
check.

This skill's folder holds two scripts:
- `scripts/title-card.js`: defines `window.__ksVideo`; the MCP server loads
  it into every page (`AGENT_BROWSER_INIT_SCRIPTS`).
- `scripts/finish-video.mjs`: cuts the raw recordings, joins parts, and adds
  the chapters and transcript.

## 1. Plan the checks

List the checks before recording: for each, a short title ("Filter by Paid"),
what you do, and what you expect to see. Each check is one chapter. Keep them
on one origin (the app's URL): chapters are kept in the page's
`localStorage`.

**A check verifies behaviour:** it has an expected outcome that the change
under test could make fail. Showing context (what each line maps to, which
data exists) is not a check with a PASS banner: it's a step inside the check
that needs it.

**List the facts each verdict relies on, and where each is visible.** A
relation between records ("5803 is two levels under 5600"), a setting, a
mapping: for each, the app page that shows it (Settings → Chart of Accounts,
searched to the row). The video must show that page, the fact framed with
`show()`; saying it in a card, a note or the report is not enough.

**Choose the data each check runs on.** A check proves only what its data
exercises. For each check, decide which records it uses, and why. When the
plan gives the check's data, use those records; when it gives only what the
data must show, pick records that show it. Otherwise:
- **The data the issue names.** When the ticket, bug report or thread names
  specific records (an account, a customer, a document, a period), test on
  those first: many problems happen only there.
- **The condition that triggers it.** When the behaviour depends on a
  condition (a setting, a kind or state of record, a size, a combination),
  pick records that meet it, and one that doesn't when the check is that
  others are unaffected.
- **The part of the app.** When the change reaches only some pages or flows,
  pick data that leads through them.
- **Otherwise,** ordinary data that exercises the change; say that's what you
  chose.

**Choose the page as well as the data:** record where the viewer sees both
the condition (the inputs: a mapping, a setting) and the result. A page that
shows only the outcome leaves the viewer taking the inputs on trust.

**Then find out what every check needs, all of them before the first
recording.** Write one table, a row per check:
- **Needs:** its records and the condition they show, the settings, who must be
  signed in (a role, a second account), and any tool or outside system. Start
  from the plan's own list when it has one.
- **There?** Looked up in the environment under test, read-only (in the app,
  or with the project's read-only tools), never assumed.
- **If not, how to make it:** the page, seed or fixture tool, and what has to
  exist first. Read the code or the project's docs when you don't know how such
  a record comes to be: "I found none" is where this starts, not a reason to
  skip.

Ask the user for everything only they can give (a sign-in, a second account,
access) in one go, not check by check. Keep customer data out of cards and
notes.

Output folder: `<checkout>/.keel-test-runs/<ticket number>/` (`ABC-123`; with
no ticket, `YYYY-MM-DD_HH-MM-SS`), created with `mkdir -p`. If it already
holds an earlier run, ask the user whether to replace it or keep it (then use
`<ticket number>-2`, …). Use absolute paths in every tool call. Only if the
user asks for the files somewhere outside the checkout: still write them
here (the shell can't write outside it), and give them a `cp` command at the
end.

## 2. Open the app and sign in (not recorded)

The browser is agent-browser's own (a clean profile), **hidden by default**.
Tell the user so before you start, and offer a visible window if they want to
watch: `ab_close`, then `ab_open` with `extraArgs: ["--headed"]`. The saved
sign-in carries over either way. The sign-in is saved for this checkout, so
the user signs in once per checkout.

The user may instead have chosen a **test profile** for the project (`keel
project browser`; only they choose): a browser profile kept for tests that they
signed in to. The browser then starts signed in, and keeps what it is signed in
to. **You hold real accounts there:** open only the app under test and the
sign-in pages it leads to, never mail or another site. One session at a time can
use a profile: when the browser doesn't start because it is in use, say so and
wait; never end the other one.

1. `ab_open` the app's URL. If the app is signed in, go on.
2. If it shows a sign-in page:
   - **A local address** (`localhost`, `127.0.0.1`): sign in with a local test
     user from the project's seed or example config files. Never a real
     account.
   - **Any other address** (a PR preview, staging): the user signs in
     themselves. `ab_close`, then `ab_open` the same URL with
     `extraArgs: ["--headed"]` so a window shows, and ask the user to sign in
     in that window and tell you when they're done. Never type their
     credentials. Then `ab_close` (this saves the sign-in) and `ab_open` the
     URL again.
   - **"Continue with Google"** in a test profile that is signed in to Google:
     press it, and pick the account that is offered.
   - **Google refuses the browser** ("This browser or app may not be secure"):
     don't try again or work around it. Tell the user they can sign in
     in a test profile: `keel project browser <name>` in their own terminal (or
     the board's Settings, "Browser tests"; `--sign-in` opens it again). A newly
     chosen one counts from the next session.
3. Stay on the app under test: no other sites, and no changes to data the
   checks don't need.
4. A page stuck loading for a long time (a cold preview) gets one reload
   before you treat it as a failure; note it in the transcript.

5. **Prepare everything** step 1's table says is missing, for all the checks,
   before the first recording. Set up the condition each check needs (or the
   report describes, to reproduce a problem) through the app itself, or the
   project's own seed or fixture tools, and only in an environment that allows
   it (a local or preview environment, never production). Create no more than
   the checks need, and read it back to confirm it's in place: every row of the
   table is then there or blocked.
6. **NOT RUN is the last resort**, only for a check whose needs can't be met
   (no write access, an outside system, it exists only in production, nobody
   can sign in). When one way fails, try the next with the access you were
   given: another page, the seed tool, another record. Don't fake it or test on
   stand-in data: ask the user (in auto-mode the master, and for what only the
   user can do, the Plannotator Inbox). Without an answer, mark that check NOT
   RUN with what you tried and why it failed. One blocked check doesn't hold up
   the others: run them.

Then go to the page where the first check starts.

## 3. Check the title cards, and whether eval waits

1. `ab_eval` `typeof __ksVideo` should return `"object"`. If it returns
   `"undefined"` (the server was started some other way), `ab_eval` the
   file's whole text after each navigation instead.
2. `ab_eval` `__ksVideo.hold(1500)`. If it returns `"held 1500 ms"` after
   about 1.5 s, eval waits for promises: below, a card's wait goes in the same
   eval (`__ksVideo.hold(6000)` last). If it returns at once, follow each card
   or verdict eval with `ab_wait_ms` 6000 instead.

**Keep tool output small.** `ab_batch` echoes every command and its lifecycle
in its result (10–30 KB for a few notes). Put a card, its notes and its wait
in one `ab_eval` script, not a batch. Use `ab_batch` for runs of actions, with
`omitCommand: true`.

## 4. Record

Start the recording and mark its start in **one** batch, so the chapter
times line up with the video, then show the opening card:

```json
{ "omitCommand": true, "commands": [
  ["record", "start", "<dir>/raw.webm", "--fps", "24", "--cursor"],
  ["eval", "__ksVideo.start()"]
] }
```

```js
__ksVideo.card("Comments column in Open invoices", "5 checks · PR preview", 6000, "KAR-123 · Browser test");
__ksVideo.hold(6000)
```

Don't pass `--contact-sheet`: when its frame analysis falls behind,
agent-browser drops the whole recording.

**The address bar.** The recording captures only the page, never the
browser's own address bar, so from `__ksVideo.start()` to `stop()` each URL
the page shows (every load and in-app route change) is a transcript line, and
`finish-video.mjs` draws it as an address bar in a strip above the picture,
covering nothing. Nothing to call; but it is in the video, so keep tokens and
other secrets out of the URLs you open.

Keep one recording under about 10 minutes. For a longer test, record in parts
(`raw-1.webm`, `raw-2.webm`, …): each part starts with the batch above (its
own `__ksVideo.start()`) and ends with step 5's first two steps, saving its
own `chapters-1.json`, `chapters-2.json`, …

### Narrate as you test

Each note shows in the recording as a caption (white text in a black box at
the bottom of the page) for its reading time, and goes into the video's
transcript (a VTT file) with the cards and verdicts. The card already says
what the check is and what to expect; the notes only **describe the steps**:
where you are and what you click or type, then what you observed.

- `__ksVideo.note(text)` adds a caption. Only two kinds of note:
  - **A step**, before the action it describes: the page and what you click
    or type. "Open invoices, Acme Ltd: double-click the first Comment
    cell." "Type 'Hiring delayed to Jan'." "Click outside the grid to save."
  - **Observed**, once at the end of the check, after you've read the value
    and checked it: "Observed: comment saved, spinner shown, editor closed."
- **No explanation:** no test case, expected result, setup, reasoning or
  corrections in notes. Never write an Observed note before you've read the
  value; if you can't confirm something, leave it out and say so in your
  report.
- **Concise:** about 80 characters per note; product language (pages,
  buttons, rows, values), no selectors, refs or code.
- Captions sit at the bottom of the page and move to the top while the
  pointer or the field being typed in is in the bottom 30%. A note written
  while one is still up joins it as a second line. They're part of the
  video, so verify a result with `__ksVideo.show(selector)` (Each check, step
  3): it brings the element to the middle and keeps the captions off it.

### Each check

1. **Title card**, one `ab_eval`:
   ```js
   __ksVideo.card("Filter by Paid", "Only the 6 Paid rows remain", 6000, "Check 3 of 5");
   __ksVideo.hold(6000)
   ```
   Card arguments: title (what's tested), subtitle (what should happen, with
   numbers when there are any), duration in ms (6000 for every card), step
   label ("Check 3 of 5").
2. **Do the check.** Batch actions whose outcome you can predict (see
   Driving the app). Put a step note right before each action:
   `["eval", "__ksVideo.note(\"Invoices: open the Status filter, choose Paid.\")"]`.
   A note can't be taken back: when the action after it fails, its caption
   stays in the video with nothing happening. Retry the action before going
   on; when it still can't be done, the next note says so. For an action you
   aren't sure will work, check it can (the element is there and not
   covered) before writing its note.
3. **Verify from what is on screen**, then one Observed note. For each
   element you check, one `ab_eval` (it waits for the promise):
   `__ksVideo.show(".restrictions-panel")`. It scrolls the element to the
   middle of the window, scrolls its scroll containers (a grid's own
   viewport) until it clears their edges by 32 px, outlines it for the viewer,
   moves the captions out of its way, and returns
   `{text, whole, hiddenParts, warning?}` where `text` is only what can be
   read in the frame. `whole` is true only when the element is inside the
   window and every container that clips it, with that room to spare, and
   clear of the captions. Build the Observed note from that `text`. When
   `whole` is false (the element is taller than the window or its container,
   or part of it is under a caption), say so in the note, scroll and `show()`
   each part, or leave out what you couldn't see.
   **Show what the verdict is about.** When the verdict is about an element (a
   row's height, a cell's text, a column's width), `show()` that element
   itself and get `whole: true`. A panel or overlay you add with measured
   numbers may sit beside it as extra evidence, but never replaces it: the
   viewer must see the row the verdict is about, not only numbers about it.
   Take an `ab_screenshot` when the value is drawn
   rather than written (a chart, a colour, an icon). **Never** use
   `innerText`, `textContent` or any DOM read that includes off-screen content
   as evidence for an Observed note or a verdict: the video must show what the
   note claims. Then:
   `__ksVideo.note("Observed: 6 rows, all Paid; total $12,400.")`. A note
   starting "Observed" returns a `warning` when no `show()` in the last minute
   had its element wholly in view; fix that before the verdict.
4. **Verdict banner**, one `ab_eval`:
   ```js
   __ksVideo.verdict(true, "6 Paid rows shown, total matches");
   __ksVideo.hold(6000)
   ```
   Use `false` and say what went wrong when it fails. Keep going with the next
   check unless the failure blocks it.

### Before the fix: REPRODUCED

A case that reproduces the bug on a branch without the fix is information, not a
test result, and a FAIL banner there reads as a failed test. It always ends
with REPRODUCED, whether or not it is numbered as a check:
```js
__ksVideo.verdict("reproduced", "Before the fix: CSV export has no Comments column");
__ksVideo.hold(6000)
```
- The note starts with "Before the fix:" and says what the old code did.
- Give it its own title card, so its chapter ends in `[REPRODUCED]` and the check
  of the fix keeps its own PASS or FAIL.
- When the bug doesn't show on the old branch, don't use REPRODUCED: look for data that shows it, or leave the case out of the
  video and say in the report that it wasn't reproduced.
- PASS and FAIL are only for checks of the change itself.

Card and note text is in the video and its transcript: no credentials,
tokens or customer data (use the test data's names and amounts).

## Driving the app

- **What the viewer sees:** while recording, every real click shows a brief
  yellow click mark (Loom style), two for a double-click, and a field filled
  without a click gets one too. Only real pointer actions show up, so drive
  the app with them.
- **Clicks:** `ab_click` (and `["dblclick", "<selector>"]` in a batch) send
  real pointer events. Never
  `element.click()` in eval: apps often ignore it (an AG Grid cell won't open
  its drawer).
- **Hovers and tooltips:** a tooltip (Radix and similar) stays open when the
  pointer jumps straight from one hover target to the next, shows in the next
  frame and can cover that target, so the hover fails ("covered by `<span>`").
  Move the pointer to an empty area first, wait 1.5–2 s, then hover.
- **Replacing text:** `ab_fill`. Select-all then `type` can insert before the
  old text instead of replacing it.
- **Coordinates:** screenshots are in device pixels (2× on a Retina window);
  mouse and scroll coordinates are CSS pixels. Divide by
  `window.devicePixelRatio`.
- **Snapshots:** keep them scoped: `interactive: true`, a `selector`, a
  `depth`, `compact: true`. On grid-heavy pages never take a full-page
  snapshot (an AG Grid page can return 100+ KB); read cell values with an
  `ab_eval` that returns a small JSON of just what you need.
- **Grids:** AG Grid draws only the rows and columns in view. Scroll its
  viewport first (eval on `.ag-body-viewport` `scrollTop` or
  `.ag-body-horizontal-scroll-viewport` `scrollLeft`), then read or click.
  `show()` on a cell can scroll the grid sideways and cut off the columns
  beside it: when a note is about a whole row, set `scrollLeft` back to 0 on
  `.ag-center-cols-viewport` after the `show()` calls, then write the note.
- **Long waits** (a background job, a slow refresh): wait for the condition,
  not a fixed time. If eval waits for promises (step 3):
  `__ksVideo.until(() => document.querySelector(".ag-row") !== null, 180000)`,
  with the tool's `timeoutMs` set above that timeout (it defaults to
  120000). Otherwise `ab_wait_for_text` or `ab_wait_for_selector` with
  `waitTimeoutMs`.

## 5. Finish

1. `ab_eval` `__ksVideo.stop(); __ksVideo.chapters()` (turns the pointer
   highlight off) and write the JSON it returns to
   `<dir>/chapters.json` (`chapters-N.json` for part N).
2. `ab_record_stop`.
3. Run:
   ```bash
   node <this skill's folder>/scripts/finish-video.mjs <dir>/raw.webm --chapters <dir>/chapters.json
   ```
   For parts, list them all with one `--chapters` each, in order; they're
   joined into one review video with continuous chapters:
   ```bash
   node <this skill's folder>/scripts/finish-video.mjs <dir>/raw-1.webm <dir>/raw-2.webm --chapters <dir>/chapters-1.json --chapters <dir>/chapters-2.json
   ```
   It writes `<dir>/review.mp4` (`--out` to change it) with its chapters
   (the captions are already in the picture), writes the transcript beside it as
   `<dir>/review.vtt`, and prints the video's length and each chapter's
   start time. `--still-speedup N` changes how much faster still stretches
   play (default 8). A `finish-video: warning:` line (no address bar, and
   why) goes into your report.
4. Write `<dir>/report.md`: one row per check with its title, the data it ran
   on (customer data described, not named), PASS, FAIL, REPRODUCED (a
   before-the-fix case) or NOT RUN, what you saw (or what you tried and why it didn't run), and its start time in the review video. Then
   list the data you created in step 2, so it can be found and removed.

## 6. Report back

Give the review video's path, the transcript's path and the checks table.
Say which checks failed and what you saw, which didn't run and why, and what
test data you created. The user opens the video in
QuickTime, IINA or VLC, where the chapters show in the chapter list. `open` is
blocked in the sandbox, so give the path, don't open it.

# The finish (auto-mode)

For "The finish (auto-mode)" of SKILL.md: auto-mode is on and every phase is committed. Do the four steps in this order, with no pause between them.

## 1. The PR

`/keel:create_pr`. Under auto it records the PR and sends no Slack review request.

## 2. The review loop

`keel project profile --json` has `.profile.review.loop` (a skill name) when the project names one. Run that skill by name on this PR and let it finish. It runs without asking anyone: an earlier "run the review loop?" still unanswered is no reason to wait.

- **No `review.loop`:** one code review of the PR by a subagent, as SKILL.md's "Code review" step says, fix its high-confidence issues, run the checks again, commit and push.
- **Commits** follow keel-rules.md, "Commits" (one line per call).
- **Every push outside the loop,** the P0 fixes below included, asks for a re-review as keel-rules.md, "Pull Requests", says (`.profile.review.rerequest`).

## 3. The P0 tests

One review video for the whole change, made with keel-browser's `test-video` skill (`keel-browser:test-video`). Output goes where that skill puts it (`.keel-test-runs/<ticket number>/`).

- **Everything ready first.** Before the first recording, make the skill's table of needs for all the P0s together, from each one's **Needs** (an older plan: **Data**), and create what is missing. Look in the ticket's Inbox thread for what the user answered since the plan.
- **A P0 without the mark `(no video)`** is recorded as its own part: `raw-N.webm` + `chapters-N.json`, N in the plan's P0 order. Follow its steps and check its expected result. There is one title card per check, so a P0 may have several chapters.
- **A P0 marked `(no video)`** in the plan is run but not recorded: no part, no title card, no chapter. Its PASS or FAIL and its evidence (the query or command, and what it returned) go in `report.md`.
- **Only the mark skips the recording.** When an unmarked P0 turns out to have nothing on screen, ask the master (`question`) whether it may be marked. On a yes, add the mark to the plan.
- **Join:** one `finish-video.mjs` run over every part (the skill's step 5, parts form) makes `review.mp4` + `review.vtt`. Write `report.md` beside them. When every P0 is marked, there is no video, and `report.md` goes in the same folder.
- **A P0 that fails is a finding.** When the cause is in this change: fix it, run the checks again, commit, push (then the re-review comment, as above), record that P0's part again (replacing only its `raw-N.webm` and `chapters-N.json`) and join all the parts again. Whatever still fails is reported as failed. A P0 whose needs couldn't be met is reported as NOT RUN, with what was tried and why it failed; the others still run. What only the user can do (a sign-in, a second account) goes to them in the Inbox, not to the master.
- **The parts are intermediates:** never present them as videos to watch.
- **The plan:** tick a P0's Test box when its test passed.

## 4. The Inbox report

One message in the Plannotator Inbox (`plannotator_inbox`; the `plannotator` skill says how), in this ticket's thread, with:

- the PR link;
- the review loop's outcome;
- the path of the one review video, and of its transcript;
- per P0: PASS, FAIL or NOT RUN, with its chapter's start time in that video (for a `(no video)` one, its evidence in a line; for one not run, why);
- the test data created;
- the plan's boxes that stay open, and why;
- when the project has a knowledge base: that it is updated once they tell this ticket's session the change is released.

Never stop before the final video is ready, unless every P0 is `(no video)`.

## Then

Go back to "The finish (auto-mode)" in SKILL.md: record the wait for the release, and stop.

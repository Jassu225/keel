# The finish

For step 6 of SKILL.md: every phase is committed. Do the steps in this order, with and without auto-mode. The user's yes to the last phase covers all of them: no pause in between, except where a step says so. What differs is marked "Auto-mode" and "Outside auto-mode".

**Going on after a break** (a new session, a crash): `prs[]`, the PR's comments and the plan's ticked boxes show what is done. Start at the first step that isn't.

## 1. The PR

Go through the plan's open boxes once and do what is left, except the P0 tests and the docs: they come below. Then `/keel:create_pr`, and check that it added the PR to `prs[]` in `state.yaml`. When step 4 has docs to write, its description says: "The docs are the last commit of this PR." Under auto-mode it sends no Slack review request.

## 2. The code review

- **Auto-mode, and the project names a review loop** (`.profile.review.loop` in `keel project profile --json`, a skill name): run that skill by name on this PR and let it finish. It runs without asking anyone: an earlier "run the review loop?" still unanswered is no reason to wait.
- **Otherwise:** a subagent reviews all changes in the PR: with `/code-review` where that exists, else by reading the diff against its base for bugs and broken project rules. Fix its high-confidence issues, run the checks again, commit and push.
- **Commits** follow keel-rules.md, "Commits" (one line per call).
- **Every push outside the loop,** those of steps 3 and 4 included, asks for a re-review as keel-rules.md, "Pull Requests", says (`.profile.review.rerequest`).

## 3. The P0 tests

You run them, in the browser with the agent-browser tools, and record them. **First invoke keel-browser's skill `keel-browser:test-video` and read all of it**, also when you read it earlier in this session or are running the tests again: it says how to choose the data, sign in, test and record. Don't drive the browser without it. Never in production: an app running on this machine can still use the production database, so find out which one it uses before a test that writes. When it is production, or you can't tell, ask the user (auto-mode: those P0s are NOT RUN).

- **Everything ready first.** Before the first test, make that skill's table of needs for all the P0s together, from each one's **Needs** (an older plan: **Data**), and create what is missing. In auto-mode look in the ticket's Inbox thread for what the user answered since the plan.
- **What only the user can give** (a sign-in, a second account, a missing env file): ask for all of it at once. Outside auto-mode ask here and wait; in auto-mode it goes to them in the Inbox, not to the master. Never look for a secret elsewhere.
- **Each P0:** follow its steps and check its expected result. One marked `(no video)` is run by its query or command; its evidence is what that returned.
- **A P0 that fails is a finding.** When the cause is in this change: fix it, run the checks again, commit, push, and test it again, with every other P0 the fix could touch, until all pass. Still failing after several attempts: report it as failed. One whose needs couldn't be met is NOT RUN, with what was tried and why it failed; the others still run.
- **The plan:** tick a P0's Test box when its test passed, and the manual boxes this showed.
- **No agent-browser tools in this session:** outside auto-mode give the user the P0s with their steps, say that keel-browser would run them, and wait for their results. In auto-mode every P0 that needs the browser is NOT RUN.

**One review video** for the whole change, in every mode. Leave it out only when the user says so.

- A P0 without the mark `(no video)` is recorded as its own part: `raw-N.webm` + `chapters-N.json`, N in the plan's P0 order. There is one title card per check, so a P0 may have several chapters. Output goes where the skill puts it (`.keel-test-runs/<ticket number>/`).
- A P0 marked `(no video)` has no part, no title card, no chapter. Its PASS or FAIL and its evidence go in `report.md`.
- Only the mark skips the recording. When an unmarked P0 turns out to have nothing on screen, ask whether it may be marked: the user, in auto-mode the master (`question`). On a yes, add the mark to the plan.
- After a fix, record that P0's part again, replacing only its two files.
- Join: one `finish-video.mjs` run over every part (the skill's step 5, parts form) makes `review.mp4` + `review.vtt`. Write `report.md` beside them. When every P0 is marked, there is no video, and `report.md` goes in the same folder.
- The parts are intermediates: never present them as videos to watch.

## 4. The docs in this repository

Docs the project keeps beside its code (a docs folder, READMEs) and wants in step with it. They are written now, after the tests, so that they describe what was tested, and before the merge, so that one PR carries both. The knowledge base (`knowledge.path`) is not part of this: it waits for the release.

- **What to write:** the plan's "Docs" section; a phase of an older plan that changes only docs is the same. Neither: what the project's own instructions ask for. They ask for nothing: skip this step.
- **How:** by the project's rules for its docs, checked against the code as it is now, fixes of steps 2 and 3 included. A subagent may write them; read the result yourself.
- **Then** run the checks the project has for docs, commit, push, and tick the boxes.
- **A P0 that failed or wasn't run:** outside auto-mode tell the user and ask whether to write the docs anyway. In auto-mode write them for what passed, and say so in the report.
- A rule to update docs "with every change" is met by the PR as a whole. Comments in the code, and docs a check demands in the same commit, go with the code.

## 5. The report

Say: the PR link; the review's outcome; per P0 PASS, FAIL or NOT RUN with what was checked (not run: why); the docs written; the test data created; the plan's boxes that stay open, and why; when the project has a knowledge base, that it is updated once they say the change is released.

Add the path of the one review video and of its transcript, and each P0's chapter start time (a `(no video)` one: its evidence in a line). Never report before the final video is ready, unless every P0 is `(no video)` or the user wanted none.

- **Outside auto-mode:** here, in the chat, one line per P0.
- **Auto-mode:** one message in the Plannotator Inbox (`plannotator_inbox`; the `plannotator` skill says how), in this ticket's thread.

Then "Wait for the release" in SKILL.md.

# keel-browser

Browser testing for Keel sessions. Switched on per project, like `keel-linear`: in
the project's checkout, `keel project plugins add keel-browser@keel` (after
`keel project plugins seed` if it has no plugin list yet), then `keel setup sync`. It is then present in every session there, with no launcher. If the
agent-browser tools are missing from a session, the plugin isn't installed or
enabled in that project (`keel doctor` says which).

## What's in it

- **agent-browser MCP server** (`.mcp.json` → `scripts/agent-browser-mcp`):
  [agent-browser](https://agent-browser.dev) (Vercel Labs, Apache-2.0), run
  from a copy installed once into the plugin's data folder
  (`<data folder>/agent-browser/<version>/`, found through Keel's `keel-home.sh`):
  the first start installs the newest release, later starts run it at once, and the
  registry is asked in the background (at most every 6 hours) which release is
  `latest`: that one is installed when missing and runs from the next start (the
  version it named, not the highest folder, so a release pulled back wins too), so
  a cold `npx` download never outlasts a client's MCP start window. Every start
  marks the copy it runs; a copy is deleted only after 14 days without a start,
  never the registry's version, so a session still running one is not cut off.
  Without `keel`, `npm` or `node`, or when the install fails, the launcher falls
  back to `npx`. `KEEL_AGENT_BROWSER_VERSION` pins one release,
  e.g. `0.41.2`, to step back from a release that broke something. It drives Chrome over CDP with compact
  accessibility snapshots and `@eN` refs, which take far fewer tokens than full
  page dumps. Tools are `mcp__plugin_keel-browser_agent-browser__agent_browser_*` in Claude Code.
  - **One browser per checkout:** the MCP server script (`scripts/agent-browser-mcp`) sets `AGENT_BROWSER_SESSION`
    to `ks-<checkout folder>` (a long folder name is cut to 15 characters
    plus a hash, because agent-browser's socket path is capped at 103
    bytes), so ticket sessions testing in parallel never share a browser or
    tabs.
  - **Tool profiles:** `core,debug,state,tabs` (navigation and interaction,
    recording and `batch`, saved sign-in state, tabs). Override with
    `KEEL_BROWSER_TOOLS`.
  - **Window size:** 1512×982 (a 14" MacBook Pro screen, in points), hidden
    or visible. Set `KEEL_BROWSER_WINDOW=WxH` to override.
  - **Browser:** agent-browser launches its own Chrome with a clean profile,
    hidden by default. None of your Chrome profiles, accounts or tabs are
    reachable from it, and it never
    attaches to your running Chrome.
  - **Test profiles, for apps behind a real sign-in:** Google refuses a sign-in
    typed in an automated browser, so an app behind Google (or behind Vercel with
    Google) can't be tested with a clean one. `keel project browser <name>` makes a
    browser profile that Keel keeps only for tests and opens it in a normal window of
    your browser: sign in there to the sites the tests need (not to the browser itself: no
    sync), then quit it (Cmd-Q). The project's tests on this
    Mac then start on it, from the next session. The board's Settings, "Browser
    tests", does the same.
    - `--browser chrome|edge|brave|vivaldi|chromium` picks the browser; the profile
      stays with it, for the sign-in and the tests. Several projects may share a
      profile. `keel project browser --sign-in` opens it again, `none` goes back to a
      clean browser, and no argument lists them.
    - **Your own browser profiles are never read.** An agent can use every account you
      sign in to in the test profile, mail included, so sign in only to what the tests
      need. The skill tells it to stay on the app; nothing blocks the rest.
    - **Its sign-ins are not protected by the Keychain:** agent-browser starts a profile
      folder without it, so the sign-in window has to as well. Only your user can read
      the folder (`~/.keel/plugins/keel-browser/data/profiles/<name>/`), but any program
      you run can. To sign out for good, sign out of the sites, then delete the folder.
    - One browser at a time per profile: a second session is refused
      (`scripts/test-profile-browser`) until the first one's browser closes.
    - A company's policy may block an automated browser, or a sign-in outside its
      managed profile.
  - **A saved sign-in per checkout:** the launcher sets
    `AGENT_BROWSER_RESTORE=keel`, so agent-browser saves the browser's
    cookies and storage under `~/.agent-browser/namespaces/ks-browser/` and
    loads them on every launch. agent-browser joins that name with the
    session's, so each checkout keeps its own. The first time a non-local app
    (a PR preview, staging) asks for a sign-in, the skill reopens the browser
    in a visible window and you sign in yourself; the agent never types your
    credentials. On a local address it signs in with a seed test user.
    - The saved file is encrypted (AES-256-GCM) with a key the launcher keeps
      in your login Keychain ("ks-browser agent-browser sign-in key"),
      generated on first use. Without the key the server doesn't start, so a
      sign-in is never saved in plain text. An
      `AGENT_BROWSER_ENCRYPTION_KEY` already set wins.
    - agent-browser deletes saved sign-ins after 30 days; Clerk may end the
      session sooner, and then you sign in again.
    - Cookies belong to one address, so each PR preview may need its own
      first sign-in.
- **`test-video` skill:** tests a change in the browser and records it as a
  review video:
  - a title card before each check, 6 s: the page blurs behind a rounded
    charcoal card with a step label, title and subtitle (`scripts/title-card.js`,
    which the launcher loads into every page through
    `AGENT_BROWSER_INIT_SCRIPTS`, so it survives navigation);
  - Loom-style click marks while recording: every real press shows a
    yellow circle that fades in, grows (ease-out) and fades out in 0.7 s,
    two for a double-click, and a field filled without a click gets one too.
    The pointer itself is agent-browser's `--cursor`;
  - verification from the screen: `__ksVideo.show(selector)` scrolls the
    checked element to the middle, outlines it and returns only the text in
    view, which the "Observed:" note is built from (never `innerText`, which
    includes off-screen text); an "Observed:" note warns when no such
    `show()` had its element wholly in view;
  - a PASS/FAIL banner after each check, 6 s: a charcoal pill near the top
    with a green check or red cross, over the page left sharp so the result
    stays visible; a case that reproduces the bug on a branch without the fix
    ends with a blue REPRODUCED banner instead ("Before the fix: …");
  - `scripts/finish-video.mjs` cuts the still stretches (the agent thinking
    between actions) so they play 8x faster, writes one MP4 chapter per
    check, and joins a long test recorded in parts into one video with
    continuous chapters; it encodes 60 kept stretches at a time, because one
    ffmpeg select with hundreds of ranges fails to parse on long recordings;
  - captions of the steps: each `__ksVideo.note(...)` says which page and
    what is clicked or typed, and one "Observed:" note ends each check (no
    explanations; the card already says what's tested and expected). They
    show as white text in one black box near the bottom of the page, two
    lines at most, drawn by the page itself (this ffmpeg can't burn in
    subtitles). The video plays at real speed while each is read (15
    characters a second, 2–12 s);
  - an address bar in a strip above the picture (the screencast has no
    browser chrome): the page's URL at each moment, from the URL lines
    `title-card.js` records, drawn by `scripts/address-bar.swift` (CoreText;
    this ffmpeg has no text filter), so it covers nothing;
  - a WebVTT transcript of the cards, steps, observations and verdicts,
    beside the video for reading and search (not embedded, so nothing shows
    twice);
  - a `report.md` with one row per check.

  Title cards keep moving (a shrinking progress bar), so the cut leaves them
  whole.

## Requirements

- Node 24+ (agent-browser's requirement).
- `ffmpeg` and `ffprobe` on `PATH`, with `libvpx` and `libx264`
  (`brew install ffmpeg`). Used for recording and for `finish-video.mjs`.
- `swift`, from the Xcode Command Line Tools (`xcode-select --install`; git
  and Homebrew usually brought them already), for the address bar. Without
  it the video is made without the strip, and `finish-video.mjs` warns.

## Output

The `test-video` skill writes to `<checkout>/.keel-test-runs/<ticket number>/`
(a timestamp when there's no ticket), which is in the checkout's
`.git/info/exclude`. In a ticket's worktree it is deleted with the worktree
(`keel worktree remove`, the board's Remove): copy a video you want to keep, or
upload it, before removing. `finish-video.mjs` runs in the sandboxed shell, which
can't write outside the checkout, so a request for another location gets a
`cp` command at the end.

```
raw.webm                 the raw recording (agent-browser, 24 fps)
chapters.json            title cards and verdicts with their times
review.mp4               the review video: stills cut, chapters added, captions in the picture
review.vtt               the transcript: title cards, the agent's notes and verdicts, timed to the review video
report.md                one row per check: PASS/FAIL/REPRODUCED, what was seen, time in the video
```

agent-browser's `--contact-sheet` is not used: when its frame analysis falls
behind (seen on a 13-minute, 3024×1722 recording), `record stop` fails and
the whole video is lost.

## In Codex

The plugin has a Codex manifest (`plugin.json`) and the `test-video` skill
(`$keel-browser:test-video`) works there. The plugin ships no MCP file for Codex:
`keel setup codex` writes the `agent-browser` server into each worktree's own
Codex config, naming the same launcher (`scripts/agent-browser-mcp`) with the
worktree as its folder, so each checkout gets its own browser and tools that
need no approval, as in Claude Code. Its tools are `mcp__agent_browser__agent_browser_*`.
The skill's cuts and chapters need the same `ffmpeg` and `swift`. Not in Codex:
the plugin's Claude hooks and `.mcp.json`.

Codex passes the server only the `KEEL_*` variables whose names were set where the
worktree's config was written (`KEEL_BROWSER_WINDOW`, `KEEL_BROWSER_TOOLS`,
`KEEL_AGENT_BROWSER_VERSION`; the names are fixed then, the values come from the
session). The `AGENT_BROWSER_*` overrides
(`AGENT_BROWSER_SESSION`, `AGENT_BROWSER_RESTORE`, `AGENT_BROWSER_ENCRYPTION_KEY`)
never reach the launcher in Codex: it always names the browser after the
checkout, saves the sign-in under `keel`, and takes the encryption key from
the login Keychain. The test profile chosen for the project works there too:
the launcher reads it itself. To change one, use Claude Code, or edit the launcher.

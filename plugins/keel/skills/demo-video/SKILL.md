---
name: demo-video
description: Record a product demo video of a feature with Webreel (Vercel Labs CLI) - write its config, preview, record, adjust, share. Use when asked for a demo video of a feature or page, not for the recording of a test run.
---

# Product demo video

Turns a described user journey into an MP4, with **Webreel**: a config of steps, a preview, the recording, changes until it is right.

Ask one question at a time. `{dir}` below is `workflow/{username}/automated-demo-video-generation`, `{username}` being the folder the user's other work is in under `workflow/`.

## Step 1: What to show

1. Ask which feature or page to show, and what the viewer should see happen (for example "the expense allocation workflow").
2. Ask for the app's base URL (default `http://localhost:3000`).
3. Take the ticket or unit from the checkout's `state.yaml`, when there is one. It is never required.

Then say back: feature, ticket or unit (or none), base URL.

If `webreel` is not installed, ask the user to run `pnpm add webreel` before going on.

## Step 2: Write the config

**`{dir}/configs/<name>.config.json`**

```json
{
  "$schema": "https://webreel.dev/schema/v1.json",
  "outDir": "{dir}/videos/",
  "baseUrl": "<BASE_URL>",
  "viewport": { "width": 1440, "height": 900 },
  "defaultDelay": 500,
  "include": ["{dir}/steps/login.json"],
  "videos": {
    "<video-name>": {
      "url": "<path>",
      "waitFor": "<selector>",
      "output": "<video-name>.mp4",
      "fps": 60,
      "quality": 80,
      "steps": []
    }
  }
}
```

**`{dir}/steps/login.json`**, for an app with a sign-in. Take the selectors from the app's own sign-in page:

```json
{
  "steps": [
    { "navigate": { "url": "/sign-in" } },
    { "wait": { "selector": "input[type='email']" } },
    { "click": { "selector": "input[type='email']" } },
    { "type": { "text": "$DEMO_EMAIL", "selector": "input[type='email']" } },
    { "click": { "selector": "input[type='password']" } },
    { "type": { "text": "$DEMO_PASSWORD", "selector": "input[type='password']" } },
    { "click": { "text": "Sign in" } },
    { "wait": { "selector": "[data-testid='app-shell']", "timeout": 10000 } }
  ]
}
```

The sign-in comes from the environment variables `DEMO_EMAIL` and `DEMO_PASSWORD`, which the user sets. Never write a credential into a file, and never ask for one in the chat.

Actions a step can use:

| Action | What it does |
|--------|--------------|
| `pause` | Wait `ms` milliseconds |
| `click` | Click by `text` or `selector` |
| `key` | Press a key (`"mod+s"`) |
| `type` | Type text into a field |
| `scroll` | Scroll by `x`/`y` or to a `selector` |
| `wait` | Wait for a `selector` or `text` |
| `screenshot` | Capture a frame |
| `drag` | Drag from/to coordinates |
| `moveTo` | Move the cursor to an element |
| `navigate` | Go to a URL |
| `hover` | Hover over an element |
| `select` | Choose a dropdown option |

Show the config and ask whether a step, a selector or the flow should change.

## Step 3: Validate and preview

Always validate before recording:

```bash
npx webreel validate -c {dir}/configs/<name>.config.json
```

Then offer a preview, which runs the steps in a visible browser without recording (good for checking selectors and timing):

```bash
npx webreel preview -c {dir}/configs/<name>.config.json
```

## Step 4: Record

```bash
npx webreel record -c {dir}/configs/<name>.config.json --verbose
```

Give the user the file's path and size: `{dir}/videos/<video-name>.mp4`.

## Step 5: Change it until it is right

Ask whether the recording is good. If not, change the config, validate and record again. When only the overlays changed, no new recording is needed:

```bash
npx webreel composite -c {dir}/configs/<name>.config.json
```

If Webreel's own Chrome or ffmpeg is broken: `npx webreel install --force`.

## Step 6: Share

Mention that voiceover, callouts and branding can be added by hand in [Clueso](https://clueso.io) or [Trupeer](https://trupeer.ai). Don't automate that.

Ask where it should go, offering only what the project uses:

- **Slack:** the channel the project's own Slack template names (the project's rules say where its templates are). Show the message, and send it once the user agrees.
- **The ticket:** a comment with the video's link, once the user agrees.
- **Nowhere:** the user shares it.

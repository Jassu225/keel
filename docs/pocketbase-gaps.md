# PocketBase: what it lacks against Firestore

Shelved on 2026-12-18 (user): the system is made to work first; PocketBase's technology and
security gaps are handled later, together. PocketBase is the store of a one-Mac board;
Firestore is the shared one. Add to this list as more is found.

## Security

- **Every collection is open.** The migrations give each collection empty list, view,
  create, update and delete rules, and nothing logs in: the board's browser reads PocketBase
  directly. Any local process can read and write the board.
- **A web page may write too.** PocketBase listens on 127.0.0.1 without an origin check.
  Starting it with `--origins` was tried (PocketBase 0.39.2) and does **not** stop a foreign
  page: a multipart or urlencoded POST with a foreign `Origin` still created a record, and a
  foreign `Host` was accepted.
- **What was found to work** (proposed, not built): a `pb_hooks` middleware (`routerUse`)
  that refuses non-GET requests from a foreign `Origin`, a foreign `Host` or `Sec-Fetch-Site:
  cross-site`, with the same rules as the board's `web/lib/localguard.ts`; requests without
  an `Origin` (CLIs, the daemon) pass. In a scratch run it gave 403 for all three foreign
  cases while CLI, Node `fetch`, board-origin writes and realtime still worked. Needs
  `--hooksDir`, the board's origins in an environment variable, and `bootstrap.sh` copying
  `pb_hooks`. Worth doing for every collection, not only `plugin_records`.
- Why it matters more now: keel-messaging's records become prompts in Claude Code and Codex
  sessions. The label is built on the receiving Mac, so a forged record still arrives
  marked as another session's message, but its text arrives.

## Technology

- **No live updates in the daemon.** Node 24 has no global `EventSource`, so the PocketBase
  SDK's subscriptions do only their first load. keel-messaging's record feeds check the
  local PocketBase every 3 s instead (a local call). The board's other PocketBase
  subscriptions in the daemon have the same gap. Options: the `eventsource` package set as
  a global, Node's `--experimental-eventsource`, or a small SSE reader over `fetch`.
- **No device message board** (`keel-board device-run`): built for several Macs, never for
  PocketBase.
- **No TTL:** records are never removed (store-wide TTLs are in the backlog).

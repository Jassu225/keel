#!/bin/bash
# cloud-check.sh — a real check of `keel session start --cloud --app codex`, with this clone's code.
# For a person's own terminal (an agent's sandbox can't run it). Two to three minutes.
#
#   cloud-check.sh <checkout with a GitHub origin>
#
# Sends two short messages to ONE Codex cloud session, which are told to change nothing (a little ChatGPT
# usage). Shows how long a start takes, which branch the cloud opens, and whether the task goes on once
# Keel has disconnected: the second message asks for the first one's answer.
SCRIPTS="$(cd "$(dirname "$0")/.." && pwd)"
[ -d "${1:-}" ] || { echo "usage: cloud-check.sh <checkout with a GitHub origin>" >&2; exit 2; }
REPO="$(cd "$1" && pwd)"
export KEEL_ROOT_KEEL="${SCRIPTS%/scripts}"
T="$(mktemp -d "${TMPDIR:-/tmp}/keel-cloud-check.XXXXXX")" || exit 1
trap 'rm -rf "$T"' EXIT

date '+%F %T'; codex --version
echo "repo: $REPO, local branch $(git -C "$REPO" branch --show-current)"
AT=$SECONDS
OUT="$("$SCRIPTS/keel" session start --cloud 'Change nothing. Run: pwd; git remote -v; git branch --show-current; git rev-parse --short HEAD; then sleep 20. Reply with the four outputs and the word PELICAN.' --app codex --dir "$REPO" 2>&1)"; RC=$?
echo "== start: exit=$RC after $((SECONDS - AT)) s"; echo "$OUT"
ID="$(sed -n 's/^Codex cloud session: //p' <<<"$OUT")"
[ -n "$ID" ] || exit 1
for try in 1 2 3; do
  sleep 25
  codex exec --cloud --json resume "$ID" 'Change nothing and run nothing. Repeat your previous reply word for word; if you were interrupted before replying, say INTERRUPTED.' </dev/null >"$T/out" 2>"$T/err"; RC=$?
  echo "== asked again (try $try): exit=$RC"
  [ $RC -ne 0 ] || break
done
grep -E 'agent_message|"turn\.|"error"' "$T/out" | cut -c1-900; tail -5 "$T/err"
if grep agent_message "$T/out" | grep -q PELICAN; then echo "PASS: the task went on without Keel"; else echo "FAIL: no answer from the first task"; exit 1; fi

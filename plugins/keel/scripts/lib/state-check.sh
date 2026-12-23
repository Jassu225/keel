# state-check.sh — says when a session's state.yaml stopped being readable. Sourced by
# time-log.sh (Claude Code) and keel-hook (Codex), which hand the text to the agent.
#
#   kst_problem <state.yaml> <session>   the text for the agent, once per change of the file; else nothing
#
# Needs kh_time_dir (lib/keel-home.sh). An unchanged file costs one stat; node runs only after a change.
KST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

kst_problem() {
  local file="$1" seen now what
  [ -f "$file" ] || return 0
  seen="$(kh_time_dir)/.checked/$2"
  now="$(stat -f '%Fm %z %i' "$file" 2>/dev/null)"
  [ -n "$now" ] && [ "$now" != "$(cat "$seen" 2>/dev/null)" ] || return 0
  mkdir -p "${seen%/*}" 2>/dev/null && printf '%s' "$now" >"$seen" 2>/dev/null || return 0
  what="$(node "$KST_DIR/state-check.mjs" "$file" 2>/dev/null)"
  [ -n "$what" ] || return 0
  printf 'Keel: %s can no longer be read: %s. Fix the file now, keeping what it records. `phases:` is its last key, and a new phase goes at the end of that list.\n' "$file" "$what"
}

kst_forget() { rm -f "$(kh_time_dir)/.checked/$1"; }

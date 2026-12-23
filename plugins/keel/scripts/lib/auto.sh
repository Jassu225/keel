# shellcheck shell=bash
# lib/auto.sh: whether a unit's state.yaml has auto-mode on. Sourced by keel-claude, keel-hook and
# claude-keel-restart.
# ks_auto_on <state.yaml>: `auto.on: true`, in the block or the flow form.
ks_auto_on() {
  awk '/^auto:[ \t]*\{([^}]*,)?[ \t]*on:[ \t]*true[ \t]*[,}]/ { on = 1 } /^[^ #]/ { a = /^auto:/ } a && /^ +on:[ \t]*true/ { on = 1 } END { exit !on }' "$1" 2>/dev/null
}

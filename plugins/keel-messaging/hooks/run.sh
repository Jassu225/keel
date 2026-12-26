#!/bin/bash
# hooks/run.sh <plugin> <script> [args…] — Claude Code's hooks run Keel's own copy of a
# plugin's hook script (docs/app-neutral-setup-plan.md, "Step 4"), as Codex's do through
# `keel hook event`: a fix to a hook script reaches every session as soon as Keel's copy
# moves, whatever version Claude Code loaded. The script's folder, first that has it:
#   1. KEEL_ROOT_<PLUGIN>
#   2. the dev marker's clone (<config folder>/dev.json: <root>/plugins/<plugin>)
#   3. Keel's copy, ~/.keel/plugins/<plugin>/code/current, resolved to its version folder,
#      unless it is older than the plugin Claude Code loaded (a copy whose update failed
#      while Claude Code's went through: the newer scripts beside the newer module)
#   4. the plugin Claude Code loaded (this file's own plugin)
# keel-board is board/ inside keel (docs/keel-board-merge-plan.md): 2 is <root>/plugins/keel/board,
# then <root>/plugins/keel-board; 3 is keel's code/current/board, then keel-board's own copy.
# stdin, stdout, the arguments and the exit code pass through (exec). Kept small and
# stable: this file runs from Claude Code's copy, so a change to it reaches a session only
# with the next Claude Code update of the plugin. The same file is in keel, keel-board and
# keel-messaging (hook-trampoline.spec.ts compares them). No jq, no node, and the version
# check starts no program and no subshell: it runs on every tool call.
p="$1" s="$2"
shift 2 2>/dev/null
# The version in <folder>/.claude-plugin/plugin.json, as three numbers in V (pure bash, no subshell).
_ver() {
  local l re='"version"[[:space:]]*:[[:space:]]*"([0-9]+)\.?([0-9]*)\.?([0-9]*)'
  V=()
  [ -r "$1/.claude-plugin/plugin.json" ] || return 1
  while IFS= read -r l; do
    if [[ $l =~ $re ]]; then V=("${BASH_REMATCH[1]}" "${BASH_REMATCH[2]:-0}" "${BASH_REMATCH[3]:-0}"); return 0; fi
  done <"$1/.claude-plugin/plugin.json"
  return 1
}
# 0 when folder $1's version is older than folder $2's (an unknown version: not older).
_older() {
  local a i
  _ver "$1" || return 1; a=("${V[@]}")
  _ver "$2" || return 1
  for i in 0 1 2; do
    [ "$((10#${a[$i]}))" -lt "$((10#${V[$i]}))" ] && return 0
    [ "$((10#${a[$i]}))" -gt "$((10#${V[$i]}))" ] && return 1
  done
  return 1
}
here="${BASH_SOURCE[0]%/*}"; here="${here%/*}"
case "$here" in (/*) ;; (*) here="$(cd "$here" && pwd)" ;; esac
r=""
case "$p" in (keel-board) sub=keel/board copy=keel/code/current/board ;; (*) sub="$p" copy="$p/code/current" ;; esac
case "$p" in
  (keel) v=KEEL_ROOT_KEEL ;; (keel-board) v=KEEL_ROOT_KEEL_BOARD ;; (keel-messaging) v=KEEL_ROOT_KEEL_MESSAGING ;;
  (*) v="KEEL_ROOT_$(printf '%s' "$p" | tr 'a-z-' 'A-Z_')" ;;
esac
[ -n "${!v:-}" ] && [ -f "${!v}/$s" ] && r="${!v}"
if [ -z "$r" ] && [ -f "${KEEL_CONFIG_DIR:-$HOME/.keel/config}/dev.json" ]; then
  d="$(sed -n 's/^.*"root"[[:space:]]*:[[:space:]]*"\([^"]*\)".*$/\1/p' "${KEEL_CONFIG_DIR:-$HOME/.keel/config}/dev.json" 2>/dev/null | head -1)"
  if [ -n "$d" ]; then
    r="${d%/}/plugins/$sub"
    [ -f "$r/$s" ] || r="${d%/}/plugins/$p"
    [ -f "$r/$s" ] || r=""
  fi
fi
if [ -z "$r" ]; then
  c="$HOME/.keel/plugins/$copy"
  [ -f "$c/$s" ] || c="$HOME/.keel/plugins/$p/code/current"
  if [ -f "$c/$s" ]; then
    r="$(cd "$c" 2>/dev/null && pwd -P)"
    [ -n "$r" ] && _older "$r" "$here" && r=""
  fi
fi
[ -n "$r" ] && [ -f "$r/$s" ] || r="$here"
exec "$r/$s" "$@"

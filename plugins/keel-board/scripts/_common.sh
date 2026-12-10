#!/bin/bash
# _common.sh — shared helpers for the keel-board notify hooks.
#
# Sourced by notify-*.sh. Provides the project filter (the load-bearing guard
# that keeps a notification firing only for sessions in a followed project), a
# per-session throttle, an events.jsonl appender, and the terminal-notifier wrapper.
#
# One data folder per Mac (src/lib/datadir.mjs, docs/ks-flow-multi-project-spec.md
# D5): $KEEL_BOARD_DATA, else (KEEL_TRY=1) ~/.claude/plugins/data/keel-board/try, else
# ~/.claude/plugins/data/keel-board/mac. Which folders are
# followed, and in which project, the daemon writes to <dataDir>/tracked.json
# ({ "<common git dir>": {id, name, root, backup} }, D6): one git call and one
# jq here, no node start.
# Resolves a cwd → its keel workflow unit (ticket/project) for notification text.
CONTEXT_MJS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/notify-context.mjs"
THROTTLE_SEC="${CLAUDE_PLUGIN_OPTION_notify_throttle_sec:-20}"

# Set DATA_DIR (+ dependent paths): the per-Mac folder. Call this once, right
# after read_payload, before any function that touches DATA_DIR. (The cwd
# argument is kept for the callers; it no longer picks the folder.)
init_data_dir() {
  # KEEL_TRY=1 (try mode, stash/bin/keel-board-try): its own folder, never the normal one.
  if [ "${KEEL_TRY:-}" = 1 ]; then
    DATA_DIR="${KEEL_BOARD_DATA:-$HOME/.claude/plugins/data/keel-board/try}"
  else
    DATA_DIR="${KEEL_BOARD_DATA:-$HOME/.claude/plugins/data/keel-board/mac}"
  fi
  TRACKED="$DATA_DIR/tracked.json"
  EVENTS="$DATA_DIR/events.jsonl"
  CWD_CACHE="$DATA_DIR/cwd-common"
  NOTIFY_STATE="$DATA_DIR/notify-state"
  PROJECT_ID=""
}

# Resolve (and cache) the git-common-dir for a working directory: absolute and
# real (symlinks resolved), the same string the daemon writes as a key of
# tracked.json (src/lib/projects.ts gitCommonDirOf).
resolve_common_dir() {
  local cwd="$1"
  [ -n "$cwd" ] && [ -d "$cwd" ] || return 1
  local key cache
  key=$(printf '%s' "$cwd" | shasum -a 256 | cut -c1-32)
  cache="$CWD_CACHE/$key"
  if [ -f "$cache" ]; then
    cat "$cache"
    return 0
  fi
  local raw abs
  raw=$(git -C "$cwd" rev-parse --git-common-dir 2>/dev/null) || return 1
  [ -n "$raw" ] || return 1
  case "$raw" in
    /*) abs="$raw" ;;
    *) abs="$cwd/$raw" ;;
  esac
  abs=$(cd "$abs" 2>/dev/null && pwd -P) || return 1
  { mkdir -p "$CWD_CACHE" && printf '%s' "$abs" >"$cache"; } 2>/dev/null || true
  printf '%s' "$abs"
}

# exit 0 (skip, silently) unless the cwd is in a project this Mac's keel-board
# follows (its common git dir is a key of tracked.json); sets PROJECT_ID,
# PROJECT_NAME and PROJECT_COUNT (how many projects this Mac follows).
require_in_project() {
  local cwd="$1" got row
  [ -f "$TRACKED" ] || exit 0
  got=$(resolve_common_dir "$cwd") || exit 0
  # One line, fields split by \x1f (not a tab: empty fields must not collapse).
  row=$(jq -r --arg k "$got" '[(.[$k].id // ""), (.[$k].name // ""), ([.[].id] | unique | length | tostring)] | join("\u001f")' "$TRACKED" 2>/dev/null) || exit 0
  IFS=$'\037' read -r PROJECT_ID PROJECT_NAME PROJECT_COUNT <<<"$row"
  [ -n "$PROJECT_ID" ] || exit 0
}

# Suppress if this session was notified within THROTTLE_SEC.
throttled() {
  local sid="$1" now last f
  mkdir -p "$NOTIFY_STATE"
  f="$NOTIFY_STATE/$sid"
  now=$(date +%s)
  if [ -f "$f" ]; then
    last=$(cat "$f" 2>/dev/null)
    if [ -n "$last" ] && [ $((now - last)) -lt "$THROTTLE_SEC" ]; then
      return 0
    fi
  fi
  printf '%s' "$now" >"$f"
  return 1
}

# Append one overlay/event line for the daemon to ingest (with the session's
# project, from require_in_project).
append_event() {
  local sid="$1" kind="$2" id="$3" cwd="$4" ts
  ts=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
  mkdir -p "$DATA_DIR"
  jq -nc --arg ts "$ts" --arg sid "$sid" --arg kind "$kind" --arg id "$id" --arg cwd "$cwd" --arg pid "${PROJECT_ID:-}" \
    '{ts:$ts, sessionId:$sid, kind:$kind, id:$id, cwd:$cwd} + (if $pid == "" then {} else {projectId:$pid} end)' >>"$EVENTS"
}

# Fire a macOS notification via terminal-notifier (backgrounded — never blocks
# the hook). `-closeLabel OK` relabels the close button; the primary "Show"
# action can't be removed but is harmless (no open/execute/activate). We omit
# `-sender` (it hangs forever for terminals that aren't registered notification
# clients, e.g. Ghostty). To make notices stay until dismissed, set System
# Settings → Notifications → terminal-notifier → Alert style: Alerts.
# notify <group> <subtitle> <message> [title]   (title defaults to the brand)
notify() {
  local sid="$1" subtitle="$2" message="$3" title="${4:-keel-board}"
  command -v terminal-notifier >/dev/null 2>&1 || return 0
  ( terminal-notifier \
      -title "$title" \
      -subtitle "$subtitle" \
      -message "$message" \
      -group "$sid" \
      -closeLabel "OK" >/dev/null 2>&1 & ) </dev/null >/dev/null 2>&1
}

# Set NOTIFY_LABEL (short identifier → the bold title line) + NOTIFY_DETAIL (the
# long descriptive text → the message BODY, which macOS wraps, unlike the
# single-line truncated subtitle) from a cwd's keel workflow unit. Callers pass the
# short action phrase as the subtitle and NOTIFY_DETAIL as the body, so the
# ticket/project title wraps instead of truncating. Falls back to brand + branch.
build_notify_fields() {
  local cwd="$1" branch="$2" ctx="" utype ident utitle
  NOTIFY_LABEL="keel-board"
  NOTIFY_DETAIL="${branch:-idle}"
  [ -n "$cwd" ] && ctx="$(node "$CONTEXT_MJS" --cwd "$cwd" 2>/dev/null)" || ctx=""
  if [ -n "$ctx" ]; then
    IFS=$'\t' read -r utype ident utitle <<<"$ctx"
    if [ "$utype" = "ticket" ]; then
      NOTIFY_LABEL="${ident:-keel-board}"
      NOTIFY_DETAIL="${utitle:-${branch:-idle}}"
    elif [ "$utype" = "project" ] || [ "$utype" = "unit" ]; then
      NOTIFY_LABEL="${ident:-keel-board}"
      NOTIFY_DETAIL="${utitle:-${branch:-$utype}}"
    fi
  fi
  # This Mac follows several projects: the label names the project ("karmasuite · KAR-123").
  if [ "${PROJECT_COUNT:-0}" -gt 1 ] 2>/dev/null && [ -n "${PROJECT_NAME:-}" ]; then
    NOTIFY_LABEL="$PROJECT_NAME · $NOTIFY_LABEL"
  fi
  return 0
}

# Read stdin payload once; export common fields.
read_payload() {
  local input
  input=$(cat)
  HOOK_CWD=$(printf '%s' "$input" | jq -r '.cwd // empty')
  HOOK_SID=$(printf '%s' "$input" | jq -r '.session_id // empty')
  HOOK_TOOL=$(printf '%s' "$input" | jq -r '.tool_name // empty')
  HOOK_BRANCH=$(printf '%s' "$input" | jq -r '.gitBranch // empty')
}

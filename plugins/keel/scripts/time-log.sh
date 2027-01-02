#!/bin/bash

# Hook: append one line to the keel workflow unit's time log for every event that
# marks Claude starting, finishing or waiting, so `keel time` can work out the
# active time spent on each ticket.
#
#   ~/.keel/time/<project id>/<identifier>.jsonl   (lib/keel-home.sh kh_time_dir)
#   {"ts":1791460300100,"event":"UserPromptSubmit","session":"…","app":"claude","phase":"3"}
#   {"ts":1791460300518,"event":"Stop","session":"…","phase":"3"}
#   {"ts":…,"event":"PostToolUse","session":"…","tool":"Bash","phase":"3"}
#
# Wired in hooks.json to SessionStart, UserPromptSubmit, PostToolUse,
# Notification, SubagentStart, SubagentStop, Stop and SessionEnd. Only events
# are recorded; turning them into time (idle cut-off, overlaps) is keel time's
# job, so the rules can change and recount the past.
#
# The identifier is the one keel-board keys its backups on (the unit's
# identifier, else its workflow folder name), so its sweep can upload the log
# beside the unit's transcripts; the folder is the project's registry id
# (lib/project.sh). A log from before projects, <identifier>.jsonl at the top,
# is moved into the project's folder (mv keeps its mtime, which keel-board's backup
# index compares) before the first event is written for that unit, when the new
# file does not exist yet; it is never moved over one. A session outside any keel
# workflow is not logged,
# and neither is one in a folder that is not a project on this Mac's list
# (`keel project add`; lib/project.sh). The per-session cache (.sessions/<session>:
# unit, state.yaml, project id) is dropped and the unit looked up again when its
# project id is not on the list any more; `keel project reid` also rewrites it.
#
# On Stop and SessionEnd it also runs `keel time --write` in the background,
# which keeps the unit's state.yaml current (figures, each phase's sessions).
#
# `app` is on SessionStart and UserPromptSubmit only: KEEL_APP, which keel-hook sets
# to codex, else claude. In Claude Code it also tells the agent when its state.yaml no
# longer parses (lib/state-check.sh); in Codex keel-hook does.
#
# Never fails the event: every path exits 0.

input=$(cat)
scripts=$(cd "$(dirname "$0")" && pwd)
. "$scripts/lib/keel-home.sh" || exit 0
dir="$(kh_time_dir)"
cache="$dir/.sessions"
mkdir -p "$cache" 2>/dev/null || exit 0

session=$(jq -r '.session_id // empty' <<<"$input" 2>/dev/null)
event=$(jq -r '.hook_event_name // empty' <<<"$input" 2>/dev/null)
cwd=$(jq -r '.cwd // empty' <<<"$input" 2>/dev/null)
[ -n "$session" ] && [ -n "$event" ] || exit 0
# A session id is a uuid; keep anything else out of the cache path.
[[ "$session" =~ ^[A-Za-z0-9_-]+$ ]] || exit 0

# Which unit the session is working on. Looking it up greps the checkout's
# workflow/ tree, too slow for every tool call, so it runs when a session starts
# or a prompt is sent and is cached per session (identifier, state.yaml,
# project id) in between.
lookup() {
    local unit_line state_file id root pid
    # Sourced here, not at the top: every other event only reads the cache.
    . "$scripts/lib/keel-config.sh" 2>/dev/null && . "$scripts/lib/project.sh" 2>/dev/null || return 1
    root=$(ksp_project_root "${cwd:-$PWD}") || return 1
    pid=$(_ksp_entry "$root" "$(ksp_registry_read)" | cut -f2)
    [ -n "$pid" ] || return 1
    unit_line=$(cd "${cwd:-.}" 2>/dev/null && "$scripts/workflow-unit" 2>/dev/null) || return 1
    state_file=$(cut -f1 <<<"$unit_line")
    id=$(cut -f3 <<<"$unit_line")
    # A unit without an identifier (a project) goes by its workflow folder, as in keel-board.
    [ "$id" = "-" ] && id=$(basename "$(dirname "$state_file")")
    printf '%s\t%s\t%s\n' "$id" "$state_file" "$pid"
}

case "$event" in
    SessionStart | UserPromptSubmit)
        if found=$(lookup); then
            printf '%s\n' "$found" >"$cache/$session"
        else
            rm -f "$cache/$session"
        fi
        ;;
esac

[ -f "$cache/$session" ] || exit 0
IFS=$'\t' read -r id state_file pid <"$cache/$session"
[ -n "$id" ] || exit 0
# A cache line a session wrote before projects has no project id: look it up once.
if [ -z "$pid" ]; then
    . "$scripts/lib/keel-config.sh" 2>/dev/null && . "$scripts/lib/project.sh" 2>/dev/null || exit 0
    pid=$(ksp_project_id "${cwd:-$PWD}") || exit 0
    printf '%s\t%s\t%s\n' "$id" "$state_file" "$pid" >"$cache/$session"
fi
# A cached project id the list no longer has (`keel project reid` renamed it, or
# the project was removed): look the unit up again, as at a prompt, instead of
# writing a folder for the old id. A list that cannot be read changes nothing.
reg="$(kh_config_dir)/projects.json"
jq -e --arg id "$pid" '(.projects[$id] | type) == "object"' "$reg" >/dev/null 2>&1
if [ $? -eq 1 ]; then
    if found=$(lookup); then
        printf '%s\n' "$found" >"$cache/$session"
        IFS=$'\t' read -r id state_file pid <"$cache/$session"
        [ -n "$id" ] || exit 0
    else
        rm -f "$cache/$session"
        exit 0
    fi
fi
[[ "$pid" =~ ^[a-z0-9][a-z0-9-]*$ ]] || exit 0
# The phase being worked, read on every event: a phase can start mid-turn
# (/keel:project-manager moving on to Implement), and a phase cached at the prompt
# logged that whole run under the one before. The first IN_PROGRESS or
# REVISITING phase under phases:.
phase=$(awk '
    /^phases:/ { p = 1; next }
    /^[^ #-]/ { p = 0 }
    p && /- number:/ { n = $0; gsub(/[^0-9]/, "", n) }
    p && /^ +status:/ && /IN_PROGRESS|REVISITING/ { print n; exit }
' "$state_file" 2>/dev/null)
# Object-name safe, the rule keel-board's safeId() applies.
unit_safe=$(sed 's/[^A-Za-z0-9._-]/_/g' <<<"$id")
mkdir -p "$dir/$pid" 2>/dev/null || exit 0
file="$dir/$pid/$unit_safe.jsonl"
old="$dir/$unit_safe.jsonl"
# A log from before projects: into place, once, and never over a log already there.
if [ ! -e "$file" ] && [ -f "$old" ]; then
    mv -n "$old" "$file" 2>/dev/null
fi

# One compact line; jq stamps the time (ms) as the line is written.
jq -c --arg phase "$phase" --arg app "${KEEL_APP:-claude}" '{
    ts: (now * 1000 | floor),
    event: .hook_event_name,
    session: .session_id,
    app: (if .hook_event_name == "SessionStart" or .hook_event_name == "UserPromptSubmit" then $app else null end),
    agent: (.agent_id // null),
    agentType: (.agent_type // null),
    tool: (.tool_name // null),
    kind: (.notification_type // .source // .reason // null),
    phase: (if $phase == "" then null else $phase end)
} | with_entries(select(.value != null))' <<<"$input" >>"$file" 2>/dev/null

# A turn or session just ended: bring the unit's state.yaml figures up to date
# (phases[].engaged_minutes and .sessions, time_spent). In the background, so the event never
# waits on node; keel time writes only when a figure changed.
case "$event" in
    Stop | SessionEnd) (cd "${cwd:-.}" 2>/dev/null && "$scripts/keel-time" --write >/dev/null 2>&1 &) ;;
esac

case "$event" in
    SessionStart | UserPromptSubmit | PostToolUse)
        if [ "${KEEL_APP:-claude}" = claude ] && . "$scripts/lib/state-check.sh" 2>/dev/null; then
            broken=$(kst_problem "$state_file" "$session")
            [ -z "$broken" ] || jq -n --arg e "$event" --arg c "$broken" '{hookSpecificOutput: {hookEventName: $e, additionalContext: $c}}'
        fi
        ;;
    SessionEnd) rm -f "$cache/$session" "$dir/.checked/$session" ;;
esac
exit 0

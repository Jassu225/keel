# lib/hook-apps.sh — what differs between the apps whose hooks run `keel hook event`
# (scripts/keel-hook): one entry per app in kha_use. keel-hook itself names no app's event,
# tool, file or process. Claude Code is not here: its hooks are the plugin's own.
#
# After `kha_use <app>` (1: an app without an entry):
#   KHA_APP      its id, as KEEL_APP gives it to time-log.sh and keel-board's notice scripts
#   KHA_RECORDS  the folder under keel's data with what Keel keeps per session. Readers
#                elsewhere know it by name (keel-board codex-sessions.ts, master-live.mjs)
#   KHA_PROC     the name of the app's process, for the live record
#   KHA_PAGE, KHA_PAGE_QUEUE, KHA_PAGE_PLAN
#                pages in rules/: the app's own; one more where keel-messaging is off; the
#                plan skill's
#   KHA_NOTE_IMPLEMENT  what is said when the implementation's skill is opened
#   KHA_JQ       jq functions over the event's JSON:
#                  skill   create_plan or implement-plan when this event opens that skill, else null
#                  asks    what the session now waits on the person for: {tool, until}, else null.
#                          tool is Claude Code's name for it; until: see keel-hook, the wait record
#                  logged  the event under Claude Code's names, for time-log.sh
#   kha_on <dir>            0: the checkout switches Keel on in this app. Asked on every event
#   kha_messaging_on <dir>  0: keel-messaging too
#   kha_fill <log>          how full the session's context is, in percent, or nothing
#   kha_plan_mode <log>     0: plan mode is on
#   kha_name <session>      the name the app itself shows for the session, or nothing
#   kha_name_lost <session> 0: the session lost its name to a newer one
#   kha_set_name <session> <name>  names it in the app

kha_use() { # app
  case "$1" in
    (codex)
      . "$(dirname "${BASH_SOURCE[0]}")/codex.sh" || return 1
      KHA_APP=codex KHA_RECORDS=codex-sessions KHA_PROC=codex
      KHA_PAGE=codex.md KHA_PAGE_QUEUE=codex-queue.md KHA_PAGE_PLAN=codex-plan.md
      KHA_NOTE_IMPLEMENT="Keel: when checks you were asked to run fail or hang because of the sandbox, ask once for all of them, as one command."
      KHA_JQ='
        def skill:
          if .hook_event_name == "UserPromptSubmit" then ((.prompt // "") | capture("\\$keel:(?<s>create_plan|implement-plan)(?![A-Za-z0-9_-])").s)? // null
          elif .hook_event_name == "PreToolUse" and .tool_name == "Bash" then ((.tool_input.command? // "" | strings) | (capture("(^|[/\\s\"\u0027])(?<s>create_plan|implement-plan)/SKILL\\.md") // capture("(^|[;&|\\s])cd [^;&|\n]*/(?<s>create_plan|implement-plan)/?[\"\u0027]?\\s*(&&|;|\n)(.|\n)*SKILL\\.md")).s)? // null
          else null end;
        def asks:
          if .hook_event_name == "PermissionRequest" then {tool: "PermissionRequest", until: "turn"}
          elif .hook_event_name != "PreToolUse" then null
          elif .tool_name == "request_user_input" then {tool: "AskUserQuestion", until: "turn"}
          elif .tool_name == "request_user_input_async" then {tool: "AskUserQuestion", until: "prompt"}
          else null end;
        def logged:
          if .hook_event_name == "PermissionRequest" then .hook_event_name = "Notification" | .notification_type = "permission_prompt"
          elif .hook_event_name == "Interrupt" then .hook_event_name = "Stop"
          else . end;'
      kha_on() { kcx_on "$1"; }
      kha_messaging_on() { kcx_messaging_on "$1"; }
      # The last token_count of the log; its info is null before the first response.
      kha_fill() { tail -n 400 "$1" 2>/dev/null | grep -F '"type":"token_count"' | tail -1 | jq -r '.payload.info // empty | select((.model_context_window // 0) > 0) | (100 * .last_token_usage.total_tokens / .model_context_window | floor)' 2>/dev/null; }
      # Codex 0.178 never says "plan" in a hook's permission_mode; its session log has the mode of each turn.
      kha_plan_mode() { [ -f "$1" ] && [ "$(grep -oE '"collaboration_mode_kind":"[a-z_]+"' "$1" | tail -1)" = '"collaboration_mode_kind":"plan"' ]; }
      _kha_named() { tail -n 2000 "${CODEX_HOME:-$HOME/.codex}/session_index.jsonl" 2>/dev/null | grep -F "\"id\":\"$1\"" | tail -1; }
      kha_name() { _kha_named "$1" | jq -r '.thread_name // empty' 2>/dev/null; }
      # codex-setup.mjs name gives the older session of two with one name a suffix.
      kha_name_lost() { _kha_named "$1" | grep -qF " · ${1: -4}\""; }
      kha_set_name() { node "$SCRIPTS/codex-setup.mjs" name "$1" "$2"; }
      ;;
    (*) return 1 ;;
  esac
}

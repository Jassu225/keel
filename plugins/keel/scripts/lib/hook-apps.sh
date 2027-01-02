# lib/hook-apps.sh — what differs between the apps whose hooks run `keel hook event`
# (scripts/keel-hook): one entry per app in kha_use. keel-hook itself names no app's event,
# tool, file or process. Claude Code is not here: its hooks are the plugin's own.
#
# After `kha_use <app>` (1: an app without an entry):
#   KHA_APP      its id, as KEEL_APP gives it to time-log.sh and keel-board's notice scripts
#   KHA_RECORDS  the folder under keel's data with what Keel keeps per session. Readers
#                elsewhere know it by name (keel-board codex-sessions.ts, master-live.mjs)
#   KHA_TELLS    the events whose text reaches the model. A check that says something only once
#                runs at these alone
#   KHA_PAGE, KHA_PAGE_QUEUE, KHA_PAGE_PLAN
#                pages in rules/: the app's own; one more where keel-messaging is off; the
#                plan skill's. No KHA_PAGE: the launcher gives the rules, SessionStart adds none
#   KHA_NOTE_IMPLEMENT  what is said when the implementation's skill is opened, or empty
#   KHA_KEEPS_NAME  1: the app takes no name from outside, so Keel's record alone holds it
#   KHA_WAKES    1: a turn can start without a prompt, so a tool call makes an idle session busy
#   KHA_JQ       jq functions over the event's JSON:
#                  skill   create_plan or implement-plan when this event opens that skill, else null
#                  asks    what the session now waits on the person for: {tool, until}, else null.
#                          tool is Claude Code's name for it; until: see keel-hook, the wait record
#                  edits   the file this event is about to change, where the app lets a session that
#                          planned go on to build; else null
#                  logged  the event under Claude Code's names, for time-log.sh
#   kha_input               INPUT made over into what keel-hook reads (Claude Code's names, a subagent's
#                           event under its parent's session); INPUT empty: nothing to do
#   kha_on <dir>            0: the checkout switches Keel on in this app. Asked on every event
#   kha_messaging_on <dir>  0: keel-messaging too
#   kha_fill <log>          how full the session's context is, in percent, or nothing
#   kha_plan_mode <log>     0: plan mode is on
#   kha_no_plan_mode        0: this event switches to a plan mode Keel has its own review for, here on this Mac
#   kha_pid <session>       the process of the session's window, or nothing
#   kha_name <session>      the name the app itself shows for the session, or nothing
#   kha_name_lost <session> 0: the session lost its name to a newer one
#   kha_set_name <session> <name>  names it in the app
#   kha_title <pid> <name>  writes the name into the title of the session's window, where the app itself doesn't

kha_use() { # app
  case "$1" in
    (codex)
      . "$(dirname "${BASH_SOURCE[0]}")/codex.sh" || return 1
      KHA_APP=codex KHA_RECORDS=codex-sessions KHA_KEEPS_NAME='' KHA_WAKES=''
      KHA_TELLS=' SessionStart UserPromptSubmit PostToolUse Stop '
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
        def edits: null;
        def logged:
          if .hook_event_name == "PermissionRequest" then .hook_event_name = "Notification" | .notification_type = "permission_prompt"
          elif .hook_event_name == "Interrupt" then .hook_event_name = "Stop"
          else . end;'
      kha_input() { :; }
      # The nearest codex above this hook.
      kha_pid() {
        local IFS=$' \t\n' p="$PPID" n pp c # IFS: the caller's `IFS=tab read` would reach in here
        for ((n = 0; n < 12; n++)); do
          [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null || return 0
          read -r pp c < <(ps -o ppid=,comm= -p "$p" 2>/dev/null) || return 0
          if [ "${c##*/}" = codex ]; then echo "$p"; return 0; fi
          p="$pp"
        done
      }
      kha_on() { kcx_on "$1"; }
      kha_messaging_on() { kcx_messaging_on "$1"; }
      # The last token_count of the log; its info is null before the first response.
      kha_fill() { tail -n 400 "$1" 2>/dev/null | grep -F '"type":"token_count"' | tail -1 | jq -r '.payload.info // empty | select((.model_context_window // 0) > 0) | (100 * .last_token_usage.total_tokens / .model_context_window | floor)' 2>/dev/null; }
      # Codex 0.178 never says "plan" in a hook's permission_mode; its session log has the mode of each turn.
      kha_plan_mode() { [ -f "$1" ] && [ "$(grep -oE '"collaboration_mode_kind":"[a-z_]+"' "$1" | tail -1)" = '"collaboration_mode_kind":"plan"' ]; }
      kha_no_plan_mode() { return 1; }
      _kha_named() { tail -n 2000 "${CODEX_HOME:-$HOME/.codex}/session_index.jsonl" 2>/dev/null | grep -F "\"id\":\"$1\"" | tail -1; }
      kha_name() { _kha_named "$1" | jq -r '.thread_name // empty' 2>/dev/null; }
      # codex-setup.mjs name gives the older session of two with one name a suffix.
      kha_name_lost() { _kha_named "$1" | grep -qF " · ${1: -4}\""; }
      kha_set_name() { node "$SCRIPTS/codex-setup.mjs" name "$1" "$2"; }
      ;;
    # Grok Build. Its hooks file is the worktree's own .grok/hooks/keel.json (grok-files.mjs). Names and fields as
    # grok 2.0.31 sends them (docs/grok-support.md): Claude Code's field names stand beside its own, tools have its own.
    (grok)
      KHA_APP=grok KHA_RECORDS=grok-sessions KHA_KEEPS_NAME=1 KHA_WAKES=1
      KHA_TELLS=' PostToolUse Stop '
      KHA_PAGE='' KHA_PAGE_QUEUE='' KHA_PAGE_PLAN='' KHA_NOTE_IMPLEMENT=''
      unset KEEL_MASTER_LAUNCH # no master runs here
      KHA_JQ='
        def phase_skill($before; $after): capture($before + "(?:keel-)?(?<s>create[_-]plan|implement-plan)" + $after).s | if . == "create-plan" then "create_plan" else . end;
        def skill:
          if .hook_event_name == "UserPromptSubmit" then ((.prompt // "" | strings) | phase_skill("(^|\\s)/"; "(?![A-Za-z0-9_-])"))? // null
          elif .hook_event_name != "PreToolUse" then null
          elif .tool_name == "Read" then ((.tool_input.file_path? // "" | strings) | phase_skill("(^|/)"; "/SKILL\\.md$"))? // null
          elif .tool_name == "Bash" then ((.tool_input.command? // "" | strings) | (phase_skill("(^|[/\\s\"\u0027])"; "/SKILL\\.md") // phase_skill("(^|[;&|\\s])cd [^;&|\n]*/"; "/?[\"\u0027]?\\s*(&&|;|\n)(.|\n)*SKILL\\.md")))? // null
          else null end;
        def asks:
          if .hook_event_name == "Notification" and .notification_type == "permission_prompt" then {tool: "PermissionRequest", until: "turn"}
          elif .hook_event_name == "PreToolUse" and .tool_name == "AskUserQuestion" then {tool: "AskUserQuestion", until: "turn"}
          elif .hook_event_name == "PreToolUse" and .tool_name == "Bash" and ((.tool_input.command? // "" | strings) | test("^\\s*keel plan-review(\\s|$)")) then {tool: "ExitPlanMode", until: "review"}
          else null end;
        def edits: if .hook_event_name == "PreToolUse" and (.tool_name | IN("Write", "Edit", "Delete", "NotebookEdit")) then (.tool_input.file_path // null) else null end;
        def logged: if .hook_event_name == "Interrupt" then .hook_event_name = "Stop" else . end;'
      # A subagent has a session id of its own, and only SubagentStart names both: noted there, so that its later events
      # count as its parent session's (the top one, also for a subagent of a subagent).
      kha_input() {
        local dir id child parent=""
        . "$(dirname "${BASH_SOURCE[0]}")/keel-home.sh" || { INPUT=""; return; }
        dir="$(kh_plugin_dir keel data)/$KHA_RECORDS/parents"
        IFS=$'\t' read -r id child < <(jq -r '[.session_id, (if .hook_event_name == "SubagentStart" then .agent_id else null end)] | map(. // "") | @tsv' <<<"$INPUT" 2>/dev/null)
        [[ "$id" =~ ^[A-Za-z0-9_-]+$ ]] || { INPUT=""; return; }
        [ ! -f "$dir/$id" ] || parent="$(head -1 "$dir/$id")"
        if [[ "$child" =~ ^[A-Za-z0-9_-]+$ ]]; then mkdir -p "$dir" && printf '%s\n' "${parent:-$id}" >"$dir/$child"; fi
        INPUT="$(jq -c --arg parent "$parent" '
          (.agent_type != null or $parent != "") as $sub
          | if (.hook_event_name == "Stop" and .reason == "shutdown")
              or ($sub and (.hook_event_name | IN("SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "StopCancelled", "SessionEnd"))) then empty
            else {
              hook_event_name: (.hook_event_name | if IN("StopFailure", "StopCancelled") then "Interrupt" else . end),
              session_id: (if $parent != "" then $parent else .session_id end),
              cwd, transcript_path, permission_mode, notification_type, reason, prompt, stop_hook_active, last_assistant_message, agent_type, tool_use_id,
              agent_id: (if $sub then .agent_id // .session_id else null end),
              source: ({new: "startup", load: "resume"}[.source // ""] // .source),
              tool_name: ({run_terminal_command: "Bash", read_file: "Read", write: "Write", search_replace: "Edit", edit_notebook: "NotebookEdit", EditNotebook: "NotebookEdit",
                           spawn_subagent: "Task", ask_user_question: "AskUserQuestion", enter_plan_mode: "EnterPlanMode"}[.tool_name // ""] // .tool_name),
              tool_input: (.resolvedPath as $path | .tool_input
                | if type == "object" and ((.file_path // .target_file // .target_notebook) != null) then .file_path = ($path // .file_path // .target_file // .target_notebook) else . end)
            } | with_entries(select(.value != null)) end' <<<"$INPUT" 2>/dev/null)"
      }
      # The hooks run in Grok's background service, not under the window: its own list names the window's process. At the
      # very start the entry may still be on its way.
      # Only seen while Grok's own title is off (keel setup grok). A hook has no terminal: the window's process has.
      kha_title() {
        local tty
        tty="$(ps -o tty= -p "$1" 2>/dev/null | tr -d ' ')"
        case "$tty" in (tty*) printf '\033]0;%s\007' "${2//[[:cntrl:]]/}" >"/dev/$tty" ;; esac
      }
      kha_pid() {
        local p n
        for n in 1 2 3 4 5; do
          p="$(jq -r --arg id "$1" '[.[] | select(.session_id == $id) | .pid | numbers] | last // empty' "${GROK_HOME:-$HOME/.grok}/active_sessions.json" 2>/dev/null)"
          [ -z "$p" ] || break
          [ "$EVENT" = SessionStart ] || return 0
          sleep 0.1
        done
        case "$(ps -o comm= -p "${p:-0}" 2>/dev/null)" in (grok | */grok | */grok-*) echo "$p" ;; esac
      }
      # Keel's own file there is the switch.
      kha_on() {
        local d="$1"
        while [ -n "$d" ] && [ "$d" != / ]; do
          if [ -f "$d/.grok/hooks/keel.json" ]; then KHA_ROOT="$d"; return 0; fi
          [ -e "$d/.git" ] && return 1
          d="$(dirname "$d")"
        done
        return 1
      }
      kha_messaging_on() { return 1; }
      kha_fill() { :; } # auto-mode, which the nudge is for, doesn't run here
      kha_plan_mode() { [ "$(jq -r '.permission_mode // empty' <<<"$INPUT" 2>/dev/null)" = plan ]; }
      # The plan is reviewed with `keel plan-review`. Grok's own plan mode would open its review as well, whatever a hook
      # answers (measured), and its plan tool asks for a short plan.
      kha_no_plan_mode() { [ "$(jq -r '.tool_name // empty' <<<"$INPUT" 2>/dev/null)" = EnterPlanMode ] && . "$SCRIPTS/lib/plannotator.sh" && kpl_bin >/dev/null; }
      kha_name() { :; }
      kha_name_lost() { return 1; }
      kha_set_name() { :; }
      ;;
    (*) return 1 ;;
  esac
}

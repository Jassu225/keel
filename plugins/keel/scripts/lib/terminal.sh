# lib/terminal.sh — open a command in a brand-new terminal window (sourced).
#
#   ks_open_terminal <cmd> [args…]              → 0 and the app's name on stdout, else 1
#   ks_start_window <dir> <title> <cmd> [args…] → the same for a session, in <dir>
#
# Every session Keel starts runs in a window, never in the background. Ghostty
# (/Applications or ~/Applications), else Terminal.app. Ghostty: a new instance
# (-n) that neither restores nor saves window state (a config with
# window-save-state = always would add blank windows beside it) and quits when
# its window closes. Terminal.app: `do script` with the command quoted.
# KS_WINDOW_BG=1 gives the focus back to the app that had it (a restart: the person
# may be typing somewhere else). Ghostty makes its window only once it is the active
# app, so `open -g` would leave it without one: it comes to the front for a moment.
#
# `open` hands the caller's environment to the app. A window opened from a Claude
# session (the master starting a ticket, a restart) must not carry that session's
# variables: KEEL_MASTER_DIR would make a ticket act as the master, and CLAUDE_PID
# would mark it as the old session's. So CLAUDE*, KEEL_* and TMUX* are taken out
# (CLAUDE_CONFIG_DIR stays); what the new session needs is in its command, such as
# the try variables (lib/try-guard.sh, ktg_try_env_*).
# From a Codex session, CODEX_* too (CODEX_HOME stays), and what Codex sets for the
# commands it runs so that they print plain text: with NO_COLOR every window of the new
# app, and the Codex in it, would have no colours.
# Also out, from any caller: Keel's tokens (the keel-board daemon loads them into its own
# environment and hands them on to what it starts) and a Codex proxy left over from the
# session that opened the window, whose proxy dies with it (lib/session-env.sh).
# Terminal.app inherits nothing from the caller (`do script` runs in Terminal's own shell),
# so only the Ghostty path needs this; keel-claude and keel-codex clean again at their top.
#
# `open` and `osascript` are blocked in the Bash sandbox: a script using this
# must be in the sandbox's excludedCommands (keel setup claude-settings).

_KS_TERM_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$_KS_TERM_DIR/try-guard.sh"
. "$_KS_TERM_DIR/session-env.sh"

# The pid of the app in front, or nothing.
ks_front_pid() { lsappinfo info -only pid "$(lsappinfo front 2>/dev/null)" 2>/dev/null | sed -n 's/.*=\([0-9][0-9]*\).*/\1/p'; }
# Once another app has come to the front (up to 5 s), put app $1 back there. Best effort.
ks_give_focus_back() {
  local was="$1" now i
  [ -n "$was" ] || return 0
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    sleep 0.25
    now="$(ks_front_pid)"
    if [ -n "$now" ] && [ "$now" != "$was" ]; then
      sleep 0.5 # its window is made as it becomes active
      osascript -l JavaScript -e 'ObjC.import("AppKit")' \
        -e "\$.NSRunningApplication.runningApplicationWithProcessIdentifier($was).activateWithOptions(2)" >/dev/null 2>&1 || true
      return 0
    fi
  done
  return 0
}

ks_open_terminal() {
  local app="" a
  # KEEL_GHOSTTY_DIRS (a colon-separated list) is for tests; the default is the real places.
  local dirs="${KEEL_GHOSTTY_DIRS:-/Applications:$HOME/Applications}" d
  local IFS=:
  for d in $dirs; do a="$d/Ghostty.app"; [ -d "$a" ] && app="$a" && break; done
  IFS=$' \t\n'

  if [ -n "$app" ]; then
    local v clean=()
    for v in $(compgen -e); do
      case "$v" in CLAUDE_CONFIG_DIR | CODEX_HOME) ;; CLAUDE* | CODEX_* | KEEL_* | TMUX*) clean+=(-u "$v") ;; esac
    done
    if [ -n "${CODEX_THREAD_ID:-}${CODEX_CI:-}" ]; then
      for v in NO_COLOR TERM COLORTERM LANG LC_CTYPE LC_ALL PAGER GIT_PAGER GH_PAGER; do clean+=(-u "$v"); done
    fi
    kse_unset_args --window
    clean+=(${KSE_UNSET[@]+"${KSE_UNSET[@]}"})
    local front=""
    [ -z "${KS_WINDOW_BG:-}" ] || front="$(ks_front_pid)"
    env ${clean[@]+"${clean[@]}"} open -na "$app" --args --window-save-state=never --quit-after-last-window-closed=true -e "$@" >/dev/null 2>&1 \
      && { ks_give_focus_back "$front"; echo Ghostty; return 0; }
    return 1
  fi
  local cmd
  cmd="$(printf '%q ' "$@")"
  # An AppleScript string: backslashes (printf %q's escapes) and quotes escaped.
  cmd="${cmd//\\/\\\\}"
  cmd="${cmd//\"/\\\"}"
  local front=(-e 'tell application "Terminal" to activate')
  [ -z "${KS_WINDOW_BG:-}" ] || front=()
  osascript ${front[@]+"${front[@]}"} \
    -e "tell application \"Terminal\" to do script \"exec $cmd\"" >/dev/null 2>&1 \
    && { echo Terminal; return 0; }
  return 1
}

# The window runs the command through a login shell (the user's PATH) and
# keel-window; once the command ends it is the user's shell. Prints where it opened; 1 on failure.
ks_start_window() {
  local dir="$1" title="$2"; shift 2
  local sh="${SHELL:-/bin/zsh}" inner app
  # In try mode the new window must stay in it (refuse when it cannot).
  ktg_try_env_args || return 1
  inner="exec $(printf '%q ' "$_KS_TERM_DIR/../keel-window" "$dir")$(ktg_try_env_quoted)$(printf '%q ' "$@")"
  app="$(ks_open_terminal "$sh" -lc "$inner")" || return 1
  echo "started $title in a new $app window"
}

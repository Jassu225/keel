# lib/terminal.sh — open a command in a brand-new terminal window (sourced).
#
#   ks_open_terminal <cmd> [args…]              → 0 and the app's name on stdout, else 1
#   ks_start_window <dir> <title> <cmd> [args…] → the same for a session, in <dir>
#
# A session Keel starts runs in a window; only when none opens does ks_start_window start it
# without one (macOS's own `screen`: a terminal nobody sees, which can be opened later; never tmux).
# Ghostty (/Applications or ~/Applications), else Terminal.app. Ghostty: a new instance
# (-n) that neither restores nor saves window state (a config with
# window-save-state = always would add blank windows beside it) and quits when
# its window closes. Terminal.app: `do script` with the command quoted.
# KS_WINDOW_BG=1 gives the focus back to the app that had it (a restart: the person
# may be typing somewhere else). Ghostty makes its window only once it is the active
# app, so `open -g` would leave it without one: it comes to the front for a moment.
#
# A locked screen: no app becomes the active one behind it, so Ghostty makes no window, and `open`
# says 0 all the same. Then the window is Terminal.app's, which is asked by script and need not be in front.
#
# Started means the window ran its command, not that `open` said 0 (ks_start_window): the window gets a
# ticket (a temp file) and claims it first thing (keel-window --ticket). Not claimed in KS_WINDOW_WAIT
# seconds: the ticket is taken back and the next way is tried, with a ticket of its own. A window that opens after that (as the screen
# is unlocked) finds no ticket and closes, so it never starts a second session or ends the one a restart left.
#
# `open` hands the caller's environment to the app. A window opened from a Claude
# session (the master starting a ticket, a restart) must not carry that session's
# variables: KEEL_MASTER_DIR would make a ticket act as the master, and CLAUDE_PID
# would mark it as the old session's. So CLAUDE*, KEEL_* and TMUX* are taken out
# (CLAUDE_CONFIG_DIR stays); what the new session needs is in its command, such as
# the try variables (lib/try-guard.sh, ktg_try_env_*).
# From a Codex session, CODEX_* too (CODEX_HOME stays), and what Codex sets for the
# commands it runs so that they print plain text: with NO_COLOR every window of the new
# app, and the Codex in it, would have no colours. From a Grok Build session the same, and its marks.
# Also out, from any caller: Keel's tokens (the keel-board daemon loads them into its own
# environment and hands them on to what it starts; lib/session-env.sh).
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

# Whether this Mac's screen is locked (the daemon's PATH lacks /usr/sbin).
ks_screen_locked() { PATH="$PATH:/usr/sbin" ioreg -n Root -d1 2>/dev/null | grep -qE '"CGSSessionScreenIsLocked" ?= ?Yes'; }

# KS_CLEAN: the `env` arguments that take the caller's own variables out (above).
ks_clean_env() {
  local v
  KS_CLEAN=()
  for v in $(compgen -e); do
    case "$v" in CLAUDE_CONFIG_DIR | CODEX_HOME) ;; CLAUDE* | CODEX_* | KEEL_* | TMUX*) KS_CLEAN+=(-u "$v") ;; esac
  done
  # GROK_AGENT in a new window would make a person's own commands there pass for an agent's (claude-keel-restart refuses it).
  for v in GROK_AGENT GROK_SESSION_ID CURSOR_AGENT; do [ -z "${!v:-}" ] || KS_CLEAN+=(-u "$v"); done
  if [ -n "${CODEX_THREAD_ID:-}${CODEX_CI:-}${GROK_AGENT:-}" ]; then
    for v in NO_COLOR TERM COLORTERM LANG LC_CTYPE LC_ALL PAGER GIT_PAGER GH_PAGER; do KS_CLEAN+=(-u "$v"); done
  fi
  kse_unset_args
  KS_CLEAN+=(${KSE_UNSET[@]+"${KSE_UNSET[@]}"})
}

ks_open_terminal() {
  local app="" a locked=""
  ! ks_screen_locked || locked=1
  # KEEL_GHOSTTY_DIRS (a colon-separated list) is for tests; the default is the real places.
  local dirs="${KEEL_GHOSTTY_DIRS:-/Applications:$HOME/Applications}" d
  local IFS=:
  for d in $dirs; do a="$d/Ghostty.app"; [ -d "$a" ] && app="$a" && break; done
  IFS=$' \t\n'

  if [ -n "$app" ] && [ -z "$locked" ]; then
    ks_clean_env
    local front=""
    [ -z "${KS_WINDOW_BG:-}" ] || front="$(ks_front_pid)"
    env ${KS_CLEAN[@]+"${KS_CLEAN[@]}"} open -na "$app" --args --window-save-state=never --quit-after-last-window-closed=true -e "$@" >/dev/null 2>&1 \
      && { ks_give_focus_back "$front"; echo Ghostty; return 0; }
    return 1
  fi
  local cmd
  cmd="$(printf '%q ' "$@")"
  # An AppleScript string: backslashes (printf %q's escapes) and quotes escaped.
  cmd="${cmd//\\/\\\\}"
  cmd="${cmd//\"/\\\"}"
  local front=(-e 'tell application "Terminal" to activate')
  [ -z "${KS_WINDOW_BG:-}$locked" ] || front=()
  # Behind a locked screen nobody can answer macOS's "wants to control Terminal": don't wait for it.
  local limit=()
  [ -z "$locked" ] || limit=(perl -e 'alarm shift; exec @ARGV or exit 1' "${KS_WINDOW_WAIT:-20}")
  ${limit[@]+"${limit[@]}"} osascript ${front[@]+"${front[@]}"} \
    -e "tell application \"Terminal\" to do script \"exec $cmd\"" >/dev/null 2>&1 \
    && { echo Terminal; return 0; }
  return 1
}

# Runs <cmd> [args…] with no window: ks_open_hidden <name> <cmd> [args…]. An app needs a terminal all the same:
# macOS's own `screen` holds one. It says 0 even when it started nothing, so only the ticket tells.
ks_open_hidden() {
  local name="$1"; shift
  ks_clean_env
  PATH="$PATH:/usr/bin" env ${KS_CLEAN[@]+"${KS_CLEAN[@]}"} screen -U -dmS "$name" "$@" </dev/null >/dev/null 2>&1
}

# Runs the command through a login shell (the user's PATH) and keel-window: in a window (once the command
# ends it is the user's shell), else without one, with Remote Control on (Claude Code's: it is how such a
# session is reached; KEEL_NO_WINDOW: keel-codex skips the question nobody would answer). Prints where it started, once the command runs there;
# 1 when it runs nowhere, with why on stderr. Without a window nobody sees an app that refuses to start, so
# its first KS_HIDDEN_WATCH seconds are watched: ended with an error by then is a failure, told with the last
# lines of its screen.
ks_start_window() {
  local dir="$1" title="$2"; shift 2
  local sh="${SHELL:-/bin/zsh}" how app name ticket inner ends flags remote code text why="no window opened"
  # In try mode the new session must stay in it (refuse when it cannot).
  ktg_try_env_args || return 1
  ! ks_screen_locked || why="$why: this Mac's screen is locked"
  # A name to type; the time keeps a restart's apart from the session it replaces.
  name="$(printf '%s' "$title" | tr -c 'A-Za-z0-9_-' '-')-$(date +%H%M%S)"
  for how in window screen; do
    ticket="$(mktemp "${TMPDIR:-/tmp}/keel-window.XXXXXX" 2>/dev/null || mktemp /tmp/keel-window.XXXXXX)" || return 1
    flags=(--ticket "$ticket") remote=""
    [ "$how" = window ] || { flags+=(--no-window); remote="env KEEL_REMOTE_CONTROL=1 KEEL_NO_WINDOW=1 "; : >"$ticket.watch"; }
    inner="exec $(printf '%q ' "$_KS_TERM_DIR/../keel-window" "${flags[@]}" "$dir")$(ktg_try_env_quoted)$remote$(printf '%q ' "$@")"
    if if [ "$how" = window ]; then app="$(ks_open_terminal "$sh" -lc "$inner")"; else ks_open_hidden "$name" "$sh" -lc "$inner"; fi; then
      ends=$((SECONDS + ${KS_WINDOW_WAIT:-20}))
      while [ -e "$ticket" ] && [ "$SECONDS" -lt "$ends" ]; do sleep 0.2; done
    fi
    # Taking it back is a rename, as claiming it is: only one of the two can win.
    if mv "$ticket" "$ticket.off" 2>/dev/null; then rm -f "$ticket.off" "$ticket.watch"; continue; fi
    case "$how" in
      window) echo "started $title in a new ${app:-terminal} window" ;;
      screen)
        ends=$((SECONDS + ${KS_HIDDEN_WATCH:-20}))
        while [ ! -e "$ticket.end" ] && [ "$SECONDS" -lt "$ends" ]; do sleep 0.2; done
        code="$(head -1 "$ticket.end" 2>/dev/null || true)" text="$(tail -n +2 "$ticket.end" 2>/dev/null || true)"
        rm -f "$ticket.watch" "$ticket.end"
        if [ -n "$code" ] && [ "$code" != 0 ]; then
          echo "$title did not start: $why; without one it ended at once (exit $code):" >&2
          printf '%s\n' "${text:-(nothing on its screen)}" | sed 's/^/  /' >&2
          return 1
        fi
        echo "started $title without a window ($why). To see it, in a terminal on this Mac: screen -r $name"
        [ -z "$code" ] || echo "it has ended already (exit 0)"
        ;;
    esac
    return 0
  done
  echo "$title did not start: $why, and it did not start without one either. A window that still opens later closes by itself" >&2
  return 1
}

#!/bin/bash
# bootstrap.sh — SessionStart hook. Idempotent; runs in every session but does
# heavy work only on first run / dependency change. Steps:
#   1. the per-Mac data folder (~/.keel/plugins/keel/data/board, KEEL_BOARD_DATA
#      overrides; docs/ks-flow-multi-project-spec.md D5), renaming the old
#      per-repo folder into it once. No project is chosen here: the daemon
#      follows every project added with `keel project add` (no project.conf).
#   1b. once per Mac, the data and config folders move into keel's (~/.keel), only
#      while neither the daemon nor the board runs (docs/keel-board-merge-plan.md)
#   2. node_modules diff-install + build into <data folder>/daemon
#   3. render + (re)load the launchd agent so the daemon runs 24/7
# TRY MODE (KEEL_TRY=1, set only by stash/bin/keel-board-try): a second, separate keel-board
# for trying this clone on one project. Own data folder (~/.claude/plugins/data/
# keel-board/try, KEEL_BOARD_DATA overrides), own launchd job (com.keel.board.try),
# own ports (board 4318, PocketBase 8091), PocketBase only (a Firestore store is
# refused here: it is shared with the normal keel-board). Step 1's move/rename/
# symlink is skipped whole, and nothing of the normal setup is stopped,
# renamed or rewritten: not its job, its plist, its folder or port 4317.
# Run as the SessionStart hook (KEEL_BOARD_HOOK=1, keel's hooks.json), it does nothing
# outside a project on the list with its board switch on, and prints one
# line when this device is behind the store's Keel version (versioning:
# <dataDir>/version-status.json, written by the daemon). KEEL_BOARD_NO_RESTART=1
# (`keel board update`, which restarts it itself) skips the daemon restart.
# KEEL_BOARD_IF_DOWN=1 (a Codex session's start, keel's keel-hook): a daemon that is built and
# loaded is left as it is, and only that line is printed. A Codex session's environment is not
# Claude Code's, so writing the launchd job from it could restart the daemon at every
# change of app.
set -euo pipefail

PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
TRY=0
[ "${KEEL_TRY:-}" = 1 ] && TRY=1
if [ "$TRY" = 1 ]; then
  LABEL="com.keel.board.try"
  TRY_BOARD_PORT="${KEEL_TRY_BOARD_PORT:-4318}"
  TRY_PB_PORT="${KEEL_TRY_PB_PORT:-8091}"
  # Never the normal keel-board's ports (4317, 8090), never each other, numbers
  # only: a try board on a live port could stop or answer for the live one.
  case "$TRY_BOARD_PORT$TRY_PB_PORT" in *[!0-9]*) TRY_PORT_BAD=1 ;; esac
  if [ -n "${TRY_PORT_BAD:-}" ] || [ -z "$TRY_BOARD_PORT" ] || [ -z "$TRY_PB_PORT" ] \
     || [ "$TRY_BOARD_PORT" = 4317 ] || [ "$TRY_BOARD_PORT" = 8090 ] \
     || [ "$TRY_PB_PORT" = 4317 ] || [ "$TRY_PB_PORT" = 8090 ] \
     || [ "$TRY_BOARD_PORT" = "$TRY_PB_PORT" ]; then
    echo "[keel-board] try mode: ports $TRY_BOARD_PORT / $TRY_PB_PORT refused (not 4317 or 8090, not equal, numbers only): nothing started" >&2
    exit 0
  fi
  # Its own Keel config folder (stash/bin/keel-board-try makes it): never ~/.keel/config.
  export KEEL_CONFIG_DIR="${KEEL_CONFIG_DIR:-$HOME/.config/keel-try}"
else
  LABEL="com.keel.board"
fi
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
. "$PLUGIN_ROOT/scripts/launchd-home.sh"
if kb_other_home; then
  echo "[keel-board] HOME ($HOME) is not this account's home folder: the daemon is left alone" >&2
  exit 0
fi
. "$PLUGIN_ROOT/scripts/keel-home.sh"
. "$PLUGIN_ROOT/scripts/options.sh"

# keel's hooks run in every folder: as the hook, go on only in a project on the list
# whose board switch is on (the folder of the hook's input, else the current one). A
# person's `keel board start` is not gated; a handover to another copy is once.
HOOK_SID=""
if [ "${KEEL_BOARD_HOOK:-}" = 1 ]; then
  HOOK_INPUT=""
  [ -t 0 ] || HOOK_INPUT="$(cat)"
  HOOK_CWD=""
  if [ -n "$HOOK_INPUT" ]; then
    HOOK_CWD="$(printf '%s' "$HOOK_INPUT" | jq -r '.cwd // empty' 2>/dev/null)" || HOOK_CWD=""
    HOOK_SID="$(printf '%s' "$HOOK_INPUT" | jq -r '.session_id // empty' 2>/dev/null)" || HOOK_SID=""
  fi
  if [ -z "${KEEL_BOARD_GATED:-}" ] && [ -f "$PLUGIN_ROOT/../scripts/lib/project.sh" ]; then
    (
      set +euo pipefail
      . "$PLUGIN_ROOT/../scripts/lib/keel-config.sh" && . "$PLUGIN_ROOT/../scripts/lib/project.sh" &&
        ksp_switch board "${HOOK_CWD:-$PWD}"
    ) >/dev/null 2>&1 || exit 0
    export KEEL_BOARD_GATED=1
  fi
  HOOK_SID="${HOOK_SID:-${KEEL_BOARD_HOOK_SID:-}}"
  export KEEL_BOARD_HOOK_SID="$HOOK_SID"
fi

# 0) tools + registry ----------------------------------------------------------
for t in node jq git; do
  command -v "$t" >/dev/null 2>&1 || { echo "[keel-board] $t not found on PATH — keel-board is not set up (brew install $t, then keel setup apply in a terminal)" >&2; exit 0; }
done

# A path stored as ~/…, $HOME/… or ${HOME}/… (the same on every machine): the
# home folder put in (as lib/keel-config.sh ksc_expand_home does).
expand_home() {
  case "$1" in
    '~' | '$HOME' | '${HOME}') printf '%s' "$HOME" ;;
    '~/'*) printf '%s/%s' "$HOME" "${1#\~/}" ;;
    '$HOME/'*) printf '%s/%s' "$HOME" "${1#\$HOME/}" ;;
    '${HOME}/'*) printf '%s/%s' "$HOME" "${1#\$\{HOME\}/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# 1) the data folder ---------------------------------------------------------
# One per Mac (scripts/keel-home.sh): $KEEL_BOARD_DATA, else
# ~/.keel/plugins/keel/data/board, or one from before (~/.keel/plugins/keel-board/data,
# ~/.claude/plugins/data/keel-board/mac) until step 1b moves it. $DATA_ROOT
# holds only folders from before. The daemon decides which projects it
# follows (the keel registry); bootstrap no longer needs KEEL_PROJECT_ROOT_PATH and
# writes no project.conf (an old one is left where it is).
DATA_ROOT="$HOME/.claude/plugins/data/keel-board"
DATA_DIR="$(kh_board_data)"
# Try mode must never run in the normal setup's folder (a stray KEEL_BOARD_DATA).
if [ "$TRY" = 1 ] && kh_is_normal_board_data "$DATA_DIR"; then
  echo "[keel-board] try mode (KEEL_TRY=1) is pointed at the normal data folder ($DATA_DIR): not started. Unset KEEL_BOARD_DATA, or use stash/bin/keel-board-try." >&2
  exit 0
fi

# Dev mode (bin/keel-board-dev on): the daemon and board run from the clone named in
# <data>/dev-mode.json. Any other copy (the installed one, run by every session's
# SessionStart) builds, renders and reloads nothing: its build would replace the
# dev one in <data>/daemon. A marker whose folder is gone is ignored.
if [ "$TRY" = 0 ] && [ -f "$DATA_DIR/dev-mode.json" ]; then
  DEV_ROOT="$(jq -r '.root // empty' "$DATA_DIR/dev-mode.json" 2>/dev/null || true)"
  if [ -n "$DEV_ROOT" ] && [ -x "$DEV_ROOT/bin/keel-board" ] \
     && [ "$(cd "$DEV_ROOT" && pwd -P)" != "$(cd "$PLUGIN_ROOT" && pwd -P)" ]; then
    echo "[keel-board] dev mode: the board runs from $DEV_ROOT — this copy leaves it alone (keel-board-dev off goes back)" >&2
    exit 0
  fi
fi

# One-time move into the per-Mac folder, when it does not exist yet: the folder
# the existing launchd plist's CLAUDE_PLUGIN_DATA names (the per-repo folder the
# daemon ran from), else the one per-repo folder with a project.conf, else one
# of the old `<plugin>-<marketplace>` folders (the move this script made
# before). A rename, never a copy or a delete; anything else is left (the
# doctor names leftovers). Right after the rename a symlink is left at the old
# path pointing at the new folder: a session still running the old bootstrap
# (SessionStart also runs on /clear and compaction) then reads and writes the
# same folder instead of recreating an empty one. A symlink there is not a
# leftover and is never renamed again.
REFUSE_MOVE=0
# Try mode: no move, no rename, no symlink, no board stop (none of it is the try setup's).
if [ "$TRY" = 0 ] && [ ! -d "$DATA_DIR" ]; then
  FROM=""
  WHY=""
  if [ -f "$PLIST" ]; then
    PLIST_DATA="$(plutil -extract EnvironmentVariables.CLAUDE_PLUGIN_DATA raw -o - "$PLIST" 2>/dev/null || true)"
    case "$PLIST_DATA" in
      "$DATA_ROOT"/*)
        if [ -d "$PLIST_DATA" ] && [ "$PLIST_DATA" != "$DATA_DIR" ]; then
          FROM="$PLIST_DATA"
          WHY="the launchd job's data folder"
        fi
        ;;
    esac
  fi
  if [ -z "$FROM" ]; then
    CONFS=()
    for c in "$DATA_ROOT"/*/project.conf; do
      # A symlink (left by an earlier move) is not a leftover folder.
      [ -L "$(dirname "$c")" ] && continue
      [ -f "$c" ] && [ "$(dirname "$c")" != "$DATA_DIR" ] && CONFS+=("$(dirname "$c")")
    done
    if [ "${#CONFS[@]}" -eq 1 ]; then
      FROM="${CONFS[0]}"
      WHY="the one per-repo data folder"
    elif [ "${#CONFS[@]}" -gt 1 ] && [ -z "${KEEL_BOARD_DATA:-}" ]; then
      # Never start the daemon on an empty per-Mac folder (it would also be
      # created here, and the next run would take it for the real one): stop,
      # name the folders, and say which command picks one.
      REFUSE_MOVE=1
      CONF_LIST="${CONFS[*]}"
      MSG="several per-repo data folders under $DATA_ROOT and none named by the launchd job ($CONF_LIST): the daemon is not started. Pick the one in use: mkdir -p $(dirname "$DATA_DIR") && mv <folder> $DATA_DIR (then start a new session or run keel board start)"
      echo "[keel-board] $MSG" >&2
      [ "${KEEL_BOARD_HOOK:-}" = 1 ] && jq -nc --arg m "keel-board: $MSG" '{systemMessage: $m}'
      exit 0
    fi
  fi
  if [ -z "$FROM" ] && [ "$REFUSE_MOVE" = 0 ]; then
    # Only the named old folders: ${CLAUDE_PLUGIN_DATA} is Claude's own data dir
    # for an installed plugin and must never be moved away.
    for legacy in "$HOME/.claude/plugins/data/ks-flow-karmasuite" \
                  "$HOME/.claude/plugins/data/ks-flow-inline"; do
      [ -d "$legacy" ] || continue
      [ -L "$legacy" ] && continue
      if [ -e "$legacy/daemon/dist" ] || [ -d "$legacy/pocketbase/pb_data" ]; then
        FROM="$legacy"
        WHY="the old plugin data folder"
        break
      fi
    done
  fi
  if [ -n "$FROM" ]; then
    mkdir -p "$(dirname "$DATA_DIR")"
    # The daemon runs from the old folder: stopped first, so it does not write
    # there again mid-move. Step 3 below loads it again from the new folder
    # (the plist changes with it).
    if [ -f "$PLIST" ]; then
      launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
    fi
    # So is a board started from the old folder (`keel board open`): stopped the
    # way `keel board close` does (whatever listens on the board port; here only a
    # process whose working folder is the old one, or one lsof cannot place).
    BOARD_PORT="${CLAUDE_PLUGIN_OPTION_board_port:-4317}"
    for bpid in $(lsof -ti tcp:"$BOARD_PORT" -sTCP:LISTEN 2>/dev/null || true); do
      bcwd="$(lsof -a -p "$bpid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1 || true)"
      case "$bcwd" in
        "" | "$FROM" | "$FROM"/*)
          if kill "$bpid" 2>/dev/null; then
            echo "[keel-board] board stopped (port $BOARD_PORT): it ran from the old data folder; keel board open starts it again" >&2
          fi
          ;;
      esac
    done
    if mv "$FROM" "$DATA_DIR"; then
      # The old path stays valid (see above). Never over something that exists.
      if [ ! -e "$FROM" ] && [ ! -L "$FROM" ]; then
        ln -s "$DATA_DIR" "$FROM" 2>/dev/null \
          || echo "[keel-board] could not link $FROM -> $DATA_DIR (an older session may recreate it)" >&2
      fi
      echo "[keel-board] data folder moved ($WHY): $FROM -> $DATA_DIR (a board still running from the old folder: keel board restart)" >&2
    else
      echo "[keel-board] could not move $FROM to $DATA_DIR: starting it empty" >&2
    fi
  fi
fi

DAEMON_DIR="$DATA_DIR/daemon"
mkdir -p "$DATA_DIR"
# The options the plugin had (scripts/options.sh): saved once from the job, read ever after.
if [ "$TRY" = 0 ]; then
  kbo_save "$DATA_DIR" "$PLIST" || true
  kbo_load "$DATA_DIR"
fi

# A per-repo folder that is a real directory again while the per-Mac folder
# exists (recreated by an older bootstrap in an unreloaded session): left
# untouched, logged once per set of folders; the doctor (keel-board:datadir) names it.
if [ "$TRY" = 0 ] && [ -z "${KEEL_BOARD_DATA:-}" ]; then
  STALE=()
  for d in "$DATA_ROOT"/*/; do
    d="${d%/}"
    [ -L "$d" ] && continue
    [ -f "$d/project.conf" ] || continue
    [ "$d" = "$DATA_DIR" ] && continue
    STALE+=("$d")
  done
  if [ "${#STALE[@]}" -gt 0 ]; then
    STALE_LIST="${STALE[*]}"
    if [ "$(cat "$DATA_DIR/.stale-folders-logged" 2>/dev/null || true)" != "$STALE_LIST" ]; then
      echo "[keel-board] per-repo data folder(s) found next to $DATA_DIR, left as they are: $STALE_LIST (an older session may have recreated them; keel doctor names them)" >&2
      printf '%s' "$STALE_LIST" >"$DATA_DIR/.stale-folders-logged" 2>/dev/null || true
    fi
  fi
fi

# Versioning: one line for the session when this device is behind (or its last
# update failed), as a systemMessage. Printed on exit, whatever step ends the run.
version_line() {
  [ "${KEEL_BOARD_HOOK:-}" = 1 ] || return 0
  local f="$DATA_DIR/version-status.json" msg
  [ -f "$f" ] || return 0
  msg="$(jq -r '
    def failed: ((.update.state // "") as $s | $s == "failed" or $s == "refused");
    # The daemon'"'"'s hourly release check (`keel update --check`): what is newer.
    def newrel: [.release.plugins[]? | select(.latest != null and .installed != .latest)];
    if (.needsProjectMove // false) then
      "Keel board: your data needs the one-time project move: run `keel board migrate-projects` in a terminal on one Mac; until then this device'"'"'s board is read-only"
    elif (.versionBehind or .schemaBehind) then
      "Keel on this device is "
      + (if .versionBehind then "behind (\(.version) → \(.storeVersion))"
         else "behind on the data format (schema \(.schemaVersion) → \(.storeSchemaVersion))" end)
      + (if .schemaBehind then "; its board is read-only" else "" end)
      + (if .dev then ": run `keel update` (dev build: \(.devReason // "not a release"))"
         elif .heldFrom then ": held by `keel setup copies use` until a release newer than \(.heldFrom)"
         elif failed then ": run `keel update` (\(.update.reason // "see update.log"))"
         else ": it is updating itself (keel update)" end)
    elif ((.release.state // "") == "available") and (newrel | length > 0) then
      "a new Keel release for this device (" + ([newrel[] | "\(.plugin) \(.latest)"] | join(", ")) + ")"
      + (if failed then ": run `keel update` (\(.update.reason // "see update.log"))"
         else ": it is updating itself (keel update)" end)
    elif failed then "Keel on this device could not update: run `keel update` (\(.update.reason // "see update.log"))"
    else empty end' "$f" 2>/dev/null)" || return 0
  [ -n "$msg" ] || return 0
  # Once per session start: an older keel-board's hook may run beside keel's.
  if [[ "${HOOK_SID:-}" =~ ^[A-Za-z0-9_-]+$ ]]; then
    local said="$DATA_DIR/notify-state/version-$HOOK_SID"
    mkdir -p "$DATA_DIR/notify-state" 2>/dev/null || true
    [ -z "$(find "$said" -maxdepth 0 -mmin +1 2>/dev/null)" ] || rmdir "$said" 2>/dev/null || true
    mkdir "$said" 2>/dev/null || return 0
  fi
  jq -nc --arg m "$msg" '{systemMessage: $m}'
  return 0
}
# One run at a time from here on: two sessions starting together, or an older keel-board's
# hook beside keel's, must not build into one folder. A lock whose run is gone is taken over.
LOCKED=0
kb_lock() {
  local n=0 max=2400 pid # half seconds; the hook has 120 s
  [ "${KEEL_BOARD_HOOK:-}" != 1 ] || max=200
  while ! mkdir "$DATA_DIR/bootstrap.lock" 2>/dev/null; do
    n=$((n + 1))
    [ "$n" -le "$max" ] || return 1
    pid="$(cat "$DATA_DIR/bootstrap.lock/pid" 2>/dev/null || true)"
    if { [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; } || [ -n "$(find "$DATA_DIR/bootstrap.lock" -maxdepth 0 -mmin +30 2>/dev/null)" ]; then
      rm -rf "$DATA_DIR/bootstrap.lock"
      continue
    fi
    sleep 0.5
  done
  echo $$ >"$DATA_DIR/bootstrap.lock/pid"
  LOCKED=1
}
kb_unlock() {
  [ "$LOCKED" = 0 ] || rm -rf "$DATA_DIR/bootstrap.lock"
  LOCKED=0
}
# The daemon's launchd job. Enabled before it is loaded (a disabled job's bootstrap
# fails); tried again while the old one is still being torn down (macOS "5: Input/output
# error", "37: already in progress").
kb_job_loaded() { launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; }
# Whether the loaded job came from another file than ours (a test's throwaway home once did that, and the
# real daemon was gone until someone reloaded it): it must be reloaded, never restarted.
kb_job_foreign() {
  local from
  from="$(launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | sed -n 's/^[[:space:]]*path = //p' | head -1)" || true
  [ -n "$from" ] && [ "$from" != "$PLIST" ] && ! [ "$from" -ef "$PLIST" ]
}
kb_load_job() {
  local i=0
  launchctl enable "gui/$(id -u)/$LABEL" 2>/dev/null || true
  until launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || kb_job_loaded; do
    i=$((i + 1))
    if [ "$i" -ge 20 ]; then
      echo "[keel-board] the daemon's launchd job did not load: run \`keel board restart\`" >&2
      return 1
    fi
    sleep 0.5
  done
  BOOTED_OUT=0
}
# Unloaded, then waited for (bounded). Until it is loaded again, on_exit loads it
# should this run end first (a hook's timeout).
BOOTED_OUT=0
kb_reload_job() {
  local i=0
  BOOTED_OUT=1
  launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
  while kb_job_loaded && [ "$i" -lt 20 ]; do
    i=$((i + 1))
    sleep 0.5
  done
  kb_load_job
}
on_exit() {
  [ "$BOOTED_OUT" = 0 ] || kb_load_job || true
  kb_unlock
  version_line
}
trap on_exit EXIT
if [ "${KEEL_BOARD_IF_DOWN:-}" = 1 ] && [ "$TRY" = 0 ] && [ -f "$DAEMON_DIR/dist/daemon.js" ] \
  && kb_job_loaded && ! kb_job_foreign; then
  exit 0
fi

# The store, decided before anything is built (try mode refuses Firestore here).
# Resolve the effective provider the SAME way the daemon/board do (see
# src/lib/config.ts): explicit db_provider wins; else firestore iff a cloud
# project is configured; else pocketbase (the zero-config local default).
# The raw names in $DATA_DIR/.env count too (the daemon and board load that file).
# Always exit 0: a missing .env is "no value", and a failing $(envval …) in a
# plain assignment would stop the script under set -e.
ENV_FILE="$(kh_board_file "$DATA_DIR" env)"
envval() { [ -f "$ENV_FILE" ] || return 0; sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*['\"]\{0,1\}\([^'\"]*\)['\"]\{0,1\}[[:space:]]*$/\1/p" "$ENV_FILE" | tail -1; }
# A file that does not end with a newline gets one before a line is appended to it.
env_end_newline() {
  [ -s "$1" ] || return 0
  [ -z "$(tail -c 1 "$1")" ] || printf '\n' >>"$1"
}
: "${CLAUDE_PLUGIN_OPTION_db_provider:=$(envval DB_PROVIDER)}"
: "${CLAUDE_PLUGIN_OPTION_firestore_mode:=$(envval FIRESTORE_MODE)}"
: "${CLAUDE_PLUGIN_OPTION_gcp_project_id:=$(envval FIREBASE_PROJECT_ID)}"
DBP="${CLAUDE_PLUGIN_OPTION_db_provider:-}"
if [ -z "$DBP" ]; then
  if [ "${CLAUDE_PLUGIN_OPTION_firestore_mode:-emulator}" = "cloud" ] \
     && [ -n "${CLAUDE_PLUGIN_OPTION_gcp_project_id:-}" ]; then
    DBP=firestore
  else
    DBP=pocketbase
  fi
fi

if [ "$TRY" = 1 ] && [ "$DBP" != "pocketbase" ]; then
  MSG="try mode (KEEL_TRY=1) needs the PocketBase store, not $DBP: a Firestore database is shared with your normal keel-board and a test board must not write into it. Nothing was started. Unset db_provider / DB_PROVIDER for the try setup."
  echo "[keel-board] $MSG" >&2
  [ "${KEEL_BOARD_HOOK:-}" = 1 ] && jq -nc --arg m "keel-board (try): $MSG" '{systemMessage: $m}'
  exit 0
fi

if ! kb_lock; then
  echo "[keel-board] another run is still setting the board up" >&2
  [ "${KEEL_BOARD_HOOK:-}" = 1 ] && exit 0
  exit 1
fi

# 1b) the board's folders into keel's ----------------------------------------
# ~/.keel/plugins/keel/{data,config}/board (src/lib/keel-home-move.mjs): each swapped
# with a link in one step, only while neither the daemon nor the board runs. With the
# job loaded nothing moves; `keel board restart` (it stops first) and the daemon's own
# start get there. The same run puts right a file older code saved over its link.
# Not in try mode, nor with another data folder.
if [ "$TRY" = 0 ] && kh_is_normal_board_data "$DATA_DIR"; then
  JOB_LOADED=0
  ! launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || JOB_LOADED=1
  KEEL_BOARD_JOB_LOADED="$JOB_LOADED" KEEL_BOARD_LOCK_PID="$$" node "$PLUGIN_ROOT/src/lib/keel-home-move.mjs" board 2>&1 \
    | sed 's/^/[keel-board] /' >&2 || true
  DATA_DIR="$(kh_board_data)"
  DAEMON_DIR="$DATA_DIR/daemon"
  ENV_FILE="$(kh_board_file "$DATA_DIR" env)"
fi

# 2) dependency diff-install + build ----------------------------------------
# Reinstall only when the bundled manifest differs from the installed copy
# (the documented $CLAUDE_PLUGIN_DATA pattern), or when dist is missing.
NEED_BUILD=0
if [ ! -f "$DAEMON_DIR/dist/daemon.js" ] || [ -e "$DAEMON_DIR/.unbuilt" ]; then
  NEED_BUILD=1
elif ! diff -q "$PLUGIN_ROOT/src/package.json" "$DAEMON_DIR/package.json" >/dev/null 2>&1; then
  NEED_BUILD=1
else
  # Compare lib/ AND every top-level entrypoint. Naming daemon.ts alone missed a
  # changed, added, or deleted sibling (transcript-backup.ts, transcript-restore.ts
  # …), so an edit to one of those shipped nothing. `diff -q` on the directory
  # listing catches additions and deletions too; excluding dist/ and node_modules
  # keeps it to source.
  if ! diff -qr -x .claude "$PLUGIN_ROOT/src/lib" "$DAEMON_DIR/lib" >/dev/null 2>&1; then
    NEED_BUILD=1
  else
    for f in "$PLUGIN_ROOT"/src/*.ts; do
      [ -e "$f" ] || continue
      if ! diff -q "$f" "$DAEMON_DIR/$(basename "$f")" >/dev/null 2>&1; then
        NEED_BUILD=1
        break
      fi
    done
    # …and a source deleted upstream must also force a rebuild, so the prune runs.
    if [ "$NEED_BUILD" = "0" ]; then
      for f in "$DAEMON_DIR"/*.ts; do
        [ -e "$f" ] || continue
        [ -e "$PLUGIN_ROOT/src/$(basename "$f")" ] || { NEED_BUILD=1; break; }
      done
    fi
  fi
fi

# The release the daemon reports (board/'s manifest version, keel's, not its
# package.json) and the plugin folder it came from: <daemon>/build.json. A new
# version or folder alone needs no rebuild, only the file: the daemon reads it
# again. boardHash says whether anything else under board/ changed, and so
# whether the running daemon has to restart.
kb_board_hash() { # <board folder>: its content, the manifest aside (it changes at every release)
  (cd "$1" && find . -type f ! -path './.claude-plugin/*' ! -path '*/node_modules/*' ! -path '*/.next/*' \
    ! -path '*/dist/*' ! -path '*/.claude/*' ! -name '*.tsbuildinfo' ! -name .DS_Store -print0 |
    LC_ALL=C sort -z | xargs -0 shasum | shasum | cut -c1-40)
}
kb_daemon_current() { # the running daemon was started from what build.json names now
  local h pid
  h="$(jq -r '.boardHash // empty' "$DAEMON_DIR/build.json" 2>/dev/null)" || return 1
  [ -n "$h" ] || return 1
  pid="$(jq -r --arg h "$h" 'select(.boardHash == $h) | .pid // empty' "$DATA_DIR/daemon-status.json" 2>/dev/null)" || return 1
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}
PLUGIN_VERSION="$(jq -r '.version // empty' "$PLUGIN_ROOT/.claude-plugin/plugin.json" 2>/dev/null || true)"
# A newer copy built the daemon: this older one (a session not reloaded yet, a
# worktree's older install) hands the run to it instead of building its own
# version over it (scripts/newer-build.sh). Its bootstrap prints the session line.
. "$PLUGIN_ROOT/scripts/newer-build.sh"
if NEWER_ROOT="$(kb_newer_root "$DAEMON_DIR/build.json" "$PLUGIN_VERSION")" && [ "$TRY" = 0 ]; then
  echo "[keel-board] the daemon runs Keel $(jq -r '.version' "$DAEMON_DIR/build.json"), newer than this copy ($PLUGIN_VERSION): handing over to $NEWER_ROOT (/reload-plugins loads it here)" >&2
  kb_unlock
  trap - EXIT
  exec "$NEWER_ROOT/scripts/bootstrap.sh"
fi
# Keel's own copy of this release (or a newer one) is the one to build from: a Claude Code
# cache copy hands over to it (scripts/newer-build.sh kb_keel_copy_root; never under either
# dev marker). A Keel copy isn't under the cache, so it never hands over: no loop.
if [ "$TRY" = 0 ] && KEEL_COPY="$(kb_keel_copy_root "$PLUGIN_VERSION" "$PLUGIN_ROOT" "$DATA_DIR")"; then
  echo "[keel-board] Keel's own copy of the board is $(jq -r '.version' "$KEEL_COPY/.claude-plugin/plugin.json"), not older than this copy ($PLUGIN_VERSION): handing over to $KEEL_COPY" >&2
  # Held there by a person: it builds itself, whatever built last. A keel-board from before 0.45
  # doesn't know holds and would hand back to this copy, for ever.
  if kb_held >/dev/null; then export KEEL_BOARD_ALLOW_OLDER=1; fi
  kb_unlock
  trap - EXIT
  exec "$KEEL_COPY/scripts/bootstrap.sh"
fi
BUILD_STALE=0
if [ "$(jq -r '"\(.version // "")|\(.pluginRoot // "")"' "$DAEMON_DIR/build.json" 2>/dev/null || true)" != "$PLUGIN_VERSION|$PLUGIN_ROOT" ]; then
  BUILD_STALE=1
fi

if [ "$NEED_BUILD" = "1" ]; then
  echo "[keel-board] installing/building daemon into $DAEMON_DIR" >&2
  mkdir -p "$DAEMON_DIR"
  # Prune stale sources first: `cp -R` is purely ADDITIVE, so an entrypoint
  # deleted upstream lingers here and breaks the build against the module it
  # imported (exactly what archive.ts / backfill-archive.ts did after the
  # uploader was consolidated). node_modules is deliberately kept — it is the
  # expensive part; dist is rebuilt below anyway.
  find "$DAEMON_DIR" -maxdepth 1 -name '*.ts' -delete 2>/dev/null || true
  rm -rf "$DAEMON_DIR/lib"
  # The last good dist is kept until npm says the new one is built: a failed build
  # leaves the daemon able to start again, and .unbuilt has the next run build.
  : >"$DAEMON_DIR/.unbuilt"
  if [ -f "$DAEMON_DIR/dist/daemon.js" ]; then
    rm -rf "$DAEMON_DIR/dist.prev"
    mv "$DAEMON_DIR/dist" "$DAEMON_DIR/dist.prev"
  fi
  rm -rf "$DAEMON_DIR/dist"
  # Sources only: a clone's own node_modules/dist would ride along with cp -R.
  rsync -a --exclude node_modules --exclude dist --exclude .claude "$PLUGIN_ROOT/src/" "$DAEMON_DIR/"
  # Use a data-dir-local npm cache to avoid the common ~/.npm root-owned EPERM.
  if ! ( cd "$DAEMON_DIR" && npm install --no-audit --no-fund --cache "$DATA_DIR/.npm" && npm run build ) >&2; then
    if [ -d "$DAEMON_DIR/dist.prev" ]; then
      rm -rf "$DAEMON_DIR/dist"
      mv "$DAEMON_DIR/dist.prev" "$DAEMON_DIR/dist"
    fi
    echo "[keel-board] the daemon did not build: the one built before stays" >&2
    exit 1
  fi
  rm -rf "$DAEMON_DIR/dist.prev" "$DAEMON_DIR/.unbuilt"
fi
if [ "$NEED_BUILD" = "1" ] || [ "$BUILD_STALE" = "1" ]; then
  mkdir -p "$DAEMON_DIR"
  # Renamed into place: the daemon reads it while this runs.
  jq -n --arg v "$PLUGIN_VERSION" --arg r "$PLUGIN_ROOT" --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --arg h "$(kb_board_hash "$PLUGIN_ROOT")" \
    '{version: $v, pluginRoot: $r, builtAt: $t, boardHash: $h}' >"$DAEMON_DIR/build.json.tmp"
  mv "$DAEMON_DIR/build.json.tmp" "$DAEMON_DIR/build.json"
fi

# 2b) PocketBase store -------------------------------------------------------
PB_VERSION=0.39.2
if [ "$DBP" = "pocketbase" ]; then
  PB_DIR="$DATA_DIR/pocketbase"
  mkdir -p "$PB_DIR"
  # Schema migrations are always refreshed from the bundled plugin.
  rm -rf "$PB_DIR/pb_migrations"
  cp -R "$PLUGIN_ROOT/pocketbase/pb_migrations" "$PB_DIR/pb_migrations"

  if [ ! -x "$PB_DIR/pocketbase" ]; then
    OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
    ARCH="$(uname -m)"
    case "$ARCH" in
      x86_64 | amd64) ARCH=amd64 ;;
      arm64 | aarch64) ARCH=arm64 ;;
    esac
    ASSET="pocketbase_${PB_VERSION}_${OS}_${ARCH}.zip"
    URL="https://github.com/pocketbase/pocketbase/releases/download/v${PB_VERSION}/${ASSET}"
    echo "[keel-board] downloading PocketBase ${PB_VERSION} (${OS}/${ARCH})" >&2
    TMP_ZIP="$(mktemp -t keel-board-pb)"
    if curl -fsSL "$URL" -o "$TMP_ZIP"; then
      unzip -o -q "$TMP_ZIP" pocketbase -d "$PB_DIR"
      chmod +x "$PB_DIR/pocketbase"
    else
      echo "[keel-board] PocketBase download failed ($URL) — board store unavailable until resolved" >&2
    fi
    rm -f "$TMP_ZIP"
  fi

  # Ensure a superuser exists so the first-run admin installer doesn't block.
  # (Operational reads/writes use public collection rules — no auth needed.)
  if [ -x "$PB_DIR/pocketbase" ]; then
    PB_EMAIL="keel-board@example.com"
    if grep -q '^POCKETBASE_ADMIN_PASSWORD=' "$ENV_FILE" 2>/dev/null; then
      PB_PASS="$(grep '^POCKETBASE_ADMIN_PASSWORD=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
    else
      # Finite input → no SIGPIPE (a piped `tr </dev/urandom | head` aborts the
      # script under `set -o pipefail`).
      PB_PASS="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-24)"
      mkdir -p "$(dirname "$ENV_FILE")"
      env_end_newline "$ENV_FILE"
      printf 'POCKETBASE_ADMIN_EMAIL=%s\nPOCKETBASE_ADMIN_PASSWORD=%s\n' \
        "$PB_EMAIL" "$PB_PASS" >>"$ENV_FILE"
    fi
    "$PB_DIR/pocketbase" superuser upsert "$PB_EMAIL" "$PB_PASS" \
      --dir="$PB_DIR/pb_data" --migrationsDir="$PB_DIR/pb_migrations" >/dev/null 2>&1 || true
  fi
fi

# 2c) Firestore key check -----------------------------------------------------
if [ "$DBP" = "firestore" ]; then
  FS_CRED="${CLAUDE_PLUGIN_OPTION_firestore_credentials:-$(envval FIRESTORE_CREDENTIALS)}"
  if [ -n "$FS_CRED" ] && [ ! -r "$(expand_home "$FS_CRED")" ]; then
    echo "[keel-board] Firestore key $FS_CRED is not readable — the daemon can't reach the store (keel setup store firestore ...)" >&2
  fi
fi

# 3) launchd agent -----------------------------------------------------------
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "[keel-board] node not found on PATH; daemon not installed" >&2
  exit 0
fi
NODE_DIR="$(dirname "$NODE_BIN")"
DAEMON_JS="$DAEMON_DIR/dist/daemon.js"

emit_env() {
  local k v
  if [ "$TRY" = 1 ]; then
    # Try mode: the try setup's own environment, and only that. The ports, the
    # store and the Keel config folder are the try ones whatever the session's
    # options say; the memory clone and the project root are empty (a value in
    # the launchd job beats the Keel config store); the plugin folders are this
    # clone's.
    for k in workflow_user idle_minutes notify_throttle_sec; do
      v="$(eval "printf '%s' \"\${CLAUDE_PLUGIN_OPTION_${k}:-}\"")"
      [ -n "$v" ] || continue
      printf '    <key>CLAUDE_PLUGIN_OPTION_%s</key><string>%s</string>\n' "$k" "$v"
    done
    printf '    <key>CLAUDE_PLUGIN_OPTION_db_provider</key><string>pocketbase</string>\n'
    printf '    <key>CLAUDE_PLUGIN_OPTION_pocketbase_port</key><string>%s</string>\n' "$TRY_PB_PORT"
    printf '    <key>CLAUDE_PLUGIN_OPTION_board_port</key><string>%s</string>\n' "$TRY_BOARD_PORT"
    printf '    <key>KEEL_TRY</key><string>1</string>\n'
    printf '    <key>KEEL_TRY_BOARD_PORT</key><string>%s</string>\n' "$TRY_BOARD_PORT"
    printf '    <key>KEEL_TRY_PB_PORT</key><string>%s</string>\n' "$TRY_PB_PORT"
    printf '    <key>KEEL_BOARD_DATA</key><string>%s</string>\n' "$DATA_DIR"
    printf '    <key>KEEL_CONFIG_DIR</key><string>%s</string>\n' "$KEEL_CONFIG_DIR"
    printf '    <key>KEEL_MEMORY_DIR</key><string></string>\n'
    printf '    <key>KEEL_PROJECT_ROOT_PATH</key><string></string>\n'
    printf '    <key>KEEL_ROOT_KEEL_BOARD</key><string>%s</string>\n' "${KEEL_ROOT_KEEL_BOARD:-$PLUGIN_ROOT}"
    local ks_root="${KEEL_ROOT_KEEL:-}"
    [ -n "$ks_root" ] || { [ -x "$PLUGIN_ROOT/../scripts/keel-project" ] && ks_root="$(cd "$PLUGIN_ROOT/.." && pwd)"; } || true
    [ -z "$ks_root" ] || printf '    <key>KEEL_ROOT_KEEL</key><string>%s</string>\n' "$ks_root"
    return 0
  fi
  # firestore_client_email / firestore_private_key are left out on purpose: the
  # plist is a plain-text file, and a private key doesn't belong in it. Point
  # firestore_credentials (or FIRESTORE_CREDENTIALS in $CLAUDE_PLUGIN_DATA/.env,
  # which the daemon loads itself) at the key file instead.
  for k in project_path workflow_user db_provider firestore_mode gcp_project_id \
           firestore_credentials \
           pocketbase_port idle_minutes notify_throttle_sec board_port; do
    v="$(eval "printf '%s' \"\${CLAUDE_PLUGIN_OPTION_${k}:-}\"")"
    [ -n "$v" ] || continue
    printf '    <key>CLAUDE_PLUGIN_OPTION_%s</key><string>%s</string>\n' "$k" "$v"
  done
  # Dev mode, this copy being the dev one: the keel commands the daemon runs
  # (keel project and the rest) come from the same clone, as in try mode, so a
  # change that spans keel and keel-board is tried whole.
  if [ -f "$DATA_DIR/dev-mode.json" ] && [ -x "$PLUGIN_ROOT/../scripts/keel-project" ]; then
    local dev_root
    dev_root="$(jq -r '.root // empty' "$DATA_DIR/dev-mode.json" 2>/dev/null || true)"
    if [ -n "$dev_root" ] && [ "$(cd "$dev_root" 2>/dev/null && pwd -P)" = "$(cd "$PLUGIN_ROOT" && pwd -P)" ]; then
      printf '    <key>KEEL_ROOT_KEEL</key><string>%s</string>\n' "${KEEL_ROOT_KEEL:-$(cd "$PLUGIN_ROOT/.." && pwd)}"
    fi
  fi
  # Only point firebase-admin at the emulator when firestore is the active
  # provider in emulator mode — pocketbase users never touch Firestore.
  if [ "$DBP" = "firestore" ] && [ "${CLAUDE_PLUGIN_OPTION_firestore_mode:-emulator}" = "emulator" ]; then
    printf '    <key>FIRESTORE_EMULATOR_HOST</key><string>%s</string>\n' \
      "${FIRESTORE_EMULATOR_HOST:-127.0.0.1:8080}"
  fi
}

mkdir -p "$HOME/Library/LaunchAgents"
NEW_PLIST="$(mktemp "${TMPDIR:-/tmp}/keel-board-plist.XXXXXX")"
cat >"$NEW_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$DAEMON_JS</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>CLAUDE_PLUGIN_DATA</key><string>$DATA_DIR</string>
$(emit_env)  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$DATA_DIR/daemon.err.log</string>
</dict>
</plist>
PLIST

UID_NUM="$(id -u)"
# Only the data folder's spelling changed (it moved; the old paths are links): the job file is
# written and the loaded daemon is left as it is, since a reload here could leave the Mac without
# one. It gets the new paths at the next login.
if [ "$TRY" = 0 ] && [ -f "$PLIST" ] && kh_is_normal_board_data "$DATA_DIR"; then
  WAS_JOB="$(cat "$PLIST")"
  for d in "$(kh_plugin_dir keel-board data)" "$HOME/.claude/plugins/data/keel-board/mac"; do
    [ "$d" != "$DATA_DIR" ] && [ "$d" -ef "$DATA_DIR" ] || continue
    # Through variables: bash 3.2 keeps quotes written in a replacement, and trips on a slash in a pattern.
    was="$d/" now="$DATA_DIR/"
    WAS_JOB="${WAS_JOB//"$was"/$now}"
    was="$d<" now="$DATA_DIR<"
    WAS_JOB="${WAS_JOB//"$was"/$now}"
  done
  [ "$WAS_JOB" != "$(cat "$NEW_PLIST")" ] || cp "$NEW_PLIST" "$PLIST"
fi
if ! diff -q "$NEW_PLIST" "$PLIST" >/dev/null 2>&1; then
  mv "$NEW_PLIST" "$PLIST"
  # Not loaded after all: said above; on_exit tries once more.
  if kb_reload_job; then echo "[keel-board] launchd agent (re)loaded" >&2; fi
else
  rm -f "$NEW_PLIST"
  # ensure it is loaded even if the plist was unchanged
  if ! kb_job_loaded; then
    kb_load_job || true
  elif kb_job_foreign; then
    if kb_reload_job; then echo "[keel-board] the launchd job was not this Mac's: loaded again from $PLIST" >&2; fi
  elif { [ "$NEED_BUILD" = "1" ] || [ "$BUILD_STALE" = "1" ]; } && [ -z "${KEEL_BOARD_NO_RESTART:-}" ]; then
    # Rebuilt the daemon (or its version changed) but the plist didn't. Nothing
    # under board/ changed: the running daemon takes the version from build.json
    # (a restart would cut off a running device command). Else it is on old code.
    if kb_daemon_current; then
      echo "[keel-board] nothing under board/ changed: the daemon takes $PLUGIN_VERSION without a restart" >&2
    else
      launchctl kickstart -k "gui/$UID_NUM/$LABEL" 2>/dev/null || true
      echo "[keel-board] daemon restarted (new build)" >&2
    fi
  fi
fi
exit 0

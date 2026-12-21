#!/bin/bash
# bootstrap.sh — SessionStart hook. Idempotent; runs in every session but does
# heavy work only on first run / dependency change. Steps:
#   1. the per-Mac data folder (~/.keel/plugins/keel-board/data, KEEL_BOARD_DATA
#      overrides; docs/ks-flow-multi-project-spec.md D5), renaming the old
#      per-repo folder into it once. No project is chosen here: the daemon
#      follows every project added with `keel project add` (no project.conf).
#   2. node_modules diff-install + build into <data folder>/daemon
#   2d. once per Mac, that folder moves into ~/.keel (docs/keel-home-plan.md)
#   3. render + (re)load the launchd agent so the daemon runs 24/7
# TRY MODE (KEEL_TRY=1, set only by stash/bin/keel-board-try): a second, separate keel-board
# for trying this clone on one project. Own data folder (~/.claude/plugins/data/
# keel-board/try, KEEL_BOARD_DATA overrides), own launchd job (com.keel.board.try),
# own ports (board 4318, PocketBase 8091), PocketBase only (a Firestore store is
# refused here: it is shared with the normal keel-board). Step 1's move/rename/
# symlink is skipped whole, and nothing of the normal setup is stopped,
# renamed or rewritten: not its job, its plist, its folder or port 4317.
# Run as the SessionStart hook (KEEL_BOARD_HOOK=1, hooks.json), it also prints one
# line when this device is behind the store's keel-board version (versioning:
# <dataDir>/version-status.json, written by the daemon). KEEL_BOARD_NO_RESTART=1
# (`keel-board update`, which restarts it itself) skips the daemon restart.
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
. "$PLUGIN_ROOT/scripts/keel-home.sh"

# 0) tools + registry ----------------------------------------------------------
for t in node jq git; do
  command -v "$t" >/dev/null 2>&1 || { echo "[keel-board] $t not found on PATH — keel-board is not set up (brew install $t, then keel setup apply in a terminal)" >&2; exit 0; }
done
# The Keel registry is no longer written here (docs/app-neutral-setup-plan.md, Step 3):
# `keel root` finds a clone by the dev marker or a directory marketplace, and Keel's own
# copy (~/.keel/plugins/keel-board/code/current) by itself. Try mode alone still records
# its clone, in its own config folder's plugins.json (its lookup reads it); never a
# plugin-cache folder or a Keel copy.
if [ "$TRY" = 1 ] && [ -n "${KEEL_CONFIG_DIR:-}" ] && ! kh_is_copy "$PLUGIN_ROOT"; then
  case "$PLUGIN_ROOT" in
    "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/cache/"*|"$HOME/.claude/plugins/cache/"*) ;;
    *)
      KEEL_REG="$(kh_config_dir)/plugins.json"
      if mkdir -p "$(dirname "$KEEL_REG")" 2>/dev/null; then
        { [ -s "$KEEL_REG" ] && cat "$KEEL_REG" || echo '{}'; } 2>/dev/null \
          | jq --arg r "$PLUGIN_ROOT" --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
              '.["keel-board"] = {root: $r, mode: "local", seenAt: $t}' >"$KEEL_REG.tmp.$$" 2>/dev/null \
          && mv "$KEEL_REG.tmp.$$" "$KEEL_REG" 2>/dev/null || rm -f "$KEEL_REG.tmp.$$" 2>/dev/null
      fi
      ;;
  esac
fi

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
# ~/.keel/plugins/keel-board/data, or the folder before ~/.keel
# (~/.claude/plugins/data/keel-board/mac) until step 2d moves it. $DATA_ROOT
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
      MSG="several per-repo data folders under $DATA_ROOT and none named by the launchd job ($CONF_LIST): the daemon is not started. Pick the one in use: mkdir -p $(dirname "$DATA_DIR") && mv <folder> $DATA_DIR (then start a new session or run keel-board start)"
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
    # So is a board started from the old folder (`keel-board open`): stopped the
    # way `keel-board close` does (whatever listens on the board port; here only a
    # process whose working folder is the old one, or one lsof cannot place).
    BOARD_PORT="${CLAUDE_PLUGIN_OPTION_board_port:-4317}"
    for bpid in $(lsof -ti tcp:"$BOARD_PORT" -sTCP:LISTEN 2>/dev/null || true); do
      bcwd="$(lsof -a -p "$bpid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1 || true)"
      case "$bcwd" in
        "" | "$FROM" | "$FROM"/*)
          if kill "$bpid" 2>/dev/null; then
            echo "[keel-board] board stopped (port $BOARD_PORT): it ran from the old data folder; keel-board open starts it again" >&2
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
      echo "[keel-board] data folder moved ($WHY): $FROM -> $DATA_DIR (a board still running from the old folder: keel-board restart)" >&2
    else
      echo "[keel-board] could not move $FROM to $DATA_DIR: starting it empty" >&2
    fi
  fi
fi

DAEMON_DIR="$DATA_DIR/daemon"
mkdir -p "$DATA_DIR"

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
      echo "[keel-board] per-repo data folder(s) found next to $DATA_DIR, left as they are: $STALE_LIST (an older session may have recreated them; keel setup doctor names them)" >&2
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
    # The daemon'"'"'s hourly release check (`keel setup update --check`): what is newer.
    def newrel: [.release.plugins[]? | select(.latest != null and .installed != .latest)];
    if (.needsProjectMove // false) then
      "keel-board: your data needs the one-time project move: run `keel-board migrate-projects` in a terminal on one Mac; until then this device'"'"'s board is read-only"
    elif (.versionBehind or .schemaBehind) then
      "keel-board on this device is "
      + (if .versionBehind then "behind (\(.version) → \(.storeVersion))"
         else "behind on the data format (schema \(.schemaVersion) → \(.storeSchemaVersion))" end)
      + (if .schemaBehind then "; its board is read-only" else "" end)
      + (if .dev then ": run `keel-board update` (dev build: \(.devReason // "not a release"))"
         elif failed then ": run `keel-board update` (\(.update.reason // "see update.log"))"
         else ": it is updating itself (keel-board update)" end)
    elif ((.release.state // "") == "available") and (newrel | length > 0) then
      "a new Keel release for this device (" + ([newrel[] | "\(.plugin) \(.latest)"] | join(", ")) + ")"
      + (if failed then ": run `keel setup update` (\(.update.reason // "see update.log"))"
         else ": it is updating itself (keel setup update)" end)
    elif failed then "keel-board on this device could not update: run `keel-board update` (\(.update.reason // "see update.log"))"
    else empty end' "$f" 2>/dev/null)" || return 0
  [ -n "$msg" ] && jq -nc --arg m "$msg" '{systemMessage: $m}'
  return 0
}
# Step 2d stops the daemon and step 3 loads it again: whatever ends the run in
# between, the job is loaded as it was (its old paths are links by then).
JOB_DOWN=0
on_exit() {
  [ "$JOB_DOWN" = 0 ] || launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || true
  version_line
}
trap on_exit EXIT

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

# 2) dependency diff-install + build ----------------------------------------
# Reinstall only when the bundled manifest differs from the installed copy
# (the documented $CLAUDE_PLUGIN_DATA pattern), or when dist is missing.
NEED_BUILD=0
if [ ! -f "$DAEMON_DIR/dist/daemon.js" ]; then
  NEED_BUILD=1
elif ! diff -q "$PLUGIN_ROOT/src/package.json" "$DAEMON_DIR/package.json" >/dev/null 2>&1; then
  NEED_BUILD=1
else
  # Compare lib/ AND every top-level entrypoint. Naming daemon.ts alone missed a
  # changed, added, or deleted sibling (transcript-backup.ts, transcript-restore.ts
  # …), so an edit to one of those shipped nothing. `diff -q` on the directory
  # listing catches additions and deletions too; excluding dist/ and node_modules
  # keeps it to source.
  if ! diff -qr "$PLUGIN_ROOT/src/lib" "$DAEMON_DIR/lib" >/dev/null 2>&1; then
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

# The release the daemon reports (keel-board's plugin.json version, not its
# package.json) and the plugin folder it came from: <daemon>/build.json. A new
# version or folder alone needs no rebuild, only the file and a restart.
PLUGIN_VERSION="$(jq -r '.version // empty' "$PLUGIN_ROOT/.claude-plugin/plugin.json" 2>/dev/null || true)"
# A newer copy built the daemon: this older one (a session not reloaded yet, a
# worktree's older install) hands the run to it instead of building its own
# version over it (scripts/newer-build.sh). Its bootstrap prints the session line.
. "$PLUGIN_ROOT/scripts/newer-build.sh"
if NEWER_ROOT="$(kb_newer_root "$DAEMON_DIR/build.json" "$PLUGIN_VERSION")" && [ "$TRY" = 0 ]; then
  echo "[keel-board] the daemon runs keel-board $(jq -r '.version' "$DAEMON_DIR/build.json"), newer than this copy ($PLUGIN_VERSION): handing over to $NEWER_ROOT (/reload-plugins loads it here)" >&2
  trap - EXIT
  exec "$NEWER_ROOT/scripts/bootstrap.sh"
fi
# Keel's own copy of this release (or a newer one) is the one to build from: a Claude Code
# cache copy hands over to it (scripts/newer-build.sh kb_keel_copy_root; never under either
# dev marker). A Keel copy isn't under the cache, so it never hands over: no loop.
if [ "$TRY" = 0 ] && KEEL_COPY="$(kb_keel_copy_root "$PLUGIN_VERSION" "$PLUGIN_ROOT" "$DATA_DIR")"; then
  echo "[keel-board] Keel's own copy of keel-board is $(jq -r '.version' "$KEEL_COPY/.claude-plugin/plugin.json"), not older than this copy ($PLUGIN_VERSION): handing over to $KEEL_COPY" >&2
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
  rm -rf "$DAEMON_DIR/lib" "$DAEMON_DIR/dist"
  # Sources only: a clone's own node_modules/dist would ride along with cp -R.
  rsync -a --exclude node_modules --exclude dist --exclude .claude "$PLUGIN_ROOT/src/" "$DAEMON_DIR/"
  # Use a data-dir-local npm cache to avoid the common ~/.npm root-owned EPERM.
  ( cd "$DAEMON_DIR" && npm install --no-audit --no-fund --cache "$DATA_DIR/.npm" && npm run build ) >&2
fi
if [ "$NEED_BUILD" = "1" ] || [ "$BUILD_STALE" = "1" ]; then
  mkdir -p "$DAEMON_DIR"
  jq -n --arg v "$PLUGIN_VERSION" --arg r "$PLUGIN_ROOT" --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{version: $v, pluginRoot: $r, builtAt: $t}' >"$DAEMON_DIR/build.json"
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

# 2d) the folder into ~/.keel ---------------------------------------------------
# Once per Mac (src/lib/keel-home-move.mjs): a rename, a link at the old path, and
# .env, board-settings.json, device.json and master/ into their own places. It
# comes after the build, so the daemon is down only for the rename: stopped here,
# loaded again by step 3 from the new folder, or from the old one if the move
# failed (it is then as it was). The same run also puts right a link that older
# code saved over. Not in try mode, nor with another data folder.
BOARD_STOPPED=0
MOVER="$PLUGIN_ROOT/src/lib/keel-home-move.mjs"
if [ "$TRY" = 0 ] && kh_is_normal_board_data "$DATA_DIR" && node "$MOVER" board-needed 2>/dev/null; then
  job="gui/$(id -u)/$LABEL"
  [ -f "$PLIST" ] && JOB_DOWN=1
  launchctl bootout "$job" 2>/dev/null || true
  for _ in $(seq 1 40); do launchctl print "$job" >/dev/null 2>&1 || break; sleep 0.5; done
  if launchctl print "$job" >/dev/null 2>&1; then
    echo "[keel-board] the daemon did not stop: its folder stays at $DATA_DIR for now (the next start tries again)" >&2
  else
    # A PocketBase the daemon left running holds its files by the old path.
    pkill -f "pocketbase serve .*--dir=${DATA_DIR%/}/pocketbase/" 2>/dev/null && sleep 1 || true
    # The board too: it would save its settings through the old path. `keel-board
    # update` restarts it itself right after this, so it is left alone then.
    if [ -z "${KEEL_BOARD_NO_RESTART:-}" ]; then
      for bpid in $(lsof -ti tcp:"${CLAUDE_PLUGIN_OPTION_board_port:-4317}" -sTCP:LISTEN 2>/dev/null || true); do
        case "$(lsof -a -p "$bpid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1 || true)" in
          "${DATA_DIR%/}"/*) kill "$bpid" 2>/dev/null && BOARD_STOPPED=1 || true ;;
        esac
      done
    fi
    # Failed because another session's run is moving it right now: that one is done in a moment.
    MOVE_OUT="$(node "$MOVER" board 2>&1)" || sleep 1
    DATA_DIR="$(kh_board_data)"
    DAEMON_DIR="$DATA_DIR/daemon"
    [ -z "$MOVE_OUT" ] || printf '%s\n' "$MOVE_OUT" | sed 's/^/[keel-board] /' >&2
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
    [ -n "$ks_root" ] || { [ -d "$PLUGIN_ROOT/../keel" ] && ks_root="$(cd "$PLUGIN_ROOT/../keel" && pwd)"; } || true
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
  if [ -f "$DATA_DIR/dev-mode.json" ] && [ -x "$PLUGIN_ROOT/../keel/scripts/keel-project" ]; then
    local dev_root
    dev_root="$(jq -r '.root // empty' "$DATA_DIR/dev-mode.json" 2>/dev/null || true)"
    if [ -n "$dev_root" ] && [ "$(cd "$dev_root" 2>/dev/null && pwd -P)" = "$(cd "$PLUGIN_ROOT" && pwd -P)" ]; then
      printf '    <key>KEEL_ROOT_KEEL</key><string>%s</string>\n' "${KEEL_ROOT_KEEL:-$(cd "$PLUGIN_ROOT/../keel" && pwd)}"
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
if ! diff -q "$NEW_PLIST" "$PLIST" >/dev/null 2>&1; then
  mv "$NEW_PLIST" "$PLIST"
  launchctl bootout "gui/$UID_NUM" "$PLIST" 2>/dev/null || true
  launchctl bootstrap "gui/$UID_NUM" "$PLIST" 2>/dev/null || true
  launchctl enable "gui/$UID_NUM/$LABEL" 2>/dev/null || true
  echo "[keel-board] launchd agent (re)loaded" >&2
else
  rm -f "$NEW_PLIST"
  # ensure it is loaded even if the plist was unchanged
  if ! launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then
    launchctl bootstrap "gui/$UID_NUM" "$PLIST" 2>/dev/null || true
    launchctl enable "gui/$UID_NUM/$LABEL" 2>/dev/null || true
  elif { [ "$NEED_BUILD" = "1" ] || [ "$BUILD_STALE" = "1" ]; } && [ -z "${KEEL_BOARD_NO_RESTART:-}" ]; then
    # Rebuilt the daemon (or its version changed) but the plist didn't — the
    # running process is still on old code, so restart it to load the fresh dist.
    launchctl kickstart -k "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    echo "[keel-board] daemon restarted (new build)" >&2
  fi
fi
JOB_DOWN=0
# The board step 2d stopped, again, from the new folder (no browser tab; not this session's to stop).
# `keel-board start` opens it itself.
if [ "$BOARD_STOPPED" = 1 ] && [ -z "${KEEL_BOARD_OPENS:-}" ]; then
  # The board server keeps this shell's environment for good, and a Codex session's
  # proxy variables die with that session: drop them (keel's lib/session-env.sh, found
  # through `keel root keel`; its tokens are the board's own to load, so only the proxy
  # part). An older keel without the file, or no keel: skipped silently.
  BOARD_UNSET=()
  _KS_ROOT=""
  if command -v keel >/dev/null 2>&1; then _KS_ROOT="$(keel root keel 2>/dev/null)" || _KS_ROOT=""; fi
  [ -n "$_KS_ROOT" ] || _KS_ROOT="${KEEL_ROOT_KEEL:-}"
  if [ -n "$_KS_ROOT" ] && [ -f "$_KS_ROOT/scripts/lib/session-env.sh" ]; then
    # shellcheck disable=SC1091
    if . "$_KS_ROOT/scripts/lib/session-env.sh" 2>/dev/null && kse_unset_args --no-secrets 2>/dev/null; then
      BOARD_UNSET=(${KSE_UNSET[@]+"${KSE_UNSET[@]}"})
    fi
  fi
  KEEL_BOARD_DATA="$DATA_DIR" KEEL_BOARD_NO_BROWSER=1 nohup env -u CLAUDE_PID ${BOARD_UNSET[@]+"${BOARD_UNSET[@]}"} "$PLUGIN_ROOT/bin/keel-board" open >/dev/null 2>&1 </dev/null &
fi
exit 0

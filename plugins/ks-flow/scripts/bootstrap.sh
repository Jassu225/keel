#!/bin/bash
# bootstrap.sh — SessionStart hook. Idempotent; runs in every session but does
# heavy work only on first run / dependency change. Steps:
#   1. the per-Mac data folder (~/.claude/plugins/data/ks-flow/mac, KS_FLOW_DATA
#      overrides; docs/ks-flow-multi-project-spec.md D5), renaming the old
#      per-repo folder into it once. No project is chosen here: the daemon
#      follows every project added with `ks-project add` (no project.conf).
#   2. node_modules diff-install + build into <data folder>/daemon
#   3. render + (re)load the launchd agent so the daemon runs 24/7
# TRY MODE (KS_TRY=1, set only by bin/ks-flow-try): a second, separate ks-flow
# for trying this clone on one project. Own data folder (~/.claude/plugins/data/
# ks-flow/try, KS_FLOW_DATA overrides), own launchd job (com.ksflow.ingester.try),
# own ports (board 4318, PocketBase 8091), PocketBase only (a Firestore store is
# refused here: it is shared with the normal ks-flow). Step 1's move/rename/
# symlink is skipped whole, and nothing of the normal setup is stopped,
# renamed or rewritten: not its job, its plist, its folder or port 4317.
# Run as the SessionStart hook (KS_FLOW_HOOK=1, hooks.json), it also prints one
# line when this device is behind the store's ks-flow version (versioning:
# <dataDir>/version-status.json, written by the daemon). KS_FLOW_NO_RESTART=1
# (`ks-flow update`, which restarts it itself) skips the daemon restart.
set -euo pipefail

PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TRY=0
[ "${KS_TRY:-}" = 1 ] && TRY=1
if [ "$TRY" = 1 ]; then
  LABEL="com.ksflow.ingester.try"
  TRY_BOARD_PORT="${KS_TRY_BOARD_PORT:-4318}"
  TRY_PB_PORT="${KS_TRY_PB_PORT:-8091}"
  # Never the normal ks-flow's ports (4317, 8090), never each other, numbers
  # only: a try board on a live port could stop or answer for the live one.
  case "$TRY_BOARD_PORT$TRY_PB_PORT" in *[!0-9]*) TRY_PORT_BAD=1 ;; esac
  if [ -n "${TRY_PORT_BAD:-}" ] || [ -z "$TRY_BOARD_PORT" ] || [ -z "$TRY_PB_PORT" ] \
     || [ "$TRY_BOARD_PORT" = 4317 ] || [ "$TRY_BOARD_PORT" = 8090 ] \
     || [ "$TRY_PB_PORT" = 4317 ] || [ "$TRY_PB_PORT" = 8090 ] \
     || [ "$TRY_BOARD_PORT" = "$TRY_PB_PORT" ]; then
    echo "[ks-flow] try mode: ports $TRY_BOARD_PORT / $TRY_PB_PORT refused (not 4317 or 8090, not equal, numbers only): nothing started" >&2
    exit 0
  fi
  # Its own KS config folder (bin/ks-flow-try makes it): never ~/.config/ks.
  export KS_CONFIG_DIR="${KS_CONFIG_DIR:-$HOME/.config/ks-try}"
else
  LABEL="com.ksflow.ingester"
fi
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

# 0) tools + registry ----------------------------------------------------------
for t in node jq git; do
  command -v "$t" >/dev/null 2>&1 || { echo "[ks-flow] $t not found on PATH — ks-flow is not set up (brew install $t, then /ks:setup)" >&2; exit 0; }
done
# Record this plugin's folder in the KS registry, for a clone only (as the ks
# plugin's ks_register_root): an installed copy lives in a versioned cache folder
# that an update leaves behind, so it is never recorded — ks-root and
# lib/ksroot.ts derive it from Claude Code's installed_plugins.json each time.
# `mode: marketplace` entries (written before that) are dropped. Best effort.
KS_REG="${KS_CONFIG_DIR:-$HOME/.config/ks}/plugins.json"
KS_REG_ROOT="$PLUGIN_ROOT"
case "$PLUGIN_ROOT" in
  "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/cache/"*|"$HOME/.claude/plugins/cache/"*) KS_REG_ROOT="" ;;
esac
if { [ -n "$KS_REG_ROOT" ] || jq -e 'any(.[]?; .mode? == "marketplace")' "$KS_REG" >/dev/null 2>&1; } \
   && mkdir -p "$(dirname "$KS_REG")" 2>/dev/null; then
  { [ -s "$KS_REG" ] && cat "$KS_REG" || echo '{}'; } 2>/dev/null \
    | jq --arg r "$KS_REG_ROOT" --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
        with_entries(select(.value.mode? != "marketplace"))
        | if $r == "" then . else .["ks-flow"] = {root: $r, mode: "local", seenAt: $t} end' \
        >"$KS_REG.tmp.$$" 2>/dev/null \
    && mv "$KS_REG.tmp.$$" "$KS_REG" 2>/dev/null || rm -f "$KS_REG.tmp.$$" 2>/dev/null
fi

# A path stored as ~/…, $HOME/… or ${HOME}/… (the same on every machine): the
# home folder put in (as lib/ks-config.sh ksc_expand_home does).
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
# One per Mac (src/lib/datadir.mjs): $KS_FLOW_DATA, else
# ~/.claude/plugins/data/ks-flow/mac. The daemon decides which projects it
# follows (the ks registry); bootstrap no longer needs KS_PROJECT_ROOT_PATH and
# writes no project.conf (an old one is left where it is).
DATA_ROOT="$HOME/.claude/plugins/data/ks-flow"
if [ "$TRY" = 1 ]; then
  DATA_DIR="${KS_FLOW_DATA:-$DATA_ROOT/try}"
else
  DATA_DIR="${KS_FLOW_DATA:-$DATA_ROOT/mac}"
fi
# Try mode must never run in the normal setup's folder (a stray KS_FLOW_DATA).
if [ "$TRY" = 1 ] && [ "${DATA_DIR%/}" = "$DATA_ROOT/mac" ]; then
  echo "[ks-flow] try mode (KS_TRY=1) is pointed at the normal data folder ($DATA_DIR): not started. Unset KS_FLOW_DATA, or use bin/ks-flow-try." >&2
  exit 0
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
    elif [ "${#CONFS[@]}" -gt 1 ] && [ -z "${KS_FLOW_DATA:-}" ]; then
      # Never start the daemon on an empty per-Mac folder (it would also be
      # created here, and the next run would take it for the real one): stop,
      # name the folders, and say which command picks one.
      REFUSE_MOVE=1
      CONF_LIST="${CONFS[*]}"
      MSG="several per-repo data folders under $DATA_ROOT and none named by the launchd job ($CONF_LIST): the daemon is not started. Pick the one in use: mv <folder> $DATA_DIR (then start a new session or run ks-flow start)"
      echo "[ks-flow] $MSG" >&2
      [ "${KS_FLOW_HOOK:-}" = 1 ] && jq -nc --arg m "ks-flow: $MSG" '{systemMessage: $m}'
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
    # So is a board started from the old folder (`ks-flow open`): stopped the
    # way `ks-flow close` does (whatever listens on the board port; here only a
    # process whose working folder is the old one, or one lsof cannot place).
    BOARD_PORT="${CLAUDE_PLUGIN_OPTION_board_port:-4317}"
    for bpid in $(lsof -ti tcp:"$BOARD_PORT" -sTCP:LISTEN 2>/dev/null || true); do
      bcwd="$(lsof -a -p "$bpid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1 || true)"
      case "$bcwd" in
        "" | "$FROM" | "$FROM"/*)
          if kill "$bpid" 2>/dev/null; then
            echo "[ks-flow] board stopped (port $BOARD_PORT): it ran from the old data folder; ks-flow open starts it again" >&2
          fi
          ;;
      esac
    done
    if mv "$FROM" "$DATA_DIR"; then
      # The old path stays valid (see above). Never over something that exists.
      if [ ! -e "$FROM" ] && [ ! -L "$FROM" ]; then
        ln -s "$DATA_DIR" "$FROM" 2>/dev/null \
          || echo "[ks-flow] could not link $FROM -> $DATA_DIR (an older session may recreate it)" >&2
      fi
      echo "[ks-flow] data folder moved ($WHY): $FROM -> $DATA_DIR (a board still running from the old folder: ks-flow restart)" >&2
    else
      echo "[ks-flow] could not move $FROM to $DATA_DIR: starting it empty" >&2
    fi
  fi
fi

DAEMON_DIR="$DATA_DIR/daemon"
mkdir -p "$DATA_DIR"

# A per-repo folder that is a real directory again while the per-Mac folder
# exists (recreated by an older bootstrap in an unreloaded session): left
# untouched, logged once per set of folders; the doctor (ks-flow:datadir) names it.
if [ "$TRY" = 0 ] && [ -z "${KS_FLOW_DATA:-}" ]; then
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
      echo "[ks-flow] per-repo data folder(s) found next to $DATA_DIR, left as they are: $STALE_LIST (an older session may have recreated them; ks-setup doctor names them)" >&2
      printf '%s' "$STALE_LIST" >"$DATA_DIR/.stale-folders-logged" 2>/dev/null || true
    fi
  fi
fi

# Versioning: one line for the session when this device is behind (or its last
# update failed), as a systemMessage. Printed on exit, whatever step ends the run.
version_line() {
  [ "${KS_FLOW_HOOK:-}" = 1 ] || return 0
  local f="$DATA_DIR/version-status.json" msg
  [ -f "$f" ] || return 0
  msg="$(jq -r '
    def failed: ((.update.state // "") as $s | $s == "failed" or $s == "refused");
    # The daemon'"'"'s hourly release check (`ks-setup update --check`): what is newer.
    def newrel: [.release.plugins[]? | select(.latest != null and .installed != .latest)];
    if (.needsProjectMove // false) then
      "ks-flow: your data needs the one-time project move: run `ks-flow migrate-projects` in a terminal on one Mac; until then this device'"'"'s board is read-only"
    elif (.versionBehind or .schemaBehind) then
      "ks-flow on this device is "
      + (if .versionBehind then "behind (\(.version) → \(.storeVersion))"
         else "behind on the data format (schema \(.schemaVersion) → \(.storeSchemaVersion))" end)
      + (if .schemaBehind then "; its board is read-only" else "" end)
      + (if .dev then ": run `ks-flow update` (dev build: \(.devReason // "not a release"))"
         elif failed then ": run `ks-flow update` (\(.update.reason // "see update.log"))"
         else ": it is updating itself (ks-flow update)" end)
    elif ((.release.state // "") == "available") and (newrel | length > 0) then
      "a new KS release for this device (" + ([newrel[] | "\(.plugin) \(.latest)"] | join(", ")) + ")"
      + (if failed then ": run `ks-setup update` (\(.update.reason // "see update.log"))"
         else ": it is updating itself (ks-setup update)" end)
    elif failed then "ks-flow on this device could not update: run `ks-flow update` (\(.update.reason // "see update.log"))"
    else empty end' "$f" 2>/dev/null)" || return 0
  [ -n "$msg" ] && jq -nc --arg m "$msg" '{systemMessage: $m}'
  return 0
}
trap version_line EXIT

# The store, decided before anything is built (try mode refuses Firestore here).
# Resolve the effective provider the SAME way the daemon/board do (see
# src/lib/config.ts): explicit db_provider wins; else firestore iff a cloud
# project is configured; else pocketbase (the zero-config local default).
# The raw names in $DATA_DIR/.env count too (the daemon and board load that file).
# Always exit 0: a missing .env is "no value", and a failing $(envval …) in a
# plain assignment would stop the script under set -e.
envval() { [ -f "$DATA_DIR/.env" ] || return 0; sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*['\"]\{0,1\}\([^'\"]*\)['\"]\{0,1\}[[:space:]]*$/\1/p" "$DATA_DIR/.env" | tail -1; }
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
  MSG="try mode (KS_TRY=1) needs the PocketBase store, not $DBP: a Firestore database is shared with your normal ks-flow and a test board must not write into it. Nothing was started. Unset db_provider / DB_PROVIDER for the try setup."
  echo "[ks-flow] $MSG" >&2
  [ "${KS_FLOW_HOOK:-}" = 1 ] && jq -nc --arg m "ks-flow (try): $MSG" '{systemMessage: $m}'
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

# The release the daemon reports (ks-flow's plugin.json version, not its
# package.json) and the plugin folder it came from: <daemon>/build.json. A new
# version or folder alone needs no rebuild, only the file and a restart.
PLUGIN_VERSION="$(jq -r '.version // empty' "$PLUGIN_ROOT/.claude-plugin/plugin.json" 2>/dev/null || true)"
BUILD_STALE=0
if [ "$(jq -r '"\(.version // "")|\(.pluginRoot // "")"' "$DAEMON_DIR/build.json" 2>/dev/null || true)" != "$PLUGIN_VERSION|$PLUGIN_ROOT" ]; then
  BUILD_STALE=1
fi

if [ "$NEED_BUILD" = "1" ]; then
  echo "[ks-flow] installing/building daemon into $DAEMON_DIR" >&2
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
    echo "[ks-flow] downloading PocketBase ${PB_VERSION} (${OS}/${ARCH})" >&2
    TMP_ZIP="$(mktemp -t ksflow-pb)"
    if curl -fsSL "$URL" -o "$TMP_ZIP"; then
      unzip -o -q "$TMP_ZIP" pocketbase -d "$PB_DIR"
      chmod +x "$PB_DIR/pocketbase"
    else
      echo "[ks-flow] PocketBase download failed ($URL) — board store unavailable until resolved" >&2
    fi
    rm -f "$TMP_ZIP"
  fi

  # Ensure a superuser exists so the first-run admin installer doesn't block.
  # (Operational reads/writes use public collection rules — no auth needed.)
  if [ -x "$PB_DIR/pocketbase" ]; then
    PB_EMAIL="ks-flow@example.com"
    if grep -q '^POCKETBASE_ADMIN_PASSWORD=' "$DATA_DIR/.env" 2>/dev/null; then
      PB_PASS="$(grep '^POCKETBASE_ADMIN_PASSWORD=' "$DATA_DIR/.env" | head -1 | cut -d= -f2-)"
    else
      # Finite input → no SIGPIPE (a piped `tr </dev/urandom | head` aborts the
      # script under `set -o pipefail`).
      PB_PASS="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-24)"
      env_end_newline "$DATA_DIR/.env"
      printf 'POCKETBASE_ADMIN_EMAIL=%s\nPOCKETBASE_ADMIN_PASSWORD=%s\n' \
        "$PB_EMAIL" "$PB_PASS" >>"$DATA_DIR/.env"
    fi
    "$PB_DIR/pocketbase" superuser upsert "$PB_EMAIL" "$PB_PASS" \
      --dir="$PB_DIR/pb_data" --migrationsDir="$PB_DIR/pb_migrations" >/dev/null 2>&1 || true
  fi
fi

# 2c) Firestore key check -----------------------------------------------------
if [ "$DBP" = "firestore" ]; then
  FS_CRED="${CLAUDE_PLUGIN_OPTION_firestore_credentials:-$(envval FIRESTORE_CREDENTIALS)}"
  if [ -n "$FS_CRED" ] && [ ! -r "$(expand_home "$FS_CRED")" ]; then
    echo "[ks-flow] Firestore key $FS_CRED is not readable — the daemon can't reach the store (ks-setup store firestore ...)" >&2
  fi
fi

# 3) launchd agent -----------------------------------------------------------
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "[ks-flow] node not found on PATH; daemon not installed" >&2
  exit 0
fi
NODE_DIR="$(dirname "$NODE_BIN")"
DAEMON_JS="$DAEMON_DIR/dist/daemon.js"

emit_env() {
  local k v
  if [ "$TRY" = 1 ]; then
    # Try mode: the try setup's own environment, and only that. The ports, the
    # store and the KS config folder are the try ones whatever the session's
    # options say; the memory clone and the project root are empty (a value in
    # the launchd job beats the KS config store); the plugin folders are this
    # clone's.
    for k in workflow_user idle_minutes notify_throttle_sec; do
      v="$(eval "printf '%s' \"\${CLAUDE_PLUGIN_OPTION_${k}:-}\"")"
      [ -n "$v" ] || continue
      printf '    <key>CLAUDE_PLUGIN_OPTION_%s</key><string>%s</string>\n' "$k" "$v"
    done
    printf '    <key>CLAUDE_PLUGIN_OPTION_db_provider</key><string>pocketbase</string>\n'
    printf '    <key>CLAUDE_PLUGIN_OPTION_pocketbase_port</key><string>%s</string>\n' "$TRY_PB_PORT"
    printf '    <key>CLAUDE_PLUGIN_OPTION_board_port</key><string>%s</string>\n' "$TRY_BOARD_PORT"
    printf '    <key>KS_TRY</key><string>1</string>\n'
    printf '    <key>KS_TRY_BOARD_PORT</key><string>%s</string>\n' "$TRY_BOARD_PORT"
    printf '    <key>KS_TRY_PB_PORT</key><string>%s</string>\n' "$TRY_PB_PORT"
    printf '    <key>KS_FLOW_DATA</key><string>%s</string>\n' "$DATA_DIR"
    printf '    <key>KS_CONFIG_DIR</key><string>%s</string>\n' "$KS_CONFIG_DIR"
    printf '    <key>KS_MEMORY_DIR</key><string></string>\n'
    printf '    <key>KS_PROJECT_ROOT_PATH</key><string></string>\n'
    printf '    <key>KS_ROOT_KS_FLOW</key><string>%s</string>\n' "${KS_ROOT_KS_FLOW:-$PLUGIN_ROOT}"
    local ks_root="${KS_ROOT_KS:-}"
    [ -n "$ks_root" ] || { [ -d "$PLUGIN_ROOT/../ks" ] && ks_root="$(cd "$PLUGIN_ROOT/../ks" && pwd)"; } || true
    [ -z "$ks_root" ] || printf '    <key>KS_ROOT_KS</key><string>%s</string>\n' "$ks_root"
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
  # Only point firebase-admin at the emulator when firestore is the active
  # provider in emulator mode — pocketbase users never touch Firestore.
  if [ "$DBP" = "firestore" ] && [ "${CLAUDE_PLUGIN_OPTION_firestore_mode:-emulator}" = "emulator" ]; then
    printf '    <key>FIRESTORE_EMULATOR_HOST</key><string>%s</string>\n' \
      "${FIRESTORE_EMULATOR_HOST:-127.0.0.1:8080}"
  fi
}

mkdir -p "$HOME/Library/LaunchAgents"
NEW_PLIST="$(mktemp)"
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
    <key>PATH</key><string>$NODE_DIR:/usr/local/bin:/usr/bin:/bin</string>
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
  echo "[ks-flow] launchd agent (re)loaded" >&2
else
  rm -f "$NEW_PLIST"
  # ensure it is loaded even if the plist was unchanged
  if ! launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then
    launchctl bootstrap "gui/$UID_NUM" "$PLIST" 2>/dev/null || true
    launchctl enable "gui/$UID_NUM/$LABEL" 2>/dev/null || true
  elif { [ "$NEED_BUILD" = "1" ] || [ "$BUILD_STALE" = "1" ]; } && [ -z "${KS_FLOW_NO_RESTART:-}" ]; then
    # Rebuilt the daemon (or its version changed) but the plist didn't — the
    # running process is still on old code, so restart it to load the fresh dist.
    launchctl kickstart -k "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    echo "[ks-flow] daemon restarted (new build)" >&2
  fi
fi
exit 0

#!/bin/bash
# options.sh — the options keel-board had as a plugin of its own (userConfig). keel's hooks
# get none, so what the launchd job holds is saved once to plugin-options.env in the board's
# config folder, and every run reads it (docs/keel-board-merge-plan.md, decision 7). An
# option already in the environment wins. Sourced after keel-home.sh; bash 3.2.
KBO_KEYS="project_path workflow_user db_provider firestore_mode gcp_project_id firestore_credentials pocketbase_port idle_minutes notify_throttle_sec board_port"

kbo_file() { # <data folder>
  local env
  env="$(kh_board_file "$1" env)"
  printf '%s/plugin-options.env' "${env%/*}"
}

kbo_load() { # <data folder>: CLAUDE_PLUGIN_OPTION_<key> from the file, where not set
  local f k v n
  f="$(kbo_file "$1")"
  [ -f "$f" ] || return 0
  while IFS='=' read -r k v; do
    case " $KBO_KEYS " in *" $k "*) ;; *) continue ;; esac
    n="CLAUDE_PLUGIN_OPTION_$k"
    [ -n "${!n:-}" ] || [ -z "$v" ] || export "$n=$v"
  done <"$f"
  return 0
}

# Once: from the launchd job, while there is no file yet. The store's keys are also in
# the board's .env when keel setup wrote them there: not saved then, or a later store
# switch (which writes .env) would be overridden by the old value.
kbo_save() { # <data folder> <plist>
  local f env json k v e
  f="$(kbo_file "$1")"
  [ ! -f "$f" ] && [ -f "$2" ] || return 0
  json="$(plutil -convert json -o - "$2" 2>/dev/null)" || return 0
  env="$(kh_board_file "$1" env)"
  mkdir -p "${f%/*}" 2>/dev/null || return 0
  : >"$f.tmp.$$" && chmod 600 "$f.tmp.$$" || return 0
  for k in $KBO_KEYS; do
    v="$(printf '%s' "$json" | jq -r --arg k "CLAUDE_PLUGIN_OPTION_$k" '.EnvironmentVariables[$k] // empty' 2>/dev/null)" || v=""
    [ -n "$v" ] || continue
    case "$k" in
      db_provider) e=DB_PROVIDER ;;
      firestore_mode) e=FIRESTORE_MODE ;;
      gcp_project_id) e=FIREBASE_PROJECT_ID ;;
      *) e="" ;;
    esac
    if [ -n "$e" ] && [ -f "$env" ] && grep -E "^[[:space:]]*$e[[:space:]]*=" "$env" 2>/dev/null | tail -1 | grep -qE "=[[:space:]]*['\"]?$v['\"]?[[:space:]]*$"; then
      continue
    fi
    printf '%s=%s\n' "$k" "$v"
  done >>"$f.tmp.$$"
  mv "$f.tmp.$$" "$f"
  return 0
}

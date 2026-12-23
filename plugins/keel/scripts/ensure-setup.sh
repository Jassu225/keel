#!/bin/bash
# ensure-setup.sh — the keel plugin's SessionStart hook (startup, resume, clear,
# compact). Makes any session — a plain `claude`, the desktop app, an IDE — get
# what only the keel session start launcher used to give it:
#   1. rewrites ~/.local/bin shims from before the newest revision (lib/keel-root.sh),
#      each only when this Mac has a copy of its plugin
#   2. no node_modules: a clone runs npm ci in place; an installed copy installs into
#      ${CLAUDE_PLUGIN_DATA}/deps (kept across updates, reinstalled only when
#      package-lock.json changes) and links scripts/node_modules to them
#   3. once per Mac, brings the checkout named by KEEL_PROJECT_ROOT_PATH onto the
#      project list (lib/project.sh, ksp_import_legacy)
#   4. in a project on the list, adds the rules as session context:
#      rules/keel-rules.md (how the workflow and its commands are used), unless
#      the session was started by a Keel launcher (scripts/keel-claude), which
#      passes that file as --append-system-prompt-file and exports
#      KEEL_RULES_APPENDED=1; then the project's own rules, the files its profile
#      names (profile.json `rules`, in its profile plugin; or, for a profile in
#      the project list (keelProfile), each `<plugin>:<path>` reference that resolves)
#   5. one line when setup is incomplete: run keel setup apply in a terminal. Said when no project
#      is on the list, or when the Linear key is missing in a project whose
#      profile names Linear as a source. Also said (docs/project-layers-contract.md,
#      section 8): the project list is not valid JSON (and whether keel-board's last
#      good copy is read meanwhile), and, in a project with keel-board switched on and
#      no profile, that this Mac has not synced project settings yet (`keel-board start`)
# In a folder that is not a project on the list, steps 4 and 5 add nothing
# (except the "no project yet" line).
# TRY MODE (KEEL_TRY=1, set only by plugins/keel-board/stash/bin/keel-board-try): a test run of
# a clone with its own config folder (KEEL_CONFIG_DIR, ~/.config/keel-try). Nothing
# is written outside the try folders: step 1 never
# rewrites the ~/.local/bin shims, and step 3 never imports the legacy checkout
# (a project comes onto the list only by `keel project add`, which the launcher
# runs). Step 2 installs the CLI dependencies into the clone itself, as always.
# Never fails the session: every step is best effort.
# ROOT: this script's own plugin folder (its code and rules: Keel's own copy when the hook
# runs through hooks/run.sh). APP_ROOT: the folder Claude Code loaded, whose
# scripts/node_modules the keel module reads (step 2 installs those).
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPTS="$ROOT/scripts"
APP_ROOT="${CLAUDE_PLUGIN_ROOT:-$ROOT}"
APP_SCRIPTS="$APP_ROOT/scripts"
INPUT="$(cat)"
CWD="$(jq -r '.cwd // empty' <<<"$INPUT" 2>/dev/null)"
[ -n "$CWD" ] && [ -d "$CWD" ] || CWD="$PWD"

TRY=0
[ "${KEEL_TRY:-}" = 1 ] && TRY=1

if . "$SCRIPTS/lib/keel-root.sh" 2>/dev/null; then
  # One grep per session; the rewrite runs once (every shim gets the newest revision).
  # Never in try mode: ~/.local/bin is the normal setup's.
  if [ "$TRY" = 0 ] && [ -f "$HOME/.local/bin/keel" ] && ! grep -qxF "$KSR_SHIM_REV" "$HOME/.local/bin/keel" 2>/dev/null; then
    ksr_upgrade_shims "$HOME/.local/bin" >/dev/null 2>&1
  fi
fi

# 1b. Keel's shared folders into ~/.keel, once per Mac (normally done by `keel
# update` or `apply`; here for a plugin updated another way). Looked at without
# node; lib/keel-home-move.mjs does the rest.
if [ "$TRY" = 0 ]; then
  for pair in "$HOME/.config/keel:$HOME/.keel/config" "$HOME/.claude/keel-time:$HOME/.keel/time"; do
    if [ -d "${pair%%:*}" ] && [ ! -L "${pair%%:*}" ] && [ ! -e "${pair#*:}" ]; then
      node "$SCRIPTS/lib/keel-home-move.mjs" shared >/dev/null 2>&1
      break
    fi
  done
fi

# 2. dependencies (an installed plugin's folder ships without node_modules).
# A clone read in place (directory marketplace) installs into its own scripts/,
# like `npm ci` there; an installed copy into the data dir, linked in.
# The app's copy (APP_ROOT). Keel's own copy is never changed here (keel-copies.mjs gives it
# its dependencies).
case "$APP_ROOT" in "$HOME/.claude/plugins/cache/"*) IN_CACHE=1 ;; "$HOME/.keel/plugins/"*/code/*) IN_CACHE=2 ;; *) IN_CACHE=0 ;; esac
if [ ! -d "$APP_SCRIPTS/node_modules/tsx" ] && [ "$IN_CACHE" = 0 ] && command -v npm >/dev/null 2>&1; then
  ( cd "$APP_SCRIPTS" && npm ci --no-audit --no-fund >/dev/null 2>&1 )
fi
if [ ! -d "$APP_SCRIPTS/node_modules/tsx" ] && [ "$IN_CACHE" = 1 ] && [ -n "${CLAUDE_PLUGIN_DATA:-}" ] && command -v npm >/dev/null 2>&1; then
  DEPS="$CLAUDE_PLUGIN_DATA/deps"
  mkdir -p "$DEPS"
  if ! cmp -s "$APP_SCRIPTS/package-lock.json" "$DEPS/package-lock.json" || [ ! -d "$DEPS/node_modules/tsx" ]; then
    cp "$APP_SCRIPTS/package.json" "$APP_SCRIPTS/package-lock.json" "$DEPS/" \
      && ( cd "$DEPS" && npm ci --no-audit --no-fund >"$DEPS/install.log" 2>&1 ) \
      || rm -f "$DEPS/package-lock.json" # retry next session
  fi
  if [ -d "$DEPS/node_modules/tsx" ] && [ ! -e "$APP_SCRIPTS/node_modules" ]; then
    ln -s "$DEPS/node_modules" "$APP_SCRIPTS/node_modules" 2>/dev/null
  fi
fi

# Keel has no copy of its own plugins yet (this Mac skipped releases, or the first try failed): its
# commands find no plugin without one. Made now, detached, from Claude Code's clone (keel-copies.mjs
# holds its own lock, so two sessions make them once).
if [ "$TRY" != 1 ] && [ "$IN_CACHE" = 1 ] && [ -e "$HOME/.claude/plugins/marketplaces/keel/.git" ] \
  && ! kh_copy_root keel >/dev/null 2>&1 && ! kh_dev_root >/dev/null 2>&1; then
  ( cd / && trap '' HUP && exec "$SCRIPTS/keel-setup" shims </dev/null >/dev/null 2>&1 & ) >/dev/null 2>&1
fi

# 3 - 5. the project list, then context for the session
CTX=""
if . "$SCRIPTS/lib/keel-config.sh" 2>/dev/null && . "$SCRIPTS/lib/project.sh" 2>/dev/null; then
  [ "$TRY" = 1 ] || ksp_import_legacy force
  LISTED=0; ksp_project_root "$CWD" >/dev/null && LISTED=1
  if [ "$LISTED" = 1 ] && [ "${KEEL_RULES_APPENDED:-}" != 1 ] && [ -f "$ROOT/rules/keel-rules.md" ]; then
    CTX="$(cat "$ROOT/rules/keel-rules.md")"
    # The part for every session but a project's master (KEEL_MASTER_LAUNCH: one in Codex).
    [ -n "${KEEL_MASTER_LAUNCH:-}" ] || CTX="$CTX

$(cat "$ROOT/rules/keel-rules-ticket.md")"
  fi
  PROFILE_KIND=""
  [ "$LISTED" = 1 ] && PROFILE_KIND="$(ksp_profile_kind "$CWD" 2>/dev/null || true)"
  if [ "$PROFILE_KIND" = new ]; then
    # The new shape (keelProfile in the list): each rules entry is a reference
    # <plugin>:<path>.md into a plugin switched on in the project. One that does
    # not resolve on this Mac is skipped, with a note.
    while IFS= read -r ref; do
      [ -n "$ref" ] || continue
      if rules_file="$(ksp_ref_file "$ref" "$CWD")"; then
        CTX="${CTX:+$CTX

}$(cat "$rules_file")"
      else
        echo "keel: the project's rules file $ref does not resolve here (its plugin is not switched on in this project, or the file is missing); not loaded." >&2
      fi
    done < <(ksp_profile_json "$CWD" 2>/dev/null | jq -r '(.rules // [])[] | strings' 2>/dev/null)
  elif [ "$LISTED" = 1 ] && PROFILE_DIR="$(ksp_profile_dir "$CWD")"; then
    while IFS= read -r rules; do
      case "$rules" in ''|/*|*..*) continue ;; esac
      [ -f "$PROFILE_DIR/$rules" ] || continue
      CTX="${CTX:+$CTX

}$(cat "$PROFILE_DIR/$rules")"
    done < <(jq -r '(.rules // [])[] | strings' "$PROFILE_DIR/profile.json" 2>/dev/null)
    # The project's own plugin brings more than the profile this plugin reads:
    # its skills and its hooks (a guard, its checks). Those load only where
    # Claude has that plugin switched on, so say when it is not. Only when this
    # plugin itself is switched on through the settings: loaded another way
    # (--plugin-dir), there is nothing to compare with.
    PROFILE_PLUGIN="$(jq -r '.name // empty' "$PROFILE_DIR/.claude-plugin/plugin.json" 2>/dev/null)"
    if [ -n "$PROFILE_PLUGIN" ]; then
      TOP="$(git -C "$CWD" rev-parse --show-toplevel 2>/dev/null || true)"
      switched_on() { # plugin name → 0 when the settings for this folder enable it (from any marketplace)
        local f v en=""
        for f in "$HOME/.claude/settings.json" ${TOP:+"$TOP/.claude/settings.json" "$TOP/.claude/settings.local.json"}; do
          v="$(jq -r --arg n "$1@" '[(.enabledPlugins // {}) | to_entries[] | select(.key | startswith($n)) | .value] | last // empty' "$f" 2>/dev/null)"
          [ -n "$v" ] && en="$v"
        done
        [ "$en" = true ]
      }
      if switched_on keel && ! switched_on "$PROFILE_PLUGIN"; then
        CTX="${CTX:+$CTX

}This project's own plugin, $PROFILE_PLUGIN, is not switched on in this folder, so its skills and its hooks (its guards and checks) are NOT active here. Tell the user once, before any other work: in this project, run \`keel project plugins add $PROFILE_PLUGIN@karmasuite\` (after \`keel project plugins seed\` if it has no plugin list yet) and \`keel setup sync\`, then /reload-plugins."
      fi
    fi
  fi
  # Never silent (docs/project-layers-contract.md, section 8): a project list that
  # does not parse is said, with which copy is read meanwhile.
  BROKEN_NOTE=""
  if BROKEN_WHY="$(ksp_registry_broken)"; then
    if [ "$(ksp_registry_read)" != "$(ksp_registry)" ]; then
      BROKEN_NOTE="Keel: the project list $(ksp_registry) is not valid JSON (${BROKEN_WHY}); keel-board's last good copy is in use until it is fixed (keel project list shows it). Tell the user once."
    else
      BROKEN_NOTE="Keel: the project list $(ksp_registry) is not valid JSON (${BROKEN_WHY}) and there is no last good copy, so no folder is treated as a project until it is fixed. Tell the user once."
    fi
  fi
  if [ -n "$BROKEN_NOTE" ] && ! ksp_any_project; then
    CTX="$BROKEN_NOTE"
  elif ! ksp_any_project; then
    CTX="Keel setup is incomplete on this machine (no project on the list yet). Tell the user once: run keel setup apply in a terminal."
  elif [ "$LISTED" = 1 ] && [ "$(ksc_source LINEAR_API_KEY)" = unset ] \
    && ksp_profile_get '[.sources[]? | if type == "object" then .name else . end] | index("linear")' "$CWD" >/dev/null; then
    CTX="${CTX:+$CTX

}Keel setup is incomplete on this machine (the Linear key is missing). Tell the user once: run keel setup apply in a terminal."
  fi
  if [ -n "$BROKEN_NOTE" ] && ksp_any_project; then
    CTX="${CTX:+$CTX

}$BROKEN_NOTE"
  fi
  # This project's shared plugin list is not the one applied on this Mac (docs/app-neutral-setup-plan.md,
  # "Step 2"): keel-board's daemon applies it within a tick where it runs one that does (its status says
  # pluginSync); else `keel setup sync` starts here, fully detached. One line either way.
  if [ "$LISTED" = 1 ] && [ "$TRY" != 1 ] && PID_ID="$(ksp_project_id "$CWD")" \
    && jq -e --arg id "$PID_ID" '.projects[$id] | (.settings.keelPlugins | type) == "array" and (((.keelPluginsApplied // null) | if type == "array" then [.[] | strings] | sort else null end) != ([.settings.keelPlugins[] | strings] | sort))' "$(ksp_registry_read)" >/dev/null 2>&1; then
    DSTAT="$(ksp_flow_data_dir)/daemon-status.json"
    if ! { [ -n "$(find "$DSTAT" -mmin -3 2>/dev/null)" ] && jq -e '.pluginSync == true' "$DSTAT" >/dev/null 2>&1; }; then
      ( cd / && nohup "$SCRIPTS/keel-setup" sync --project "$PID_ID" --if-changed </dev/null >/dev/null 2>&1 & ) >/dev/null 2>&1
    fi
    CTX="${CTX:+$CTX

}Keel: this project's shared plugin list changed and is being applied on this Mac now; this session loads the change at /reload-plugins or its next start. Mention it once only if the user asks about a plugin."
  fi
  # keel-board is on in this project and this Mac has not synced its settings yet.
  if [ "$LISTED" = 1 ] && SYNC_NOTE="$(ksp_sync_missing "$CWD" 2>/dev/null)"; then
    CTX="${CTX:+$CTX

}$SYNC_NOTE"
  fi
fi
[ -n "$CTX" ] || exit 0
if command -v jq >/dev/null 2>&1; then
  jq -n --arg c "$CTX" '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $c}}'
else
  printf '%s\n' "$CTX"
fi
exit 0

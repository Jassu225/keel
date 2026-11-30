#!/bin/bash

# PreToolUse hook of the ks-karmasuite plugin, for Neon's MCP tools
# (hooks/hooks.json): keeps a session from changing KarmaSuite's protected
# (production) database branch, and lets it be READ only through a Neon
# connection that Neon itself keeps read-only.
#
# What it protects is data, in this plugin's profile.json under `neon`:
#   protected_branches   branch ids (br-…)
#   protected_computes   compute ids (ep-…) of those branches
#   protected_projects   project ids those branches live in
#   project_tools        tools that change a project as a whole
#   api_tools            tools that send a free request to Neon's API
#   require_branch       tools that pick a branch themselves when none is named:
#                        a tool name (its argument is `branch_id`), or
#                        {"tool": …, "argument": …} when it has another name
#   copy_from            {"tool": …, "argument": …}: tools that only copy a
#                        branch into a new one. The argument that names the
#                        branch copied from may be a protected branch
#
# The two connections. This plugin brings its own Neon connections, in its
# `.mcp.json`: a normal one, and one with `?readonly=true` on its address. With
# that mark Neon's hosted server removes every write tool and runs SQL in a READ
# ONLY transaction. A connection counts as read-only here only when:
#   - its tools are this plugin's: mcp__plugin_<this plugin>_<server>__<tool>
#     (Claude Code names a plugin's servers so), and
#   - <server>'s address in THIS plugin's `.mcp.json` is
#     https://mcp.neon.tech/…?…readonly=true, the mark there exactly once.
# So the answer comes from the file Claude Code started the connection from, in
# the plugin's own folder, not from a name and not from a settings file someone
# can edit. Every other Neon connection (one added by hand under any name, this
# plugin's normal one, a `.mcp.json` that cannot be read) counts as one that can
# write.
#
# A call is DENIED when:
#   1. a protected branch or compute id appears anywhere in its arguments, and
#      the connection is not read-only:
#      - under any name: Neon's tools call it `branch_id`, and some take
#        `target_branch_id`, `base_branch_id`, `parent_branch_id`,
#        `temporary_branch_id`, a `branch_ids` list, `compute_id`, `endpoint_id`;
#      - inside a longer value: `call_api` takes a free `path`, where the id
#        sits in /projects/<p>/branches/<id>/…
#      The id must stand as a whole id (br-abc does not match br-abc-2), written
#      as it is: an id spelled with percent-escapes is not recognised.
#      One exception, `copy_from`: making a new branch from a protected one
#      (create_branch with production as its parent) copies production and does
#      not change it, so the protected id is allowed in that one argument. The
#      same id anywhere else in that call is still refused.
#   2. it changes a protected project as a whole: one of `project_tools` that
#      names a protected project, or one of `api_tools` with a method other than
#      GET or HEAD whose `path` is that project and does not go on to one of its
#      branches or computes (those are rule 1's), or has a ".." step in it.
#   3. the tool is one of `require_branch` and the call names no branch. Neon
#      then picks one itself (the project's default branch; for a snapshot, its
#      source branch), and that may be production, with no id in the call for
#      rule 1 to see. Likewise one of `project_tools` that names no project.
#   4. this plugin's profile.json cannot be read (missing, not JSON, or its
#      `neon` is not an object). A bad edit of that file must not take the guard
#      away without a word.
# Every rule applies wherever this plugin is switched on, in any folder, to
# every Neon connection: where the plugin is loaded, its two connections are
# loaded with it, and so is this guard, whole.
#
# The read-only connection may name any branch: Neon keeps it read-only, so
# this guard does not keep it from any. Only the connections that can write are
# kept off production. (Neon's read-only mode has one known exception, which
# this guard does not stop: see the plugin's README, "What 'read-only' does
# not stop".)
#
# It guards against accidents, not against someone hiding the id. Known limits:
#   - it runs for a server whose name contains "neon" (any case): this
#     plugin's two, and one added by hand as `neon`, `Neon`, `neon-ro`. A Neon
#     server under another name is not guarded;
#   - it reads the connection's address, not Neon's side. That the read-only
#     connection really is read-only is Neon's doing (with OAuth the mode is
#     fixed at sign-in). The proof, once, after signing in: through that
#     connection, on production, `SHOW transaction_read_only` answers `on`;
#   - a connection added by hand under the very name Claude Code gives this
#     plugin's read-only one (plugin_<this plugin>_<server>) would pass for it;
#   - a compute or a project is protected only once its id is in profile.json;
#   - `api_tools` (call_api) can send any request to Neon's API: only requests
#     that name something protected are stopped here. A request about another
#     branch passes.

INPUT=$(cat)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN="${CLAUDE_PLUGIN_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"

deny() {
  jq -n --arg reason "$1" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: $reason
    }
  }'
  exit 0
}

# Which server, which tool. `mcp__<server>__<tool>`: Neon's tool names have no
# double underscore, so the last one is the border. Tools of a server that is
# not Neon are none of this script's business, whatever the matcher let through.
NAME=$(jq -r '.tool_name // "" | strings' <<<"$INPUT" 2>/dev/null)
case "$NAME" in (mcp__*__*) ;; (*) exit 0 ;; esac
REST="${NAME#mcp__}"
SERVER="${REST%__*}"
TOOL="${REST##*__}"
case "$(printf '%s' "$SERVER" | tr '[:upper:]' '[:lower:]')" in (*neon*) ;; (*) exit 0 ;; esac

# 4. no readable profile: nothing says what to protect, so nothing passes.
# The same for a `neon` that is there but is not an object ("neon": "oops"): it
# names no branch, and reading it as "nothing to protect" would be the silent
# loss this rule is against. No `neon` at all (or null) is a plain "nothing to
# protect".
CONFIG=$(jq -c '
  if type != "object" then error("not an object")
  elif .neon == null then {}
  elif (.neon | type) == "object" then .neon
  else error("neon is not an object") end
' "$PLUGIN/profile.json" 2>/dev/null) \
  || deny "Blocked: the Neon guard cannot read its settings ($PLUGIN/profile.json is missing, is not valid JSON, or its \"neon\" value is not an object), so it does not know which branches are protected. Tell the user; fix that file to use Neon's tools again."

# jq definitions shared by the checks below.
#   ids:      a list written as one text is one entry (not a silent "protect
#             nothing"); entries that are empty or not text are skipped.
#   named:    the first of $ids that stands as a whole id in the text. The id is
#             matched as the text it is: every character that is not a letter or
#             digit is escaped, never dropped.
JQ_DEFS='
def ids: (if type == "string" then [.] elif type == "array" then . else [] end) | map(strings | select(length > 0));
def literal: gsub("(?<c>[^A-Za-z0-9])"; "\\\(.c)");
def named($ids): . as $text
  | first($ids[] | . as $id | select($text | test("(^|[^A-Za-z0-9_-])" + ($id | literal) + "($|[^A-Za-z0-9_-])"))) // null;
def values_of_call: [.tool_input | .. | strings];
'

# What the call is, as the profile sees it. One line of JSON:
#   hit        {kind, id}: the first protected branch or compute id in the arguments
#   project    the protected project the call changes as a whole (rule 2)
#   no_project the tool is one of project_tools and names no project
#   need       the argument a require_branch tool must carry, when it is missing
FACTS=$(jq -c --argjson config "$CONFIG" --arg tool "$TOOL" "$JQ_DEFS"'
  ($config.protected_branches // [] | ids) as $branches
  | ($config.protected_computes // [] | ids) as $computes
  | ($config.protected_projects // [] | ids) as $projects
  | ($config.project_tools // [] | ids | index($tool) != null) as $project_tool
  | ($config.api_tools // [] | ids | index($tool) != null) as $api_tool
  | values_of_call as $values
  # copy_from: for this tool, the argument that names the branch copied from
  # is not looked at for a protected branch (it still is for a compute).
  | ([($config.copy_from // []) | (if type == "array" then .[] else . end)
      | select(type == "object" and (.tool | type) == "string" and (.argument | type) == "string" and (.argument | length) > 0)
      | select(.tool == $tool) | .argument]) as $copied_from
  | ([.tool_input | if type == "object" then with_entries(select(.key as $k | $copied_from | index($k) | not)) else . end
      | .. | strings]) as $branch_values
  | (first($branch_values[] | named($branches) | select(. != null)) // null) as $branch_hit
  | (first($values[] | named($computes) | select(. != null)) // null) as $compute_hit
  | (if $project_tool then (first($values[] | named($projects) | select(. != null)) // null)
     elif $api_tool and ((.tool_input.method // "" | if type == "string" then ascii_upcase else "" end) | IN("GET", "HEAD") | not) then
       # The path is the project itself, or something of it that is not one of
       # its branches or computes. Every place the project stands in the path
       # is looked at, and a path with a ".." step is not followed at all: it
       # can end somewhere else than it reads.
       first(.tool_input.path | strings | . as $path | $projects[] | . as $id
             | ([$path | splits("(^|/)projects/" + ($id | literal) + "(?=$|[/?#])")] | .[1:]) as $after
             | select((($path | test("(^|/)\\.\\.($|[/?#])")) and ($path | named([$id]) != null))
                      or any($after[]; test("^/(branches|endpoints)($|[/?#])") | not))
             | $id) // null
     else null end) as $project
  | ([($config.require_branch // []) | (if type == "array" then .[] else . end)
      | if type == "string" and length > 0 then {tool: ., argument: "branch_id"}
        elif type == "object" and (.tool | type) == "string" and (.argument | type) == "string" and (.argument | length) > 0 then {tool, argument}
        else empty end
      | select(.tool == $tool) | .argument] | first // null) as $argument
  | (.tool_input | if type == "object" then . else {} end) as $input
  | {
      hit: (if $branch_hit then {kind: "branch", id: $branch_hit} elif $compute_hit then {kind: "compute", id: $compute_hit} else null end),
      project: $project,
      no_project: ($project_tool and (($input.project_id // "" | if type == "string" then length else 0 end) == 0)),
      need: (if $argument == null then null
             elif ([$input[$argument], (if $argument == "branch_id" then $input.branchId else null end)] | any(type == "string" and length > 0)) then null
             else $argument end)
    }
' <<<"$INPUT" 2>/dev/null) \
  || deny "Blocked: the Neon guard could not read this call, so it cannot tell whether it touches a protected branch. Tell the user."

fact() { jq -r "$1 // empty" <<<"$FACTS" 2>/dev/null; }

# Is $SERVER this plugin's read-only connection? One line of JSON:
#   read_only  true only when it is (see "The two connections" above)
#   why        when it is not: the reason, for the message
#   use        the tool-name prefixes of this plugin's read-only connections
# Anything that goes wrong here leaves read_only unset, which is "can write".
CONNECTION='{}'
connection() {
  CONNECTION=$(jq -nc --arg server "$SERVER" \
    --slurpfile plugin "$PLUGIN/.claude-plugin/plugin.json" --slurpfile mcp "$PLUGIN/.mcp.json" '
    # Claude Code writes a plugin and its server into the tool name with every
    # character outside these replaced by "_".
    def norm: gsub("[^A-Za-z0-9_-]"; "_");
    # null when the entry is a read-only connection to Neon; else what is wrong.
    def problem:
      if type != "object" then "is not a server entry"
      elif (.url | type) != "string" then "has no address (it is not a remote server)"
      elif (.url | test("[$]")) then "has a variable in its address, which cannot be checked"
      else (.url | capture("^https://mcp\\.neon\\.tech(:443)?(/[^?#]*)?(\\?(?<query>[^#]*))?(#.*)?$") // null) as $m
        | if $m == null then "is not Neon'"'"'s own server (https://mcp.neon.tech/…)"
          elif (($m.query // "") | test("[%+;]")) then "has an escape in its address, which is not read"
          else [($m.query // "") | split("&")[] | select(length > 0) | split("=")
                | {key: .[0], value: (.[1:] | join("="))} | select(.key | ascii_downcase == "readonly")] as $params
            | if ($params | length) == 1 and $params[0].key == "readonly" and $params[0].value == "true" then null
              else "does not have readonly=true in its address" end
          end
      end;
    ($plugin[0] | if type == "object" then . else error("plugin.json is not an object") end) as $manifest
    | ($manifest.name | if type == "string" and length > 0 then norm else error("the plugin has no name") end) as $name
    # Servers written into plugin.json itself would not be in .mcp.json: then this file is not the whole truth.
    | (if ($manifest | has("mcpServers")) then error("plugin.json has mcpServers of its own") else . end)
    | ($mcp[0] | if type == "object" then . else error(".mcp.json is not an object") end
       | if has("mcpServers") then .mcpServers else . end
       | if type == "object" then . else error("mcpServers is not an object") end) as $servers
    | [$servers | to_entries[] | {server: ("plugin_" + $name + "_" + (.key | norm)), key, problem: (.value | problem)}] as $all
    | [$all[] | select(.server == $server)] as $mine
    | [$all[] | select(.problem == null) | "mcp__" + .server + "__"] as $use
    | if ($mine | length) == 0 then
        {read_only: false, why: "it is not one of the connections the \($name) plugin brings, so it counts as one that can write", use: $use}
      elif all($mine[]; .problem == null) then {read_only: true, use: $use}
      else {read_only: false, why: ("it is the plugin'"'"'s \"" + $mine[0].key + "\" connection, which " + (first($mine[] | .problem | select(. != null)))), use: $use} end
  ' 2>/dev/null) || CONNECTION=$(jq -nc --arg plugin "$PLUGIN" '{read_only: false, why: "the connections of the plugin cannot be read (\($plugin)/.mcp.json or .claude-plugin/plugin.json is missing or not as expected)", use: []}')
}

HIT_ID=$(fact .hit.id)
HIT_KIND=$(fact .hit.kind)

# Is this the read-only connection? Asked only when the answer decides
# something: the call names something protected (rule 1).
READ_ONLY=""
if [ -n "$HIT_ID" ]; then
  connection
  [ "$(jq -r '.read_only == true' <<<"$CONNECTION" 2>/dev/null)" != true ] || READ_ONLY=1
fi

# 1. a protected branch or compute, on a connection that could write to it
if [ -n "$HIT_ID" ] && [ -z "$READ_ONLY" ]; then
  WHY=$(jq -r '.why // "it could not be checked"' <<<"$CONNECTION" 2>/dev/null)
  USE=$(jq -r '(.use // []) | if length > 0 then "the same tool under " + join(" or ") else "(none is set up: the plugin brings no connection with ?readonly=true on its address)" end' <<<"$CONNECTION" 2>/dev/null)
  deny "Blocked: cannot operate on the protected $HIT_KIND ($HIT_ID) through the connection \"$SERVER\", which is not the read-only one: ${WHY:-it could not be checked}. To change data, use a dev branch: pass that branch's id. To READ production, use the read-only Neon connection: $USE"
fi

# 2. a change to a protected project as a whole
PROJECT=$(fact .project)
[ -z "$PROJECT" ] || deny "Blocked: $TOOL would change the protected project ($PROJECT) as a whole, and the protected branch lives in it. This is the user's to do, in Neon's console."

# 3. a tool that picks the branch (or the project) itself, called without one
NEED=$(fact .need)
[ -z "$NEED" ] || deny "Blocked: $TOOL was called without a branch, and Neon then picks one itself (the project's default branch; for a snapshot, its source branch), which may be the protected production branch. Name the branch you mean: pass its id as $NEED (the id of a dev branch on a normal connection)."
[ "$(fact .no_project)" != true ] || deny "Blocked: $TOOL changes a project as a whole and was called without a project, so it cannot be told from a change to the protected one. Pass project_id."

# Allow all other calls
exit 0

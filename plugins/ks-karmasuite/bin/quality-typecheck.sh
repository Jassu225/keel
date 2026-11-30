#!/bin/bash
# The ks-karmasuite plugin's bin/ is on PATH for Claude's Bash tool; this runs scripts/quality-typecheck.sh.
exec "$(cd "$(dirname "${BASH_SOURCE[0]}")/../scripts" && pwd)/quality-typecheck.sh" "$@"

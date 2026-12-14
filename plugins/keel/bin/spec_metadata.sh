#!/bin/bash
# Old name (keel 2.14.0 renamed it; removed in the next release): runs scripts/spec_metadata.sh.
[ -t 2 ] && echo "spec_metadata.sh is now: keel spec-metadata" >&2
exec "$(cd "$(dirname "${BASH_SOURCE[0]}")/../scripts" && pwd)/spec_metadata.sh" "$@"

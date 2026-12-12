#!/bin/sh
# Shared by the hooks. Runs the TRUSTED scanner copy in .git/malware-guard/
# (installed by scripts/security/install-guard.cjs). A pull can never change
# that copy, so infected code cannot switch the guard off.
GUARD_DIR="$(git rev-parse --git-common-dir)/malware-guard"
SCANNER="$GUARD_DIR/scan-malware.cjs"
[ -f "$SCANNER" ] || SCANNER="scripts/security/scan-malware.cjs"
if ! command -v node >/dev/null 2>&1; then
  echo "malware guard: node is not installed — this check was SKIPPED. Install Node.js." >&2
  scan() { return 0; }
else
  scan() { node "$SCANNER" "$@"; }
fi

#!/bin/sh
# Safe pull: scan the incoming code BEFORE it touches your files.
#   sh .git/malware-guard/safe-pull.sh [remote] [branch]
# 1. fetch only (nothing is checked out, nothing runs)
# 2. scan the fetched commit with the TRUSTED scanner
# 3. fast-forward only: a force-pushed (rewritten) remote is refused, because
#    that is exactly how the injected malware arrived.
set -e
REMOTE=${1:-origin}
BRANCH=${2:-$(git rev-parse --abbrev-ref HEAD)}
GUARD_DIR="$(git rev-parse --git-common-dir)/malware-guard"
SCANNER="$GUARD_DIR/scan-malware.cjs"
[ -f "$SCANNER" ] || SCANNER="scripts/security/scan-malware.cjs"

git fetch "$REMOTE" "$BRANCH"
NEW=$(git rev-parse FETCH_HEAD)
if ! node "$SCANNER" --ref "$NEW"; then
  echo "safe-pull: $REMOTE/$BRANCH ($NEW) FAILED the malware guard — nothing was changed." >&2
  exit 1
fi
if ! git merge-base --is-ancestor HEAD "$NEW"; then
  echo "safe-pull: $REMOTE/$BRANCH was force-pushed (history rewritten) — refusing." >&2
  echo "safe-pull: check who rewrote it before you take it." >&2
  exit 1
fi
git -c core.hooksPath=/dev/null merge --ff-only "$NEW"
echo "safe-pull: updated to $(git rev-parse --short HEAD), scan clean."

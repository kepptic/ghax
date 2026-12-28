#!/usr/bin/env bash
# bootstrap-daemon-runtime — write a minimal package.json + run `npm install`
# in the target dir, so the ghax daemon bundle (which esbuild leaves with
# bare imports for `playwright`, `source-map`, and `ws`) can resolve them at
# runtime.
#
# Called by:
#   - scripts/install-link.sh    (in-repo dev install)
#   - scripts/install-release.sh (post-download install of a release archive)
# The Rust CLI checks the same pins before spawning the daemon.
#
# Usage:
#   scripts/bootstrap-daemon-runtime.sh <target-dir> [<playwright-version>] [<source-map-version>] [<ws-version>]
#
# Versions default to the current repo's package.json if invoked from a repo
# checkout, otherwise the embedded fallbacks (kept in sync with the build's
# --external list in package.json).

set -euo pipefail

TARGET="${1:-}"
[ -z "$TARGET" ] && { echo "bootstrap-daemon-runtime: missing <target-dir>" >&2; exit 1; }
mkdir -p "$TARGET"

PW_VERSION="${2:-}"
SM_VERSION="${3:-}"
WS_VERSION="${4:-}"

# Try to read versions from the calling repo's package.json if not passed.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_PKG="$SCRIPT_DIR/../package.json"
if [ -z "$PW_VERSION" ] && [ -f "$REPO_PKG" ]; then
  read -r PW_VERSION SM_VERSION WS_VERSION < <(node -e '
    const p = require(process.argv[1]).dependencies || {};
    process.stdout.write(`${p.playwright || "1.66.1"} ${p["source-map"] || "0.8.0"} ${p.ws || "8.23.4"}\n`);
  ' "$REPO_PKG")
fi
PW_VERSION="${PW_VERSION:-1.66.1}"
SM_VERSION="${SM_VERSION:-0.8.0}"
WS_VERSION="${WS_VERSION:-8.23.4}"

# Check the actual siblings. An earlier install may have updated only the manifest.
if node -e '
  const { resolve } = require("node:path");
  const [dir, ...wanted] = process.argv.slice(1);
  for (const [i, name] of ["playwright", "source-map", "ws"].entries()) {
    const pkg = require(resolve(dir, "node_modules", name, "package.json"));
    if (pkg.version !== wanted[i].replace(/^[\^~=]/, "")) process.exit(1);
  }
' "$TARGET" "$PW_VERSION" "$SM_VERSION" "$WS_VERSION" 2>/dev/null; then
  exit 0
fi

cat > "$TARGET/package.json" <<JSON
{
  "name": "ghax-daemon-runtime",
  "private": true,
  "type": "module",
  "description": "Sibling deps for ghax-daemon.mjs",
  "dependencies": {
    "playwright": "$PW_VERSION",
    "source-map": "$SM_VERSION",
    "ws": "$WS_VERSION"
  }
}
JSON

(cd "$TARGET" && npm install --silent --no-audit --no-fund --omit=dev)

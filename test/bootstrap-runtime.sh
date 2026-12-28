#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export PATH="$TMP:$PATH"
cat > "$TMP/npm" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[ "$1" = install ]
echo install >> npm.calls
SH
chmod +x "$TMP/npm"
[ "$(command -v npm)" = "$TMP/npm" ]

check_runtime() {
  local label="$1" expected="$2" dir="$TMP/$1"
  shift 2
  for package in playwright source-map ws; do
    if [ "$1" != missing ]; then
      mkdir -p "$dir/node_modules/$package"
      printf '{"version":"%s"}\n' "$1" > "$dir/node_modules/$package/package.json"
    fi
    shift
  done
  bash "$ROOT/scripts/bootstrap-daemon-runtime.sh" "$dir" 1.2.3 2.3.4 3.4.5
  if [ "$expected" = install ]; then
    [ -f "$dir/npm.calls" ] && [ "$(cat "$dir/npm.calls")" = install ] \
      || { echo "$label: expected one npm install" >&2; exit 1; }
    node -e '
      require("node:assert/strict").deepEqual(require(process.argv[1]).dependencies,
        {playwright: "1.2.3", "source-map": "2.3.4", ws: "3.4.5"});
    ' "$dir/package.json"
  else
    [ ! -e "$dir/npm.calls" ] && [ ! -e "$dir/package.json" ] \
      || { echo "$label: expected no changes" >&2; exit 1; }
  fi
}

check_runtime current skip 1.2.3 2.3.4 3.4.5
check_runtime old-ws install 1.2.3 2.3.4 3.4.4
check_runtime old-source-map install 1.2.3 2.3.3 3.4.5
check_runtime old-playwright install 1.2.2 2.3.4 3.4.5
check_runtime missing-playwright install missing 2.3.4 3.4.5
check_runtime missing-source-map install 1.2.3 missing 3.4.5
check_runtime missing-ws install 1.2.3 2.3.4 missing

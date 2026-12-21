#!/usr/bin/env bash
# Live checks for `ghax attach --ephemeral` (macOS + Microsoft Edge Beta).
#   1. two labels cannot read each other's cookies; two tabs of one label can
#   2. closing an instance deletes its profile folder
#   3. a link opened from another app (LaunchServices `open`) never lands in
#      an ephemeral instance
# Uses --headless so nothing takes focus. Check 3 opens one probe tab in the
# system default browser and closes it again only when that browser is Edge.
set -euo pipefail

GHAX="${GHAX_BIN:-ghax}"
TMP="$(mktemp -d)"
A="$TMP/a.json"
B="$TMP/b.json"
URL="https://example.com/"
pass=0
fail=0
ok() { echo "PASS $1"; pass=$((pass + 1)); }
bad() { echo "FAIL $1"; fail=$((fail + 1)); }

cleanup() {
  GHAX_STATE_FILE="$A" "$GHAX" detach >/dev/null 2>&1 || true
  GHAX_STATE_FILE="$B" "$GHAX" detach >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

dir_of() { "$GHAX" ephemeral list --json | python3 -I -c 'import json,sys;l=[i["dir"] for i in json.load(sys.stdin) if i["label"]==sys.argv[1]];print(l[0] if len(l)==1 else "")' "$1"; }

GHAX_STATE_FILE="$A" "$GHAX" attach --ephemeral ACME01-smoke-a --headless >/dev/null
GHAX_STATE_FILE="$B" "$GHAX" attach --ephemeral ACME01-smoke-b --headless >/dev/null
DA="$(dir_of ACME01-smoke-a)"
DB="$(dir_of ACME01-smoke-b)"
[ -n "$DA" ] && [ -n "$DB" ] && [ "$DA" != "$DB" ] && ok "two labels, two folders" || bad "folders: '$DA' '$DB'"
[ "$(stat -f '%Lp' "$DA")" = "700" ] && ok "folder mode 0700" || bad "folder mode $(stat -f '%Lp' "$DA")"

# 1. cookie isolation
GHAX_STATE_FILE="$A" "$GHAX" goto "$URL" >/dev/null
GHAX_STATE_FILE="$B" "$GHAX" goto "$URL" >/dev/null
GHAX_STATE_FILE="$A" "$GHAX" eval 'document.cookie="ghaxprobe=only-a; path=/; max-age=600"' >/dev/null
seen_b="$(GHAX_STATE_FILE="$B" "$GHAX" eval 'document.cookie')"
case "$seen_b" in *only-a*) bad "label b sees label a's cookie" ;; *) ok "label b cannot read label a's cookie" ;; esac
GHAX_STATE_FILE="$A" "$GHAX" new-window "$URL" >/dev/null
seen_a2="$(GHAX_STATE_FILE="$A" "$GHAX" eval 'document.cookie')"
case "$seen_a2" in *only-a*) ok "second window of label a shares its cookie" ;; *) bad "label a's second window lost the cookie" ;; esac

# 2. reuse by label, then close deletes the folder
again="$(GHAX_STATE_FILE="$TMP/c.json" "$GHAX" attach --ephemeral ACME01-smoke-a --headless 2>&1 || true)"
case "$again" in *refusing*|*reusing*) ok "open label is reused, not relaunched" ;; *) bad "reuse: $again" ;; esac
[ "$(dir_of ACME01-smoke-a)" = "$DA" ] && ok "still one folder for label a" || bad "label a folder changed"
GHAX_STATE_FILE="$A" "$GHAX" restart >/dev/null 2>&1 || true
kept="$(GHAX_STATE_FILE="$A" "$GHAX" eval 'document.cookie' 2>/dev/null || true)"
[ -d "$DA" ] && case "$kept" in *only-a*) true ;; *) false ;; esac && ok "restart keeps the browser and its cookie" || bad "restart lost label a (cookie: '$kept')"
GHAX_STATE_FILE="$A" "$GHAX" detach >/dev/null
[ ! -e "$DA" ] && ok "detach deleted label a's folder" || bad "folder left: $DA"
"$GHAX" ephemeral close ACME01-smoke-b >/dev/null
[ ! -e "$DB" ] && ok "ephemeral close deleted label b's folder" || bad "folder left: $DB"

# 3. LaunchServices link never lands in an ephemeral instance
GHAX_STATE_FILE="$A" "$GHAX" attach --ephemeral ACME01-smoke-link --headless >/dev/null
TOKEN="ghaxlink$RANDOM$RANDOM"
open -g "$URL?$TOKEN"
sleep 3
tabs="$(GHAX_STATE_FILE="$A" "$GHAX" tabs --json)"
case "$tabs" in *"$TOKEN"*) bad "link landed in the ephemeral instance" ;; *) ok "link from another app stayed out of the ephemeral instance" ;; esac
handler="$(osascript -l JavaScript -e 'ObjC.import("AppKit");$.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.com")).path.js')"
case "$handler" in *"Edge Beta"*) bad "Edge Beta is the https handler: $handler" ;; *) ok "https handler is not Edge Beta ($handler)" ;; esac
if [ "$handler" = "/Applications/Microsoft Edge.app" ]; then
  osascript -e "tell application \"Microsoft Edge\"
    repeat with w in windows
      repeat with i from (count of tabs of w) to 1 by -1
        if URL of tab i of w contains \"$TOKEN\" then close tab i of w
      end repeat
    end repeat
  end tell" >/dev/null 2>&1 || echo "note: close the $TOKEN probe tab by hand"
fi
GHAX_STATE_FILE="$A" "$GHAX" detach >/dev/null

echo "ephemeral smoke: $pass passed, $fail failed"
[ "$fail" -eq 0 ]

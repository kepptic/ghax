#!/usr/bin/env bash
# Live checks for `ghax attach --ephemeral` (macOS + Microsoft Edge Beta).
#   1. two labels cannot read each other's cookies; two tabs of one label can
#   2. closing an instance deletes its profile folder
#   3. a link opened from another app (LaunchServices `open`) never lands in
#      an ephemeral instance
# Uses --headless so nothing takes focus. The link probe in check 3 opens a tab
# in the user's real default browser, so it only runs with GHAX_SMOKE_LINK=1.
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
# another label on an attached state file is refused, not silently ignored
rc=0
GHAX_STATE_FILE="$A" "$GHAX" attach --ephemeral ACME01-smoke-other --headless >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] && [ -z "$(dir_of ACME01-smoke-other)" ] && ok "second label on one state file is refused" || bad "second label: exit $rc"
rc=0
GHAX_STATE_FILE="$A" "$GHAX" attach --ephemeral ACME01-smoke-a --headless >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && ok "same label on its own state file is accepted" || bad "same label: exit $rc"
# a daemon that cannot start must not cost the open browser its sign-ins
echo 'process.exit(1)' >"$TMP/broken.mjs"
rc=0
GHAX_DAEMON_BUNDLE="$TMP/broken.mjs" GHAX_STATE_FILE="$A" "$GHAX" restart >/dev/null 2>&1 || rc=$?
GHAX_STATE_FILE="$A" "$GHAX" attach --ephemeral ACME01-smoke-a --headless >/dev/null 2>&1 || true
kept="$(GHAX_STATE_FILE="$A" "$GHAX" eval 'document.cookie' 2>/dev/null || true)"
[ "$rc" -ne 0 ] && [ -d "$DA" ] && case "$kept" in *only-a*) true ;; *) false ;; esac && ok "failed restart keeps the browser and its cookie" || bad "failed restart: exit $rc, cookie '$kept'"
# the idle exit runs the same shutdown as POST /shutdown: state file gone, browser open
port="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["port"])' "$A")"
curl -s -m 5 -X POST "http://127.0.0.1:$port/shutdown" >/dev/null || true
for _ in $(seq 50); do [ -e "$A" ] || break; sleep 0.1; done
[ ! -e "$A" ] && [ -d "$DA" ] && ok "daemon exit leaves the browser open" || bad "daemon exit setup"
GHAX_STATE_FILE="$A" "$GHAX" detach >/dev/null 2>&1
[ ! -e "$DA" ] && ok "detach after the daemon exited deleted label a's folder" || bad "folder left: $DA"
pid_b="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["pid"])' "$B")"
"$GHAX" ephemeral close ACME01-smoke-b >/dev/null
for _ in $(seq 30); do kill -0 "$pid_b" 2>/dev/null || break; sleep 0.1; done
kill -0 "$pid_b" 2>/dev/null && bad "label b's daemon still runs" || ok "label b's daemon is gone after ephemeral close"
[ ! -e "$DB" ] && ok "ephemeral close deleted label b's folder" || bad "folder left: $DB"

# 3. LaunchServices link never lands in an ephemeral instance
GHAX_STATE_FILE="$A" "$GHAX" attach --ephemeral ACME01-smoke-link --headless >/dev/null
TOKEN="ghaxlink$RANDOM$RANDOM"
if [ "${GHAX_SMOKE_LINK:-}" = 1 ]; then
  open -g "$URL?$TOKEN"
  sleep 3
  tabs="$(GHAX_STATE_FILE="$A" "$GHAX" tabs --json)"
  case "$tabs" in *"$TOKEN"*) bad "link landed in the ephemeral instance" ;; *) ok "link from another app stayed out of the ephemeral instance" ;; esac
else
  echo "SKIP link probe (opens a tab in your default browser; set GHAX_SMOKE_LINK=1)"
fi
handler="$(osascript -l JavaScript -e 'ObjC.import("AppKit");$.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.com")).path.js')"
case "$handler" in *"Edge Beta"*) bad "Edge Beta is the https handler: $handler" ;; *) ok "https handler is not Edge Beta ($handler)" ;; esac
if [ "${GHAX_SMOKE_LINK:-}" = 1 ] && [ "$handler" = "/Applications/Microsoft Edge.app" ]; then
  osascript -e "tell application \"Microsoft Edge\"
    repeat with w in windows
      repeat with i from (count of tabs of w) to 1 by -1
        if URL of tab i of w contains \"$TOKEN\" then close tab i of w
      end repeat
    end repeat
  end tell" >/dev/null 2>&1 || echo "note: close the $TOKEN probe tab by hand"
fi
LINK="$(dir_of ACME01-smoke-link)"
# a request for a kept profile must not land on the throwaway browser
rc=0
GHAX_STATE_FILE="$A" "$GHAX" attach --launch --browser edge-beta --data-dir "$TMP/never" --headless >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] && [ ! -e "$TMP/never" ] && ok "edge-beta is refused on a throwaway browser" || bad "edge-beta on throwaway: exit $rc"
rc=0
GHAX_STATE_FILE="$A" "$GHAX" attach --launch --data-dir "$LINK" --headless >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] && ok "--data-dir inside the swept folder is refused" || bad "--data-dir in ephemeral root: exit $rc"
# shared with --takeover: the first detach leaves it open, the last closes it
GHAX_STATE_FILE="$TMP/c.json" "$GHAX" attach --ephemeral ACME01-smoke-link --takeover --headless >/dev/null 2>&1 || true
[ -e "$TMP/c.json" ] || bad "takeover attach failed"
# a shared daemon can restart without repeating --takeover
GHAX_STATE_FILE="$TMP/c.json" "$GHAX" restart >/dev/null 2>&1 && ok "a shared browser survives restart" || bad "restart of a shared browser failed"
GHAX_STATE_FILE="$TMP/c.json" "$GHAX" detach >/dev/null 2>&1
[ -d "$LINK" ] && ok "a shared browser stays open while another daemon drives it" || bad "shared browser deleted early"
# again, but the second daemon dies first: the first detach must still close it
GHAX_STATE_FILE="$TMP/c.json" "$GHAX" attach --ephemeral ACME01-smoke-link --takeover --headless >/dev/null 2>&1 || true
port="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["port"])' "$TMP/c.json")"
curl -s -m 5 -X POST "http://127.0.0.1:$port/shutdown" >/dev/null || true
for _ in $(seq 50); do [ -e "$TMP/c.json" ] || break; sleep 0.1; done
# a stale state file whose port now belongs to another browser: never adopt it
python3 -I -c 'import json,sys;d=json.load(open(sys.argv[1]));d["pid"]=999999;d["browserUrl"]=d["browserUrl"].rsplit("/",1)[0]+"/other-browser";json.dump(d,open(sys.argv[2],"w"))' "$A" "$TMP/stale.json"
rc=0
GHAX_STATE_FILE="$TMP/stale.json" "$GHAX" restart >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] && ok "restart refuses a different browser on its old port" || bad "stale restart: exit $rc"
rc=0
GHAX_STATE_FILE="$TMP/none.json" "$GHAX" restart >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] && ok "restart with nothing attached is refused" || bad "empty restart: exit $rc"
GHAX_STATE_FILE="$A" "$GHAX" detach >/dev/null
[ -n "$LINK" ] && [ ! -e "$LINK" ] && ok "the last detach deleted the shared folder" || bad "folder left: $LINK"

# 4. a kept Edge Beta profile survives detach with its cookie
K="$TMP/kept-profile"
export GHAX_STATE_FILE="$TMP/k.json"
kept_attach() { "$GHAX" attach --launch --browser edge-beta --data-dir "$K" --headless >/dev/null 2>&1; }
kept_quit() {
  local pid
  pid="$(ps -axww -o pid=,command= | grep -F -- "--user-data-dir=$K " | grep -v -- '--type=\|grep' | awk '{print $1}')"
  [ "$(echo "$pid" | wc -w)" -eq 1 ] || return 0
  kill "$pid"
  for _ in $(seq 60); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.1; done
}
kept_attach || true
ps -axww -o command= | grep -F -- "--user-data-dir=$K " | grep -v -- '--type=\|grep' | grep -q '^/Applications/Microsoft Edge Beta.app/' && ok "edge-beta runs the Beta app on the kept profile" || bad "kept profile is not on Edge Beta"
"$GHAX" goto "$URL" >/dev/null || true
"$GHAX" eval 'document.cookie="ghaxkeep=yes; path=/; max-age=600"' >/dev/null || true
before="$("$GHAX" eval 'document.cookie' 2>/dev/null || true)"
"$GHAX" restart >/dev/null 2>&1 || true
after="$("$GHAX" eval 'document.cookie' 2>/dev/null || true)"
case "$before|$after" in *ghaxkeep=yes*"|"*ghaxkeep=yes*) ok "restart goes back to the same browser" ;; *) bad "restart: '$before' then '$after'" ;; esac
# attach refuses only after the detach in all of these: restart must end up back
# on the browser it came from. $1 = expected exit, $2 = what is tested
goes_back() {
  local want="$1" what="$2" rc=0 said back
  shift 2
  said="$("$GHAX" restart "$@" 2>&1)" || rc=$?
  back="$("$GHAX" eval 'document.cookie' 2>/dev/null || true)"
  [ "$rc" -eq "$want" ] && case "$said|$back" in *"still on the browser from before"*"|"*ghaxkeep=yes*) true ;; *) false ;; esac && ok "back on its browser after $what" || bad "$what: exit $rc, '$said', cookie '$back'"
}
GHAX_STATE_FILE="$A" "$GHAX" attach --ephemeral ACME01-smoke-back --headless >/dev/null 2>&1 || true
other="$(python3 -I -c 'import json,re,sys;print(re.search(r":(\d+)/",json.load(open(sys.argv[1]))["browserUrl"]).group(1))' "$A" || true)"
goes_back 2 "a refused --port" --port "${other:-1}" --browser edge-beta --takeover
goes_back 2 "a label another daemon drives" --ephemeral ACME01-smoke-back --headless
goes_back 4 "a failed --launch" --launch --browser edge-beta --data-dir "$TMP/never" --load-extension "$TMP/no-extension" --headless
GHAX_STATE_FILE="$A" "$GHAX" detach >/dev/null 2>&1 || true
# a bridge no extension connects to. The stand-in opens no bridge port, so the
# extension in the user's own browser never hears of it.
if [ -n "${GHAX_DAEMON_BUNDLE:-}" ]; then
  mkdir -p "$TMP/stub"
  cat >"$TMP/stub/ghax-daemon.mjs" <<'EOF'
import fs from 'node:fs';
import http from 'node:http';
if (process.env.GHAX_BRIDGE !== '1') {
  await import(process.env.REAL_BUNDLE);
} else {
  const s = http.createServer((q, r) => {
    r.setHeader('content-type', 'application/json');
    r.end(JSON.stringify({ ok: true, connected: false }));
    if (q.url === '/shutdown') setTimeout(() => process.exit(0), 50);
  });
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    fs.writeFileSync(process.env.GHAX_STATE_FILE, JSON.stringify({ pid: process.pid, port, browserKind: 'bridge', browserUrl: 'bridge://127.0.0.1:1', cwd: '/', attachedAt: new Date().toISOString() }));
  });
  setTimeout(() => process.exit(0), 60000);
}
EOF
  export REAL_BUNDLE="$GHAX_DAEMON_BUNDLE"
  export GHAX_DAEMON_BUNDLE="$TMP/stub/ghax-daemon.mjs"
  goes_back 2 "a bridge that never connects" --extension --timeout 1500
  export GHAX_DAEMON_BUNDLE="$REAL_BUNDLE"
else
  echo "SKIP bridge restart (set GHAX_DAEMON_BUNDLE)"
fi
"$GHAX" detach >/dev/null
[ -d "$K" ] && ok "detach keeps a --data-dir profile" || bad "kept profile deleted"
# that browser is now open with no daemon on it: only its own session gets it back
rc=0
GHAX_STATE_FILE="$TMP/x.json" "$GHAX" attach --help </dev/null >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && [ ! -e "$TMP/x.json" ] && ok "attach --help attaches to nothing" || bad "attach --help: exit $rc"
rc=0
GHAX_STATE_FILE="$TMP/x.json" "$GHAX" attach </dev/null >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] && [ ! -e "$TMP/x.json" ] && ok "another session's bare attach is refused" || bad "foreign bare attach: exit $rc"
"$GHAX" attach </dev/null >/dev/null 2>&1 || true
case "$("$GHAX" eval 'document.cookie' 2>/dev/null || true)" in *ghaxkeep=yes*) ok "a bare attach goes back to its own browser" ;; *) bad "own bare attach did not go back" ;; esac
"$GHAX" detach >/dev/null 2>&1 || true
kept_quit
kept_attach || true
"$GHAX" goto "$URL" >/dev/null || true
case "$("$GHAX" eval 'document.cookie' 2>/dev/null || true)" in *ghaxkeep=yes*) ok "kept profile still has its cookie after a restart" ;; *) bad "kept profile lost its cookie" ;; esac
"$GHAX" detach >/dev/null || true
kept_quit
unset GHAX_STATE_FILE

echo "ephemeral smoke: $pass passed, $fail failed"
[ "$fail" -eq 0 ]

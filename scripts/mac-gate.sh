#!/usr/bin/env bash
# mac-gate: the macOS half of CI, run on our own machines instead of GitHub's.
#
# GitHub's macOS runners were out of capacity for about four hours on
# 2026-12-22 and held a finished release. ci.yml no longer uses them. This
# script does that work, then records the result as a commit status that
# ci.yml checks on main before auto-release can cut a version.
#
# Usage:
#   npm run mac-gate               # run everything, then record the pass on HEAD
#   npm run mac-gate -- --no-post  # run everything, record nothing
#   npm run mac-gate -- --verify   # is there a recorded pass for this tree?
#
# Runs three independent parts at once, on the committed tree:
#   mac    bq (class apple): release builds for arm64 and x86_64. The x86_64
#          binary runs on the Intel build host, the arm64 one runs here, then
#          the live Edge Beta checks run here.
#   linux  bq (class cargo): cargo test.
#   checks here: typecheck, lint, cargo fmt, clippy.
# When bq has no host (exit 75), the builds and the tests run here instead, the
# x86_64 binary under Rosetta. A pass always means every check above ran.
#
# Why no self-hosted GitHub runner: this repo is public, so a stranger's pull
# request could run code on our machines.
#
# Exit codes: 0 pass, 1 failed or no recorded pass, 2 usage or setup problem.

set -euo pipefail

CONTEXT="mac-gate"
REPO="${GHAX_GATE_REPO:-kepptic/ghax}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

die() { echo "mac-gate: $1" >&2; exit "${2:-2}"; }

MODE=run
POST=1
for arg in "$@"; do
  case "$arg" in
    --verify) MODE=verify ;;
    --no-post) POST=0 ;;
    -h|--help) awk 'NR>1 && /^set -euo/{exit} NR>1{print}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown arg '$arg' (expected --verify or --no-post)" ;;
  esac
done

# A squash merge gives main a new commit id, so a pass recorded on the PR head
# counts only when that head has exactly the same tree as this commit.
verify() {
  local head tree shas sha other state tries
  head="$(git rev-parse HEAD)"
  tree="$(git rev-parse 'HEAD^{tree}')"
  # GitHub links a merge commit to its pull request some seconds after the
  # merge, and ci on main starts sooner than that, so there it asks again.
  tries=1
  [ -z "${GITHUB_ACTIONS:-}" ] || tries=7
  while :; do
    shas="$(gh api "repos/$REPO/commits/$head/pulls" \
      --jq '.[] | select(.merged_at != null) | .head.sha')" \
      || die "could not list the pull requests for $head" 1
    tries=$((tries - 1))
    [ -z "$shas" ] && [ "$tries" -gt 0 ] || break
    sleep "${GHAX_GATE_WAIT:-10}"
  done
  for sha in $head $shas; do
    other="$(gh api "repos/$REPO/git/commits/$sha" --jq .tree.sha)" || die "could not read commit $sha" 1
    [ "$other" = "$tree" ] || { echo "mac-gate: ${sha:0:7} has a different tree, skipped"; continue; }
    state="$(gh api "repos/$REPO/commits/$sha/status" \
      --jq "[.statuses[] | select(.context == \"$CONTEXT\")][0].state // \"none\"")" || die "could not read the status of $sha" 1
    echo "mac-gate: ${sha:0:7} is $state"
    # HEAD comes first, so a failure on main's tip beats an older PR pass.
    case "$state" in
      success) return 0 ;;
      failure | error) break ;;
    esac
  done
  echo "mac-gate: no recorded pass for this tree (${head:0:7})." >&2
  echo "  Fix: check out ${head:0:7} on a Mac with bq, run 'npm run mac-gate', then re-run this job." >&2
  return 1
}

if [ "$MODE" = verify ]; then
  verify
  exit
fi

[ "$(uname -s)-$(uname -m)" = Darwin-arm64 ] || die "needs an Apple Silicon Mac to run the arm64 binary"
[ -z "$(git status --porcelain)" ] || die "uncommitted changes: a pass is recorded per commit, so commit first"
[ ! -L node_modules ] || die "node_modules is a symlink: npm ci would change another checkout"
[ -d "/Applications/Microsoft Edge Beta.app" ] || die "Microsoft Edge Beta is not installed, the live checks need it"
command -v bq >/dev/null 2>&1 || die "bq is not on PATH"
HEAD_SHA="$(git rev-parse HEAD)"
VERSION="$(node -p 'require("./package.json").version')"
LOGS="$(mktemp -d)"
PIDS=""
trap 'rm -rf "$LOGS"' EXIT
# Stop the parts and wait for them before the EXIT trap deletes $LOGS: the live
# checks need the binary in there to close their browsers.
stop_parts() {
  trap '' INT TERM
  local pid i
  for pid in $PIDS; do
    kill -TERM -- "-$pid" 2>/dev/null || true
    kill -CONT -- "-$pid" 2>/dev/null || true
  done
  # `wait` only covers each part's subshell. Its children (the live checks
  # closing their browsers) can outlive it, so wait for the whole group.
  for pid in $PIDS; do
    i=0
    while kill -0 -- "-$pid" 2>/dev/null; do
      i=$((i + 1))
      [ "$i" -le 60 ] || { echo "mac-gate: process group $pid is still running" >&2; break; }
      sleep 0.5
    done
  done
  die "stopped, nothing recorded" 1
}
trap stop_parts INT TERM

# $1 = binary. It must start and report this tree's version.
starts() {
  "$1" --help >/dev/null || return 1
  case "$("$1" --version)" in
    "ghax $VERSION "*) echo "runs: $("$1" --version)" ;;
    *) echo "wrong version: $("$1" --version), expected $VERSION"; return 1 ;;
  esac
}

part_mac() {
  local rc=0 bin="$LOGS/ghax" host dir t
  # Runs on the build host. A Rust version bump installs the new toolchain by
  # itself but not its second target, hence `target add`.
  # shellcheck disable=SC2016  # $CARGO_TARGET_DIR expands on the build host
  bq run --class apple -- sh -c '
    set -e
    rustup target add aarch64-apple-darwin x86_64-apple-darwin
    cargo build --release -p ghax --target aarch64-apple-darwin
    cargo build --release -p ghax --target x86_64-apple-darwin
    "$CARGO_TARGET_DIR/x86_64-apple-darwin/release/ghax" --help >/dev/null
    "$CARGO_TARGET_DIR/x86_64-apple-darwin/release/ghax" --version
    echo "mac-gate-dir=$CARGO_TARGET_DIR"
  ' >"$LOGS/bq-mac" 2>&1 || rc=$?
  cat "$LOGS/bq-mac"
  if [ "$rc" = 75 ]; then
    echo "no bq host: building both here"
    rustup target add aarch64-apple-darwin x86_64-apple-darwin || return 1
    dir="${CARGO_TARGET_DIR:-target}"
    for t in x86_64 aarch64; do
      CARGO_BUILD_JOBS=2 cargo build --release -p ghax --target "$t-apple-darwin" || return 1
    done
    starts "$dir/x86_64-apple-darwin/release/ghax" || return 1
    cp "$dir/aarch64-apple-darwin/release/ghax" "$bin" || return 1
  elif [ "$rc" != 0 ]; then
    return 1
  else
    # bq ends with "bq: run <id> (<host>) exited 0".
    host="$(sed -n 's/^bq: run [^ ]* (\([^)]*\)) exited 0$/\1/p' "$LOGS/bq-mac" | tail -1)"
    dir="$(sed -n 's/^mac-gate-dir=//p' "$LOGS/bq-mac" | tail -1)"
    [ -n "$host" ] && [ -n "$dir" ] || { echo "could not read the build host or folder from bq"; return 1; }
    scp -q -o BatchMode=yes "$host:$dir/aarch64-apple-darwin/release/ghax" "$bin" || return 1
  fi
  starts "$bin" || return 1
  npm run -s build || return 1
  GHAX_BIN="$bin" GHAX_DAEMON_BUNDLE="$ROOT/dist/ghax-daemon.mjs" \
    bash test/ephemeral-smoke.sh
}

part_linux() {
  local rc=0
  bq cargo test -p ghax || rc=$?
  if [ "$rc" = 75 ]; then
    echo "no bq host: running the tests here"
    rc=0
    CARGO_BUILD_JOBS=2 cargo test -p ghax || rc=$?
  fi
  return "$rc"
}

part_checks() {
  npm run -s typecheck && npm run -s lint && cargo fmt --all --check \
    && cargo clippy -p ghax --all-targets -- -D warnings
}

record() { # $1 = state, $2 = description
  gh api "repos/$REPO/statuses/$HEAD_SHA" -f state="$1" -f context="$CONTEXT" \
    -f description="$2" >/dev/null
}

echo "mac-gate: ${HEAD_SHA:0:7} ($VERSION)"
npm ci >"$LOGS/npm-ci" 2>&1 || { tail -20 "$LOGS/npm-ci"; die "npm ci failed" 1; }
set -m # each part gets its own process group, so stop_parts can end all of it
for part in mac linux checks; do
  (
    start=$SECONDS
    if "part_$part" >"$LOGS/$part" 2>&1; then r=pass; else r=FAIL; fi
    echo "$r $((SECONDS - start))s" >"$LOGS/$part.result"
  ) </dev/null & # a background group that reads the terminal would be stopped
  PIDS="$PIDS $!"
done
# shellcheck disable=SC2086
wait $PIDS || true # a part that died has no result file, which counts as FAIL
set +m

failed=0
for part in mac linux checks; do
  result="$(cat "$LOGS/$part.result" 2>/dev/null || echo "FAIL (no result)")"
  echo "  $part: $result"
  grep -E "^no bq host|^ephemeral smoke:|^runs:|^test result:" "$LOGS/$part" | sed 's/^/    /' || true
  case "$result" in
    pass*) ;;
    *) failed=1; echo "    ---- last lines"; tail -25 "$LOGS/$part" | sed 's/^/    /' ;;
  esac
done
if [ "$failed" = 1 ]; then
  # Replaces an earlier pass on this commit.
  [ "$POST" = 0 ] || record failure "macOS checks failed" || echo "mac-gate: could not record the failure" >&2
  die "failed" 1
fi
[ "$(git rev-parse HEAD)" = "$HEAD_SHA" ] && [ -z "$(git status --porcelain)" ] \
  || die "the checkout changed during the run, nothing recorded" 1

if [ "$POST" = 1 ]; then
  record success "macOS builds, tests and live checks passed on our own machines" \
    || die "passed, but could not record it: push ${HEAD_SHA:0:7} first, then run again" 1
  echo "mac-gate: pass recorded on ${HEAD_SHA:0:7}"
else
  echo "mac-gate: pass (not recorded)"
fi

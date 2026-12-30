#!/usr/bin/env bash
# Launches the Linux AppImage on $DISPLAY and checks that its WebKit web
# process is alive and, as expected, inside or outside the bubblewrap sandbox
# (#12229), and that the main window loaded a page. A live UI process alone
# proves nothing: a web process that died or never started leaves a blank
# window behind a running app. "unsandboxed" expects the app's bubblewrap probe
# to fail, as it does with user namespaces turned off.
#
# usage: smoke-linux-webkit-sandbox.sh <AppImage> <sandboxed|unsandboxed> [screenshot.png]
set -uo pipefail

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  echo "usage: $0 <AppImage> <sandboxed|unsandboxed> [screenshot.png]" >&2
  exit 2
fi
APPIMAGE=$(realpath "$1")
EXPECT=$2
SCREENSHOT=${3:-}
case "$EXPECT" in
  sandboxed) LOG_LINE='WebKit web content runs in the bubblewrap sandbox' ;;
  unsandboxed) LOG_LINE='WebKit web content runs without the bubblewrap sandbox: bubblewrap probe failed' ;;
  *)
    echo "::error::expectation must be sandboxed or unsandboxed, got '$EXPECT'" >&2
    exit 2
    ;;
esac
if [ -z "${DISPLAY:-}" ]; then
  echo "::error::DISPLAY is not set" >&2
  exit 2
fi
WAIT_SECONDS=${SMOKE_WAIT_SECONDS:-90}
SETTLE_SECONDS=${SMOKE_SETTLE_SECONDS:-10}

LOG=$(mktemp "${RUNNER_TEMP:-/tmp}/worldmonitor-smoke.XXXXXX")
chmod +x "$APPIMAGE"
# A desktop session always has a session bus, and WebKit starts xdg-dbus-proxy
# for a sandboxed web process only when there is one.
LAUNCH=("$APPIMAGE")
if command -v dbus-run-session >/dev/null 2>&1; then
  LAUNCH=(dbus-run-session -- "$APPIMAGE")
fi
setsid "${LAUNCH[@]}" >"$LOG" 2>&1 &
LEADER=$!

session_procs() {
  ps -eo pid=,ppid=,sid=,stat=,comm= | awk -v sid="$LEADER" '$3 == sid && $4 !~ /^Z/'
}
web_process() {
  session_procs | awk '$5 ~ /^WebKitWebProces/ { print $1; exit }'
}
has_bwrap_ancestor() {
  local pid=$1 comm
  while [ -n "$pid" ] && [ "$pid" -gt 1 ]; do
    comm=$(ps -o comm= -p "$pid" 2>/dev/null) || return 1
    [ "$comm" = bwrap ] && return 0
    pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
  done
  return 1
}
finish() {
  kill -TERM -- "-$LEADER" 2>/dev/null || true
  sleep 2
  kill -KILL -- "-$LEADER" 2>/dev/null || true
  rm -f "$LOG"
}
trap finish EXIT
fail() {
  echo "::error::$1"
  echo "--- processes in the app's session ---"
  ps -eo pid,ppid,sid,stat,args | awk -v sid="$LEADER" 'NR == 1 || $3 == sid' | cut -c1-200
  echo "--- app log (last 40 lines) ---"
  tail -40 "$LOG"
  exit 1
}

WEB_PID=""
for _ in $(seq 1 "$WAIT_SECONDS"); do
  WEB_PID=$(web_process)
  [ -n "$WEB_PID" ] && break
  session_procs | grep -q . || fail "The app exited before a WebKit web process started"
  sleep 1
done
[ -n "$WEB_PID" ] || fail "No WebKit web process started within ${WAIT_SECONDS}s"

sleep "$SETTLE_SECONDS"
if [ -n "$SCREENSHOT" ]; then
  import -window root "$SCREENSHOT" 2>/dev/null || echo "::warning::Could not capture $SCREENSHOT"
fi
session_procs | awk '$5 == "world-monitor"' | grep -q . || fail "The app is no longer running"
kill -0 "$WEB_PID" 2>/dev/null && [ "$(web_process)" = "$WEB_PID" ] ||
  fail "The WebKit web process $WEB_PID died after it started"

if has_bwrap_ancestor "$WEB_PID"; then ACTUAL=sandboxed; else ACTUAL=unsandboxed; fi
[ "$ACTUAL" = "$EXPECT" ] || fail "The WebKit web process runs $ACTUAL; expected $EXPECT"
grep -qF "$LOG_LINE" "$LOG" || fail "The app log lacks '$LOG_LINE'"
grep -qF 'Main window loaded a page' "$LOG" || fail "The main window never finished loading a page"
# A sandboxed launch that loaded a page removes its own crash-loop record.
APP_PID=$(session_procs | awk '$5 == "world-monitor" { print $1; exit }')
RECORD="${XDG_DATA_HOME:-$HOME/.local/share}/app.worldmonitor.desktop/webkit-sandbox-pending.$APP_PID"
if [ "$EXPECT" = sandboxed ] && [ -e "$RECORD" ]; then
  fail "$RECORD is still present after the page loaded"
fi

echo "✅ WebKit web process $WEB_PID is alive and $ACTUAL"
grep -F 'WebKit web content runs' "$LOG" || true

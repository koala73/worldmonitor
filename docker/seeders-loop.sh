#!/bin/sh
# Run every seeder, then wait SEED_INTERVAL_SECONDS (default 1800, the cadence
# SELF_HOSTING.md suggests for a host cron) before the next pass. A pass that
# outlasts the interval simply starts the next one late: passes never overlap.
set -u

interval="${SEED_INTERVAL_SECONDS:-1800}"
case "$interval" in
  ''|*[!0-9]*)
    echo "SEED_INTERVAL_SECONDS must be a whole number of seconds, got '$interval'" >&2
    exit 1
    ;;
esac
# Strip leading zeros so POSIX $(( )) never interprets the interval as octal.
interval="${interval#"${interval%%[!0]*}"}"
interval="${interval:-0}"

child=""
stop() {
  if [ -n "$child" ]; then
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  exit 0
}
trap stop TERM INT

while :; do
  started="$(date +%s)"
  /app/scripts/run-seeders.sh &
  child=$!
  wait "$child"
  child=""
  elapsed=$(( $(date +%s) - started ))
  if [ "$elapsed" -lt "$interval" ]; then
    sleep $(( interval - elapsed )) &
    child=$!
    wait "$child"
    child=""
  fi
done

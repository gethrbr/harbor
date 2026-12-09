#!/usr/bin/env bash
# Stops only what setup.sh started (the PIDs it wrote, and their children),
# then deletes the scratch folder unless E2E_KEEP=1.
#
#   packages/desktop/e2e/rig/teardown.sh <work-dir>
set -uo pipefail

WORK="${1:?usage: teardown.sh <work-dir>}"
REAL_HOME="$(cd ~ && pwd)"
case "$WORK" in "$REAL_HOME"|"$REAL_HOME/.harbor"|"$REAL_HOME/.harbor/"*|/) echo "teardown: refusing $WORK" >&2; exit 2 ;; esac

stop_tree() {
  local pid="$1" child
  for child in $(pgrep -P "$pid" 2>/dev/null); do stop_tree "$child"; done
  kill "$pid" 2>/dev/null || true
}

if [ -f "$WORK/pids" ]; then
  while read -r _name pid; do
    [ -n "${pid:-}" ] && stop_tree "$pid"
  done < "$WORK/pids"
fi
# The app's Postgres, started by the server, stops with it; wait for its lock.
PG="$WORK/home/.harbor/local/postgres/postmaster.pid"
for _ in $(seq 1 30); do [ -f "$PG" ] || break; sleep 0.5; done
if [ -f "$PG" ]; then
  pg_pid="$(head -1 "$PG" | tr -d ' ')"
  [ -n "$pg_pid" ] && kill "$pg_pid" 2>/dev/null || true
  sleep 1
fi

if [ "${E2E_KEEP:-}" = 1 ]; then
  echo "kept $WORK"
else
  rm -rf "$WORK"
fi

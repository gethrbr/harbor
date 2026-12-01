#!/usr/bin/env bash
# Harbor on this machine: the local edition. Needs Docker and Node 22.12 or newer.
#
#   scripts/local/harbor-local.sh         set it all up, from the repo you work in:
#                                         the app, the harbor command,
#                                         your coding agents, then the web app, signed in
#   scripts/local/harbor-local.sh keys    optional AI keys, for a few extras
#   scripts/local/harbor-local.sh up      only build and start the app
#   scripts/local/harbor-local.sh cli     only install the `harbor` command from this checkout
#   scripts/local/harbor-local.sh down    stop it; your rules stay
#   scripts/local/harbor-local.sh logs    follow its logs
#   scripts/local/harbor-local.sh status  is it running, and where
#
# Running it again is safe: what is already done is skipped.
#
# What it writes, all readable by you alone (0600 in a 0700 folder):
#   $HARBOR_LOCAL_HOME/harbor.env   (default ~/.harbor-local) the app's secrets
#                                   and your AI keys
#   <harbor home>/install-secret    the one credential the app accepts, where
#                                   the CLI reads it (HARBOR_HOME, else ~/.harbor)
# The install folder is not the CLI's folder on purpose: `harbor uninstall`
# clears the CLI's, and the database password must outlive it. `up` writes the
# install secret back each time.
#
# Your rules live in two Docker volumes, harbor-local_harbor-db and
# harbor-local_harbor-data. `down` keeps them. Nothing here deletes them.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="$ROOT/docker/local/compose.yml"
STATE_DIR="${HARBOR_LOCAL_HOME:-$HOME/.harbor-local}"
ENV_FILE="$STATE_DIR/harbor.env"
CLI_HOME="${HARBOR_HOME:-$HOME/.harbor}"
APP_URL="http://localhost:4100"
# The compose project, so its volumes are <project>_harbor-db. Only tests
# change it, to install a second Harbor beside the person's own.
PROJECT="${HARBOR_LOCAL_PROJECT:-harbor-local}"
SCRIPT="$ROOT/scripts/local/harbor-local.sh"

say() { printf 'harbor: %s\n' "$*"; }
die() { printf 'harbor: %s\n' "$*" >&2; exit 1; }

need_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is not installed. Install Docker Desktop (or Docker Engine with the compose plugin), then run this again."
  docker info >/dev/null 2>&1 || die "Docker is installed but not running. Start Docker, then run this again."
  docker compose version >/dev/null 2>&1 || die "This Docker has no 'docker compose'. Update Docker, then run this again."
}

# Hex only: it goes into a database URL unescaped.
random_hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
random_b64() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

compose() {
  HARBOR_LOCAL_ENV_FILE="$ENV_FILE" docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

# A terminal to ask on: stdin, or the one this was started from when stdin is
# a pipe (`curl ... | bash`). None in an agent's shell or a `!` line.
can_ask() { [ -t 0 ] || ( : </dev/tty ) 2>/dev/null; }

read_key() {
  # $1 the variable, $2 what it is for. Hidden input; empty skips.
  local value=""
  can_ask || return 0
  printf '%s (paste, hidden; Enter to skip): ' "$2" >/dev/tty
  if [ -t 0 ]; then IFS= read -rs value || true; else IFS= read -rs value </dev/tty || true; fi
  printf '\n' >/dev/tty
  printf '%s' "$value"
}

KEYS_HELP="Optional. Harbor works without them: recall, search by meaning and capture run on this machine. A key turns on chat in the web app and a few extras. Keys stay in $ENV_FILE and are sent only to OpenAI or Anthropic."

write_env() {
  umask 077
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  local db_password openai anthropic
  db_password="$(random_hex 24)"
  say "first start: making this install's secrets in $ENV_FILE"
  say "Harbor runs fully on this machine: no account, no AI key, nothing leaves it."
  say "chat in the web app needs an AI key; add one any time with: $SCRIPT keys"
  openai="${OPENAI_API_KEY:-}"
  anthropic="${ANTHROPIC_API_KEY:-}"
  local tmp="$ENV_FILE.tmp"
  {
    echo "# Harbor local edition. Written by scripts/local/harbor-local.sh. Keep it private."
    echo "HARBOR_DB_PASSWORD=$db_password"
    echo "DATABASE_URL=postgresql://harbor:$db_password@postgres:5432/harbor"
    echo "HARBOR_INSTALL_SECRET=$(random_hex 32)"
    echo "JWT_SECRET=$(random_hex 32)"
    echo "CSRF_SECRET=$(random_hex 32)"
    echo "MCP_SECRET=$(random_hex 32)"
    echo "ENCRYPTION_KEY=$(random_hex 32)"
    echo "ENCRYPTION_SALT=$(random_b64 32)"
    echo "OPENAI_API_KEY=$openai"
    echo "ANTHROPIC_API_KEY=$anthropic"
  } > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

set_env_value() {
  # $1 the variable, $2 its new value: the file rewritten whole, never sourced.
  local tmp="$ENV_FILE.tmp"
  umask 077
  NAME="$1" VALUE="$2" awk 'BEGIN { n = ENVIRON["NAME"]; v = ENVIRON["VALUE"]; done = 0 }
    index($0, n "=") == 1 { print n "=" v; done = 1; next } { print }
    END { if (!done) print n "=" v }' "$ENV_FILE" > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

env_value() {
  # The value of $1 in the env file, without sourcing it.
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
}

write_install_secret() {
  local secret
  secret="$(env_value HARBOR_INSTALL_SECRET)"
  [ -n "$secret" ] || die "$ENV_FILE has no HARBOR_INSTALL_SECRET. Move that file aside and run 'up' again to make a new one."
  umask 077
  mkdir -p "$CLI_HOME"
  local tmp="$CLI_HOME/install-secret.tmp"
  printf '%s\n' "$secret" > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$CLI_HOME/install-secret"
}

wait_ready() {
  say "waiting for Harbor to answer at $APP_URL"
  local i
  for i in $(seq 1 90); do
    if curl -fsS -m 3 "$APP_URL/v1/health/ready" >/dev/null 2>&1; then
      say "Harbor is running at $APP_URL"
      return 0
    fi
    sleep 2
  done
  die "Harbor did not answer in 3 minutes. See what it said with: scripts/local/harbor-local.sh logs"
}

cmd_up() {
  need_docker
  if [ ! -f "$ENV_FILE" ] && docker volume inspect "${PROJECT}_harbor-db" >/dev/null 2>&1; then
    # New secrets would not open the old database: its password is in the
    # file that is gone. Never make new ones over it.
    die "Harbor's database is still here (Docker volume ${PROJECT}_harbor-db), but its secrets file $ENV_FILE is missing, so its password is lost. Put that file back (from a backup, or set HARBOR_LOCAL_HOME to where it is) and run 'up' again."
  fi
  [ -f "$ENV_FILE" ] || write_env
  chmod 600 "$ENV_FILE"
  write_install_secret
  say "building and starting (the first build takes a few minutes)"
  compose up -d --build
  wait_ready
}

has_local_cli() { command -v harbor >/dev/null 2>&1 && harbor --help 2>/dev/null | grep -q -- '--local'; }

cmd_keys() {
  [ -f "$ENV_FILE" ] || die "Harbor was never started here (no $ENV_FILE). Run $SCRIPT first."
  can_ask || die "this needs a terminal to ask on. Run it in a Terminal window: $SCRIPT keys"
  say "$KEYS_HELP"
  local name value changed=no
  for name in OPENAI_API_KEY ANTHROPIC_API_KEY; do
    if [ -n "$(env_value "$name")" ]; then
      value="$(read_key "$name" "${name%%_*} API key, set already (Enter keeps it)")"
    else
      value="$(read_key "$name" "${name%%_*} API key")"
    fi
    [ -n "$value" ] || continue
    set_env_value "$name" "$value"
    changed=yes
  done
  [ "$changed" = yes ] || { say "no key changed."; return 0; }
  say "saved in $ENV_FILE"
  if curl -fsS -m 3 "$APP_URL/v1/health/ready" >/dev/null 2>&1; then
    need_docker
    say "restarting Harbor so it uses them"
    compose up -d --force-recreate harbor >/dev/null
    wait_ready
  fi
}

cmd_setup() {
  cmd_up
  has_local_cli || cmd_cli
  has_local_cli || die "the harbor command npm installed is not on your PATH. Add $(npm prefix -g)/bin to PATH, then run this again."
  say "connecting your coding agents$(git rev-parse --show-toplevel >/dev/null 2>&1 && printf ' and this repo (%s)' "$(basename "$(git rev-parse --show-toplevel)")")"
  harbor init --local
  say "opening Harbor in your browser"
  harbor open || say "could not open the browser. Run: harbor open"
  say "done. Start a session in your coding agent here: what it learns is saved in Harbor and recalled next time."
}

cmd_cli() {
  need_docker
  command -v npm >/dev/null 2>&1 || die "npm is not installed. Install Node 22.12 or newer, then run this again."
  local out
  out="$(mktemp -d)"
  # Built in Docker, so this needs no TypeScript here and never touches the
  # checkout's node_modules.
  say "building the harbor command from this checkout"
  docker build -q -f "$ROOT/docker/local/Dockerfile" --target cli --output "type=local,dest=$out" "$ROOT" >/dev/null
  ls "$out"/harborloop-*.tgz >/dev/null 2>&1 || die "the build made no package. Run it again without -q to see why: docker build -f docker/local/Dockerfile --target cli ."
  say "installing it with npm install -g (it replaces any harbor command npm installed before)"
  npm install -g "$out"/harborloop-*.tgz >/dev/null
  say "installed: $(command -v harbor || printf '%s/bin/harbor' "$(npm prefix -g)")"
}

cmd_down() {
  need_docker
  [ -f "$ENV_FILE" ] || die "Harbor was never started here (no $ENV_FILE)."
  compose down
  say "stopped. Your rules are kept; 'up' brings them back."
}

cmd_logs() {
  need_docker
  [ -f "$ENV_FILE" ] || die "Harbor was never started here (no $ENV_FILE)."
  compose logs -f --tail 200 harbor
}

cmd_status() {
  need_docker
  [ -f "$ENV_FILE" ] || { say "not installed (no $ENV_FILE)"; return 0; }
  compose ps
  if curl -fsS -m 3 "$APP_URL/v1/health/ready" >/dev/null 2>&1; then
    say "answering at $APP_URL"
  else
    say "not answering at $APP_URL"
  fi
}

case "${1:-setup}" in
  setup) cmd_setup ;;
  keys) cmd_keys ;;
  up) cmd_up; has_local_cli && say "next: harbor init --local   then: harbor open" || say "next: $SCRIPT   (sets up the rest)" ;;
  cli) cmd_cli ;;
  down) cmd_down ;;
  logs) cmd_logs ;;
  status) cmd_status ;;
  *)
    sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac

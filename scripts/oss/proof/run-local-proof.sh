#!/usr/bin/env bash
# The local edition's proof:
# the image built from this checkout boots with no keys and no internet, one
# person signs in, `harbor init --local` wires a coding agent, and a rule saved
# over MCP comes back for a question worded differently.
#
#   scripts/oss/proof/run-local-proof.sh            build the image, run, tear down
#   PROOF_SKIP_BUILD=1 scripts/oss/proof/...        use harbor-local:proof as built
#   PROOF_KEEP=1 scripts/oss/proof/...              leave it running afterwards
#
# It never touches the person's own Harbor:
#   - its own image tag (harbor-local:proof) and compose project (harbor-proof),
#     so their harbor-local:latest, containers and volumes are left alone;
#   - a scratch HOME and HARBOR_HOME for the CLI, which configures Claude Code
#     only, binds a scratch repo (a git folder with a made-up remote) and
#     imports no rules;
#   - shims for launchctl, systemctl and open first on PATH, which log and do
#     nothing, and `launchctl list` compared before and after: launchd ignores
#     HOME, so a daemon registered from a scratch HOME replaces the real one.
# It refuses to start while anything answers on port 4100 (the app's fixed
# port), which is where the person's own local Harbor would be.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
HERE="$ROOT/scripts/oss/proof"
WORK="${PROOF_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/harbor-proof.XXXXXX")}"
PROJECT=harbor-proof
IMAGE=harbor-local:proof
APP=http://localhost:4100
STATE="$WORK/state"
ENV_FILE="$STATE/harbor.env"
SCRATCH_HOME="$WORK/home"
CLI="$ROOT/packages/cli/dist/index.js"
BEARER="$WORK/bearer"
PASSED=0
FAILED=0

say() { printf '== %s\n' "$*"; }
pass() { PASSED=$((PASSED + 1)); printf 'PASS %s\n' "$*"; }
fail() { FAILED=$((FAILED + 1)); printf 'FAIL %s\n' "$*"; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi; }
die() { printf 'proof: %s\n' "$*" >&2; exit 2; }

random_hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

compose() {
  HARBOR_LOCAL_ENV_FILE="$ENV_FILE" docker compose -p "$PROJECT" --env-file "$ENV_FILE" \
    -f "$ROOT/docker/local/compose.yml" -f "$WORK/proof.compose.yml" "$@"
}

teardown() {
  if [ "${PROOF_KEEP:-}" = 1 ]; then
    say "left running (PROOF_KEEP=1): project $PROJECT, work folder $WORK"
    return
  fi
  compose down -v >/dev/null 2>&1 || true
  rm -rf "$WORK"
}

# ─── Before anything starts ─────────────────────────────────────────────────

docker info >/dev/null 2>&1 || die "Docker is not running."
[ -f "$CLI" ] || die "build the CLI first: (cd packages/cli && npm run build)"
if curl -s -m 2 -o /dev/null "$APP/v1/health" 2>/dev/null; then
  die "something already answers on $APP (your own local Harbor?). Stop it first; this proof needs the port."
fi
mkdir -p "$STATE" "$SCRATCH_HOME" "$WORK/bin" "$WORK/cwd"
chmod 700 "$WORK" "$STATE"
trap teardown EXIT

if [ "${PROOF_SKIP_BUILD:-}" != 1 ]; then
  say "building $IMAGE from this checkout (a few minutes)"
  docker build -q -f "$ROOT/docker/local/Dockerfile" -t "$IMAGE" "$ROOT" >/dev/null || die "the image did not build"
fi
docker image inspect "$IMAGE" >/dev/null 2>&1 || die "no $IMAGE image; run without PROOF_SKIP_BUILD"

# The same secrets `scripts/local/harbor-local.sh` writes, and no AI key.
umask 077
{
  db_password="$(random_hex 24)"
  echo "HARBOR_DB_PASSWORD=$db_password"
  echo "DATABASE_URL=postgresql://harbor:$db_password@postgres:5432/harbor"
  echo "HARBOR_INSTALL_SECRET=$(random_hex 32)"
  echo "JWT_SECRET=$(random_hex 32)"
  echo "CSRF_SECRET=$(random_hex 32)"
  echo "MCP_SECRET=$(random_hex 32)"
  echo "ENCRYPTION_KEY=$(random_hex 32)"
  echo "ENCRYPTION_SALT=$(head -c 32 /dev/urandom | base64 | tr -d '\n')"
  echo "OPENAI_API_KEY="
  echo "ANTHROPIC_API_KEY="
} > "$ENV_FILE"

# The proof's image, never a build, and no way out: names outside the compose
# network resolve against a DNS server that is not there.
cat > "$WORK/proof.compose.yml" <<'EOF'
services:
  harbor:
    image: harbor-local:proof
    pull_policy: never
    dns: [127.0.0.1]
EOF

# ─── 1. It boots, with no keys and no internet ──────────────────────────────

say "starting project $PROJECT"
compose up -d --no-build >/dev/null 2>&1 || { compose logs --tail 40 harbor; die "compose up failed"; }
ready=no
for _ in $(seq 1 90); do
  if curl -fsS -m 3 "$APP/v1/health/ready" >/dev/null 2>&1; then ready=yes; break; fi
  sleep 2
done
[ "$ready" = yes ] && pass "boots and answers /v1/health/ready" || { fail "boots"; compose logs --tail 60 harbor; exit 1; }

CONTAINER="$(compose ps -q harbor)"
check "no AI key in the running app" \
  docker exec "$CONTAINER" sh -c '[ -z "${OPENAI_API_KEY:-}" ] && [ -z "${ANTHROPIC_API_KEY:-}" ]'
check "the app cannot reach the internet" \
  docker exec "$CONTAINER" node -e "fetch('https://api.openai.com',{signal:AbortSignal.timeout(8000)}).then(()=>process.exit(1),()=>process.exit(0))"
check "the boot log names the local edition" sh -c "docker logs '$CONTAINER' 2>&1 | grep -q 'edition'"

# ─── 2. One person signs in ─────────────────────────────────────────────────

# Prints one field of a JSON reply, or nothing when the reply is not JSON. The
# reply is read into a variable first and passed as an argument: never piped
# from curl into node.
json_field() { node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String(j[process.argv[2]]??""))}catch{}' "$1" "$2"; }
# Prints the id of the first workspace in a /v1/workspaces reply.
first_workspace_id() { node -e 'try{const j=JSON.parse(process.argv[1]);const l=Array.isArray(j)?j:(j.data??j.workspaces??[]);process.stdout.write(l[0]?.id??"")}catch{}' "$1"; }

SECRET="$(env_value HARBOR_INSTALL_SECRET)"
TOKEN_REPLY="$(curl -s -X POST "$APP/v1/auth/local-token" -H 'content-type: application/json' -d "{\"secret\":\"$SECRET\"}")"
TOKEN="$(json_field "$TOKEN_REPLY" token)"
[ -n "$TOKEN" ] && pass "the install secret signs in" || fail "the install secret signs in"
WRONG="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$APP/v1/auth/local-token" -H 'content-type: application/json' -d '{"secret":"not-it"}')"
[ "$WRONG" = 401 ] && pass "a wrong secret is refused (401)" || fail "a wrong secret is refused (got $WRONG)"

api() { curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$APP/v1$1"; }
WS="$(first_workspace_id "$(curl -s -H "Authorization: Bearer $TOKEN" "$APP/v1/workspaces")")"
[ -n "$WS" ] && pass "the local workspace exists" || fail "the local workspace exists"

LINK="$(json_field "$(curl -s -X POST -H "Authorization: Bearer $TOKEN" "$APP/v1/auth/local-browser-link")" url)"
JAR="$WORK/cookies"
curl -s -o /dev/null -c "$JAR" "$LINK"
PAGE="$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" "$APP/start")"
[ "$PAGE" = 200 ] && pass "the browser link signs the web app in (/start 200)" || fail "the browser link signs the web app in (got $PAGE)"
AGAIN="$(curl -s -o /dev/null -w '%{http_code}' "$LINK")"
case "$AGAIN" in 2*) fail "a browser link works only once (got $AGAIN on reuse)" ;; *) pass "a browser link works only once" ;; esac

for path in /users/me "/workspaces/$WS/context/getting-started" "/workspaces/$WS/agent-settings" \
  "/workspaces/$WS/context/sources/tree" "/workspaces/$WS/context/repo-bindings" \
  "/workspaces/$WS/context/conventions" "/workspaces/$WS/context/guardrails"; do
  code="$(api "$path")"
  [ "$code" = 200 ] && pass "core GET ${path/$WS/:ws} 200" || fail "core GET ${path/$WS/:ws} (got $code)"
done
for path in "/workspaces/$WS/members" "/workspaces/$WS/integrations" "/billing/subscription"; do
  code="$(api "$path")"
  [ "$code" = 404 ] && pass "cloud route ${path/$WS/:ws} is not here (404)" || fail "cloud route ${path/$WS/:ws} (got $code)"
done

# ─── 3. harbor init --local wires a coding agent ────────────────────────────

for tool in launchctl systemctl open xdg-open; do
  printf '#!/bin/sh\necho "%s $*" >> "%s/shim.log"\nexit 0\n' "$tool" "$WORK" > "$WORK/bin/$tool"
  chmod +x "$WORK/bin/$tool"
done
launchd_before="$(/bin/launchctl list 2>/dev/null | grep -i harbor | sort)"
mkdir -p "$SCRATCH_HOME/.harbor"
printf '%s\n' "$SECRET" > "$SCRATCH_HOME/.harbor/install-secret"
# Where a person runs init: their repo. A made-up remote; nothing is pushed.
REPO_ORIGIN=https://github.com/example/harbor-proof-repo.git
git -C "$WORK/cwd" init -q && git -C "$WORK/cwd" remote add origin "$REPO_ORIGIN"

say "harbor init --local, in a scratch HOME"
(
  cd "$WORK/cwd" &&
    HOME="$SCRATCH_HOME" HARBOR_HOME="$SCRATCH_HOME/.harbor" PATH="$WORK/bin:$PATH" \
      node "$CLI" init --local --no-codex --no-cursor --no-copilot --no-import-rules
) > "$WORK/init.log" 2>&1
init_code=$?
[ "$init_code" = 0 ] && pass "harbor init --local exits 0" || { fail "harbor init --local (exit $init_code)"; tail -20 "$WORK/init.log"; }

launchd_after="$(/bin/launchctl list 2>/dev/null | grep -i harbor | sort)"
[ "$launchd_before" = "$launchd_after" ] && pass "launchd untouched" || fail "launchd changed: before [$launchd_before] after [$launchd_after]"
check "the hooks are in Claude Code's settings" grep -q 'harbor' "$SCRATCH_HOME/.claude/settings.json"
check "the CLI signed in to this app" sh -c "grep -rqs 'localhost:4100' '$SCRATCH_HOME/.harbor'"
BOUND="$(curl -s -H "Authorization: Bearer $TOKEN" "$APP/v1/workspaces/$WS/context/repo-bindings")"
case "$BOUND" in *harbor-proof-repo*) pass "init bound the repo it ran in" ;; *) fail "init bound the repo it ran in" ;; esac

# The MCP entry the CLI wrote is what the agent will use, so the proof uses it:
# the project's entry (with the repo's origin) when there is one, else the user's.
node -e '
  const fs = require("fs");
  const [home, out, cwd] = process.argv.slice(1);
  let j; try { j = JSON.parse(fs.readFileSync(home + "/.claude.json", "utf8")); } catch { process.exit(1); }
  const real = fs.realpathSync(cwd);
  const project = Object.entries(j.projects ?? {}).find(([dir]) => dir === cwd || dir === real)?.[1];
  for (const servers of [project?.mcpServers, j.mcpServers]) {
    for (const [name, s] of Object.entries(servers ?? {})) {
      const headers = Object.fromEntries(Object.entries(s.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      if (!/harbor/i.test(name) || !headers.authorization) continue;
      fs.writeFileSync(out, headers.authorization.replace(/^Bearer\s+/i, ""), { mode: 0o600 });
      fs.writeFileSync(out + ".url", s.url);
      fs.writeFileSync(out + ".origin", headers["x-harbor-origin"] ?? "");
      process.exit(0);
    }
  }
  process.exit(1);
' "$SCRATCH_HOME" "$BEARER" "$WORK/cwd"
if [ -s "$BEARER" ]; then
  pass "Claude Code has a Harbor MCP entry with a key"
  MCP_URL="$(cat "$BEARER.url")"
  export HARBOR_PROOF_ORIGIN="$(cat "$BEARER.origin")"
  [ -n "$HARBOR_PROOF_ORIGIN" ] && pass "the repo's MCP entry names its origin" || fail "the repo's MCP entry names its origin"
else
  fail "Claude Code has a Harbor MCP entry with a key (falling back to the sign-in token)"
  printf '%s' "$TOKEN" > "$BEARER"
  MCP_URL="$APP/mcp"
fi

# ─── 4. Save a rule, then find it by meaning ────────────────────────────────

mcp() { node "$HERE/mcp-call.mjs" "$MCP_URL" "$BEARER" "$@"; }
RULE='When you tag a release: run the changelog script first, because the release notes are generated from it.'
SAVED="$(mcp harbor_record_learning "{\"kind\":\"CONVENTION\",\"content\":\"$RULE\"}" 2>&1)"
[ $? = 0 ] && pass "harbor_record_learning saves a rule" || fail "harbor_record_learning: $SAVED"
case "$SAVED" in *"staged for review"*) fail "the rule went live, not to Review: $SAVED" ;; *) pass "the rule went live, not to Review" ;; esac

# Worded with none of the rule's distinctive words, so a keyword match cannot find it.
QUESTION='what do I have to do before shipping a new version to users?'
found=no
for _ in $(seq 1 30); do
  if mcp harbor_get_knowledge "{\"taskContext\":\"$QUESTION\"}" 2>/dev/null | grep -q 'changelog script'; then found=yes; break; fi
  sleep 2
done
[ "$found" = yes ] && pass "recall finds it for a reworded question" || fail "recall finds it for a reworded question"
check "an unrelated question does not pull it in" sh -c \
  "! node '$HERE/mcp-call.mjs' '$MCP_URL' '$BEARER' harbor_get_knowledge '{\"taskContext\":\"how should I name CSS classes for buttons?\"}' | grep -q 'changelog script'"
check "the rule is listed in the web app's conventions" sh -c \
  "curl -s -H 'Authorization: Bearer $TOKEN' '$APP/v1/workspaces/$WS/context/conventions' | grep -q 'changelog script'"

# ─── Result ─────────────────────────────────────────────────────────────────

[ -s "$WORK/shim.log" ] && { say "shims were called:"; cat "$WORK/shim.log"; }
printf 'RESULT %d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" = 0 ]

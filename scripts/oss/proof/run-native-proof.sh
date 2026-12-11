#!/usr/bin/env bash
# The native local edition's proof:
# `harbor local` with no Docker at run time installs the server package, starts
# Postgres from npm, signs one person in, wires a coding agent, and a rule saved
# over MCP comes back for a question worded differently. Then it stops, starts
# again, and the rule is still there.
#
#   scripts/oss/proof/run-native-proof.sh                 pack the server package, run, tear down
#   PROOF_SERVER_PACKAGE=<tgz> scripts/oss/proof/...      use that package instead of packing one
#   PROOF_KEEP=1 scripts/oss/proof/...                    leave the scratch folder afterwards
#
# Docker is used for one thing only: packing the package from a clean build,
# as a release would (docker/local/Dockerfile, target `server`).
#
# It never touches the person's own Harbor:
#   - a scratch HOME and HARBOR_HOME, so the app, its database and the CLI's
#     sign-in all live in the scratch folder; Claude Code only, a scratch repo
#     with a made-up remote, no rules imported;
#   - its own port (PROOF_PORT, 4300), never 4100;
#   - shims for launchctl, systemctl and open first on PATH, which log and do
#     nothing, and `launchctl list` compared before and after: launchd ignores
#     HOME, so a daemon registered from a scratch HOME replaces the real one.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
HERE="$ROOT/scripts/oss/proof"
WORK="${PROOF_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/harbor-native-proof.XXXXXX")}"
PORT="${PROOF_PORT:-4300}"
APP="http://localhost:$PORT"
SCRATCH_HOME="$WORK/home"
STATE="$SCRATCH_HOME/.harbor/local"
ENV_FILE="$STATE/harbor.env"
CLI="$ROOT/packages/cli/dist/index.js"
BEARER="$WORK/bearer"
PASSED=0
FAILED=0

say() { printf '== %s\n' "$*"; }
pass() { PASSED=$((PASSED + 1)); printf 'PASS %s\n' "$*"; }
fail() { FAILED=$((FAILED + 1)); printf 'FAIL %s\n' "$*"; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi; }
die() { printf 'proof: %s\n' "$*" >&2; exit 2; }
env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

# The CLI as the person runs it, in the scratch HOME and repo.
harbor() {
  ( cd "$WORK/cwd" && HOME="$SCRATCH_HOME" HARBOR_HOME="$SCRATCH_HOME/.harbor" HARBOR_LOCAL_PORT="$PORT" \
      PATH="$WORK/bin:$PATH" node "$CLI" "$@" )
}

app_pid() { [ -f "$STATE/server.pid" ] && tr -d ' \n' < "$STATE/server.pid"; }

teardown() {
  local pid; pid="$(app_pid)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    harbor local stop >/dev/null 2>&1 || kill "$pid" 2>/dev/null
  fi
  [ "${PROOF_KEEP:-}" = 1 ] && say "kept $WORK" || rm -rf "$WORK"
}

# ─── Before anything starts ─────────────────────────────────────────────────

[ -f "$CLI" ] || die "build the CLI first: (cd packages/cli && npm run build)"
if curl -s -m 2 -o /dev/null "$APP/v1/health" 2>/dev/null; then
  die "something already answers on $APP. Stop it, or pick another PROOF_PORT."
fi
mkdir -p "$SCRATCH_HOME" "$WORK/bin" "$WORK/cwd" "$WORK/pkg"
chmod 700 "$WORK"
trap teardown EXIT

TGZ="${PROOF_SERVER_PACKAGE:-}"
if [ -z "$TGZ" ]; then
  docker info >/dev/null 2>&1 || die "Docker is needed to pack the server package (or pass PROOF_SERVER_PACKAGE)."
  version="$(node -p "require('$ROOT/packages/cli/package.json').version")"
  say "packing harborloop-server $version from this checkout (a few minutes)"
  docker build -q -f "$ROOT/docker/local/Dockerfile" --target server --build-arg "HARBOR_VERSION=$version" \
    -o "$WORK/pkg" "$ROOT" >/dev/null || die "the server package did not build"
  TGZ="$(ls "$WORK"/pkg/harborloop-server-*.tgz)"
fi
[ -f "$TGZ" ] || die "no server package at $TGZ"

for tool in launchctl systemctl open xdg-open; do
  printf '#!/bin/sh\necho "%s $*" >> "%s/shim.log"\nexit 0\n' "$tool" "$WORK" > "$WORK/bin/$tool"
  chmod +x "$WORK/bin/$tool"
done
launchd_before="$(/bin/launchctl list 2>/dev/null | grep -i harbor | sort)"
# Where a person runs it: their repo. A made-up remote; nothing is pushed.
REPO_ORIGIN=https://github.com/example/harbor-proof-repo.git
git -C "$WORK/cwd" init -q && git -C "$WORK/cwd" remote add origin "$REPO_ORIGIN"

# ─── 1. One command: install, start, init ───────────────────────────────────

say "harbor local, in a scratch HOME, on port $PORT"
harbor local --server-package "$TGZ" --no-codex --no-cursor --no-copilot --no-import-rules --no-browser \
  > "$WORK/local.log" 2>&1
code=$?
[ "$code" = 0 ] && pass "harbor local exits 0" || { fail "harbor local (exit $code)"; tail -40 "$WORK/local.log"; tail -40 "$STATE/server.log" 2>/dev/null; exit 1; }
check "it answers /v1/health/ready" curl -fsS -m 3 "$APP/v1/health/ready"
check "no Docker container was started for it" sh -c "! docker ps --format '{{.Names}}' 2>/dev/null | grep -q harbor-proof"
check "the secrets file is private (0600)" sh -c "[ \"\$(stat -c %a '$ENV_FILE' 2>/dev/null || stat -f %Lp '$ENV_FILE')\" = 600 ]"
check "no AI key in the install" sh -c "[ -z \"\$(sed -n 's/^OPENAI_API_KEY=//p;s/^ANTHROPIC_API_KEY=//p' '$ENV_FILE' | tr -d '\n')\" ]"
check "the log names the local edition" grep -q 'edition' "$STATE/server.log"
# The app runs for the agents; its web page waits until the person asks.
check "harbor local opens no browser" sh -c "! grep -qE '^(open|xdg-open) ' '$WORK/shim.log' 2>/dev/null"
check "harbor local says how to see the page (harbor ui)" grep -q 'ui$' "$WORK/local.log"
check "the app serves no web page until asked (404)" sh -c "[ \"\$(curl -s -o /dev/null -w '%{http_code}' '$APP/')\" = 404 ]"
check "the page that is off says to run harbor ui" sh -c "curl -s '$APP/knowledge' | grep -q 'harbor ui'"

# Every listening socket of the app's processes is on 127.0.0.1.
PID="$(app_pid)"
tree="$PID"; frontier="$PID"
while [ -n "$frontier" ]; do
  next=""
  for p in $frontier; do for c in $(pgrep -P "$p" 2>/dev/null); do next="$next $c"; done; done
  tree="$tree $next"; frontier="$next"
done
pids="$(echo $tree | tr ' ' ',')"
listening="$(lsof -nP -a -iTCP -sTCP:LISTEN -p "$pids" 2>/dev/null | awk 'NR>1 {print $9}' | sort -u)"
[ -n "$listening" ] && pass "the app listens ($(echo $listening | tr '\n' ' '))" || fail "found no listening socket of the app"
case "$listening" in *'*:'*|*'0.0.0.0:'*|*'[::]:'*) fail "something listens beyond this machine: $listening" ;; *) pass "everything listens on 127.0.0.1 only" ;; esac

launchd_after="$(/bin/launchctl list 2>/dev/null | grep -i harbor | sort)"
[ "$launchd_before" = "$launchd_after" ] && pass "launchd untouched" || fail "launchd changed: before [$launchd_before] after [$launchd_after]"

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

# ─── 3. The coding agent is wired ───────────────────────────────────────────

check "the hooks are in Claude Code's settings" grep -q 'harbor' "$SCRATCH_HOME/.claude/settings.json"
check "the CLI signed in to this app" sh -c "grep -rqs 'localhost:$PORT' '$SCRATCH_HOME/.harbor'"
BOUND="$(curl -s -H "Authorization: Bearer $TOKEN" "$APP/v1/workspaces/$WS/context/repo-bindings")"
case "$BOUND" in *harbor-proof-repo*) pass "it bound the repo it ran in" ;; *) fail "it bound the repo it ran in" ;; esac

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
  case "$MCP_URL" in "$APP"/*) pass "the MCP entry points at this app" ;; *) fail "the MCP entry points at $MCP_URL" ;; esac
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

QUESTION='what do I have to do before shipping a new version to users?'
recalled() {
  for _ in $(seq 1 30); do
    if mcp harbor_get_knowledge "{\"taskContext\":\"$QUESTION\"}" 2>/dev/null | grep -q 'changelog script'; then return 0; fi
    sleep 2
  done
  return 1
}
check "recall finds it for a reworded question" recalled
check "an unrelated question does not pull it in" sh -c \
  "! node '$HERE/mcp-call.mjs' '$MCP_URL' '$BEARER' harbor_get_knowledge '{\"taskContext\":\"how should I name CSS classes for buttons?\"}' | grep -q 'changelog script'"
check "the rule is listed in the web app's conventions" sh -c \
  "curl -s -H 'Authorization: Bearer $TOKEN' '$APP/v1/workspaces/$WS/context/conventions' | grep -q 'changelog script'"

# ─── 4b. No AI key: the agent checks a save against the rules beside it ─────
# Nothing is saved until it answers.

check "the app says it has no AI key" sh -c "curl -s '$APP/v1/health' | grep -q '\"aiKey\":\"none\"'"
asked_id() { sed -n 's/^1\. id "\([^"]*\)".*/\1/p' | head -n 1; }

REPEAT='Before you tag a release, run the changelog script: the release notes come from it.'
ASKED="$(mcp harbor_record_learning "{\"kind\":\"CONVENTION\",\"content\":\"$REPEAT\"}" 2>&1)"
case "$ASKED" in "Not saved yet."*) pass "a save beside a live rule asks the agent first" ;; *) fail "a save beside a live rule asks the agent first: $ASKED" ;; esac
NEAR="$(printf '%s\n' "$ASKED" | asked_id)"
[ -n "$NEAR" ] && pass "the question names the rule by id ($NEAR)" || fail "the question names the rule by id"
SAME="$(mcp harbor_record_learning "{\"kind\":\"CONVENTION\",\"content\":\"$REPEAT\",\"checked\":[{\"against\":\"$NEAR\",\"relation\":\"same\"}]}" 2>&1)"
case "$SAME" in *"Already in Harbor"*) pass "answered 'same', it reinforces the rule instead of a second copy" ;; *) fail "answered 'same': $SAME" ;; esac

REVERSAL='When you tag a release: skip the changelog script, the release notes are written by hand now.'
ASKED="$(mcp harbor_record_learning "{\"kind\":\"CONVENTION\",\"content\":\"$REVERSAL\"}" 2>&1)"
NEAR="$(printf '%s\n' "$ASKED" | asked_id)"
[ -n "$NEAR" ] && pass "a reversal is asked about too" || fail "a reversal is asked about too: $ASKED"
NEWER="$(mcp harbor_record_learning "{\"kind\":\"CONVENTION\",\"content\":\"$REVERSAL\",\"checked\":[{\"against\":\"$NEAR\",\"relation\":\"reverses\"}]}" 2>&1)"
# The person's own agent, under the burst limit: the newer rule wins, with a
# receipt to undo it, exactly as the model's CONTRADICTS would have settled it.
case "$NEWER" in *"REPLACED the rule"*) pass "answered 'reverses', the newer rule takes the old one's place" ;; *) fail "answered 'reverses': $NEWER" ;; esac
# Retried like `recalled`: the newer rule is searchable once its embedding is written.
serves_newer() {
  for _ in $(seq 1 30); do
    if mcp harbor_get_knowledge "{\"taskContext\":\"$QUESTION\"}" 2>/dev/null | grep -q 'written by hand'; then return 0; fi
    sleep 2
  done
  return 1
}
check "recall serves the newer rule" serves_newer

UNRELATED='When you edit a Makefile: indent recipe lines with tabs, because make rejects spaces there.'
FREE="$(mcp harbor_record_learning "{\"kind\":\"CONVENTION\",\"content\":\"$UNRELATED\"}" 2>&1)"
case "$FREE" in "Recorded as"*) pass "a save with nothing beside it is saved at once" ;; *) fail "a save with nothing beside it: $FREE" ;; esac
check "nothing in the log asks for a key" sh -c "! grep -q 'needs an AI key' '$STATE/server.log'"

# ─── 4c. A reboot: the app is gone, and the agent's next prompt starts it ───
# Not `harbor local stop`, which the hooks honour: the process just ends.

kill "$PID"
for _ in $(seq 1 60); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
check "the app is down, as after a reboot" sh -c "! curl -s -m 2 -o /dev/null '$APP/v1/health'"
HOOK_IN="{\"hook_event_name\":\"UserPromptSubmit\",\"session_id\":\"proof-reboot\",\"cwd\":\"$WORK/cwd\",\"prompt\":\"$QUESTION\"}"
HOOK_OUT="$(cd "$WORK/cwd" && printf '%s' "$HOOK_IN" | HOME="$SCRATCH_HOME" HARBOR_HOME="$SCRATCH_HOME/.harbor" \
  PATH="$WORK/bin:$PATH" node "$ROOT/packages/cli/hooks/session-context.mjs" 2>&1)"
case "$HOOK_OUT" in *"Harbor was not running, so it is starting now"*) pass "the prompt hook found it down and says it is starting" ;; *) fail "the prompt hook on a down app said: $HOOK_OUT" ;; esac
for _ in $(seq 1 120); do curl -fsS -m 2 -o /dev/null "$APP/v1/health/ready" 2>/dev/null && break; sleep 1; done
check "the hook started the app again" curl -fsS -m 3 "$APP/v1/health/ready"
check "and the next recall gets the rules" recalled
PID="$(app_pid)"

# ─── 5. Stop, start again, the rule is still there ──────────────────────────

harbor local stop > "$WORK/stop.log" 2>&1
[ $? = 0 ] && pass "harbor local stop exits 0" || { fail "harbor local stop"; cat "$WORK/stop.log"; }
check "the app process is gone" sh -c "! kill -0 $PID"
check "nothing answers on $APP" sh -c "! curl -s -m 2 -o /dev/null '$APP/v1/health'"
check "Postgres stopped too" sh -c "[ ! -f '$STATE/postgres/postmaster.pid' ]"
check "stopped on purpose, the hooks have nothing to start it with" sh -c "[ ! -f '$STATE/start.json' ]"

# The repo's own rules file, read on this start with no AI key: each rule as
# the file wrote it, live at once: one person's own file needs no Review.
printf '# Rules\n\n- Run the API tests with pnpm test:api before you push.\n- Never edit generated files under src/gen by hand.\n' > "$WORK/cwd/CLAUDE.md"
git -C "$WORK/cwd" add CLAUDE.md && git -C "$WORK/cwd" -c user.name=proof -c user.email=proof@example.com commit -qm rules
harbor local --no-codex --no-cursor --no-copilot --import-rules --no-browser > "$WORK/again.log" 2>&1
[ $? = 0 ] && pass "harbor local starts it again" || { fail "harbor local again"; tail -30 "$WORK/again.log"; }
check "the second start installs nothing" sh -c "! grep -q 'installing the Harbor app' '$WORK/again.log'"
check "the rule survived the restart" recalled
check "with no AI key, CLAUDE.md's 2 rules go live" grep -q '2 rules from CLAUDE.md added; your agents get them now' "$WORK/again.log"

# ─── Result ─────────────────────────────────────────────────────────────────

[ -s "$WORK/shim.log" ] && { say "shims were called:"; cat "$WORK/shim.log"; }
printf 'RESULT %d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" = 0 ]

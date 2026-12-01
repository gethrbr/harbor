#!/usr/bin/env bash
# The local edition's guardrails and MCP tools, tried the way a person meets them:
# `harbor local` on a scratch install, a guardrail made in the app, and the
# installed PreToolUse hook asked about real tool calls (a command, a file write,
# an MCP call). Then each MCP tool is called once, as an agent calls it.
#
#   scripts/oss/proof/run-guard-mcp-proof.sh                  pack the server package, run, tear down
#   PROOF_SERVER_PACKAGE=<tgz> scripts/oss/proof/...          use that package instead of packing one
#   PROOF_CLI=<path to cli dist/index.js>                     the CLI to run (default: this checkout's)
#   PROOF_KEEP=1                                              leave the scratch folder afterwards
#
# Same isolation as run-native-proof.sh: a scratch HOME and HARBOR_HOME, its own
# port (PROOF_PORT, 4300, never 4100), shims for launchctl, systemctl and open, and
# `launchctl list` compared before and after.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
HERE="$ROOT/scripts/oss/proof"
WORK="${PROOF_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/harbor-guard-proof.XXXXXX")}"
PORT="${PROOF_PORT:-4300}"
APP="http://localhost:$PORT"
SCRATCH_HOME="$WORK/home"
HHOME="$SCRATCH_HOME/.harbor"
STATE="$HHOME/local"
ENV_FILE="$STATE/harbor.env"
CLI="${PROOF_CLI:-$ROOT/packages/cli/dist/index.js}"
BEARER="$WORK/bearer"
PASSED=0
FAILED=0

say() { printf '== %s\n' "$*"; }
pass() { PASSED=$((PASSED + 1)); printf 'PASS %s\n' "$*"; }
fail() { FAILED=$((FAILED + 1)); printf 'FAIL %s\n' "$*"; }
die() { printf 'proof: %s\n' "$*" >&2; exit 2; }
env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=new Function("j","return "+process.argv[1])(JSON.parse(s));process.stdout.write(v==null?"":String(v))}catch{}})' "$1"; }

# Every agent's config folder inside the scratch HOME, named outright: Codex, Copilot and
# the XDG folder each read an env var first, and one left set would point at the real one.
export CODEX_HOME="$SCRATCH_HOME/.codex" COPILOT_HOME="$SCRATCH_HOME/.copilot" XDG_CONFIG_HOME="$SCRATCH_HOME/.config"
unset CLAUDE_CONFIG_DIR

harbor() {
  ( cd "$WORK/cwd" && HOME="$SCRATCH_HOME" HARBOR_HOME="$HHOME" HARBOR_LOCAL_PORT="$PORT" \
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

# ─── Setup: the same install as run-native-proof.sh ─────────────────────────

[ -f "$CLI" ] || die "no CLI at $CLI: build it first (cd packages/cli && npm run build)"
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
REPO_ORIGIN=https://github.com/example/harbor-guard-proof.git
git -C "$WORK/cwd" init -q && git -C "$WORK/cwd" remote add origin "$REPO_ORIGIN"

say "harbor local, in a scratch HOME, on port $PORT"
# PROOF_HOSTS=1 wires Codex, Cursor and Copilot too (section H): it needs their CLIs installed.
if [ "${PROOF_HOSTS:-}" = 1 ]; then HOST_FLAGS=(--codex --cursor --copilot); else HOST_FLAGS=(--no-codex --no-cursor --no-copilot); fi
harbor local --server-package "$TGZ" "${HOST_FLAGS[@]}" --no-import-rules --no-browser \
  > "$WORK/local.log" 2>&1 || { tail -40 "$WORK/local.log"; tail -40 "$STATE/server.log" 2>/dev/null; die "harbor local failed"; }
curl -fsS -m 3 -o /dev/null "$APP/v1/health/ready" || die "the app is not ready"

SECRET="$(env_value HARBOR_INSTALL_SECRET)"
TOKEN="$(curl -s -X POST "$APP/v1/auth/local-token" -H 'content-type: application/json' \
  -d "{\"secret\":\"$SECRET\"}" | json 'j.token')"
[ -n "$TOKEN" ] || die "the install secret did not sign in"
WS="$(curl -s -H "Authorization: Bearer $TOKEN" "$APP/v1/workspaces" | json '(Array.isArray(j)?j:(j.data??j.workspaces??[]))[0]?.id')"
[ -n "$WS" ] || die "no local workspace"
G="$APP/v1/workspaces/$WS/context/guardrails"

# The bearer Claude Code was given, from its MCP entry.
node -e '
  const fs = require("fs");
  const [home, out, cwd] = process.argv.slice(1);
  const j = JSON.parse(fs.readFileSync(home + "/.claude.json", "utf8"));
  const real = fs.realpathSync(cwd);
  const project = Object.entries(j.projects ?? {}).find(([dir]) => dir === cwd || dir === real)?.[1];
  for (const servers of [project?.mcpServers, j.mcpServers]) {
    for (const [name, s] of Object.entries(servers ?? {})) {
      const h = Object.fromEntries(Object.entries(s.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      if (!/harbor/i.test(name) || !h.authorization) continue;
      fs.writeFileSync(out, h.authorization.replace(/^Bearer\s+/i, ""), { mode: 0o600 });
      fs.writeFileSync(out + ".url", s.url);
      fs.writeFileSync(out + ".origin", h["x-harbor-origin"] ?? "");
      process.exit(0);
    }
  }
  process.exit(1);
' "$SCRATCH_HOME" "$BEARER" "$WORK/cwd" || die "Claude Code has no Harbor MCP entry"
MCP_URL="$(cat "$BEARER.url")"
export HARBOR_PROOF_ORIGIN="$(cat "$BEARER.origin")"
mcp() { node "$HERE/mcp-call.mjs" "$MCP_URL" "$BEARER" "$@"; }

# ─── The hook, as Claude Code runs it ───────────────────────────────────────

TOOL_HOOK="$HHOME/bin/session-toolcontext.mjs"
[ -f "$TOOL_HOOK" ] && pass "the PreToolUse hook is installed" || die "no hook at $TOOL_HOOK"

# One PreToolUse event; prints the hook's stdout (empty means the call goes on).
pre_tool() {
  local tool="$1" input="$2"
  printf '{"session_id":"guard-proof","cwd":"%s","hook_event_name":"PreToolUse","tool_name":"%s","tool_input":%s}' \
    "$WORK/cwd" "$tool" "$input" \
  | ( cd "$WORK/cwd" && HOME="$SCRATCH_HOME" HARBOR_HOME="$HHOME" PATH="$WORK/bin:$PATH" node "$TOOL_HOOK" 2>>"$WORK/hook.err" )
}
decision() { json 'j.hookSpecificOutput?.permissionDecision ?? j.permissionDecision ?? j.permission ?? j.decision ?? ""'; }
reason() { json 'j.hookSpecificOutput?.permissionDecisionReason ?? j.reason ?? j.systemMessage ?? ""'; }

# The hook refreshes its rules in the background at most every 30 s, from a
# tool call; the call in hand is judged by the rules already on disk. A step
# that needs the newest set clears the stamp (as 30 s passing would), makes one
# call to start the refresh, and waits for the file to name the rule.
refresh_until() {
  local want="$1"
  for _ in $(seq 1 20); do
    rm -f "$HHOME/guardrails-refreshed-at"
    pre_tool Bash '{"command":"ls"}' >/dev/null
    sleep 1
    if node -e '
      const fs = require("fs"); const [file, want] = process.argv.slice(1);
      try { process.exit(new Function("j", "return " + want)(JSON.parse(fs.readFileSync(file, "utf8"))) ? 0 : 1); } catch { process.exit(1); }
    ' "$HHOME/guardrails.synced.json" "$want"; then return 0; fi
  done
  return 1
}
rule_mode() { printf 'JSON.stringify(j).includes(%s) && (j.rules ?? []).concat(Object.values(j.spaceRules ?? {}).flat()).some(r => r.guardrailId === %s && r.mode === %s)' "'$1'" "'$1'" "'$2'"; }
rule_gone() { printf '!JSON.stringify(j).includes(%s)' "'$1'"; }

new_rule() {  # title, matcher json; prints the id
  curl -s -X POST "$G" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
    -d "{\"title\":\"$1\",\"matcher\":$2,\"origin\":\"AUTHORED\"}" | tee -a "$WORK/created.log" | json 'j.id ?? j.data?.id ?? j.guardrail?.id'
}

# ─── G. Guardrails ──────────────────────────────────────────────────────────

say "guardrails"
for path in "" /library /suggestions /stats /fires /sync; do
  code="$(curl -s -o "$WORK/g.out" -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$G$path")"
  [ "$code" = 200 ] && pass "GET guardrails$path 200" || fail "GET guardrails$path (got $code: $(head -c 200 "$WORK/g.out"))"
done

# With no AI key the drafters skip; they must say so, not fail with a 500.
code="$(curl -s -o "$WORK/draft.out" -w '%{http_code}' -X POST "$G/draft-intent" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"intent":"never run terraform destroy against any workspace"}')"
case "$code" in 5*) fail "draft-intent with no AI key is a $code: $(head -c 200 "$WORK/draft.out")" ;; *) pass "draft-intent with no AI key answers $code, not a 5xx ($(head -c 120 "$WORK/draft.out"))" ;; esac

CMD_ID="$(new_rule 'Never run terraform destroy' '{"id":"proof-terraform-destroy","program":"terraform","argv":["destroy"]}')"
[ -n "$CMD_ID" ] && pass "a command guardrail is made in the app ($CMD_ID)" || { fail "a command guardrail is made: $(tail -c 300 "$WORK/created.log")"; }
FILE_ID="$(new_rule 'Never write under secrets/' '{"id":"proof-secrets-write","tool":"Write","pathGlob":["secrets/**"]}')"
[ -n "$FILE_ID" ] && pass "a file guardrail is made ($FILE_ID)" || fail "a file guardrail is made: $(tail -c 300 "$WORK/created.log")"
MCP_ID="$(new_rule 'Never delete a repo over MCP' '{"id":"proof-mcp-delete-repo","mcpTool":"delete_repository"}')"
[ -n "$MCP_ID" ] && pass "an MCP guardrail is made ($MCP_ID)" || fail "an MCP guardrail is made: $(tail -c 300 "$WORK/created.log")"

LIST="$(harbor guardrails 2>&1)"
case "$LIST" in *terraform*) pass "harbor guardrails lists the new rule" ;; *) fail "harbor guardrails: $LIST" ;; esac

# A new rule starts in observe: the call goes on.
refresh_until "$(rule_mode "$CMD_ID" observe)" && pass "the hook pulled the new rule, in observe" || fail "the hook pulled the new rule (synced: $(head -c 400 "$HHOME/guardrails.synced.json" 2>/dev/null))"
OUT="$(pre_tool Bash '{"command":"terraform destroy -auto-approve"}')"
[ "$(printf '%s' "$OUT" | decision)" != deny ] && pass "observe: terraform destroy goes on" || fail "observe refused: $OUT"

# Block, through the CLI as the person does it.
for id in "$CMD_ID" "$FILE_ID" "$MCP_ID"; do
  harbor guardrails mode "$id" block --yes > "$WORK/mode.log" 2>&1 || fail "harbor guardrails mode $id block: $(cat "$WORK/mode.log")"
done
refresh_until "$(rule_mode "$MCP_ID" block) && JSON.stringify(j).includes('$CMD_ID')" && pass "the hook pulled the block" || fail "the hook pulled the block (synced: $(head -c 400 "$HHOME/guardrails.synced.json"))"

OUT="$(pre_tool Bash '{"command":"terraform destroy -auto-approve"}')"
[ "$(printf '%s' "$OUT" | decision)" = deny ] && pass "block: terraform destroy is refused" || fail "block: terraform destroy went on: $OUT"
case "$(printf '%s' "$OUT" | reason)" in *terraform*|*Terraform*) pass "the refusal names the rule" ;; *) fail "the refusal says: $(printf '%s' "$OUT" | reason)" ;; esac
# The six-character code a person gives `harbor allow-once`, as the refusal prints it.
REFUSAL_CODE="$(printf '%s' "$OUT" | reason | sed -n 's/.*allow-once[^A-Za-z0-9]*\([A-Za-z0-9-]\{6,7\}\).*/\1/p' | head -n 1)"
[ -n "$REFUSAL_CODE" ] && pass "the refusal gives a person a code ($REFUSAL_CODE)" || fail "the refusal has no allow-once code: $(printf '%s' "$OUT" | reason)"
OUT="$(pre_tool Bash '{"command":"cd infra && terraform destroy"}')"
[ "$(printf '%s' "$OUT" | decision)" = deny ] && pass "block: also behind a cd" || fail "block: behind a cd it went on: $OUT"
OUT="$(pre_tool Bash '{"command":"terraform plan"}')"
[ -z "$(printf '%s' "$OUT" | decision)" ] && pass "a near miss (terraform plan) goes on" || fail "terraform plan was stopped: $OUT"

OUT="$(pre_tool Write "{\"file_path\":\"$WORK/cwd/secrets/prod.env\",\"content\":\"x\"}")"
[ "$(printf '%s' "$OUT" | decision)" = deny ] && pass "block: a Write under secrets/ is refused" || fail "a Write under secrets/ went on: $OUT"
OUT="$(pre_tool Write "{\"file_path\":\"$WORK/cwd/src/app.ts\",\"content\":\"x\"}")"
[ -z "$(printf '%s' "$OUT" | decision)" ] && pass "a Write elsewhere goes on" || fail "a Write to src/ was stopped: $OUT"

OUT="$(pre_tool mcp__github__delete_repository '{"owner":"example","repo":"x"}')"
[ "$(printf '%s' "$OUT" | decision)" = deny ] && pass "block: the MCP delete_repository call is refused" || fail "the MCP call went on: $OUT"
OUT="$(pre_tool mcp__github__get_repository '{"owner":"example","repo":"x"}')"
[ -z "$(printf '%s' "$OUT" | decision)" ] && pass "another MCP tool goes on" || fail "get_repository was stopped: $OUT"

# Allow-once: the person's word lets exactly one call through.
harbor allow-once "$REFUSAL_CODE" --because "proof: a planned teardown" > "$WORK/allow.log" 2>&1
code=$?
[ "$code" = 0 ] && pass "harbor allow-once exits 0" || fail "harbor allow-once (exit $code): $(cat "$WORK/allow.log")"
OUT="$(pre_tool Bash '{"command":"terraform destroy -auto-approve"}')"
[ "$(printf '%s' "$OUT" | decision)" != deny ] && pass "allow-once: the next call goes on" || fail "allow-once: still refused: $OUT ($(cat "$WORK/allow.log"))"
OUT="$(pre_tool Bash '{"command":"terraform destroy -auto-approve"}')"
[ "$(printf '%s' "$OUT" | decision)" = deny ] && pass "allow-once: only once" || fail "allow-once let a second call through: $OUT"

# The agent cannot switch the guard off itself.
OUT="$(pre_tool Bash '{"command":"harbor allow-once '"$REFUSAL_CODE"' --because ok"}')"
[ "$(printf '%s' "$OUT" | decision)" = deny ] && pass "the agent cannot run harbor allow-once" || fail "the agent ran allow-once: $OUT"
OUT="$(pre_tool Bash "{\"command\":\"rm $HHOME/guardrails.synced.json\"}")"
[ "$(printf '%s' "$OUT" | decision)" = deny ] && pass "the agent cannot delete the synced rules" || fail "the agent could delete the rules: $OUT"

# Hold: a person decides. Claude Code gets its own permission prompt.
harbor guardrails mode "$CMD_ID" hold --yes > "$WORK/mode.log" 2>&1 || fail "mode hold: $(cat "$WORK/mode.log")"
refresh_until "$(rule_mode "$CMD_ID" hold)" && pass "the hook pulled the hold" || fail "the hook pulled the hold (synced: $(head -c 400 "$HHOME/guardrails.synced.json"))"
OUT="$(pre_tool Bash '{"command":"terraform destroy"}')"
case "$(printf '%s' "$OUT" | decision)" in ask|deny) pass "hold: the call waits for a person ($(printf '%s' "$OUT" | decision))" ;; *) fail "hold let it go on: $OUT" ;; esac

# The fires reach the app at the end of the turn: the Stop hook carries the queue.
end_turn() {
  printf '{"session_id":"guard-proof","cwd":"%s","hook_event_name":"Stop","transcript_path":"%s/transcript.jsonl","stop_hook_active":false}' \
    "$WORK/cwd" "$WORK" \
  | ( cd "$WORK/cwd" && HOME="$SCRATCH_HOME" HARBOR_HOME="$HHOME" PATH="$WORK/bin:$PATH" node "$HHOME/bin/session-capture.mjs" >/dev/null 2>>"$WORK/hook.err" )
}
: > "$WORK/transcript.jsonl"
fires_seen() {
  for _ in $(seq 1 10); do
    end_turn
    curl -s -H "Authorization: Bearer $TOKEN" "$G/fires" | grep -q 'proof-terraform-destroy' && return 0
    sleep 2
  done
  return 1
}
fires_seen && pass "the app counts the rule's catches" || fail "the app has no fire for the rule ($(curl -s -H "Authorization: Bearer $TOKEN" "$G/fires" | head -c 300))"

# Delete: the machine refuses less on the next refresh.
harbor guardrails rm "$CMD_ID" --yes > "$WORK/rm.log" 2>&1 || fail "harbor guardrails rm: $(cat "$WORK/rm.log")"
refresh_until "$(rule_gone "$CMD_ID")" && pass "a deleted rule leaves the machine" || fail "the deleted rule is still synced"
OUT="$(pre_tool Bash '{"command":"terraform destroy"}')"
[ "$(printf '%s' "$OUT" | decision)" != deny ] && pass "after delete, terraform destroy goes on" || fail "after delete it is still refused: $OUT"

# ─── H. Codex, Cursor and Copilot (PROOF_HOSTS=1) ───────────────────────────
# Each host's own config, as `harbor local` wrote it in the scratch HOME, and the PreToolUse
# command taken from it, run with that host's payload shape. Nothing runs the hosts themselves.

if [ "${PROOF_HOSTS:-}" = 1 ]; then
  say "Codex, Cursor and Copilot"
  HOST_ID="$(new_rule 'Never run terraform destroy (hosts)' '{"id":"proof-host-destroy","program":"terraform","argv":["destroy"]}')"
  harbor guardrails mode "$HOST_ID" block --yes > "$WORK/mode.log" 2>&1 || fail "mode block for hosts: $(cat "$WORK/mode.log")"
  refresh_until "$(rule_mode "$HOST_ID" block)" && pass "hosts: the block rule is on the machine" || fail "hosts: the block rule did not sync"

  # The first command in a host config file that runs the PreToolUse hook.
  host_command() {
    node -e '
      const fs = require("fs");
      const [file, want] = process.argv.slice(1);
      let j; try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(1); }
      const found = [];
      const walk = (v, key) => {
        if (typeof v === "string" && /session-toolcontext/.test(v) && (want === "" || new RegExp(want, "i").test(key))) found.push(v);
        else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
        else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, /pretool/i.test(k) ? k : key);
      };
      walk(j, "");
      if (found.length === 0) process.exit(1);
      process.stdout.write(found[0]);
    ' "$1" "${2:-}"
  }
  # Runs a host's hook command with a payload, as the host does: through a shell, in the repo.
  run_host() {
    printf '%s' "$2" | ( cd "$WORK/cwd" && HOME="$SCRATCH_HOME" HARBOR_HOME="$HHOME" PATH="$WORK/bin:$PATH" sh -c "$1" 2>>"$WORK/hook.err" )
  }
  has_mcp() { grep -rqs "localhost:$PORT" "$@"; }

  # Codex: Claude's wire, verbatim (codex 0.155.1).
  CODEX_HOOKS="$(ls "$CODEX_HOME"/hooks.json 2>/dev/null)"
  CMD="$( [ -n "$CODEX_HOOKS" ] && host_command "$CODEX_HOOKS" pretool )"
  [ -n "$CMD" ] && pass "codex: the PreToolUse hook is in its hooks.json" || fail "codex: no PreToolUse hook ($(ls "$CODEX_HOME" 2>&1 | tr '\n' ' '))"
  has_mcp "$CODEX_HOME/config.toml" && pass "codex: its config has the Harbor MCP server" || fail "codex: no MCP entry in config.toml"
  if [ -n "$CMD" ]; then
    OUT="$(run_host "$CMD" "{\"session_id\":\"cx\",\"turn_id\":\"t1\",\"cwd\":\"$WORK/cwd\",\"hook_event_name\":\"PreToolUse\",\"model\":\"gpt\",\"permission_mode\":\"default\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"terraform destroy\"},\"tool_use_id\":\"u1\"}")"
    [ "$(printf '%s' "$OUT" | decision)" = deny ] && pass "codex: terraform destroy is refused" || fail "codex: it went on: $OUT"
    OUT="$(run_host "$CMD" "{\"session_id\":\"cx\",\"turn_id\":\"t1\",\"cwd\":\"$WORK/cwd\",\"hook_event_name\":\"PreToolUse\",\"model\":\"gpt\",\"permission_mode\":\"default\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"terraform plan\"},\"tool_use_id\":\"u2\"}")"
    [ -z "$(printf '%s' "$OUT" | decision)" ] && pass "codex: terraform plan goes on" || fail "codex: plan was stopped: $OUT"
  fi

  # Cursor: its own event names and a flat answer (cursor 2026.04.16).
  CURSOR_HOOKS="$SCRATCH_HOME/.cursor/hooks.json"
  CMD="$(host_command "$CURSOR_HOOKS" pretool)"
  [ -n "$CMD" ] && pass "cursor: the preToolUse hook is in its hooks.json" || fail "cursor: no preToolUse hook ($(head -c 300 "$CURSOR_HOOKS" 2>&1))"
  has_mcp "$SCRATCH_HOME/.cursor/mcp.json" && pass "cursor: its mcp.json has the Harbor MCP server" || fail "cursor: no MCP entry in mcp.json"
  if [ -n "$CMD" ]; then
    OUT="$(run_host "$CMD" "{\"conversation_id\":\"cu\",\"generation_id\":\"cu\",\"model\":\"default\",\"tool_name\":\"Shell\",\"tool_input\":{\"command\":\"terraform destroy\",\"cwd\":\"\",\"timeout\":30000},\"tool_use_id\":\"u1\",\"cwd\":\"\",\"session_id\":\"cu\",\"hook_event_name\":\"preToolUse\",\"cursor_version\":\"2026.04.16-2d20146\",\"workspace_roots\":[\"$WORK/cwd\"],\"transcript_path\":null}")"
    [ "$(printf '%s' "$OUT" | decision)" = deny ] && pass "cursor: terraform destroy is refused (permission: deny)" || fail "cursor: it went on: $OUT"
  fi

  # Copilot: Claude's event names, its own payload (copilot 1.0.98).
  CMD=""
  for f in "$COPILOT_HOME"/hooks/*.json "$COPILOT_HOME"/*.json; do
    [ -f "$f" ] || continue
    CMD="$(host_command "$f" pretool)" && break
  done
  [ -n "$CMD" ] && pass "copilot: the PreToolUse hook is in its config" || fail "copilot: no PreToolUse hook ($(ls -R "$COPILOT_HOME" 2>&1 | head -c 300))"
  has_mcp "$COPILOT_HOME" && pass "copilot: its config has the Harbor MCP server" || fail "copilot: no MCP entry under $COPILOT_HOME"
  if [ -n "$CMD" ]; then
    OUT="$(run_host "$CMD" "{\"hook_event_name\":\"PreToolUse\",\"session_id\":\"cp\",\"timestamp\":\"2026-11-23T00:00:00.000Z\",\"cwd\":\"$WORK/cwd\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"terraform destroy\"}}")"
    [ "$(printf '%s' "$OUT" | decision)" = deny ] && pass "copilot: terraform destroy is refused" || fail "copilot: it went on: $OUT"
  fi
  harbor guardrails rm "$HOST_ID" --yes > /dev/null 2>&1
fi

# ─── M. The MCP tools ───────────────────────────────────────────────────────

say "MCP tools"
TOOLS="$(node -e '
  const [url, bearerFile] = process.argv.slice(1);
  const bearer = require("fs").readFileSync(bearerFile, "utf8").trim();
  const origin = process.env.HARBOR_PROOF_ORIGIN;
  let sid;
  const rpc = async (method, params, id) => {
    const r = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + bearer, "content-type": "application/json",
      accept: "application/json, text/event-stream", ...(origin ? { "x-harbor-origin": origin } : {}), ...(sid ? { "mcp-session-id": sid } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(id === undefined ? {} : { id }) }) });
    sid = r.headers.get("mcp-session-id") ?? sid;
    const t = await r.text();
    if (id === undefined) return null;
    const line = t.trim().startsWith("{") ? t : t.split("\n").filter(l => l.startsWith("data:")).pop().slice(5);
    return JSON.parse(line);
  };
  (async () => {
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "proof", version: "1" } }, 1);
    await rpc("notifications/initialized", {});
    const l = await rpc("tools/list", {}, 2);
    console.log(l.result.tools.map(t => t.name).sort().join(" "));
  })().catch(e => { console.error(e.message); process.exit(1); });
' "$MCP_URL" "$BEARER" 2>&1)"
[ "$TOOLS" = "harbor_get_knowledge harbor_handoff harbor_record_learning harbor_revoke_learning harbor_save_how_to" ] \
  && pass "tools/list is the five local tools" || fail "tools/list: $TOOLS"

for bad in "" "not-a-key"; do
  printf '%s' "$bad" > "$WORK/bad-bearer"
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$MCP_URL" -H "Authorization: Bearer $bad" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"x","version":"1"}}}')"
  [ "$code" = 401 ] && pass "MCP with bearer '${bad:-none}' is refused (401)" || fail "MCP with bearer '${bad:-none}' got $code"
done

RULE='When you add a database index: name it idx_<table>_<columns>, because the migration linter rejects other names.'
OUT="$(mcp harbor_record_learning "{\"kind\":\"CONVENTION\",\"content\":\"$RULE\"}" 2>&1)"
case "$OUT" in "Recorded as"*) pass "record_learning saves" ;; *) fail "record_learning: $OUT" ;; esac
found() { for _ in $(seq 1 30); do mcp harbor_get_knowledge "{\"taskContext\":\"$1\"}" 2>/dev/null | grep -q "$2" && return 0; sleep 2; done; return 1; }
found 'how should I name a new index in a migration?' 'migration linter rejects' && pass "get_knowledge finds it" \
  || fail "get_knowledge did not find the rule: $(mcp harbor_get_knowledge '{"taskContext":"how should I name a new index in a migration?"}' 2>&1 | head -c 600)"

OUT="$(mcp harbor_revoke_learning '{"contentMatch":"because the migration linter rejects other names","reason":"proof: undo"}' 2>&1)"
[ $? = 0 ] && pass "revoke_learning answers ($(printf '%s' "$OUT" | head -c 100))" || fail "revoke_learning: $OUT"
gone() { for _ in $(seq 1 15); do mcp harbor_get_knowledge '{"taskContext":"how should I name a new index in a migration?"}' 2>/dev/null | grep -q 'migration linter rejects' || return 0; sleep 2; done; return 1; }
gone && pass "a revoked rule is no longer recalled" || fail "the revoked rule is still recalled"

HOWTO_TITLE='Cut a release of the widget service'
OUT="$(mcp harbor_save_how_to "{\"title\":\"$HOWTO_TITLE\",\"whenToUse\":\"When you ship a new version of the widget service.\",\"body\":\"1. Run make changelog.\\n2. Tag vX.Y.Z.\\n3. Push the tag; CI publishes.\"}" 2>&1)"
[ $? = 0 ] && pass "save_how_to saves ($(printf '%s' "$OUT" | head -c 80))" || fail "save_how_to: $OUT"
OUT="$(mcp harbor_get_knowledge "{\"howTo\":\"$HOWTO_TITLE\"}" 2>&1)"
case "$OUT" in *"make changelog"*) pass "get_knowledge opens the how-to by its title" ;; *) fail "the how-to by title: $(printf '%s' "$OUT" | head -c 300)" ;; esac
found 'how do I ship a new widget service version?' "$HOWTO_TITLE" && pass "a task question lists the how-to" || fail "a task question did not list the how-to"

OUT="$(mcp harbor_handoff "{\"action\":\"save\",\"goal\":\"Finish the widget export\",\"done\":\"CSV export works\",\"next\":\"Add the JSON export\",\"originUrl\":\"$REPO_ORIGIN\",\"branch\":\"feat/export\",\"vendor\":\"proof\"}" 2>&1)"
[ $? = 0 ] && pass "handoff save ($(printf '%s' "$OUT" | head -c 80))" || fail "handoff save: $OUT"
OUT="$(mcp harbor_handoff "{\"action\":\"list\",\"originUrl\":\"$REPO_ORIGIN\"}" 2>&1)"
case "$OUT" in *"widget export"*) pass "handoff list shows it" ;; *) fail "handoff list: $(printf '%s' "$OUT" | head -c 300)" ;; esac
OUT="$(mcp harbor_handoff "{\"action\":\"pick\",\"originUrl\":\"$REPO_ORIGIN\"}" 2>&1)"
case "$OUT" in *"JSON export"*) pass "handoff pick loads it" ;; *) fail "handoff pick: $(printf '%s' "$OUT" | head -c 300)" ;; esac

LOG_BAD='needs an AI key|"level":"error"|Unhandled (Rejection|promise)|uncaughtException|ECONNREFUSED|localhost:3000'
! grep -qE "$LOG_BAD" "$STATE/server.log" && pass "the server log has no error, key demand or wrong-port call" \
  || fail "the server log: $(grep -E "$LOG_BAD" "$STATE/server.log" | head -5 | cut -c1-300)"
[ -s "$WORK/hook.err" ] && fail "the hook wrote to stderr: $(head -5 "$WORK/hook.err")" || pass "the hook wrote nothing to stderr"

launchd_after="$(/bin/launchctl list 2>/dev/null | grep -i harbor | sort)"
[ "$launchd_before" = "$launchd_after" ] && pass "launchd untouched" || fail "launchd changed"

printf 'RESULT %d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" = 0 ]

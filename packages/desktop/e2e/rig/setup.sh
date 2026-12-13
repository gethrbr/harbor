#!/usr/bin/env bash
# End-to-end rig for the desktop knowledge manager: a whole scratch Mac account
# (HOME, HARBOR_HOME, agents' folders, two repos) with its own Harbor app on its
# own port, and this checkout's pages from a dev server on another port. The
# Electron app is then launched against it by the Playwright tests.
#
#   packages/desktop/e2e/rig/setup.sh <work-dir>
#
# Writes <work-dir>/env.json (what the tests need) and <work-dir>/pids (what
# teardown.sh stops). It never touches the person's own Harbor:
#   - refuses port 4100 and the real ~/.harbor outright;
#   - HOME and HARBOR_HOME are folders under <work-dir>;
#   - launchctl, systemctl and open are shims first on PATH that only log
#     (launchd ignores HOME: a daemon registered here would replace the real one).
set -euo pipefail

WORK="${1:?usage: setup.sh <work-dir>}"
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
CLI="$ROOT/packages/cli/dist/index.js"
PORT="${E2E_PORT:-4310}"
WEB_PORT="${E2E_WEB_PORT:-5191}"
# The server package to install: E2E_SERVER_PACKAGE, else the newest one packed
# under ~/harbor-km-e2e/server-pkg-*/ (docker build --target server, see
# scripts/oss/proof/run-native-proof.sh). An old package runs old server code.
TGZ="${E2E_SERVER_PACKAGE:-$(ls -t "$HOME"/harbor-km-e2e/server-pkg-*/harborloop-server-*.tgz 2>/dev/null | head -1)}"
[ -n "$TGZ" ] && [ -f "$TGZ" ] || { printf 'e2e setup: no server package. Pack one (docker build --target server) or set E2E_SERVER_PACKAGE.\n' >&2; exit 2; }
NODE="$(command -v node)"
REAL_HOME="$(cd ~ && pwd)"

die() { printf 'e2e setup: %s\n' "$*" >&2; exit 2; }

case "$PORT" in 4100) die "port 4100 is the real Harbor" ;; esac
case "$WORK" in "$REAL_HOME/.harbor"|"$REAL_HOME/.harbor/"*) die "the real ~/.harbor is refused" ;; esac
[ -f "$CLI" ] || die "build the CLI first: (cd packages/cli && npm run build)"
[ -f "$TGZ" ] || die "no server package at $TGZ"
for port in "$PORT" "$WEB_PORT"; do
  if curl -s -m 2 -o /dev/null "http://localhost:$port/" 2>/dev/null; then
    die "something already answers on port $port"
  fi
done

H="$WORK/home"
mkdir -p "$H" "$WORK/bin" "$WORK/userdata"
chmod 700 "$WORK"
: > "$WORK/pids"

# ─── Shims: nothing outside the scratch account is changed ──────────────────
for tool in launchctl systemctl open xdg-open; do
  printf '#!/bin/sh\necho "%s $*" >> "%s/shim.log"\nexit 0\n' "$tool" "$WORK" > "$WORK/bin/$tool"
  chmod +x "$WORK/bin/$tool"
done
# The agents count as installed when their program is on PATH; these do nothing.
# They come first on PATH, so a real agent installed on this Mac (gemini is, on
# some) is never the one asked.
for agent in claude codex cursor-agent copilot gemini opencode; do
  printf '#!/bin/sh\necho "%s $*" >> "%s/shim.log"\nexit 0\n' "$agent" "$WORK" > "$WORK/bin/$agent"
  chmod +x "$WORK/bin/$agent"
done
# Claude Code alone answers a chat run (`claude -p ...`, from the Threads page)
# with rig/fake-claude.mjs: a short reply, the transcript and the hooks'
# snapshot, all in the scratch account. Any call without -p only logs, as the
# shims above do, so the other tests see no change.
FAKE_CLAUDE="$(cd "$(dirname "$0")" && pwd)/fake-claude.mjs"
[ -f "$FAKE_CLAUDE" ] || die "no fake claude at $FAKE_CLAUDE"
cat > "$WORK/bin/claude" <<EOF
#!/bin/sh
echo "claude \$*" >> "$WORK/shim.log"
for arg in "\$@"; do
  if [ "\$arg" = "-p" ]; then FAKE_CLAUDE_HOME="$H" exec "$NODE" "$FAKE_CLAUDE" "\$@"; fi
done
exit 0
EOF
chmod +x "$WORK/bin/claude"
# This checkout's harbor CLI, always in the scratch account. The agents' own
# folder overrides are dropped: each would point Harbor at the person's real one.
cat > "$WORK/bin/harbor" <<EOF
#!/bin/sh
export HOME="$H" HARBOR_HOME="$H/.harbor" HARBOR_LOCAL_PORT="$PORT"
unset HARBOR_API_URL HARBOR_WEB_URL HARBOR_MCP_URL
unset XDG_CONFIG_HOME XDG_DATA_HOME OPENCODE_CONFIG_DIR OPENCODE_CONFIG GEMINI_CLI_HOME CODEX_HOME COPILOT_HOME
exec "$NODE" "$CLI" "\$@"
EOF
chmod +x "$WORK/bin/harbor"

# ─── Fixtures: what an agent user's Mac holds ───────────────────────────────
repo() {
  local dir="$H/code/$1"
  mkdir -p "$dir"
  git -C "$dir" init -q
  git -C "$dir" remote add origin "https://github.com/example/$1.git"
  echo "$dir"
}
API="$(repo shop-api)"
WEB="$(repo shop-web)"
EMPTY="$(repo empty-repo)"

cat > "$API/CLAUDE.md" <<'EOF'
# shop-api

## Testing
- Run npm test before every push.
- Use vitest, never jest.

## Style
- Prefer named exports over default exports.
- שמור על שמות משתנים באנגלית בלבד.
EOF
cat > "$API/AGENTS.md" <<'EOF'
# Agents

- Use vitest, never jest.
- Keep migrations in prisma/migrations.
EOF
mkdir -p "$API/.cursor/rules" "$API/.github"
cat > "$API/.cursor/rules/style.mdc" <<'EOF'
---
description: Code style
alwaysApply: true
---
- Prefer named exports over default exports.
EOF
cat > "$API/.github/copilot-instructions.md" <<'EOF'
- Write commit messages in the imperative mood.
EOF
cat > "$WEB/CLAUDE.md" <<'EOF'
# shop-web

- Use Tailwind classes, not inline styles.
- Never commit .env files.
EOF
mkdir -p "$API/.claude/skills/release-notes"
cat > "$API/.claude/skills/release-notes/SKILL.md" <<'EOF'
---
name: release-notes
description: Write release notes from the merged pull requests since the last tag.
---
List merged pull requests since the last tag, group them by area, and write one line each.
EOF
mkdir -p "$H/.claude/skills/tidy-imports"
cat > "$H/.claude/skills/tidy-imports/SKILL.md" <<'EOF'
---
name: tidy-imports
description: Sort and group imports in the files that changed.
---
Group imports: node built-ins, packages, then local files.
EOF
# A Claude Code plugin with one skill, installed the way Claude Code records it.
PLUGIN_DIR="$H/.claude/plugins/cache/lint-helper@e2e-market"
mkdir -p "$PLUGIN_DIR/skills/lint-fix" "$PLUGIN_DIR/.claude-plugin"
printf '{"name":"lint-helper","description":"Fix lint errors","version":"1.0.0"}\n' > "$PLUGIN_DIR/.claude-plugin/plugin.json"
cat > "$PLUGIN_DIR/skills/lint-fix/SKILL.md" <<'EOF'
---
name: lint-fix
description: Fix the lint errors in the files that changed.
---
Run the linter on the changed files and fix each error it reports.
EOF
printf '{"version":2,"plugins":{"lint-helper@e2e-market":[{"scope":"user","installPath":"%s"}]}}\n' \
  "$PLUGIN_DIR" > "$H/.claude/plugins/installed_plugins.json"
printf '{\n  "enabledPlugins": {\n    "lint-helper@e2e-market": true\n  }\n}\n' > "$H/.claude/settings.json"
cat > "$H/.claude/CLAUDE.md" <<'EOF'
# Global

- Answer in plain words.
EOF
mkdir -p "$H/.codex"
cat > "$H/.codex/AGENTS.md" <<'EOF'
- Answer in plain words.
EOF
# Gemini CLI: a repo GEMINI.md, the global one, and a repo skill.
cat > "$API/GEMINI.md" <<'EOF'
# Gemini

- Keep route handlers under src/routes.
EOF
mkdir -p "$H/.gemini" "$API/.gemini/skills/db-migrate"
cat > "$H/.gemini/GEMINI.md" <<'EOF'
- Explain each shell command before running it.
EOF
cat > "$API/.gemini/skills/db-migrate/SKILL.md" <<'EOF'
---
name: db-migrate
description: Write and run a database migration for a schema change.
---
Write the migration, run it on the dev database, then commit both.
EOF
# OpenCode: its global AGENTS.md.
mkdir -p "$H/.config/opencode"
cat > "$H/.config/opencode/AGENTS.md" <<'EOF'
- Ask before deleting any file.
EOF

# Committed, as a person's repo is: Harbor edits only files git can put back.
for dir in "$API" "$WEB" "$EMPTY"; do
  git -C "$dir" add -A
  git -C "$dir" -c user.name=e2e -c user.email=e2e@example.com -c commit.gpgsign=false \
    commit -q --allow-empty -m "fixtures"
done

# Claude Code sessions in each repo, so the scan finds them.
session() {
  local repo_dir="$1" slug
  slug="$(printf '%s' "$repo_dir" | tr '/.' '--')"
  mkdir -p "$H/.claude/projects/$slug"
  printf '{"type":"user","cwd":"%s","sessionId":"e2e-%s","message":{"role":"user","content":"hi"}}\n' \
    "$repo_dir" "$(basename "$repo_dir")" > "$H/.claude/projects/$slug/e2e-$(basename "$repo_dir").jsonl"
}
session "$API"
session "$WEB"
session "$EMPTY"
mkdir -p "$H/.claude/projects/$(printf '%s' "$API" | tr '/.' '--')/memory"
MEM="$H/.claude/projects/$(printf '%s' "$API" | tr '/.' '--')/memory"
cat > "$MEM/MEMORY.md" <<'EOF'
- [Payments use Stripe](stripe.md) - the payments service is Stripe, test keys only in dev
- [Staging deploys](staging.md) - staging deploys run from the main branch
EOF
cat > "$MEM/staging.md" <<'EOF'
---
name: staging
description: staging deploys run from the main branch
---
Staging deploys run from the main branch, after the tests pass.
EOF
# Older than the Stripe note, so sorting by date has an order to show.
touch -t 202611010900 "$MEM/staging.md"
cat > "$H/.claude/projects/$(printf '%s' "$API" | tr '/.' '--')/memory/stripe.md" <<'EOF'
---
name: stripe
description: the payments service is Stripe
---
The payments service is Stripe. Use test keys only in development.
EOF

# ─── The Harbor app on its own port ─────────────────────────────────────────
export PATH="$WORK/bin:$PATH"
(
  cd "$API"
  # Gemini CLI and OpenCode are not wired (hooks, MCP entry) unless E2E_WIRE_ALL=1: a
  # server package packed before 2026-12-08 refuses their MCP keys and init stops. The
  # scan still finds both, from the shims on PATH and their files.
  if [ "${E2E_WIRE_ALL:-}" = 1 ]; then WIRE="--gemini --opencode"; else WIRE="--no-gemini --no-opencode"; fi
  # shellcheck disable=SC2086 # WIRE is two flags on purpose
  harbor local --server-package "$TGZ" --no-codex --no-cursor --no-copilot $WIRE --no-import-rules --no-browser
) > "$WORK/local.log" 2>&1 || LOCAL_FAILED=1
# The server may be up even when the agents' setup after it failed: teardown must stop it.
if [ -f "$H/.harbor/local/server.pid" ]; then
  echo "server $(tr -d ' \n' < "$H/.harbor/local/server.pid")" >> "$WORK/pids"
fi
[ -z "${LOCAL_FAILED:-}" ] || { tail -40 "$WORK/local.log"; die "harbor local failed (log: $WORK/local.log)"; }
curl -fsS -m 5 "http://localhost:$PORT/v1/health/ready" > /dev/null || die "the app does not answer on $PORT"

# A clean copy of the agents' folders in HOME (notes, skills, settings), taken
# after harbor local wrote its hooks: tests put them back from it between runs,
# as git does for the repos.
mkdir -p "$WORK/pristine"
for dir in .claude .codex .cursor .gemini .config/opencode; do
  [ -d "$H/$dir" ] && mkdir -p "$(dirname "$WORK/pristine/$dir")" && cp -Rp "$H/$dir" "$WORK/pristine/$dir"
done

# ─── This checkout's pages, hot, with /v1 proxied to that app ───────────────
(
  cd "$ROOT/packages/frontend"
  NO_COLOR=1 HARBOR_EDITION=local HARBOR_LOCAL_API="http://localhost:$PORT" \
    nohup npx react-router dev --config vite.dev-local.config.ts --port "$WEB_PORT" --strictPort \
    > "$WORK/web.log" 2>&1 &
  echo "web $!" >> "$WORK/pids"
)
# A cold CI runner optimises the page dependencies first: give it three minutes. The
# address line may carry colour codes between "localhost:" and the port.
ESC=$(printf '\033')
for _ in $(seq 1 360); do
  grep -qE "localhost:(${ESC}\[[0-9;]*m)*$WEB_PORT" "$WORK/web.log" 2>/dev/null && break
  sleep 0.5
done
grep -qE "localhost:(${ESC}\[[0-9;]*m)*$WEB_PORT" "$WORK/web.log" || { tail -40 "$WORK/web.log" 2>/dev/null; die "the dev server did not start (log: $WORK/web.log)"; }

cat > "$WORK/env.json" <<EOF
{
  "work": "$WORK",
  "home": "$H",
  "harborHome": "$H/.harbor",
  "port": $PORT,
  "webOrigin": "http://localhost:$WEB_PORT",
  "path": "$WORK/bin:$PATH",
  "userData": "$WORK/userdata",
  "repos": { "api": "$API", "web": "$WEB", "empty": "$EMPTY" }
}
EOF
echo "e2e rig ready in $WORK"

#!/bin/bash
# The local edition's container start: bring the database schema up to date, then run the MCP server and
# the backend side by side. If either stops, the container stops, and compose
# starts it again; one half running alone would answer and do nothing.
set -euo pipefail

for name in DATABASE_URL HARBOR_INSTALL_SECRET JWT_SECRET MCP_SECRET; do
  if [ -z "${!name:-}" ]; then
    echo "harbor: $name is not set. Start Harbor with scripts/local/harbor-local.sh up, which writes it." >&2
    exit 1
  fi
done

mkdir -p "$HARBOR_DATA_DIR"

cd /app/packages/backend
echo "harbor: updating the database"
/app/node_modules/.bin/prisma migrate deploy --schema prisma-local/schema.prisma

# The MCP server checks every bearer with the backend at API_URL, the bare
# origin (the tools add /v1 themselves), and listens on 127.0.0.1 only.
# Not NODE_ENV=production: there it is the public OAuth server, which wants
# HTTPS on every request and public FRONTEND_URL and MCP_BASE_URL. Its local
# mode (HARBOR_EDITION=local) checks every bearer as production does, serves no
# OAuth, and refuses to start with the dev sign-in on (mcp-server
# src/lib/local-edition.ts).
(
  cd /app/packages/mcp-server
  NODE_ENV=development PORT=4101 API_URL=http://127.0.0.1:4100 \
    MCP_BASE_URL=http://localhost:4100 exec node dist/index.js
) &
mcp=$!

# The backend tells the MCP server about revoked keys at MCP_BASE_URL.
MCP_BASE_URL=http://127.0.0.1:4101 node --max-old-space-size=2048 dist/app.js &
backend=$!

trap 'kill -TERM "$mcp" "$backend" 2>/dev/null || true' TERM INT
set +e
wait -n "$mcp" "$backend"
code=$?
kill -TERM "$mcp" "$backend" 2>/dev/null
wait
exit "$code"

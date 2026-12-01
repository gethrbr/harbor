#!/usr/bin/env node
/**
 * One MCP tool call against a Harbor app, in a fresh session, as an agent
 * makes it: initialize, then tools/call. Prints the tool's text, or exits 1
 * with the refusal.
 *
 *   node mcp-call.mjs <mcp url> <bearer file> <tool> '<json arguments>'
 *
 * HARBOR_PROOF_ORIGIN, when set, is sent as `x-harbor-origin`: the repo the
 * session runs in, as the project's MCP entry carries it (`harbor init` writes
 * it when it binds the repo).
 *
 * The bearer is read from a file so it never lands in a process list or a log.
 * Part of the local edition's proof (`scripts/oss/proof/run-local-proof.sh`).
 */
import { readFileSync } from "node:fs";

const [url, bearerFile, tool, rawArgs = "{}"] = process.argv.slice(2);
if (!url || !bearerFile || !tool) {
  process.stderr.write(
    "usage: mcp-call.mjs <mcp url> <bearer file> <tool> [json arguments]\n",
  );
  process.exit(2);
}
const bearer = readFileSync(bearerFile, "utf8").trim();
const origin = process.env.HARBOR_PROOF_ORIGIN?.trim();

/** A JSON-RPC body from a plain JSON answer or a server-sent event stream. */
function parseBody(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const data = trimmed
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  if (data.length === 0)
    throw new Error(`no JSON in the answer: ${trimmed.slice(0, 200)}`);
  return JSON.parse(data[data.length - 1]);
}

let sessionId;
async function rpc(method, params, id) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(origin ? { "x-harbor-origin": origin } : {}),
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method,
      params,
      ...(id === undefined ? {} : { id }),
    }),
  });
  sessionId = res.headers.get("mcp-session-id") ?? sessionId;
  const text = await res.text();
  if (!res.ok)
    throw new Error(`${method}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return id === undefined ? null : parseBody(text);
}

try {
  const init = await rpc(
    "initialize",
    {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "harbor-local-proof", version: "1" },
    },
    1,
  );
  if (init.error) throw new Error(`initialize: ${JSON.stringify(init.error)}`);
  await rpc("notifications/initialized", {});
  const call = await rpc(
    "tools/call",
    { name: tool, arguments: JSON.parse(rawArgs) },
    2,
  );
  if (call.error) throw new Error(`${tool}: ${JSON.stringify(call.error)}`);
  const text = (call.result?.content ?? []).map((c) => c.text ?? "").join("\n");
  if (call.result?.isError) throw new Error(`${tool} refused: ${text}`);
  process.stdout.write(`${text}\n`);
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
}

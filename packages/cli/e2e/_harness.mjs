// Shared plumbing for the CLI end-to-end suites.
//
// These drive the real hook scripts and the real `harbor` binary as subprocesses,
// with `HOME` redirected into a scratch directory. That redirect is the whole
// trick: `hooks/_shared.mjs` resolves `~/.harbor`, `~/.claude/settings.json` and
// `~/.codex/config.toml` off `os.homedir()`, which honours `$HOME` on POSIX - so
// a child process can be given a complete, disposable machine state without any
// test seam in the product code, and without touching the developer's own loop.
//
// Deliberately zero-dependency, like the package it tests.

import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const E2E_DIR = dirname(fileURLToPath(import.meta.url));
export const CLI_PKG = dirname(E2E_DIR);
export const REPO_ROOT = dirname(dirname(CLI_PKG));
export const HOOKS_SRC = join(CLI_PKG, "hooks");
export const CLI_BIN = join(CLI_PKG, "dist/index.js");

/**
 * A COMPILED binary to drive instead of `node dist/index.js`.
 *
 * The whole point of the compiled build is
 * that it is a different program: no `package.json` beside it, no module-relative
 * paths that resolve, and an entry check that has already silently disabled it
 * once. Running the suites against `dist` proves none of that. Set
 * `HARBOR_E2E_BIN=/path/to/harbor-darwin-arm64` and every suite drives the real
 * artefact instead.
 */
export const CLI_COMPILED = process.env.HARBOR_E2E_BIN ?? null;

/** What the suites should check exists before running: whichever one is in play. */
export const CLI_ENTRY = CLI_COMPILED ?? CLI_BIN;

/** The developer's REAL home - captured before anything redirects `HOME`. */
export const REAL_HOME = homedir();

/** A disposable machine state. One per suite, so suites can run concurrently. */
export function scratchHome(suite) {
  return join(tmpdir(), `harbor-e2e-${suite}-${process.pid}`);
}

// ─── assertions ──────────────────────────────────────────────────────────────

export function createReporter(title) {
  const failures = [];
  const notes = [];
  let passed = 0;
  console.log(`\n=== ${title} ===\n`);
  return {
    ok(name, cond, detail = "") {
      if (cond) {
        passed += 1;
        console.log(`  ✓ ${name}`);
      } else {
        failures.push(`${name}${detail ? `: ${detail}` : ""}`);
        console.log(`  ✗ ${name}${detail ? `: ${detail}` : ""}`);
      }
    },
    section(name) {
      console.log(`\n${name}`);
    },
    note(msg) {
      notes.push(msg);
      console.log(`  ℹ ${msg}`);
    },
    finish() {
      console.log(`\n=== ${passed} passed, ${failures.length} failed ===`);
      if (failures.length) {
        console.log("\nFAILURES:");
        for (const f of failures) console.log(`  - ${f}`);
      }
      if (notes.length) {
        console.log("\nNOTES:");
        for (const n of notes) console.log(`  - ${n}`);
      }
      process.exit(failures.length ? 1 : 0);
    },
  };
}

// ─── subprocesses ────────────────────────────────────────────────────────────

/**
 * Spawn a child asynchronously.
 *
 * Do not use `spawnSync` here. The stub-backend suites run an HTTP server on
 * this same event loop, and a synchronous spawn blocks it, so the hook's fetch
 * would time out against a server that can never accept.
 */
export function spawnAsync(cmd, args, { env = {}, input, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status) => resolve({ stdout, stderr, status }));

    // A command that cannot be spawned at all - a missing binary, a cwd that
    // does not exist - emits 'error', and an unhandled 'error' event kills the
    // whole harness with a raw stack and ZERO assertions run. Resolve it as a
    // failed run instead, so the suite reports which call failed and why.
    child.on("error", (error) => {
      stderr += `\n[harness] could not spawn ${cmd}: ${error.message}\n`;
      resolve({ stdout, stderr, status: 127 });
    });

    // A child that reads no stdin can close the pipe before this write lands,
    // and Node raises that as an unhandled 'error' event that kills the harness.
    // Swallow only the two codes that mean "the reader is gone". Anything else
    // goes into the captured stderr so a real stdin fault stays visible.
    child.stdin.on("error", (error) => {
      if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED")
        return;
      stderr += `\n[harness] stdin error: ${error.message}\n`;
    });
    child.stdin.end(input ?? "");
  });
}

/**
 * Run one hook script with a Claude Code hook payload on stdin.
 *
 * A hook is whatever the vendor's `command` names, and that is not always a
 * script: in the compiled build the installed hooks are hardlinks to the binary
 * which node cannot run. The vendor
 * executes the path directly and lets the kernel decide - a `#!` line means an
 * interpreter, anything else is already an executable. Sniffing the first two
 * bytes is the same decision, made explicitly, so one harness drives both
 * builds without being told which it is looking at.
 */
export function runHook(script, payload, { home, dir = HOOKS_SRC } = {}) {
  const path = join(dir, script);
  let isScript = true;
  try {
    const fd = openSync(path, "r");
    const head = Buffer.alloc(2);
    readSync(fd, head, 0, 2, 0);
    closeSync(fd);
    isScript = head.toString("latin1") === "#!";
  } catch {
    // Unreadable is the assertion's problem, not the spawn's.
  }
  const [cmd, argv] = isScript ? [process.execPath, [path]] : [path, []];
  return spawnAsync(cmd, argv, {
    env: { HOME: home },
    input: JSON.stringify(payload),
  });
}

/** Run the built `harbor` binary. */
export function runCli(args, { home, endpoints = {} } = {}) {
  // The compiled binary IS the program; the `dist` build is an argument to node.
  const [cmd, argv] = CLI_COMPILED
    ? [CLI_COMPILED, args]
    : [process.execPath, [CLI_BIN, ...args]];
  return spawnAsync(cmd, argv, {
    cwd: REPO_ROOT,
    env: { HOME: home, ...endpoints },
  });
}

/** The `additionalContext` a `UserPromptSubmit` hook emitted, or null. */
export function contextOf(result) {
  if (!result.stdout.trim()) return null;
  try {
    const payload = JSON.parse(result.stdout);
    // Two vocabularies: Claude and Codex take a nested
    // `hookSpecificOutput.additionalContext`; Cursor takes a top-level
    // `additional_context` (snake_case) and ignores the nested form.
    return (
      payload.hookSpecificOutput?.additionalContext ??
      payload.additional_context ??
      null
    );
  } catch {
    return null;
  }
}

/**
 * The stdin payload Cursor puts in front of a hook.
 *
 * Deliberately carries no `cwd` - Cursor sends `workspace_roots: [path]`
 * instead, and that difference is the one that makes every repo-scoped recall
 * silently return nothing if the hook is not normalising it. Writing `cwd` here
 * "to be safe" would delete the only e2e coverage that difference has.
 */
export function cursorPayload({
  sessionId,
  event,
  cwd,
  transcriptPath,
  ...rest
}) {
  return {
    session_id: sessionId,
    hook_event_name: event,
    cursor_version: "2026.05.01-e2e",
    workspace_roots: [cwd],
    user_email: "e2e@example.com",
    ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
    ...rest,
  };
}

// ─── scratch machine state ───────────────────────────────────────────────────

/**
 * Write a complete machine state: an MCP entry carrying `bearer`, and the
 * allowlist the hooks gate on before any network call.
 *
 * `bearer` seeds Claude's config, `cursorBearer` seeds Cursor's, and passing
 * BOTH is how the three-way divergence gets driven: whichever one the payload
 * names must be the one that heals, and the other must come out untouched.
 */
export function seedHome(
  home,
  { bearer, cursorBearer, apiBase, mcpUrl, origins, pause, auth } = {},
) {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".harbor"), { recursive: true });
  const mcpEntry = (header) => ({
    mcpServers: {
      harbor: {
        url: mcpUrl ?? `${apiBase}/mcp`,
        headers: { Authorization: header },
      },
    },
  });
  if (bearer) {
    writeFileSync(
      join(home, ".claude/settings.json"),
      `${JSON.stringify(mcpEntry(bearer), null, 2)}\n`,
    );
  }
  // Cursor's file, in Cursor's shape - `url` + `headers`, and no `type`. Not
  // written unless asked for: a Cursor entry that appears on every seeded machine
  // would make the "Cursor-only" and "Claude-only" cases indistinguishable, and
  // the file-order fallback in `readActiveCredential` is exactly what those two
  // cases exist to pin.
  if (cursorBearer) {
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(
      join(home, ".cursor/mcp.json"),
      `${JSON.stringify(mcpEntry(cursorBearer), null, 2)}\n`,
    );
  }
  const cfg = { apiBase, origins };
  if (pause) cfg.pause = pause;
  writeFileSync(
    join(home, ".harbor/synced-origins.json"),
    `${JSON.stringify(cfg, null, 2)}\n`,
  );
  if (auth)
    writeFileSync(
      join(home, ".harbor/auth.json"),
      `${JSON.stringify(auth, null, 2)}\n`,
    );
  return home;
}

export const markerPath = (home, sid) =>
  join(home, ".harbor/cli-sessions", `${sid}.json`);
export function readMarker(home, sid) {
  const p = markerPath(home, sid);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
}
export const captureLatchPath = (home, sid) =>
  join(home, ".harbor/capture", `${sid}.json`);

// ─── transcript fixtures ─────────────────────────────────────────────────────

/** A Claude Code transcript (JSONL), as the hooks read it. */
export function writeTranscript(path, entries) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    entries.map((e) => JSON.stringify(e)).join("\n") +
      (entries.length ? "\n" : ""),
  );
  return path;
}
export const editTurn = (filePath) => ({
  message: {
    role: "assistant",
    content: [
      { type: "tool_use", name: "Edit", input: { file_path: filePath } },
    ],
  },
});
export const assistantText = (text) => ({
  message: { role: "assistant", content: [{ type: "text", text }] },
});

/**
 * Stamp a fixture turn with the `timestamp` Claude Code writes on every record.
 *
 * What a re-armed latch is judged against. `sinceMs` reaches the transcript
 * scans now, so a fixture that models a LONG session
 * has to be able to say which era each turn belongs to: the hour-one work a
 * compaction left behind, or the work that came after it. Unstamped turns stay
 * unstamped, which is what every unwindowed assertion here already relies on.
 */
export const at = (turn, whenMs) => ({
  timestamp: new Date(whenMs).toISOString(),
  ...turn,
});

// ─── the forced capture pass, as it appears in a real transcript ─────────────
//
// Shapes taken from a real transcript. Claude Code writes the Stop block back as
// a plain-string user turn prefixed "Stop hook feedback:", and a declined tool
// call comes back as a `tool_result` whose body says the user would not proceed.

/** The Stop block, as the model receives it. */
export const captureTriggerTurn = () => ({
  message: {
    role: "user",
    content:
      "Stop hook feedback:\nCapture pass: call harbor_record_learning for anything " +
      "DURABLE + OURS + COSTLY from this session (see <capture_bar>): zero is the " +
      "normal outcome; if nothing qualifies, just finish.",
  },
  isMeta: true,
});

/** The model answering the trigger with a real write. */
export const recordLearningTurn = (id) => ({
  message: {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id,
        name: "mcp__harbor__harbor_record_learning",
        input: { kind: "GOTCHA", content: "…" },
      },
    ],
  },
});

/**
 * The server refusing that write, rather than the user.
 *
 * `is_error` is set and the wording matches no failure pattern, so
 * `capturePassOutcome` must still not read it as `landed`.
 */
export const failedResultTurn = (id) => ({
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        is_error: true,
        content:
          "MCP error -32602: Input validation error: Invalid arguments for tool " +
          "harbor_record_learning: Required at kind",
      },
    ],
  },
});

/** The user declining that write - verbatim wording from the real transcript. */
export const rejectedResultTurn = (id) => ({
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        content:
          "The user doesn't want to proceed with this tool use. The tool use was " +
          "rejected (eg. if it was a file edit, the new_string was NOT written to the file).",
      },
    ],
  },
});

/** The write landing. */
export const recordedResultTurn = (id) => ({
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        content: "Recorded as #lrn_0001 (GOTCHA): auto-added to Harbor.",
      },
    ],
  },
});

// ─── the same pass on Codex and Cursor ───────────────────────────────────────
//
// Codex records an edit as an outcome (`patch_apply_end`) and an MCP call as one
// record carrying its result (`mcp_tool_call_end`, a Rust-style `Ok`/`Err`).
// Cursor writes Claude's shape under its own tool names, with no tool ids and no
// tool results at all.

/** A Codex patch that changed `filePath`. */
export const codexPatchTurn = (filePath) => ({
  type: "event_msg",
  payload: {
    type: "patch_apply_end",
    success: true,
    changes: { [filePath]: { update: {} } },
  },
});

/** The Stop block handed back to Codex as a turn. */
export const codexTriggerTurn = (role = "user") => ({
  type: "response_item",
  payload: {
    type: "message",
    role,
    content: [
      {
        type: "input_text",
        text:
          "Harbor capture pass: call harbor_record_learning for anything DURABLE + " +
          "OURS + COSTLY this session settled (see <capture_bar>). Zero is the normal " +
          "outcome; if nothing qualifies, just finish.",
      },
    ],
  },
});

/** A Codex `record_learning` call and its outcome, in one record. */
export const codexRecordTurn = ({ rejected = false } = {}) => ({
  type: "event_msg",
  payload: {
    type: "mcp_tool_call_end",
    invocation: { server: "harbor", tool: "harbor_record_learning" },
    result: rejected
      ? { Err: "user rejected MCP tool call" }
      : {
          Ok: {
            content: [{ type: "text", text: "Recorded as #lrn_0002 (CONVENTION)" }],
          },
        },
  },
});

/** A Cursor edit: Claude's shape, Cursor's tool name and key. */
export const cursorEditTurn = (filePath) => ({
  role: "assistant",
  message: {
    content: [{ type: "tool_use", name: "StrReplace", input: { path: filePath } }],
  },
});

/** The Stop block as Cursor's follow-up message. */
export const cursorTriggerTurn = () => ({
  role: "user",
  message: {
    content: [
      {
        type: "text",
        text:
          "<user_query>\nHarbor capture pass: call harbor_record_learning for anything " +
          "DURABLE + OURS + COSTLY this session settled (see <capture_bar>).\n</user_query>",
      },
    ],
  },
});

/** A Cursor `record_learning` call, through the dynamic-tool router. No id, no result. */
export const cursorRecordTurn = () => ({
  role: "assistant",
  message: {
    content: [
      {
        type: "tool_use",
        name: "CallDynamicTool",
        input: {
          namespace: "harbor",
          toolName: "harbor_record_learning",
          arguments: { kind: "CONVENTION", content: "…" },
        },
      },
    ],
  },
});

// ─── a person typing, in each host's shape ───────────────────────────────────
//
// The Stop hook finds the turn a rule was said
// by the person's own words, so each host's typed turn is its own fixture.

/** A typed Claude Code prompt: a plain-string user turn. */
export const userTurn = (text) => ({ type: "user", message: { role: "user", content: text } });

/** A typed Codex prompt. */
export const codexUserTurn = (text) => ({
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
});

/** A typed Cursor prompt, wrapped the way Cursor wraps it. No timestamp, ever. */
export const cursorUserTurn = (text) => ({
  role: "user",
  message: { content: [{ type: "text", text: `<user_query>\n${text}\n</user_query>` }] },
});

/** The spoken-rule note the prompt hook leaves for the Stop hook. */
export const ruleNotePath = (home, sid) => join(home, ".harbor/capture", `${sid}.rule.json`);
export function writeRuleNote(home, sid, body) {
  mkdirSync(dirname(ruleNotePath(home, sid)), { recursive: true });
  writeFileSync(
    ruleNotePath(home, sid),
    JSON.stringify({ sessionId: sid, createdAt: new Date().toISOString(), ...body }),
  );
}
export function readRuleNote(home, sid) {
  const p = ruleNotePath(home, sid);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
}

// ─── live-backend discovery ──────────────────────────────────────────────────

/**
 * The API base + a working bearer, taken from the developer's OWN install.
 *
 * Read-only, and it is why the live suite needs no fixtures: the machine that can
 * run `claude` against this backend already holds a valid credential. Returns
 * null when this machine has no install, so the suite can skip rather than fail.
 */
export function discoverLiveTarget() {
  const apiBase =
    process.env.HARBOR_E2E_API ??
    (() => {
      try {
        return JSON.parse(
          readFileSync(join(REAL_HOME, ".harbor/synced-origins.json"), "utf8"),
        ).apiBase;
      } catch {
        return null;
      }
    })();
  let bearer = null;
  let mcpUrl = null;
  try {
    const s = JSON.parse(
      readFileSync(join(REAL_HOME, ".claude/settings.json"), "utf8"),
    );
    bearer = s.mcpServers?.harbor?.headers?.Authorization ?? null;
    mcpUrl = s.mcpServers?.harbor?.url ?? null;
  } catch {
    /* no install */
  }
  if (!apiBase || !bearer) return null;
  return { apiBase, bearer, mcpUrl };
}

/** The git origin of the repo the suite runs in, normalized the way the hook does. */
export async function repoOriginOf(cwd) {
  const res = await spawnAsync(
    "git",
    ["-C", cwd, "remote", "get-url", "origin"],
    {},
  );
  const raw = res.stdout.trim();
  if (!raw) return null;
  const { normalizeOriginUrl } = await import(join(HOOKS_SRC, "_shared.mjs"));
  return normalizeOriginUrl(raw);
}

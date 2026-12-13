// A fake `claude` for the e2e rig: just enough of a Claude Code chat run for the
// Threads page, and nothing else.
//
// setup.sh runs this only for a call with `-p`; every other call (`claude
// --version`, `claude mcp ...`) stays the rig's do-nothing shim. Here, a call
// that is not a chat run (`-p` with stream-json in and out, as thread-runs.ts
// `claudeArgs` starts it) exits 0 with no output, as the shim did: that is the
// app's title call (chat-titles.ts), which then fails quietly, as before.
//
// A chat run reads its first stream-json user line on stdin, then, as Claude
// Code with Harbor's hooks would:
//   - prints an init line with the session id at once;
//   - waits REPLY_DELAY_MS, so a test sees the answer running;
//   - appends the turn to the session transcript
//     (~/.claude/projects/<folder with every other character as ->/<id>.jsonl)
//     and writes the hooks' snapshot ($HARBOR_HOME/handoff/snap-claude-<id>.json),
//     so `harbor threads` lists the chat and `harbor thread <id>` reads it;
//   - prints the reply as an assistant line and a result line that names the
//     user line it took in (`user_message_uuids`), so the app ends the run;
//   - exits when the app closes its stdin.
//
// It writes only inside the rig's scratch account: FAKE_CLAUDE_HOME (set by the
// rig's wrapper) must be HOME, and HARBOR_HOME must sit inside it.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** How long the fake "thinks" before it answers. */
export const REPLY_DELAY_MS = 2_000;

/** The reply the fake gives to a message: plain, and different from the message. */
export function replyTo(text) {
  return `Fake Claude Code read your message (${text.length} characters). Nothing was changed.`;
}

/** Claude Code's folder name for a working folder: every character but a letter or digit becomes -. */
export function projectFolderName(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** The hooks' file-name form of a value (`safeName` in hooks/_handoff.mjs). */
function safeName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
}

/** The value after a flag, or null. */
function flagValue(args, flag) {
  const at = args.indexOf(flag);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : null;
}

/** True for a chat run as thread-runs.ts starts one. */
export function isChatRun(args) {
  return (
    args.includes('-p') &&
    flagValue(args, '--input-format') === 'stream-json' &&
    flagValue(args, '--output-format') === 'stream-json'
  );
}

/** The person's words in one stream-json user line: its string content, or its text blocks. */
function wordsOf(line) {
  const content = line?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n\n');
}

/** True when `path` is the folder `real` names, by any path to it. */
function samePlace(path, real) {
  if (!path) return false;
  try {
    return realpathSync(path) === realpathSync(real);
  } catch {
    return false;
  }
}

function git(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Where this account's files are, or an error when they are not the rig's. */
function accountDirs(env) {
  const rigHome = env.FAKE_CLAUDE_HOME;
  const home = env.HOME;
  if (!rigHome || !home || resolve(home) !== resolve(rigHome)) {
    return { error: `fake claude: HOME (${home ?? 'unset'}) is not the rig's scratch account; refusing to write.` };
  }
  const harborHome = resolve(env.HARBOR_HOME ?? join(home, '.harbor'));
  if (!harborHome.startsWith(resolve(rigHome) + sep)) {
    return { error: `fake claude: HARBOR_HOME (${harborHome}) is outside the rig's scratch account; refusing to write.` };
  }
  return { home: resolve(home), harborHome };
}

/** Appends one turn to the session's transcript, as Claude Code writes it. Returns the file. */
function writeTranscript(home, { id, cwd, branch, text, reply }) {
  const dir = join(home, '.claude', 'projects', projectFolderName(cwd));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  const base = { sessionId: id, cwd, gitBranch: branch ?? '', version: 'e2e-fake', userType: 'external', isSidechain: false };
  const userUuid = randomUUID();
  const asked = new Date();
  const answered = new Date(asked.getTime() + 1);
  const lines = [
    { ...base, type: 'user', parentUuid: null, uuid: userUuid, timestamp: asked.toISOString(), message: { role: 'user', content: text } },
    {
      ...base,
      type: 'assistant',
      parentUuid: userUuid,
      uuid: randomUUID(),
      timestamp: answered.toISOString(),
      message: {
        id: `msg_e2e_${userUuid.slice(0, 8)}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-e2e-fake',
        content: [{ type: 'text', text: reply }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
  ];
  appendFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

/** The snapshot Harbor's prompt and Stop hooks keep for a session (hooks/_handoff.mjs). */
function writeSnapshot(harborHome, { id, cwd, branch, originUrl, transcript, text, reply }) {
  const dir = join(harborHome, 'handoff');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `snap-claude-${safeName(id)}.json`);
  const previous = readJson(file) ?? {};
  const now = new Date().toISOString();
  const prompts = Array.isArray(previous.prompts) ? previous.prompts : [];
  writeFileSync(
    file,
    JSON.stringify({
      v: 1,
      vendor: 'claude',
      sessionId: id,
      originUrl,
      cwd,
      branch,
      transcriptPath: transcript,
      title: typeof previous.title === 'string' && previous.title !== '' ? previous.title : text.slice(0, 120),
      prompts: [...prompts, { at: now, text: text.slice(0, 500) }].slice(-3),
      lastReply: reply.slice(0, 1500),
      at: now,
    }),
  );
}

function main() {
  const args = process.argv.slice(2);
  if (!isChatRun(args)) process.exit(0);
  const dirs = accountDirs(process.env);
  if ('error' in dirs) {
    process.stderr.write(`${dirs.error}\n`);
    process.exit(2);
  }
  // A new chat names its id with --session-id (a fork too); a resumed one with --resume.
  const id = flagValue(args, '--session-id') ?? flagValue(args, '--resume');
  if (id === null) {
    process.stderr.write('fake claude: no --session-id or --resume.\n');
    process.exit(2);
  }
  // The app sets PWD to the chat's folder as it names it; cwd() may be the same folder
  // by its real path (/tmp is /private/tmp on a Mac).
  const cwd = samePlace(process.env.PWD, process.cwd()) ? process.env.PWD : process.cwd();
  const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

  let pending = '';
  let started = false;
  let answered = false;
  let stdinClosed = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (started) return;
    pending += chunk;
    const at = pending.indexOf('\n');
    if (at < 0) return;
    started = true;
    let line = null;
    try {
      line = JSON.parse(pending.slice(0, at));
    } catch {
      line = null;
    }
    const text = wordsOf(line);
    const uuid = typeof line?.uuid === 'string' ? line.uuid : null;
    say({ type: 'system', subtype: 'init', session_id: id, cwd, model: 'claude-e2e-fake', tools: [] });
    setTimeout(() => {
      const reply = replyTo(text);
      const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const originUrl = git(cwd, ['remote', 'get-url', 'origin']);
      const transcript = writeTranscript(dirs.home, { id, cwd, branch, text, reply });
      writeSnapshot(dirs.harborHome, { id, cwd, branch, originUrl, transcript, text, reply });
      say({ type: 'assistant', session_id: id, parent_tool_use_id: null, message: { id: `msg_e2e_${id.slice(0, 8)}`, role: 'assistant', content: [{ type: 'text', text: reply }] } });
      say({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: reply,
        session_id: id,
        num_turns: 1,
        ...(uuid === null ? {} : { user_message_uuids: [uuid] }),
      });
      answered = true;
      if (stdinClosed) process.exit(0);
    }, REPLY_DELAY_MS);
  });
  // Claude Code stays up until its stdin closes; the app closes it once the turn ends.
  // A stdin closed before the answer (not how the app sends) waits for the answer first.
  process.stdin.on('end', () => {
    stdinClosed = true;
    if (answered || !started) process.exit(0);
  });
  // Never left running: a run the app forgot ends on its own.
  setTimeout(() => process.exit(0), 60_000).unref();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

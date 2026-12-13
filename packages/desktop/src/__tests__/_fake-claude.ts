// A fake `claude` for tests: it reads its message the way Harbor now sends it, as
// stream-json user lines on stdin (`--input-format stream-json`), never from argv.
// No test ever runs the real Claude Code.

/**
 * The source of a fake `claude` (after its `#!` line). `body` runs once, on the first
 * user line, with `text` (the line's words: its string content, or its last text
 * block), `message` (the parsed line) and `stdin` (the raw line). A body that wants the
 * lines after it calls `onLine((message, text, raw) => ...)`. With stdin closed and
 * nothing left to do, the fake exits, as Claude Code does.
 */
export function fakeClaude(body: string): string {
  return `
const lineText = (message) => {
  const content = message && message.message && message.message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const words = content.filter((block) => block && block.type === 'text').map((block) => block.text);
  return words.length > 0 ? words[words.length - 1] : '';
};
let laterLine = null;
const onLine = (handler) => { laterLine = handler; };
let pendingInput = '';
let started = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pendingInput += chunk;
  let at;
  while ((at = pendingInput.indexOf('\\n')) >= 0) {
    const raw = pendingInput.slice(0, at);
    pendingInput = pendingInput.slice(at + 1);
    let message;
    try { message = JSON.parse(raw); } catch { continue; }
    if (!started) { started = true; firstLine(message, lineText(message), raw); }
    else if (laterLine !== null) laterLine(message, lineText(message), raw);
  }
});
function firstLine(message, text, stdin) {
${body}
}
`;
}

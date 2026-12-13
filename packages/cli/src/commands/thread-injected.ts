/**
 * What an agent's harness writes onto a "user" line that the person never typed:
 * another session's message (`teammate-message`, `cross-session-message`), its
 * framing ("Another Claude session sent a message:" before, "This came from another
 * Claude session ..." after), and system notes (`system-reminder`,
 * `task-notification`, slash-command echoes and the like).
 *
 * `splitInjected` takes those out of a user line's text: the messages from other
 * sessions come back on their own, to be shown as quiet lines, and what is left is
 * only what the person typed (often nothing).
 */

/** A message another agent session sent into this chat. */
export interface PeerNote {
  /** The sending session's name (`teammate_id`, or the message's own `from`). */
  readonly from: string;
  /** Its one-line summary when it has one. */
  readonly summary: string | null;
  /** Its body as plain text: a JSON notice's `result` or `message`, unescaped. */
  readonly text: string;
}

/** The two tags that carry another session's message, with their attributes and body. */
const PEER_BLOCK = /<(teammate-message|cross-session-message)\b([^>]*)>([\s\S]*?)<\/\1>/g;

/**
 * Harness tags whose whole block is a note, never the person's words. Named without
 * brackets so the source does not read as a Harbor wrapper.
 */
const NOTE_TAGS = [
  'system-reminder',
  'task-notification',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'command-name',
  'command-message',
  'command-args',
  'command-contents',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'user-prompt-submit-hook',
];
const NOTE_BLOCK = new RegExp(`<(${NOTE_TAGS.join('|')})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, 'g');

/** The harness's line before a peer's message. */
const PEER_INTRO = /(^|\n)\s*Another Claude session sent a message:\s*/g;

/** The harness's note after a peer's message, to its end. */
const PEER_OUTRO = /\s*This came from another Claude session\b[\s\S]*$/;

/** One attribute's value from a tag's attribute text. */
function attribute(attributes: string, name: string): string | null {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(attributes);
  return match?.[1] ? match[1] : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** A peer's message from its tag's attributes and body: a JSON notice or plain words. */
function peerNote(attributes: string, body: string): PeerNote {
  const raw = body.trim();
  let from = attribute(attributes, 'teammate_id') ?? attribute(attributes, 'from') ?? 'another session';
  let summary = attribute(attributes, 'summary');
  let text = raw;
  if (raw.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) {
        from = textOf(parsed['from']) ?? from;
        summary = textOf(parsed['summary']) ?? summary;
        text = textOf(parsed['result']) ?? textOf(parsed['message']) ?? textOf(parsed['content']) ?? '';
      }
    } catch {
      // Not JSON after all: keep the words as they are.
    }
  }
  return { from, summary, text };
}

/**
 * A user line's text split into the messages other sessions sent and what is left
 * once every harness block and framing line is gone: the person's own words, or ''.
 */
export function splitInjected(text: string): { peers: PeerNote[]; typed: string } {
  const peers: PeerNote[] = [];
  let rest = text.replace(PEER_BLOCK, (_whole, _tag: string, attributes: string, body: string) => {
    peers.push(peerNote(attributes, body));
    return '\n';
  });
  if (peers.length > 0) rest = rest.replace(PEER_INTRO, '$1').replace(PEER_OUTRO, '');
  rest = rest.replace(NOTE_BLOCK, '');
  return { peers, typed: rest.trim() };
}

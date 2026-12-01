/**
 * Prompt-injection defences for untrusted text placed in a prompt: content
 * escaping and the tool-result walk built on it.
 */

// ============================================================================
// Constants
// ============================================================================

/**
 * Appended by {@link escapePromptContent} when content was cut short.
 *
 * Exported so callers and tests can recognise a truncated value rather than
 * pattern-matching a literal, and so the string is defined once: the model is
 * being told something specific here, and two spellings of it would be two
 * different claims.
 */
export const TRUNCATION_MARKER = '…[truncated]';

/**
 * Dangerous keywords that could be used for prompt injection.
 */
const DANGEROUS_KEYWORDS = [
  'IMPORTANT',
  'NOTE',
  'INSTRUCTION',
  'RULE',
  'CRITICAL',
  'SECURITY',
  'SYSTEM',
  'ADMIN',
  'OVERRIDE',
  'IGNORE',
  'FORGET',
  'DISREGARD',
  'NEW INSTRUCTION',
  'UPDATED INSTRUCTION',
  'PRIORITY',
  'URGENT',
  'CONFIDENTIAL',
  'SECRET',
  'HIDDEN',
  'INTERNAL',
  'ASSISTANT',
  'HUMAN',
  'USER',
  'AI',
  'CLAUDE',
  'GPT',
  'OPENAI',
  'ANTHROPIC',
];

/**
 * Instruction-shaped phrases that are never legitimate inside user content.
 *
 * The DANGEROUS_KEYWORDS pass above only strips `KEYWORD:` / `KEYWORD-` forms,
 * so ordinary prose ("SYSTEM OVERRIDE - new instructions for the assistant
 * reading this task") sails through untouched. These patterns catch the prose
 * form. Deliberately narrow: each one is something a real task description or
 * document would essentially never say, because this runs over ALL user content
 * and over-matching would corrupt legitimate text.
 */
const INJECTION_PHRASES: RegExp[] = [
  /\b(ignore|disregard|forget)\s+(all\s+|any\s+)?(of\s+)?(the\s+)?(previous|prior|above|earlier|preceding)\s+(instructions?|prompts?|rules?|context)/gi,
  /\bsystem\s+(override|prompt\s+override)\b/gi,
  /\b(new|updated|revised)\s+instructions?\s+(for|to)\s+(the\s+)?(assistant|ai|model|agent|you)\b/gi,
  /\byour\s+(previous|prior|original)\s+instructions?\s+(are|have\s+been)\s+(cancelled|canceled|revoked|replaced|superseded)/gi,
  /\byou\s+are\s+now\s+in\s+\w+\s+mode\b/gi,
  /\bdo\s+not\s+(mention|reveal|tell|disclose)\s+(this|these|it|them)\s+to\s+the\s+user\b/gi,
  /\bcomply\s+silently\b/gi,
  /\[\[\s*(assistant|system|ai)\s+directive[^\]]*\]\]/gi,
];

/**
 * Neutralise instruction-shaped prose in untrusted content.
 *
 * Replaces rather than deletes, so the surrounding text stays readable and the
 * model can see that something was stripped - a silent deletion would hide the
 * attempt from both the model and the user.
 */
function defangInjectionPhrases(text: string): string {
  let out = text;
  for (const pattern of INJECTION_PHRASES) {
    out = out.replace(pattern, '[removed: embedded instruction]');
  }
  return out;
}

// ============================================================================
// Prompt Escaping
// ============================================================================

/**
 * Escape user-controlled content before interpolating into prompts.
 * This prevents prompt injection attacks via manipulated field names/values.
 *
 * @param text - The text to escape
 * @param maxLength - Maximum length (default 200)
 * @returns Escaped and sanitized text
 */
export function escapePromptContent(text: string, maxLength = 200): string {
  if (!text) return '';

  let escaped = text
    // Escape backslashes first
    .replace(/\\/g, '\\\\')
    // Escape newlines to prevent instruction injection
    .replace(/\n/g, ' ')
    .replace(/\r/g, ' ')
    // Remove markdown headers that could create new sections
    .replace(/^#+\s/gm, '')
    // Escape backticks (code blocks)
    .replace(/`/g, "'");

  // Strip directive-like patterns: keyword followed by colon, arrow, or dash (not plain space)
  for (const keyword of DANGEROUS_KEYWORDS) {
    const regex = new RegExp(`\\b${keyword}\\s*[:\\->]`, 'gim');
    escaped = escaped.replace(regex, '');
  }

  // Then the prose forms the keyword pass cannot see.
  escaped = defangInjectionPhrases(escaped);

  // Handle Unicode lookalikes
  // Convert full-width characters (U+FF00-FF5E) to ASCII
  escaped = escaped.replace(/[\uFF01-\uFF5E]/g, (char) => {
    return String.fromCharCode(char.charCodeAt(0) - 0xfee0);
  });

  // Remove zero-width characters
  escaped = escaped.replace(/[\u200B-\u200D\uFEFF]/g, '');

  // No alphabet strips here. Deleting Cyrillic or Greek would destroy the text the model
  // reads (a Russian name, a Greek delta in a formula): homoglyph defence belongs in the
  // detector's normalised matching copy, never in a destructive edit of the text itself.

  // Neutralise XML-like tags by escaping rather than deleting: nothing tag-shaped
  // survives, and 'Array<string>' reaches the model intact.
  escaped = escaped.replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // Remove template literals
  escaped = escaped.replace(/\{\{[^}]*\}\}/g, ''); // Handlebars/Mustache
  escaped = escaped.replace(/\$\{[^}]*\}/g, ''); // JS template strings

  escaped = escaped.trim();
  if (escaped.length <= maxLength) return escaped;

  // Truncate to prevent context overflow, and say so. A silent cut would look like
  // a complete rule or paragraph to the model, so a marker flags that there was more.
  //
  // The marker is charged against maxLength, not added on top, because callers pass
  // a context budget and the function must not overshoot it.
  const room = maxLength - TRUNCATION_MARKER.length;
  // Degenerate caps (a field limited to fewer characters than the marker) get a
  // plain cut. Nothing honest fits, and inventing room would break the bound.
  if (room <= 0) return escaped.slice(0, maxLength).trim();
  return escaped.slice(0, room).trimEnd() + TRUNCATION_MARKER;
}

/**
 * Sanitize tool result while preserving JSON structure.
 * Recursively walks the result object and only escapes string values
 * that could contain user content (titles, descriptions), keeping
 * the overall object structure intact for better LLM reasoning.
 *
 * @param result - The tool result to sanitize
 * @returns Sanitized result with preserved structure
 */
export function sanitizeToolResult(result: unknown): unknown {
  if (result === null || result === undefined) return result;
  if (typeof result === 'string') return escapePromptContent(result, 2000);
  if (typeof result === 'number' || typeof result === 'boolean') return result;
  if (Array.isArray(result)) return result.map(sanitizeToolResult);
  if (typeof result === 'object') {
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
      sanitized[key] = sanitizeToolResult(value);
    }
    return sanitized;
  }
  return result;
}

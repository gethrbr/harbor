/**
 * What a dropzone says when it refuses files.
 *
 * react-dropzone hands refused files to `onDropRejected` and to nothing
 * else, and no dropzone in the app passed one: a file over the size limit or of
 * a type Harbor does not read was dropped, the drop target lit up, and nothing
 * happened. This builds the one toast a refused drop gets, from the dropzone's
 * own `accept` and `maxSize`, so the sentence cannot promise a limit the
 * dropzone does not enforce.
 */
import { ErrorCode, type Accept, type FileRejection } from "react-dropzone";

import { formatBytes } from "@/lib/utils/format-bytes";

/** The checks the dropzone ran, passed exactly as it was configured. */
export interface DropRules {
  accept?: Accept;
  /** Bytes. */
  maxSize?: number;
  /** 1 for a `multiple: false` dropzone. */
  maxFiles?: number;
}

/** One toast names at most this many files; the rest are counted. */
const MAX_NAMED = 3;

/** In the order the sentences are said. A wrong type outranks its size. */
const REASONS = [
  ErrorCode.FileInvalidType,
  ErrorCode.FileTooLarge,
  ErrorCode.TooManyFiles,
] as const;

type Reason = (typeof REASONS)[number] | "other";

function reasonOf(rejection: FileRejection): Reason {
  const codes = rejection.errors.map((error) => error.code);
  return REASONS.find((code) => codes.includes(code)) ?? "other";
}

/** "a", "a and b", "a, b and c". */
function joinWithAnd(parts: readonly string[], conjunction = "and"): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} ${conjunction} ${parts.at(-1)}`;
}

function sentence(
  reason: Reason,
  subject: string,
  plural: boolean,
  rules: DropRules,
): string {
  switch (reason) {
    case ErrorCode.FileInvalidType: {
      const extensions = [...new Set(Object.values(rules.accept ?? {}).flat())];
      const use =
        extensions.length > 0 ? ` Use ${joinWithAnd(extensions, "or")}.` : "";
      return plural
        ? `${subject} aren't file types Harbor reads.${use}`
        : `${subject} isn't a file type Harbor reads.${use}`;
    }
    case ErrorCode.FileTooLarge:
      return rules.maxSize === undefined
        ? `${subject} ${plural ? "are" : "is"} too large.`
        : `${subject} ${plural ? "are" : "is"} over ${formatBytes(rules.maxSize)}.`;
    case ErrorCode.TooManyFiles:
      return rules.maxFiles === undefined || rules.maxFiles === 1
        ? `${subject} ${plural ? "weren't" : "wasn't"} added. Add one file at a time.`
        : `${subject} ${plural ? "weren't" : "wasn't"} added. Add up to ${rules.maxFiles} files at a time.`;
    case "other":
      return `${subject} couldn't be added.`;
  }
}

/**
 * The toast for one refused drop: a sentence per reason, naming up to three
 * files across all of them and counting the rest.
 *
 * "notes.pdf is over 10 MB."
 * "a.pdf, b.pdf, c.pdf and 2 more are over 10 MB."
 * "design.sketch isn't a file type Harbor reads. Use .md, .txt or .pdf."
 */
export function describeRejectedFiles(
  rejections: readonly FileRejection[],
  rules: DropRules,
): string {
  const byReason = new Map<Reason, string[]>();
  for (const rejection of rejections) {
    const reason = reasonOf(rejection);
    byReason.set(reason, [
      ...(byReason.get(reason) ?? []),
      rejection.file.name,
    ]);
  }

  let budget = MAX_NAMED;
  const sentences: string[] = [];
  for (const reason of [...REASONS, "other" as const]) {
    const names = byReason.get(reason);
    if (!names) continue;

    const named = names.slice(0, budget);
    budget -= named.length;
    const more = names.length - named.length;
    const subject =
      named.length === 0
        ? `${more} more ${more === 1 ? "file" : "files"}`
        : joinWithAnd(more > 0 ? [...named, `${more} more`] : named);

    sentences.push(sentence(reason, subject, names.length > 1, rules));
  }

  return sentences.join(" ");
}

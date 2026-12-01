// The receipt under a rule an agent captured, as `SourceQuote` is the receipt
// under one an extractor read out of a document.
//
// Deliberately the same shape as `SourceQuote`: quote first in a left rule,
// then where it came from, quiet. A reviewer should not have to learn two
// receipts, and a plausible-sounding rule with no quote is the row to slow
// down on.

import { FileText, MessageSquareQuote, Quote } from "lucide-react";

import { UNNAMED_PERSON } from "@/lib/edition-copy";

/**
 * The person's own line, under a rule they stated to their agent
 * ("What the row carries"). The same left-rule
 * receipt as a snippet, because it answers the same question: what is this
 * rule resting on. Here the answer is a person's own words, which is why the
 * name comes with it.
 *
 * Shared by the review row and the rule drawer on `/knowledge`: a person-stated
 * rule goes live without visiting the queue, so the drawer is where most
 * people will meet it.
 */
export function StatedByQuote({
  words,
  saidBy,
  saidIn,
  saidOn,
}: {
  words: string;
  saidBy?: string | null;
  /** The agent it was said to, by product name ("Claude Code"). */
  saidIn?: string | null;
  saidOn?: string | null;
}) {
  const day = saidOn
    ? new Date(saidOn).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
      })
    : null;
  const byline = [`said by ${saidBy || UNNAMED_PERSON}`];
  if (saidIn) byline.push(`in ${saidIn}`);
  if (day) byline.push(`on ${day}`);

  return (
    <div className="border-l-2 border-border pl-3">
      <p className="whitespace-pre-wrap text-xs italic leading-relaxed text-text-secondary">
        &ldquo;{words}&rdquo;
      </p>
      <p className="mt-1.5 flex items-center gap-1.5 text-xs text-text-tertiary">
        <MessageSquareQuote className="size-3 shrink-0" />
        {byline.join(" ")}
      </p>
    </div>
  );
}

/**
 * What the agent said it was looking at. Never editable, for the reason
 * `SourceQuote` gives: evidence you can edit is not evidence.
 *
 * `atomIds` are not rendered as links: a chip that navigates away mid-triage
 * costs the reviewer their place in the queue. The count is the useful part,
 * and it is said in words.
 */
export function CaptureEvidence({
  evidence,
  saidBy,
  saidOn,
}: {
  evidence: {
    files?: string[];
    snippets?: string[];
    atomIds?: string[];
    statedBy?: string;
  };
  /** Who recorded it, named under `statedBy` when a person stated the rule. */
  saidBy?: string | null;
  /** When it was recorded, ISO. */
  saidOn?: string | null;
}) {
  const files = evidence.files ?? [];
  const snippets = evidence.snippets ?? [];
  const atomCount = evidence.atomIds?.length ?? 0;
  const statedBy = evidence.statedBy;
  const rest = files.length + snippets.length + atomCount;

  if (statedBy && rest === 0) {
    return <StatedByQuote words={statedBy} saidBy={saidBy} saidOn={saidOn} />;
  }

  return (
    <div className="flex flex-col gap-3">
      {statedBy && (
        <StatedByQuote words={statedBy} saidBy={saidBy} saidOn={saidOn} />
      )}
      <AgentReceipt
        files={files}
        snippets={snippets}
        atomCount={atomCount}
        quotedByPerson={Boolean(statedBy)}
      />
    </div>
  );
}

function AgentReceipt({
  files,
  snippets,
  atomCount,
  quotedByPerson,
}: {
  files: string[];
  snippets: string[];
  atomCount: number;
  quotedByPerson: boolean;
}) {
  return (
    <div className="border-l-2 border-border pl-3">
      {snippets.map((snippet, index) => (
        <p
          key={index}
          className="whitespace-pre-wrap text-xs italic leading-relaxed text-text-secondary [&:not(:first-child)]:mt-2"
        >
          &ldquo;{snippet}&rdquo;
        </p>
      ))}

      {snippets.length === 0 && !quotedByPerson && (
        // Said plainly rather than hidden, exactly as the document receipt says
        // it: an agent that cited files and quoted nothing is worth noticing.
        // Not said under a person's own words, which are the quote.
        <p className="flex items-center gap-1.5 text-xs text-text-tertiary">
          <Quote className="size-3 shrink-0" />
          The agent cited no quote for this one.
        </p>
      )}

      {files.map((file) => {
        const cut = file.lastIndexOf("/");
        const dir = cut === -1 ? "" : file.slice(0, cut + 1);
        const name = cut === -1 ? file : file.slice(cut + 1);
        return (
          <p
            key={file}
            className="mt-1.5 flex min-w-0 items-center gap-x-1.5 text-xs text-text-tertiary"
          >
            <FileText className="size-3 shrink-0" />
            {/* The directory truncates and the filename never does. Plain
                `truncate` over the whole path clips the tail, which on a repo
                path is the part that identifies the file. */}
            <span className="flex min-w-0 items-baseline">
              <span className="truncate">{dir}</span>
              <span className="shrink-0">{name}</span>
            </span>
          </p>
        );
      })}

      {atomCount > 0 && (
        <p className="mt-1.5 text-xs text-text-tertiary">
          Rested on {atomCount} existing {atomCount === 1 ? "rule" : "rules"} it
          was served.
        </p>
      )}
    </div>
  );
}

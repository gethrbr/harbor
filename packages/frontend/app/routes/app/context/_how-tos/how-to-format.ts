import { formatDistanceToNow } from "date-fns";

import type {
  HowToAuthor,
  HowToHeldReason,
  HowToRevision,
} from "@/lib/api/how-tos";
import { OTHERS_PAGE_REASON } from "@/lib/edition-copy";

/** `UserAvatar` reads `avatar`; the contract sends `avatarUrl`. */
export function avatarUser(author: HowToAuthor): {
  name: string;
  avatar: string | null;
} {
  return { name: author.name, avatar: author.avatarUrl };
}

/** "3 days ago". The exact time goes in the cell's `title`. */
export function timeAgo(iso: string): string {
  return formatDistanceToNow(new Date(iso), { addSuffix: true });
}

/** "2 times", "1 time". */
export function times(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "time" : "times"}`;
}

/** What a held edit adds, finishing "it adds ...". */
export const HELD_REASON_TEXT: Record<
  Exclude<HowToHeldReason, "others_page">,
  string
> = {
  url: "a link",
  install: "an install or download step",
  shell: "a risky shell command",
  secret: "something that looks like a secret (it was redacted)",
};

/** Why a version waits for a person, as the end of "Version N waits for a person because ...". */
export function heldBecause(reason: HowToHeldReason | null): string {
  if (reason === "others_page") return OTHERS_PAGE_REASON;
  if (reason === null) return "it needs a person to approve it";
  return `it adds ${HELD_REASON_TEXT[reason]}`;
}

/** Who saved a version: the person it ran as. */
export function revisionAuthorName(revision: HowToRevision): string {
  return revision.author?.name ?? "Unknown";
}

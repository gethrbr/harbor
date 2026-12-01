// One place that says what a KIND looks like.
//
// Colour is meaning here, which is the only reason it is allowed.
// `knowledge-row.tsx` shows no colour that varies with nothing; kind is the
// opposite case: it varies on every row and it is the first thing a reader
// filters by, so seven kinds in one grey would hide it. The hues live in `app.css` as
// `--atom-*` beside the existing `--kind-*` issue-kind pairs, so this file
// holds no colour of its own, only the assignment.
//
// The class strings must stay literal. Tailwind's JIT scans source text,
// so an interpolated `text-[hsl(var(--atom-${kind}-text))]` would compile to
// nothing. Every value below is written out for that reason, not by accident.

import {
  AlertTriangle,
  BookOpen,
  FileText,
  ListOrdered,
  PenLine,
  Pin,
  Repeat2,
  type LucideIcon,
} from "lucide-react";

import type { KnowledgeRowKind } from "./knowledge-rows";

/** Every kind a badge can name. */
export type BadgeKind = KnowledgeRowKind;

export const KIND_ICON: Readonly<Record<BadgeKind, LucideIcon>> = {
  RULE: PenLine,
  // Was `PenLine` too - the same glyph for two different kinds, in a column
  // whose entire job is to tell them apart.
  PATTERN: Repeat2,
  GOTCHA: AlertTriangle,
  ALWAYS_ON: Pin,
  MEMORY: BookOpen,
  SOURCE: FileText,
  HOW_TO: ListOrdered,
};

/** Ink - for the icon and the label in the list's Kind column. */
export const KIND_TEXT: Readonly<Record<BadgeKind, string>> = {
  RULE: "text-[hsl(var(--atom-rule-text))]",
  PATTERN: "text-[hsl(var(--atom-pattern-text))]",
  GOTCHA: "text-[hsl(var(--atom-gotcha-text))]",
  ALWAYS_ON: "text-[hsl(var(--atom-always-on-text))]",
  MEMORY: "text-[hsl(var(--atom-memory-text))]",
  SOURCE: "text-[hsl(var(--atom-source-text))]",
  HOW_TO: "text-[hsl(var(--atom-how-to-text))]",
};

/** Tint - for the eyebrow chip a detail drawer wears in its header. */
export const KIND_TINT: Readonly<Record<BadgeKind, string>> = {
  RULE: "bg-[hsl(var(--atom-rule-bg))]",
  PATTERN: "bg-[hsl(var(--atom-pattern-bg))]",
  GOTCHA: "bg-[hsl(var(--atom-gotcha-bg))]",
  ALWAYS_ON: "bg-[hsl(var(--atom-always-on-bg))]",
  MEMORY: "bg-[hsl(var(--atom-memory-bg))]",
  SOURCE: "bg-[hsl(var(--atom-source-bg))]",
  HOW_TO: "bg-[hsl(var(--atom-how-to-bg))]",
};

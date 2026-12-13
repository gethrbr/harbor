/**
 * An agent's words as the chat shows them. GitHub-style Markdown (tables, task
 * lists, strikethrough, bare links) with a single line break kept as one, since
 * agents write for a terminal where it shows. Never raw HTML, never a Markdown
 * image (a remote URL); an image file on this computer that a paragraph names
 * shows as a card under it (`file-preview.tsx`).
 *
 * A Harbor handoff note in a reply (between the hooks' marker lines) shows as a
 * card of its own, without the markers.
 */
import { memo, useContext, useEffect, useMemo, useState } from "react";

import { Check, Copy, NotebookPen } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

import { copyText } from "@/lib/copy-text";
import { cn } from "@/lib/utils";

import { ChatFolderContext, InlineCode } from "./file-link";
import { ImagePreviews, imagePathsIn, type PathNode } from "./file-preview";
import { Mark } from "./memory-lines";

/** The hooks' marker lines around a handoff note (cli `_handoff.mjs`). */
export const NOTE_START = "=== HARBOR HANDOFF ===";
export const NOTE_END = "=== END HANDOFF ===";

/** A table's cells: room on both sides, a hairline under each row. */
const CELL = "border-b border-border px-3 py-1.5 align-top";

/**
 * A table in its own frame. A table wider than the reply scrolls sideways
 * inside the frame, never the chat. Rows sit on hairlines, the header reads
 * quieter than the data, and digits line up.
 */
function Table({
  node: _node,
  dir,
  ...props
}: React.ComponentProps<"table"> & { node?: unknown }): React.ReactElement {
  return (
    <div
      // The frame takes the table's direction, so a Hebrew table starts at
      // the right and scrolls from there.
      dir={dir}
      // Chromium makes a scrolling box a Tab stop of its own, so a wide
      // table scrolls from the keyboard without a tabIndex on every table.
      data-reply-table=""
      className="quiet-scrollbar my-3 w-fit max-w-full overflow-x-auto rounded-lg border border-border [&[dir=rtl]]:ml-auto"
    >
      <table
        {...props}
        dir={dir}
        className="border-collapse text-xs tabular-nums [&_tbody_tr:last-child_td]:border-b-0"
      />
    </div>
  );
}

function HeaderCell({
  node: _node,
  className,
  ...props
}: React.ComponentProps<"th"> & { node?: unknown }): React.ReactElement {
  return (
    <th
      {...props}
      className={cn(
        CELL,
        "whitespace-nowrap text-start text-2xs font-medium text-text-secondary",
        className,
      )}
    />
  );
}

function Cell({
  node: _node,
  className,
  ...props
}: React.ComponentProps<"td"> & { node?: unknown }): React.ReactElement {
  return <td {...props} className={cn(CELL, "text-start", className)} />;
}

/** The image files a block names, for its cards; none without the app. */
function useImagePaths(node: unknown): string[] {
  const folder = useContext(ChatFolderContext);
  return useMemo(
    () =>
      node && typeof node === "object"
        ? imagePathsIn(node as PathNode, folder)
        : [],
    [node, folder],
  );
}

/**
 * The agent's own line after Harbor's capture pass, `Harbor: saved "<title>"`
 * (the words the pass asks it to reply with). Read as a plain sentence it was
 * easy to miss, so it shows as Harbor's card with what was saved.
 */
const SAVED_LINE = /^\s*Harbor:\s+saved\s+["\u201c](.+?)["\u201d]\.?\s*$/;

/** The title in a `Harbor: saved "<title>"` line, or null for any other paragraph. */
export function savedTitle(text: string): string | null {
  const match = SAVED_LINE.exec(text);
  return match ? match[1].trim() : null;
}

/**
 * The agent's sign-off, `harbor-applied: #3` (or `#3, #7`): the rules from
 * Harbor's recall it says helped this answer. As a raw line it read like a
 * stray code; it shows as Harbor's quiet mark instead.
 */
const APPLIED_LINE = /^\s*harbor-applied:\s*((?:#\d+[\s,]*)+)\.?\s*$/i;

/** The rule numbers in a `harbor-applied:` line, or null for any other paragraph. */
export function appliedRules(text: string): number[] | null {
  const match = APPLIED_LINE.exec(text);
  if (!match) return null;
  return [...match[1].matchAll(/#(\d+)/g)].map((found) => Number(found[1]));
}

function UsedFromHarbor({
  numbers,
}: {
  numbers: readonly number[];
}): React.ReactElement {
  const count = numbers.length;
  return (
    <div
      className="my-1 flex w-fit items-center gap-2 text-xs text-text-tertiary"
      title={`The agent said ${count === 1 ? "this rule" : "these rules"} from Harbor helped this answer (${numbers.map((n) => `#${n}`).join(", ")}). The Memory tab shows each rule it was given.`}
    >
      <Mark />
      <span>Used {count === 1 ? "a rule" : `${count} rules`} from Harbor</span>
    </div>
  );
}

function SavedToHarbor({ title }: { title: string }): React.ReactElement {
  return (
    <div className="my-1 flex w-fit max-w-full items-start gap-2.5 rounded-lg border border-border bg-muted px-3 py-2">
      <Mark />
      <div className="min-w-0">
        <div className="text-xs text-text-tertiary">Saved to Harbor</div>
        <div dir="auto" className="text-[13px] leading-5 text-text-primary">
          {title}
        </div>
      </div>
    </div>
  );
}

/** A paragraph, then a card for each image file it names. */
function Paragraph({
  node,
  ...props
}: React.ComponentProps<"p"> & { node?: unknown }): React.ReactElement {
  const paths = useImagePaths(node);
  const words = node ? textOf(node as HastNode) : "";
  const saved = savedTitle(words);
  if (saved !== null) return <SavedToHarbor title={saved} />;
  const used = appliedRules(words);
  if (used !== null) return <UsedFromHarbor numbers={used} />;
  if (paths.length === 0) return <p {...props} />;
  return (
    <>
      <p {...props} />
      <ImagePreviews
        paths={paths}
        dir={directionOf(wordsOf(node as HastNode))}
      />
    </>
  );
}

/** A list item, with a card for each image file its own line names. */
function ListItem({
  node,
  children,
  ...props
}: React.ComponentProps<"li"> & { node?: unknown }): React.ReactElement {
  const paths = useImagePaths(node);
  return (
    <li {...props}>
      {children}
      <ImagePreviews paths={paths} />
    </li>
  );
}

/**
 * A code block with a Copy button in its corner, shown on hover or focus.
 * A block with no language is words to paste somewhere (a post, a reply):
 * it wraps, so the whole of it reads without scrolling sideways.
 */
function CodeBlock({
  node,
  className,
  ...props
}: React.ComponentProps<"pre"> & { node?: unknown }): React.ReactElement {
  const text = node ? textOf(node as HastNode).replace(/\n$/, "") : "";
  const code = node
    ? (node as HastNode).children?.find((child) => child.tagName === "code")
    : undefined;
  const classes = code?.properties?.["className"];
  const language =
    Array.isArray(classes) &&
    classes.some((name) => String(name).startsWith("language-"));
  return (
    <div className="group/code relative">
      <pre
        {...props}
        className={cn(
          className,
          !language &&
            "whitespace-pre-wrap break-words [&>code]:whitespace-pre-wrap",
        )}
      />
      <CopyCode text={text} />
    </div>
  );
}

function CopyCode({ text }: { text: string }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      aria-label={copied ? "Copied" : "Copy"}
      title={copied ? "Copied" : "Copy"}
      onClick={() => {
        void copyText(text).then(
          () => setCopied(true),
          () => setCopied(false),
        );
      }}
      className={cn(
        "absolute right-2 top-2 grid size-7 place-items-center rounded-md border border-border bg-background/80 text-text-tertiary opacity-0 backdrop-blur-sm transition-opacity hover:text-text-primary focus-visible:opacity-100 group-hover/code:opacity-100",
        copied && "opacity-100",
      )}
    >
      {copied ? (
        <Check aria-hidden className="size-3.5" />
      ) : (
        <Copy aria-hidden className="size-3.5" />
      )}
    </button>
  );
}

const PARTS = {
  img: (): null => null,
  pre: CodeBlock,
  code: InlineCode,
  p: Paragraph,
  li: ListItem,
  table: Table,
  th: HeaderCell,
  td: Cell,
};
const REMARK = [remarkGfm, remarkBreaks];

type RehypePlugins = React.ComponentProps<
  typeof ReactMarkdown
>["rehypePlugins"];

/** A hast node, as far as the table step reads it. */
interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/**
 * A number as a table cell holds one: "42", "-3.5", "1,204", "$12", "87%",
 * "120 ms", "2.4x", "+18". Words with a digit in them ("v2", "3 files") are not.
 */
const NUMBER =
  /^[-+\u2212~\u2248]?[$\u20ac\u00a3]?\d[\d,]*(\.\d+)?\s?(%|ms|s|m|h|x|\u00d7|k|K|M|B|KB|MB|GB|TB)?$/;

function textOf(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(textOf).join("");
}

function elements(node: HastNode, tag: string): HastNode[] {
  const found: HastNode[] = [];
  for (const child of node.children ?? []) {
    if (child.type !== "element") continue;
    if (child.tagName === tag) found.push(child);
    else if (tag === "tr" && child.tagName !== "table") {
      found.push(...elements(child, tag));
    }
  }
  return found;
}

function cellsOf(row: HastNode): HastNode[] {
  return (row.children ?? []).filter(
    (cell) => cell.tagName === "td" || cell.tagName === "th",
  );
}

/** The longest cell a column can hold and still never wrap. */
const SHORT = 16;

/** How one column of a table lays out. */
function isNumbers(values: string[]): boolean {
  return values.length > 0 && values.every((v) => NUMBER.test(v));
}

function columnClasses(values: string[], longest: number): string[] {
  // Numbers sit at the end of the line (the right, or the left in a
  // right-to-left table) and never break, so digits line up.
  if (isNumbers(values)) return ["text-end", "whitespace-nowrap"];
  // A short value ("12-06", "Gemini CLI") breaking over two lines reads as
  // two values; it stays whole.
  if (longest <= SHORT) return ["whitespace-nowrap"];
  // Long text wraps, but not into a column a word wide: past this a table
  // scrolls sideways in its frame instead of crushing.
  return ["min-w-[10rem]"];
}

/** Lay out each column of a table by what its cells hold. */
function markColumns(table: HastNode): void {
  const rows = elements(table, "tr");
  const body = rows.filter((row) =>
    cellsOf(row).some((c) => c.tagName === "td"),
  );
  const width = Math.max(0, ...rows.map((row) => cellsOf(row).length));
  for (let column = 0; column < width; column++) {
    const texts = (list: HastNode[]): string[] =>
      list.map((row) =>
        textOf(cellsOf(row)[column] ?? { type: "text" }).trim(),
      );
    const values = texts(body).filter((value) => value !== "");
    const longest = Math.max(0, ...texts(rows).map((value) => value.length));
    const classes = columnClasses(values, longest);
    // A number reads left to right even in a Hebrew table ("~138M", not
    // "138M~"). Its cell gets dir="ltr", which would turn its `text-end` to
    // the right, so it says the table's end side by name.
    const numbers = isNumbers(values);
    const tableEnd =
      table.properties?.dir === "rtl" ? "text-left" : "text-right";
    for (const row of rows) {
      const cell = cellsOf(row)[column];
      if (!cell) continue;
      // A column the writer aligned on purpose (`:--`) keeps its alignment.
      const own = cell.properties?.align
        ? classes.filter((name) => name !== "text-end")
        : classes;
      if (!numbers || cell.tagName !== "td") {
        cell.properties = { ...cell.properties, className: own };
        continue;
      }
      cell.properties = {
        ...cell.properties,
        dir: "ltr",
        className: own.map((name) => (name === "text-end" ? tableEnd : name)),
      };
    }
  }
}

/**
 * Blocks that take their own direction from their first strong letter, so a
 * Hebrew paragraph reads right to left next to an English one in the same
 * reply.
 */
const OWN_DIRECTION = new Set(["p", "li", "h1", "h2", "h3", "h4", "h5", "h6"]);

/**
 * Blocks whose direction is read here from their words. The browser's
 * dir="auto" skips children that carry a dir of their own, so a list of
 * dir="auto" items, or a table, would always come out left to right. A list
 * sets the side of its bullets and indent, a table the order of its columns
 * (its cells follow it, so each column lines up on one side), a quote the
 * side of its rule.
 */
const READ_DIRECTION = new Set(["ul", "ol", "table", "blockquote"]);

/** Code reads left to right inside any paragraph. */
const LEFT_TO_RIGHT = new Set(["pre", "code"]);

const LETTER = /\p{L}/u;
const RIGHT_TO_LEFT =
  /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;

/** The words of a block, without its code. */
function wordsOf(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  if (node.tagName && LEFT_TO_RIGHT.has(node.tagName)) return "";
  return (node.children ?? []).map(wordsOf).join("");
}

/** "rtl" when the first letter is Hebrew, Arabic and the like, else "ltr". */
export function directionOf(text: string): "rtl" | "ltr" {
  for (const char of text) {
    if (LETTER.test(char)) return RIGHT_TO_LEFT.test(char) ? "rtl" : "ltr";
  }
  return "ltr";
}

function walk(node: HastNode): void {
  for (const child of node.children ?? []) {
    if (child.type !== "element") continue;
    const tag = child.tagName ?? "";
    if (OWN_DIRECTION.has(tag)) {
      child.properties = { ...child.properties, dir: "auto" };
    } else if (READ_DIRECTION.has(tag)) {
      child.properties = {
        ...child.properties,
        dir: directionOf(wordsOf(child)),
      };
    } else if (LEFT_TO_RIGHT.has(tag)) {
      child.properties = { ...child.properties, dir: "ltr" };
    }
    if (tag === "table") markColumns(child);
    walk(child);
  }
}

/**
 * A rehype step for how a reply lays out: each block's direction, and the
 * columns of every table.
 */
export function rehypeReplyLayout() {
  return (tree: HastNode): void => walk(tree);
}

/** A reply cut around its handoff note: the words before, the note, the words after. */
export interface ReplyPieces {
  before: string;
  note: string | null;
  after: string;
}

/** Cut `text` around the first handoff note; a note still being written runs to the end. */
export function splitHandoffNote(text: string): ReplyPieces {
  const start = text.indexOf(NOTE_START);
  if (start === -1) return { before: text, note: null, after: "" };
  const bodyAt = start + NOTE_START.length;
  const end = text.indexOf(NOTE_END, bodyAt);
  return {
    before: text.slice(0, start).trimEnd(),
    note: text.slice(bodyAt, end === -1 ? undefined : end).trim(),
    after: end === -1 ? "" : text.slice(end + NOTE_END.length).trimStart(),
  };
}

function Markdown({
  text,
  rehypePlugins,
}: {
  text: string;
  rehypePlugins?: RehypePlugins;
}): React.ReactElement | null {
  const plugins = useMemo(
    () => [rehypeReplyLayout, ...(rehypePlugins ?? [])] as RehypePlugins,
    [rehypePlugins],
  );
  if (text.trim() === "") return null;
  return (
    <ReactMarkdown
      components={PARTS}
      remarkPlugins={REMARK}
      rehypePlugins={plugins}
    >
      {text}
    </ReactMarkdown>
  );
}

/** The note as a card: what the next chat will be told. */
function HandoffNote({
  text,
  rehypePlugins,
}: {
  text: string;
  rehypePlugins?: RehypePlugins;
}): React.ReactElement {
  return (
    <section
      aria-label="Handoff note"
      className="my-4 rounded-lg border border-border bg-muted/40 px-4 py-3 [&_h2]:mt-4 [&_h2]:text-sm first:[&_h2]:mt-0"
    >
      <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-text-tertiary">
        <NotebookPen aria-hidden className="size-3.5" />
        Handoff note
      </p>
      <Markdown text={text} rehypePlugins={rehypePlugins} />
    </section>
  );
}

/** A reply's Markdown; `rehypePlugins` is for the live stream's caret. */
export const ReplyMarkdown = memo(function ReplyMarkdown({
  text,
  className,
  rehypePlugins,
}: {
  text: string;
  className?: string;
  rehypePlugins?: RehypePlugins;
}): React.ReactElement {
  const pieces = useMemo(() => splitHandoffNote(text), [text]);
  // The caret belongs at the end of the words being written, which is the
  // note while it is still open and the last piece otherwise.
  const noteOpen = pieces.note !== null && pieces.after === "";
  return (
    // No direction here: each paragraph, item and cell takes its own.
    <div className={cn(className)}>
      <Markdown
        text={pieces.before}
        rehypePlugins={pieces.note === null ? rehypePlugins : undefined}
      />
      {pieces.note !== null && (
        <HandoffNote
          text={pieces.note}
          rehypePlugins={noteOpen ? rehypePlugins : undefined}
        />
      )}
      {!noteOpen && pieces.after !== "" && (
        <Markdown text={pieces.after} rehypePlugins={rehypePlugins} />
      )}
    </div>
  );
});

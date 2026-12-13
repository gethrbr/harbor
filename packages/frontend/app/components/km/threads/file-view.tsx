/**
 * A file an agent named, shown beside the chat: Cmd+click on `POSTS.md` in a
 * reply opens it here instead of in the editor, so the chat stays in view.
 *
 * It takes the right column's place with a head of its own: the file's name,
 * its path from the chat's folder in quiet meta, then Raw (Markdown and CSV),
 * "Open in Cursor", "Show in Finder" and Close. Esc closes it and puts focus
 * back in the chat's box.
 *
 * Markdown is drawn the way a reply is (tables, right-to-left text), CSV as a
 * table, an image whole, any other text as numbered lines in the data face.
 * The words come from the desktop app (`readTextFile`), which reads only a
 * plain text file of at most 2 MB; while the view is open the file is asked
 * for again every few seconds with its mtime, so an agent's edit shows up and
 * an unchanged file costs one stat. A read that takes over 150 ms draws a
 * skeleton; a failure says what went wrong and the way out.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import { motion, useReducedMotion } from "framer-motion";
import { FolderOpen, SquareArrowOutUpRight, X } from "lucide-react";

import { harborBridge } from "@/components/km/bridge";
import { useEditors } from "@/components/km/open-file";
import { KM_FOCUS } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { showInFileManager, thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

import { fileViewKind, type FileViewKind } from "./file-kind";
import { ChatFolderContext, FileViewContext, openFile } from "./file-link";
import {
  type FileImageReply,
  type TextFileProblem,
  type TextFileReply,
  threadsBridge,
} from "./model";
import { FADE } from "./motion";
import { openInEditor, OpenInEditorButton } from "./open-in-editor";
import { PANEL_ACTION, PanelEmpty, PanelScroll } from "./panel-frame";
import { ReplyMarkdown } from "./reply-markdown";
import { REPLY_TEXT } from "./thread-view";

/** The column's width with a file open, docked and floating. */
export const FILE_WIDTH = 560;
export const FILE_FLOATING_WIDTH = 600;

/** How often an open file is asked for again (one stat when unchanged). */
const RECHECK_MS = 3000;
/** A read quicker than this draws no skeleton at all. */
const SKELETON_AFTER_MS = 150;
/** Lines drawn at first, and added by each "Show more". */
export const LINE_PAGE = 2000;
/** Rows a CSV table draws; the rest is in Raw. */
export const CSV_ROWS = 500;

/** The file's own name: "POSTS.md". */
function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The path as the chat sees it: from its folder when inside it, else whole. */
export function shownPath(path: string, folder: string | null): string {
  if (folder && path.startsWith(`${folder.replace(/\/$/, "")}/`)) {
    return path.slice(folder.replace(/\/$/, "").length + 1);
  }
  return path;
}

/** The folder a file sits in, so a path inside it reads from there. */
function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

type Read<T> =
  | { readonly state: "loading" }
  | { readonly state: "shown"; readonly value: T }
  | {
      readonly state: "failed";
      readonly problem: TextFileProblem;
      readonly error: string;
    };

type Ask<T> = (
  path: string,
  mtimeMs: number | undefined,
) => Promise<
  | { ok: true; mtimeMs: number; value: T }
  | { ok: true; mtimeMs: number; unchanged: true }
  | { ok: false; problem: TextFileProblem; error: string }
>;

/**
 * `path` read through `ask`, and again every few seconds and when the window
 * comes back to the front, each time with the mtime last seen so an unchanged
 * file is not sent again.
 */
function useFileRead<T>(path: string, ask: Ask<T> | null): Read<T> {
  const [read, setRead] = useState<Read<T>>({ state: "loading" });
  useEffect(() => {
    if (!ask) return;
    let live = true;
    let seen: number | undefined;
    let busy = false;
    setRead({ state: "loading" });
    const check = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        const reply = await ask(path, seen);
        if (!live) return;
        if (!reply.ok) {
          seen = undefined;
          setRead({
            state: "failed",
            problem: reply.problem,
            error: reply.error,
          });
          return;
        }
        if ("unchanged" in reply) return;
        seen = reply.mtimeMs;
        setRead({ state: "shown", value: reply.value });
      } catch (failure) {
        if (!live) return;
        setRead({
          state: "failed",
          problem: "unreadable",
          error: failure instanceof Error ? failure.message : String(failure),
        });
      } finally {
        busy = false;
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), RECHECK_MS);
    const onFocus = (): void => void check();
    window.addEventListener("focus", onFocus);
    return () => {
      live = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [path, ask]);
  return read;
}

const askText: Ask<string> = async (path, mtimeMs) => {
  const read = threadsBridge()?.readTextFile;
  if (!read) {
    return {
      ok: false,
      problem: "unreadable",
      error: "This Harbor app is too old to show files.",
    };
  }
  const reply: TextFileReply = await read({ path, mtimeMs });
  if (!reply.ok || "unchanged" in reply) return reply;
  return { ok: true, mtimeMs: reply.mtimeMs, value: reply.text };
};

const askImage: Ask<string> = async (path, mtimeMs) => {
  const read = threadsBridge()?.fileImage;
  if (!read) {
    return {
      ok: false,
      problem: "unreadable",
      error: "This Harbor app is too old to show images.",
    };
  }
  const reply: FileImageReply = await read({ path, mtimeMs });
  if (!reply.ok) {
    // The app says "not on this computer" for a missing image; anything else is its own words.
    const problem: TextFileProblem = /not on this computer/.test(reply.error)
      ? "missing"
      : /over 8 MB/.test(reply.error)
        ? "too-big"
        : "unreadable";
    return { ok: false, problem, error: reply.error };
  }
  if ("unchanged" in reply) return reply;
  return { ok: true, mtimeMs: reply.mtimeMs, value: reply.dataUrl };
};

/** True once `active` has held for `ms`; false again as soon as it drops. */
function useAfter(active: boolean, ms: number): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!active) {
      setLate(false);
      return;
    }
    const timer = window.setTimeout(() => setLate(true), ms);
    return () => window.clearTimeout(timer);
  }, [active, ms]);
  return active && late;
}

/** One CSV text as rows of cells: quoted cells, doubled quotes, CRLF. */
export function parseCsv(text: string, most: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (quoted) {
      if (char === '"' && text[at + 1] === '"') {
        cell += '"';
        at += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
      continue;
    }
    if (char === '"' && cell === "") quoted = true;
    else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[at + 1] === "\n") at += 1;
      row.push(cell);
      rows.push(row);
      if (rows.length >= most) return rows;
      row = [];
      cell = "";
    } else cell += char;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** Numbered lines in the data face, drawn a page at a time. */
function CodeLines({ text }: { text: string }): React.ReactElement {
  const lines = useMemo(() => {
    const all = text.split(/\r?\n/);
    // A file's last newline ends its last line; it is not one more line.
    if (all.length > 1 && all[all.length - 1] === "") all.pop();
    return all;
  }, [text]);
  const [shown, setShown] = useState(LINE_PAGE);
  const visible = lines.length > shown ? lines.slice(0, shown) : lines;
  const hidden = lines.length - visible.length;
  return (
    <div
      data-file-lines=""
      style={
        {
          "--gutter": `calc(${Math.max(2, String(lines.length).length)}ch + 1.25rem)`,
        } as React.CSSProperties
      }
      className="py-2 font-mono text-2xs leading-[18px] text-text-primary [font-variant-ligatures:none] [tab-size:4]"
    >
      {visible.map((line, at) => (
        <div key={at} className="grid grid-cols-[var(--gutter)_minmax(0,1fr)]">
          <span
            aria-hidden
            className="select-none pr-3 text-right tabular-nums text-text-tertiary/80"
          >
            {at + 1}
          </span>
          <span
            dir="auto"
            className="whitespace-pre-wrap pr-4 [overflow-wrap:anywhere]"
          >
            {line === "" ? "​" : line}
          </span>
        </div>
      ))}
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setShown((now) => now + LINE_PAGE)}
          className={cn(
            "mt-2 flex h-8 w-full items-center justify-center border-t border-border font-sans text-xs text-text-secondary transition-colors duration-press hover:bg-text-primary/[0.04] hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          Show {Math.min(hidden, LINE_PAGE).toLocaleString("en-US")} more of{" "}
          {hidden.toLocaleString("en-US")} lines
        </button>
      )}
    </div>
  );
}

/** A CSV file as a table: its first row as the header, hairlines between rows. */
function CsvTable({ text }: { text: string }): React.ReactElement {
  const rows = useMemo(() => parseCsv(text, CSV_ROWS + 1), [text]);
  const [head, ...body] = rows;
  const cut = rows.length > CSV_ROWS;
  const CELL = "border-b border-border px-3 py-1.5 text-start align-top";
  return (
    <div className="px-4 py-3">
      <div className="quiet-scrollbar w-fit max-w-full overflow-x-auto rounded-lg border border-border">
        <table className="border-collapse text-xs tabular-nums [&_tbody_tr:last-child_td]:border-b-0">
          {head && (
            <thead>
              <tr>
                {head.map((cell, at) => (
                  <th
                    key={at}
                    dir="auto"
                    className={cn(
                      CELL,
                      "whitespace-nowrap text-2xs font-medium text-text-secondary",
                    )}
                  >
                    {cell}
                  </th>
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {body.slice(0, CSV_ROWS - 1).map((row, at) => (
              <tr key={at}>
                {row.map((cell, column) => (
                  <td key={column} dir="auto" className={CELL}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {cut && (
        <p className="pt-2 text-2xs text-text-tertiary">
          The first {CSV_ROWS.toLocaleString("en-US")} rows. Raw shows the whole
          file.
        </p>
      )}
    </div>
  );
}

/** Grey lines at text height while a slow read runs. Still under reduced motion. */
function Skeleton(): React.ReactElement {
  return (
    <div aria-hidden className="flex flex-col gap-2.5 px-4 py-4">
      {["w-2/5", "w-4/5", "w-3/5", "w-11/12", "w-1/2", "w-2/3"].map(
        (width, at) => (
          <span
            key={at}
            className={cn(
              "h-2.5 animate-pulse rounded-full bg-highlight motion-reduce:animate-none",
              width,
            )}
          />
        ),
      )}
    </div>
  );
}

/** What went wrong, in a line, with the way out. */
function Failure({
  path,
  kind,
  problem,
  error,
}: {
  path: string;
  kind: FileViewKind;
  problem: TextFileProblem;
  error: string;
}): React.ReactElement {
  const { choice } = useEditors();
  const editor = choice?.chosen ?? "your editor";
  const image = kind === "image";
  const openElsewhere = image
    ? { words: "Open it", run: () => void openFile(path) }
    : problem === "binary"
      ? { words: "Open it in its app", run: () => void openFile(path) }
      : {
          words: `Open in ${choice?.chosen ?? "editor"}`,
          run: () => void openInEditor(path),
        };
  const said: Record<TextFileProblem, { title: string; body?: string }> = {
    missing: {
      title: `This file is not on ${thisComputer()} any more.`,
      body: "It may have been moved or deleted since the agent named it.",
    },
    "too-big": image
      ? {
          title: "Harbor shows images up to 8 MB.",
          body: "Open it in the system's image viewer.",
        }
      : {
          title: "Harbor shows text files up to 2 MB.",
          body: `Open it in ${editor}.`,
        },
    binary: {
      title: "This file is not text, so Harbor cannot show it here.",
      body: "Open it in the app made for it.",
    },
    "bad-path": {
      title: "Harbor could not tell which file this is.",
      body: error,
    },
    unreadable: { title: "Harbor could not read this file.", body: error },
  };
  const { title, body } = said[problem];
  return (
    <div role="alert">
      <PanelEmpty
        title={title}
        action={
          problem === "missing" ? undefined : (
            <button
              type="button"
              onClick={openElsewhere.run}
              className={cn(PANEL_ACTION, "-ml-1.5")}
            >
              <SquareArrowOutUpRight aria-hidden />
              {openElsewhere.words}
            </button>
          )
        }
      >
        {body}
      </PanelEmpty>
    </div>
  );
}

function TextBody({
  path,
  kind,
  raw,
}: {
  path: string;
  kind: FileViewKind;
  raw: boolean;
}): React.ReactElement {
  const read = useFileRead(path, askText);
  const slow = useAfter(read.state === "loading", SKELETON_AFTER_MS);
  if (read.state === "loading") return slow ? <Skeleton /> : <></>;
  if (read.state === "failed") {
    return (
      <Failure
        path={path}
        kind={kind}
        problem={read.problem}
        error={read.error}
      />
    );
  }
  if (read.value.trim() === "") {
    return <PanelEmpty title="This file is empty." />;
  }
  if (!raw && kind === "markdown") {
    return (
      // A path inside the file reads from the file's own folder.
      <ChatFolderContext.Provider value={folderOf(path)}>
        <ReplyMarkdown
          text={read.value}
          className={cn(REPLY_TEXT, "px-4 py-3")}
        />
      </ChatFolderContext.Provider>
    );
  }
  if (!raw && kind === "csv") return <CsvTable text={read.value} />;
  return <CodeLines text={read.value} />;
}

function ImageBody({ path }: { path: string }): React.ReactElement {
  const read = useFileRead(path, askImage);
  const slow = useAfter(read.state === "loading", SKELETON_AFTER_MS);
  if (read.state === "loading") return slow ? <Skeleton /> : <></>;
  if (read.state === "failed") {
    return (
      <Failure
        path={path}
        kind="image"
        problem={read.problem}
        error={read.error}
      />
    );
  }
  return (
    <div className="flex flex-1 items-start justify-center p-4">
      <img
        src={read.value}
        alt={nameOf(path)}
        draggable={false}
        className="max-h-full max-w-full rounded-lg border border-border object-contain"
      />
    </div>
  );
}

/** True while a key press belongs to a field, not to the page. */
function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
  );
}

const HEAD_ICON = cn(
  "size-6 flex-none rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
  KM_FOCUS,
);

/**
 * The file view: a labelled region with its own head. `folder` is the chat's,
 * for the path under the name; `onView` opens another file a Markdown file
 * names; `onClose` runs on Close and on Esc.
 */
export function FileView({
  path,
  folder,
  onView,
  onClose,
  className,
}: {
  path: string;
  folder: string | null;
  onView: (path: string) => void;
  onClose: () => void;
  className?: string;
}): React.ReactElement | null {
  const kind = fileViewKind(path) ?? "code";
  const name = nameOf(path);
  const pane = useRef<HTMLElement>(null);
  const calm = useReducedMotion() ?? false;
  const [raw, setRaw] = useState(false);
  const reveal = harborBridge()?.revealPath;

  // Raw goes back to the rendered view with each new file.
  useEffect(() => setRaw(false), [path]);

  // Focus moves into the view as it opens, so Esc and Tab start there.
  useEffect(() => {
    pane.current?.focus({ preventScroll: true });
  }, [path]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target;
      const inside =
        target instanceof Node && Boolean(pane.current?.contains(target));
      // A field outside the view (the reply box) and an open menu or dialog keep their own Esc.
      if (!inside && typing(target)) return;
      if (
        target instanceof Element &&
        target.closest('[role="dialog"],[role="menu"],[role="listbox"]')
      ) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!threadsBridge()?.readTextFile) return null;
  const rawable = kind === "markdown" || kind === "csv";

  return (
    <motion.section
      ref={pane}
      key={path}
      tabIndex={-1}
      aria-label={`File: ${name}`}
      data-side-panel=""
      data-file-view={path}
      initial={calm ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={FADE}
      className={cn("flex min-h-0 flex-col outline-none", className)}
    >
      <div className="flex h-11 flex-none items-center gap-2 border-b border-border pl-4 pr-3">
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <h2 className="truncate text-xs font-medium leading-4 text-text-primary">
            <bdi>{name}</bdi>
          </h2>
          <p
            title={path}
            className="truncate text-2xs leading-4 text-text-tertiary"
          >
            <bdi>{shownPath(path, folder)}</bdi>
          </p>
        </div>
        <div className="flex flex-none items-center gap-0.5">
          {rawable && (
            <button
              type="button"
              aria-pressed={raw}
              onClick={() => setRaw((now) => !now)}
              className={cn(PANEL_ACTION, raw && "bg-accent text-text-primary")}
            >
              Raw
            </button>
          )}
          {kind === "image" ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label={`Open ${name}`}
              title="Open"
              onClick={() => void openFile(path)}
              className={HEAD_ICON}
            >
              <SquareArrowOutUpRight aria-hidden />
            </Button>
          ) : (
            <OpenInEditorButton path={path} className={HEAD_ICON} />
          )}
          {reveal && (
            <Button
              variant="ghost"
              size="icon"
              aria-label={showInFileManager()}
              title={showInFileManager()}
              onClick={() => reveal(path)}
              className={HEAD_ICON}
            >
              <FolderOpen aria-hidden />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            aria-label="Close file"
            title="Close (Esc)"
            onClick={onClose}
            className={HEAD_ICON}
          >
            <X aria-hidden />
          </Button>
        </div>
      </div>
      <FileViewContext.Provider value={onView}>
        <PanelScroll>
          {kind === "image" ? (
            <ImageBody key={path} path={path} />
          ) : (
            <TextBody key={path} path={path} kind={kind} raw={raw} />
          )}
        </PanelScroll>
      </FileViewContext.Provider>
    </motion.section>
  );
}

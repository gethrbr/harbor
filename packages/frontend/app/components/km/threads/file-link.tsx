/**
 * A file path in an agent's words opens with Cmd+click (Ctrl+click off a Mac),
 * as in a terminal: while the key is held the path underlines, and a click
 * opens it by its kind: an image, PDF, video or sound in the system's viewer
 * (Preview on a Mac), a folder in Finder, any other file in the code editor
 * the app found. A path relative to the chat's folder is read from there.
 * Inside Threads a text, code or image file opens in the app instead, in the
 * file view beside the chat (`file-view.tsx`, through `FileViewContext`).
 * Only the desktop app can open files, so in a browser the path stays plain
 * text.
 */
import { createContext, useContext, useEffect, useRef, useState } from "react";

import { toastError } from "@/lib/api/error-toast";
import { cn } from "@/lib/utils";

import { fileViewKind } from "./file-kind";
import { threadsBridge } from "./model";
import { openInEditor } from "./open-in-editor";

/** The folder the chat ran in, so a relative path can be found. */
export const ChatFolderContext = createContext<string | null>(null);

/**
 * Shows a file in the app's own file view; null where there is none (outside
 * Threads), and the file opens by its kind instead.
 */
export const FileViewContext = createContext<((path: string) => void) | null>(
  null,
);

/** Whether this window can read a file for the file view: the desktop app, new enough. */
export function canViewFiles(): boolean {
  return Boolean(threadsBridge()?.readTextFile);
}

/** A file's own name at the end: "POSTS.md", "Makefile.local", ".env". */
const FILE_NAME = /(^|\/)[^/]*\.[A-Za-z0-9]{1,10}$/;
/** "src/a.ts:42" or "src/a.ts:42:7": the line is for the eye, the file opens. */
const LINE_SUFFIX = /:\d+(:\d+)?$/;

/** `parts` joined and tidied: "." dropped, ".." steps up. Null above the root. */
function tidy(parts: string[]): string | null {
  const kept: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (kept.length === 0) return null;
      kept.pop();
      continue;
    }
    kept.push(part);
  }
  return `/${kept.join("/")}`;
}

/**
 * The file on this computer that `text` names, or null when it does not read
 * as one: a whole path, or one with a folder or a file name read from `folder`.
 * Never a link, a flag, or words with spaces.
 */
export function fileTarget(text: string, folder: string | null): string | null {
  const raw = text.trim().replace(LINE_SUFFIX, "");
  if (raw === "" || /\s/.test(raw) || raw.includes("://")) return null;
  if (raw.startsWith("-") || raw.startsWith("~") || raw.startsWith("@")) {
    return null;
  }
  if (!raw.includes("/") && !FILE_NAME.test(raw)) return null;
  if (raw.endsWith("/")) return null;
  if (raw.startsWith("/")) return tidy(raw.split("/"));
  if (!folder?.startsWith("/")) return null;
  return tidy([...folder.split("/"), ...raw.split("/")]);
}

/** Whether this window can open a path: the desktop app, new or old. */
export function canOpenFiles(): boolean {
  const bridge = threadsBridge();
  return Boolean(bridge?.openFile ?? bridge?.openInEditor);
}

/**
 * Opens `path` by its kind (viewer, Finder or editor); an older app, which
 * has only the editor, opens it there. A failure says why in a toast.
 */
export async function openFile(path: string): Promise<boolean> {
  const open = threadsBridge()?.openFile;
  if (!open) return openInEditor(path);
  try {
    const reply = await open(path);
    if (reply.ok) return true;
    toastError("The file did not open", reply.error);
  } catch (failure) {
    toastError(
      "The file did not open",
      failure instanceof Error ? failure.message : undefined,
    );
  }
  return false;
}

/** Whether Cmd (Ctrl off a Mac) is down, for the event's own platform. */
function openKey(event: { metaKey: boolean; ctrlKey: boolean }): boolean {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  return mac ? event.metaKey : event.ctrlKey;
}

/** Inline code that may be a path: underlines under Cmd, opens on Cmd+click. */
export function InlineCode({
  node: _node,
  className,
  children,
  ...props
}: React.ComponentProps<"code"> & { node?: unknown }): React.ReactElement {
  const folder = useContext(ChatFolderContext);
  const view = useContext(FileViewContext);
  const text = typeof children === "string" ? children : null;
  // A block of code carries a language class or more than one line.
  const target =
    text !== null && !className && !text.includes("\n") && canOpenFiles()
      ? fileTarget(text, folder)
      : null;
  const ref = useRef<HTMLElement>(null);
  const [live, setLive] = useState(false);

  // A pointer shortcut on top of plain text, like a terminal's, so it is
  // wired here rather than as a control: the path is not a Tab stop of its
  // own, and the same file opens from the keyboard through the Changes panel.
  useEffect(() => {
    const code = ref.current;
    if (!code || target === null) return;
    let over = false;
    const show = (event: MouseEvent | KeyboardEvent): void =>
      setLive(over && openKey(event));
    const enter = (event: MouseEvent): void => {
      over = true;
      show(event);
    };
    const leave = (): void => {
      over = false;
      setLive(false);
    };
    const click = (event: MouseEvent): void => {
      if (!openKey(event)) return;
      event.preventDefault();
      if (view && canViewFiles() && fileViewKind(target) !== null) {
        view(target);
        return;
      }
      void openFile(target);
    };
    code.addEventListener("mouseenter", enter);
    code.addEventListener("mousemove", show);
    code.addEventListener("mouseleave", leave);
    code.addEventListener("click", click);
    window.addEventListener("keydown", show);
    window.addEventListener("keyup", show);
    return () => {
      code.removeEventListener("mouseenter", enter);
      code.removeEventListener("mousemove", show);
      code.removeEventListener("mouseleave", leave);
      code.removeEventListener("click", click);
      window.removeEventListener("keydown", show);
      window.removeEventListener("keyup", show);
    };
  }, [target, view]);

  if (target === null) {
    return (
      <code {...props} className={className}>
        {children}
      </code>
    );
  }
  return (
    <code
      {...props}
      ref={ref}
      title={`${/Mac/.test(navigator.platform) ? "Cmd" : "Ctrl"}+click to open`}
      data-file-link=""
      className={cn(
        className,
        live &&
          "cursor-pointer underline decoration-text-tertiary underline-offset-2",
      )}
    >
      {children}
    </code>
  );
}

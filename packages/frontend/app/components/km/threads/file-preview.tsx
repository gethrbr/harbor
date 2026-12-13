/**
 * An image an agent made, shown where it names it. When a paragraph of a reply
 * names a PNG, JPEG, GIF or WebP file on this computer (as inline code, or as a
 * bare whole path in its words), a small card under the paragraph shows it; a
 * click opens it full size in the system's viewer.
 *
 * The bytes come from the desktop app (`fileImage`), which reads only a plain
 * image file of at most 8 MB and checks its first bytes. A card asks only once
 * it scrolls near the view, keeps its space with a still frame until then, and
 * the answer is kept per path and the file's mtime. A file that is not there
 * (or cannot be shown) draws nothing: the path stays plain. SVG is never
 * previewed, since it can carry script. In a browser none of this is drawn.
 */
import { useEffect, useRef, useState } from "react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { fileTarget, openFile } from "./file-link";
import { type FileImageReply, threadsBridge } from "./model";

/** The extensions a card is drawn for, as the app checks them. Never SVG. */
const PREVIEWED = /\.(png|jpe?g|gif|webp)$/i;

/**
 * A whole path to an image in plain words: starts at "/" after a space or a
 * bracket, has no spaces or quotes, and ends at the image extension (a full
 * stop after it ends the sentence, not the name).
 */
const BARE_IMAGE_PATH =
  /(?<![\w/.~@:-])\/[^\s`'"<>()[\]{}]*\.(?:png|jpe?g|gif|webp)(?!\.?[\w/-])/gi;

/** Cards drawn under one paragraph at most. */
const MOST_PER_BLOCK = 4;

/** A hast node, as far as finding paths reads it. */
export interface PathNode {
  type: string;
  tagName?: string;
  value?: string;
  children?: PathNode[];
}

/** Blocks with paragraphs of their own: their paths get their own cards. */
const OWN_BLOCKS = new Set([
  "p",
  "ul",
  "ol",
  "li",
  "pre",
  "table",
  "blockquote",
]);

function textOf(node: PathNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(textOf).join("");
}

/** Whether a card is drawn for this file, by its extension. */
export function isPreviewedImage(path: string): boolean {
  return PREVIEWED.test(path);
}

/**
 * The image files a block names, in order, each once: inline code read as a
 * path from `folder`, and whole paths in its words. Links, code blocks and
 * nested blocks are not read.
 */
export function imagePathsIn(node: PathNode, folder: string | null): string[] {
  const found: string[] = [];
  const add = (target: string | null): void => {
    if (target === null || !isPreviewedImage(target)) return;
    if (!found.includes(target)) found.push(target);
  };
  const visit = (parent: PathNode): void => {
    for (const child of parent.children ?? []) {
      if (child.type === "text") {
        for (const match of (child.value ?? "").matchAll(BARE_IMAGE_PATH)) {
          add(fileTarget(match[0], null));
        }
        continue;
      }
      if (child.type !== "element") continue;
      const tag = child.tagName ?? "";
      if (tag === "code") add(fileTarget(textOf(child), folder));
      else if (tag !== "a" && !OWN_BLOCKS.has(tag)) visit(child);
    }
  };
  visit(node);
  return found.slice(0, MOST_PER_BLOCK);
}

/** Whether this window can preview files: only the desktop app. */
export function canPreviewFiles(): boolean {
  return Boolean(threadsBridge()?.fileImage);
}

interface Kept {
  readonly mtimeMs: number;
  readonly url: string;
}

/** Images kept once read, the newest last. */
const KEPT = 24;
const kept = new Map<string, Kept>();
const asking = new Map<string, Promise<Kept | null>>();

/** Forget every image read: for tests. */
export function forgetPreviews(): void {
  kept.clear();
  asking.clear();
}

function keep(path: string, image: Kept): void {
  kept.delete(path);
  kept.set(path, image);
  while (kept.size > KEPT) {
    const oldest = kept.keys().next().value;
    if (oldest === undefined) break;
    kept.delete(oldest);
  }
}

/** What is known of `path` already: the image last read, if any. */
export function keptPreview(path: string): string | null {
  return kept.get(path)?.url ?? null;
}

/**
 * The image at `path` as a `data:` URL, or null when it cannot be shown. A
 * file read before is asked for with its mtime, so an unchanged one is not
 * sent again. One question per path at a time.
 */
export function readPreview(path: string): Promise<Kept | null> {
  const running = asking.get(path);
  if (running) return running;
  const ask = threadsBridge()?.fileImage;
  if (!ask) return Promise.resolve(null);
  const have = kept.get(path);
  const reading = ask({ path, mtimeMs: have?.mtimeMs })
    .then(
      (reply: FileImageReply): Kept | null => {
        if (!reply.ok) {
          kept.delete(path);
          return null;
        }
        const image =
          "dataUrl" in reply
            ? { mtimeMs: reply.mtimeMs, url: reply.dataUrl }
            : have;
        if (!image) return null;
        keep(path, image);
        return image;
      },
      (): null => {
        kept.delete(path);
        return null;
      },
    )
    .finally(() => asking.delete(path));
  asking.set(path, reading);
  return reading;
}

/** True once the element has come near the view; stays true. */
function useNearView(target: React.RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  useEffect(() => {
    const element = target.current;
    if (near || !element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      // The chat's own scroller is the root, so the margin starts a read early.
      {
        root: element.closest("[data-find-scroller]"),
        rootMargin: "200px 0px",
      },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [near, target]);
  return near;
}

type Preview =
  | { readonly state: "waiting" }
  | { readonly state: "shown"; readonly url: string }
  | { readonly state: "gone" };

function usePreview(path: string, near: boolean): Preview {
  const [preview, setPreview] = useState<Preview>(() => {
    const url = keptPreview(path);
    return url === null ? { state: "waiting" } : { state: "shown", url };
  });
  useEffect(() => {
    if (!near) return;
    let live = true;
    void readPreview(path).then((image) => {
      if (!live) return;
      setPreview(
        image ? { state: "shown", url: image.url } : { state: "gone" },
      );
    });
    return () => {
      live = false;
    };
  }, [path, near]);
  return preview;
}

/** The file's own name: "cover.png". */
function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** One image's card: the picture in a fixed frame, its name under it. */
function ImageCard({ path }: { path: string }): React.ReactElement | null {
  const box = useRef<HTMLElement>(null);
  const near = useNearView(box);
  const preview = usePreview(path, near);
  if (preview.state === "gone") return null;
  const name = nameOf(path);
  return (
    <figure
      ref={box}
      data-file-preview={path}
      aria-busy={preview.state === "waiting" || undefined}
      className="m-0 w-80 max-w-full"
    >
      <button
        type="button"
        aria-label={`Open ${name}`}
        title={path}
        onClick={() => void openFile(path)}
        className={cn(
          "block aspect-[16/10] w-full cursor-zoom-in overflow-hidden rounded-xl border border-border bg-muted",
          KM_FOCUS,
        )}
      >
        {preview.state === "shown" ? (
          <img
            src={preview.url}
            alt=""
            draggable={false}
            decoding="async"
            className="size-full object-contain"
          />
        ) : (
          <span
            aria-hidden
            className="block size-full animate-pulse bg-muted motion-reduce:animate-none"
          />
        )}
      </button>
      <figcaption className="mt-1 truncate text-2xs text-text-tertiary">
        {/* A file name reads left to right inside a Hebrew reply too. */}
        <bdi>{name}</bdi>
      </figcaption>
    </figure>
  );
}

/**
 * The cards for the images a block names, at the block's start side (the
 * right in a right-to-left reply). Nothing in a browser or with no images.
 */
export function ImagePreviews({
  paths,
  dir,
}: {
  paths: readonly string[];
  dir?: "ltr" | "rtl";
}): React.ReactElement | null {
  if (paths.length === 0 || !canPreviewFiles()) return null;
  return (
    <div dir={dir} className="my-2 flex flex-wrap gap-2 font-sans">
      {paths.map((path) => (
        <ImageCard key={path} path={path} />
      ))}
    </div>
  );
}

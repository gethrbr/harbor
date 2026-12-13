/**
 * The images a person put in a message, shown over its bubble. The chat lists each
 * image by what it is (`ThreadImage`), never its bytes; a thumbnail asks the app for
 * them (`threadImage`) only once it scrolls near the view, two at a time, and keeps
 * the answer. Until then it is a quiet tile of the image's own shape. A click opens
 * the image large; Escape closes it. An image that cannot be shown is the "Image"
 * chip, saying why on hover.
 */
import { useEffect, useRef, useState } from "react";

import { Image as ImageIcon } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import {
  type ThreadImage,
  type ThreadImageReply,
  threadsBridge,
} from "./model";

/** The types an image is shown in, as the app checks them. */
const SHOWN_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];

/** The largest image shown, as the app checks it. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** The tallest a lone thumbnail is, in pixels. */
const LONE_HEIGHT = 240;
/** How tall each thumbnail is when a message has more than one. */
const ROW_HEIGHT = 120;

/** Images asked for at once: each is one run of the harbor command. */
const AT_ONCE = 2;
/** Images kept once read, the newest. */
const KEPT = 60;

/** Why an image cannot be shown, known before asking for it; null when it can be asked for. */
export function unshownReason(image: ThreadImage): string | null {
  if (image.bytes === null) {
    return "The image file is no longer on this computer.";
  }
  if (!SHOWN_TYPES.includes(image.mediaType)) {
    return "Harbor shows PNG, JPEG, GIF and WebP images only.";
  }
  if (image.bytes > MAX_IMAGE_BYTES) {
    return "The image is over 10 MB, too big to show.";
  }
  return null;
}

const kept = new Map<string, Promise<ThreadImageReply>>();
let running = 0;
const queued: (() => void)[] = [];

/** Run `work` when fewer than {@link AT_ONCE} others are running. */
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) {
    await new Promise<void>((resolve) => queued.push(resolve));
  }
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    queued.shift()?.();
  }
}

/** Forget every image read: for tests. */
export function forgetReadImages(): void {
  kept.clear();
}

/**
 * One image's bytes as a `data:` URL, from the app, read once and kept. A
 * failure is not kept, so the next look asks again.
 */
export function readImage(image: ThreadImage): Promise<ThreadImageReply> {
  const key = `${image.threadId}:${image.ref}`;
  const have = kept.get(key);
  if (have) return have;
  const bridge = threadsBridge();
  if (!bridge?.threadImage) {
    return Promise.resolve({
      ok: false,
      error: "Restart Harbor to see images: this window is older than them.",
    });
  }
  const ask = bridge.threadImage;
  const reading = inTurn(() =>
    ask({ threadId: image.threadId, ref: image.ref }),
  ).then(
    (reply) => {
      if (!reply.ok) kept.delete(key);
      return reply;
    },
    (err: unknown): ThreadImageReply => {
      kept.delete(key);
      return {
        ok: false,
        error: `Harbor could not show this image: ${err instanceof Error ? err.message : String(err)}`,
      };
    },
  );
  kept.set(key, reading);
  while (kept.size > KEPT) {
    const oldest = kept.keys().next().value;
    if (oldest === undefined) break;
    kept.delete(oldest);
  }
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
      // The chat's own scroller is the root: against the window, the margin
      // would sit outside the scroller's clip and never start a read early.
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

type Shown =
  | { readonly state: "waiting" }
  | { readonly state: "shown"; readonly url: string }
  | { readonly state: "failed"; readonly reason: string };

/** The image's state: waiting until it is near the view and read, then shown or failed. */
function useImage(image: ThreadImage, near: boolean): Shown {
  const reason = unshownReason(image);
  const [shown, setShown] = useState<Shown>(
    reason === null ? { state: "waiting" } : { state: "failed", reason },
  );
  useEffect(() => {
    if (reason !== null || !near) return;
    let live = true;
    void readImage(image).then((reply) => {
      if (!live) return;
      setShown(
        reply.ok
          ? { state: "shown", url: reply.dataUrl }
          : { state: "failed", reason: reply.error },
      );
    });
    return () => {
      live = false;
    };
  }, [image, near, reason]);
  return shown;
}

/** The thumbnail's width for its height, by the image's own shape; square when it is not known. */
function widthFor(image: ThreadImage, height: number): number {
  if (!image.width || !image.height) return height;
  const tall = Math.min(height, image.height);
  return Math.max(48, Math.round((tall * image.width) / image.height));
}

/** The "Image" chip, for an image that cannot be shown, saying why on hover. */
export function ImageChip({ reason }: { reason?: string }): React.ReactElement {
  const chip = (
    <span
      className="mx-0.5 inline-flex h-5 items-center gap-1 rounded-md bg-background/50 px-1.5 align-[1px] text-xs text-text-tertiary"
      {...(reason ? { tabIndex: 0, "aria-label": `Image: ${reason}` } : {})}
    >
      <ImageIcon aria-hidden className="size-3" />
      Image
    </span>
  );
  if (!reason) return chip;
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>{chip}</TooltipTrigger>
        <TooltipContent className="max-w-[260px] text-xs">
          {reason}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function Thumbnail({
  image,
  label,
  height,
  onOpen,
}: {
  image: ThreadImage;
  label: string;
  height: number;
  onOpen: (url: string) => void;
}): React.ReactElement {
  const box = useRef<HTMLSpanElement>(null);
  const near = useNearView(box);
  const shown = useImage(image, near);
  const width = widthFor(image, height);
  const tall =
    image.width && image.height ? Math.min(height, image.height) : height;
  if (shown.state === "failed") {
    return (
      <span ref={box} className="inline-flex items-center">
        <ImageChip reason={shown.reason} />
      </span>
    );
  }
  return (
    <span
      ref={box}
      data-image-ref={image.ref}
      style={{ width, aspectRatio: `${width} / ${tall}` }}
      className="block max-w-full overflow-hidden rounded-md border border-border bg-neutral-200"
    >
      {shown.state === "shown" ? (
        <button
          type="button"
          aria-label={`Open ${label}`}
          onClick={() => onOpen(shown.url)}
          className={cn("block size-full cursor-zoom-in", KM_FOCUS)}
        >
          <img
            src={shown.url}
            alt={label}
            draggable={false}
            loading="lazy"
            decoding="async"
            className="size-full object-cover"
          />
        </button>
      ) : (
        <span
          role="img"
          aria-label={`${label}, loading`}
          className="block size-full"
        />
      )}
    </span>
  );
}

/** The images of one message: a lone one up to 240px tall, several in a row. */
export function MessageImages({
  images,
}: {
  images: readonly ThreadImage[];
}): React.ReactElement | null {
  const [open, setOpen] = useState<{ url: string; label: string } | null>(null);
  if (images.length === 0) return null;
  const height = images.length === 1 ? LONE_HEIGHT : ROW_HEIGHT;
  const labelOf = (index: number): string =>
    images.length === 1 ? "Image" : `Image ${index + 1}`;
  return (
    <>
      <div className="mb-1.5 flex max-w-[80%] flex-wrap justify-end gap-1.5">
        {images.map((image, index) => (
          <Thumbnail
            key={`${image.threadId}:${image.ref}:${index}`}
            image={image}
            label={labelOf(index)}
            height={height}
            onOpen={(url) => setOpen({ url, label: labelOf(index) })}
          />
        ))}
      </div>
      <Dialog
        open={open !== null}
        onOpenChange={(next) => {
          if (!next) setOpen(null);
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          className="w-auto max-w-[min(90vw,1200px)] place-items-center border-border bg-background p-2 shadow-none sm:rounded-lg"
        >
          <DialogTitle className="sr-only">
            {open?.label ?? "Image"}
          </DialogTitle>
          {open && (
            <img
              src={open.url}
              alt={open.label}
              draggable={false}
              className="max-h-[85vh] max-w-full rounded-md object-contain"
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

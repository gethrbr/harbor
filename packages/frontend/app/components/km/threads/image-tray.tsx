/**
 * Images in the chat: the thumbnails waiting in the box (each with a remove
 * key), the paperclip that picks files, and the thumbnails over a message
 * you sent. A thumbnail arrives by growing from a little smaller and leaves
 * the same way, on a spring with no bounce; under reduced motion it fades.
 */
import { useRef } from "react";

import { AnimatePresence, motion } from "framer-motion";
import { Paperclip, X } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { type DraftImage, IMAGE_ACCEPT, MAX_IMAGES } from "./attachments";
import { FADE, SWAP, useCalm } from "./composer-motion";

/** The thumbnails in the box, over the words. */
export function ImageTray({
  images,
  onRemove,
}: {
  images: readonly DraftImage[];
  onRemove: (id: string) => void;
}): React.ReactElement {
  const calm = useCalm();
  return (
    <ul aria-label="Images to send" className="flex flex-wrap gap-2 px-3 pt-3">
      <AnimatePresence initial={false} mode="popLayout">
        {images.map((image, index) => (
          <motion.li
            key={image.id}
            layout={!calm}
            initial={calm ? { opacity: 0 } : { opacity: 0, scale: 0.86 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={
              calm
                ? { opacity: 0, transition: FADE }
                : { opacity: 0, scale: 0.86, transition: { duration: 0.12 } }
            }
            transition={calm ? FADE : SWAP}
            className="group/thumb relative size-14 flex-none overflow-hidden rounded-[9px] border border-border bg-background"
          >
            {image.url ? (
              <img
                src={image.url}
                alt={image.name || `Attachment ${index + 1}`}
                draggable={false}
                className="size-full object-cover"
              />
            ) : (
              <span className="sr-only">{image.name}</span>
            )}
            <button
              type="button"
              aria-label={`Remove ${image.name || `image ${index + 1}`}`}
              title="Remove"
              onClick={() => onRemove(image.id)}
              className={cn(
                "absolute right-1 top-1 grid size-[18px] place-items-center rounded-full bg-text-primary/75 text-background opacity-0 transition-opacity duration-press",
                "group-hover/thumb:opacity-100 focus-visible:opacity-100 motion-safe:active:scale-[0.92]",
                KM_FOCUS,
              )}
            >
              <X aria-hidden strokeWidth={2.5} className="size-[11px]" />
            </button>
          </motion.li>
        ))}
      </AnimatePresence>
    </ul>
  );
}

/** The paperclip in the box's row: picks images from disk. */
export function AttachButton({
  count,
  disabled,
  onFiles,
  className,
}: {
  count: number;
  disabled: boolean;
  onFiles: (files: File[]) => void;
  className: string;
}): React.ReactElement {
  const input = useRef<HTMLInputElement>(null);
  const full = count >= MAX_IMAGES;
  return (
    <>
      <button
        type="button"
        aria-label="Attach images"
        title={
          full
            ? `${MAX_IMAGES} images at most`
            : "Attach images (or paste, or drop)"
        }
        disabled={disabled || full}
        onClick={() => input.current?.click()}
        className={cn(className, "px-1.5")}
      >
        <Paperclip aria-hidden />
      </button>
      <input
        ref={input}
        type="file"
        accept={IMAGE_ACCEPT}
        multiple
        hidden
        tabIndex={-1}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (files.length > 0) onFiles(files);
        }}
      />
    </>
  );
}

/** The images you sent, over your words in the chat. */
export function SentImages({
  urls,
}: {
  urls: readonly string[];
}): React.ReactElement | null {
  const shown = urls.filter((url) => url !== "");
  if (shown.length === 0) return null;
  return (
    <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
      {shown.map((url, index) => (
        <img
          key={url}
          src={url}
          alt={`Attachment ${index + 1}`}
          draggable={false}
          className="h-24 max-w-[12rem] rounded-3xl border border-border object-cover"
        />
      ))}
    </div>
  );
}

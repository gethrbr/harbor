/**
 * Images in the box: which files it takes (PNG, JPEG, GIF, WebP; 10 MB each;
 * 5 a message), a preview address for each, and how each agent gets them.
 * The bytes reach the desktop app only when the message is sent.
 */
import { agentName } from "./model";

export const MAX_IMAGES = 5;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];
/** What the file picker offers. */
export const IMAGE_ACCEPT = IMAGE_TYPES.join(",");

/** An image in the box or in the queue, with a preview address. */
export interface DraftImage {
  id: string;
  name: string;
  type: string;
  size: number;
  file: Blob;
  /** An object URL for the thumbnail; "" where there are none (tests). */
  url: string;
}

let nextImage = 0;

function previewUrl(file: Blob): string {
  return typeof URL.createObjectURL === "function"
    ? URL.createObjectURL(file)
    : "";
}

/** Let go of the thumbnails' memory once nothing shows them. */
export function dropImages(images: readonly DraftImage[]): void {
  if (typeof URL.revokeObjectURL !== "function") return;
  for (const image of images) if (image.url) URL.revokeObjectURL(image.url);
}

/**
 * The files the box can take, given the images it has: images only, none
 * over 10 MB, and no more than five in all. `error` says what was left out.
 */
export function takeImages(
  have: number,
  files: readonly File[],
): { images: DraftImage[]; error: string | null } {
  const images: DraftImage[] = [];
  let error: string | null = null;
  for (const file of files) {
    if (!IMAGE_TYPES.includes(file.type)) {
      error = "The box takes PNG, JPEG, GIF and WebP images.";
      continue;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      error = `${file.name || "That image"} is over 10 MB.`;
      continue;
    }
    if (have + images.length >= MAX_IMAGES) {
      error = `A message carries ${MAX_IMAGES} images at most.`;
      break;
    }
    nextImage += 1;
    images.push({
      id: `image-${nextImage}`,
      name: file.name,
      type: file.type,
      size: file.size,
      file,
      url: previewUrl(file),
    });
  }
  return { images, error };
}

/** The files in a paste or a drop. */
export function filesOf(transfer: DataTransfer | null): File[] {
  if (!transfer) return [];
  const files = Array.from(transfer.files ?? []);
  if (files.length > 0) return files;
  return Array.from(transfer.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/** Whether a drag carries files at all (their names come only on drop). */
export function dragHasFiles(transfer: DataTransfer | null): boolean {
  return Array.from(transfer?.types ?? []).includes("Files");
}

/** The agents with no way to take an image file: they get its path in the message. */
const BY_PATH: readonly string[] = [
  "cursor",
  "gemini",
  "opencode",
  "antigravity",
];

/** A small line for the box when the agent gets images as file paths. */
export function imageNote(vendor: string | null | undefined): string | null {
  if (!vendor || !BY_PATH.includes(vendor)) return null;
  return `${agentName(vendor)} takes no image files, so the message tells it where each one is saved.`;
}

/** The images' bytes, for the desktop app. */
export async function imageBytes(
  images: readonly DraftImage[],
): Promise<{ type: string; data: Uint8Array }[]> {
  return Promise.all(
    images.map(async (image) => ({
      type: image.type,
      data: new Uint8Array(await image.file.arrayBuffer()),
    })),
  );
}

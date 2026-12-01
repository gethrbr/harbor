/**
 * What an image's header declares, read without decoding a pixel.
 *
 * tesseract.js decodes in the API process, and it allocates whatever canvas the
 * header declares: a small PNG declaring 16000x16000 pixels needs hundreds of
 * MB. So the size is read here first, in plain JS, with no decoder and no
 * native binary.
 *
 * Fails closed. The format is sniffed from the bytes, the way the decoder sniffs
 * it, never from the MIME type; anything that is not one of the four accepted
 * formats, or whose header cannot be walked, returns `null`, and the caller
 * refuses it. Leptonica also reads BMP, TIFF and PNM, so "unknown" must never
 * mean "small".
 */

interface ImageHeader {
  format: 'png' | 'jpeg' | 'gif' | 'webp';
  /** Every canvas the decoder may allocate, added up. */
  pixels: number;
}

export function readImageHeader(bytes: Buffer): ImageHeader | null {
  return readPng(bytes) ?? readJpeg(bytes) ?? readGif(bytes) ?? readWebp(bytes);
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** IHDR is always the first chunk, so its size sits at a fixed offset. */
function readPng(bytes: Buffer): ImageHeader | null {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  if (bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
  return {
    format: 'png',
    pixels: bytes.readUInt32BE(16) * bytes.readUInt32BE(20),
  };
}

/**
 * Walk the marker segments to the first frame header (SOFn). Each segment is
 * skipped by its length, so a thumbnail embedded in EXIF is never mistaken for
 * the image.
 */
function readJpeg(bytes: Buffer): ImageHeader | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) {
      at += 1; // fill byte
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2; // TEM and RSTn carry no length
      continue;
    }
    // Scan data or the end, with no frame header yet.
    if (marker === 0xda || marker === 0xd9) return null;

    // SOF0 to SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    const isFrameHeader =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isFrameHeader) {
      if (at + 9 > bytes.length) return null;
      return {
        format: 'jpeg',
        pixels: bytes.readUInt16BE(at + 5) * bytes.readUInt16BE(at + 7),
      };
    }

    const length = bytes.readUInt16BE(at + 2);
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

/**
 * Every frame counts, because giflib reads them all into memory before the
 * first is used, and the logical screen counts as one more canvas.
 */
function readGif(bytes: Buffer): ImageHeader | null {
  if (bytes.length < 13) return null;
  const signature = bytes.toString('latin1', 0, 6);
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return null;

  let pixels = bytes.readUInt16LE(6) * bytes.readUInt16LE(8);
  let frames = 0;
  let at = 13 + colourTableBytes(bytes[10]);
  while (at < bytes.length && bytes[at] !== 0x3b) {
    if (bytes[at] === 0x21) {
      // Extension: introducer, label, then data sub-blocks.
      at = skipSubBlocks(bytes, at + 2);
    } else if (bytes[at] === 0x2c) {
      if (at + 10 > bytes.length) return null;
      pixels += bytes.readUInt16LE(at + 5) * bytes.readUInt16LE(at + 7);
      frames += 1;
      // Descriptor, local colour table, LZW code size, then the data.
      at = skipSubBlocks(bytes, at + 10 + colourTableBytes(bytes[at + 9]) + 1);
    } else {
      return null;
    }
    if (at < 0) return null;
  }
  return frames > 0 ? { format: 'gif', pixels } : null;
}

function colourTableBytes(flags: number): number {
  return flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0;
}

/** The offset after a run of sub-blocks, or -1 when the file ends inside it. */
function skipSubBlocks(bytes: Buffer, from: number): number {
  let at = from;
  while (at < bytes.length) {
    const size = bytes[at];
    at += 1 + size;
    if (size === 0) return at;
  }
  return -1;
}

/** The first chunk names the canvas: extended (VP8X), lossless or lossy. */
function readWebp(bytes: Buffer): ImageHeader | null {
  if (
    bytes.length < 30 ||
    bytes.toString('latin1', 0, 4) !== 'RIFF' ||
    bytes.toString('latin1', 8, 12) !== 'WEBP'
  ) {
    return null;
  }

  const chunk = bytes.toString('latin1', 12, 16);
  if (chunk === 'VP8X') {
    const width = bytes.readUIntLE(24, 3) + 1;
    const height = bytes.readUIntLE(27, 3) + 1;
    return { format: 'webp', pixels: width * height };
  }
  if (chunk === 'VP8L') {
    if (bytes[20] !== 0x2f) return null;
    const bits = bytes.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return { format: 'webp', pixels: width * height };
  }
  if (chunk === 'VP8 ') {
    // Frame tag (3 bytes), then the start code 9d 01 2a.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null;
    }
    const width = bytes.readUInt16LE(26) & 0x3fff;
    const height = bytes.readUInt16LE(28) & 0x3fff;
    return { format: 'webp', pixels: width * height };
  }
  return null;
}

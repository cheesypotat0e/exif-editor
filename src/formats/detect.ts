import { isPng } from "./png";
import type { ImageFormatId } from "./types";

/** Brands that identify the HEIF family. Whether the coded images are HEVC is decided by parseHeic. */
const HEIF_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
  "mif1",
  "msf1",
  "avif",
  "avis",
]);

function fourcc(bytes: Uint8Array, offset: number) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

/**
 * Identify an image by its first bytes (never by file name or MIME type, which
 * are routinely wrong for HEIC). Returns null for anything else.
 */
export function detectImageFormat(bytes: Uint8Array): ImageFormatId | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  if (isPng(bytes)) {
    return "png";
  }
  if (bytes.length >= 16 && fourcc(bytes, 4) === "ftyp") {
    const boxSize = (bytes[0] * 0x1000000 + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3]) >>> 0;
    const end = Math.min(bytes.length, boxSize >= 16 ? boxSize : 32);
    if (HEIF_BRANDS.has(fourcc(bytes, 8))) {
      return "heic";
    }
    for (let offset = 16; offset + 4 <= end; offset += 4) {
      if (HEIF_BRANDS.has(fourcc(bytes, offset))) {
        return "heic";
      }
    }
  }
  return null;
}

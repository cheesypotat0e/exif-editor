/*
 * Metadata blocks (Exif TIFF, XMP packet, ICC profile) independent of the image
 * container, plus the JPEG-shaped "carrier" used while a HEIC is being edited.
 *
 * The Exif/XMP editing code in main.ts addresses bytes inside a JPEG-shaped
 * buffer (SOI, APP1 segments, EOI). HEIC keeps the same TIFF Exif block and XMP
 * packet in separate items, so while a HEIC is open those two pieces live in a
 * minimal carrier and are written back to the HEIC container on export. The
 * carrier is never exported itself and contains no image data.
 */
import {
  ICC_PROFILE_ID,
  isIccProfileSegment,
  normalizeRenderedExifSegment,
  scanJpegStructure,
} from "./jpeg";
import { ImageFormatError, type ImageDimensions } from "./types";

const EXIF_ID = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
const XMP_ID = new TextEncoder().encode("http://ns.adobe.com/xap/1.0/\0");
const XMP_EXTENSION_ID = "http://ns.adobe.com/xmp/extension/";
const ICC_ID = ICC_PROFILE_ID;
/** A JPEG segment length is a u16 that includes its own two bytes. */
const MAX_SEGMENT_PAYLOAD = 0xffff - 2;
const ICC_CHUNK_HEADER = ICC_ID.length + 2; // identifier + sequence number + chunk count

export const MAX_CARRIER_TIFF = MAX_SEGMENT_PAYLOAD - EXIF_ID.length;
export const MAX_CARRIER_XMP = MAX_SEGMENT_PAYLOAD - XMP_ID.length;

function segment(marker: number, identifier: ArrayLike<number>, payload: Uint8Array) {
  const length = 2 + identifier.length + payload.length;
  const out = new Uint8Array(2 + length);
  out[0] = 0xff;
  out[1] = marker;
  out[2] = length >> 8;
  out[3] = length & 0xff;
  out.set(identifier, 4);
  out.set(payload, 4 + identifier.length);
  return out;
}

/** Wrap a TIFF Exif block into a complete APP1 segment. */
export function makeExifSegment(tiff: Uint8Array) {
  if (tiff.length > MAX_CARRIER_TIFF) {
    throw new ImageFormatError(
      "unsupported-metadata",
      `The Exif block is ${tiff.length} bytes, more than the ${MAX_CARRIER_TIFF} bytes a JPEG segment can hold`,
    );
  }
  return segment(0xe1, EXIF_ID, tiff);
}

/** Wrap an XMP packet into a complete APP1 segment, or return null when it does not fit. */
export function makeXmpSegment(packet: Uint8Array) {
  return packet.length > MAX_CARRIER_XMP ? null : segment(0xe1, XMP_ID, packet);
}

/** Split an ICC profile into APP2 segments (the standard multi-chunk layout). */
export function makeIccSegments(profile: Uint8Array) {
  const chunkSize = MAX_SEGMENT_PAYLOAD - ICC_CHUNK_HEADER;
  const count = Math.ceil(profile.length / chunkSize);
  if (count < 1 || count > 255) {
    throw new ImageFormatError("unsupported-metadata", "The colour profile cannot be stored in a JPEG");
  }
  const segments: Uint8Array[] = [];
  for (let index = 0; index < count; index++) {
    const header = new Uint8Array(ICC_CHUNK_HEADER);
    header.set(ICC_ID, 0);
    header[ICC_ID.length] = index + 1;
    header[ICC_ID.length + 1] = count;
    segments.push(segment(0xe2, header, profile.subarray(index * chunkSize, (index + 1) * chunkSize)));
  }
  return segments;
}

/** TIFF block of the first Exif APP1 segment of a JPEG-shaped buffer, or null. */
export function getExifTiff(buffer: ArrayBuffer): Uint8Array | null {
  const bytes = new Uint8Array(buffer);
  for (const range of scanJpegStructure(buffer).metadataRanges) {
    if (!range.isXmp && EXIF_ID.every((value, index) => bytes[range.start + 4 + index] === value)) {
      return bytes.slice(range.start + 4 + EXIF_ID.length, range.end);
    }
  }
  return null;
}

/** XMP packet of the first XMP APP1 segment of a JPEG-shaped buffer, or null. */
export function getXmpPacket(buffer: ArrayBuffer): Uint8Array | null {
  const range = scanJpegStructure(buffer).xmpRanges[0];
  return range ? new Uint8Array(buffer).slice(range.start + 4 + XMP_ID.length, range.end) : null;
}

/**
 * The embedded ICC profile of a JPEG, reassembled from its APP2 chunks. A chunk
 * set that is incomplete or inconsistent is an error rather than "no profile",
 * so colours are never silently dropped.
 */
export function getJpegIccProfile(buffer: ArrayBuffer): Uint8Array | null {
  const bytes = new Uint8Array(buffer);
  const chunks = new Map<number, Uint8Array>();
  let expected = 0;
  const damaged = () =>
    new ImageFormatError("unsupported-metadata", "The embedded colour profile is damaged or incomplete");
  for (const range of scanJpegStructure(buffer).metadataRanges) {
    const payload = range.start + 4;
    if (!isIccProfileSegment(bytes, range.start)) {
      continue;
    }
    if (range.end - payload < ICC_CHUNK_HEADER) {
      throw damaged();
    }
    const sequence = bytes[payload + ICC_ID.length];
    const count = bytes[payload + ICC_ID.length + 1];
    if (sequence < 1 || sequence > count || (expected !== 0 && expected !== count) || chunks.has(sequence)) {
      throw damaged();
    }
    expected = count;
    chunks.set(sequence, bytes.subarray(payload + ICC_CHUNK_HEADER, range.end));
  }
  if (chunks.size === 0) {
    return null;
  }
  if (chunks.size !== expected) {
    throw damaged();
  }
  const total = [...chunks.values()].reduce((sum, chunk) => sum + chunk.length, 0);
  const profile = new Uint8Array(total);
  let offset = 0;
  for (let sequence = 1; sequence <= expected; sequence++) {
    profile.set(chunks.get(sequence)!, offset);
    offset += chunks.get(sequence)!.length;
  }
  return profile;
}

/** True when any APP2 segment declares an ICC profile, even a damaged or partial one. */
export function hasJpegIccProfile(buffer: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buffer);
  return scanJpegStructure(buffer).metadataRanges.some((range) =>
    isIccProfileSegment(bytes, range.start),
  );
}

/**
 * Exif for a re-encoded image: pixels are upright (Orientation 1) and the
 * stored size is the new size. A TIFF block that cannot be parsed is returned
 * unchanged rather than guessed at.
 */
export function normalizeExifTiff(tiff: Uint8Array, dimensions: ImageDimensions): Uint8Array {
  const normalized = normalizeRenderedExifSegment(makeExifSegment(tiff), dimensions);
  return normalized.slice(4 + EXIF_ID.length);
}

/**
 * XMP for a re-encoded image: a rotation that has been applied to the pixels
 * must not be applied again from `tiff:Orientation`. Only that one digit is
 * rewritten, so the packet keeps its length and padding.
 */
export function resetXmpOrientation(packet: Uint8Array): Uint8Array {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(packet);
  } catch {
    return packet;
  }
  const replaced = text
    .replace(/(tiff:Orientation\s*=\s*["'])[2-8](["'])/g, (_match, before: string, after: string) => `${before}1${after}`)
    .replace(
      /(<tiff:Orientation>\s*)[2-8](\s*<\/tiff:Orientation>)/g,
      (_match, before: string, after: string) => `${before}1${after}`,
    );
  return replaced === text ? packet : new TextEncoder().encode(replaced);
}

export type MetadataCarrier = {
  buffer: ArrayBuffer;
  /** False when an XMP packet exists but is too large to be inspected or edited here. */
  xmpIncluded: boolean;
};

export function createMetadataCarrier(parts: {
  tiff?: Uint8Array | null;
  xmp?: Uint8Array | null;
}): MetadataCarrier {
  const segments: Uint8Array[] = [];
  if (parts.tiff) {
    segments.push(makeExifSegment(parts.tiff));
  }
  let xmpIncluded = false;
  if (parts.xmp) {
    const xmpSegment = makeXmpSegment(parts.xmp);
    if (xmpSegment) {
      segments.push(xmpSegment);
      xmpIncluded = true;
    }
  }
  const out = new Uint8Array(4 + segments.reduce((sum, item) => sum + item.length, 0));
  out[0] = 0xff;
  out[1] = 0xd8;
  let offset = 2;
  for (const item of segments) {
    out.set(item, offset);
    offset += item.length;
  }
  out[offset] = 0xff;
  out[offset + 1] = 0xd9;
  return { buffer: out.buffer, xmpIncluded };
}

// ---------------------------------------------------------------------------
// What a JPEG holds beyond Exif, XMP and the colour profile
// ---------------------------------------------------------------------------

function startsWith(bytes: Uint8Array, offset: number, text: string) {
  for (let index = 0; index < text.length; index++) {
    if (bytes[offset + index] !== text.charCodeAt(index)) {
      return false;
    }
  }
  return true;
}

/** Offset just past the first EOI of a JPEG (skipping entropy-coded data), or -1. */
function findJpegEnd(bytes: Uint8Array, scanStart: number) {
  let offset = scanStart;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
    } else if (marker === 0xff) {
      offset += 1;
    } else if (marker === 0xd9) {
      return offset + 2;
    } else if (offset + 3 < bytes.length) {
      offset += 2 + ((bytes[offset + 2] << 8) | bytes[offset + 3]);
    } else {
      return -1;
    }
  }
  return -1;
}

/**
 * Plain-language list of JPEG content that is neither the image, Exif, XMP nor
 * the colour profile, i.e. what a conversion to another format does not carry.
 */
export function describeUnsupportedJpegData(buffer: ArrayBuffer): string[] {
  const bytes = new Uint8Array(buffer);
  const found = new Set<string>();
  let offset = 2;
  let scanStart = -1;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xda) {
      // Entropy-coded data starts after the scan header.
      scanStart = offset + 2 + ((bytes[offset + 2] << 8) | bytes[offset + 3]);
      break;
    }
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const end = offset + 2 + ((bytes[offset + 2] << 8) | bytes[offset + 3]);
    if (end > bytes.length) {
      break;
    }
    const payload = offset + 4;
    if (marker === 0xe1) {
      if (startsWith(bytes, payload, XMP_EXTENSION_ID)) {
        found.add("extended XMP");
      } else if (!startsWith(bytes, payload, "Exif\0\0") && !startsWith(bytes, payload, "http://ns.adobe.com/xap/1.0/\0")) {
        found.add("other APP1 data");
      }
    } else if (marker === 0xe2) {
      if (startsWith(bytes, payload, "MPF\0")) {
        found.add("multi-picture (MPF) data");
      } else if (!startsWith(bytes, payload, "ICC_PROFILE\0")) {
        found.add("other APP2 data");
      }
    } else if (marker === 0xed) {
      found.add("IPTC/Photoshop data");
    } else if (marker === 0xfe) {
      found.add("JPEG comment");
    } else if ((marker >= 0xe3 && marker <= 0xec) || marker === 0xef) {
      found.add("other application data");
    }
    offset = end;
  }
  if (scanStart !== -1) {
    const end = findJpegEnd(bytes, scanStart);
    if (end !== -1 && bytes.length - end > 16) {
      found.add("data stored after the image (for example a depth map or HDR gain map)");
    }
  }
  return [...found];
}

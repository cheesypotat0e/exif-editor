import { TAGS } from "./tags";
import type { ByteRange, ImageDimensions, JpegStructure } from "./types";

/*
 * JPEG container helpers: marker walking, XMP/Exif/ICC segment bookkeeping and
 * metadata re-insertion after a re-encode. Nothing here decodes pixels.
 */


export function getXmpSegmentRanges(arrayBuffer: ArrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const xmpHeader = "http://ns.adobe.com/xap/1.0/\0";
  const decoder = new TextDecoder();
  const ranges: Array<{ start: number; end: number }> = [];

  let offset = 2;
  while (offset + 4 <= bytes.length) {
    const markerOffset = offset;
    const marker = (bytes[offset] << 8) | bytes[offset + 1];
    offset += 2;

    if (marker === TAGS.END_OF_IMAGE) {
      break;
    }

    if ((marker & TAGS.VALID_MARKER_PREFIX) !== TAGS.VALID_MARKER_PREFIX) {
      break;
    }

    if (offset + 2 > bytes.length) {
      break;
    }

    const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
    const payloadStart = offset + 2;
    const segmentEnd = markerOffset + 2 + segmentLength;

    if (segmentEnd > bytes.length) {
      break;
    }

    if (
      marker === TAGS.APP1_MARKER &&
      payloadStart + xmpHeader.length <= bytes.length &&
      decoder.decode(
        bytes.subarray(payloadStart, payloadStart + xmpHeader.length),
      ) === xmpHeader
    ) {
      ranges.push({ start: markerOffset, end: segmentEnd });
    }

    offset = segmentEnd;
  }

  return ranges;
}

export function createJpegBlobWithoutXmp(
  arrayBuffer: ArrayBuffer,
  cachedRanges?: ByteRange[],
) {
  return createJpegBlobWithoutSegments(arrayBuffer, cachedRanges ?? getXmpSegmentRanges(arrayBuffer));
}

export function createJpegBlobWithoutSegments(arrayBuffer: ArrayBuffer, ranges: ByteRange[]) {
  if (!ranges.length) {
    return new Blob([arrayBuffer], { type: "image/jpeg" });
  }

  const bytes = new Uint8Array(arrayBuffer);
  const parts: BlobPart[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (cursor < range.start) {
      parts.push(bytes.subarray(cursor, range.start));
    }
    cursor = range.end;
  }
  if (cursor < bytes.length) {
    parts.push(bytes.subarray(cursor));
  }
  return new Blob(parts, { type: "image/jpeg" });
}

function getJpegSegmentEnd(bytes: Uint8Array, offset: number) {
  if (offset + 4 > bytes.length) {
    return null;
  }

  const marker = (bytes[offset] << 8) | bytes[offset + 1];
  if ((marker & TAGS.VALID_MARKER_PREFIX) !== TAGS.VALID_MARKER_PREFIX) {
    return null;
  }

  if (
    marker === TAGS.END_OF_IMAGE ||
    marker === TAGS.START_OF_SCAN ||
    (marker >= 0xffd0 && marker <= 0xffd7)
  ) {
    return offset + 2;
  }

  const segmentLength = (bytes[offset + 2] << 8) | bytes[offset + 3];
  const end = offset + 2 + segmentLength;
  return end <= bytes.length ? end : null;
}

export const PHOTOSHOP_HEADER = new TextEncoder().encode("Photoshop 3.0\0");

const LEGACY_PHOTOSHOP_HEADER = new TextEncoder().encode("Adobe_Photoshop2.5:");
const EXTENDED_XMP_HEADER = new TextEncoder().encode("http://ns.adobe.com/xmp/extension/\0");

function hasHeader(segment: Uint8Array, header: Uint8Array) {
  return header.every((byte, i) => segment[4 + i] === byte);
}

export function scanJpegStructure(arrayBuffer: ArrayBuffer): JpegStructure {
  const bytes = new Uint8Array(arrayBuffer);
  const metadataRanges: JpegStructure["metadataRanges"] = [];
  const xmpRanges: ByteRange[] = [];
  const sanitizeRanges: ByteRange[] = [];
  let offset = 2;

  while (offset + 4 <= bytes.length) {
    const marker = (bytes[offset] << 8) | bytes[offset + 1];
    if (marker === TAGS.START_OF_SCAN || marker === TAGS.END_OF_IMAGE) {
      break;
    }
    const segmentEnd = getJpegSegmentEnd(bytes, offset);
    if (segmentEnd === null) {
      break;
    }
    const segment = bytes.subarray(offset, segmentEnd);
    const photoshop = marker === TAGS.APP13_MARKER && hasHeader(segment, PHOTOSHOP_HEADER);
    const isXmp = marker === TAGS.APP1_MARKER && isXmpMetadataSegment(segment);
    if (marker === TAGS.APP1_MARKER || marker === TAGS.APP2_MARKER || photoshop) {
      metadataRanges.push({ start: offset, end: segmentEnd, isXmp });
    }
    if (isXmp) xmpRanges.push({ start: offset, end: segmentEnd });
    // Remove whole containers, including split packets and unknown resources.
    // Other APP13 payloads (such as Adobe_CM) are unrelated to Photoshop.
    if (
      photoshop || isXmp ||
      (marker === TAGS.APP13_MARKER && hasHeader(segment, LEGACY_PHOTOSHOP_HEADER)) ||
      (marker === TAGS.APP1_MARKER && hasHeader(segment, EXTENDED_XMP_HEADER))
    ) {
      sanitizeRanges.push({ start: offset, end: segmentEnd });
    }
    offset = segmentEnd;
  }

  return { metadataRanges, xmpRanges, sanitizeRanges };
}

export function getJpegMetadataSegments(
  buffer: ArrayBuffer,
  structure: JpegStructure,
  omitted: ByteRange[] = [],
) {
  const bytes = new Uint8Array(buffer);
  const excluded = new Set(omitted.map((range) => range.start));
  return structure.metadataRanges
    .filter((range) => !excluded.has(range.start))
    .map((range) => bytes.subarray(range.start, range.end));
}

/** Identifier at the start of every APP2 segment that carries (part of) an ICC profile. */
export const ICC_PROFILE_ID = new TextEncoder().encode("ICC_PROFILE\0");

/** True when the segment whose 0xFF marker byte is at `start` is an ICC profile chunk. */
export function isIccProfileSegment(bytes: Uint8Array, start: number) {
  return (
    bytes[start + 1] === 0xe2 &&
    ICC_PROFILE_ID.every((value, index) => bytes[start + 4 + index] === value)
  );
}

function isXmpMetadataSegment(segment: Uint8Array) {
  if (segment.length < 8) {
    return false;
  }
  const xmpHeader = "http://ns.adobe.com/xap/1.0/\0";
  const payloadStart = 4;
  return (
    ((segment[0] << 8) | segment[1]) === TAGS.APP1_MARKER &&
    new TextDecoder().decode(
      segment.subarray(payloadStart, payloadStart + xmpHeader.length),
    ) === xmpHeader
  );
}

/** The JPEG without its ICC profile chunks (the image data is not touched). */
function withoutIccSegments(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  const ranges = scanJpegStructure(buffer).metadataRanges.filter((range) =>
    isIccProfileSegment(bytes, range.start),
  );
  if (!ranges.length) {
    return bytes;
  }
  const result = new Uint8Array(
    bytes.length - ranges.reduce((total, range) => total + range.end - range.start, 0),
  );
  let cursor = 0;
  let writeOffset = 0;
  for (const range of ranges) {
    result.set(bytes.subarray(cursor, range.start), writeOffset);
    writeOffset += range.start - cursor;
    cursor = range.end;
  }
  result.set(bytes.subarray(cursor), writeOffset);
  return result;
}

function getJpegMetadataInsertionOffset(bytes: Uint8Array) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return 2;
  }

  let offset = 2;
  while (offset + 4 <= bytes.length) {
    const marker = (bytes[offset] << 8) | bytes[offset + 1];
    if (marker !== TAGS.APP0) {
      break;
    }

    const segmentEnd = getJpegSegmentEnd(bytes, offset);
    if (segmentEnd === null) {
      break;
    }
    offset = segmentEnd;
  }

  return offset;
}

export function insertJpegMetadataSegments(
  jpegBuffer: ArrayBuffer,
  segments: Uint8Array[],
) {
  if (!segments.length) {
    return jpegBuffer;
  }

  // Encoders (Chrome's canvas among them) write their own sRGB profile. When the
  // caller supplies the profile that really describes the pixels, the encoder's
  // must go: a file with two profiles is invalid, and readers that notice
  // ignore both.
  const bytes = segments.some((segment) => isIccProfileSegment(segment, 0))
    ? withoutIccSegments(jpegBuffer)
    : new Uint8Array(jpegBuffer);
  const insertionOffset = getJpegMetadataInsertionOffset(bytes);
  const metadataLength = segments.reduce(
    (total, segment) => total + segment.length,
    0,
  );
  const result = new Uint8Array(bytes.length + metadataLength);
  let writeOffset = 0;

  result.set(bytes.slice(0, insertionOffset), writeOffset);
  writeOffset += insertionOffset;

  for (const segment of segments) {
    result.set(segment, writeOffset);
    writeOffset += segment.length;
  }

  result.set(bytes.slice(insertionOffset), writeOffset);
  return result.buffer;
}

export function parseJpegDimensions(arrayBuffer: ArrayBuffer): ImageDimensions | null {
  const view = new DataView(arrayBuffer);
  if (view.byteLength < 4 || view.getUint16(0, false) !== TAGS.JPEG_START) {
    return null;
  }

  let offset = 2;
  while (offset + 4 <= view.byteLength) {
    const marker = view.getUint16(offset, false);
    offset += 2;

    if (marker === TAGS.START_OF_SCAN || marker === TAGS.END_OF_IMAGE) {
      break;
    }

    if ((marker & TAGS.VALID_MARKER_PREFIX) !== TAGS.VALID_MARKER_PREFIX) {
      break;
    }

    const segmentLength = view.getUint16(offset, false);
    const isStartOfFrame =
      (marker >= 0xffc0 && marker <= 0xffc3) ||
      (marker >= 0xffc5 && marker <= 0xffc7) ||
      (marker >= 0xffc9 && marker <= 0xffcb) ||
      (marker >= 0xffcd && marker <= 0xffcf);

    if (isStartOfFrame && offset + 7 <= view.byteLength) {
      return {
        height: view.getUint16(offset + 3, false),
        width: view.getUint16(offset + 5, false),
      };
    }

    offset += segmentLength;
  }

  return null;
}

export function normalizeRenderedExifSegment(
  segment: Uint8Array,
  dimensions: ImageDimensions,
) {
  if (
    segment.length < 18 ||
    ((segment[0] << 8) | segment[1]) !== TAGS.APP1_MARKER
  ) {
    return segment;
  }

  const updated = segment.slice();
  const view = new DataView(updated.buffer);
  const exifPayloadOffset = 4;
  if (
    view.getUint32(exifPayloadOffset, false) !== TAGS.EXIF_HEADER ||
    view.getUint16(exifPayloadOffset + 4, false) !== 0
  ) {
    return segment;
  }

  const tiffStartOffset = exifPayloadOffset + 6;
  const byteOrder = view.getUint16(tiffStartOffset, false);
  const littleEndian = byteOrder === TAGS.LITTLE_ENDIAN;
  if (
    (!littleEndian && byteOrder !== TAGS.BIG_ENDIAN) ||
    view.getUint16(tiffStartOffset + 2, littleEndian) !== 42
  ) {
    return segment;
  }

  const firstIFDOffset =
    tiffStartOffset + view.getUint32(tiffStartOffset + 4, littleEndian);

  function findEntry(ifdOffset: number, tag: number) {
    if (ifdOffset < tiffStartOffset || ifdOffset + 2 > view.byteLength) {
      return null;
    }
    const count = view.getUint16(ifdOffset, littleEndian);
    for (let index = 0; index < count; index++) {
      const entryOffset = ifdOffset + 2 + index * 12;
      if (entryOffset + 12 > view.byteLength) {
        return null;
      }
      if (view.getUint16(entryOffset, littleEndian) === tag) {
        return entryOffset;
      }
    }
    return null;
  }

  function updateUnsignedTag(ifdOffset: number, tag: number, value: number) {
    const entryOffset = findEntry(ifdOffset, tag);
    if (entryOffset === null) {
      return;
    }
    const type = view.getUint16(entryOffset + 2, littleEndian);
    const count = view.getUint32(entryOffset + 4, littleEndian);
    if (count !== 1) {
      return;
    }
    if (type === 3 && value <= 0xffff) {
      view.setUint16(entryOffset + 8, value, littleEndian);
    } else if (type === 4) {
      view.setUint32(entryOffset + 8, value, littleEndian);
    }
  }

  updateUnsignedTag(firstIFDOffset, TAGS.Orientation, 1);

  const exifPointerEntry = findEntry(firstIFDOffset, TAGS.ExifIFDPointer);
  if (exifPointerEntry !== null) {
    const exifIFDOffset =
      tiffStartOffset + view.getUint32(exifPointerEntry + 8, littleEndian);
    updateUnsignedTag(exifIFDOffset, TAGS.ExifImageWidth, dimensions.width);
    updateUnsignedTag(exifIFDOffset, TAGS.ExifImageHeight, dimensions.height);
  }

  return updated;
}

export function createJpegRenderSource(
  arrayBuffer: ArrayBuffer,
  structure: JpegStructure,
) {
  const encodedDimensions = parseJpegDimensions(arrayBuffer);
  if (!encodedDimensions) {
    return new Blob([arrayBuffer], { type: "image/jpeg" });
  }

  const bytes = new Uint8Array(arrayBuffer);
  const parts: BlobPart[] = [];
  let cursor = 0;
  let replacedExif = false;
  for (const range of structure.metadataRanges) {
    const segment = bytes.subarray(range.start, range.end);
    const normalized = normalizeRenderedExifSegment(segment, encodedDimensions);
    if (normalized === segment) {
      continue;
    }
    parts.push(bytes.subarray(cursor, range.start), normalized as BlobPart);
    cursor = range.end;
    replacedExif = true;
  }
  if (!replacedExif) {
    return new Blob([arrayBuffer], { type: "image/jpeg" });
  }
  parts.push(bytes.subarray(cursor));
  return new Blob(parts, { type: "image/jpeg" });
}

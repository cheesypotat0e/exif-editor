/*
 * PNG container helpers: chunk walking, the eXIf chunk (a bare TIFF Exif block)
 * and the XMP iTXt chunk, and rewriting those without touching image data.
 * Pixels are decoded by the browser; nothing here decodes IDAT.
 */
import { ImageFormatError } from "./types";

export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const XMP_KEYWORD = "XML:com.adobe.xmp";
/** Exif kept in text chunks by older tools (ImageMagick, ExifTool before eXIf existed). */
const LEGACY_EXIF_KEYWORDS = new Set(["Raw profile type exif", "Raw profile type APP1"]);
const TEXT_CHUNKS = new Set(["tEXt", "zTXt", "iTXt"]);
/** Chunks a re-encode reproduces itself, or carries over (eXIf, iCCP, XMP). */
const REENCODED_CHUNKS = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "eXIf", "iCCP", "sRGB", "gAMA", "cHRM"]);

export type PngChunk = {
  type: string;
  /** Offset of the length field. */
  start: number;
  /** Offset just past the CRC. */
  end: number;
  dataStart: number;
  dataEnd: number;
};

export type PngImageInfo = {
  width: number;
  height: number;
  bitDepth: number;
  hasAlpha: boolean;
  animated: boolean;
  /** Content a re-encode does not carry over, in plain language. */
  droppedOnReencode: string[];
};

export type PngDocument = {
  bytes: Uint8Array;
  chunks: PngChunk[];
  image: PngImageInfo;
  exif?: PngChunk;
  /** Exif in a "Raw profile type exif/APP1" text chunk, used when there is no eXIf. */
  legacyExif?: PngChunk;
  /** Uncompressed XMP packet. A compressed one is reported in droppedOnReencode. */
  xmp?: { chunk: PngChunk; packet: Uint8Array };
  iccp?: PngChunk;
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number) {
  let crc = 0xffffffff;
  for (let index = start; index < end; index++) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u32(bytes: Uint8Array, offset: number) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function latin1(bytes: Uint8Array) {
  return String.fromCharCode(...bytes);
}

export function isPng(bytes: Uint8Array) {
  return bytes.length >= 8 && PNG_SIGNATURE.every((value, index) => bytes[index] === value);
}

/** Keyword of a tEXt/zTXt/iTXt chunk. */
function textKeyword(bytes: Uint8Array, chunk: PngChunk) {
  const data = bytes.subarray(chunk.dataStart, chunk.dataEnd);
  const nul = data.indexOf(0);
  return nul === -1 ? "" : latin1(data.subarray(0, nul));
}

/** The packet of an uncompressed XMP iTXt chunk, "compressed" for a compressed one, or null. */
function readXmp(bytes: Uint8Array, chunk: PngChunk): Uint8Array | "compressed" | null {
  if (chunk.type !== "iTXt" || textKeyword(bytes, chunk) !== XMP_KEYWORD) {
    return null;
  }
  let offset = chunk.dataStart + XMP_KEYWORD.length + 1;
  if (bytes[offset] !== 0) {
    return "compressed";
  }
  offset += 2; // compression flag, method
  for (let field = 0; field < 2; field++) {
    // language tag, translated keyword
    const nul = bytes.indexOf(0, offset);
    if (nul === -1 || nul >= chunk.dataEnd) {
      throw new ImageFormatError("malformed", "The XMP text chunk is damaged");
    }
    offset = nul + 1;
  }
  return bytes.slice(offset, chunk.dataEnd);
}

/** Parse a PNG's chunk list. Throws ImageFormatError for anything damaged. */
export function parsePng(bytes: Uint8Array): PngDocument {
  const malformed = (what: string): never => {
    throw new ImageFormatError("malformed", `The PNG file is damaged (${what})`);
  };
  if (!isPng(bytes)) {
    malformed("signature");
  }
  const chunks: PngChunk[] = [];
  let offset = 8;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) {
      malformed("truncated chunk");
    }
    const length = u32(bytes, offset);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      malformed("truncated chunk");
    }
    const type = latin1(bytes.subarray(offset + 4, offset + 8));
    if (!/^[A-Za-z]{4}$/.test(type)) {
      malformed("invalid chunk type");
    }
    if (crc32(bytes, offset + 4, dataEnd) !== u32(bytes, dataEnd)) {
      malformed(`bad checksum in ${type}`);
    }
    chunks.push({ type, start: offset, end: dataEnd + 4, dataStart, dataEnd });
    offset = dataEnd + 4;
    if (type === "IEND") {
      break;
    }
  }
  const ihdr = chunks[0];
  if (!ihdr || ihdr.type !== "IHDR" || ihdr.dataEnd - ihdr.dataStart !== 13) {
    malformed("missing header");
  }
  if (chunks[chunks.length - 1].type !== "IEND" || !chunks.some((chunk) => chunk.type === "IDAT")) {
    malformed("missing image data");
  }

  const colourType = bytes[ihdr.dataStart + 9];
  const doc: PngDocument = {
    bytes,
    chunks,
    image: {
      width: u32(bytes, ihdr.dataStart),
      height: u32(bytes, ihdr.dataStart + 4),
      bitDepth: bytes[ihdr.dataStart + 8],
      hasAlpha: colourType === 4 || colourType === 6 || chunks.some((chunk) => chunk.type === "tRNS"),
      animated: chunks.some((chunk) => chunk.type === "acTL"),
      droppedOnReencode: [],
    },
  };
  const dropped = new Set<string>();
  for (const chunk of chunks) {
    if (chunk.type === "eXIf") {
      doc.exif ??= chunk;
    } else if (chunk.type === "iCCP") {
      doc.iccp ??= chunk;
    } else if (TEXT_CHUNKS.has(chunk.type)) {
      const xmp = readXmp(bytes, chunk);
      if (xmp instanceof Uint8Array) {
        doc.xmp ??= { chunk, packet: xmp };
      } else if (xmp === "compressed") {
        dropped.add("compressed XMP");
      } else if (LEGACY_EXIF_KEYWORDS.has(textKeyword(bytes, chunk))) {
        doc.legacyExif ??= chunk;
      } else {
        dropped.add("PNG text (comments, title and similar)");
      }
    } else if (!REENCODED_CHUNKS.has(chunk.type)) {
      dropped.add(`PNG ${chunk.type} chunk`);
    }
  }
  doc.image.droppedOnReencode = [...dropped];
  return doc;
}

/**
 * The Exif TIFF block: from eXIf, or else from a legacy "Raw profile type" text
 * chunk (hex text, as ImageMagick and older ExifTool write it). A legacy chunk
 * that cannot be read is an error, so its Exif is never silently replaced.
 */
export async function getPngExifTiff(doc: PngDocument): Promise<Uint8Array | null> {
  if (doc.exif) {
    return doc.bytes.slice(doc.exif.dataStart, doc.exif.dataEnd);
  }
  const chunk = doc.legacyExif;
  if (!chunk) {
    return null;
  }
  try {
    const data = doc.bytes.subarray(chunk.dataStart, chunk.dataEnd);
    let offset = data.indexOf(0) + 1;
    let body: Uint8Array;
    if (chunk.type === "tEXt") {
      body = data.subarray(offset);
    } else if (chunk.type === "zTXt") {
      body = await zlib(data.subarray(offset + 1), new DecompressionStream("deflate"));
    } else {
      const compressed = data[offset] === 1;
      offset = data.indexOf(0, data.indexOf(0, offset + 2) + 1) + 1; // past language tag and translated keyword
      body = compressed ? await zlib(data.subarray(offset), new DecompressionStream("deflate")) : data.subarray(offset);
    }
    const [, lengthText, ...hexLines] = latin1(body).trim().split(/\s+/);
    const hex = hexLines.join("");
    const length = Number(lengthText);
    if (!/^([0-9a-f]{2})*$/i.test(hex) || hex.length !== length * 2) {
      throw new Error("bad hex");
    }
    let tiff = Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
    if (latin1(tiff.subarray(0, 6)) === "Exif\0\0") {
      tiff = tiff.slice(6);
    }
    const header = latin1(tiff.subarray(0, 4));
    if (header !== "II*\0" && header !== "MM\0*") {
      throw new Error("not TIFF");
    }
    return tiff;
  } catch {
    throw new ImageFormatError("unsupported-metadata", "The Exif stored in a PNG text chunk is damaged");
  }
}

export function makeChunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let index = 0; index < 4; index++) {
    out[4 + index] = type.charCodeAt(index);
  }
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function makeXmpChunk(packet: Uint8Array) {
  const header = new TextEncoder().encode(`${XMP_KEYWORD}\0\0\0\0\0`); // keyword, flag, method, language, translated keyword
  const data = new Uint8Array(header.length + packet.length);
  data.set(header);
  data.set(packet, header.length);
  return makeChunk("iTXt", data);
}

async function zlib(bytes: Uint8Array, stream: CompressionStream | DecompressionStream) {
  const response = new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await response.arrayBuffer());
}

/** The ICC profile of the iCCP chunk, or null. */
export async function getPngIccProfile(doc: PngDocument): Promise<Uint8Array | null> {
  if (!doc.iccp) {
    return null;
  }
  const data = doc.bytes.subarray(doc.iccp.dataStart, doc.iccp.dataEnd);
  const nul = data.indexOf(0);
  try {
    if (nul < 1 || data[nul + 1] !== 0) {
      throw new Error("unknown layout");
    }
    return await zlib(data.subarray(nul + 2), new DecompressionStream("deflate"));
  } catch {
    throw new ImageFormatError("unsupported-metadata", "The embedded colour profile is damaged");
  }
}

/** iCCP chunk data (name, method, zlib stream) for `profile`. */
export async function makeIccpData(profile: Uint8Array) {
  const compressed = await zlib(profile, new CompressionStream("deflate"));
  const header = new TextEncoder().encode("ICC Profile\0\0");
  const data = new Uint8Array(header.length + compressed.length);
  data.set(header);
  data.set(compressed, header.length);
  return data;
}

export type PngMetadataEdits = {
  /** New Exif TIFF block; null removes it, undefined keeps what is there. */
  exifTiff?: Uint8Array | null;
  /** New XMP packet; null removes it, undefined keeps what is there. */
  xmp?: Uint8Array | null;
  /** iCCP chunk data to attach (replacing any other colour space chunks). */
  iccp?: Uint8Array;
};

/**
 * Rewrite the metadata chunks of a PNG; every other chunk, IDAT included, is
 * copied byte for byte. New eXIf and XMP chunks go just before the first IDAT,
 * a new iCCP right after IHDR.
 */
export function editPngMetadata(doc: PngDocument, edits: PngMetadataEdits): Uint8Array {
  const { bytes } = doc;
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let inserted = false;
  for (const chunk of doc.chunks) {
    const type = chunk.type;
    if (type === "IDAT" && !inserted) {
      inserted = true;
      if (edits.exifTiff) {
        parts.push(makeChunk("eXIf", edits.exifTiff));
      }
      if (edits.xmp) {
        parts.push(makeXmpChunk(edits.xmp));
      }
    }
    const replacesExif = edits.exifTiff !== undefined;
    const isExif =
      type === "eXIf" || (TEXT_CHUNKS.has(type) && LEGACY_EXIF_KEYWORDS.has(textKeyword(bytes, chunk)));
    const isXmp = TEXT_CHUNKS.has(type) && textKeyword(bytes, chunk) === XMP_KEYWORD;
    const isColour = type === "iCCP" || type === "sRGB" || type === "gAMA" || type === "cHRM";
    if ((replacesExif && isExif) || (edits.xmp !== undefined && isXmp) || (edits.iccp && isColour)) {
      continue;
    }
    parts.push(bytes.subarray(chunk.start, chunk.end));
    if (type === "IHDR" && edits.iccp) {
      parts.push(makeChunk("iCCP", edits.iccp));
    }
  }
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

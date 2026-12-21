/*
 * Everything that happens when a photo is saved in a way that is not a plain
 * JPEG->JPEG save: metadata-only HEIC/PNG edits, re-encodes and conversions
 * between JPEG, HEIC and PNG. Independent of the DOM so it can be tested in Node.
 *
 *   planExport    - decides what an export would do and what it cannot do safely
 *   exportImage   - performs it
 *
 * Metadata-only edits never decode or re-encode pixels. Anything that has to
 * touch pixels (resize, timestamp label, format change) is a re-encode, and a
 * re-encode states what it does not carry over instead of silently dropping it.
 */
import { MAX_CODEC_PIXELS, type EncodedHevc } from "./codecs/heicCodec";
import { getHeicCodec, type HeicCodec } from "./codecs/heicClient";
import {
  buildHeic,
  editHeicMetadata,
  getHeicExifTiff,
  makeExifItemPayload,
  parseHeic,
  type HeicDocument,
  type HeicImageInfo,
} from "./formats/heic";
import {
  editPngMetadata,
  getPngIccProfile,
  makeIccpData,
  parsePng,
  type PngDocument,
  type PngImageInfo,
} from "./formats/png";
import {
  createJpegRenderSource,
  insertJpegMetadataSegments,
} from "./formats/jpeg";
import {
  describeUnsupportedJpegData,
  getExifTiff,
  getJpegIccProfile,
  getXmpPacket,
  makeExifSegment,
  makeIccSegments,
  makeXmpSegment,
  MAX_CARRIER_XMP,
  normalizeExifTiff,
  resetXmpOrientation,
} from "./formats/metadata";
import {
  IMAGE_FORMATS,
  ImageFormatError,
  type ImageDimensions,
  type ImageFormatId,
  type JpegStructure,
} from "./formats/types";
import type { TimestampLabelSpec } from "./render/label";
import { renderJpeg, renderPixels, renderPng } from "./render/client";
import type { RenderJob } from "./render/pipeline";

export type JpegExportSource = {
  format: "jpeg";
  buffer: ArrayBuffer;
  structure: JpegStructure;
  /** EXIF orientation of the stored pixels (applied while rendering). */
  orientation: number;
};

export type HeicExportSource = {
  format: "heic";
  /** The file exactly as it was imported. Never modified. */
  bytes: Uint8Array;
  doc: HeicDocument;
  /** JPEG-shaped carrier holding the (edited) Exif block and XMP packet. */
  carrier: ArrayBuffer;
  /** Exif TIFF block as it was right after import, to tell whether anything was edited. */
  pristineTiff: Uint8Array | null;
};

export type PngExportSource = {
  format: "png";
  /** The file exactly as it was imported. Never modified. */
  bytes: Uint8Array;
  doc: PngDocument;
  /** JPEG-shaped carrier holding the (edited) Exif block and XMP packet. */
  carrier: ArrayBuffer;
  /** Exif TIFF block as it was right after import, to tell whether anything was edited. */
  pristineTiff: Uint8Array | null;
  /** EXIF orientation of the stored pixels (applied while rendering). */
  orientation: number;
};

export type ExportSource = JpegExportSource | HeicExportSource | PngExportSource;

export type ExportPlan = {
  /**
   * "metadata": the file is rewritten without touching image data (HEIC and PNG only here).
   * "reencode": pixels are decoded and encoded again.
   */
  mode: "metadata" | "reencode";
  /** Reasons the export cannot be done safely. Empty when it can. */
  blockers: string[];
  /** Content of the source that the output will not contain. */
  dropped: string[];
  /** Other facts the user should know. */
  notes: string[];
};

export type PlanInput = {
  source: ImageFormatId;
  output: ImageFormatId;
  /** A resize or timestamp label is requested, so pixels change even without a format change. */
  changesPixels: boolean;
  /** Requested output size. */
  size: ImageDimensions;
  heic?: HeicImageInfo;
  png?: PngImageInfo;
  /** Unsupported content found in a JPEG source (see describeUnsupportedJpegData). */
  jpegUnsupported?: string[];
  /** Size of the XMP packet that would be written, if any. */
  xmpBytes?: number;
};

const SRGB_LIKE_PRIMARIES = new Set([1, 2]);
const SRGB_LIKE_TRANSFERS = new Set([1, 2, 6, 13]);

/** Why the colours of a HEIC cannot be carried through a re-encode, or null if they can. */
function describeColourBlocker(image: HeicImageInfo) {
  if (image.bitDepth > 8) {
    return `The image is ${image.bitDepth}-bit; re-encoding would reduce it to 8-bit and lose its extra range`;
  }
  const colour = image.colour;
  if (colour.kind === "nclx" && (!SRGB_LIKE_PRIMARIES.has(colour.primaries) || !SRGB_LIKE_TRANSFERS.has(colour.transfer))) {
    return `The image uses a colour space (nclx primaries ${colour.primaries}, transfer ${colour.transfer}) that cannot be re-encoded without changing its colours`;
  }
  return null;
}

export function planExport(input: PlanInput): ExportPlan {
  const plan: ExportPlan = { mode: "metadata", blockers: [], dropped: [], notes: [] };
  const reencode = input.source !== input.output || input.changesPixels;
  if (!reencode) {
    if (input.source !== "jpeg") {
      plan.notes.push("Only the metadata is rewritten; the image data is copied unchanged.");
    }
    return plan;
  }
  plan.mode = "reencode";

  if (input.size.width * input.size.height > MAX_CODEC_PIXELS) {
    plan.blockers.push("The requested size is too large to process in the browser");
  }

  if (input.source === "heic" && input.heic) {
    const image = input.heic;
    if (image.hasAlpha) {
      plan.blockers.push("The image has a transparency (alpha) channel, which cannot be kept when re-encoding");
    }
    const colourBlocker = describeColourBlocker(image);
    if (colourBlocker) {
      plan.blockers.push(colourBlocker);
    }
    if (image.displayWidth * image.displayHeight > MAX_CODEC_PIXELS) {
      plan.blockers.push("The image is too large to re-encode in the browser");
    }
    plan.dropped.push(...image.droppedOnReencode.filter((item) => item !== "alpha channel"));
    if (image.rotation !== 0 || image.mirrored) {
      plan.notes.push("The rotation/mirroring stored in the HEIC is applied to the pixels.");
    }
    if (image.crop) {
      plan.notes.push("The crop stored in the HEIC is applied to the pixels.");
    }
  }
  if (input.source === "png" && input.png) {
    const image = input.png;
    if (image.animated) {
      plan.blockers.push("The PNG is animated; re-encoding would keep only its first frame");
    }
    if (image.bitDepth > 8) {
      plan.blockers.push(`The image is ${image.bitDepth}-bit; re-encoding would reduce it to 8-bit and lose its extra range`);
    }
    if (image.hasAlpha && input.output !== "png") {
      plan.blockers.push(
        `The image has transparency, which ${IMAGE_FORMATS[input.output].label} cannot keep; save it as PNG instead`,
      );
    }
    plan.dropped.push(...image.droppedOnReencode);
  }
  if (input.source === "jpeg" && input.jpegUnsupported && input.source !== input.output) {
    plan.dropped.push(...input.jpegUnsupported);
  }
  if (input.output === "jpeg" && input.xmpBytes !== undefined && input.xmpBytes > MAX_CARRIER_XMP) {
    plan.dropped.push("XMP (too large to fit in a JPEG segment)");
  }
  if (input.output === "heic") {
    plan.notes.push(
      "HEIC output is produced by a built-in encoder with a fixed, medium quality (there is no quality setting).",
    );
  }
  if (input.source !== input.output) {
    plan.notes.push(
      "Exif, XMP and the colour profile are copied. The Exif orientation is set to upright and its stored size is updated.",
    );
  }
  return plan;
}

// ---------------------------------------------------------------------------

export type ExportDeps = {
  codec: HeicCodec;
  renderJpeg: typeof renderJpeg;
  renderPixels: typeof renderPixels;
  renderPng: typeof renderPng;
};

export type ExportInput = {
  source: ExportSource;
  output: ImageFormatId;
  /** Output size in display (upright) orientation. */
  size: ImageDimensions;
  label?: TimestampLabelSpec;
  xmpRemoved: boolean;
};

function bytesEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}

/** The edited Exif TIFF block of a carrier, or null when it is unchanged since import. */
function getChangedTiff(source: HeicExportSource | PngExportSource) {
  const tiff = getExifTiff(source.carrier);
  if (!tiff && source.doc.exif) {
    throw new ImageFormatError("unsupported-metadata", "The Exif block is missing from the editor state");
  }
  return tiff && !(source.pristineTiff && bytesEqual(tiff, source.pristineTiff)) ? tiff : null;
}

/** HEIC -> HEIC without touching image data. */
export function exportHeicMetadataOnly(source: HeicExportSource, xmpRemoved: boolean): Uint8Array {
  const tiff = getChangedTiff(source);
  const removeXmp = xmpRemoved && !!source.doc.xmp;
  if (!tiff && !removeXmp) {
    // Nothing to write: hand back the original bytes.
    return source.bytes;
  }
  return editHeicMetadata(source.doc, {
    exifTiff: tiff ?? undefined,
    removeXmp,
  });
}

/** PNG -> PNG without touching image data. */
export function exportPngMetadataOnly(source: PngExportSource, xmpRemoved: boolean): Uint8Array {
  const tiff = getChangedTiff(source);
  const removeXmp = xmpRemoved && !!source.doc.xmp;
  if (!tiff && !removeXmp) {
    return source.bytes;
  }
  return editPngMetadata(source.doc, {
    exifTiff: tiff ?? undefined,
    xmp: removeXmp ? null : undefined,
  });
}

function qualityFor(label: TimestampLabelSpec | undefined) {
  return label ? 0.95 : 0.92;
}

type Gathered = {
  tiff: Uint8Array | null;
  xmp: Uint8Array | null;
  icc: Uint8Array | null;
};

async function gatherMetadata(source: ExportSource, xmpRemoved: boolean): Promise<Gathered> {
  if (source.format === "jpeg") {
    return {
      tiff: getExifTiff(source.buffer),
      xmp: xmpRemoved ? null : getXmpPacket(source.buffer),
      icc: getJpegIccProfile(source.buffer),
    };
  }
  if (source.format === "png") {
    return {
      tiff: getExifTiff(source.carrier),
      xmp: xmpRemoved || !source.doc.xmp ? null : source.doc.xmp.packet,
      icc: await getPngIccProfile(source.doc),
    };
  }
  const colour = source.doc.image.colour;
  return {
    tiff: getExifTiff(source.carrier),
    xmp: xmpRemoved || !source.doc.xmp ? null : source.doc.xmp.packet,
    icc: colour.kind === "icc" ? colour.profile : null,
  };
}

async function renderJob(
  source: ExportSource,
  size: ImageDimensions,
  label: TimestampLabelSpec | undefined,
  icc: Uint8Array | null,
  codec: HeicCodec,
): Promise<RenderJob> {
  if (source.format === "jpeg") {
    return {
      source: { kind: "encoded", blob: createJpegRenderSource(source.buffer, source.structure) },
      width: size.width,
      height: size.height,
      orientation: source.orientation,
      label,
      // The profile is copied to the output, so the pixel values must stay as stored.
      colorConversion: icc ? "none" : "default",
    };
  }
  if (source.format === "png") {
    return {
      source: { kind: "encoded", blob: new Blob([source.bytes as BlobPart], { type: IMAGE_FORMATS.png.mime }) },
      width: size.width,
      height: size.height,
      orientation: source.orientation,
      label,
      colorConversion: icc ? "none" : "default",
    };
  }
  return {
    source: { kind: "pixels", pixels: await codec.decode(source.bytes) },
    width: size.width,
    height: size.height,
    label,
  };
}

/** Everything that decodes and encodes pixels: HEIC/PNG re-encodes and all conversions. */
async function reencode(input: ExportInput, deps: ExportDeps): Promise<Blob> {
  const { source, output, size, label, xmpRemoved } = input;
  const metadata = await gatherMetadata(source, xmpRemoved);
  const tiff = metadata.tiff ? normalizeExifTiff(metadata.tiff, size) : null;
  const xmp = metadata.xmp ? resetXmpOrientation(metadata.xmp) : null;
  const job = await renderJob(source, size, label, metadata.icc, deps.codec);

  if (output === "jpeg") {
    const rendered = await deps.renderJpeg(job, qualityFor(label));
    const segments: Uint8Array[] = [];
    if (tiff) {
      segments.push(makeExifSegment(tiff));
    }
    const xmpSegment = xmp ? makeXmpSegment(xmp) : null;
    if (xmpSegment) {
      segments.push(xmpSegment);
    }
    if (metadata.icc) {
      segments.push(...makeIccSegments(metadata.icc));
    }
    return new Blob([insertJpegMetadataSegments(await rendered.arrayBuffer(), segments)], {
      type: IMAGE_FORMATS.jpeg.mime,
    });
  }

  if (output === "png") {
    const rendered = parsePng(new Uint8Array(await (await deps.renderPng(job)).arrayBuffer()));
    const bytes = editPngMetadata(rendered, {
      exifTiff: tiff,
      xmp,
      iccp: metadata.icc ? await makeIccpData(metadata.icc) : undefined,
    });
    return new Blob([bytes as BlobPart], { type: IMAGE_FORMATS.png.mime });
  }

  const pixels = await deps.renderPixels(job);
  const encoded: EncodedHevc = await deps.codec.encode(pixels);
  const bytes = buildHeic({
    width: encoded.width,
    height: encoded.height,
    coded: encoded.coded,
    hvcC: encoded.hvcC,
    data: encoded.data,
    icc: metadata.icc ?? undefined,
    exifPayload: tiff ? makeExifItemPayload(tiff) : undefined,
    xmpPacket: xmp ?? undefined,
  });
  verifyBuiltHeic(bytes, { width: pixels.width, height: pixels.height, tiff, xmp });
  return new Blob([bytes as BlobPart], { type: IMAGE_FORMATS.heic.mime });
}

/** Parse what was just written and compare it with what was intended. */
function verifyBuiltHeic(
  bytes: Uint8Array,
  expected: { width: number; height: number; tiff: Uint8Array | null; xmp: Uint8Array | null },
) {
  const fail = (what: string): never => {
    throw new ImageFormatError("encode-failed", `The HEIC output failed verification (${what})`);
  };
  const doc = parseHeic(bytes);
  if (doc.image.displayWidth !== expected.width || doc.image.displayHeight !== expected.height) {
    fail("size");
  }
  const tiff = getHeicExifTiff(doc);
  if (!!tiff !== !!expected.tiff || (tiff && expected.tiff && !bytesEqual(tiff, expected.tiff))) {
    fail("Exif");
  }
  if (!!doc.xmp !== !!expected.xmp || (doc.xmp && expected.xmp && !bytesEqual(doc.xmp.packet, expected.xmp))) {
    fail("XMP");
  }
}

/**
 * Decode, resize/label and encode again in the output format, carrying over
 * Exif, XMP and the colour profile. Throws ImageFormatError("unsupported-conversion")
 * when planExport reports a blocker. JPEG -> JPEG is not handled here.
 */
export async function exportReencoded(
  input: ExportInput,
  deps: Partial<ExportDeps> = {},
): Promise<Blob> {
  const { source, output } = input;
  const plan = planExport({
    source: source.format,
    output,
    changesPixels: true,
    size: input.size,
    heic: source.format === "heic" ? source.doc.image : undefined,
    png: source.format === "png" ? source.doc.image : undefined,
    jpegUnsupported: source.format === "jpeg" ? describeUnsupportedJpegData(source.buffer) : undefined,
  });
  if (plan.blockers.length) {
    throw new ImageFormatError("unsupported-conversion", plan.blockers.join("; "));
  }
  return reencode(input, {
    codec: deps.codec ?? getHeicCodec(),
    renderJpeg: deps.renderJpeg ?? renderJpeg,
    renderPixels: deps.renderPixels ?? renderPixels,
    renderPng: deps.renderPng ?? renderPng,
  });
}

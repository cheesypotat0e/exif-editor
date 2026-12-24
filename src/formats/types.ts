export type ImageFormatId = "jpeg" | "heic" | "png";

export type ImageDimensions = {
  width: number;
  height: number;
};

export type ByteRange = { start: number; end: number };

export type JpegStructure = {
  metadataRanges: Array<ByteRange & { isXmp: boolean }>;
  xmpRanges: ByteRange[];
  /** XMP and Photoshop segments in file order, including undecodable resources. */
  sanitizeRanges: ByteRange[];
};

export type ImageFormatInfo = {
  id: ImageFormatId;
  label: string;
  mime: string;
  /** Extension used when a file is saved in this format (lower case, with dot). */
  extension: string;
  /** Every extension we treat as this format when importing. */
  importExtensions: readonly string[];
  importMimeTypes: readonly string[];
};

export const IMAGE_FORMATS: Record<ImageFormatId, ImageFormatInfo> = {
  jpeg: {
    id: "jpeg",
    label: "JPEG",
    mime: "image/jpeg",
    extension: ".jpg",
    importExtensions: [".jpg", ".jpeg"],
    importMimeTypes: ["image/jpeg"],
  },
  heic: {
    id: "heic",
    label: "HEIC",
    mime: "image/heic",
    extension: ".heic",
    importExtensions: [".heic", ".heif"],
    importMimeTypes: ["image/heic", "image/heif"],
  },
  png: {
    id: "png",
    label: "PNG",
    mime: "image/png",
    extension: ".png",
    importExtensions: [".png"],
    importMimeTypes: ["image/png"],
  },
};

export const IMAGE_FORMAT_IDS = Object.keys(IMAGE_FORMATS) as ImageFormatId[];

/**
 * Raised when a file is recognisable but cannot be handled safely: either it is
 * malformed/truncated, or it uses a structure we deliberately do not support.
 * `code` is stable so the UI and tests can distinguish the reasons.
 */
export type ImageFormatErrorCode =
  | "malformed"
  | "not-an-image"
  | "unsupported-sequence"
  | "unsupported-multiple-images"
  | "unsupported-codec"
  | "unsupported-feature"
  | "unsupported-storage"
  | "unsupported-metadata"
  | "unsupported-conversion"
  | "codec-unavailable"
  | "decode-failed"
  | "encode-failed";

export class ImageFormatError extends Error {
  readonly code: ImageFormatErrorCode;

  constructor(code: ImageFormatErrorCode, message: string) {
    super(message);
    this.name = "ImageFormatError";
    this.code = code;
  }
}

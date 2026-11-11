/*
 * HEVC/HEIC pixel codecs. These functions are independent of where they run:
 * the caller passes in the loaded WebAssembly modules (inside a Worker in the
 * app, directly in Node for tests).
 *
 *   decode: libheif-js (LGPL-3.0, decode only here)   -> RGBA pixels
 *   encode: elheif (MIT wrapper; libheif LGPL-3.0, kvazaar BSD-3-Clause, libde265 LGPL-3.0)
 *
 * The encoder is only used to produce the HEVC bitstream. Its container output
 * (which carries an auxiliary alpha image and no colour/Exif/XMP information)
 * is discarded; formats/heic.ts re-wraps the coded image with the real metadata.
 */
import { extractEncodedImage } from "../formats/heic";
import { ImageFormatError } from "../formats/types";
import type { PixelBuffer } from "../render/pipeline";

/** Refuse images whose RGBA buffer would be unreasonably large (about 480 MB). */
export const MAX_CODEC_PIXELS = 120_000_000;

export type EncodedHevc = {
  /** Size of the picture as shown. */
  width: number;
  height: number;
  /** Set when the encoder padded the picture: its stored size and the clap property that trims it. */
  coded?: { width: number; height: number; clap: Uint8Array };
  hvcC: Uint8Array;
  data: Uint8Array;
};

type HeifImageHandle = {
  get_width(): number;
  get_height(): number;
  display(
    target: { data: Uint8ClampedArray; width: number; height: number },
    callback: (result: { data: Uint8ClampedArray } | null) => void,
  ): void;
};

export type LibheifModule = {
  HeifDecoder: new () => { decode(data: Uint8Array): HeifImageHandle[] };
};

export type ElheifModule = {
  jsEncodeImage(
    rgba: Uint8Array,
    width: number,
    height: number,
  ): { err: string; data: Uint8Array };
};

export type ElheifInit = (module: Record<string, unknown>) => void;

/** libheif-js exports either a ready module, a promise, or a factory depending on how it was loaded. */
export async function resolveLibheif(candidate: unknown): Promise<LibheifModule> {
  let value: unknown = candidate;
  if (typeof value === "function" && !(value as { HeifDecoder?: unknown }).HeifDecoder) {
    value = (value as () => unknown)();
  }
  value = await value;
  const withReady = value as { ready?: Promise<unknown>; HeifDecoder?: unknown };
  if (!withReady?.HeifDecoder && withReady?.ready) {
    value = await withReady.ready;
  }
  if (!(value as LibheifModule)?.HeifDecoder) {
    throw new ImageFormatError("codec-unavailable", "The HEIC decoder failed to initialize");
  }
  return value as LibheifModule;
}

export function resolveElheif(init: ElheifInit | undefined): Promise<ElheifModule> {
  if (typeof init !== "function") {
    return Promise.reject(
      new ImageFormatError("codec-unavailable", "The HEIC encoder failed to load"),
    );
  }
  return new Promise<ElheifModule>((resolve, reject) => {
    const module: Record<string, unknown> = {};
    module.onRuntimeInitialized = () => resolve(module as unknown as ElheifModule);
    try {
      init(module);
    } catch (error) {
      reject(
        new ImageFormatError(
          "codec-unavailable",
          `The HEIC encoder failed to initialize: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  });
}

function assertSize(width: number, height: number) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 65535 ||
    height > 65535 ||
    width * height > MAX_CODEC_PIXELS
  ) {
    throw new ImageFormatError(
      "unsupported-feature",
      `Image size ${width}x${height} is too large to process in the browser`,
    );
  }
}

/**
 * Decode the primary image. libheif applies irot/imir/clap, so the result is in
 * display orientation and its size is the display size.
 */
export async function decodeHeic(
  libheif: LibheifModule,
  bytes: Uint8Array,
): Promise<PixelBuffer> {
  let images: HeifImageHandle[];
  try {
    images = new libheif.HeifDecoder().decode(bytes);
  } catch (error) {
    throw new ImageFormatError(
      "decode-failed",
      `The HEIC image could not be decoded (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!Array.isArray(images) || images.length !== 1) {
    throw new ImageFormatError(
      "decode-failed",
      "Expected exactly one image in the HEIC file",
    );
  }
  const image = images[0];
  const width = image.get_width();
  const height = image.get_height();
  assertSize(width, height);
  const data = await new Promise<Uint8ClampedArray>((resolve, reject) => {
    try {
      image.display(
        { data: new Uint8ClampedArray(width * height * 4), width, height },
        (result) =>
          result
            ? resolve(result.data)
            : reject(
                new ImageFormatError("decode-failed", "The HEIC image could not be decoded"),
              ),
      );
    } catch (error) {
      reject(
        new ImageFormatError(
          "decode-failed",
          `The HEIC image could not be decoded (${error instanceof Error ? error.message : String(error)})`,
        ),
      );
    }
  });
  return { width, height, data };
}

/** Encode opaque RGBA pixels to an HEVC image and return its coded data. */
export function encodeHevc(elheif: ElheifModule, pixels: PixelBuffer): EncodedHevc {
  assertSize(pixels.width, pixels.height);
  if (pixels.data.length !== pixels.width * pixels.height * 4) {
    throw new ImageFormatError("encode-failed", "Pixel buffer does not match the image size");
  }
  // The output has no alpha: make sure the encoder is not fed partially transparent pixels.
  const rgba = new Uint8Array(pixels.data.length);
  rgba.set(pixels.data);
  for (let index = 3; index < rgba.length; index += 4) {
    rgba[index] = 255;
  }
  const result = elheif.jsEncodeImage(rgba, pixels.width, pixels.height);
  if (result.err) {
    throw new ImageFormatError("encode-failed", `The HEIC encoder failed: ${result.err}`);
  }
  let encoded: EncodedHevc;
  try {
    encoded = extractEncodedImage(result.data);
  } catch (error) {
    throw new ImageFormatError(
      "encode-failed",
      `The HEIC encoder produced an unexpected file (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (encoded.width !== pixels.width || encoded.height !== pixels.height) {
    throw new ImageFormatError(
      "encode-failed",
      `The HEIC encoder produced a ${encoded.width}x${encoded.height} image instead of ${pixels.width}x${pixels.height}`,
    );
  }
  return encoded;
}

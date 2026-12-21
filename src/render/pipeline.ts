/*
 * Decode -> resize/orient -> optional label -> encode, shared by the render
 * worker and the main-thread fallback. The pipeline is host-agnostic: the host
 * supplies canvases and the JPEG encoder, so the same code runs in a Worker
 * (OffscreenCanvas) and on the main thread (HTMLCanvasElement).
 */
import type { ImageDimensions } from "../formats/types";
import { drawTimestampLabel, type TimestampLabelSpec } from "./label";
import {
  drawOrientedImage,
  fitToMaxEdge,
  getDecodeDimensions,
  getDisplayDimensions,
  type Canvas2D,
} from "./resize";

export type PixelBuffer = {
  width: number;
  height: number;
  /** RGBA, 8 bits per channel, row-major, not premultiplied. */
  data: Uint8ClampedArray;
};

export type RasterSource =
  /** A browser-decodable image (JPEG). Stored orientation is applied by the pipeline. */
  | { kind: "encoded"; blob: Blob }
  /** Already-upright pixels (e.g. decoded from HEIC, where irot/imir are applied by the decoder). */
  | { kind: "pixels"; pixels: PixelBuffer };

export type RenderJob = {
  source: RasterSource;
  /** Requested output size in display (upright) orientation. */
  width?: number;
  height?: number;
  /** Downscale so the longest output edge is at most this (previews/thumbnails). */
  maxEdge?: number;
  /** EXIF orientation of an encoded source. Pixel sources are always upright. */
  orientation?: number;
  label?: TimestampLabelSpec;
  /**
   * "none" decodes without the browser converting to sRGB. Use it when the
   * source's own ICC profile is re-attached to the output, so the pixels and
   * the profile stay consistent. Previews keep the default so they look right.
   */
  colorConversion?: "default" | "none";
};

export type RenderOutput =
  | { kind: "jpeg"; quality: number }
  | { kind: "png" }
  | { kind: "pixels" };

export type RenderResult =
  | { kind: "jpeg" | "png"; blob: Blob }
  | { kind: "pixels"; pixels: PixelBuffer };

export type RenderRequest = { id: number; job: RenderJob; output: RenderOutput };
export type RenderResponse =
  | { id: number; result: RenderResult }
  | { id: number; error: string };

type CanvasLike = HTMLCanvasElement | OffscreenCanvas;

export type DecodedImage = {
  image: CanvasImageSource;
  /** Orientation still to be applied when drawing (1 if the decoder already applied it). */
  orientation: number;
  width: number;
  height: number;
  close?: () => void;
};

export interface RenderHost {
  createCanvas(width: number, height: number): CanvasLike;
  encodeJpeg(canvas: CanvasLike, quality: number): Promise<Blob>;
  encodePng(canvas: CanvasLike): Promise<Blob>;
  /** Only needed on hosts that can lack createImageBitmap (old main-thread browsers). */
  decodeWithoutBitmap?(blob: Blob): Promise<DecodedImage>;
}

async function decodeSource(
  source: RasterSource,
  options: ImageBitmapOptions,
  orientation: number,
  host: RenderHost,
): Promise<DecodedImage> {
  if (source.kind === "pixels") {
    const { width, height, data } = source.pixels;
    const imageData = new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height);
    const bitmap = await createImageBitmap(imageData, {
      resizeWidth: options.resizeWidth,
      resizeHeight: options.resizeHeight,
      resizeQuality: options.resizeWidth ? "high" : undefined,
    });
    return {
      image: bitmap,
      orientation: 1,
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close(),
    };
  }
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(source.blob, options);
    return {
      image: bitmap,
      orientation,
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close?.(),
    };
  }
  if (host.decodeWithoutBitmap) {
    return host.decodeWithoutBitmap(source.blob);
  }
  throw new Error("This browser cannot decode images for rendering");
}

/** Draw the decoded image (oriented, then labelled) on a new canvas of the output size. */
function drawJob(
  job: RenderJob,
  requested: ImageDimensions | null,
  decoded: DecodedImage,
  host: RenderHost,
) {
  const size =
    requested ??
    fitToMaxEdge(
      getDisplayDimensions(
        { width: decoded.width, height: decoded.height },
        decoded.orientation,
      ),
      job.maxEdge,
    );
  const canvas = host.createCanvas(size.width, size.height);
  const context = canvas.getContext("2d") as Canvas2D | null;
  if (!context) {
    throw new Error("Canvas rendering is unavailable");
  }
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  drawOrientedImage(context, decoded.image, size.width, size.height, decoded.orientation);
  if (job.label) {
    drawTimestampLabel(context, size.width, size.height, job.label);
  }
  return { canvas, context, size };
}

export async function runRenderJob(
  job: RenderJob,
  output: RenderOutput,
  host: RenderHost,
): Promise<RenderResult> {
  const orientation = job.source.kind === "pixels" ? 1 : (job.orientation ?? 1);
  const requested =
    job.width && job.height
      ? fitToMaxEdge({ width: job.width, height: job.height }, job.maxEdge)
      : null;

  const options: ImageBitmapOptions = { imageOrientation: "none" };
  if (requested) {
    const decodeSize = getDecodeDimensions(requested, orientation);
    options.resizeWidth = decodeSize.width;
    options.resizeHeight = decodeSize.height;
    options.resizeQuality = "high";
  }
  if (job.colorConversion === "none" && job.source.kind === "encoded") {
    options.colorSpaceConversion = "none";
  }

  const decoded = await decodeSource(job.source, options, orientation, host);
  let drawn: ReturnType<typeof drawJob>;
  try {
    drawn = drawJob(job, requested, decoded, host);
  } finally {
    // The decoded bitmap is only needed for drawing; free it whether or not that worked.
    decoded.close?.();
  }

  const { canvas, context, size } = drawn;
  if (output.kind === "pixels") {
    const imageData = context.getImageData(0, 0, size.width, size.height);
    return {
      kind: "pixels",
      pixels: { width: size.width, height: size.height, data: imageData.data },
    };
  }
  if (output.kind === "png") {
    return { kind: "png", blob: await host.encodePng(canvas) };
  }
  return { kind: "jpeg", blob: await host.encodeJpeg(canvas, output.quality) };
}

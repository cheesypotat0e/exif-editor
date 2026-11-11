/*
 * Resize and orientation geometry. This module knows about sizes and about how
 * to place a decoded image onto a canvas; it knows nothing about labels, file
 * formats or encoders.
 */
import type { ImageDimensions } from "../formats/types";

export type Canvas2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** EXIF orientations 5-8 are 90/270 degree rotations (transposes) that swap width and height. */
export function orientationSwapsDimensions(orientation: number) {
  return orientation >= 5 && orientation <= 8;
}

export function getDisplayDimensions(
  dimensions: ImageDimensions,
  orientation: number,
) {
  return orientationSwapsDimensions(orientation)
    ? { width: dimensions.height, height: dimensions.width }
    : dimensions;
}

export function dimensionsChanged(a: ImageDimensions, b: ImageDimensions) {
  return a.width !== b.width || a.height !== b.height;
}

export function getContainedDimensions(
  dimensions: ImageDimensions,
  maxWidth: number,
  maxHeight: number,
) {
  if (dimensions.width < 1 || dimensions.height < 1) {
    return { width: maxWidth, height: Math.round(maxWidth * 0.75) };
  }
  const scale = Math.min(
    1,
    maxWidth / dimensions.width,
    maxHeight / dimensions.height,
  );
  return {
    width: Math.max(1, Math.round(dimensions.width * scale)),
    height: Math.max(1, Math.round(dimensions.height * scale)),
  };
}

/** Scale down (never up) so that the longest edge is at most `maxEdge`. */
export function fitToMaxEdge(dimensions: ImageDimensions, maxEdge?: number) {
  const { width, height } = dimensions;
  if (!maxEdge || Math.max(width, height) <= maxEdge) {
    return dimensions;
  }
  const scale = maxEdge / Math.max(width, height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Size to ask the decoder for. The decoded bitmap is still in stored
 * (un-rotated) orientation, so rotated orientations swap the output size.
 */
export function getDecodeDimensions(
  output: ImageDimensions,
  orientation: number,
): ImageDimensions {
  return orientationSwapsDimensions(orientation)
    ? { width: output.height, height: output.width }
    : output;
}

/**
 * Draw an image that is in stored orientation onto a canvas of `width` x
 * `height` (the upright output size), applying the EXIF orientation.
 */
export function drawOrientedImage(
  context: Canvas2D,
  image: CanvasImageSource,
  width: number,
  height: number,
  orientation: number,
) {
  context.save();
  switch (orientation) {
    case 2:
      context.transform(-1, 0, 0, 1, width, 0);
      break;
    case 3:
      context.transform(-1, 0, 0, -1, width, height);
      break;
    case 4:
      context.transform(1, 0, 0, -1, 0, height);
      break;
    case 5:
      context.transform(0, 1, 1, 0, 0, 0);
      break;
    case 6:
      context.transform(0, 1, -1, 0, width, 0);
      break;
    case 7:
      context.transform(0, -1, -1, 0, width, height);
      break;
    case 8:
      context.transform(0, -1, 1, 0, 0, height);
      break;
  }
  const swapped = orientationSwapsDimensions(orientation);
  context.drawImage(image, 0, 0, swapped ? height : width, swapped ? width : height);
  context.restore();
}

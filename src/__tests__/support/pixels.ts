/**
 * Small synthetic images and a stand-in for the canvas resize step, shared by
 * the tests that need real pixels without a browser.
 */
import type { PixelBuffer } from "../../render/pipeline";
import type { Rgb } from "./tools";

export const RED: [number, number, number] = [208, 48, 48];
export const GREEN: [number, number, number] = [48, 208, 48];
export const BLUE: [number, number, number] = [48, 48, 208];
export const YELLOW: [number, number, number] = [208, 208, 48];

/** Four flat colour quadrants: red and green on top, blue and yellow below. */
export function quadrantImage(width: number, height: number): PixelBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const colour = y < height / 2 ? (x < width / 2 ? RED : GREEN) : x < width / 2 ? BLUE : YELLOW;
      data.set([...colour, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

export function toRgb(pixels: PixelBuffer): Rgb {
  const data = new Uint8Array(pixels.width * pixels.height * 3);
  for (let index = 0; index < pixels.width * pixels.height; index++) {
    data.set(pixels.data.subarray(index * 4, index * 4 + 3), index * 3);
  }
  return { width: pixels.width, height: pixels.height, data };
}

/** Stand-in for the canvas render step: nearest-neighbour resample of already-upright pixels. */
export function resample(pixels: PixelBuffer, width: number, height: number): PixelBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sourceX = Math.min(pixels.width - 1, Math.floor((x * pixels.width) / width));
      const sourceY = Math.min(pixels.height - 1, Math.floor((y * pixels.height) / height));
      const from = (sourceY * pixels.width + sourceX) * 4;
      data.set(pixels.data.subarray(from, from + 4), (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

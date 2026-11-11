/**
 * Independent tools used to check our output: ImageMagick (its own libheif
 * build) and FFmpeg (native HEVC decoder). Tests that need them are skipped,
 * visibly, when they are not installed.
 */
import { spawnSync } from "child_process";
import { heicToAnnexB } from "./hevc";

function available(command: string, args: string[]) {
  const result = spawnSync(command, args, { stdio: "ignore" });
  return !result.error && result.status === 0;
}

const MAGICK_COMMAND = available("magick", ["-version"])
  ? "magick"
  : "convert";
export const HAS_MAGICK = available(MAGICK_COMMAND, ["-version"]);
export const HAS_FFMPEG = available("ffmpeg", ["-version"]);

/** `test` when the tool exists, otherwise `test.skip` (reported as skipped). */
export const testWithMagick = HAS_MAGICK ? test : test.skip;
export const testWithFfmpeg = HAS_FFMPEG ? test : test.skip;

export type Rgb = { width: number; height: number; data: Uint8Array };

export function parsePpm(buffer: Buffer): Rgb {
  let offset = 0;
  const token = () => {
    while (buffer[offset] === 0x20 || buffer[offset] === 0x0a || buffer[offset] === 0x0d) {
      offset++;
    }
    const start = offset;
    while (buffer[offset] !== 0x20 && buffer[offset] !== 0x0a && buffer[offset] !== 0x0d) {
      offset++;
    }
    return buffer.toString("latin1", start, offset);
  };
  if (token() !== "P6") {
    throw new Error("Not a binary PPM");
  }
  const width = Number(token());
  const height = Number(token());
  token(); // max value
  offset += 1; // single whitespace byte before the pixels
  return { width, height, data: new Uint8Array(buffer.subarray(offset, offset + width * height * 3)) };
}

function run(command: string, args: string[], input?: Uint8Array) {
  const result = spawnSync(command, args, {
    input: input ? Buffer.from(input) : undefined,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed: ${result.error?.message ?? result.stderr.toString()}`);
  }
  return result.stdout;
}

/** Decode any image ImageMagick understands (HEIC, JPEG) to RGB. */
export function magickDecode(bytes: Uint8Array, { autoOrient = false } = {}): Rgb {
  const args = ["-", ...(autoOrient ? ["-auto-orient"] : []), "-depth", "8", "ppm:-"];
  return parsePpm(run(MAGICK_COMMAND, args, bytes));
}

/** Re-encode RGB pixels as a JPEG with ImageMagick (stands in for the browser's canvas encoder). */
export function magickEncodeJpeg(rgb: Rgb, quality = 92): Uint8Array {
  const header = Buffer.from(`P6\n${rgb.width} ${rgb.height}\n255\n`, "latin1");
  return new Uint8Array(
    run(MAGICK_COMMAND, ["ppm:-", "-quality", String(quality), "jpg:-"], Buffer.concat([header, Buffer.from(rgb.data)])),
  );
}

/** The `width` x `height` rectangle of `image` whose top-left corner is at (`left`, `top`). */
export function cropRgb(image: Rgb, { left, top, width, height }: { left: number; top: number; width: number; height: number }): Rgb {
  const data = new Uint8Array(width * height * 3);
  for (let row = 0; row < height; row++) {
    const from = ((top + row) * image.width + left) * 3;
    data.set(image.data.subarray(from, from + width * 3), row * width * 3);
  }
  return { width, height, data };
}

/**
 * Decode the HEVC image inside a single-image HEIC with FFmpeg's decoder. The result is the
 * coded picture: stored orientation (no irot) and before any clap crop.
 */
export function ffmpegDecodeHeic(heic: Uint8Array): Rgb {
  const out = run(
    "ffmpeg",
    ["-v", "error", "-f", "hevc", "-i", "pipe:0", "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "image2pipe", "-vcodec", "ppm", "pipe:1"],
    heicToAnnexB(heic),
  );
  return parsePpm(out);
}

export function ffprobeHevcColour(heic: Uint8Array) {
  const result = spawnSync(
    "ffprobe",
    ["-v", "error", "-f", "hevc", "-show_entries", "stream=pix_fmt,color_range,color_space,color_transfer,color_primaries", "-of", "json", "pipe:0"],
    { input: Buffer.from(heicToAnnexB(heic)) },
  );
  return JSON.parse(result.stdout.toString()).streams[0] as Record<string, string>;
}

/** Peak signal-to-noise ratio between two RGB images of the same size, in dB. */
export function psnr(a: Rgb, b: Rgb) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`Size mismatch ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  }
  let squares = 0;
  for (let index = 0; index < a.data.length; index++) {
    const difference = a.data[index] - b.data[index];
    squares += difference * difference;
  }
  return squares === 0 ? Infinity : 10 * Math.log10((255 * 255) / (squares / a.data.length));
}

export function pixelAt(image: Rgb, x: number, y: number): [number, number, number] {
  const offset = (y * image.width + x) * 3;
  return [image.data[offset], image.data[offset + 1], image.data[offset + 2]];
}

/** True when each channel of `actual` is within `tolerance` of `expected`. */
export function closeTo(actual: number[], expected: number[], tolerance: number) {
  return actual.every((value, index) => Math.abs(value - expected[index]) <= tolerance);
}

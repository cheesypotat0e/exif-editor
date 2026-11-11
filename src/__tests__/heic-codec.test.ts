/** @jest-environment node */
/**
 * The real HEIC decoder/encoder, checked against independent implementations:
 * ImageMagick (its own libheif build) and FFmpeg's native HEVC decoder.
 */
import * as fs from "fs";
import * as path from "path";
import { decodeHeic, encodeHevc } from "../codecs/heicCodec";
import { buildHeic, parseHeic } from "../formats/heic";
import { ImageFormatError } from "../formats/types";
import type { PixelBuffer } from "../render/pipeline";
import { buildSpecHeic, irot, ispe, type HeicSpec } from "./support/heicBuilder";
import { loadElheif, loadLibheif } from "./support/nodeCodec";
import { BLUE, GREEN, quadrantImage, RED, toRgb, YELLOW } from "./support/pixels";
import {
  closeTo,
  cropRgb,
  ffmpegDecodeHeic,
  ffprobeHevcColour,
  HAS_MAGICK,
  magickDecode,
  pixelAt,
  psnr,
  testWithFfmpeg,
  testWithMagick,
  type Rgb,
} from "./support/tools";

const FIXTURES = path.join(__dirname, "fixtures", "heic");
const fixtureNames = fs.readdirSync(FIXTURES).filter((name) => name.endsWith(".heic"));
const load = (name: string) => new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));

/** Colour at the centre of each quadrant: [top-left, top-right, bottom-left, bottom-right]. */
function quadrants(image: Rgb) {
  const { width, height } = image;
  return [
    pixelAt(image, Math.floor(width / 4), Math.floor(height / 4)),
    pixelAt(image, Math.floor((3 * width) / 4), Math.floor(height / 4)),
    pixelAt(image, Math.floor(width / 4), Math.floor((3 * height) / 4)),
    pixelAt(image, Math.floor((3 * width) / 4), Math.floor((3 * height) / 4)),
  ];
}

function expectQuadrants(image: Rgb, expected: Array<[number, number, number]>, tolerance = 12) {
  quadrants(image).forEach((colour, index) => {
    if (!closeTo(colour, expected[index], tolerance)) {
      throw new Error(`Quadrant ${index} is ${colour} but expected about ${expected[index]}`);
    }
  });
}

describe("decoding", () => {
  test.each(fixtureNames)("%s decodes to the display size", async (name) => {
    const bytes = load(name);
    const doc = parseHeic(bytes);
    const pixels = await decodeHeic(await loadLibheif(), bytes);
    expect(pixels.width).toBe(doc.image.displayWidth);
    expect(pixels.height).toBe(doc.image.displayHeight);
    expect(pixels.data.length).toBe(pixels.width * pixels.height * 4);
  });

  test.each(fixtureNames)("%s: libheif-js and ImageMagick decode the same pixels", async (name) => {
    if (!HAS_MAGICK) {
      console.warn("ImageMagick not installed: skipping independent decode comparison");
      return;
    }
    const bytes = load(name);
    const ours = toRgb(await decodeHeic(await loadLibheif(), bytes));
    const theirs = magickDecode(bytes);
    expect({ width: ours.width, height: ours.height }).toEqual({ width: theirs.width, height: theirs.height });
    expect(psnr(ours, theirs)).toBeGreaterThan(40);
  });

  test("a tiled (grid) file with colours decodes to the right colours", async () => {
    const pixels = toRgb(await decodeHeic(await loadLibheif(), load("exiftool-icc.heic")));
    expectQuadrants(pixels, [RED, GREEN, BLUE, YELLOW], 6);
  });

  test("garbage input is a decode-failed error, not a crash", async () => {
    const lib = await loadLibheif();
    // libheif reports what it could not parse on the console.
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(decodeHeic(lib, new Uint8Array(64).fill(7))).rejects.toMatchObject({ code: "decode-failed" });
    await expect(decodeHeic(lib, load("plain-gps.heic").slice(0, 400))).rejects.toBeInstanceOf(ImageFormatError);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });
});

describe("rotation stored in the file is applied exactly once", () => {
  async function rotated(steps: number) {
    const encoded = encodeHevc(await loadElheif(), quadrantImage(64, 48));
    const spec: HeicSpec = {
      items: [{ id: 1, type: "hvc1", data: encoded.data }],
      primaryId: 1,
      properties: [
        { type: "hvcC", payload: encoded.hvcC },
        ispe(encoded.width, encoded.height),
        irot(steps),
      ],
      associations: { 1: [[1, true], [2, false], [3, true]] },
    };
    return buildSpecHeic(spec);
  }

  // irot rotates anti-clockwise by steps * 90 degrees.
  const expectations: Array<[number, Array<[number, number, number]>, [number, number]]> = [
    [1, [GREEN, YELLOW, RED, BLUE], [48, 64]],
    [2, [YELLOW, BLUE, GREEN, RED], [64, 48]],
    [3, [BLUE, RED, YELLOW, GREEN], [48, 64]],
  ];

  test.each(expectations)("irot %i", async (steps, expected, [width, height]) => {
    const bytes = await rotated(steps);
    const doc = parseHeic(bytes);
    expect({ width: doc.image.displayWidth, height: doc.image.displayHeight }).toEqual({ width, height });
    const ours = toRgb(await decodeHeic(await loadLibheif(), bytes));
    expect({ width: ours.width, height: ours.height }).toEqual({ width, height });
    expectQuadrants(ours, expected);
    if (HAS_MAGICK) {
      const theirs = magickDecode(bytes);
      expect({ width: theirs.width, height: theirs.height }).toEqual({ width, height });
      expectQuadrants(theirs, expected);
    }
  });
});

describe("encoding", () => {
  async function encodeFile(pixels: PixelBuffer) {
    const encoded = encodeHevc(await loadElheif(), pixels);
    return { encoded, bytes: buildHeic(encoded) };
  }

  test("produces a single opaque coded image of the requested size", async () => {
    const { encoded, bytes } = await encodeFile(quadrantImage(96, 72));
    expect({ width: encoded.width, height: encoded.height }).toEqual({ width: 96, height: 72 });
    const doc = parseHeic(bytes);
    expect(doc.image).toMatchObject({ width: 96, height: 72, hasAlpha: false, bitDepth: 8, primaryType: "hvc1" });
    expect(doc.items.size).toBe(1);
  });

  test("partially transparent input is flattened, never encoded with an alpha channel", async () => {
    const pixels = quadrantImage(32, 32);
    for (let index = 3; index < pixels.data.length; index += 4) {
      pixels.data[index] = 10;
    }
    const { bytes } = await encodeFile(pixels);
    expect(parseHeic(bytes).image.hasAlpha).toBe(false);
    const decoded = toRgb(await decodeHeic(await loadLibheif(), bytes));
    expectQuadrants(decoded, [RED, GREEN, BLUE, YELLOW]);
  });

  test("libheif-js decodes the written file back to the source colours", async () => {
    const source = quadrantImage(96, 72);
    const { bytes } = await encodeFile(source);
    const decoded = toRgb(await decodeHeic(await loadLibheif(), bytes));
    expect(psnr(decoded, toRgb(source))).toBeGreaterThan(30);
    expectQuadrants(decoded, [RED, GREEN, BLUE, YELLOW]);
  });

  testWithMagick("ImageMagick (separate libheif) decodes the written file back to the source colours", async () => {
    const source = quadrantImage(96, 72);
    const { bytes } = await encodeFile(source);
    const decoded = magickDecode(bytes);
    expect(psnr(decoded, toRgb(source))).toBeGreaterThan(30);
    expectQuadrants(decoded, [RED, GREEN, BLUE, YELLOW]);
  });

  testWithFfmpeg("FFmpeg's HEVC decoder decodes the coded image to the source colours", async () => {
    const source = quadrantImage(96, 72);
    const { bytes } = await encodeFile(source);
    const decoded = ffmpegDecodeHeic(bytes);
    expect(psnr(decoded, toRgb(source))).toBeGreaterThan(30);
    expectQuadrants(decoded, [RED, GREEN, BLUE, YELLOW]);
    // The bitstream and the file agree on how colours are stored.
    expect(ffprobeHevcColour(bytes)).toMatchObject({
      color_range: "pc",
      color_space: "smpte170m",
      color_primaries: "bt709",
      color_transfer: "iec61966-2-1",
    });
    expect(parseHeic(bytes).image.colour).toEqual({ kind: "nclx", primaries: 1, transfer: 13, matrix: 6, fullRange: true });
  });

  describe("sizes the coding block does not divide", () => {
    // The encoder pads the picture to a multiple of 8 and trims it with a clap crop; the file
    // must still read back as exactly the size that was asked for, in every decoder.
    const sizes: Array<[number, number]> = [
      [1, 1],
      [7, 5],
      [9, 9],
      [15, 17],
      [33, 25],
      [60, 80],
      [61, 47],
      [100, 100],
      [1000, 751],
    ];
    const padded = (width: number, height: number) => width % 8 !== 0 || height % 8 !== 0;
    // Quadrants are only meaningful once each is more than a pixel or two across.
    const colours = (width: number, height: number) => Math.min(width, height) >= 15;

    test.each(sizes)("%ix%i is written with a crop that matches", async (width, height) => {
      const { encoded, bytes } = await encodeFile(quadrantImage(width, height));
      const image = parseHeic(bytes).image;

      expect({ width: encoded.width, height: encoded.height }).toEqual({ width, height });
      expect({ width: image.displayWidth, height: image.displayHeight }).toEqual({ width, height });
      expect(image.crop).toEqual(padded(width, height) ? { left: 0, top: 0, width, height } : null);
      // The coded picture is the smallest multiple of 8 that holds the crop.
      expect({ width: image.width, height: image.height }).toEqual({
        width: Math.ceil(width / 8) * 8,
        height: Math.ceil(height / 8) * 8,
      });
    });

    test.each(sizes)("libheif-js decodes %ix%i at that size", async (width, height) => {
      const { bytes } = await encodeFile(quadrantImage(width, height));
      const pixels = await decodeHeic(await loadLibheif(), bytes);

      expect({ width: pixels.width, height: pixels.height }).toEqual({ width, height });
      if (colours(width, height)) {
        expectQuadrants(toRgb(pixels), [RED, GREEN, BLUE, YELLOW]);
      }
    });

    testWithMagick.each(sizes)("ImageMagick (separate libheif) decodes %ix%i at that size", async (width, height) => {
      const { bytes } = await encodeFile(quadrantImage(width, height));
      const decoded = magickDecode(bytes);

      expect({ width: decoded.width, height: decoded.height }).toEqual({ width, height });
      if (colours(width, height)) {
        expectQuadrants(decoded, [RED, GREEN, BLUE, YELLOW]);
      }
    });

    testWithFfmpeg.each(sizes)("FFmpeg decodes the coded picture of %ix%i; cropped as the file says it matches", async (width, height) => {
      const source = quadrantImage(width, height);
      const { bytes } = await encodeFile(source);
      const image = parseHeic(bytes).image;
      const coded = ffmpegDecodeHeic(bytes);

      expect({ width: coded.width, height: coded.height }).toEqual({ width: image.width, height: image.height });
      const shown = cropRgb(coded, image.crop ?? { left: 0, top: 0, width, height });
      if (colours(width, height)) {
        expectQuadrants(shown, [RED, GREEN, BLUE, YELLOW]);
      }
      // Chroma subsampling smears the quadrant edges, which dominates a tiny picture.
      if (Math.min(width, height) >= 60) {
        expect(psnr(shown, toRgb(source))).toBeGreaterThan(30);
      }
    });
  });

  test("rejects pixel buffers that do not match their size", async () => {
    const elheif = await loadElheif();
    expect(() => encodeHevc(elheif, { width: 10, height: 10, data: new Uint8ClampedArray(12) })).toThrow(
      expect.objectContaining({ code: "encode-failed" }),
    );
    expect(() => encodeHevc(elheif, { width: 0, height: 10, data: new Uint8ClampedArray(0) })).toThrow(
      expect.objectContaining({ code: "unsupported-feature" }),
    );
  });
});

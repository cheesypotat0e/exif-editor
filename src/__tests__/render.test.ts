/** @jest-environment node */
/**
 * The render modules on their own, with a recording canvas instead of a real one:
 * resize/orientation geometry (resize.ts), the timestamp label (label.ts) and the
 * decode -> resize -> label -> encode pipeline that joins them (pipeline.ts).
 * The same code is exercised against a real browser canvas by the end-to-end run.
 */
import { createLabelSpec, drawTimestampLabel, getTimestampLine, MAX_ADDRESS_LINES } from "../render/label";
import { runRenderJob, type DecodedImage, type PixelBuffer, type RenderHost, type RenderJob } from "../render/pipeline";
import {
  dimensionsChanged,
  drawOrientedImage,
  fitToMaxEdge,
  getContainedDimensions,
  getDecodeDimensions,
  getDisplayDimensions,
  orientationSwapsDimensions,
} from "../render/resize";

/* eslint-disable @typescript-eslint/no-explicit-any */

// ---------------------------------------------------------------------------
// A canvas context that remembers what it was asked to do
// ---------------------------------------------------------------------------

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** The matrix that applies `next` first and then `current`, as `CanvasRenderingContext2D.transform` does. */
function compose(current: Matrix, next: Matrix): Matrix {
  const [a1, b1, c1, d1, e1, f1] = current;
  const [a2, b2, c2, d2, e2, f2] = next;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function transformPoint(matrix: Matrix, [x, y]: [number, number]): [number, number] {
  return [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
}

type Draw = { image: unknown; matrix: Matrix; x: number; y: number; width: number; height: number };
type Text = { text: string; x: number; y: number };

class RecordingContext {
  matrix: Matrix = IDENTITY;
  private saved: Matrix[] = [];
  readonly draws: Draw[] = [];
  readonly texts: Text[] = [];
  /** Everything drawn, in order. */
  readonly events: string[] = [];
  imageSmoothingEnabled = false;
  imageSmoothingQuality = "low";
  font = "";
  fillStyle = "";
  textAlign = "";
  textBaseline = "";
  shadowColor = "";
  shadowOffsetX = 0;
  shadowOffsetY = 0;
  shadowBlur = 0;

  save() {
    this.saved.push(this.matrix);
  }
  restore() {
    this.matrix = this.saved.pop() ?? IDENTITY;
  }
  transform(...next: Matrix) {
    this.matrix = compose(this.matrix, next);
  }
  drawImage(image: unknown, x: number, y: number, width: number, height: number) {
    this.draws.push({ image, matrix: this.matrix, x, y, width, height });
    this.events.push("drawImage");
  }
  fillText(text: string, x: number, y: number) {
    this.texts.push({ text, x, y });
    this.events.push("fillText");
  }
  getImageData(_x: number, _y: number, width: number, height: number) {
    this.events.push("getImageData");
    return { data: new Uint8ClampedArray(width * height * 4).fill(9) };
  }
}

const asContext = (context: RecordingContext) => context as unknown as CanvasRenderingContext2D;

// ---------------------------------------------------------------------------
// resize.ts
// ---------------------------------------------------------------------------

describe("resize geometry", () => {
  it("knows which orientations swap width and height", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(orientationSwapsDimensions)).toEqual([
      false, false, false, false, true, true, true, true,
    ]);
  });

  it("gives the displayed size of a stored size", () => {
    const stored = { width: 400, height: 300 };
    expect(getDisplayDimensions(stored, 1)).toEqual(stored);
    expect(getDisplayDimensions(stored, 3)).toEqual(stored);
    expect(getDisplayDimensions(stored, 6)).toEqual({ width: 300, height: 400 });
    expect(getDisplayDimensions(stored, 5)).toEqual({ width: 300, height: 400 });
  });

  it("asks the decoder for the stored size, which is the displayed size turned back", () => {
    expect(getDecodeDimensions({ width: 30, height: 40 }, 1)).toEqual({ width: 30, height: 40 });
    expect(getDecodeDimensions({ width: 30, height: 40 }, 8)).toEqual({ width: 40, height: 30 });
  });

  it("only scales down to the longest edge, never up, and never to nothing", () => {
    const size = { width: 400, height: 200 };
    expect(fitToMaxEdge(size)).toBe(size);
    expect(fitToMaxEdge(size, 0)).toBe(size);
    expect(fitToMaxEdge(size, 400)).toBe(size);
    expect(fitToMaxEdge(size, 1000)).toBe(size);
    expect(fitToMaxEdge(size, 100)).toEqual({ width: 100, height: 50 });
    expect(fitToMaxEdge({ width: 1000, height: 3 }, 10)).toEqual({ width: 10, height: 1 });
  });

  it("fits a size inside a box without enlarging it", () => {
    expect(getContainedDimensions({ width: 400, height: 200 }, 100, 100)).toEqual({ width: 100, height: 50 });
    expect(getContainedDimensions({ width: 50, height: 20 }, 100, 100)).toEqual({ width: 50, height: 20 });
    // Nothing known about the size yet: a 4:3 placeholder.
    expect(getContainedDimensions({ width: 0, height: 0 }, 100, 100)).toEqual({ width: 100, height: 75 });
  });

  it("compares sizes", () => {
    expect(dimensionsChanged({ width: 1, height: 2 }, { width: 1, height: 2 })).toBe(false);
    expect(dimensionsChanged({ width: 1, height: 2 }, { width: 2, height: 1 })).toBe(true);
  });
});

describe("drawing an image in its stored orientation", () => {
  type Corner = "TL" | "TR" | "BL" | "BR";
  // Where each corner of the stored picture ends up, as the EXIF orientation values define them:
  // 2 mirror, 3 turn, 4 flip, 5 transpose, 6 turn clockwise, 7 transverse, 8 turn anticlockwise.
  const WHERE: Record<number, Record<Corner, Corner>> = {
    1: { TL: "TL", TR: "TR", BL: "BL", BR: "BR" },
    2: { TL: "TR", TR: "TL", BL: "BR", BR: "BL" },
    3: { TL: "BR", TR: "BL", BL: "TR", BR: "TL" },
    4: { TL: "BL", TR: "BR", BL: "TL", BR: "TR" },
    5: { TL: "TL", TR: "BL", BL: "TR", BR: "BR" },
    6: { TL: "TR", TR: "BR", BL: "TL", BR: "BL" },
    7: { TL: "BR", TR: "TR", BL: "BL", BR: "TL" },
    8: { TL: "BL", TR: "TL", BL: "BR", BR: "TR" },
  };
  const WIDTH = 30;
  const HEIGHT = 20;
  const outputCorner = (corner: Corner): [number, number] => [
    corner.endsWith("R") ? WIDTH : 0,
    corner.startsWith("B") ? HEIGHT : 0,
  ];

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("orientation %i puts every corner of the stored picture where it belongs", (orientation) => {
    const context = new RecordingContext();
    const image = {};

    drawOrientedImage(asContext(context), image as CanvasImageSource, WIDTH, HEIGHT, orientation);

    expect(context.draws).toHaveLength(1);
    const [draw] = context.draws;
    expect(draw.image).toBe(image);
    // The stored picture is drawn with its own width and height: turned ones are the other way round.
    const swapped = orientationSwapsDimensions(orientation);
    expect({ width: draw.width, height: draw.height }).toEqual(
      swapped ? { width: HEIGHT, height: WIDTH } : { width: WIDTH, height: HEIGHT },
    );
    const storedCorner: Record<Corner, [number, number]> = {
      TL: [draw.x, draw.y],
      TR: [draw.x + draw.width, draw.y],
      BL: [draw.x, draw.y + draw.height],
      BR: [draw.x + draw.width, draw.y + draw.height],
    };
    for (const corner of Object.keys(WHERE[orientation]) as Corner[]) {
      const landed = transformPoint(draw.matrix, storedCorner[corner]);
      expect({ corner, at: landed }).toEqual({ corner, at: outputCorner(WHERE[orientation][corner]) });
    }
  });

  it("leaves the context as it found it", () => {
    const context = new RecordingContext();
    drawOrientedImage(asContext(context), {} as CanvasImageSource, WIDTH, HEIGHT, 6);
    expect(context.matrix).toEqual(IDENTITY);
  });
});

// ---------------------------------------------------------------------------
// label.ts
// ---------------------------------------------------------------------------

describe("the timestamp label", () => {
  it("formats the date and time the way the label shows them", () => {
    expect(getTimestampLine(new Date(2026, 2, 20, 4, 43, 17))).toMatch(/^Mar 20, 2026 at 4:43:17\sAM$/);
    expect(getTimestampLine(new Date(2026, 11, 5, 15, 7, 9))).toMatch(/^Dec 5, 2026 at 3:07:09\sPM$/);
  });

  it("becomes a plain, postable spec without empty address lines", () => {
    const spec = createLabelSpec({ date: new Date(2026, 2, 20, 4, 43, 17), addressLines: ["1 Main St", "", "Springfield"] });
    expect(spec.addressLines).toEqual(["1 Main St", "Springfield"]);
    expect(spec.timestampLine).toMatch(/^Mar 20, 2026 at 4:43:17\sAM$/);
    expect(JSON.parse(JSON.stringify(spec))).toEqual(spec);
  });

  const label = { timestampLine: "Mar 20, 2026 at 4:43:17 AM", addressLines: ["Line 1", "Line 2"] };

  it("is written bottom-left, with the timestamp on top of the address lines", () => {
    const context = new RecordingContext();

    drawTimestampLabel(asContext(context), 1000, 500, label);

    // 500 is the short edge: margin 5.65%, line spacing 6.18%, text 5.62%.
    expect(context.texts.map((entry) => entry.text)).toEqual(["Line 2", "Line 1", label.timestampLine]);
    expect(context.texts.map((entry) => entry.x)).toEqual([28.25, 28.25, 28.25]);
    expect(context.texts[0].y).toBeCloseTo(500 - 28.25, 6);
    expect(context.texts[1].y).toBeCloseTo(500 - 28.25 - 30.9, 6);
    expect(context.texts[2].y).toBeCloseTo(500 - 28.25 - 61.8, 6);
    expect(context.font).toMatch(/^28\.1px /);
    expect(context).toMatchObject({
      fillStyle: "#fff",
      textAlign: "left",
      textBaseline: "bottom",
      shadowColor: "#000",
    });
  });

  it("writes just the timestamp when there is no address", () => {
    const context = new RecordingContext();
    drawTimestampLabel(asContext(context), 100, 100, { timestampLine: "now", addressLines: [] });
    expect(context.texts.map((entry) => entry.text)).toEqual(["now"]);
  });

  it(`writes at most ${MAX_ADDRESS_LINES} address lines`, () => {
    const context = new RecordingContext();
    const addressLines = ["a", "b", "c", "d", "e", "f"];

    drawTimestampLabel(asContext(context), 800, 600, { timestampLine: "now", addressLines });

    expect(context.texts.map((entry) => entry.text)).toEqual(["d", "c", "b", "a", "now"]);
  });

  it("scales with the short edge, so a picture turned on its side gets the same label", () => {
    const landscape = new RecordingContext();
    const portrait = new RecordingContext();
    drawTimestampLabel(asContext(landscape), 2000, 1000, label);
    drawTimestampLabel(asContext(portrait), 1000, 2000, label);

    expect(portrait.font).toBe(landscape.font);
    expect(portrait.texts.map((entry) => entry.x)).toEqual(landscape.texts.map((entry) => entry.x));
    // Anchored to the bottom edge of each.
    expect(2000 - portrait.texts[0].y).toBeCloseTo(1000 - landscape.texts[0].y, 6);
    expect(portrait.shadowOffsetX).toBe(landscape.shadowOffsetX);
  });

  it("keeps a visible shadow on tiny pictures", () => {
    const context = new RecordingContext();
    drawTimestampLabel(asContext(context), 40, 30, label);
    expect(context.shadowOffsetX).toBeGreaterThanOrEqual(1);
    expect(context.shadowOffsetY).toBeGreaterThanOrEqual(1);
    expect(context.shadowBlur).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// pipeline.ts
// ---------------------------------------------------------------------------

/** What an encoded (JPEG) source decodes to before any resize, in stored orientation. */
const STORED = { width: 400, height: 300 };

type FakeBitmap = { width: number; height: number; close: jest.Mock };
let bitmaps: FakeBitmap[];
let createImageBitmapMock: jest.Mock;

beforeEach(() => {
  bitmaps = [];
  (globalThis as any).ImageData = class {
    data: Uint8ClampedArray;
    width: number;
    height: number;
    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };
  createImageBitmapMock = jest.fn(async (source: any, options: ImageBitmapOptions = {}) => {
    const stored = source instanceof Blob ? STORED : { width: source.width, height: source.height };
    const bitmap = {
      width: options.resizeWidth ?? stored.width,
      height: options.resizeHeight ?? stored.height,
      close: jest.fn(),
    };
    bitmaps.push(bitmap);
    return bitmap;
  });
  (globalThis as any).createImageBitmap = createImageBitmapMock;
});

afterEach(() => {
  delete (globalThis as any).ImageData;
  delete (globalThis as any).createImageBitmap;
});

type FakeCanvas = { width: number; height: number; context: RecordingContext | null };

function createHost(options: { hasContext?: boolean; encode?: RenderHost["encodeJpeg"] } = {}) {
  const canvases: FakeCanvas[] = [];
  const host = {
    createCanvas: jest.fn((width: number, height: number) => {
      const canvas: FakeCanvas = {
        width,
        height,
        context: options.hasContext === false ? null : new RecordingContext(),
      };
      canvases.push(canvas);
      return { getContext: () => canvas.context } as unknown as OffscreenCanvas;
    }),
    encodeJpeg: jest.fn(
      options.encode ?? (async (_canvas: unknown, quality: number) => new Blob([`jpeg at ${quality}`], { type: "image/jpeg" })),
    ),
    encodePng: jest.fn(async () => new Blob(["png"], { type: "image/png" })),
  };
  return { host: host as unknown as RenderHost & typeof host, canvases };
}

const jpegSource = () => ({ kind: "encoded" as const, blob: new Blob(["jpeg"], { type: "image/jpeg" }) });
const pixelSource = (width = 20, height = 10): { kind: "pixels"; pixels: PixelBuffer } => ({
  kind: "pixels",
  pixels: { width, height, data: new Uint8ClampedArray(width * height * 4) },
});
const JPEG = { kind: "jpeg", quality: 0.9 } as const;
const PIXELS = { kind: "pixels" } as const;

describe("runRenderJob", () => {
  it("decodes an encoded picture at the stored size that gives the requested upright size, then draws it upright", async () => {
    const { host, canvases } = createHost();
    const source = jpegSource();

    await runRenderJob({ source, width: 30, height: 40, orientation: 6 }, JPEG, host);

    // Orientation 6 is stored on its side: 40 wide and 30 tall becomes 30 x 40 when turned.
    expect(createImageBitmapMock).toHaveBeenCalledWith(source.blob, {
      imageOrientation: "none",
      resizeWidth: 40,
      resizeHeight: 30,
      resizeQuality: "high",
    });
    expect(canvases).toHaveLength(1);
    expect(canvases[0]).toMatchObject({ width: 30, height: 40 });
    const [draw] = canvases[0].context!.draws;
    expect(draw.image).toBe(bitmaps[0]);
    expect({ width: draw.width, height: draw.height }).toEqual({ width: 40, height: 30 });
    // The top-left of the stored picture is the top-right of the upright one.
    expect(transformPoint(draw.matrix, [0, 0])).toEqual([30, 0]);
    expect(canvases[0].context).toMatchObject({ imageSmoothingEnabled: true, imageSmoothingQuality: "high" });
  });

  it("treats pixels as upright: any orientation is ignored and colours are left to the browser", async () => {
    const { host, canvases } = createHost();
    const source = pixelSource(20, 10);

    await runRenderJob({ source, width: 10, height: 5, orientation: 6, colorConversion: "none" }, PIXELS, host);

    const [image, options] = createImageBitmapMock.mock.calls[0];
    expect(image).toMatchObject({ width: 20, height: 10, data: source.pixels.data });
    expect(options).toEqual({ resizeWidth: 10, resizeHeight: 5, resizeQuality: "high" });
    expect(canvases[0]).toMatchObject({ width: 10, height: 5 });
    expect(canvases[0].context!.draws[0].matrix).toEqual(IDENTITY);
  });

  it("turns browser colour conversion off for an encoded picture only when asked", async () => {
    const asked = (job: Partial<RenderJob>) => runRenderJob({ source: jpegSource(), width: 8, height: 6, ...job }, PIXELS, createHost().host);

    await asked({ colorConversion: "none" });
    await asked({ colorConversion: "default" });
    await asked({});

    const options = createImageBitmapMock.mock.calls.map(([, option]) => option.colorSpaceConversion);
    expect(options).toEqual(["none", undefined, undefined]);
  });

  it("without a requested size, renders the displayed size of what was decoded", async () => {
    const { host, canvases } = createHost();

    await runRenderJob({ source: jpegSource(), orientation: 8 }, PIXELS, host);

    expect(createImageBitmapMock.mock.calls[0][1]).toEqual({ imageOrientation: "none" });
    // 400 x 300 on its side is shown 300 x 400.
    expect(canvases[0]).toMatchObject({ width: 300, height: 400 });
  });

  it("limits previews to a longest edge, both for a requested size and for the decoded size", async () => {
    const requested = createHost();
    await runRenderJob({ source: jpegSource(), width: 400, height: 200, maxEdge: 100 }, PIXELS, requested.host);
    expect(requested.canvases[0]).toMatchObject({ width: 100, height: 50 });
    expect(createImageBitmapMock.mock.calls[0][1]).toMatchObject({ resizeWidth: 100, resizeHeight: 50 });

    const decoded = createHost();
    await runRenderJob({ source: jpegSource(), orientation: 6, maxEdge: 100 }, PIXELS, decoded.host);
    expect(decoded.canvases[0]).toMatchObject({ width: 75, height: 100 });
  });

  it("draws the label on top of the picture, at the output size, before anything is encoded", async () => {
    const { host, canvases } = createHost();
    const label = { timestampLine: "Mar 20, 2026 at 4:43:17 AM", addressLines: ["1 Test Street"] };

    await runRenderJob({ source: jpegSource(), width: 200, height: 100, label }, JPEG, host);

    const context = canvases[0].context!;
    expect(context.events).toEqual(["drawImage", "fillText", "fillText"]);
    expect(context.texts.map((entry) => entry.text)).toEqual(["1 Test Street", label.timestampLine]);
    // Sized for the 100 px short edge of the output, not of the source.
    expect(context.texts[0].y).toBeCloseTo(100 - 5.65, 6);
    expect(host.encodeJpeg).toHaveBeenCalledTimes(1);
    expect(host.encodeJpeg.mock.calls[0][0]).toBeDefined();
  });

  it("draws no text without a label", async () => {
    const { host, canvases } = createHost();
    await runRenderJob({ source: jpegSource(), width: 20, height: 10 }, JPEG, host);
    expect(canvases[0].context!.texts).toEqual([]);
  });

  it("encodes the canvas as JPEG at the requested quality", async () => {
    const { host } = createHost();

    const result = await runRenderJob({ source: jpegSource(), width: 20, height: 10 }, { kind: "jpeg", quality: 0.8 }, host);

    expect(host.encodeJpeg).toHaveBeenCalledWith(expect.anything(), 0.8);
    expect(result.kind).toBe("jpeg");
    expect(await (result as { blob: Blob }).blob.text()).toBe("jpeg at 0.8");
  });

  it("can encode the canvas as PNG instead", async () => {
    const { host } = createHost();

    const result = await runRenderJob({ source: jpegSource(), width: 20, height: 10 }, { kind: "png" }, host);

    expect(host.encodeJpeg).not.toHaveBeenCalled();
    expect(host.encodePng).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe("png");
    expect(await (result as { blob: Blob }).blob.text()).toBe("png");
  });

  it("can instead hand back the pixels, without encoding", async () => {
    const { host } = createHost();

    const result = await runRenderJob({ source: pixelSource(), width: 6, height: 4, label: { timestampLine: "t", addressLines: [] } }, PIXELS, host);

    expect(host.encodeJpeg).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: "pixels", pixels: { width: 6, height: 4, data: new Uint8ClampedArray(6 * 4 * 4).fill(9) } });
  });

  describe("closing the decoded picture", () => {
    it("frees it once after a good render", async () => {
      await runRenderJob({ source: jpegSource(), width: 8, height: 6 }, JPEG, createHost().host);
      expect(bitmaps.map((bitmap) => bitmap.close.mock.calls.length)).toEqual([1]);
    });

    it("frees it once when the canvas is unavailable", async () => {
      const { host } = createHost({ hasContext: false });

      await expect(runRenderJob({ source: jpegSource(), width: 8, height: 6 }, JPEG, host)).rejects.toThrow(
        "Canvas rendering is unavailable",
      );

      expect(bitmaps.map((bitmap) => bitmap.close.mock.calls.length)).toEqual([1]);
      expect(host.encodeJpeg).not.toHaveBeenCalled();
    });

    it("frees it once when the canvas cannot be made", async () => {
      const { host } = createHost();
      host.createCanvas.mockImplementation(() => {
        throw new Error("out of memory");
      });

      await expect(runRenderJob({ source: jpegSource(), width: 8, height: 6 }, JPEG, host)).rejects.toThrow("out of memory");

      expect(bitmaps.map((bitmap) => bitmap.close.mock.calls.length)).toEqual([1]);
    });

    it("has freed it before encoding, and passes an encoder failure on", async () => {
      const { host } = createHost({
        encode: async () => {
          expect(bitmaps[0].close).toHaveBeenCalledTimes(1);
          throw new Error("Unable to encode resized JPEG");
        },
      });

      await expect(runRenderJob({ source: jpegSource(), width: 8, height: 6 }, JPEG, host)).rejects.toThrow(
        "Unable to encode resized JPEG",
      );

      expect(bitmaps.map((bitmap) => bitmap.close.mock.calls.length)).toEqual([1]);
    });
  });

  describe("without createImageBitmap", () => {
    beforeEach(() => {
      delete (globalThis as any).createImageBitmap;
    });

    const decoded = (overrides: Partial<DecodedImage> = {}): DecodedImage => ({
      image: {} as CanvasImageSource,
      orientation: 1,
      width: 40,
      height: 30,
      close: jest.fn(),
      ...overrides,
    });

    it("lets the host decode, and draws what it gives back", async () => {
      const { host, canvases } = createHost();
      const result = decoded({ orientation: 6 });
      host.decodeWithoutBitmap = jest.fn(async () => result);
      const source = jpegSource();

      await runRenderJob({ source, orientation: 6 }, PIXELS, host);

      expect(host.decodeWithoutBitmap).toHaveBeenCalledWith(source.blob);
      // The host's picture is in stored orientation 6 and still to be turned: 40 x 30 becomes 30 x 40.
      expect(canvases[0]).toMatchObject({ width: 30, height: 40 });
      expect(canvases[0].context!.draws[0].image).toBe(result.image);
      expect(result.close).toHaveBeenCalledTimes(1);
    });

    it("uses the orientation the host reports, not the job's: an <img> has already turned it", async () => {
      const { host, canvases } = createHost();
      host.decodeWithoutBitmap = jest.fn(async () => decoded({ orientation: 1 }));

      await runRenderJob({ source: jpegSource(), orientation: 6 }, PIXELS, host);

      expect(canvases[0]).toMatchObject({ width: 40, height: 30 });
      expect(canvases[0].context!.draws[0].matrix).toEqual(IDENTITY);
    });

    it("says so when nothing can decode", async () => {
      await expect(runRenderJob({ source: jpegSource() }, PIXELS, createHost().host)).rejects.toThrow(
        "This browser cannot decode images for rendering",
      );
    });
  });
});

/**
 * Characterization tests for the JPEG import/export pathways.
 *
 * These were written against the pre-HEIC implementation and pin its observable
 * behaviour (bytes, canvas calls, encoder qualities, metadata handling) so the
 * format/render refactor can be proven behaviour-preserving for JPEG.
 */
import { setupMainDom } from "./support/helpers";
import {
  blobToBuffer,
  buildJpeg,
  buildTiff,
  jpegExifSegment,
  jpegIccSegment,
  jpegXmpSegment,
  listJpegSegments,
  parseTiff,
  sampleExifSpec,
  SAMPLE_XMP,
} from "./support/builders";

/* eslint-disable @typescript-eslint/no-explicit-any */
let main: any;

type CanvasCall = { op: string; args: unknown[] };
let canvasCalls: CanvasCall[];
let toBlobCalls: Array<{ width: number; height: number; type: string; quality: unknown }>;
let bitmapCalls: Array<{ source: Blob; options: any }>;
let objectUrlCounter = 0;

// What the (fake) canvas encoder returns: a tiny JPEG with a JFIF APP0 so that
// metadata segments are inserted right after it, like for a browser-encoded JPEG.
const RENDERED = buildJpeg({ width: 7, height: 5 });

const ICC_PROFILE = Uint8Array.from({ length: 128 }, (_, index) => (index * 7) & 0xff);

function richJpeg(options: { orientation?: number; withXmp?: boolean; withIcc?: boolean; gps?: boolean; software?: string } = {}) {
  const spec = sampleExifSpec({
    orientation: options.orientation ?? 1,
    software: options.software,
    width: 40,
    height: 30,
  });
  if (options.gps === false) {
    delete spec.gps;
  }
  const segments = [jpegExifSegment(buildTiff(spec))];
  if (options.withXmp !== false) {
    segments.push(jpegXmpSegment(SAMPLE_XMP));
  }
  if (options.withIcc !== false) {
    segments.push(jpegIccSegment(ICC_PROFILE));
  }
  return buildJpeg({ width: 40, height: 30, segments });
}

function field(file: any, name: string) {
  return file.parsedFields.find((candidate: any) => candidate.name === name);
}

function input(value: string) {
  const element = document.createElement("input");
  element.value = value;
  return element;
}

async function importJpeg(bytes: Uint8Array, name = "IMG_0001.JPG", lastModified = Date.UTC(2026, 2, 20, 12, 0, 0)) {
  const loaded = await main.processImportedFile(
    new File([bytes as BlobPart], name, { type: "image/jpeg", lastModified }),
  );
  const form = document.createElement("form");
  main.renderFields(loaded, form);
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  loaded.elements = {
    form,
    dimensionWidthInput: input(String(loaded.dimensions.width)),
    dimensionHeightInput: input(String(loaded.dimensions.height)),
    timestampEnabledInput: checkbox,
    timestampAddressInputs: [input(""), input(""), input(""), input("")],
  };
  return loaded;
}

function setRequestedDimensions(file: any, width: number, height: number) {
  file.elements.dimensionWidthInput.value = String(width);
  file.elements.dimensionHeightInput.value = String(height);
}

async function bytesOf(blob: Blob) {
  return new Uint8Array(await blobToBuffer(blob));
}

function exifTiffOf(jpeg: Uint8Array) {
  const segment = listJpegSegments(jpeg).find(
    ({ marker, start }) =>
      marker === 0xffe1 && String.fromCharCode(...jpeg.subarray(start + 4, start + 8)) === "Exif",
  );
  if (!segment) {
    throw new Error("no Exif segment");
  }
  return jpeg.subarray(segment.start + 10, segment.end);
}

beforeAll(async () => {
  setupMainDom();
  if (!Blob.prototype.arrayBuffer) {
    Blob.prototype.arrayBuffer = function (this: Blob) {
      return blobToBuffer(this);
    };
  }
  (URL as any).createObjectURL = jest.fn(() => `blob:mock/${++objectUrlCounter}`);
  (URL as any).revokeObjectURL = jest.fn();
  main = await import("../main");
});

beforeEach(() => {
  canvasCalls = [];
  toBlobCalls = [];
  bitmapCalls = [];
  const context = new Proxy(
    {},
    {
      get: (_target, property: string) => (...args: unknown[]) => {
        canvasCalls.push({ op: property, args });
      },
      set: (_target, property: string, value) => {
        canvasCalls.push({ op: `set ${property}`, args: [value] });
        return true;
      },
    },
  );
  jest.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => context) as any);
  (HTMLCanvasElement.prototype as any).toBlob = function (
    this: HTMLCanvasElement,
    callback: (blob: Blob | null) => void,
    type: string,
    quality: unknown,
  ) {
    toBlobCalls.push({ width: this.width, height: this.height, type, quality });
    callback(new Blob([RENDERED as BlobPart], { type }));
  };
  (window as any).createImageBitmap = jest.fn(async (source: Blob, options: any) => {
    bitmapCalls.push({ source, options });
    return { width: options.resizeWidth, height: options.resizeHeight, close: jest.fn() };
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("JPEG import", () => {
  it("reads dimensions, orientation, EXIF fields and XMP from the file", async () => {
    const file = await importJpeg(richJpeg({ orientation: 6 }));

    expect(file.orientation).toBe(6);
    // Stored 40x30 with orientation 6 is displayed as 30x40.
    expect(file.dimensions).toEqual({ width: 30, height: 40 });
    expect(file.xmpRemoved).toBe(false);
    expect(file.xmpMetadata?.creatorTool).toBe("Adobe Photoshop 27.0 (Macintosh)");
    expect(field(file, "DateTimeOriginal").value).toBe("2026:03:20 04:43:17");
    expect(field(file, "Software").value).toBe("Adobe Photoshop 27.0 (Macintosh)");
    expect(field(file, "GPSLatitude")).toBeDefined();
    expect(file.previewUrl).toMatch(/^blob:mock\//);
    expect(file.workingBuffer.byteLength).toBeGreaterThanOrEqual(richJpeg({ orientation: 6 }).length);
  });

  it("renders a 288px-edge thumbnail at quality 0.82 using the browser decoder with orientation disabled", async () => {
    const bytes = richJpeg({ orientation: 6 });
    const file = await importJpeg(bytes);

    expect(file.thumbnailUrl).toMatch(/^blob:mock\//);
    expect(bitmapCalls).toHaveLength(1);
    const { options, source } = bitmapCalls[0];
    expect(options).toEqual({
      imageOrientation: "none",
      // Orientation 6 swaps the requested decode size relative to the display size.
      resizeWidth: 40,
      resizeHeight: 30,
      resizeQuality: "high",
    });
    expect(source.type).toBe("image/jpeg");
    expect(toBlobCalls).toEqual([{ width: 30, height: 40, type: "image/jpeg", quality: 0.82 }]);
  });

  it("falls back to the file-system modification time when the EXIF has no ModifyDate", async () => {
    const spec = sampleExifSpec();
    spec.ifd0 = spec.ifd0.filter((entry) => entry.tag !== 0x0132);
    const lastModified = new Date(2026, 4, 6, 7, 8, 9).getTime();
    const file = await importJpeg(
      buildJpeg({ width: 40, height: 30, segments: [jpegExifSegment(buildTiff(spec))] }),
      "photo.jpg",
      lastModified,
    );

    const modified = file.parsedFields.find((candidate: any) => candidate._fromFileSystem);
    expect(modified).toMatchObject({
      label: "ModifyDate (File System)",
      name: "ModifyDate",
      type: "datetime",
      value: "2026:05:06 07:08:09",
    });
  });

  it("expands a short Software field to the editable minimum capacity on import", async () => {
    const original = richJpeg({ software: "GIMP", withXmp: false, withIcc: false });
    const file = await importJpeg(original);

    expect(field(file, "Software").count).toBe(main.MIN_SOFTWARE_FIELD_COUNT ?? 32);
    expect(file.workingBuffer.byteLength).toBeGreaterThan(original.length);
    expect(field(file, "Software").value).toBe("GIMP");
  });
});

describe("JPEG metadata-only export", () => {
  it("returns the working buffer unchanged (no re-encoding) when only unchanged fields exist", async () => {
    const original = richJpeg({ gps: false, withXmp: false, withIcc: false });
    const file = await importJpeg(original);
    const beforeApply = new Uint8Array(file.workingBuffer.slice(0));

    const blob = await main.getEditedBlob(file);

    expect(blob.type).toBe("image/jpeg");
    expect(await bytesOf(blob)).toEqual(beforeApply);
    expect(bitmapCalls.slice(1)).toHaveLength(0); // only the import thumbnail decode
    expect(toBlobCalls).toHaveLength(1);
  });

  it("keeps image data and all non-EXIF segments byte-identical when fields are applied", async () => {
    const original = richJpeg();
    const file = await importJpeg(original);
    const before = new Uint8Array(file.workingBuffer.slice(0));

    const output = await bytesOf(await main.getEditedBlob(file));

    expect(output.length).toBe(before.length);
    const exif = listJpegSegments(before).find((segment) => segment.marker === 0xffe1)!;
    expect(output.subarray(0, exif.start)).toEqual(before.subarray(0, exif.start));
    expect(output.subarray(exif.end)).toEqual(before.subarray(exif.end));
    // Values are preserved semantically even where rationals are re-encoded.
    const parsed = parseTiff(exifTiffOf(output));
    expect(parsed.ifd0.get(0x0110)).toBe("iPhone 17 Pro Max");
    expect(parsed.exif.get(0x9003)).toBe("2026:03:20 04:43:17");
    expect(parsed.gps.get(0x0001)).toBe("N");
    expect(parsed.gps.get(0x0003)).toBe("W");
  });

  it("writes an edited text field in place without touching anything else", async () => {
    const file = await importJpeg(richJpeg({ gps: false, withXmp: false, withIcc: false }));
    const before = new Uint8Array(file.workingBuffer.slice(0));
    const idx = file.parsedFields.findIndex((candidate: any) => candidate.name === "Software");
    const softwareInput = file.elements.form.querySelector(`[data-idx="${idx}"]`) as HTMLInputElement;
    softwareInput.value = "MyEditor 1.0";

    const output = await bytesOf(await main.getEditedBlob(file));

    expect(output.length).toBe(before.length);
    const changed = Array.from(output).flatMap((byte, index) => (byte === before[index] ? [] : [index]));
    const software = field(file, "Software");
    expect(changed.length).toBeGreaterThan(0);
    expect(Math.min(...changed)).toBeGreaterThanOrEqual(software.valueOffset);
    expect(Math.max(...changed)).toBeLessThan(software.valueOffset + software.count);
    expect(parseTiff(exifTiffOf(output)).ifd0.get(0x0131)).toBe("MyEditor 1.0");
  });

  it("removes only the XMP segment when XMP removal is requested", async () => {
    const file = await importJpeg(richJpeg({ gps: false }));
    file.xmpRemoved = true;
    const before = new Uint8Array(file.workingBuffer.slice(0));
    const xmp = file.jpegStructure.xmpRanges[0];

    const output = await bytesOf(await main.getEditedBlob(file));

    const expected = new Uint8Array(before.length - (xmp.end - xmp.start));
    expected.set(before.subarray(0, xmp.start), 0);
    expected.set(before.subarray(xmp.end), xmp.start);
    expect(output).toEqual(expected);
    expect(new TextDecoder("latin1").decode(output)).not.toContain("xap/1.0");
  });
});

describe("JPEG re-render export (resize and/or timestamp label)", () => {
  it("resizes through the canvas at quality 0.92 and re-attaches normalized metadata", async () => {
    const file = await importJpeg(richJpeg({ orientation: 1 }));
    setRequestedDimensions(file, 20, 15);
    bitmapCalls.length = 0;
    toBlobCalls.length = 0;
    canvasCalls.length = 0;

    const blob = await main.getEditedBlob(file);
    const output = await bytesOf(blob);

    expect(blob.type).toBe("image/jpeg");
    // The only deliberate change from the original behaviour: the file's ICC profile is
    // copied to the output, so the browser must not convert the pixels to sRGB first.
    expect(bitmapCalls[0].options).toEqual({
      colorSpaceConversion: "none",
      imageOrientation: "none",
      resizeWidth: 20,
      resizeHeight: 15,
      resizeQuality: "high",
    });
    expect(toBlobCalls).toEqual([{ width: 20, height: 15, type: "image/jpeg", quality: 0.92 }]);
    expect(canvasCalls.map((call) => call.op)).toEqual([
      "set imageSmoothingEnabled",
      "set imageSmoothingQuality",
      "save",
      "drawImage",
      "restore",
    ]);
    expect(canvasCalls.find((call) => call.op === "drawImage")!.args.slice(1)).toEqual([0, 0, 20, 15]);

    // Metadata segments are inserted directly after the encoder's JFIF APP0, in source order.
    const jfifEnd = listJpegSegments(RENDERED)[0].end;
    expect(output.subarray(0, jfifEnd)).toEqual(RENDERED.subarray(0, jfifEnd));
    const segments = listJpegSegments(output);
    expect(segments.map((segment) => segment.marker).slice(0, 4)).toEqual([0xffe0, 0xffe1, 0xffe1, 0xffe2]);
    const [, exifSegment, xmpSegment, iccSegment] = segments;
    expect(output.subarray(xmpSegment.start, xmpSegment.end)).toEqual(
      jpegXmpSegment(SAMPLE_XMP),
    );
    expect(output.subarray(iccSegment.start, iccSegment.end)).toEqual(jpegIccSegment(ICC_PROFILE));
    expect(output.subarray(exifSegment.end + (xmpSegment.end - xmpSegment.start) + (iccSegment.end - iccSegment.start))).toEqual(
      RENDERED.subarray(jfifEnd),
    );

    const tiff = parseTiff(exifTiffOf(output));
    expect(tiff.ifd0.get(0x0112)).toEqual([1]);
    expect(tiff.exif.get(0xa002)).toEqual([20]);
    expect(tiff.exif.get(0xa003)).toEqual([15]);
    expect(tiff.ifd0.get(0x0110)).toBe("iPhone 17 Pro Max");
    expect(tiff.gps.get(0x0001)).toBe("N");
  });

  it("leaves colour conversion at the browser default for a JPEG without a colour profile", async () => {
    const file = await importJpeg(richJpeg({ orientation: 1, withIcc: false }));
    setRequestedDimensions(file, 20, 15);
    bitmapCalls.length = 0;

    await main.getEditedBlob(file);

    expect(bitmapCalls[0].options).toEqual({
      imageOrientation: "none",
      resizeWidth: 20,
      resizeHeight: 15,
      resizeQuality: "high",
    });
  });

  it("draws rotated EXIF orientations itself and swaps the decode size", async () => {
    const file = await importJpeg(richJpeg({ orientation: 6 }));
    expect(file.dimensions).toEqual({ width: 30, height: 40 });
    setRequestedDimensions(file, 15, 20);
    bitmapCalls.length = 0;
    toBlobCalls.length = 0;
    canvasCalls.length = 0;

    const output = await bytesOf(await main.getEditedBlob(file));

    expect(bitmapCalls[0].options).toMatchObject({
      imageOrientation: "none",
      resizeWidth: 20,
      resizeHeight: 15,
    });
    expect(toBlobCalls[0]).toEqual({ width: 15, height: 20, type: "image/jpeg", quality: 0.92 });
    expect(canvasCalls.find((call) => call.op === "transform")!.args).toEqual([0, 1, -1, 0, 15, 0]);
    expect(canvasCalls.find((call) => call.op === "drawImage")!.args.slice(1)).toEqual([0, 0, 20, 15]);
    // The source blob handed to the decoder has its orientation neutralised too.
    const sourceTiff = parseTiff(exifTiffOf(new Uint8Array(await blobToBuffer(bitmapCalls[0].source))));
    expect(sourceTiff.ifd0.get(0x0112)).toEqual([1]);
    // Output pixels are already upright, so orientation is reset and sizes follow the display size.
    const tiff = parseTiff(exifTiffOf(output));
    expect(tiff.ifd0.get(0x0112)).toEqual([1]);
    expect(tiff.exif.get(0xa002)).toEqual([15]);
    expect(tiff.exif.get(0xa003)).toEqual([20]);
  });

  it.each([2, 3, 4, 5, 7, 8])("applies the canvas transform for EXIF orientation %i", async (orientation) => {
    const file = await importJpeg(richJpeg({ orientation, withXmp: false, withIcc: false }));
    // Request a different size so the canvas path runs; the matrix depends on the canvas size.
    const width = file.dimensions.width + 2;
    const height = file.dimensions.height + 2;
    setRequestedDimensions(file, width, height);
    canvasCalls.length = 0;

    await main.getEditedBlob(file);

    const matrices: Record<number, number[]> = {
      2: [-1, 0, 0, 1, width, 0],
      3: [-1, 0, 0, -1, width, height],
      4: [1, 0, 0, -1, 0, height],
      5: [0, 1, 1, 0, 0, 0],
      7: [0, -1, -1, 0, width, height],
      8: [0, -1, 1, 0, 0, height],
    };
    expect(canvasCalls.find((call) => call.op === "transform")!.args).toEqual(matrices[orientation]);
  });

  it("draws the timestamp label bottom-up at quality 0.95 and keeps normalized metadata", async () => {
    const file = await importJpeg(richJpeg({ orientation: 1 }));
    file.elements.timestampEnabledInput.checked = true;
    file.elements.timestampAddressInputs[0].value = "  1600 Pennsylvania Ave ";
    file.elements.timestampAddressInputs[1].value = "";
    file.elements.timestampAddressInputs[2].value = "Washington, DC";
    toBlobCalls.length = 0;
    canvasCalls.length = 0;

    const output = await bytesOf(await main.getEditedBlob(file));

    expect(toBlobCalls).toEqual([{ width: 40, height: 30, type: "image/jpeg", quality: 0.95 }]);
    const shortEdge = 30;
    const sets = Object.fromEntries(
      canvasCalls.filter((call) => call.op.startsWith("set ")).map((call) => [call.op.slice(4), call.args[0]]),
    );
    expect(sets.font).toBe(
      `${shortEdge * 0.0562}px -apple-system, BlinkMacSystemFont, "SF Pro", Roboto, Arial, sans-serif`,
    );
    expect(sets).toMatchObject({
      fillStyle: "#fff",
      textAlign: "left",
      textBaseline: "bottom",
      shadowColor: "#000",
      shadowOffsetX: 1,
      shadowOffsetY: 1,
      shadowBlur: 1,
    });
    const texts = canvasCalls.filter((call) => call.op === "fillText");
    expect(texts.map((call) => call.args[0])).toEqual([
      "Washington, DC",
      "1600 Pennsylvania Ave",
      expect.stringMatching(/^Mar 20, 2026 at 4:43:17\sAM$/),
    ]);
    const marginX = shortEdge * 0.0565;
    expect(texts.map((call) => call.args[1])).toEqual([marginX, marginX, marginX]);
    const bottom = 30 - shortEdge * 0.0565;
    const lineHeight = shortEdge * 0.0618;
    texts.forEach((call, index) => {
      expect(call.args[2] as number).toBeCloseTo(bottom - index * lineHeight, 10);
    });
    expect(parseTiff(exifTiffOf(output)).ifd0.get(0x0112)).toEqual([1]);
  });

  it("combines resize and label (label is drawn at the output size)", async () => {
    const file = await importJpeg(richJpeg());
    setRequestedDimensions(file, 20, 15);
    file.elements.timestampEnabledInput.checked = true;
    toBlobCalls.length = 0;
    canvasCalls.length = 0;

    await main.getEditedBlob(file);

    expect(toBlobCalls).toEqual([{ width: 20, height: 15, type: "image/jpeg", quality: 0.95 }]);
    const font = canvasCalls.find((call) => call.op === "set font")!.args[0];
    expect(font).toBe(
      `${15 * 0.0562}px -apple-system, BlinkMacSystemFont, "SF Pro", Roboto, Arial, sans-serif`,
    );
  });

  it("omits removed XMP but keeps Exif and ICC when re-rendering", async () => {
    const file = await importJpeg(richJpeg());
    file.xmpRemoved = true;
    setRequestedDimensions(file, 20, 15);

    const output = await bytesOf(await main.getEditedBlob(file));

    expect(listJpegSegments(output).map((segment) => segment.marker).slice(0, 3)).toEqual([0xffe0, 0xffe1, 0xffe2]);
    expect(new TextDecoder("latin1").decode(output)).not.toContain("xap/1.0");
  });

  it("does not draw a label when the photo has no DateTimeOriginal (falls back to a metadata-only export)", async () => {
    const spec = sampleExifSpec();
    spec.exif = spec.exif!.filter((entry) => entry.tag !== 0x9003);
    const file = await importJpeg(
      buildJpeg({ width: 40, height: 30, segments: [jpegExifSegment(buildTiff(spec))] }),
    );
    file.elements.timestampEnabledInput.checked = true;
    toBlobCalls.length = 0;

    const output = await bytesOf(await main.getEditedBlob(file));

    expect(toBlobCalls).toHaveLength(0);
    expect(output.length).toBe(file.workingBuffer.byteLength);
  });
});

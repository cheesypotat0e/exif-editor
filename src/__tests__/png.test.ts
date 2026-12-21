/**
 * PNG as a user meets it: open, edit Exif, save as PNG (metadata only) or convert.
 * Output is read back with ExifTool, which validates chunk CRCs and placement.
 * The browser's canvas is replaced; the PNGs it "renders" are real files.
 */
import * as zlib from "zlib";
import { configure, fireEvent, waitFor, within } from "@testing-library/dom";
import { setHeicCodecForTesting } from "../codecs/heicClient";
import { parseHeic, getHeicExifTiff } from "../formats/heic";
import { createNodeCodec } from "./support/nodeCodec";
import { quadrantImage } from "./support/pixels";
import { detectImageFormat } from "../formats/detect";
import { editPngMetadata, makeChunk, parsePng, PNG_SIGNATURE } from "../formats/png";
import { planExport } from "../export";
import * as client from "../render/client";
import { blobToBuffer, buildJpeg, buildTiff, completeExifSpec, SAMPLE_XMP } from "./support/builders";
import { closeExiftool, COMMON_TAGS, readTags } from "./support/exiftool";
import { setupMainDom } from "./support/helpers";

jest.mock("../render/client", () => ({
  renderJpeg: jest.fn(),
  renderPixels: jest.fn(),
  renderPng: jest.fn(),
  renderImage: jest.fn(),
}));

jest.setTimeout(60_000);
configure({ getElementError: (message) => new Error(message ?? "Element not found") });
const OK = "0 0 0";

const ascii = (text: string) => new TextEncoder().encode(text);

/** A real, decodable RGB(A) PNG, optionally with eXIf and XMP chunks. */
function buildPng(
  options: { width?: number; height?: number; alpha?: boolean; tiff?: Uint8Array; xmp?: string; legacyTiff?: Uint8Array } = {},
) {
  const { width = 8, height = 6, alpha = false } = options;
  const channels = alpha ? 4 : 3;
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, alpha ? 6 : 2, 0, 0, 0], 8);
  const raw = new Uint8Array(height * (1 + width * channels)).map((_, index) => (index * 37) & 0xff);
  for (let row = 0; row < height; row++) {
    raw[row * (1 + width * channels)] = 0; // filter: none
  }
  const chunks = [makeChunk("IHDR", ihdr)];
  if (options.xmp) {
    chunks.push(makeChunk("iTXt", ascii(`XML:com.adobe.xmp\0\0\0\0\0${options.xmp}`)));
  }
  if (options.legacyTiff) {
    // ImageMagick's layout: name, length, then hex lines.
    const hex = Buffer.from([...ascii("Exif\0\0"), ...options.legacyTiff]).toString("hex");
    const body = `\nexif\n${String(hex.length / 2).padStart(8)}\n${hex.match(/.{1,72}/g)!.join("\n")}\n`;
    chunks.push(makeChunk("tEXt", ascii(`Raw profile type exif\0${body}`)));
  }
  chunks.push(makeChunk("IDAT", new Uint8Array(zlib.deflateSync(raw))));
  // eXIf after IDAT, as some older writers did; a save moves it in front.
  if (options.tiff) {
    chunks.push(makeChunk("eXIf", options.tiff));
  }
  chunks.push(makeChunk("IEND", new Uint8Array()));
  const out = new Uint8Array(8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  out.set(PNG_SIGNATURE);
  let offset = 8;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

const sampleTiff = (width = 8, height = 6) => buildTiff(completeExifSpec({ orientation: 1, width, height }));
const metadataPng = () => buildPng({ tiff: sampleTiff(), xmp: SAMPLE_XMP });
const idat = (bytes: Uint8Array) =>
  parsePng(bytes)
    .chunks.filter((chunk) => chunk.type === "IDAT")
    .map((chunk) => Array.from(bytes.subarray(chunk.start, chunk.end)));
const pngTags = (bytes: Uint8Array) => readTags(bytes, ".png", [...COMMON_TAGS, "XMP-xmp:CreatorTool"]);

// ---------------------------------------------------------------------------

describe("PNG container", () => {
  it("is recognised by its signature", () => {
    expect(detectImageFormat(metadataPng())).toBe("png");
  });

  it("rejects a damaged chunk", () => {
    const bytes = metadataPng();
    bytes[40] ^= 0xff;
    expect(() => parsePng(bytes)).toThrow(/damaged/);
  });

  it("adds Exif to a PNG that had none, in front of the image data, leaving the image data alone", async () => {
    const original = buildPng();
    const output = editPngMetadata(parsePng(original), { exifTiff: sampleTiff() });
    const types = parsePng(output).chunks.map((chunk) => chunk.type);
    expect(types).toEqual(["IHDR", "eXIf", "IDAT", "IEND"]);
    expect(idat(output)).toEqual(idat(original));
    const tags = await pngTags(output);
    expect(tags["ExifTool:Validate"]).toBe(OK);
    expect(tags["IFD0:Make"]).toBeTruthy();
    expect(tags["ExifIFD:DateTimeOriginal"]).toBeTruthy();
  });

  it("does not re-encode silently: transparency cannot go to JPEG, animation cannot be re-encoded", () => {
    const alpha = parsePng(buildPng({ alpha: true })).image;
    const base = { source: "png" as const, changesPixels: false, size: { width: 8, height: 6 } };
    expect(planExport({ ...base, output: "jpeg", png: alpha }).blockers.join()).toMatch(/transparency/);
    expect(planExport({ ...base, output: "png", png: alpha, changesPixels: true }).blockers).toEqual([]);
    expect(planExport({ ...base, output: "png", png: alpha })).toMatchObject({ mode: "metadata", blockers: [] });
    expect(planExport({ ...base, output: "heic", png: { ...alpha, hasAlpha: false, animated: true } }).blockers.join()).toMatch(
      /animated/,
    );
  });
});

// ---------------------------------------------------------------------------
// The app
// ---------------------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
let downloads: Array<{ name: string; blob: Blob }>;
const blobsByUrl = new Map<string, Blob>();
let anchorClick: jest.SpyInstance;
let errorLog: jest.SpyInstance;
const status = () => document.getElementById("status")!.textContent ?? "";

async function openFiles(...files: File[]) {
  const input = document.getElementById("fileInput") as HTMLInputElement;
  Object.defineProperty(input, "files", { configurable: true, value: files });
  fireEvent.change(input);
  await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull(), { timeout: 20_000 });
  return Array.from(document.querySelectorAll<HTMLElement>(".file-editor[data-file-id]"));
}

function button(card: HTMLElement, text: string) {
  const found = Array.from(card.querySelectorAll("button")).find((candidate) => candidate.textContent === text);
  if (!found) {
    throw new Error(`The card has no "${text}" button`);
  }
  return found;
}

const textField = (card: HTMLElement, label: string) => within(card).getByLabelText(label) as HTMLInputElement;

function chooseFormat(card: HTMLElement, format: "jpeg" | "heic" | "png") {
  const select = card.querySelector<HTMLSelectElement>('select[aria-label="Output format"]')!;
  select.value = format;
  fireEvent.change(select);
}

async function clickDownload(card: HTMLElement) {
  const before = downloads.length;
  fireEvent.click(button(card, "Download"));
  await waitFor(() => expect(downloads.length).toBe(before + 1), { timeout: 30_000 });
  return downloads[before];
}

const bytesOf = async (blob: Blob) => new Uint8Array(await blobToBuffer(blob));
const pngFile = (name: string, bytes: Uint8Array) => new File([bytes as BlobPart], name, { type: "image/png" });

beforeAll(async () => {
  setupMainDom();
  if (!Blob.prototype.arrayBuffer) {
    Blob.prototype.arrayBuffer = function (this: Blob) {
      return blobToBuffer(this);
    };
  }
  (URL as any).createObjectURL = jest.fn((blob: Blob) => {
    const url = `blob:mock/${blobsByUrl.size + 1}`;
    blobsByUrl.set(url, blob);
    return url;
  });
  (URL as any).revokeObjectURL = jest.fn();
  window.alert = jest.fn();
  jest.mocked(client.renderJpeg).mockImplementation(async (job) => {
    const size = job.maxEdge === undefined ? { width: job.width ?? 1, height: job.height ?? 1 } : { width: 7, height: 5 };
    return new Blob([buildJpeg(size) as BlobPart], { type: "image/jpeg" });
  });
  jest.mocked(client.renderPixels).mockImplementation(async (job) => quadrantImage(job.width ?? 1, job.height ?? 1));
  setHeicCodecForTesting(createNodeCodec());
  jest.mocked(client.renderPng).mockImplementation(
    async (job) => new Blob([buildPng({ width: job.width, height: job.height }) as BlobPart], { type: "image/png" }),
  );
  await import("../main");
});

beforeEach(() => {
  downloads = [];
  errorLog = jest.spyOn(console, "error").mockImplementation(() => undefined);
  document.getElementById("status")!.textContent = "";
  anchorClick = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    if (this.download) {
      downloads.push({ name: this.download, blob: blobsByUrl.get(this.href)! });
    }
  });
});

afterEach(() => {
  errorLog.mockRestore();
  anchorClick.mockRestore();
  document.querySelectorAll<HTMLElement>(".file-editor[data-file-id]").forEach((card) => button(card, "Clear").click());
  document.getElementById("fileList")!.replaceChildren();
});

afterAll(closeExiftool);

describe("saving a PNG", () => {
  it("returns the original bytes when nothing was changed", async () => {
    const original = metadataPng();
    const [card] = await openFiles(pngFile("shot.png", original));
    const download = await clickDownload(card);
    expect(download.name).toBe("shot.png");
    expect(download.blob.type).toBe("image/png");
    expect(await bytesOf(download.blob)).toEqual(original);
  });

  it("writes an edited Software field, keeps XMP, and copies the image data unchanged", async () => {
    const original = metadataPng();
    const before = await pngTags(original);
    const [card] = await openFiles(pngFile("shot.png", original));

    fireEvent.input(textField(card, "Program name"), { target: { value: "My Editor 2.0" } });
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await pngTags(output);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect(after["IFD0:Software"]).toBe("My Editor 2.0");
    expect(after["IFD0:Make"]).toBe(before["IFD0:Make"]);
    expect(after["ExifIFD:DateTimeOriginal"]).toBe(before["ExifIFD:DateTimeOriginal"]);
    expect(after["XMP-xmp:CreatorTool"]).toBe(before["XMP-xmp:CreatorTool"]);
    expect(idat(output)).toEqual(idat(original));
    expect(parsePng(output).chunks.filter((chunk) => chunk.type === "eXIf")).toHaveLength(1);
  });

  it("clears only the XMP when asked to", async () => {
    const original = metadataPng();
    const [card] = await openFiles(pngFile("shot.png", original));
    fireEvent.click(button(card, "Clear XMP"));
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await pngTags(output);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect("XMP-xmp:CreatorTool" in after).toBe(false);
    expect(after["IFD0:Make"]).toBeTruthy();
    expect(idat(output)).toEqual(idat(original));
  });

  it("converts to JPEG with the metadata, and back to PNG", async () => {
    const [card] = await openFiles(pngFile("shot.png", metadataPng()));
    chooseFormat(card, "jpeg");
    const jpeg = await clickDownload(card);
    expect(jpeg.name).toBe("shot.jpg");
    const jpegTags = await readTags(await bytesOf(jpeg.blob), ".jpg", [...COMMON_TAGS, "XMP-xmp:CreatorTool"]);
    expect(jpegTags["IFD0:Make"]).toBeTruthy();
    expect(jpegTags["XMP-xmp:CreatorTool"]).toBeTruthy();

    const [back] = (await openFiles(new File([jpeg.blob], "shot.jpg", { type: "image/jpeg" }))).slice(-1);
    chooseFormat(back, "png");
    const png = await clickDownload(back);
    expect(png.name).toBe("shot.png");
    const tags = await pngTags(await bytesOf(png.blob));
    expect(tags["ExifTool:Validate"]).toBe(OK);
    expect(tags["IFD0:Make"]).toBe(jpegTags["IFD0:Make"]);
    expect(tags["XMP-xmp:CreatorTool"]).toBe(jpegTags["XMP-xmp:CreatorTool"]);
  });

  it("opens a PNG without Exif (a screenshot) and saves it unchanged, as for a JPEG without Exif", async () => {
    const original = buildPng();
    const [card] = await openFiles(pngFile("screen.png", original));
    const preset = card.querySelector<HTMLSelectElement>('select[aria-label="Device preset"]')!;
    preset.value = "iphone-15-pro";
    fireEvent.change(preset);
    expect(await bytesOf((await clickDownload(card)).blob)).toEqual(original);
  });

  it("reads Exif from a legacy text chunk, and replaces that chunk with eXIf when edited", async () => {
    const original = buildPng({ legacyTiff: sampleTiff() });
    const before = await pngTags(original);
    expect(before["IFD0:Make"]).toBeTruthy();
    const [card] = await openFiles(pngFile("old.png", original));
    expect(textField(card, "Program name").value).toBe(before["IFD0:Software"]);

    fireEvent.input(textField(card, "Program name"), { target: { value: "My Editor 2.0" } });
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await pngTags(output);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect(after["IFD0:Software"]).toBe("My Editor 2.0");
    expect(after["IFD0:Make"]).toBe(before["IFD0:Make"]);
    expect(parsePng(output).chunks.map((chunk) => chunk.type)).toEqual(["IHDR", "eXIf", "IDAT", "IEND"]);
  });

  it("converts to HEIC with the Exif", async () => {
    const tiff = sampleTiff(64, 48);
    const [card] = await openFiles(pngFile("shot.png", buildPng({ width: 64, height: 48, tiff })));
    chooseFormat(card, "heic");
    const heic = await clickDownload(card);
    expect(heic.name).toBe("shot.heic");
    const doc = parseHeic(await bytesOf(heic.blob));
    expect(doc.image.displayWidth).toBe(64);
    const tags = await readTags(await bytesOf(heic.blob), ".heic", COMMON_TAGS);
    expect(tags["ExifTool:Validate"]).toBe(OK);
    expect(tags["IFD0:Make"]).toBeTruthy();
    expect(getHeicExifTiff(doc)).not.toBeNull();
  });

  it("will not convert a transparent PNG to JPEG and says why", async () => {
    const [card] = await openFiles(pngFile("clear.png", buildPng({ alpha: true, tiff: sampleTiff() })));
    chooseFormat(card, "jpeg");
    fireEvent.click(button(card, "Download"));
    await waitFor(() => expect(status()).toMatch(/^Could not save .*transparency/), { timeout: 30_000 });
    expect(downloads).toHaveLength(0);
  });
});

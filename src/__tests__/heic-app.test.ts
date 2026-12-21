/**
 * HEIC and format conversion as a user meets them: files go in through the file
 * input, settings are changed in the cards, and whatever the Download buttons
 * produce is read back with tools that share no code with the editor (ExifTool,
 * and the libheif decoder).
 *
 * Only the browser's canvas is replaced (see `installRenderStandIns`): resizing,
 * orienting, labelling and JPEG-encoding are covered by render.test.ts,
 * render-client.test.ts and by the real-browser run. The HEIC decoder and encoder are the real WebAssembly
 * builds, so every HEIC written here is a real, decodable file.
 */
import * as fs from "fs";
import * as path from "path";
import { configure, fireEvent, waitFor, within } from "@testing-library/dom";
import { setHeicCodecForTesting, type HeicCodec } from "../codecs/heicClient";
import { decodeHeic, encodeHevc } from "../codecs/heicCodec";
import { buildHeic, makeExifItemPayload, parseHeic, readItemData, type HeicDocument } from "../formats/heic";
import { makeBox } from "../formats/isobmff";
import { ImageFormatError } from "../formats/types";
import type { RenderJob } from "../render/pipeline";
import * as client from "../render/client";
import { AUTHENTIC_SOFTWARE, fitSoftwareToField, MIN_SOFTWARE_FIELD_COUNT } from "../software";
import {
  blobToBuffer,
  buildJpeg,
  buildTiff,
  completeExifSpec,
  concatBytes,
  jpegExifSegment,
  jpegIccSegment,
  jpegXmpSegment,
  listJpegSegments,
  SAMPLE_XMP,
} from "./support/builders";
import { closeExiftool, COMMON_TAGS, readTags, type RawTags } from "./support/exiftool";
import { setupMainDom } from "./support/helpers";
import { createNodeCodec, loadElheif, loadLibheif } from "./support/nodeCodec";
import { quadrantImage, resample } from "./support/pixels";

jest.mock("../render/client", () => ({
  renderJpeg: jest.fn(),
  renderPixels: jest.fn(),
  renderImage: jest.fn(),
}));

jest.setTimeout(60_000);
// A failed query would otherwise print the whole page.
configure({ getElementError: (message) => new Error(message ?? "Element not found") });

const FIXTURES = path.join(__dirname, "fixtures", "heic");
const fixture = (name: string) => new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));
const P3_PROFILE = fixture("p3like.icc");
const OK = "0 0 0"; // ExifTool -validate -n: no warnings, minor errors or errors

/* eslint-disable @typescript-eslint/no-explicit-any */
let main: typeof import("../main");
const nodeCodec = createNodeCodec();

// ---------------------------------------------------------------------------
// Stand-ins for the browser's canvas
// ---------------------------------------------------------------------------

type ExportJob = { kind: "jpeg" | "pixels"; job: RenderJob; quality?: number };
/** Render jobs made while saving. Previews and thumbnails (which have a maxEdge) are not recorded. */
let exportJobs: ExportJob[];

function outputSize(job: RenderJob) {
  return { width: job.width ?? 1, height: job.height ?? 1 };
}

function installRenderStandIns() {
  jest.mocked(client.renderJpeg).mockImplementation(async (job, quality) => {
    if (job.maxEdge === undefined) {
      exportJobs.push({ kind: "jpeg", job, quality });
    }
    const { width, height } = job.maxEdge === undefined ? outputSize(job) : { width: 7, height: 5 };
    return new Blob([buildJpeg({ width, height }) as BlobPart], { type: "image/jpeg" });
  });
  jest.mocked(client.renderPixels).mockImplementation(async (job) => {
    exportJobs.push({ kind: "pixels", job });
    const { width, height } = outputSize(job);
    // A decoded HEIC is already upright; a JPEG would be decoded by the browser, here it is a known picture.
    return job.source.kind === "pixels" ? resample(job.source.pixels, width, height) : quadrantImage(width, height);
  });
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

type Download = { name: string; blob: Blob };
let downloads: Download[];
const blobsByUrl = new Map<string, Blob>();
let anchorClick: jest.SpyInstance;

const status = () => document.getElementById("status")!.textContent ?? "";

// ---------------------------------------------------------------------------
// Input files
// ---------------------------------------------------------------------------

const heicFile = (name: string, bytes: Uint8Array = fixture(name), as = name) =>
  new File([bytes as BlobPart], as, { type: "image/heic" });
const jpegFile = (name: string, bytes: Uint8Array) => new File([bytes as BlobPart], name, { type: "image/jpeg" });

function rawSegment(marker: number, payload: Uint8Array) {
  const segment = new Uint8Array(4 + payload.length);
  segment.set([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]);
  segment.set(payload, 4);
  return segment;
}

/** A JPEG with Exif (GPS, orientation), XMP and an ICC profile. */
function metadataJpeg(options: { orientation?: number; extra?: Uint8Array[] } = {}) {
  const width = 80;
  const height = 60;
  const tiff = buildTiff(completeExifSpec({ orientation: options.orientation ?? 1, width, height }));
  return buildJpeg({
    width,
    height,
    segments: [
      jpegExifSegment(tiff),
      jpegXmpSegment(SAMPLE_XMP),
      jpegIccSegment(P3_PROFILE),
      ...(options.extra ?? []),
    ],
  });
}

const ascii = (text: string) => new TextEncoder().encode(text);

/** A real, decodable HEIC whose Exif says the size it really has (the fixtures' Exif has no size tags). */
async function builtHeic(width = 64, height = 48) {
  const encoded = encodeHevc(await loadElheif(), quadrantImage(width, height));
  const tiff = buildTiff(completeExifSpec({ orientation: 1, width, height }));
  return buildHeic({
    ...encoded,
    icc: P3_PROFILE,
    exifPayload: makeExifItemPayload(tiff),
    xmpPacket: ascii(SAMPLE_XMP),
  });
}

// ---------------------------------------------------------------------------
// Driving the page
// ---------------------------------------------------------------------------

async function openFiles(...files: File[]) {
  const input = document.getElementById("fileInput") as HTMLInputElement;
  Object.defineProperty(input, "files", { configurable: true, value: files });
  fireEvent.change(input);
  await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull(), { timeout: 20_000 });
  return Array.from(document.querySelectorAll<HTMLElement>(".file-editor[data-file-id]"));
}

function part<T extends Element = HTMLElement>(card: HTMLElement, selector: string) {
  const element = card.querySelector<T>(selector);
  if (!element) {
    throw new Error(`The card has no ${selector}`);
  }
  return element;
}

function button(card: HTMLElement, text: string) {
  const found = Array.from(card.querySelectorAll("button")).find((candidate) => candidate.textContent === text);
  if (!found) {
    throw new Error(`The card has no "${text}" button`);
  }
  return found;
}

const shownName = (card: HTMLElement) => part(card, ".preview-filename").textContent;
const formatSummary = (card: HTMLElement) => part(card, ".format-summary").textContent;
const formatNotes = (card: HTMLElement) =>
  Array.from(card.querySelectorAll(".format-notes li")).map((item) => item.textContent ?? "");
const textField = (card: HTMLElement, label: string) => within(card).getByLabelText(label) as HTMLInputElement;

function chooseFormat(card: HTMLElement, format: "jpeg" | "heic") {
  const select = part<HTMLSelectElement>(card, 'select[aria-label="Output format"]');
  select.value = format;
  fireEvent.change(select);
}

function setWidth(card: HTMLElement, width: number) {
  fireEvent.input(textField(card, "Image width in pixels"), { target: { value: String(width) } });
}

function enableLabel(card: HTMLElement, ...addressLines: string[]) {
  const toggle = textField(card, "Add timestamp to photo");
  toggle.checked = true;
  fireEvent.change(toggle);
  addressLines.forEach((line, index) => {
    fireEvent.input(textField(card, `Timestamp address line ${index + 1}`), { target: { value: line } });
  });
}

/** The picker's hidden input for a date/time field, which is what is written to the file. */
function dateTimeInput(card: HTMLElement, label: string) {
  const row = within(card).getByText(label, { selector: "label" }).closest(".row")!;
  return row.querySelector<HTMLInputElement>("input[data-field-input]")!;
}

async function clickDownload(card: HTMLElement) {
  const before = downloads.length;
  fireEvent.click(button(card, "Download"));
  await waitFor(() => expect(downloads.length).toBe(before + 1), { timeout: 30_000 });
  return downloads[before];
}

/** Clicks Download on a card that cannot be saved and waits for the explanation. */
async function clickDownloadExpectingFailure(card: HTMLElement) {
  const before = downloads.length;
  fireEvent.click(button(card, "Download"));
  await waitFor(() => expect(status()).toMatch(/^Could not save /), { timeout: 30_000 });
  expect(downloads).toHaveLength(before);
  return status();
}

async function bytesOf(blob: Blob) {
  return new Uint8Array(await blobToBuffer(blob));
}

function readZip(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  let offset = 0;
  while (view.getUint32(offset, true) === 0x04034b50) {
    const size = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const start = offset + 30 + nameLength + extraLength;
    entries.push({
      name: new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLength)),
      data: bytes.slice(start, start + size),
    });
    offset = start + size;
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Independent readers
// ---------------------------------------------------------------------------

const heicTags = (bytes: Uint8Array, more: string[] = []) => readTags(bytes, ".heic", [...COMMON_TAGS, ...more]);
const jpegTags = (bytes: Uint8Array, more: string[] = []) => readTags(bytes, ".jpg", [...COMMON_TAGS, ...more]);

/** The metadata that has to survive every save unless the user changed it. */
const CARRIED_TAGS = [
  "IFD0:Make",
  "IFD0:Model",
  "IFD0:Software",
  "ExifIFD:DateTimeOriginal",
  "ExifIFD:CreateDate",
  "IFD0:ModifyDate",
  "ExifIFD:OffsetTimeOriginal",
  "Composite:GPSLatitude",
  "Composite:GPSLongitude",
  "GPS:GPSAltitude",
  "XMP-xmp:CreatorTool",
  "ICC_Profile:ProfileDescription",
];

/** Tags that describe the file on disk rather than its content. */
const DERIVED_FROM_FILE = ["SourceFile", "ExifTool:Validate"];
/** The date a test edits, and the tag ExifTool derives from it. */
const DATE_TAGS = ["ExifIFD:DateTimeOriginal", "MWG:DateTimeOriginal"];

function withoutKeys(tags: RawTags, keys: string[]) {
  return Object.fromEntries(Object.entries(tags).filter(([key]) => !keys.includes(key)));
}

function carried(tags: RawTags, except: string[] = []) {
  return Object.fromEntries(CARRIED_TAGS.filter((tag) => tag in tags && !except.includes(tag)).map((tag) => [tag, tags[tag]]));
}

const text = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);

/** The coded pictures of a HEIC (image, grid, thumbnail and auxiliary items), as raw bytes. */
function imageItems(doc: HeicDocument) {
  return [...doc.items.values()]
    .filter(
      (item) =>
        ["hvc1", "grid"].includes(item.type) ||
        doc.iref?.refs.some((ref) => ref.from === item.id && ["auxl", "thmb"].includes(ref.type)),
    )
    .map((item) => [item.id, text(readItemData(doc, item.id))] as const);
}

async function pixelsOf(bytes: Uint8Array) {
  return decodeHeic(await loadLibheif(), bytes);
}

/** Everything before and after the Exif segment of a JPEG. */
function aroundExif(jpeg: Uint8Array) {
  const exif = listJpegSegments(jpeg).find(
    ({ marker, start }) => marker === 0xffe1 && text(jpeg.subarray(start + 4, start + 8)) === "Exif",
  );
  if (!exif) {
    throw new Error("no Exif segment");
  }
  return [jpeg.subarray(0, exif.start), jpeg.subarray(exif.end)];
}

function onlyExportJob() {
  expect(exportJobs).toHaveLength(1);
  return exportJobs[0];
}

/** ICC chunks of a JPEG as [sequence, count, bytes of profile data]. */
function iccChunks(jpeg: Uint8Array) {
  const found: Array<[number, number, number]> = [];
  let offset = 2;
  while (offset + 4 < jpeg.length && jpeg[offset] === 0xff && jpeg[offset + 1] !== 0xda) {
    const length = (jpeg[offset + 2] << 8) | jpeg[offset + 3];
    if (jpeg[offset + 1] === 0xe2 && text(jpeg.subarray(offset + 4, offset + 16)) === "ICC_PROFILE\0") {
      found.push([jpeg[offset + 16], jpeg[offset + 17], length - 2 - 14]);
    }
    offset += 2 + length;
  }
  return found;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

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
  setHeicCodecForTesting(nodeCodec);
  installRenderStandIns();
  main = await import("../main");
});

let errorLog: jest.SpyInstance;

beforeEach(() => {
  exportJobs = [];
  downloads = [];
  // Files that cannot be opened or saved are logged by the page; the tests read the page's message instead.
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
  setHeicCodecForTesting(nodeCodec);
  document.querySelectorAll<HTMLElement>(".file-editor[data-file-id]").forEach((card) => button(card, "Clear").click());
  document.getElementById("fileList")!.replaceChildren();
  delete (navigator as any).share;
  delete (navigator as any).canShare;
  delete (navigator as any).userAgent;
});

afterAll(closeExiftool);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("file names follow the output format", () => {
  it.each([
    ["IMG_1.JPG", "heic", "IMG_1.heic"],
    ["IMG_1.jpeg", "heic", "IMG_1.heic"],
    ["my.holiday.photo.jpg", "heic", "my.holiday.photo.heic"],
    ["IMG_1.heic", "jpeg", "IMG_1.jpg"],
    ["IMG_1.HEIC", "jpeg", "IMG_1.jpg"],
    ["IMG_1.heif", "jpeg", "IMG_1.jpg"],
    ["IMG_1.JPG", "jpeg", "IMG_1.JPG"],
    ["IMG_1.jpeg", "jpeg", "IMG_1.jpeg"],
    ["IMG_1.heif", "heic", "IMG_1.heif"],
    ["IMG_1.HEIC", "heic", "IMG_1.HEIC"],
    ["holiday", "jpeg", "holiday.jpg"],
    ["holiday", "heic", "holiday.heic"],
    // Someone else's extension is their own choice.
    ["holiday.webp", "heic", "holiday.webp"],
    ["holiday.v2", "jpeg", "holiday.v2"],
  ] as const)("%s saved as %s becomes %s", (name, format, expected) => {
    expect(main.withFormatExtension(name, format)).toBe(expected);
  });
});

describe("opening files", () => {
  it("opens a HEIC next to a JPEG, each in its own format", async () => {
    const [heic, jpeg] = await openFiles(heicFile("plain-gps.heic"), jpegFile("holiday.jpg", metadataJpeg()));

    expect(shownName(heic)).toBe("plain-gps.heic");
    expect(shownName(jpeg)).toBe("holiday.jpg");
    const options = (card: HTMLElement) =>
      Array.from(part<HTMLSelectElement>(card, 'select[aria-label="Output format"]').options).map(
        (option) => `${option.value}: ${option.textContent}`,
      );
    expect(options(heic)).toEqual(["jpeg: JPEG", "heic: HEIC (original format)", "png: PNG"]);
    expect(options(jpeg)).toEqual(["jpeg: JPEG (original format)", "heic: HEIC", "png: PNG"]);
    // Photos keep their format unless the user chooses another.
    expect(part<HTMLSelectElement>(heic, 'select[aria-label="Output format"]').value).toBe("heic");
    expect(part<HTMLSelectElement>(jpeg, 'select[aria-label="Output format"]').value).toBe("jpeg");
    expect(formatSummary(heic)).toBe("Format: HEIC");
    expect(formatSummary(jpeg)).toBe("Format: JPEG");
    expect(formatNotes(heic)).toEqual(["Only the metadata is rewritten; the image data is copied unchanged."]);
    expect(formatNotes(jpeg)).toEqual([]);
    expect(status()).toBe("2 file(s) loaded");
  });

  it("shows the HEIC's metadata and its size as displayed", async () => {
    const [card] = await openFiles(heicFile("plain-gps.heic"));

    expect(part(card, ".dimensions-summary").textContent).toBe("Image dimensions: 96 x 72");
    expect(textField(card, "Image width in pixels").value).toBe("96");
    expect(textField(card, "Image height in pixels").value).toBe("72");
    expect(textField(card, "GPS Latitude").value).toMatch(/^32\.867/);
    expect(dateTimeInput(card, "DateTimeOriginal (Exif IFD)").value).toBe("2024-06-15T10:30:00");
  });

  it("shows a rotated HEIC at the size it is displayed, not the size it is stored", async () => {
    const [card] = await openFiles(heicFile("plain-irot90.heic"));

    expect(part(card, ".dimensions-summary").textContent).toBe("Image dimensions: 72 x 96");
    expect(textField(card, "Image width in pixels").value).toBe("72");
    expect(textField(card, "Image height in pixels").value).toBe("96");
  });

  it("says why a file cannot be opened and still opens the others", async () => {
    const truncated = fixture("exiftool-icc.heic").subarray(0, 600);
    const notAnImage = ascii("this is not an image, whatever its name says");
    const sequence = concatBytes(fixture("plain-gps.heic"), makeBox("moov", new Uint8Array(8)));

    const cards = await openFiles(
      heicFile("plain-gps.heic"),
      heicFile("truncated", truncated, "truncated.heic"),
      heicFile("fake", notAnImage, "fake.heic"),
      heicFile("burst", sequence, "burst.heic"),
    );

    expect(cards).toHaveLength(1);
    expect(shownName(cards[0])).toBe("plain-gps.heic");
    const failed = Array.from(document.querySelectorAll(".import-failed")).map((card) => card.textContent);
    expect(failed).toEqual([
      expect.stringMatching(/^truncated\.heicCould not open this photo: .+[^.]\.$/),
      "fake.heicCould not open this photo: This file is not a JPEG, HEIC or PNG image.",
      expect.stringMatching(/^burst\.heicCould not open this photo: .*sequence.*\.$/i),
    ]);
    expect(status()).toBe("1 file(s) loaded");
  });

  it("does not open other kinds of file and says so", async () => {
    const cards = await openFiles(
      heicFile("plain-gps.heic"),
      new File([ascii("notes")], "notes.txt", { type: "text/plain" }),
      new File([new Uint8Array(8)], "picture.gif", { type: "image/gif" }),
    );

    expect(cards).toHaveLength(1);
    await waitFor(() => expect(status()).toBe("1 file(s) loaded Skipped 2 file(s) that are not JPEG, HEIC or PNG images."));
  });

  it("tells the user when nothing is a JPEG or HEIC", async () => {
    await openFiles(new File([ascii("notes")], "notes.txt", { type: "text/plain" }));

    expect(window.alert).toHaveBeenCalledWith("Only JPEG, HEIC and PNG images are supported.");
    expect(document.querySelectorAll(".file-editor")).toHaveLength(0);
  });

  it("accepts a file by its type when the name has no extension, and names it for the format it is saved in", async () => {
    const [card] = await openFiles(heicFile("plain-gps.heic", fixture("plain-gps.heic"), "IMG_0042"));

    expect(formatSummary(card)).toBe("Format: HEIC");
    expect(shownName(card)).toBe("IMG_0042.heic");
    chooseFormat(card, "jpeg");
    expect(shownName(card)).toBe("IMG_0042.jpg");
    chooseFormat(card, "heic");
    expect(shownName(card)).toBe("IMG_0042.heic");
  });

  it("recognises a HEIC by its content, whatever the extension", async () => {
    const [card] = await openFiles(heicFile("plain-gps.heic", fixture("plain-gps.heic"), "disguised.jpg"));

    expect(formatSummary(card)).toBe("Format: HEIC");
    chooseFormat(card, "jpeg");
    expect(shownName(card)).toBe("disguised.jpg");
    chooseFormat(card, "heic");
    expect(shownName(card)).toBe("disguised.heic");
  });
});

describe("saving a HEIC in its own format (metadata only)", () => {
  it("returns the original bytes when nothing was changed", async () => {
    const original = fixture("exiftool-icc.heic");
    const [card] = await openFiles(heicFile("exiftool-icc.heic"));

    const download = await clickDownload(card);

    expect(download.name).toBe("exiftool-icc.heic");
    expect(download.blob.type).toBe("image/heic");
    expect(await bytesOf(download.blob)).toEqual(original);
    expect(exportJobs).toEqual([]);
    expect(status()).toBe("Downloaded exiftool-icc.heic.");
  });

  it("writes an edited Software field and nothing else", async () => {
    const original = fixture("exiftool-icc.heic");
    const before = await heicTags(original);
    const [card] = await openFiles(heicFile("exiftool-icc.heic"));
    expect(textField(card, "Program name").value).toBe("ExifTool fixture 1.0");

    fireEvent.input(textField(card, "Program name"), { target: { value: "My Editor 2.0" } });
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await heicTags(output);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect(after["IFD0:Software"]).toBe("My Editor 2.0");
    expect(carried(after, ["IFD0:Software"])).toEqual(carried(before, ["IFD0:Software"]));
    // The position and altitude are exactly what was in the file (the form shows rounded values).
    expect(after["GPS:GPSAltitude"]).toBe(161.48);
    expect(after["Composite:GPSLatitude"]).toBe(32.8679);
    // The picture was not re-encoded: same coded data, same decoded pixels, same profile.
    expect(imageItems(parseHeic(output))).toEqual(imageItems(parseHeic(original)));
    expect(await pixelsOf(output)).toEqual(await pixelsOf(original));
    expect(after["ICC_Profile:ProfileDescription"]).toBe("Review P3-like");
    expect(after["XMP-xmp:CreatorTool"]).toBe("Fixture Tool 2.0");
    expect(exportJobs).toEqual([]);
  });

  it("writes an edited date and leaves the GPS position, GPS time and everything else alone", async () => {
    const original = fixture("plain-gps.heic");
    const before = await heicTags(original, ["GPSDateStamp", "GPSTimeStamp"]);
    const [card] = await openFiles(heicFile("plain-gps.heic"));

    dateTimeInput(card, "DateTimeOriginal (Exif IFD)").value = "2031-12-25T23:59:58";
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await heicTags(output, ["GPSDateStamp", "GPSTimeStamp"]);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect(after["ExifIFD:DateTimeOriginal"]).toBe("2031:12:25 23:59:58");
    // The only tags that differ are the date and the one ExifTool derives from it.
    expect(after["MWG:DateTimeOriginal"]).toBe("2031:12:25 23:59:58-05:00");
    const unrelated = (tags: RawTags) => withoutKeys(tags, [...DERIVED_FROM_FILE, ...DATE_TAGS]);
    expect(unrelated(after)).toEqual(unrelated(before));
    expect(after["GPS:GPSTimeStamp"]).toBe("15:29:45");
    expect(imageItems(parseHeic(output))).toEqual(imageItems(parseHeic(original)));
  });

  it("opens a picture the encoder padded at its cropped size, and saving metadata leaves picture and crop alone", async () => {
    // 61x47 is coded as 64x48 and trimmed by a clap crop.
    const original = await builtHeic(61, 47);
    const [card] = await openFiles(heicFile("padded.heic", original));
    expect(part(card, ".dimensions-summary").textContent).toBe("Image dimensions: 61 x 47");

    fireEvent.input(textField(card, "Program name"), { target: { value: "My Editor 2.0" } });
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await heicTags(output, ["CleanAperture"]);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect(after["IFD0:Software"]).toBe("My Editor 2.0");
    expect(after["QuickTime:CleanAperture"]).toBe("61 47 -1.5 -0.5");
    expect(parseHeic(output).image).toEqual(parseHeic(original).image);
    expect(imageItems(parseHeic(output))).toEqual(imageItems(parseHeic(original)));
    expect(await pixelsOf(output)).toMatchObject({ width: 61, height: 47 });
    expect(exportJobs).toEqual([]);
  });

  it("applies a device preset to a HEIC", async () => {
    const original = fixture("plain-gps.heic");
    const [card] = await openFiles(heicFile("plain-gps.heic"));

    const preset = part<HTMLSelectElement>(card, 'select[aria-label="Device preset"]');
    preset.value = "iphone-15-pro";
    fireEvent.change(preset);
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await heicTags(output);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect(after["IFD0:Make"]).toBe("Apple");
    expect(after["IFD0:Model"]).toBe("iPhone 15 Pro");
    expect(after["Composite:GPSLatitude"]).toBe(32.8679);
    expect(imageItems(parseHeic(output))).toEqual(imageItems(parseHeic(original)));
  });

  it("clears only the XMP when asked to", async () => {
    const original = fixture("exiftool-icc.heic");
    const before = await heicTags(original);
    expect(before["XMP-xmp:CreatorTool"]).toBe("Fixture Tool 2.0");
    const [card] = await openFiles(heicFile("exiftool-icc.heic"));

    fireEvent.click(button(card, "Clear XMP"));
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await heicTags(output);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect("XMP-xmp:CreatorTool" in after).toBe(false);
    expect(parseHeic(output).xmp).toBeNull();
    expect(carried(after, ["XMP-xmp:CreatorTool"])).toEqual(carried(before, ["XMP-xmp:CreatorTool"]));
    expect(imageItems(parseHeic(output))).toEqual(imageItems(parseHeic(original)));
  });

  it("sanitizes a HEIC: authentic program name, synced dates, no XMP", async () => {
    const original = fixture("grid-xmp.heic");
    const [card] = await openFiles(heicFile("grid-xmp.heic"));
    expect(textField(card, "Program name").value).toBe("Adobe Photoshop 27.8 (Windows)");

    fireEvent.click(button(card, "Sanitize"));
    await waitFor(() => expect(status()).toBe("Sanitized grid-xmp.heic."));
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await heicTags(output);
    expect(after["ExifTool:Validate"]).toBe(OK);
    // ExifTool reads a numeric-looking program name as a number.
    expect(String(after["IFD0:Software"])).toBe(fitSoftwareToField(AUTHENTIC_SOFTWARE.apple, MIN_SOFTWARE_FIELD_COUNT));
    expect(after["IFD0:ModifyDate"]).toBe("2026:07:27 20:18:11"); // = DateTimeOriginal
    expect("XMP-xmp:CreatorTool" in after).toBe(false);
    expect(parseHeic(output).xmp).toBeNull();
    expect(imageItems(parseHeic(output))).toEqual(imageItems(parseHeic(original)));
  });
});

describe("converting HEIC to JPEG", () => {
  it("renames the file, explains what is carried over, and converts", async () => {
    const original = fixture("exiftool-icc.heic");
    const before = await heicTags(original);
    const [card] = await openFiles(heicFile("exiftool-icc.heic"));

    chooseFormat(card, "jpeg");

    expect(shownName(card)).toBe("exiftool-icc.jpg");
    expect(status()).toBe("exiftool-icc.jpg will be saved as JPEG.");
    expect(formatSummary(card)).toBe("Format: JPEG (converted from HEIC)");
    expect(formatNotes(card)).toEqual([
      "Exif, XMP and the colour profile are copied. The Exif orientation is set to upright and its stored size is updated.",
    ]);

    const download = await clickDownload(card);

    expect(download.name).toBe("exiftool-icc.jpg");
    expect(download.blob.type).toBe("image/jpeg");
    const output = await bytesOf(download.blob);
    expect([output[0], output[1]]).toEqual([0xff, 0xd8]);
    const after = await jpegTags(output);
    expect(carried(after)).toEqual(carried(before));
    expect(after["GPS:GPSAltitude"]).toBe(161.48);
    expect(iccChunks(output)).toEqual([[1, 1, P3_PROFILE.length]]);
    expect(text(output)).toContain("Fixture Tool 2.0");

    const { kind, job, quality } = onlyExportJob();
    expect(kind).toBe("jpeg");
    expect(quality).toBe(0.92);
    expect(job).toMatchObject({ width: 64, height: 48 });
    expect(job.label).toBeUndefined();
    // The decoder has already applied any rotation: the pixels are used as they are.
    expect(job.source.kind).toBe("pixels");
    expect(job.orientation).toBeUndefined();
    expect(job.colorConversion).toBeUndefined();
  });

  it("converts the picture the user sees: a rotated HEIC is rotated exactly once", async () => {
    const [card] = await openFiles(heicFile("plain-irot90.heic"));
    chooseFormat(card, "jpeg");
    expect(formatNotes(card)).toContain("The rotation/mirroring stored in the HEIC is applied to the pixels.");

    const output = await bytesOf((await clickDownload(card)).blob);

    const { job } = onlyExportJob();
    expect(job).toMatchObject({ width: 72, height: 96 });
    if (job.source.kind !== "pixels") {
      throw new Error("expected decoded pixels");
    }
    expect(job.source.pixels).toMatchObject({ width: 72, height: 96 });
    expect(job.orientation).toBeUndefined();
    const after = await jpegTags(output);
    expect(after["IFD0:Make"]).toBe("Mock Camera Co");
    // Upright pixels: the file must not ask for another rotation.
    expect([undefined, 1]).toContain(after["IFD0:Orientation"]);
  });

  it("does not apply the Exif orientation of a HEIC (the container's rotation is what counts)", async () => {
    const [card] = await openFiles(heicFile("grid-orient6.heic"));
    chooseFormat(card, "jpeg");

    const output = await bytesOf((await clickDownload(card)).blob);

    const { job } = onlyExportJob();
    expect(job).toMatchObject({ width: 48, height: 32 });
    expect(job.orientation).toBeUndefined();
    // The saved pixels are upright as they stand, so the file says so.
    expect((await jpegTags(output))["IFD0:Orientation"]).toBe(1);
  });

  it("uses a higher JPEG quality when the timestamp label is burned in", async () => {
    const [card] = await openFiles(heicFile("plain-gps.heic"));
    chooseFormat(card, "jpeg");
    enableLabel(card, "1 Test Street", "Springfield");

    await clickDownload(card);

    const { job, quality } = onlyExportJob();
    expect(quality).toBe(0.95);
    expect(job.label).toEqual({
      timestampLine: expect.stringMatching(/^Jun 15, 2024 at 10:30:00\sAM$/),
      addressLines: ["1 Test Street", "Springfield"],
    });
  });

  it("leaves out the XMP that was cleared, and keeps the rest", async () => {
    const [card] = await openFiles(heicFile("exiftool-icc.heic"));
    chooseFormat(card, "jpeg");
    fireEvent.click(button(card, "Clear XMP"));

    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await jpegTags(output);
    expect("XMP-xmp:CreatorTool" in after).toBe(false);
    expect(text(output)).not.toContain("xap/1.0");
    expect(after["ICC_Profile:ProfileDescription"]).toBe("Review P3-like");
    expect(after["IFD0:Make"]).toBe("Mock Camera Co");
  });

  it("refuses to drop transparency silently, and the same file still saves as HEIC", async () => {
    const original = fixture("grid-alpha.heic");
    const [card] = await openFiles(heicFile("grid-alpha.heic"));

    chooseFormat(card, "jpeg");

    expect(formatSummary(card)).toBe("Format: JPEG (converted from HEIC) – cannot be saved this way");
    expect(formatNotes(card)[0]).toBe(
      "Cannot save: The image has a transparency (alpha) channel, which cannot be kept when re-encoding.",
    );
    expect(part<HTMLDetailsElement>(card, ".format-panel").open).toBe(true);
    expect(await clickDownloadExpectingFailure(card)).toBe(
      "Could not save grid-alpha.jpg. This photo cannot be saved as JPEG: The image has a transparency (alpha) channel, which cannot be kept when re-encoding.",
    );
    expect(exportJobs).toEqual([]);

    chooseFormat(card, "heic");
    expect(formatSummary(card)).toBe("Format: HEIC");
    expect(await bytesOf((await clickDownload(card)).blob)).toEqual(original);
  });

  it("does not offer to re-encode a HEIC with transparency as HEIC either", async () => {
    const [card] = await openFiles(heicFile("grid-alpha.heic"));
    setWidth(card, 32);

    expect(formatSummary(card)).toBe("Format: HEIC – cannot be saved this way");
    expect(await clickDownloadExpectingFailure(card)).toMatch(/transparency/);
  });

  it("keeps the original untouched and says what to do when the codec cannot be loaded", async () => {
    const [card] = await openFiles(heicFile("plain-gps.heic"));
    setHeicCodecForTesting({
      decode: async () => {
        throw new ImageFormatError(
          "codec-unavailable",
          "The HEIC codec could not be loaded. Connect to the internet once so it can be downloaded and cached for offline use.",
        );
      },
      encode: async () => {
        throw new Error("not reached");
      },
    } satisfies HeicCodec);
    chooseFormat(card, "jpeg");

    expect(await clickDownloadExpectingFailure(card)).toBe(
      "Could not save plain-gps.jpg. The HEIC codec could not be loaded. Connect to the internet once so it can be downloaded and cached for offline use.",
    );

    // Saving in the original format needs no codec at all.
    chooseFormat(card, "heic");
    expect(await bytesOf((await clickDownload(card)).blob)).toEqual(fixture("plain-gps.heic"));
  });
});

describe("converting JPEG to HEIC", () => {
  it("renames the file, explains the encoder, and writes a real HEIC with the metadata", async () => {
    const source = metadataJpeg({ orientation: 6 });
    const before = await jpegTags(source);
    const [card] = await openFiles(jpegFile("holiday.jpg", source));

    chooseFormat(card, "heic");

    expect(shownName(card)).toBe("holiday.heic");
    expect(formatSummary(card)).toBe("Format: HEIC (converted from JPEG)");
    expect(formatNotes(card)).toEqual([
      "HEIC output is produced by a built-in encoder with a fixed, medium quality (there is no quality setting).",
      "Exif, XMP and the colour profile are copied. The Exif orientation is set to upright and its stored size is updated.",
    ]);

    const download = await clickDownload(card);

    expect(download.name).toBe("holiday.heic");
    expect(download.blob.type).toBe("image/heic");
    const output = await bytesOf(download.blob);
    const after = await heicTags(output, ["CleanAperture"]);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect(carried(after)).toEqual(carried(before));
    // 80x60 stored with orientation 6 is shown as 60x80. The encoder codes a 64x80 picture and
    // the file trims it back with a crop that ExifTool reads as width, height and the two offsets.
    expect(after["QuickTime:CleanAperture"]).toBe("60 80 -2 0");
    expect(after["IFD0:Orientation"]).toBe(1);
    expect(after["ExifIFD:ExifImageWidth"]).toBe(60);
    expect(after["ExifIFD:ExifImageHeight"]).toBe(80);
    expect(await pixelsOf(output)).toMatchObject({ width: 60, height: 80 });

    const { kind, job } = onlyExportJob();
    expect(kind).toBe("pixels");
    expect(job).toMatchObject({ width: 60, height: 80, orientation: 6 });
    expect(job.source.kind).toBe("encoded");
    // The profile is written to the HEIC, so the pixels must not be converted to sRGB on the way.
    expect(job.colorConversion).toBe("none");
  });

  it("lists what a JPEG has that a HEIC will not get, and still converts", async () => {
    const photoshop = rawSegment(0xed, ascii("Photoshop 3.0\0 resource data"));
    const comment = rawSegment(0xfe, ascii("shot on a rainy day"));
    const [card] = await openFiles(jpegFile("holiday.jpg", metadataJpeg({ extra: [photoshop, comment] })));

    chooseFormat(card, "heic");

    const dropped = formatNotes(card).find((note) => note.startsWith("Not carried over: "));
    expect(dropped).toBe("Not carried over: IPTC/Photoshop data; JPEG comment.");
    const output = await bytesOf((await clickDownload(card)).blob);
    expect((await heicTags(output))["ExifTool:Validate"]).toBe(OK);
  });

  it("converts back and forth without touching the original", async () => {
    const source = metadataJpeg();
    const [card] = await openFiles(jpegFile("holiday.jpg", source));

    chooseFormat(card, "heic");
    chooseFormat(card, "jpeg");

    expect(shownName(card)).toBe("holiday.jpg");
    expect(formatSummary(card)).toBe("Format: JPEG");
    // A plain JPEG save is still the unchanged file apart from the Exif block.
    const output = await bytesOf((await clickDownload(card)).blob);
    expect(exportJobs).toEqual([]);
    expect(aroundExif(output)).toEqual(aroundExif(source));
  });
});

describe("resizing and the timestamp label on HEIC", () => {
  it("re-encodes a HEIC at the requested size with the label, keeping the metadata", async () => {
    const original = await builtHeic(64, 48);
    const before = await heicTags(original);
    const [card] = await openFiles(heicFile("built.heic", original));

    setWidth(card, 32);
    enableLabel(card, "1 Test Street");
    expect(formatNotes(card)).toEqual([
      "HEIC output is produced by a built-in encoder with a fixed, medium quality (there is no quality setting).",
    ]);
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await heicTags(output, ["ImageSize"]);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect(after["Composite:ImageSize"]).toBe("32 24"); // a multiple of 8: no crop is needed
    expect(after["ExifIFD:ExifImageWidth"]).toBe(32);
    expect(after["ExifIFD:ExifImageHeight"]).toBe(24);
    expect(carried(after)).toEqual(carried(before));
    expect(await pixelsOf(output)).toMatchObject({ width: 32, height: 24 });

    const { kind, job } = onlyExportJob();
    expect(kind).toBe("pixels");
    expect(job).toMatchObject({ width: 32, height: 24 });
    expect(job.source.kind).toBe("pixels");
    expect(job.label?.addressLines).toEqual(["1 Test Street"]);
    expect(job.label?.timestampLine).toMatch(/^Mar 20, 2026 at 4:43:17\sAM$/);
  });

  it("writes a size that is not a multiple of 8 exactly, trimming the encoder's padding with a crop", async () => {
    const original = await builtHeic(64, 48);
    const [card] = await openFiles(heicFile("built.heic", original));

    setWidth(card, 45); // keeps the proportions: 45 x 34 (33.75 rounded)
    const output = await bytesOf((await clickDownload(card)).blob);

    const after = await heicTags(output, ["CleanAperture"]);
    expect(after["ExifTool:Validate"]).toBe(OK);
    expect(after["QuickTime:CleanAperture"]).toMatch(/^45 34 /);
    expect(after["ExifIFD:ExifImageWidth"]).toBe(45);
    expect(after["ExifIFD:ExifImageHeight"]).toBe(34);
    expect(parseHeic(output).image).toMatchObject({ displayWidth: 45, displayHeight: 34, width: 48, height: 40 });
    expect(await pixelsOf(output)).toMatchObject({ width: 45, height: 34 });
    expect(onlyExportJob().job).toMatchObject({ width: 45, height: 34 });
  });

  it("says what a re-encode involves for a HEIC that is only being resized", async () => {
    const [card] = await openFiles(heicFile("plain-gps.heic"));

    setWidth(card, 48);

    expect(formatSummary(card)).toBe("Format: HEIC");
    expect(formatNotes(card)).toEqual([
      "HEIC output is produced by a built-in encoder with a fixed, medium quality (there is no quality setting).",
    ]);
  });

  it("never re-encodes when nothing that changes pixels is set", async () => {
    const [card] = await openFiles(heicFile("plain-gps.heic"));
    setWidth(card, 48);
    setWidth(card, 96); // back to the original size

    await clickDownload(card);

    expect(exportJobs).toEqual([]);
  });
});

describe("Download All", () => {
  it("builds a ZIP whose names and contents match each photo's chosen format", async () => {
    const plainHeic = fixture("grid-xmp.heic");
    const [toHeic, toJpeg, keptHeic, keptJpeg] = await openFiles(
      jpegFile("a.jpg", metadataJpeg()),
      heicFile("b.heic", fixture("exiftool-icc.heic")),
      heicFile("c.heic", plainHeic),
      jpegFile("d.jpeg", metadataJpeg()),
    );
    chooseFormat(toHeic, "heic");
    chooseFormat(toJpeg, "jpeg");
    expect([toHeic, toJpeg, keptHeic, keptJpeg].map(shownName)).toEqual(["a.heic", "b.jpg", "c.heic", "d.jpeg"]);

    fireEvent.click(document.getElementById("downloadAllButton")!);
    await waitFor(() => expect(downloads).toHaveLength(1), { timeout: 60_000 });

    expect(downloads[0].name).toBe("exif-edits.zip");
    expect(downloads[0].blob.type).toBe("application/zip");
    const entries = readZip(await bytesOf(downloads[0].blob));
    expect(entries.map((entry) => entry.name)).toEqual(["a.heic", "b.jpg", "c.heic", "d.jpeg"]);
    const kind = (data: Uint8Array) =>
      data[0] === 0xff && data[1] === 0xd8 ? "jpeg" : text(data.subarray(4, 8)) === "ftyp" ? "heic" : "other";
    expect(entries.map((entry) => kind(entry.data))).toEqual(["heic", "jpeg", "heic", "jpeg"]);
    // The HEIC that was not touched is stored exactly as it came.
    expect(entries[2].data).toEqual(plainHeic);
    // The converted ones are real files with their metadata.
    expect((await heicTags(entries[0].data))["ExifTool:Validate"]).toBe(OK);
    expect((await heicTags(entries[0].data))["IFD0:Model"]).toBe("iPhone 17 Pro Max");
    expect((await jpegTags(entries[1].data))["GPS:GPSAltitude"]).toBe(161.48);
    expect(status()).toBe("Downloaded 4 file(s) as ZIP.");
  });

  it("gives photos that end up with the same name different names", async () => {
    const [jpeg, heic] = await openFiles(
      jpegFile("IMG_1.jpg", metadataJpeg()),
      heicFile("IMG_1.heic", fixture("plain-gps.heic")),
    );
    chooseFormat(heic, "jpeg");
    expect([shownName(jpeg), shownName(heic)]).toEqual(["IMG_1.jpg", "IMG_1.jpg"]);

    fireEvent.click(document.getElementById("downloadAllButton")!);
    await waitFor(() => expect(downloads).toHaveLength(1), { timeout: 60_000 });

    expect(readZip(await bytesOf(downloads[0].blob)).map((entry) => entry.name)).toEqual(["IMG_1.jpg", "IMG_1 (2).jpg"]);
  });

  it("makes no ZIP at all, and says which photo is the problem, when one cannot be saved", async () => {
    const [fine, blocked] = await openFiles(heicFile("plain-gps.heic"), heicFile("grid-alpha.heic"));
    chooseFormat(blocked, "jpeg");
    expect(shownName(fine)).toBe("plain-gps.heic");

    fireEvent.click(document.getElementById("downloadAllButton")!);
    await waitFor(() => expect(status()).toMatch(/Nothing was downloaded\.$/), { timeout: 30_000 });

    expect(status()).toBe(
      "Could not save grid-alpha.jpg. This photo cannot be saved as JPEG: The image has a transparency (alpha) channel, which cannot be kept when re-encoding. Nothing was downloaded.",
    );
    expect(downloads).toEqual([]);
  });

  it("still works for a session of JPEGs only", async () => {
    await openFiles(jpegFile("one.jpg", metadataJpeg()), jpegFile("two.jpg", metadataJpeg()));

    fireEvent.click(document.getElementById("downloadAllButton")!);
    await waitFor(() => expect(downloads).toHaveLength(1), { timeout: 30_000 });

    const entries = readZip(await bytesOf(downloads[0].blob));
    expect(entries.map((entry) => entry.name)).toEqual(["one.jpg", "two.jpg"]);
    entries.forEach((entry) => expect([entry.data[0], entry.data[1]]).toEqual([0xff, 0xd8]));
    expect(exportJobs).toEqual([]);
  });
});

describe("sharing (iOS)", () => {
  function pretendToBeAnIPhone() {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" });
    const share = jest.fn().mockResolvedValue(undefined);
    const canShare = jest.fn(() => true);
    Object.defineProperty(navigator, "share", { configurable: true, value: share });
    Object.defineProperty(navigator, "canShare", { configurable: true, value: canShare });
    return { share, canShare };
  }

  it("shares the converted file with its new name and type", async () => {
    const { share, canShare } = pretendToBeAnIPhone();
    const [card] = await openFiles(heicFile("exiftool-icc.heic"));
    chooseFormat(card, "jpeg");

    fireEvent.click(button(card, "Download"));
    await waitFor(() => expect(share).toHaveBeenCalled(), { timeout: 30_000 });

    const offered = (canShare.mock.calls[0] as unknown as [{ files: File[] }])[0].files[0];
    expect([offered.name, offered.type]).toEqual(["exiftool-icc.jpg", "image/jpeg"]);
    const { files, title } = share.mock.calls[0][0] as { files: File[]; title: string };
    expect(title).toBe("exiftool-icc.jpg");
    expect([files[0].name, files[0].type]).toEqual(["exiftool-icc.jpg", "image/jpeg"]);
    expect((await jpegTags(await bytesOf(files[0])))["IFD0:Make"]).toBe("Mock Camera Co");
    expect(downloads).toEqual([]);
  });

  it("shares an untouched HEIC as image/heic", async () => {
    const { share } = pretendToBeAnIPhone();
    const [card] = await openFiles(heicFile("plain-gps.heic"));

    fireEvent.click(button(card, "Download"));
    await waitFor(() => expect(share).toHaveBeenCalled(), { timeout: 30_000 });

    const { files } = share.mock.calls[0][0] as { files: File[] };
    expect([files[0].name, files[0].type]).toEqual(["plain-gps.heic", "image/heic"]);
    expect(await bytesOf(files[0])).toEqual(fixture("plain-gps.heic"));
  });

  it("says why when the photo cannot be shared", async () => {
    const { share } = pretendToBeAnIPhone();
    const [card] = await openFiles(heicFile("grid-alpha.heic"));
    chooseFormat(card, "jpeg");

    fireEvent.click(button(card, "Download"));
    await waitFor(() => expect(status()).toMatch(/^Share failed\./), { timeout: 30_000 });

    expect(status()).toBe(
      "Share failed. This photo cannot be saved as JPEG: The image has a transparency (alpha) channel, which cannot be kept when re-encoding.",
    );
    expect(share).not.toHaveBeenCalled();
  });
});

describe("renaming", () => {
  it("keeps the chosen name and moves its extension with the format", async () => {
    const [card] = await openFiles(heicFile("plain-gps.heic"));

    fireEvent.click(part(card, 'button[aria-label="Edit filename"]'));
    const input = part<HTMLInputElement>(card, 'input[aria-label="Filename for download"]');
    fireEvent.input(input, { target: { value: "holiday" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(shownName(card)).toBe("holiday.heic");

    chooseFormat(card, "jpeg");
    expect(shownName(card)).toBe("holiday.jpg");
    expect((await clickDownload(card)).name).toBe("holiday.jpg");
  });

  it("leaves an extension the user typed themselves alone", async () => {
    const [card] = await openFiles(heicFile("plain-gps.heic"));

    fireEvent.click(part(card, 'button[aria-label="Edit filename"]'));
    const input = part<HTMLInputElement>(card, 'input[aria-label="Filename for download"]');
    fireEvent.input(input, { target: { value: "holiday.photo" } });
    fireEvent.keyDown(input, { key: "Enter" });
    chooseFormat(card, "jpeg");

    expect(shownName(card)).toBe("holiday.photo");
  });
});

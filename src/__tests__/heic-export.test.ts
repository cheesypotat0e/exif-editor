/** @jest-environment node */
/**
 * Export pathways for HEIC: metadata-only edits, re-encodes and conversions in
 * both directions, using the real HEIC codec and validated by independent
 * tools (ExifTool for metadata and structure, ImageMagick/FFmpeg for pixels).
 *
 * Node has no canvas, so the render step (resize/orient/label/JPEG encode,
 * which render.test.ts covers on its own and the real-browser run covers end
 * to end) is replaced by a small resampler; JPEG encoding is done by ImageMagick.
 */
import * as fs from "fs";
import * as path from "path";
import { encodeHevc } from "../codecs/heicCodec";
import {
  exportHeicMetadataOnly,
  exportReencoded,
  planExport,
  type ExportDeps,
  type HeicExportSource,
  type JpegExportSource,
} from "../export";
import {
  buildHeic,
  extractEncodedImage,
  getHeicExifTiff,
  makeExifItemPayload,
  parseHeic,
  readItemData,
  type HeicDocument,
} from "../formats/heic";
import { scanJpegStructure } from "../formats/jpeg";
import { createMetadataCarrier, getJpegIccProfile } from "../formats/metadata";
import { ImageFormatError } from "../formats/types";
import type { RenderJob } from "../render/pipeline";
import {
  buildJpeg,
  buildTiff,
  completeExifSpec,
  concatBytes,
  jpegExifSegment,
  jpegIccSegment,
  jpegXmpSegment,
  listJpegSegments,
  parseTiff,
  sampleExifSpec,
} from "./support/builders";
import { closeExiftool, readTags } from "./support/exiftool";
import { buildSpecHeic, fakeHvcC, ispe } from "./support/heicBuilder";
import { createNodeCodec, loadElheif, loadLibheif } from "./support/nodeCodec";
import { BLUE, GREEN, quadrantImage, RED, resample, toRgb, YELLOW } from "./support/pixels";
import {
  closeTo,
  HAS_MAGICK,
  magickDecode,
  magickEncodeJpeg,
  pixelAt,
  psnr,
  testWithMagick,
  type Rgb,
} from "./support/tools";
import { decodeHeic } from "../codecs/heicCodec";

const FIXTURES = path.join(__dirname, "fixtures", "heic");
const load = (name: string) => new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));
const ascii = (text: string) => new TextEncoder().encode(text);
const text = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);

const OK = "0 0 0"; // ExifTool -validate -n: no warnings, minor errors or errors

afterAll(closeExiftool);

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function expectQuadrants(image: Rgb, expected: Array<[number, number, number]>, tolerance = 14) {
  const { width, height } = image;
  const found = [
    pixelAt(image, Math.floor(width / 4), Math.floor(height / 4)),
    pixelAt(image, Math.floor((3 * width) / 4), Math.floor(height / 4)),
    pixelAt(image, Math.floor(width / 4), Math.floor((3 * height) / 4)),
    pixelAt(image, Math.floor((3 * width) / 4), Math.floor((3 * height) / 4)),
  ];
  found.forEach((colour, index) => {
    if (!closeTo(colour, expected[index], tolerance)) {
      throw new Error(`Quadrant ${index} is ${colour} but expected about ${expected[index]}`);
    }
  });
}

const renderCalls: RenderJob[] = [];

const fakeRenderPixels: ExportDeps["renderPixels"] = async (job) => {
  renderCalls.push(job);
  const width = job.width ?? 1;
  const height = job.height ?? 1;
  // A JPEG source would be decoded by the browser; here its pixels are a known quadrant image
  // (already upright, as the pipeline would have made them).
  const upright = job.source.kind === "pixels" ? job.source.pixels : quadrantImage(width, height);
  return resample(upright, width, height);
};

/** Chrome's canvas encoder writes its own sRGB profile right after the JFIF segment; so does this stand-in. */
const ENCODER_PROFILE_DESCRIPTION = "Encoder sRGB..";
function encoderProfile() {
  const copy = Buffer.from(P3_PROFILE);
  copy.write(ENCODER_PROFILE_DESCRIPTION, copy.indexOf("Review P3-like"), "latin1");
  return new Uint8Array(copy);
}

const fakeRenderJpeg: ExportDeps["renderJpeg"] = async (job, quality) => {
  const pixels = await fakeRenderPixels(job);
  const jpeg = magickEncodeJpeg(toRgb(pixels), Math.round(quality * 100));
  const jfif = listJpegSegments(jpeg)[0];
  const withProfile = concatBytes(jpeg.subarray(0, jfif.end), jpegIccSegment(encoderProfile()), jpeg.subarray(jfif.end));
  return new Blob([withProfile as BlobPart], { type: "image/jpeg" });
};

const deps: Partial<ExportDeps> = {
  codec: createNodeCodec(),
  renderPixels: fakeRenderPixels,
  renderJpeg: fakeRenderJpeg,
};

beforeEach(() => {
  renderCalls.length = 0;
});

function heicSource(bytes: Uint8Array): HeicExportSource {
  const doc = parseHeic(bytes);
  const tiff = getHeicExifTiff(doc);
  const carrier = createMetadataCarrier({ tiff, xmp: doc.xmp?.packet });
  return { format: "heic", bytes, doc, carrier: carrier.buffer, pristineTiff: tiff ? tiff.slice() : null };
}

const XMP_WITH_ORIENTATION = `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/"
 xmp:CreatorTool="Orientation Test 1.0" tiff:Orientation="6"/></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>`;

const P3_PROFILE = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "p3like.icc")));

/** A decodable HEIC (real HEVC data) carrying rich metadata, built from scratch. */
async function richHeic(options: { orientation?: number; width?: number; height?: number; icc?: boolean; xmp?: boolean } = {}) {
  const width = options.width ?? 48;
  const height = options.height ?? 64;
  const encoded = encodeHevc(await loadElheif(), quadrantImage(width, height));
  const tiff = buildTiff(completeExifSpec({ orientation: options.orientation ?? 6, width, height }));
  return buildHeic({
    ...encoded,
    icc: options.icc === false ? undefined : P3_PROFILE,
    exifPayload: makeExifItemPayload(tiff),
    xmpPacket: options.xmp === false ? undefined : ascii(XMP_WITH_ORIENTATION),
  });
}

/** TIFF block with different values, standing in for what the editor writes back. */
function editedTiff() {
  const spec = sampleExifSpec({ software: "Edited By Test 1.0" });
  spec.exif!.find((entry) => entry.tag === 0x9003)!.value = "2031:12:25 23:59:58";
  spec.gps = [
    { tag: 0x0001, type: "ascii", value: "S" },
    { tag: 0x0002, type: "rational", value: [10, 1, 30, 1, 0, 1] },
    { tag: 0x0003, type: "ascii", value: "E" },
    { tag: 0x0004, type: "rational", value: [20, 1, 15, 1, 0, 1] },
  ];
  return buildTiff(spec);
}

function imageItemBytes(doc: HeicDocument) {
  return [...doc.items.values()]
    .filter((item) => ["hvc1", "grid"].includes(item.type) || doc.iref?.refs.some((ref) => ref.from === item.id && ["auxl", "thmb"].includes(ref.type)))
    .map((item) => [item.id, text(readItemData(doc, item.id))] as const);
}

async function pixelsOf(bytes: Uint8Array) {
  return decodeHeic(await loadLibheif(), bytes);
}

// ---------------------------------------------------------------------------
// planExport
// ---------------------------------------------------------------------------

describe("planExport", () => {
  const size = { width: 100, height: 80 };

  it("a plain JPEG save changes nothing and needs no explanation", () => {
    expect(planExport({ source: "jpeg", output: "jpeg", changesPixels: false, size })).toEqual({
      mode: "metadata",
      blockers: [],
      dropped: [],
      notes: [],
    });
  });

  it("a metadata-only HEIC save says the image data is untouched", () => {
    const plan = planExport({ source: "heic", output: "heic", changesPixels: false, size, heic: parseHeic(load("grid-xmp.heic")).image });
    expect(plan.mode).toBe("metadata");
    expect(plan.blockers).toEqual([]);
    expect(plan.notes.join(" ")).toMatch(/image data is copied unchanged/);
  });

  it("any resize/label or format change is a re-encode", () => {
    const heic = parseHeic(load("plain-gps.heic")).image;
    expect(planExport({ source: "heic", output: "heic", changesPixels: true, size, heic }).mode).toBe("reencode");
    expect(planExport({ source: "heic", output: "jpeg", changesPixels: false, size, heic }).mode).toBe("reencode");
    expect(planExport({ source: "jpeg", output: "heic", changesPixels: false, size }).mode).toBe("reencode");
  });

  it("HEIC output always discloses the fixed encoder quality", () => {
    const plan = planExport({ source: "jpeg", output: "heic", changesPixels: false, size });
    expect(plan.notes.join(" ")).toMatch(/fixed, medium quality/);
    expect(planExport({ source: "heic", output: "jpeg", changesPixels: false, size, heic: parseHeic(load("plain-gps.heic")).image }).notes.join(" ")).not.toMatch(/fixed/);
  });

  it("says a stored crop is applied when the picture is re-encoded, and says nothing when it is kept", async () => {
    // 61x47 is coded as 64x48 and trimmed by a crop.
    const heic = parseHeic(await richHeic({ width: 61, height: 47 })).image;
    expect(heic.crop).toEqual({ left: 0, top: 0, width: 61, height: 47 });

    const reencode = planExport({ source: "heic", output: "jpeg", changesPixels: false, size: { width: 61, height: 47 }, heic });
    expect(reencode.notes).toContain("The crop stored in the HEIC is applied to the pixels.");
    const kept = planExport({ source: "heic", output: "heic", changesPixels: false, size: { width: 61, height: 47 }, heic });
    expect(kept.notes.join(" ")).not.toMatch(/crop/);
  });

  it("blocks re-encoding an image with an alpha channel but still allows metadata-only edits", () => {
    const heic = parseHeic(load("grid-alpha.heic")).image;
    const reencode = planExport({ source: "heic", output: "jpeg", changesPixels: false, size, heic });
    expect(reencode.blockers.join(" ")).toMatch(/alpha/);
    const metadataOnly = planExport({ source: "heic", output: "heic", changesPixels: false, size, heic });
    expect(metadataOnly.blockers).toEqual([]);
    expect(reencode.dropped).not.toContain("alpha channel");
  });

  it("blocks 10-bit and HDR images instead of flattening them", () => {
    const tenBit = parseHeic(buildSpecHeic({
      items: [{ id: 1, type: "hvc1", data: new Uint8Array(8) }],
      primaryId: 1,
      properties: [{ type: "hvcC", payload: fakeHvcC(10) }, ispe(16, 16)],
      associations: { 1: [[1, true], [2, false]] },
    })).image;
    expect(tenBit.bitDepth).toBe(10);
    expect(planExport({ source: "heic", output: "heic", changesPixels: true, size, heic: tenBit }).blockers.join(" ")).toMatch(/10-bit/);

    const hdr = parseHeic(buildSpecHeic({
      items: [{ id: 1, type: "hvc1", data: new Uint8Array(8) }],
      primaryId: 1,
      properties: [
        { type: "hvcC", payload: fakeHvcC(8) },
        ispe(16, 16),
        { type: "colr", payload: new Uint8Array([...ascii("nclx"), 0, 9, 0, 16, 0, 9, 0x80]) },
      ],
      associations: { 1: [[1, true], [2, false], [3, false]] },
    })).image;
    expect(hdr.colour).toMatchObject({ kind: "nclx", primaries: 9, transfer: 16 });
    expect(planExport({ source: "heic", output: "jpeg", changesPixels: false, size, heic: hdr }).blockers.join(" ")).toMatch(/colour space/);
  });

  it("accepts sRGB-like nclx and profile-tagged images", () => {
    expect(planExport({ source: "heic", output: "jpeg", changesPixels: false, size, heic: parseHeic(load("exiftool-icc.heic")).image }).blockers).toEqual([]);
    // The raw encoder output carries an alpha auxiliary image; the file the app writes does not.
    const rewrapped = buildHeic(extractEncodedImage(load("encoder-elheif.heic")));
    expect(parseHeic(load("encoder-elheif.heic")).image.hasAlpha).toBe(true);
    expect(planExport({ source: "heic", output: "jpeg", changesPixels: false, size, heic: parseHeic(rewrapped).image }).blockers).toEqual([]);
  });

  it("blocks sizes that would exhaust memory", () => {
    const plan = planExport({ source: "jpeg", output: "heic", changesPixels: true, size: { width: 20000, height: 20000 } });
    expect(plan.blockers.join(" ")).toMatch(/too large/);
  });

  it("lists what a JPEG conversion leaves behind, and what a HEIC re-encode leaves behind", () => {
    const jpegPlan = planExport({
      source: "jpeg",
      output: "heic",
      changesPixels: false,
      size,
      jpegUnsupported: ["JPEG comment", "multi-picture (MPF) data"],
    });
    expect(jpegPlan.dropped).toEqual(["JPEG comment", "multi-picture (MPF) data"]);
    // Staying in JPEG keeps the existing behaviour and does not start listing things.
    expect(
      planExport({ source: "jpeg", output: "jpeg", changesPixels: true, size, jpegUnsupported: ["JPEG comment"] }).dropped,
    ).toEqual([]);

    const gainMap = parseHeic(buildSpecHeic({
      items: [
        { id: 1, type: "hvc1", data: new Uint8Array(8) },
        { id: 2, type: "hvc1", hidden: true, data: new Uint8Array(8) },
        { id: 3, type: "hvc1", hidden: true, data: new Uint8Array(8) },
        { id: 4, type: "mime", contentType: "application/octet-stream", hidden: true, data: new Uint8Array(8) },
      ],
      primaryId: 1,
      refs: [{ type: "auxl", from: 2, to: [1] }, { type: "thmb", from: 3, to: [1] }],
      properties: [
        { type: "hvcC", payload: fakeHvcC(8) },
        ispe(16, 16),
        { type: "auxC", full: true, payload: ascii("urn:com:apple:photo:2020:aux:hdrgainmap\0") },
        { type: "clli", payload: new Uint8Array(4) },
      ],
      associations: { 1: [[1, true], [2, false], [4, false]], 2: [[1, true], [2, false], [3, true]], 3: [[1, true], [2, false]] },
    })).image;
    const plan = planExport({ source: "heic", output: "heic", changesPixels: true, size, heic: gainMap });
    expect(plan.dropped).toEqual(
      expect.arrayContaining(["HDR gain map", "embedded thumbnail", "data of type application/octet-stream", "image property 'clli'"]),
    );
  });
});

// ---------------------------------------------------------------------------
// Metadata-only HEIC edits
// ---------------------------------------------------------------------------

describe.each(["plain-gps.heic", "grid-xmp.heic", "exiftool-icc.heic"])("metadata-only export of %s", (name) => {
  it("returns the original bytes when nothing was edited", () => {
    const source = heicSource(load(name));
    const out = exportHeicMetadataOnly(source, false);
    expect(out).toBe(source.bytes);
  });

  it("writes edited Exif that ExifTool reads back, without touching a single image byte", async () => {
    const original = load(name);
    const source = heicSource(original);
    const tiff = editedTiff();
    source.carrier = createMetadataCarrier({ tiff, xmp: source.doc.xmp?.packet }).buffer;
    const out = exportHeicMetadataOnly(source, false);
    expect(out).not.toBe(original);
    expect(original).toEqual(load(name)); // the input is never modified

    const tags = await readTags(out, ".heic", ["Software", "DateTimeOriginal", "GPSLatitude", "GPSLongitude", "CreatorTool", "ProfileDescription"]);
    expect(tags["ExifTool:Validate"]).toBe(OK);
    expect(tags["IFD0:Software"]).toBe("Edited By Test 1.0");
    expect(tags["ExifIFD:DateTimeOriginal"]).toBe("2031:12:25 23:59:58");
    expect(tags["Composite:GPSLatitude"]).toBeCloseTo(-10.5, 6);
    expect(tags["Composite:GPSLongitude"]).toBeCloseTo(20.25, 6);

    // XMP and the colour profile are exactly what they were.
    const before = await readTags(original, ".heic", ["CreatorTool", "ProfileDescription"]);
    expect(tags["XMP-xmp:CreatorTool"]).toBe(before["XMP-xmp:CreatorTool"]);
    expect(tags["ICC_Profile:ProfileDescription"]).toBe(before["ICC_Profile:ProfileDescription"]);

    // Image data: every image item byte-identical, and the decoded pixels too.
    const after = parseHeic(out);
    expect(imageItemBytes(after)).toEqual(imageItemBytes(source.doc));
    expect(after.image).toMatchObject({
      width: source.doc.image.width,
      height: source.doc.image.height,
      rotation: source.doc.image.rotation,
      colour: source.doc.image.colour,
    });
    expect((await pixelsOf(out)).data).toEqual((await pixelsOf(original)).data);
  });

  it("removes XMP and nothing else when asked", async () => {
    const original = load(name);
    const source = heicSource(original);
    const out = exportHeicMetadataOnly(source, true);
    if (!source.doc.xmp) {
      expect(out).toBe(source.bytes); // nothing to remove: nothing changes
      return;
    }
    const tags = await readTags(out, ".heic", ["CreatorTool", "Software", "DateTimeOriginal"]);
    expect(tags["ExifTool:Validate"]).toBe(OK);
    expect(Object.keys(tags).filter((key) => key.startsWith("XMP"))).toEqual([]);
    const before = await readTags(original, ".heic", ["Software", "DateTimeOriginal"]);
    expect(tags["IFD0:Software"]).toBe(before["IFD0:Software"]);
    expect(tags["ExifIFD:DateTimeOriginal"]).toBe(before["ExifIFD:DateTimeOriginal"]);
    expect(parseHeic(out).xmp).toBeNull();
    expect(imageItemBytes(parseHeic(out))).toEqual(imageItemBytes(source.doc));
  });
});

describe("metadata-only export with other structures", () => {
  it("keeps the rotation stored in the file (irot) and Exif orientation as they were", async () => {
    const original = load("plain-irot90.heic");
    const source = heicSource(original);
    source.carrier = createMetadataCarrier({ tiff: editedTiff(), xmp: source.doc.xmp?.packet }).buffer;
    const out = exportHeicMetadataOnly(source, false);
    const tags = await readTags(out, ".heic", ["Rotation", "Orientation"]);
    expect(tags["ExifTool:Validate"]).toBe(OK);
    expect(tags["QuickTime:Rotation"]).toBe(1); // irot, unchanged
    expect(parseHeic(out).image).toMatchObject({ rotation: 90, displayWidth: 72, displayHeight: 96 });
    expect((await pixelsOf(out)).data).toEqual((await pixelsOf(original)).data);
  });

  it("is applied to a file without Exif only as a no-op", () => {
    const source = heicSource(load("encoder-elheif.heic"));
    expect(exportHeicMetadataOnly(source, false)).toBe(source.bytes);
    expect(exportHeicMetadataOnly(source, true)).toBe(source.bytes);
  });

  it("refuses to run when the editor lost the Exif block the file has", () => {
    const source = heicSource(load("plain-gps.heic"));
    source.carrier = createMetadataCarrier({}).buffer;
    expect(() => exportHeicMetadataOnly(source, false)).toThrow(ImageFormatError);
  });
});

// ---------------------------------------------------------------------------
// Re-encodes and conversions
// ---------------------------------------------------------------------------

describe("HEIC re-encode (resize)", () => {
  it("writes a new, valid HEIC of the requested size with all metadata carried over", async () => {
    const bytes = await richHeic({ orientation: 6, width: 48, height: 64 });
    const source = heicSource(bytes);
    const blob = await exportReencoded({ source, output: "heic", size: { width: 24, height: 32 }, xmpRemoved: false }, deps);
    expect(blob.type).toBe("image/heic");
    const out = new Uint8Array(await blob.arrayBuffer());

    const doc = parseHeic(out);
    expect(doc.image).toMatchObject({ width: 24, height: 32, rotation: 0, hasAlpha: false, primaryType: "hvc1" });
    expect(doc.image.droppedOnReencode).toEqual([]);

    const tags = await readTags(out, ".heic", ["Make", "Software", "Orientation", "ExifImageWidth", "ExifImageHeight", "DateTimeOriginal", "GPSLatitude", "GPSLongitude", "CreatorTool", "ProfileDescription"]);
    expect(tags["ExifTool:Validate"]).toBe(OK);
    expect(tags["IFD0:Make"]).toBe("Apple");
    expect(tags["IFD0:Software"]).toBe("Adobe Photoshop 27.0 (Macintosh)");
    expect(tags["IFD0:Orientation"]).toBe(1); // pixels are upright now
    expect(tags["ExifIFD:ExifImageWidth"]).toBe(24);
    expect(tags["ExifIFD:ExifImageHeight"]).toBe(32);
    expect(tags["ExifIFD:DateTimeOriginal"]).toBe("2026:03:20 04:43:17");
    expect(tags["Composite:GPSLatitude"]).toBeCloseTo(32 + 52 / 60 + 4.36 / 3600, 6);
    expect(tags["Composite:GPSLongitude"]).toBeCloseTo(-(96 + 37 / 60 + 6.96 / 3600), 6);
    expect(tags["XMP-xmp:CreatorTool"]).toBe("Orientation Test 1.0");
    expect(tags["XMP-tiff:Orientation"]).toBe(1); // reset, so it cannot rotate the image a second time
    expect(tags["ICC_Profile:ProfileDescription"]).toBe("Review P3-like");
    expect(doc.image.colour).toEqual({ kind: "icc", profile: P3_PROFILE });

    // The render step got the decoded, upright pixels of the source, not the stored file.
    expect(renderCalls).toHaveLength(1);
    expect(renderCalls[0].source.kind).toBe("pixels");
    expect(renderCalls[0]).toMatchObject({ width: 24, height: 32 });
    expect(renderCalls[0].orientation).toBeUndefined();

    const decoded = toRgb(await pixelsOf(out));
    expect({ width: decoded.width, height: decoded.height }).toEqual({ width: 24, height: 32 });
    expectQuadrants(decoded, [RED, GREEN, BLUE, YELLOW]);
  });

  testWithMagick("is decoded to the same colours by ImageMagick's own libheif", async () => {
    const source = heicSource(await richHeic({ icc: false }));
    const blob = await exportReencoded({ source, output: "heic", size: { width: 48, height: 64 }, xmpRemoved: false }, deps);
    const out = new Uint8Array(await blob.arrayBuffer());
    const decoded = magickDecode(out);
    expect({ width: decoded.width, height: decoded.height }).toEqual({ width: 48, height: 64 });
    expectQuadrants(decoded, [RED, GREEN, BLUE, YELLOW]);
    expect(psnr(decoded, toRgb(await pixelsOf(out)))).toBeGreaterThan(40);
  });

  describe("sizes the coding block does not divide", () => {
    // The encoder pads these to a multiple of 8 and a clap crop trims them back.
    it.each([
      [61, 47],
      [33, 25],
      [100, 100],
    ])("writes %ix%i exactly, and the metadata says the same", async (width, height) => {
      const source = heicSource(await richHeic({ orientation: 1, width: 48, height: 64 }));
      const blob = await exportReencoded({ source, output: "heic", size: { width, height }, xmpRemoved: false }, deps);
      const out = new Uint8Array(await blob.arrayBuffer());

      const doc = parseHeic(out);
      expect({ width: doc.image.displayWidth, height: doc.image.displayHeight }).toEqual({ width, height });
      expect(doc.image.crop).toEqual({ left: 0, top: 0, width, height });
      const tags = await readTags(out, ".heic", ["ExifImageWidth", "ExifImageHeight", "CleanAperture", "Make"]);
      expect(tags["ExifTool:Validate"]).toBe(OK);
      expect(tags["ExifIFD:ExifImageWidth"]).toBe(width);
      expect(tags["ExifIFD:ExifImageHeight"]).toBe(height);
      expect(String(tags["QuickTime:CleanAperture"]).split(" ").slice(0, 2)).toEqual([String(width), String(height)]);
      expect(tags["IFD0:Make"]).toBe("Apple");
      const decoded = await pixelsOf(out);
      expect({ width: decoded.width, height: decoded.height }).toEqual({ width, height });
      expectQuadrants(toRgb(decoded), [RED, GREEN, BLUE, YELLOW]);
    });

    it("reads a picture the encoder cropped at its real size, and writes it again the same way", async () => {
      const source = heicSource(await richHeic({ orientation: 1, width: 61, height: 47 }));
      expect(source.doc.image).toMatchObject({ width: 64, height: 48, displayWidth: 61, displayHeight: 47 });

      const blob = await exportReencoded({ source, output: "heic", size: { width: 61, height: 47 }, xmpRemoved: false }, deps);
      const out = new Uint8Array(await blob.arrayBuffer());

      // The render step was given the decoded picture at its shown size, without the padding.
      expect(renderCalls[0].source.kind === "pixels" && renderCalls[0].source.pixels).toMatchObject({ width: 61, height: 47 });
      expect(parseHeic(out).image).toMatchObject({ displayWidth: 61, displayHeight: 47 });
      expect(await pixelsOf(out)).toMatchObject({ width: 61, height: 47 });
      expect((await readTags(out, ".heic"))["ExifTool:Validate"]).toBe(OK);
    });

    it("converts a cropped picture to JPEG at its shown size", async () => {
      const source = heicSource(await richHeic({ orientation: 1, width: 61, height: 47 }));

      const blob = await exportReencoded({ source, output: "jpeg", size: { width: 61, height: 47 }, xmpRemoved: false }, deps);
      const out = new Uint8Array(await blob.arrayBuffer());

      const decoded = magickDecode(out);
      expect({ width: decoded.width, height: decoded.height }).toEqual({ width: 61, height: 47 });
      expect((await readTags(out, ".jpg", ["ExifImageWidth", "ExifImageHeight"]))["ExifIFD:ExifImageWidth"]).toBe(61);
    });
  });

  it("drops XMP only when the user removed it", async () => {
    const source = heicSource(await richHeic());
    const blob = await exportReencoded({ source, output: "heic", size: { width: 48, height: 64 }, xmpRemoved: true }, deps);
    const out = new Uint8Array(await blob.arrayBuffer());
    expect(parseHeic(out).xmp).toBeNull();
    const tags = await readTags(out, ".heic", ["Make", "CreatorTool"]);
    expect(Object.keys(tags).filter((key) => key.startsWith("XMP"))).toEqual([]);
    expect(tags["IFD0:Make"]).toBe("Apple");
  });

  it("carries oversized XMP that never fit the editor's carrier", async () => {
    const huge = ascii(`<?xpacket begin="" id="x"?><x:xmpmeta xmlns:x="adobe:ns:meta/">${" ".repeat(70_000)}</x:xmpmeta><?xpacket end="w"?>`);
    const encoded = encodeHevc(await loadElheif(), quadrantImage(32, 32));
    const bytes = buildHeic({ ...encoded, exifPayload: makeExifItemPayload(buildTiff(sampleExifSpec())), xmpPacket: huge });
    const source = heicSource(bytes);
    const out = new Uint8Array(await (await exportReencoded({ source, output: "heic", size: { width: 32, height: 32 }, xmpRemoved: false }, deps)).arrayBuffer());
    expect(parseHeic(out).xmp!.packet).toEqual(huge);
  });
});

describe("HEIC -> JPEG", () => {
  it("converts pixels and carries Exif, XMP and the colour profile", async () => {
    const bytes = await richHeic({ orientation: 6, width: 48, height: 64 });
    const source = heicSource(bytes);
    const blob = await exportReencoded({ source, output: "jpeg", size: { width: 48, height: 64 }, xmpRemoved: false }, deps);
    expect(blob.type).toBe("image/jpeg");
    const jpeg = new Uint8Array(await blob.arrayBuffer());

    expect(renderCalls[0].source.kind).toBe("pixels");
    expect([...jpeg.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    const tags = await readTags(jpeg, ".jpg", ["Make", "Software", "Orientation", "ExifImageWidth", "ExifImageHeight", "DateTimeOriginal", "GPSLatitude", "CreatorTool", "ProfileDescription"]);
    expect(tags["ExifTool:Validate"]).toBe(OK);
    expect(tags["IFD0:Make"]).toBe("Apple");
    expect(tags["IFD0:Orientation"]).toBe(1);
    expect(tags["ExifIFD:ExifImageWidth"]).toBe(48);
    expect(tags["ExifIFD:ExifImageHeight"]).toBe(64);
    expect(tags["ExifIFD:DateTimeOriginal"]).toBe("2026:03:20 04:43:17");
    expect(tags["Composite:GPSLatitude"]).toBeCloseTo(32 + 52 / 60 + 4.36 / 3600, 6);
    expect(tags["XMP-xmp:CreatorTool"]).toBe("Orientation Test 1.0");
    expect(tags["XMP-tiff:Orientation"]).toBe(1);
    expect(tags["ICC_Profile:ProfileDescription"]).toBe("Review P3-like");
    expect(getJpegIccProfile(jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength))).toEqual(P3_PROFILE);

    const ranges = scanJpegStructure(jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength)).metadataRanges;
    expect(ranges.length).toBe(3); // Exif, XMP, ICC
    if (HAS_MAGICK) {
      const decoded = magickDecode(jpeg);
      expect({ width: decoded.width, height: decoded.height }).toEqual({ width: 48, height: 64 });
      expectQuadrants(decoded, [RED, GREEN, BLUE, YELLOW], 24);
    }
  });

  it("applies the rotation stored in the HEIC through the decoder, never twice", async () => {
    const encoded = encodeHevc(await loadElheif(), quadrantImage(64, 48));
    const rotated = buildSpecHeic({
      items: [{ id: 1, type: "hvc1", data: encoded.data }],
      primaryId: 1,
      properties: [{ type: "hvcC", payload: encoded.hvcC }, ispe(64, 48), { type: "irot", payload: Uint8Array.of(1) }],
      associations: { 1: [[1, true], [2, false], [3, true]] },
    });
    const source = heicSource(rotated);
    expect(source.doc.image).toMatchObject({ displayWidth: 48, displayHeight: 64, rotation: 90 });
    const blob = await exportReencoded({ source, output: "jpeg", size: { width: 48, height: 64 }, xmpRemoved: false }, deps);
    const jpeg = new Uint8Array(await blob.arrayBuffer());
    if (HAS_MAGICK) {
      const decoded = magickDecode(jpeg);
      expect({ width: decoded.width, height: decoded.height }).toEqual({ width: 48, height: 64 });
      // 90 degrees counter-clockwise: green top-left, yellow top-right, red bottom-left, blue bottom-right.
      expectQuadrants(decoded, [GREEN, YELLOW, RED, BLUE], 24);
    }
    // The pipeline is told the pixels are already upright (no EXIF orientation to apply).
    expect(renderCalls[0].orientation).toBeUndefined();
  });

  it("omits XMP that cannot fit in a JPEG segment and reports it in the plan", async () => {
    const huge = ascii(`<?xpacket begin="" id="x"?><x:xmpmeta xmlns:x="adobe:ns:meta/">${" ".repeat(70_000)}</x:xmpmeta><?xpacket end="w"?>`);
    const encoded = encodeHevc(await loadElheif(), quadrantImage(32, 32));
    const bytes = buildHeic({ ...encoded, exifPayload: makeExifItemPayload(buildTiff(sampleExifSpec())), xmpPacket: huge });
    const source = heicSource(bytes);
    const plan = planExport({
      source: "heic",
      output: "jpeg",
      changesPixels: false,
      size: { width: 32, height: 32 },
      heic: source.doc.image,
      xmpBytes: source.doc.xmp!.packet.length,
    });
    expect(plan.dropped).toContain("XMP (too large to fit in a JPEG segment)");
    const jpeg = new Uint8Array(await (await exportReencoded({ source, output: "jpeg", size: { width: 32, height: 32 }, xmpRemoved: false }, deps)).arrayBuffer());
    const tags = await readTags(jpeg, ".jpg", ["Make", "CreatorTool"]);
    expect(Object.keys(tags).filter((key) => key.startsWith("XMP"))).toEqual([]);
    expect(tags["IFD0:Make"]).toBe("Apple");
  });

  it("keeps the encoder's own sRGB profile when the HEIC has none, and never leaves two profiles", async () => {
    const source = heicSource(await richHeic({ icc: false }));
    const jpeg = new Uint8Array(
      await (await exportReencoded({ source, output: "jpeg", size: { width: 48, height: 64 }, xmpRemoved: false }, deps)).arrayBuffer(),
    );

    const tags = await readTags(jpeg, ".jpg", ["ProfileDescription"]);
    expect(tags["ExifTool:Validate"]).toBe(OK);
    expect(tags["ICC_Profile:ProfileDescription"]).toBe(ENCODER_PROFILE_DESCRIPTION);
  });
});

describe("JPEG -> HEIC", () => {
  function jpegSource(options: { orientation?: number; withIcc?: boolean; extras?: boolean } = {}): JpegExportSource {
    const segments = [
      jpegExifSegment(buildTiff(completeExifSpec({ orientation: options.orientation ?? 6, width: 64, height: 48 }))),
      jpegXmpSegment(XMP_WITH_ORIENTATION),
    ];
    if (options.withIcc !== false) {
      segments.push(jpegIccSegment(P3_PROFILE));
    }
    if (options.extras) {
      const app = (marker: number, payload: Uint8Array) => {
        const out = new Uint8Array(4 + payload.length);
        out.set([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]);
        out.set(payload, 4);
        return out;
      };
      segments.push(app(0xfe, ascii("a comment")), app(0xe2, ascii("MPF\0 index")), app(0xed, ascii("Photoshop 3.0\0 irb")));
    }
    const buffer = buildJpeg({ width: 64, height: 48, segments });
    const copy = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
    return { format: "jpeg", buffer: copy, structure: scanJpegStructure(copy), orientation: options.orientation ?? 6 };
  }

  it("bakes the orientation into the pixels, normalises Exif and keeps everything else", async () => {
    const source = jpegSource({ orientation: 6 });
    // Orientation 6 swaps the dimensions: stored 64x48 is displayed 48x64.
    const blob = await exportReencoded({ source, output: "heic", size: { width: 48, height: 64 }, xmpRemoved: false }, deps);
    expect(blob.type).toBe("image/heic");
    const out = new Uint8Array(await blob.arrayBuffer());

    expect(renderCalls[0].source.kind).toBe("encoded");
    expect(renderCalls[0].orientation).toBe(6);
    expect(renderCalls[0].colorConversion).toBe("none"); // the profile is copied, so pixel values stay as stored

    const doc = parseHeic(out);
    expect(doc.image).toMatchObject({ width: 48, height: 64, rotation: 0 });
    const tags = await readTags(out, ".heic", ["Make", "Software", "Orientation", "ExifImageWidth", "ExifImageHeight", "DateTimeOriginal", "GPSLongitude", "CreatorTool", "ProfileDescription"]);
    expect(tags["ExifTool:Validate"]).toBe(OK);
    expect(tags["IFD0:Orientation"]).toBe(1);
    expect(tags["ExifIFD:ExifImageWidth"]).toBe(48);
    expect(tags["ExifIFD:ExifImageHeight"]).toBe(64);
    expect(tags["IFD0:Make"]).toBe("Apple");
    expect(tags["ExifIFD:DateTimeOriginal"]).toBe("2026:03:20 04:43:17");
    expect(tags["Composite:GPSLongitude"]).toBeCloseTo(-(96 + 37 / 60 + 6.96 / 3600), 6);
    expect(tags["XMP-xmp:CreatorTool"]).toBe("Orientation Test 1.0");
    expect(tags["XMP-tiff:Orientation"]).toBe(1);
    expect(tags["ICC_Profile:ProfileDescription"]).toBe("Review P3-like");
    expect(doc.image.colour).toEqual({ kind: "icc", profile: P3_PROFILE });
    const decoded = toRgb(await pixelsOf(out));
    expect({ width: decoded.width, height: decoded.height }).toEqual({ width: 48, height: 64 });
    expectQuadrants(decoded, [RED, GREEN, BLUE, YELLOW]);
  });

  it("uses the default colour conversion when there is no profile to copy", async () => {
    await exportReencoded({ source: jpegSource({ withIcc: false }), output: "heic", size: { width: 48, height: 64 }, xmpRemoved: false }, deps);
    expect(renderCalls[0].colorConversion).toBe("default");
  });

  it("removes XMP when the user did", async () => {
    const out = new Uint8Array(
      await (await exportReencoded({ source: jpegSource(), output: "heic", size: { width: 48, height: 64 }, xmpRemoved: true }, deps)).arrayBuffer(),
    );
    expect(parseHeic(out).xmp).toBeNull();
    expect((await readTags(out, ".heic", ["Make"]))["IFD0:Make"]).toBe("Apple");
  });

  it("the plan names JPEG content that the conversion cannot carry", () => {
    const source = jpegSource({ extras: true });
    const plan = planExport({
      source: "jpeg",
      output: "heic",
      changesPixels: false,
      size: { width: 48, height: 64 },
      jpegUnsupported: require("../formats/metadata").describeUnsupportedJpegData(source.buffer),
    });
    expect(plan.dropped).toEqual(expect.arrayContaining(["JPEG comment", "multi-picture (MPF) data", "IPTC/Photoshop data"]));
  });

  it("refuses a damaged colour profile rather than silently dropping it", async () => {
    const segments = [
      jpegExifSegment(buildTiff(sampleExifSpec())),
      jpegIccSegment(Uint8Array.of(1, 2, 3), 1, 2), // chunk 2 of 2 is missing
    ];
    const buffer = buildJpeg({ width: 64, height: 48, segments });
    const copy = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
    const source: JpegExportSource = { format: "jpeg", buffer: copy, structure: scanJpegStructure(copy), orientation: 1 };
    await expect(exportReencoded({ source, output: "heic", size: { width: 64, height: 48 }, xmpRemoved: false }, deps)).rejects.toMatchObject({
      code: "unsupported-metadata",
    });
  });
});

describe("failing safely", () => {
  it("refuses to re-encode a HEIC with an alpha channel and says why", async () => {
    const source = heicSource(load("grid-alpha.heic"));
    await expect(exportReencoded({ source, output: "heic", size: { width: 64, height: 48 }, xmpRemoved: false }, deps)).rejects.toMatchObject({
      code: "unsupported-conversion",
      message: expect.stringMatching(/alpha/),
    });
    await expect(exportReencoded({ source, output: "jpeg", size: { width: 64, height: 48 }, xmpRemoved: false }, deps)).rejects.toMatchObject({
      code: "unsupported-conversion",
    });
    expect(renderCalls).toHaveLength(0); // nothing was decoded or rendered
  });

  it("verifies what the encoder produced before returning it", async () => {
    const source = heicSource(await richHeic());
    const wrongSize: ExportDeps["codec"] = {
      decode: createNodeCodec().decode,
      encode: async () => encodeHevc(await loadElheif(), quadrantImage(16, 16)),
    };
    await expect(
      exportReencoded({ source, output: "heic", size: { width: 48, height: 64 }, xmpRemoved: false }, { ...deps, codec: wrongSize }),
    ).rejects.toMatchObject({ code: "encode-failed" });
  });

  it("passes codec failures on instead of producing a file", async () => {
    const source = heicSource(await richHeic());
    const broken: ExportDeps["codec"] = {
      decode: async () => {
        throw new ImageFormatError("codec-unavailable", "offline");
      },
      encode: createNodeCodec().encode,
    };
    await expect(
      exportReencoded({ source, output: "jpeg", size: { width: 48, height: 64 }, xmpRemoved: false }, { ...deps, codec: broken }),
    ).rejects.toMatchObject({ code: "codec-unavailable" });
  });

  it("never alters the source bytes or document while exporting", async () => {
    const original = await richHeic();
    const snapshot = original.slice();
    const source = heicSource(original);
    await exportReencoded({ source, output: "jpeg", size: { width: 48, height: 64 }, xmpRemoved: false }, deps);
    await exportReencoded({ source, output: "heic", size: { width: 24, height: 32 }, xmpRemoved: true }, deps);
    exportHeicMetadataOnly(source, true);
    expect(original).toEqual(snapshot);
  });
});

// Keep parseTiff import meaningful: the Exif written for a re-encode is exactly the normalised source block.
describe("Exif block written by a re-encode", () => {
  it("is the source block with only orientation and size changed", async () => {
    const source = heicSource(await richHeic({ orientation: 6, width: 48, height: 64 }));
    const out = new Uint8Array(
      await (await exportReencoded({ source, output: "heic", size: { width: 24, height: 32 }, xmpRemoved: false }, deps)).arrayBuffer(),
    );
    const before = parseTiff(getHeicExifTiff(source.doc)!);
    const after = parseTiff(getHeicExifTiff(parseHeic(out))!);
    expect(after.ifd0.get(0x0112)).toEqual([1]);
    expect(after.exif.get(0xa002)).toEqual([24]);
    expect(after.exif.get(0xa003)).toEqual([32]);
    for (const tag of [0x010f, 0x0110, 0x0131, 0x0132]) {
      expect(after.ifd0.get(tag)).toEqual(before.ifd0.get(tag));
    }
    expect([...after.gps.entries()]).toEqual([...before.gps.entries()]);
    expect(after.exif.get(0x9003)).toEqual(before.exif.get(0x9003));
  });
});

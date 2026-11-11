/** @jest-environment node */
/**
 * HEIC container tests: strict parsing of real fixtures, fail-closed behaviour on
 * unsupported or malformed structures, and safe metadata-only edits.
 */
import * as fs from "fs";
import * as path from "path";
import {
  buildHeic,
  editHeicMetadata,
  extractEncodedImage,
  getHeicExifTiff,
  makeExifItemPayload,
  parseHeic,
  readItemData,
  type HeicDocument,
} from "../formats/heic";
import { concat, makeBox } from "../formats/isobmff";
import { ImageFormatError } from "../formats/types";
import {
  buildSpecHeic,
  clap,
  irot,
  paddingClap,
  standardProperties,
  validSpec,
  type HeicSpec,
  type SpecProperty,
} from "./support/heicBuilder";
import {
  buildTiff,
  parseTiff,
  sampleExifSpec,
  SAMPLE_XMP,
} from "./support/builders";

const FIXTURES = path.join(__dirname, "fixtures", "heic");
const load = (name: string) => new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));
const FIXTURE_NAMES = fs.readdirSync(FIXTURES).filter((name) => name.endsWith(".heic"));

const text = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);
const ascii = (value: string) => new TextEncoder().encode(value);

function expectCode(action: () => unknown, code: string) {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ImageFormatError);
    expect((error as ImageFormatError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ImageFormatError(${code}) but nothing was thrown`);
}

const EXIF = makeExifItemPayload(buildTiff(sampleExifSpec()));
const XMP = ascii(SAMPLE_XMP);

function synthetic(overrides: Partial<HeicSpec> = {}) {
  return buildSpecHeic({ ...validSpec({ exif: EXIF, xmp: XMP }), ...overrides });
}

function itemBytes(doc: HeicDocument) {
  const result = new Map<number, Uint8Array>();
  for (const entry of doc.iloc.items) {
    result.set(entry.id, readItemData(doc, entry.id));
  }
  return result;
}

function expectItemsUnchanged(before: HeicDocument, after: HeicDocument, except: number[]) {
  const a = itemBytes(before);
  const b = itemBytes(after);
  for (const [id, data] of a) {
    if (except.includes(id)) {
      continue;
    }
    expect(b.get(id)).toEqual(data);
  }
}

describe("parseHeic on real files", () => {
  it("reads a plain hvc1 file with base offsets and GPS Exif", () => {
    const doc = parseHeic(load("plain-gps.heic"));
    expect(doc.image).toMatchObject({
      primaryType: "hvc1",
      width: 96,
      height: 72,
      displayWidth: 96,
      displayHeight: 72,
      rotation: 0,
      bitDepth: 8,
      hasAlpha: false,
      droppedOnReencode: [],
    });
    expect(doc.image.colour).toEqual({ kind: "none" });
    const tiff = parseTiff(getHeicExifTiff(doc)!);
    expect(tiff.ifd0.get(0x010f)).toBe("Mock Camera Co");
    expect(tiff.gps.get(0x0001)).toBe("N");
    expect(doc.xmp).toBeNull();
  });

  it("reads the irot rotation and reports the display size", () => {
    const doc = parseHeic(load("plain-irot90.heic"));
    expect(doc.image).toMatchObject({ rotation: 90, width: 96, height: 72, displayWidth: 72, displayHeight: 96 });
  });

  it("reads a grid image stored through idat", () => {
    const doc = parseHeic(load("grid-orient6.heic"));
    expect(doc.image).toMatchObject({ primaryType: "grid", width: 48, height: 32, tileCount: 1, rotation: 0 });
    expect(parseTiff(getHeicExifTiff(doc)!).ifd0.get(0x0112)).toEqual([6]);
  });

  it("reads XMP and Software from a grid file", () => {
    const doc = parseHeic(load("grid-xmp.heic"));
    expect(text(doc.xmp!.packet)).toContain("CreatorTool");
    expect(parseTiff(getHeicExifTiff(doc)!).ifd0.get(0x0131)).toMatch(/Adobe Photoshop/);
  });

  it("reads an ICC profile, GPS and XMP written by ExifTool where the image data comes last", () => {
    const original = load("exiftool-icc.heic");
    const doc = parseHeic(original);
    expect(doc.image.colour.kind).toBe("icc");
    if (doc.image.colour.kind === "icc") {
      expect(doc.image.colour.profile).toEqual(new Uint8Array(fs.readFileSync(path.join(FIXTURES, "p3like.icc"))));
    }
    expect(doc.xmp).not.toBeNull();
    expect(parseTiff(getHeicExifTiff(doc)!).gps.get(0x0006)).toBeDefined();
    const imageEntry = doc.iloc.items.find((item) => item.id === 1)!;
    expect(imageEntry.baseOffset + imageEntry.extents[0].offset).toBeGreaterThan(
      doc.iloc.items.find((item) => item.id === doc.exif!.itemId)!.extents[0].offset,
    );
  });

  it("detects alpha and lists what re-encoding would drop", () => {
    const doc = parseHeic(load("grid-alpha.heic"));
    expect(doc.image.hasAlpha).toBe(true);
    expect(doc.image.droppedOnReencode).toContain("alpha channel");
  });

  it("joins multi-extent item data (encoder output)", () => {
    const doc = parseHeic(load("encoder-elheif.heic"));
    expect(doc.iloc.items.find((item) => item.id === doc.primaryId)!.extents.length).toBeGreaterThan(1);
    const encoded = extractEncodedImage(load("encoder-elheif.heic"));
    expect(encoded).toMatchObject({ width: 96, height: 72 });
    expect(encoded.data.length).toBe(
      doc.iloc.items.find((item) => item.id === doc.primaryId)!.extents.reduce((sum, extent) => sum + extent.length, 0),
    );
  });
});

describe("parseHeic fails closed", () => {
  it("rejects image sequences (moov box)", () => {
    expectCode(() => parseHeic(synthetic({ trailing: [makeBox("moov", new Uint8Array(8))] })), "unsupported-sequence");
  });

  it("rejects sequence brands", () => {
    expectCode(() => parseHeic(synthetic({ major: "msf1" })), "unsupported-sequence");
  });

  it("rejects files with several master images", () => {
    const spec = synthetic();
    expect(() => parseHeic(spec)).not.toThrow();
    const multi = validSpec({ exif: EXIF, xmp: XMP });
    multi.items.push({ id: 9, type: "hvc1", data: new Uint8Array(30) });
    expectCode(() => parseHeic(buildSpecHeic(multi)), "unsupported-multiple-images");
  });

  it("allows thumbnails and auxiliary images and lists them as dropped", () => {
    const spec = validSpec({ exif: EXIF, xmp: XMP });
    spec.items.push({ id: 8, type: "hvc1", hidden: true, data: new Uint8Array(30) });
    spec.items.push({ id: 9, type: "hvc1", hidden: true, data: new Uint8Array(30) });
    spec.refs!.push({ type: "thmb", from: 8, to: [1] }, { type: "auxl", from: 9, to: [1] });
    spec.properties = [...standardProperties(), { type: "auxC", full: true, payload: concat(ascii("urn:com:apple:photo:2020:aux:hdrgainmap"), Uint8Array.of(0)) }];
    spec.associations = { 1: [[1, true], [2, false]], 9: [[3, true]] };
    const doc = parseHeic(buildSpecHeic(spec));
    expect(doc.image.droppedOnReencode).toEqual(["HDR gain map", "embedded thumbnail"]);
    expect(doc.image.hasAlpha).toBe(false);
  });

  it("rejects non-HEVC primary images", () => {
    const spec = validSpec({ exif: EXIF });
    spec.items[0].type = "av01";
    expectCode(() => parseHeic(buildSpecHeic(spec)), "unsupported-codec");
  });

  it("rejects unknown essential properties", () => {
    const withProperty = (type: string, essential: boolean) => {
      const spec = validSpec({ exif: EXIF });
      spec.properties = [...standardProperties(), { type, payload: new Uint8Array(8) }];
      spec.associations = { 1: [[1, true], [2, false], [3, essential]] };
      return buildSpecHeic(spec);
    };
    expectCode(() => parseHeic(withProperty("zzzz", true)), "unsupported-feature");
    // Unknown non-essential properties are fine.
    expect(() => parseHeic(withProperty("zzzz", false))).not.toThrow();
  });

  describe("clap (clean aperture) crops", () => {
    /** A 64x48 picture with the given transformative properties, in association order. */
    const withTransforms = (...transforms: SpecProperty[]) => {
      const spec = validSpec({ exif: EXIF });
      spec.properties = [...standardProperties(64, 48), ...transforms];
      spec.associations = {
        1: [[1, true], [2, false], ...transforms.map((_, index): [number, boolean] => [3 + index, true])],
      };
      return buildSpecHeic(spec);
    };
    const info = (bytes: Uint8Array) => parseHeic(bytes).image;

    it("reads the crop an encoder writes to trim its padding", () => {
      const payload = paddingClap(64, 48, 61, 47);
      const image = info(withTransforms(paddingClap(64, 48, 61, 47)));

      expect({ width: image.width, height: image.height }).toEqual({ width: 64, height: 48 });
      expect(image.crop).toEqual({ left: 0, top: 0, width: 61, height: 47 });
      expect({ width: image.displayWidth, height: image.displayHeight }).toEqual({ width: 61, height: 47 });
      expect(image.clap).toEqual(payload.payload);
    });

    it("reads a crop that sits away from the corner", () => {
      // Centre offset = (stored - crop) / 2 + offset: 16 - 8 = 8 from the left, 12 - 8 = 4 from the top.
      const image = info(withTransforms(clap(32, 1, 24, 1, -8, 1, -8, 1)));

      expect(image.crop).toEqual({ left: 8, top: 4, width: 32, height: 24 });
      expect({ width: image.displayWidth, height: image.displayHeight }).toEqual({ width: 32, height: 24 });
    });

    it("reads a centred crop: offsets of zero put the aperture in the middle", () => {
      // (64 - 60) / 2 = 2 and (48 - 46) / 2 = 1.
      const image = info(withTransforms(clap(60, 1, 46, 1, 0, 1, 0, 1)));

      expect(image.crop).toEqual({ left: 2, top: 1, width: 60, height: 46 });
    });

    it("accepts fractional offsets that put the crop on a whole pixel", () => {
      // Centred, a 61 x 47 crop would start at 1.5 and 0.5; offsets of -1/2 bring that to 1 and 0.
      const image = info(withTransforms(clap(61, 1, 47, 1, -1, 2, -1, 2)));

      expect(image.crop).toEqual({ left: 1, top: 0, width: 61, height: 47 });
    });

    it("does not touch the stored size, and applies the rotation to the cropped size", () => {
      const image = info(withTransforms(paddingClap(64, 48, 60, 46), irot(1)));

      expect({ width: image.width, height: image.height }).toEqual({ width: 64, height: 48 });
      expect({ width: image.displayWidth, height: image.displayHeight }).toEqual({ width: 46, height: 60 });
      expect(image.rotation).toBe(90);
    });

    it("has no crop without a clap property", () => {
      expect(info(withTransforms()).crop).toBeNull();
      expect(info(withTransforms()).clap).toBeNull();
    });

    it("rejects a crop that is applied after a rotation", () => {
      expectCode(() => parseHeic(withTransforms(irot(1), paddingClap(64, 48, 60, 46))), "unsupported-feature");
    });

    it("rejects two crops", () => {
      expectCode(
        () => parseHeic(withTransforms(paddingClap(64, 48, 60, 46), paddingClap(64, 48, 50, 40))),
        "unsupported-feature",
      );
    });

    it.each([
      ["a width that is not a whole number of pixels", clap(121, 2, 46, 1, 0, 1, 0, 1)],
      ["a height that is not a whole number of pixels", clap(60, 1, 93, 2, 0, 1, 0, 1)],
      ["a start half a pixel in", clap(60, 1, 46, 1, 1, 2, 0, 1)],
      ["a vertical start half a pixel in", clap(60, 1, 46, 1, 0, 1, 1, 2)],
      ["a crop wider than the picture", clap(65, 1, 46, 1, 0, 1, 0, 1)],
      ["a crop taller than the picture", clap(60, 1, 49, 1, 0, 1, 0, 1)],
      ["a crop of nothing", clap(0, 1, 46, 1, 0, 1, 0, 1)],
      ["a crop that starts left of the picture", clap(60, 1, 46, 1, -3, 1, 0, 1)],
      ["a crop that runs past the right edge", clap(60, 1, 46, 1, 3, 1, 0, 1)],
      ["a crop that runs past the bottom edge", clap(60, 1, 46, 1, 0, 1, 3, 1)],
    ])("rejects %s", (_name, property) => {
      expectCode(() => parseHeic(withTransforms(property)), "unsupported-feature");
    });

    it.each([
      ["a zero width denominator", clap(60, 0, 46, 1, 0, 1, 0, 1)],
      ["a zero offset denominator", clap(60, 1, 46, 1, 0, 0, 0, 1)],
      ["a payload of the wrong size", { type: "clap", payload: new Uint8Array(8) }],
    ])("treats %s as damage, not as a feature", (_name, property) => {
      expectCode(() => parseHeic(withTransforms(property)), "malformed");
    });

    it("edits the metadata of a cropped file without touching the crop or the picture", () => {
      const original = withTransforms(paddingClap(64, 48, 61, 47));
      const doc = parseHeic(original);
      const edited = parseHeic(
        editHeicMetadata(doc, { exifTiff: buildTiff(sampleExifSpec({ software: "Edited" })) }),
      );

      expect(edited.image).toEqual(doc.image);
      expectItemsUnchanged(doc, edited, [doc.exif!.itemId]);
    });

    it("rebuilds a cropped encoder picture with the same crop", () => {
      const original = withTransforms(paddingClap(64, 48, 61, 47));
      const encoded = extractEncodedImage(original);

      expect(encoded).toMatchObject({ width: 61, height: 47, coded: { width: 64, height: 48 } });
      const rebuilt = parseHeic(buildHeic(encoded)).image;
      expect(rebuilt.crop).toEqual({ left: 0, top: 0, width: 61, height: 47 });
      expect({ width: rebuilt.width, height: rebuilt.height }).toEqual({ width: 64, height: 48 });
      expect(rebuilt.clap).toEqual(paddingClap(64, 48, 61, 47).payload);
    });

    it("does not rebuild a rotated picture as if it were upright", () => {
      expectCode(() => extractEncodedImage(withTransforms(irot(1))), "unsupported-feature");
    });

    it("builds without a crop when the coded picture is the requested size", () => {
      const encoded = extractEncodedImage(withTransforms());
      expect(encoded.coded).toBeUndefined();
      expect(parseHeic(buildHeic(encoded)).image.crop).toBeNull();
    });
  });

  it("rejects protected items", () => {
    const spec = validSpec({ exif: EXIF });
    spec.items[1].protection = 1;
    expectCode(() => parseHeic(buildSpecHeic(spec)), "unsupported-feature");
  });

  it.each([
    ["construction method 2", { constructionMethodOverride: { 2: 2 } }],
    ["an external data reference", { dataReferenceIndex: 1 }],
    ["a zero-length extent", { zeroLengthExtentFor: 2 }],
    ["overlapping items", { overlapItems: [1, 2] as [number, number] }],
    ["data outside mdat", { dataOutsideMdat: true }],
  ] as Array<[string, Partial<HeicSpec>]>)("rejects unsupported storage: %s", (_label, overrides) => {
    expectCode(() => parseHeic(synthetic(overrides)), "unsupported-storage");
  });

  it("rejects an Exif block without a TIFF header and multiple Exif blocks", () => {
    const bad = validSpec({ exif: makeExifItemPayload(new Uint8Array(32)) });
    expectCode(() => parseHeic(buildSpecHeic(bad)), "malformed");
    const two = validSpec({ exif: EXIF });
    two.items.push({ id: 7, type: "Exif", hidden: true, data: EXIF });
    expectCode(() => parseHeic(buildSpecHeic(two)), "unsupported-metadata");
  });

  it("rejects Exif that describes a different image", () => {
    const spec = validSpec({ exif: EXIF });
    spec.items.push({ id: 5, type: "hvc1", hidden: true, data: new Uint8Array(20) });
    spec.refs = [{ type: "cdsc", from: 2, to: [5] }, { type: "thmb", from: 5, to: [1] }];
    expectCode(() => parseHeic(buildSpecHeic(spec)), "unsupported-metadata");
  });

  it("rejects a missing primary item, a missing ispe and a bad grid", () => {
    expectCode(() => parseHeic(synthetic({ primaryId: 42 })), "malformed");
    const spec = validSpec({ exif: EXIF });
    spec.properties = [standardProperties()[0]];
    expectCode(() => parseHeic(buildSpecHeic(spec)), "malformed");
    const grid = validSpec({ exif: EXIF });
    grid.items[0] = { id: 1, type: "grid", data: Uint8Array.of(0, 0, 1, 1, 0, 64, 0, 48) };
    expectCode(() => parseHeic(buildSpecHeic(grid)), "malformed");
  });

  it("rejects non-HEIF data", () => {
    expectCode(() => parseHeic(new Uint8Array(0)), "malformed");
    expectCode(() => parseHeic(ascii("not an image at all, just text")), "malformed");
    expectCode(() => parseHeic(concat(makeBox("ftyp", ascii("heic\0\0\0\0mif1"))) ), "malformed");
  });

  it.each(FIXTURE_NAMES)("rejects every truncation of %s with a controlled error", (name) => {
    const bytes = load(name);
    const step = Math.max(1, Math.floor(bytes.length / 400));
    for (let length = 0; length < bytes.length; length += step) {
      try {
        parseHeic(bytes.slice(0, length));
        throw new Error(`Truncation to ${length} bytes was accepted`);
      } catch (error) {
        expect(error).toBeInstanceOf(ImageFormatError);
      }
    }
  });

  it.each(FIXTURE_NAMES)("never throws anything but ImageFormatError on corrupted %s", (name) => {
    const original = load(name);
    let seed = 0x9e3779b9;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    // Corrupt mostly the header region where the structure lives.
    const headerSize = Math.min(original.length, 700);
    let survivors = 0;
    for (let round = 0; round < 400; round++) {
      const mutated = original.slice();
      const flips = 1 + Math.floor(random() * 4);
      for (let flip = 0; flip < flips; flip++) {
        const position = Math.floor(random() * (random() < 0.8 ? headerSize : original.length));
        mutated[position] = Math.floor(random() * 256);
      }
      try {
        const doc = parseHeic(mutated);
        survivors++;
        const edited = editHeicMetadata(doc, {
          removeXmp: true,
          exifTiff: doc.exif ? concat(getHeicExifTiff(doc)!, new Uint8Array(3)) : undefined,
        });
        parseHeic(edited);
      } catch (error) {
        expect(error).toBeInstanceOf(ImageFormatError);
      }
    }
    expect(survivors).toBeGreaterThanOrEqual(0);
  });
});

describe("editHeicMetadata", () => {
  const withExifTiff = (spec: ReturnType<typeof sampleExifSpec>) => buildTiff(spec);

  it("returns an identical copy when nothing changes", () => {
    const original = load("exiftool-icc.heic");
    const doc = parseHeic(original);
    const out = editHeicMetadata(doc, { exifTiff: getHeicExifTiff(doc)!.slice() });
    expect(out).toEqual(original);
    expect(out).not.toBe(original);
  });

  it("never modifies its input", () => {
    const original = load("grid-xmp.heic");
    const snapshot = original.slice();
    const doc = parseHeic(original);
    editHeicMetadata(doc, { removeXmp: true, exifTiff: withExifTiff(sampleExifSpec({ software: "A much longer replacement software name" })) });
    expect(original).toEqual(snapshot);
  });

  it.each(FIXTURE_NAMES.filter((name) => !name.includes("encoder") && !name.includes("alpha")))(
    "edits Exif in place when the size is unchanged (%s)",
    (name) => {
      const original = load(name);
      const doc = parseHeic(original);
      const tiff = getHeicExifTiff(doc)!.slice();
      // Change the last digit of the first date value (all fixtures carry one).
      const dateAt = text(tiff).search(/\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}\0/);
      expect(dateAt).toBeGreaterThan(8);
      const digitAt = dateAt + 18;
      tiff[digitAt] = tiff[digitAt] === 0x31 ? 0x32 : 0x31;
      const out = editHeicMetadata(doc, { exifTiff: tiff });
      expect(out.length).toBe(original.length);
      const edited = parseHeic(out);
      expect(getHeicExifTiff(edited)).toEqual(tiff);
      const changed = Array.from(out).flatMap((byte, index) => (byte === original[index] ? [] : [index]));
      const exifEntry = doc.iloc.items.find((item) => item.id === doc.exif!.itemId)!;
      const start = exifEntry.baseOffset + exifEntry.extents[0].offset;
      expect(Math.min(...changed)).toBeGreaterThanOrEqual(start);
      expect(Math.max(...changed)).toBeLessThan(start + exifEntry.extents[0].length);
      expectItemsUnchanged(doc, edited, [doc.exif!.itemId]);
    },
  );

  it.each(FIXTURE_NAMES.filter((name) => !name.includes("encoder") && !name.includes("alpha")))(
    "relocates a resized Exif block, keeps every other item and wipes the old bytes (%s)",
    (name) => {
      const original = load(name);
      const doc = parseHeic(original);
      const oldTiff = getHeicExifTiff(doc)!;
      // A NUL-terminated date as stored in the old Exif block (the XMP never has this form).
      const marker = text(oldTiff).match(/\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}\0/)![0];
      expect(text(original)).toContain(marker);
      const replacementSpec = sampleExifSpec({ software: "A fresh and noticeably longer Software value 12345" });
      for (const entry of [...replacementSpec.ifd0, ...replacementSpec.exif!]) {
        if (typeof entry.value === "string" && /^\d{4}:\d{2}:\d{2} /.test(entry.value)) {
          entry.value = "2031:12:25 23:59:58";
        }
      }
      const replacement = buildTiff(replacementSpec);
      const out = editHeicMetadata(doc, { exifTiff: replacement });
      const edited = parseHeic(out);
      expect(getHeicExifTiff(edited)).toEqual(replacement);
      expect(parseTiff(getHeicExifTiff(edited)!).ifd0.get(0x0131)).toBe("A fresh and noticeably longer Software value 12345");
      expectItemsUnchanged(doc, edited, [doc.exif!.itemId]);
      // Old Exif values must not survive anywhere in the file (privacy).
      expect(text(replacement)).not.toContain(marker);
      expect(text(out)).not.toContain(marker);
      // Image-related properties are untouched.
      expect(edited.image).toMatchObject({ width: doc.image.width, height: doc.image.height, rotation: doc.image.rotation });
    },
  );

  it("removes XMP cleanly and leaves Exif, ICC and all other items untouched", () => {
    const original = load("exiftool-icc.heic");
    const doc = parseHeic(original);
    const out = editHeicMetadata(doc, { removeXmp: true });
    const edited = parseHeic(out);
    expect(edited.xmp).toBeNull();
    expect(edited.items.size).toBe(doc.items.size - 1);
    expect(text(out)).not.toContain("xpacket");
    expect(text(out)).not.toContain("Fixture Tool 2.0");
    expect(getHeicExifTiff(edited)).toEqual(getHeicExifTiff(doc));
    expect(edited.image.colour).toEqual(doc.image.colour);
    expectItemsUnchanged(doc, edited, [doc.xmp!.itemId]);
    expect(out.length).toBeLessThan(original.length);
  });

  it("removes XMP from a grid file (idat) without disturbing the grid", () => {
    const doc = parseHeic(load("grid-xmp.heic"));
    const edited = parseHeic(editHeicMetadata(doc, { removeXmp: true }));
    expect(edited.xmp).toBeNull();
    expect(edited.image).toMatchObject({ primaryType: "grid", width: 64, height: 48 });
    expectItemsUnchanged(doc, edited, [doc.xmp!.itemId]);
  });

  it("combines XMP removal with a resized Exif block", () => {
    const doc = parseHeic(load("exiftool-icc.heic"));
    const replacement = buildTiff(sampleExifSpec({ software: "Combined edit software string" }));
    const edited = parseHeic(editHeicMetadata(doc, { removeXmp: true, exifTiff: replacement }));
    expect(edited.xmp).toBeNull();
    expect(getHeicExifTiff(edited)).toEqual(replacement);
    expectItemsUnchanged(doc, edited, [doc.xmp!.itemId, doc.exif!.itemId]);
  });

  it("handles files whose data comes before meta, iloc v2, 64-bit offsets and base offsets", () => {
    const spec = synthetic({ mdatFirst: true, ilocVersion: 2, offsetSize: 8, lengthSize: 8, useBaseOffset: true });
    const doc = parseHeic(spec);
    const replacement = buildTiff(sampleExifSpec({ software: "Long long long replacement software name" }));
    const afterExif = parseHeic(editHeicMetadata(doc, { exifTiff: replacement }));
    expect(getHeicExifTiff(afterExif)).toEqual(replacement);
    expectItemsUnchanged(doc, afterExif, [2]);
    const afterXmp = parseHeic(editHeicMetadata(doc, { removeXmp: true }));
    expect(afterXmp.xmp).toBeNull();
    expectItemsUnchanged(doc, afterXmp, [3]);
  });

  it("appends a new mdat when the last box is not mdat, and extends the last mdat otherwise", () => {
    const replacement = buildTiff(sampleExifSpec({ software: "Another sufficiently long software value" }));
    const plain = parseHeic(synthetic());
    const extended = editHeicMetadata(plain, { exifTiff: replacement });
    expect(parseHeic(extended).boxes.map((box) => box.type)).toEqual(["ftyp", "meta", "mdat"]);

    const trailing = parseHeic(synthetic({ trailing: [makeBox("free", new Uint8Array(24))] }));
    const appended = editHeicMetadata(trailing, { exifTiff: replacement });
    expect(parseHeic(appended).boxes.map((box) => box.type)).toEqual(["ftyp", "meta", "mdat", "free", "mdat"]);
    expect(getHeicExifTiff(parseHeic(appended))).toEqual(replacement);
  });

  it("moves Exif out of idat into mdat when it has to grow", () => {
    const spec = validSpec({ exif: EXIF, xmp: XMP });
    spec.items[1].storage = "idat";
    const doc = parseHeic(buildSpecHeic(spec));
    const replacement = buildTiff(sampleExifSpec({ software: "Grown beyond the original idat space......" }));
    const edited = parseHeic(editHeicMetadata(doc, { exifTiff: replacement }));
    expect(getHeicExifTiff(edited)).toEqual(replacement);
    expect(edited.iloc.items.find((item) => item.id === 2)!.constructionMethod).toBe(0);
    expectItemsUnchanged(doc, edited, [2]);
  });

  it("writes same-size changes across multiple extents but refuses to resize them", () => {
    const spec = validSpec({ exif: EXIF, xmp: XMP });
    spec.items[1].extents = 3;
    const doc = parseHeic(buildSpecHeic(spec));
    const tiff = getHeicExifTiff(doc)!.slice();
    tiff[tiff.length - 1] ^= 0xff;
    expect(getHeicExifTiff(parseHeic(editHeicMetadata(doc, { exifTiff: tiff })))).toEqual(tiff);
    expectCode(() => editHeicMetadata(doc, { exifTiff: concat(tiff, new Uint8Array(9)) }), "unsupported-storage");
  });

  it("refuses to remove an XMP item that other boxes depend on", () => {
    const referenced = validSpec({ exif: EXIF, xmp: XMP });
    referenced.refs!.push({ type: "cdsc", from: 2, to: [3] });
    expectCode(() => editHeicMetadata(parseHeic(buildSpecHeic(referenced)), { removeXmp: true }), "unsupported-metadata");

    const associated = validSpec({ exif: EXIF, xmp: XMP });
    associated.associations = { 1: [[1, true], [2, false]], 3: [[2, false]] };
    expectCode(() => editHeicMetadata(parseHeic(buildSpecHeic(associated)), { removeXmp: true }), "unsupported-metadata");
  });

  it("ignores removeXmp when the file has no XMP", () => {
    const original = load("plain-gps.heic");
    const doc = parseHeic(original);
    expect(editHeicMetadata(doc, { removeXmp: true })).toEqual(original);
  });
});

describe("buildHeic", () => {
  it("builds a valid single-image file with Exif, XMP and ICC", () => {
    const source = extractEncodedImage(load("encoder-elheif.heic"));
    const tiff = buildTiff(sampleExifSpec());
    const icc = new Uint8Array(fs.readFileSync(path.join(FIXTURES, "p3like.icc")));
    const bytes = buildHeic({
      ...source,
      icc,
      exifPayload: makeExifItemPayload(tiff),
      xmpPacket: XMP,
    });
    const doc = parseHeic(bytes);
    expect(doc.image).toMatchObject({ primaryType: "hvc1", width: 96, height: 72, bitDepth: 8, rotation: 0, hasAlpha: false });
    expect(doc.image.colour).toEqual({ kind: "icc", profile: icc });
    expect(getHeicExifTiff(doc)).toEqual(tiff);
    expect(doc.xmp!.packet).toEqual(XMP);
    expect(readItemData(doc, doc.primaryId)).toEqual(source.data);
    expect(doc.boxes.map((box) => box.type)).toEqual(["ftyp", "meta", "mdat"]);
  });

  it("builds without optional metadata", () => {
    const source = extractEncodedImage(load("encoder-elheif.heic"));
    const doc = parseHeic(buildHeic(source));
    expect(doc.exif).toBeNull();
    expect(doc.xmp).toBeNull();
    // Without a profile the file says explicitly which YCbCr conversion the pixels use.
    expect(doc.image.colour).toEqual({ kind: "nclx", primaries: 1, transfer: 13, matrix: 6, fullRange: true });
  });

  it("round-trips through metadata edits like any other file", () => {
    const source = extractEncodedImage(load("encoder-elheif.heic"));
    const built = parseHeic(
      buildHeic({ ...source, exifPayload: makeExifItemPayload(buildTiff(sampleExifSpec())), xmpPacket: XMP }),
    );
    const edited = parseHeic(editHeicMetadata(built, { removeXmp: true }));
    expect(edited.xmp).toBeNull();
    expectItemsUnchanged(built, edited, [3]);
  });
});

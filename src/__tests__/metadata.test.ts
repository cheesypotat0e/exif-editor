/** @jest-environment node */
/**
 * Container-independent metadata helpers: the Exif/XMP carrier used while a HEIC
 * is edited, ICC profile handling, XMP orientation reset and format detection.
 */
import * as fs from "fs";
import * as path from "path";
import { detectImageFormat } from "../formats/detect";
import { insertJpegMetadataSegments, scanJpegStructure } from "../formats/jpeg";
import {
  createMetadataCarrier,
  describeUnsupportedJpegData,
  getExifTiff,
  getJpegIccProfile,
  getXmpPacket,
  makeExifSegment,
  makeIccSegments,
  makeXmpSegment,
  MAX_CARRIER_TIFF,
  MAX_CARRIER_XMP,
  normalizeExifTiff,
  resetXmpOrientation,
} from "../formats/metadata";
import { ImageFormatError } from "../formats/types";
import {
  buildJpeg,
  buildTiff,
  concatBytes,
  jpegExifSegment,
  jpegIccSegment,
  jpegXmpSegment,
  listJpegSegments,
  parseTiff,
  sampleExifSpec,
  SAMPLE_XMP,
} from "./support/builders";

const ascii = (text: string) => new TextEncoder().encode(text);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const toBuffer = (bytes: Uint8Array) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

function segment(marker: number, payload: Uint8Array) {
  const out = new Uint8Array(4 + payload.length);
  out[0] = 0xff;
  out[1] = marker;
  new DataView(out.buffer).setUint16(2, payload.length + 2, false);
  out.set(payload, 4);
  return out;
}

describe("detectImageFormat", () => {
  const fixture = (name: string) => new Uint8Array(fs.readFileSync(path.join(__dirname, "fixtures", "heic", name)));

  it("recognises JPEG and the HEIF family by their first bytes", () => {
    expect(detectImageFormat(buildJpeg({ width: 4, height: 4 }))).toBe("jpeg");
    expect(detectImageFormat(fixture("plain-gps.heic"))).toBe("heic");
    expect(detectImageFormat(fixture("grid-xmp.heic"))).toBe("heic");
  });

  it("recognises HEIF through compatible brands", () => {
    const ftyp = (major: string, ...compatible: string[]) => {
      const payload = ascii([major, "\0\0\0\0", ...compatible].join(""));
      const out = new Uint8Array(8 + payload.length);
      new DataView(out.buffer).setUint32(0, out.length, false);
      out.set(ascii("ftyp"), 4);
      out.set(payload, 8);
      return out;
    };
    expect(detectImageFormat(ftyp("isom", "mif1"))).toBe("heic");
    expect(detectImageFormat(ftyp("mif1", "avif"))).toBe("heic");
    expect(detectImageFormat(ftyp("isom", "iso2", "mp41"))).toBeNull();
  });

  it("rejects everything else", () => {
    expect(detectImageFormat(new Uint8Array(0))).toBeNull();
    expect(detectImageFormat(ascii("GIF89a......"))).toBeNull();
    expect(detectImageFormat(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0))).toBeNull();
    expect(detectImageFormat(Uint8Array.of(0xff, 0xd8))).toBeNull();
  });
});

describe("metadata carrier", () => {
  const tiff = buildTiff(sampleExifSpec());
  const xmp = ascii(SAMPLE_XMP);

  it("round-trips the Exif block and XMP packet through a JPEG-shaped buffer", () => {
    const carrier = createMetadataCarrier({ tiff, xmp });
    expect(carrier.xmpIncluded).toBe(true);
    const bytes = new Uint8Array(carrier.buffer);
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xd8]);
    expect([...bytes.subarray(-2)]).toEqual([0xff, 0xd9]);
    expect(getExifTiff(carrier.buffer)).toEqual(tiff);
    expect(getXmpPacket(carrier.buffer)).toEqual(xmp);
    expect(scanJpegStructure(carrier.buffer).xmpRanges).toHaveLength(1);
  });

  it("can hold only Exif, only XMP, or nothing", () => {
    expect(getXmpPacket(createMetadataCarrier({ tiff }).buffer)).toBeNull();
    expect(getExifTiff(createMetadataCarrier({ xmp }).buffer)).toBeNull();
    const empty = createMetadataCarrier({});
    expect(new Uint8Array(empty.buffer)).toEqual(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9));
    expect(getExifTiff(empty.buffer)).toBeNull();
  });

  it("leaves an oversized XMP packet out of the carrier and says so", () => {
    const carrier = createMetadataCarrier({ tiff, xmp: new Uint8Array(MAX_CARRIER_XMP + 1) });
    expect(carrier.xmpIncluded).toBe(false);
    expect(getXmpPacket(carrier.buffer)).toBeNull();
    expect(makeXmpSegment(new Uint8Array(MAX_CARRIER_XMP))).not.toBeNull();
  });

  it("refuses an Exif block that cannot fit a JPEG segment instead of truncating it", () => {
    expect(() => makeExifSegment(new Uint8Array(MAX_CARRIER_TIFF + 1))).toThrow(
      expect.objectContaining({ code: "unsupported-metadata" }),
    );
    expect(makeExifSegment(new Uint8Array(MAX_CARRIER_TIFF)).length).toBe(0xffff + 2);
  });
});

describe("normalizeExifTiff", () => {
  it("sets the orientation upright and updates the stored size", () => {
    const tiff = buildTiff(sampleExifSpec({ orientation: 6, width: 40, height: 30 }));
    const normalized = parseTiff(normalizeExifTiff(tiff, { width: 800, height: 600 }));
    expect(normalized.ifd0.get(0x0112)).toEqual([1]);
    expect(normalized.exif.get(0xa002)).toEqual([800]);
    expect(normalized.exif.get(0xa003)).toEqual([600]);
    // Everything else is untouched.
    expect(normalized.ifd0.get(0x010f)).toBe("Apple");
    expect(normalized.gps.get(0x0001)).toBe("N");
  });

  it("does not guess at a block it cannot parse", () => {
    const junk = ascii("not a tiff block at all");
    expect(normalizeExifTiff(junk, { width: 1, height: 1 })).toEqual(junk);
  });
});

describe("resetXmpOrientation", () => {
  const withOrientation = (value: string) =>
    ascii(`<?xpacket begin="\ufeff" id="x"?><x:xmpmeta><rdf:Description tiff:Orientation="${value}" xmp:CreatorTool="T"/></x:xmpmeta>   <?xpacket end="w"?>`);

  it.each(["2", "3", "6", "8"])("resets attribute orientation %s without changing the packet length", (value) => {
    const packet = withOrientation(value);
    const reset = resetXmpOrientation(packet);
    expect(reset.length).toBe(packet.length);
    expect(text(reset)).toContain('tiff:Orientation="1"');
    expect(text(reset)).toContain('xmp:CreatorTool="T"');
    expect(text(reset)).toContain("\ufeff");
  });

  it("resets the element form too", () => {
    const packet = ascii("<x><tiff:Orientation>6</tiff:Orientation></x>");
    expect(text(resetXmpOrientation(packet))).toBe("<x><tiff:Orientation>1</tiff:Orientation></x>");
  });

  it("returns the very same bytes when nothing needs to change or the text is not UTF-8", () => {
    const upright = withOrientation("1");
    expect(resetXmpOrientation(upright)).toBe(upright);
    const none = ascii("<x:xmpmeta/>");
    expect(resetXmpOrientation(none)).toBe(none);
    const invalid = Uint8Array.of(0xff, 0xfe, 0x00, 0xd8);
    expect(resetXmpOrientation(invalid)).toBe(invalid);
  });
});

describe("ICC profiles in JPEG", () => {
  const profile = Uint8Array.from({ length: 200_000 }, (_, index) => (index * 31) & 0xff);

  it("splits a large profile into numbered chunks and reassembles it", () => {
    const segments = makeIccSegments(profile);
    expect(segments.length).toBe(4);
    segments.forEach((item) => expect(item.length).toBeLessThanOrEqual(0xffff + 2));
    const jpeg = buildJpeg({ width: 8, height: 8, segments });
    expect(getJpegIccProfile(toBuffer(jpeg))).toEqual(profile);
  });

  it("reassembles chunks regardless of their order in the file", () => {
    const segments = makeIccSegments(profile);
    const jpeg = buildJpeg({ width: 8, height: 8, segments: [...segments].reverse() });
    expect(getJpegIccProfile(toBuffer(jpeg))).toEqual(profile);
  });

  it("returns null when there is no profile", () => {
    expect(getJpegIccProfile(toBuffer(buildJpeg({ width: 8, height: 8 })))).toBeNull();
  });

  it("treats an incomplete or inconsistent chunk set as an error, never as no profile", () => {
    const segments = makeIccSegments(profile);
    const missing = buildJpeg({ width: 8, height: 8, segments: segments.slice(0, 3) });
    expect(() => getJpegIccProfile(toBuffer(missing))).toThrow(ImageFormatError);
    const duplicate = buildJpeg({ width: 8, height: 8, segments: [segments[0], segments[0], segments[1], segments[2], segments[3]] });
    expect(() => getJpegIccProfile(toBuffer(duplicate))).toThrow(ImageFormatError);
    const mixed = buildJpeg({
      width: 8,
      height: 8,
      segments: [jpegIccSegment(Uint8Array.of(1, 2), 1, 2), jpegIccSegment(Uint8Array.of(3), 2, 3)],
    });
    expect(() => getJpegIccProfile(toBuffer(mixed))).toThrow(ImageFormatError);
  });

  it("refuses a profile that would need more than 255 chunks", () => {
    expect(() => makeIccSegments(new Uint8Array(65519 * 255 + 1))).toThrow(ImageFormatError);
  });
});

describe("inserting metadata into an encoder's JPEG", () => {
  // Chrome's canvas encoder writes its own sRGB profile right after the JFIF segment.
  const encoderProfile = Uint8Array.from({ length: 460 }, (_, index) => 0xa0 + (index & 0x0f));
  const sourceProfile = Uint8Array.from({ length: 300 }, (_, index) => index & 0xff);
  const exif = jpegExifSegment(buildTiff(sampleExifSpec()));
  const encoded = () =>
    toBuffer(buildJpeg({ width: 8, height: 8, segments: [jpegIccSegment(encoderProfile)] }));

  it("replaces the encoder's own profile when a profile is supplied, leaving one valid profile", () => {
    const output = insertJpegMetadataSegments(encoded(), [exif, ...makeIccSegments(sourceProfile)]);

    expect(getJpegIccProfile(output)).toEqual(sourceProfile);
    const bytes = new Uint8Array(output);
    const markers = listJpegSegments(bytes).map((item) => item.marker);
    // JFIF first, then what was supplied, in order, and nothing else of the encoder's profile.
    expect(markers).toEqual([0xffe0, 0xffe1, 0xffe2, 0xffc0]);
  });

  it("replaces every chunk of a multi-chunk encoder profile", () => {
    const big = Uint8Array.from({ length: 150_000 }, (_, index) => (index * 7) & 0xff);
    const encoderJpeg = toBuffer(buildJpeg({ width: 8, height: 8, segments: makeIccSegments(big) }));

    const output = insertJpegMetadataSegments(encoderJpeg, makeIccSegments(sourceProfile));

    expect(getJpegIccProfile(output)).toEqual(sourceProfile);
  });

  it("keeps the encoder's profile when none is supplied (the pixels really are what it says)", () => {
    const output = insertJpegMetadataSegments(encoded(), [exif]);

    expect(getJpegIccProfile(output)).toEqual(encoderProfile);
    expect(listJpegSegments(new Uint8Array(output)).map((item) => item.marker)).toEqual([
      0xffe0,
      0xffe1,
      0xffe2,
      0xffc0,
    ]);
  });

  it("does not touch the image data or the other segments when replacing the profile", () => {
    const before = new Uint8Array(encoded());
    const output = new Uint8Array(insertJpegMetadataSegments(encoded(), makeIccSegments(sourceProfile)));
    const encoderProfileSegment = listJpegSegments(before)[1];
    const afterJfif = before.subarray(encoderProfileSegment.end);

    expect(output.subarray(output.length - afterJfif.length)).toEqual(afterJfif);
    expect(output.subarray(0, listJpegSegments(before)[0].end)).toEqual(
      before.subarray(0, listJpegSegments(before)[0].end),
    );
  });

  it("leaves a JPEG without segments to insert exactly as it was", () => {
    const original = encoded();
    expect(insertJpegMetadataSegments(original, [])).toBe(original);
  });
});

describe("describeUnsupportedJpegData", () => {
  const exif = jpegExifSegment(buildTiff(sampleExifSpec()));
  const xmp = jpegXmpSegment(SAMPLE_XMP);
  const icc = jpegIccSegment(Uint8Array.of(1, 2, 3));

  it("reports nothing for a JPEG that holds only what conversions carry over", () => {
    const jpeg = buildJpeg({ width: 8, height: 8, segments: [exif, xmp, icc] });
    expect(describeUnsupportedJpegData(toBuffer(jpeg))).toEqual([]);
  });

  it("names the content a conversion would drop", () => {
    const segments = [
      exif,
      xmp,
      icc,
      segment(0xe1, ascii("http://ns.adobe.com/xmp/extension/\0 more")),
      segment(0xe2, ascii("MPF\0 index")),
      segment(0xed, ascii("Photoshop 3.0\0 irb")),
      segment(0xfe, ascii("a comment")),
      segment(0xe5, ascii("odd")),
    ];
    const found = describeUnsupportedJpegData(toBuffer(buildJpeg({ width: 8, height: 8, segments })));
    expect(found).toEqual(
      expect.arrayContaining([
        "extended XMP",
        "multi-picture (MPF) data",
        "IPTC/Photoshop data",
        "JPEG comment",
        "other application data",
      ]),
    );
    expect(found).toHaveLength(5);
  });

  it("notices data stored after the end of the image", () => {
    const jpeg = concatBytes(buildJpeg({ width: 8, height: 8, segments: [exif] }), new Uint8Array(4096).fill(7));
    expect(describeUnsupportedJpegData(toBuffer(jpeg))).toEqual([
      "data stored after the image (for example a depth map or HDR gain map)",
    ]);
    // A few trailing bytes (padding) are not worth mentioning.
    const padded = concatBytes(buildJpeg({ width: 8, height: 8 }), new Uint8Array(4));
    expect(describeUnsupportedJpegData(toBuffer(padded))).toEqual([]);
  });
});

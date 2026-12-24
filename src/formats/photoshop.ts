/*
 * Decoder for Photoshop Image Resource Blocks, stored in the APP13
 * segments of a JPEG. IDs and layouts follow Adobe's "Photoshop File Formats
 * Specification"; everything is big-endian unless noted.
 */
import { PHOTOSHOP_HEADER, scanJpegStructure } from "./jpeg";
import { TAGS } from "./tags";

export type PhotoshopTag = {
  id: number;
  label: string;
  group: string;
  /** Decoded value, possibly several lines; the size when there is no decoder. */
  value: string;
};

const BLOCK_SIGNATURES = new Set(["8BIM", "PHUT", "DCSR", "AgHg", "MeSa"]);
export const IPTC_RESOURCE_ID = 0x0404;
const MAX_VALUE_LINES = 200;

const PATHS = "Paths & vector data";
const COPYRIGHT = "Copyright & attribution";
const COLOR = "Color, channels & samplers";
const WORKSPACE = "Workspace & editing state";
const EMBEDDED = "Embedded metadata & print drivers";
const OTHER = "Other resources";
export const PHOTOSHOP_GROUPS = [PATHS, COPYRIGHT, COLOR, WORKSPACE, EMBEDDED, OTHER];

function latin1(bytes: Uint8Array) {
  let text = "";
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return text;
}

/** 8-bit text: UTF-8 when it is valid UTF-8, otherwise Windows Latin. */
export function decodeText(bytes: Uint8Array) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("windows-1252").decode(bytes);
  }
  return text.replace(/\0+$/, "").replace(/\r\n?/g, "\n");
}

/** Sequential reader. Reading past the end throws a RangeError (from DataView). */
export class Reader {
  offset = 0;
  readonly bytes: Uint8Array;
  private readonly view: DataView;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining() {
    return this.bytes.length - this.offset;
  }

  private advance(size: number) {
    const start = this.offset;
    this.offset += size;
    return start;
  }

  u8 = () => this.view.getUint8(this.advance(1));
  u16 = () => this.view.getUint16(this.advance(2));
  i16 = () => this.view.getInt16(this.advance(2));
  u32 = () => this.view.getUint32(this.advance(4));
  i32 = () => this.view.getInt32(this.advance(4));
  f32 = () => this.view.getFloat32(this.advance(4));
  f64 = () => this.view.getFloat64(this.advance(8));
  i64 = () => this.view.getBigInt64(this.advance(8));
  /** 16.16 fixed point. */
  fixed = () => this.i32() / 0x10000;

  take(size: number) {
    if (size > this.remaining) {
      throw new RangeError("Photoshop resource is truncated");
    }
    const start = this.advance(size);
    return this.bytes.subarray(start, start + size);
  }

  ascii = (size: number) => latin1(this.take(size));
  pascal = () => decodeText(this.take(this.u8()));
  unicode = () => new TextDecoder("utf-16be").decode(this.take(this.u32() * 2)).replace(/\0+$/, "");
}

const round = (value: number) => String(Math.round(value * 100) / 100);
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const byteSize = (size: number) => plural(size, "byte");

function readAll(reader: Reader, readNext: () => string) {
  const values: string[] = [];
  while (reader.remaining > 0) {
    values.push(readNext());
  }
  return values.filter(Boolean).join("\n");
}

function readCounted(count: number, readNext: (index: number) => string) {
  const values: string[] = [];
  for (let index = 0; index < count; index++) {
    values.push(readNext(index));
  }
  return values.join("\n") || "None";
}

// ---------------------------------------------------------------------------
// Paths and colours
// ---------------------------------------------------------------------------

function describePath(reader: Reader, name: string) {
  let closed = 0;
  let open = 0;
  let points = 0;
  while (reader.remaining >= 26) {
    const selector = reader.u16();
    reader.take(24);
    if (selector === 0) {
      closed++;
    } else if (selector === 3) {
      open++;
    } else if ([1, 2, 4, 5].includes(selector)) {
      points++;
    }
  }
  const summary = [
    closed || !open ? plural(closed, "closed subpath") : "",
    open ? plural(open, "open subpath") : "",
    plural(points, "anchor point"),
  ]
    .filter(Boolean)
    .join(", ");
  return name ? `"${name}": ${summary}` : summary;
}

const COLOR_SPACES: Record<number, string> = {
  0: "RGB",
  1: "HSB",
  2: "CMYK",
  3: "Pantone",
  4: "Focoltone",
  5: "Trumatch",
  6: "Toyo",
  7: "Lab",
  8: "Grayscale",
  10: "HKS",
};
const colorSpaceName = (id: number) => COLOR_SPACES[id] ?? `color space ${id}`;

function describeColor(reader: Reader) {
  const space = reader.u16();
  const start = reader.offset;
  const raw = [reader.u16(), reader.u16(), reader.u16(), reader.u16()];
  const percent = (value: number) => `${round((value / 0xffff) * 100)}%`;
  const name = colorSpaceName(space);
  if (space === 0) {
    const rgb = raw.slice(0, 3).map((value) => Math.round(value / 257));
    return `${name} ${rgb.join(", ")} (#${rgb.map((value) => value.toString(16).padStart(2, "0")).join("")})`;
  }
  if (space === 1) {
    return `${name} ${round((raw[0] / 0xffff) * 360)}°, ${percent(raw[1])}, ${percent(raw[2])}`;
  }
  if (space === 2) {
    // 0 means 100% ink.
    return `${name} ${raw.map((value) => percent(0xffff - value)).join(", ")}`;
  }
  if (space === 7) {
    reader.offset = start;
    return `${name} ${[reader.u16(), reader.i16(), reader.i16()].map((value) => round(value / 100)).join(", ")}`;
  }
  if (space === 8) {
    return `${name} ${round(raw[0] / 100)}%`;
  }
  return `${name} ${raw.join(", ")}`;
}

function describeColorSamplers(reader: Reader) {
  const version = reader.u32();
  const count = reader.u32();
  if (count === 0) {
    return "None";
  }
  // Records differ per version (and the spec is vague about the trailing depth
  // field), so take their size from the block itself.
  const size = reader.remaining / count;
  if (version < 1 || version > 3 || !Number.isInteger(size)) {
    throw new RangeError("Unknown color sampler layout");
  }
  return readCounted(count, (index) => {
    const record = new Reader(reader.take(size));
    if (version === 3) {
      record.u32(); // sampler version
    }
    const position = version === 1 ? record.fixed : record.f32;
    // The spec names horizontal first, then vertical.
    const x = position();
    const y = position();
    return `#${index + 1}: X ${round(x)}, Y ${round(y)} (${colorSpaceName(record.u16())})`;
  });
}

// ---------------------------------------------------------------------------
// Descriptors (layer comps, timeline, measurement scale, print settings)
// ---------------------------------------------------------------------------

const UNITS: Record<string, string> = {
  "#Ang": "°",
  "#Rsl": " ppi",
  "#Rlt": " pt", // distances are stored at 72 per inch
  "#Nne": "",
  "#Prc": "%",
  "#Pxl": " px",
  "#Pnt": " pt",
  "#Mlm": " mm",
};

/** Lists a versioned descriptor as "path: value" lines. */
export function describeDescriptor(
  reader: Reader,
  visit?: (path: string, type: string, start: number, end: number, value: string) => void,
) {
  const lines: string[] = [];
  /** A key or class: a string, or a four-character code when the length is 0. */
  const readKey = () => reader.ascii(reader.u32() || 4).trim();

  const readReference = (): string => {
    const parts: string[] = [];
    for (let count = reader.u32(); count > 0; count--) {
      const type = reader.ascii(4);
      if (type === "Idnt" || type === "indx") {
        parts.push(`${type.trim()} ${reader.u32()}`);
        continue;
      }
      reader.unicode();
      const target = readKey();
      if (type === "prop") {
        parts.push(`${target}.${readKey()}`);
      } else if (type === "Clss") {
        parts.push(target);
      } else if (type === "Enmr") {
        parts.push(`${target}.${readKey()}.${readKey()}`);
      } else if (type === "rele") {
        parts.push(`${target} ${reader.i32()}`);
      } else if (type === "name") {
        parts.push(`${target} "${reader.unicode()}"`);
      } else {
        throw new RangeError(`Unknown reference type ${type}`);
      }
    }
    return parts.join(" / ");
  };

  const readObject = (path: string) => {
    reader.unicode();
    readKey();
    for (let count = reader.u32(); count > 0; count--) {
      const key = readKey();
      const label = key === "Nm" ? "name" : key;
      readValue(path ? `${path}.${label}` : label, reader.ascii(4));
    }
  };

  const readValue = (path: string, type: string) => {
    const start = reader.offset;
    const add = (value: unknown) => {
      visit?.(path, type, start, reader.offset, String(value));
      lines.push(`${path}: ${value === "" ? "(empty)" : String(value)}`);
    };
    switch (type) {
      case "Objc":
      case "GlbO":
        return readObject(path);
      case "VlLs": {
        const count = reader.u32();
        if (count === 0) {
          add("none");
        }
        for (let index = 1; index <= count; index++) {
          readValue(`${path}[${index}]`, reader.ascii(4));
        }
        return;
      }
      case "obj ":
        return add(readReference());
      case "doub":
        return add(reader.f64());
      case "UntF": {
        const unit = reader.ascii(4);
        return add(`${reader.f64()}${UNITS[unit] ?? ` ${unit}`}`);
      }
      case "TEXT":
        return add(reader.unicode());
      case "enum":
        readKey(); // enumeration name
        return add(readKey());
      case "long":
        return add(reader.i32());
      case "comp":
        return add(reader.i64());
      case "bool":
        return add(reader.u8() ? "yes" : "no");
      case "type":
      case "GlbC":
        reader.unicode();
        return add(readKey());
      case "alis":
      case "tdta":
        return add(byteSize(reader.take(reader.u32()).length));
      default:
        throw new RangeError(`Unknown descriptor type ${type}`);
    }
  };

  reader.u32(); // descriptor version
  try {
    readObject("");
  } catch (error) {
    // An unknown type has an unknown size: keep what was read up to there.
    if (!lines.length) {
      throw error;
    }
    lines.push("(the rest could not be decoded)");
  }
  return lines.join("\n") || "Empty";
}

// ---------------------------------------------------------------------------
// IPTC and print drivers
// ---------------------------------------------------------------------------

export type IptcTag = {
  /** Record and data set number, e.g. "2:25". */
  id: string;
  label: string;
  group: string;
  /** Repeated tags (keywords, by-lines) are joined with "; ". */
  value: string;
};

const IPTC_RECORDS: Record<number, string> = {
  1: "Envelope",
  2: "Application",
  3: "News photo",
  7: "Pre-object data",
  8: "Object data",
  9: "Post-object data",
};

/** Tags of the IPTC Information Interchange Model, plus common vendor additions (2:184 and up). */
const IPTC_NAMES: Record<string, string> = {
  "1:0": "Envelope version",
  "1:5": "Destination",
  "1:20": "File format",
  "1:22": "File version",
  "1:30": "Service identifier",
  "1:40": "Envelope number",
  "1:50": "Product ID",
  "1:60": "Envelope priority",
  "1:70": "Date sent",
  "1:80": "Time sent",
  "1:90": "Character set",
  "1:100": "Unique object name",
  "1:120": "ARM identifier",
  "1:122": "ARM version",

  "2:0": "Record version",
  "2:3": "Object type",
  "2:4": "Object attribute",
  "2:5": "Title (object name)",
  "2:7": "Edit status",
  "2:8": "Editorial update",
  "2:10": "Urgency",
  "2:12": "Subject reference",
  "2:15": "Category",
  "2:20": "Supplemental categories",
  "2:22": "Fixture identifier",
  "2:25": "Keywords",
  "2:26": "Content location code",
  "2:27": "Content location",
  "2:30": "Release date",
  "2:35": "Release time",
  "2:37": "Expiration date",
  "2:38": "Expiration time",
  "2:40": "Special instructions",
  "2:42": "Action advised",
  "2:45": "Reference service",
  "2:47": "Reference date",
  "2:50": "Reference number",
  "2:55": "Date created",
  "2:60": "Time created",
  "2:62": "Digital creation date",
  "2:63": "Digital creation time",
  "2:65": "Originating program",
  "2:70": "Program version",
  "2:75": "Object cycle",
  "2:80": "By-line",
  "2:85": "By-line title",
  "2:90": "City",
  "2:92": "Sub-location",
  "2:95": "Province/State",
  "2:100": "Country code",
  "2:101": "Country",
  "2:103": "Transmission reference",
  "2:105": "Headline",
  "2:110": "Credit",
  "2:115": "Source",
  "2:116": "Copyright notice",
  "2:118": "Contact",
  "2:120": "Caption",
  "2:121": "Local caption",
  "2:122": "Caption writer",
  "2:125": "Rasterized caption",
  "2:130": "Image type",
  "2:131": "Image orientation",
  "2:135": "Language",
  "2:150": "Audio type",
  "2:151": "Audio sampling rate",
  "2:152": "Audio sampling resolution",
  "2:153": "Audio duration",
  "2:154": "Audio outcue",
  "2:184": "Job ID",
  "2:185": "Master document ID",
  "2:186": "Short document ID",
  "2:187": "Unique document ID",
  "2:188": "Owner ID",
  "2:200": "Preview file format",
  "2:201": "Preview file version",
  "2:202": "Preview data",
  "2:221": "Preferences",
  "2:225": "Classify state",
  "2:228": "Similarity index",
  "2:230": "Document notes",
  "2:231": "Document history",
  "2:232": "Exif camera info",
  "2:255": "Catalog sets",

  "3:0": "News photo version",
  "3:10": "Picture number",
  "3:20": "Image width",
  "3:30": "Image height",
  "3:40": "Pixel width",
  "3:50": "Pixel height",
  "3:55": "Supplemental type",
  "3:60": "Color representation",
  "3:64": "Interchange color space",
  "3:65": "Color sequence",
  "3:66": "ICC profile",
  "3:70": "Color calibration matrix",
  "3:80": "Lookup table",
  "3:84": "Number of index entries",
  "3:85": "Color palette",
  "3:86": "Bits per sample",
  "3:90": "Sample structure",
  "3:100": "Scanning direction",
  "3:102": "Image rotation",
  "3:110": "Data compression method",
  "3:120": "Quantization method",
  "3:125": "End points",
  "3:130": "Excursion tolerance",
  "3:135": "Bits per component",
  "3:140": "Maximum density range",
  "3:145": "Gamma compensated value",

  "7:10": "Size mode",
  "7:20": "Maximum subfile size",
  "7:90": "Announced object size",
  "7:95": "Maximum object size",
  "8:10": "Subfile",
  "9:10": "Confirmed object size",
};

export const IPTC_BINARY_NUMBERS = new Set(["1:0", "1:20", "1:22", "1:120", "1:122", "2:0", "2:200", "2:201"]);
const IPTC_DATES = new Set(["1:70", "2:30", "2:37", "2:47", "2:55", "2:62"]);
const IPTC_TIMES = new Set(["1:80", "2:35", "2:38", "2:60", "2:63"]);
/** Tags whose stored code means little on its own. */
export const IPTC_CODES: Record<string, Record<string, string>> = {
  "1:60": { 1: "most urgent", 5: "normal", 8: "least urgent" },
  "2:8": { "01": "additional language" },
  "2:10": { 1: "most urgent", 5: "normal", 8: "least urgent" },
  "2:42": { "01": "object kill", "02": "object replace", "03": "object append", "04": "object reference" },
  "2:75": { a: "morning", p: "evening", b: "both" },
  "2:131": { P: "portrait", L: "landscape", S: "square" },
};

const bigEndian = (bytes: Uint8Array) => bytes.reduce((total, byte) => total * 256 + byte, 0);

export function iptcDateTime(id: string, value: string) {
  if (IPTC_DATES.has(id)) {
    return { kind: "date" as const, value: value.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3") };
  }
  if (IPTC_TIMES.has(id)) {
    return {
      kind: "time" as const,
      value: value.replace(
        /^(\d\d)(\d\d)(\d\d)(?:([+-]\d\d)(\d\d))?$/,
        (_match, h, m, s, zone, minutes) => `${h}:${m}:${s}${zone ? `${zone}:${minutes}` : ""}`,
      ),
    };
  }
}

function describeIptcValue(id: string, record: number, data: Uint8Array) {
  // Every short value outside the envelope and application records is a number.
  if (data.length > 0 && data.length <= 4 && (IPTC_BINARY_NUMBERS.has(id) || record > 2)) {
    return String(bigEndian(data));
  }
  const value = decodeText(data);
  if (id === "1:90") {
    return value === "\x1b%G" ? "UTF-8" : value.replaceAll("\x1b", "ESC ");
  }
  if (/[\0-\x08\x0e-\x1f]/.test(value)) {
    return byteSize(data.length);
  }
  const temporal = iptcDateTime(id, value);
  if (temporal) return temporal.value;
  const meaning = IPTC_CODES[id]?.[value];
  return meaning ? `${value} (${meaning})` : value;
}

/** The IPTC tags of an IPTCData resource, in file order. Damaged data ends the list. */
export function readIptcSets(data: Uint8Array) {
  const reader = new Reader(data);
  const sets: Array<{ id: string; start: number; end: number; bytes: Uint8Array }> = [];
  try {
    // Each data set starts with 0x1C; anything else is padding.
    while (reader.remaining >= 5 && reader.u8() === 0x1c) {
      const record = reader.u8();
      const id = `${record}:${reader.u8()}`;
      let size = reader.u16();
      if (size & 0x8000) {
        // Extended data set: the low bits say how many bytes hold the real size.
        size = bigEndian(reader.take(size & 0x7fff));
      }
      const bytes = reader.take(size);
      sets.push({ id, start: sets.at(-1)?.end ?? 0, end: reader.offset, bytes });
    }
  } catch {
    // Truncated data set: keep the ones before it.
  }
  return sets;
}

export function readIptc(data: Uint8Array): IptcTag[] {
  const values = new Map<string, string[]>();
  for (const { id, bytes } of readIptcSets(data)) {
    const value = describeIptcValue(id, Number(id.split(":")[0]), bytes);
    const existing = values.get(id);
    if (existing) existing.push(value);
    else values.set(id, [value]);
  }
  return [...values].map(([id, list]) => {
    const record = Number(id.split(":")[0]);
    return {
      id,
      label: IPTC_NAMES[id] ?? "Unknown",
      group: IPTC_RECORDS[record] ?? `Record ${record}`,
      value: list.join("; ") || "Empty",
    };
  });
}

function describeIptc(reader: Reader) {
  const count = readIptc(reader.bytes).length;
  if (!count && reader.remaining) {
    throw new RangeError("No IPTC tags found");
  }
  return count ? `${plural(count, "tag")}, listed under IPTC tags` : "Empty";
}

// ponytail: Adobe does not document these two, so the printer name is a search
// for readable text; parse the plist/DEVMODE properly if that proves unreliable.
function describeMacPrintInfo(reader: Reader) {
  const text = decodeText(reader.bytes);
  const printer = /<key>[^<]*Printer(?:Name|ID)<\/key>\s*<string>([^<]+)<\/string>/.exec(text)?.[1];
  return `macOS print settings${printer ? `, printer: ${printer}` : ""} (${byteSize(reader.bytes.length)})`;
}

function describeWindowsDevMode(reader: Reader) {
  // DEVMODEW starts with the device name: up to 32 little-endian UTF-16 units.
  const printer = /(?:[\x20-\x7e]\0){3,32}/.exec(latin1(reader.bytes))?.[0].replaceAll("\0", "");
  return `Windows print settings${printer ? `, printer: ${printer}` : ""} (${byteSize(reader.bytes.length)})`;
}

// ---------------------------------------------------------------------------
// Resource table
// ---------------------------------------------------------------------------

type Decoder = (reader: Reader, name: string) => string;

const flag: Decoder = (reader) => (reader.u8() ? "Yes" : "No");
const text: Decoder = (reader) => decodeText(reader.bytes);
const unicodeText: Decoder = (reader) => reader.unicode();
const u16: Decoder = (reader) => String(reader.u16());
const u32: Decoder = (reader) => String(reader.u32());
const degrees: Decoder = (reader) => `${reader.i32()}°`;
const thumbnail: Decoder = (reader) => {
  reader.u32(); // format
  return `${reader.u32()} × ${reader.u32()} (${byteSize(reader.bytes.length)})`;
};

const RESOURCES: Record<number, [label: string, group: string, decode?: Decoder]> = {
  0x0401: ["WorkingPath", PATHS, describePath],
  0x0bb7: ["ClippingPathName", PATHS, (reader) => reader.pascal()],

  0x040a: ["CopyrightFlag", COPYRIGHT, (reader) => (reader.u8() ? "Copyrighted" : "Not marked as copyrighted")],
  0x040b: ["URL", COPYRIGHT, text],
  0x041e: [
    "URL_List",
    COPYRIGHT,
    (reader) =>
      readCounted(reader.u32(), () => {
        reader.take(8); // reserved, slice ID
        return reader.unicode();
      }),
  ],
  0x0410: ["Watermark", COPYRIGHT, flag],

  0x03ee: ["AlphaChannelsNames", COLOR, (reader) => readAll(reader, reader.pascal)],
  0x0415: ["UnicodeAlphaNames", COLOR, (reader) => readAll(reader, reader.unicode)],
  0x040e: ["ColorSamplers (old)", COLOR, describeColorSamplers],
  0x0431: ["ColorSamplers", COLOR, describeColorSamplers],
  0x0411: ["ICC_Untagged", COLOR, (reader) => (reader.u8() ? "Yes, intentionally not color-managed" : "No")],
  0x0413: [
    "SpotHalftone",
    COLOR,
    (reader) => `Version ${reader.u32()}, ${byteSize(reader.u32())} of screen settings`,
  ],

  0x042d: [
    "LayerSelectionIDs",
    WORKSPACE,
    (reader) => readCounted(reader.u16(), () => String(reader.u32())).replaceAll("\n", ", "),
  ],
  0x0429: ["LayerComps", WORKSPACE, (reader) => describeDescriptor(reader)],
  0x0433: ["TimelineInformation", WORKSPACE, (reader) => describeDescriptor(reader)],
  0x0432: ["MeasurementScale", WORKSPACE, (reader) => describeDescriptor(reader)],
  0x03f2: ["BackgroundColor", WORKSPACE, describeColor],

  [IPTC_RESOURCE_ID]: ["IPTCData", EMBEDDED, describeIptc],
  0x0425: [
    "IPTCDigest",
    EMBEDDED,
    (reader) => [...reader.bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
  ],
  0x043a: ["PrintInfo2", EMBEDDED, (reader) => describeDescriptor(reader)],
  0x043b: ["PrintStyle", EMBEDDED, (reader) => describeDescriptor(reader)],
  0x043c: ["MacNSPrintInfo", EMBEDDED, describeMacPrintInfo],
  0x043d: ["WinDEVMODE", EMBEDDED, describeWindowsDevMode],
  0x03e9: ["MacintoshPrintInfo", EMBEDDED],
  0x040f: ["ICC_Profile", EMBEDDED],
  0x0422: ["EXIFInfo", EMBEDDED],
  0x0423: ["ExifInfo2", EMBEDDED],
  0x0424: ["XMP", EMBEDDED],

  0x03ed: [
    "ResolutionInfo",
    OTHER,
    (reader) => {
      const horizontal = reader.fixed();
      reader.take(4); // display units
      return `${round(horizontal)} × ${round(reader.fixed())} ppi`;
    },
  ],
  0x0406: [
    "JPEG_Quality",
    OTHER,
    (reader) => {
      const quality = reader.i16() + 4;
      const format = { 0: "standard", 1: "optimized", 0x101: "progressive" }[reader.u16()];
      return [quality, format].filter((part) => part !== undefined).join(", ");
    },
  ],
  0x0409: ["PhotoshopBGRThumbnail", OTHER, thumbnail],
  0x040c: ["PhotoshopThumbnail", OTHER, thumbnail],
  0x040d: ["GlobalAngle", OTHER, degrees],
  0x0419: ["GlobalAltitude", OTHER, degrees],
  0x0421: [
    "VersionInfo",
    OTHER,
    (reader) => {
      reader.take(5); // version, has-merged-data flag
      return `Written by: ${reader.unicode()}\nReadable by: ${reader.unicode()}`;
    },
  ],
  0x0400: ["TargetLayerID", OTHER, u16],
  0x0412: ["EffectsVisible", OTHER, flag],
  0x0414: ["IDsBaseValue", OTHER, u32],
  0x0416: ["IndexedColorTableCount", OTHER, u16],
  0x0417: ["TransparentIndex", OTHER, u16],
  0x041b: ["WorkflowURL", OTHER, unicodeText],
  0x03e8: ["Photoshop2Info", OTHER],
  0x03ea: ["XMLData", OTHER],
  0x03eb: ["Photoshop2ColorTable", OTHER],
  0x03ef: ["DisplayInfo", OTHER],
  0x03f0: ["PStringCaption", OTHER, (reader) => reader.pascal()],
  0x03f1: ["BorderInformation", OTHER],
  0x03f3: ["PrintFlags", OTHER],
  0x03f4: ["BW_HalftoningInfo", OTHER],
  0x03f5: ["ColorHalftoningInfo", OTHER],
  0x03f6: ["DuotoneHalftoningInfo", OTHER],
  0x03f7: ["BW_TransferFunc", OTHER],
  0x03f8: ["ColorTransferFuncs", OTHER],
  0x03f9: ["DuotoneTransferFuncs", OTHER],
  0x03fa: ["DuotoneImageInfo", OTHER],
  0x03fb: ["EffectiveBW", OTHER],
  0x03fd: ["EPSOptions", OTHER],
  0x03fe: ["QuickMaskInfo", OTHER],
  0x0402: ["LayersGroupInfo", OTHER],
  0x0405: ["RawImageMode", OTHER],
  0x0408: ["GridGuidesInfo", OTHER],
  0x041a: ["SliceInfo", OTHER],
  0x041c: ["JumpToXPEP", OTHER],
  0x041d: ["AlphaIdentifiers", OTHER],
  0x0426: ["PrintScaleInfo", OTHER],
  0x0428: ["PixelInfo", OTHER],
  0x042a: ["AlternateDuotoneColors", OTHER],
  0x042b: ["AlternateSpotColors", OTHER],
  0x042e: ["HDRToningInfo", OTHER],
  0x042f: ["PrintInfo", OTHER],
  0x0430: ["LayerGroupsEnabledID", OTHER],
  0x0434: ["SheetDisclosure", OTHER],
  0x0435: ["ChannelOptions", OTHER],
  0x0436: ["OnionSkins", OTHER],
  0x0438: ["CountInfo", OTHER],
  0x043e: ["AutoSaveFilePath", OTHER],
  0x043f: ["AutoSaveFormat", OTHER],
  0x0440: ["PathSelectionState", OTHER],
  0x0bb8: ["OriginPathInfo", OTHER],
  0x1b58: ["ImageReadyVariables", OTHER],
  0x1b59: ["ImageReadyDataSets", OTHER],
  0x1f40: ["LightroomWorkflow", OTHER],
  0x2710: ["PrintFlagsInfo", OTHER],
};

export type Resource = {
  start: number;
  end: number;
  signature: string;
  id: number;
  name: string;
  data: Uint8Array;
};

export function describeResource({ signature, id, name, data }: Resource): PhotoshopTag {
  // Only 8BIM blocks use Photoshop's numbering.
  const isPhotoshop = signature === "8BIM";
  const [label, group, decode]: (typeof RESOURCES)[number] =
    isPhotoshop && id >= 0x07d0 && id <= 0x0bb6
      ? ["PathInfo", PATHS, describePath]
      : (isPhotoshop && RESOURCES[id]) || [isPhotoshop ? "Unknown" : `Unknown (${signature})`, OTHER];
  let value = byteSize(data.length);
  if (decode) {
    try {
      value = decode(new Reader(data), name) || "Empty";
    } catch {
      value += " (could not be decoded)";
    }
  }
  const lines = value.split("\n");
  if (lines.length > MAX_VALUE_LINES) {
    value = [...lines.slice(0, MAX_VALUE_LINES), `… ${lines.length - MAX_VALUE_LINES} more lines`].join("\n");
  }
  return { id, label, group, value };
}

/** The resource data of all APP13 segments; Photoshop splits it when it exceeds one segment. */
export function getResourceData(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  const parts = scanJpegStructure(buffer)
    .metadataRanges.filter(({ start }) => bytes[start + 1] === (TAGS.APP13_MARKER & 0xff))
    .map(({ start, end }) => bytes.subarray(start + 4 + PHOTOSHOP_HEADER.length, end));
  const data = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let writeOffset = 0;
  for (const part of parts) {
    data.set(part, writeOffset);
    writeOffset += part.length;
  }
  return data;
}

/** Every resource block of a JPEG, in file order. Damaged data ends the list; it never throws. */
export function readResources(dataBytes: Uint8Array): Resource[] {
  const reader = new Reader(dataBytes);
  const resources: Resource[] = [];
  try {
    while (reader.remaining > 0) {
      const start = reader.offset;
      const signature = reader.ascii(4);
      if (!BLOCK_SIGNATURES.has(signature)) {
        break;
      }
      const id = reader.u16();
      const nameStart = reader.offset;
      const name = reader.pascal();
      // The name (with its length byte) and the data are padded to an even size.
      reader.offset += (reader.offset - nameStart) % 2;
      const data = reader.take(reader.u32());
      if (
        data.length % 2 &&
        reader.remaining &&
        !BLOCK_SIGNATURES.has(latin1(reader.bytes.subarray(reader.offset, reader.offset + 4)))
      ) {
        reader.offset++;
      }
      resources.push({ start, end: reader.offset, signature, id, name, data });
    }
  } catch {
    // Truncated block: keep the ones before it.
  }
  return resources;
}

export function parsePhotoshopTags(buffer: ArrayBuffer): PhotoshopTag[] {
  return readResources(getResourceData(buffer)).map(describeResource);
}

export function parseIptcTags(buffer: ArrayBuffer): IptcTag[] {
  return readResources(getResourceData(buffer))
    .filter(({ signature, id }) => signature === "8BIM" && id === IPTC_RESOURCE_ID)
    .flatMap(({ data }) => readIptc(data));
}

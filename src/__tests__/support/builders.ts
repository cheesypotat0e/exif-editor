// Synthetic metadata builders shared by the JPEG and HEIC tests. Everything the
// tests need is generated here, so no third-party image content is involved.

export type TiffEntry = {
  tag: number;
  type: "ascii" | "short" | "long" | "rational" | "byte" | "undef";
  /** ascii: string, short/long/byte: number | number[], rational: [num, den, ...] */
  value: string | number | number[] | Uint8Array;
};

export type TiffSpec = {
  littleEndian?: boolean;
  ifd0: TiffEntry[];
  exif?: TiffEntry[];
  gps?: TiffEntry[];
};

const TYPE_CODES = { byte: 1, ascii: 2, short: 3, long: 4, rational: 5, undef: 7 };

function encodeEntry(entry: TiffEntry, littleEndian: boolean) {
  const values =
    typeof entry.value === "string" || entry.value instanceof Uint8Array
      ? entry.value
      : Array.isArray(entry.value)
        ? entry.value
        : [entry.value];
  if (entry.type === "ascii") {
    const text = new TextEncoder().encode(values as string);
    const bytes = new Uint8Array(text.length + 1);
    bytes.set(text);
    return { count: bytes.length, bytes };
  }
  if (values instanceof Uint8Array) {
    return { count: values.length, bytes: values };
  }
  const list = values as number[];
  const size = { byte: 1, undef: 1, short: 2, long: 4, rational: 4 }[entry.type];
  const bytes = new Uint8Array(list.length * size);
  const view = new DataView(bytes.buffer);
  list.forEach((value, index) => {
    if (size === 1) {
      view.setUint8(index, value);
    } else if (size === 2) {
      view.setUint16(index * 2, value, littleEndian);
    } else {
      view.setUint32(index * 4, value, littleEndian);
    }
  });
  return {
    count: entry.type === "rational" ? list.length / 2 : list.length,
    bytes,
  };
}

/** Build a TIFF block (the payload of a JPEG Exif APP1 after "Exif\0\0"). */
export function buildTiff(spec: TiffSpec): Uint8Array {
  const littleEndian = spec.littleEndian ?? false;
  const ifd0 = [...spec.ifd0];
  const pointerPlaceholders: Array<{ tag: number; ifd: TiffEntry[] }> = [];
  if (spec.exif) {
    pointerPlaceholders.push({ tag: 0x8769, ifd: spec.exif });
  }
  if (spec.gps) {
    pointerPlaceholders.push({ tag: 0x8825, ifd: spec.gps });
  }
  for (const { tag } of pointerPlaceholders) {
    ifd0.push({ tag, type: "long", value: 0 });
  }
  const ifds = [ifd0];
  if (spec.exif) {
    ifds.push(spec.exif);
  }
  if (spec.gps) {
    ifds.push(spec.gps);
  }
  ifds.forEach((ifd) => ifd.sort((a, b) => a.tag - b.tag));

  const ifdOffsets: number[] = [];
  let cursor = 8;
  for (const ifd of ifds) {
    ifdOffsets.push(cursor);
    cursor += 2 + ifd.length * 12 + 4;
  }
  const dataStart = cursor;
  const dataChunks: Uint8Array[] = [];
  let dataCursor = dataStart;
  const placed = new Map<TiffEntry, { count: number; bytes: Uint8Array; offset: number }>();
  for (const ifd of ifds) {
    for (const entry of ifd) {
      const encoded = encodeEntry(entry, littleEndian);
      let offset = 0;
      if (encoded.bytes.length > 4) {
        if (dataCursor % 2) {
          dataChunks.push(new Uint8Array(1));
          dataCursor += 1;
        }
        offset = dataCursor;
        dataChunks.push(encoded.bytes);
        dataCursor += encoded.bytes.length;
      }
      placed.set(entry, { ...encoded, offset });
    }
  }

  const out = new Uint8Array(dataCursor);
  const view = new DataView(out.buffer);
  view.setUint16(0, littleEndian ? 0x4949 : 0x4d4d, false);
  view.setUint16(2, 42, littleEndian);
  view.setUint32(4, 8, littleEndian);
  ifds.forEach((ifd, ifdIndex) => {
    const base = ifdOffsets[ifdIndex];
    view.setUint16(base, ifd.length, littleEndian);
    ifd.forEach((entry, index) => {
      const at = base + 2 + index * 12;
      const info = placed.get(entry)!;
      view.setUint16(at, entry.tag, littleEndian);
      view.setUint16(at + 2, TYPE_CODES[entry.type], littleEndian);
      view.setUint32(at + 4, info.count, littleEndian);
      const pointer = pointerPlaceholders.findIndex(
        (candidate) => candidate.tag === entry.tag && entry.type === "long" && ifdIndex === 0,
      );
      if (pointer !== -1) {
        view.setUint32(at + 8, ifdOffsets[1 + pointer], littleEndian);
      } else if (info.bytes.length > 4) {
        view.setUint32(at + 8, info.offset, littleEndian);
      } else {
        out.set(info.bytes, at + 8);
      }
    });
  });
  let writeAt = dataStart;
  for (const chunk of dataChunks) {
    out.set(chunk, writeAt);
    writeAt += chunk.length;
  }
  return out;
}

export type TiffValue = string | number[];
export type ParsedTiff = {
  ifd0: Map<number, TiffValue>;
  exif: Map<number, TiffValue>;
  gps: Map<number, TiffValue>;
};

/** Independent, minimal TIFF reader used to verify output without trusting the code under test. */
export function parseTiff(tiff: Uint8Array): ParsedTiff {
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const littleEndian = view.getUint16(0, false) === 0x4949;
  const sizes: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1 };
  const readIfd = (offset: number) => {
    const entries = new Map<number, TiffValue>();
    const count = view.getUint16(offset, littleEndian);
    for (let index = 0; index < count; index++) {
      const at = offset + 2 + index * 12;
      const tag = view.getUint16(at, littleEndian);
      const type = view.getUint16(at + 2, littleEndian);
      const n = view.getUint32(at + 4, littleEndian);
      const byteLength = n * (sizes[type] ?? 1);
      const dataAt = byteLength > 4 ? view.getUint32(at + 8, littleEndian) : at + 8;
      if (type === 2) {
        let text = "";
        for (let i = 0; i < n && tiff[dataAt + i] !== 0; i++) {
          text += String.fromCharCode(tiff[dataAt + i]);
        }
        entries.set(tag, text);
      } else {
        const values: number[] = [];
        const unit = type === 5 ? 4 : (sizes[type] ?? 1);
        for (let i = 0; i < byteLength / unit; i++) {
          const valueAt = dataAt + i * unit;
          values.push(
            unit === 1
              ? view.getUint8(valueAt)
              : unit === 2
                ? view.getUint16(valueAt, littleEndian)
                : view.getUint32(valueAt, littleEndian),
          );
        }
        entries.set(tag, values);
      }
    }
    return entries;
  };
  const ifd0 = readIfd(view.getUint32(4, littleEndian));
  const pointerOf = (tag: number) => {
    const value = ifd0.get(tag);
    return Array.isArray(value) ? value[0] : undefined;
  };
  const exifOffset = pointerOf(0x8769);
  const gpsOffset = pointerOf(0x8825);
  return {
    ifd0,
    exif: exifOffset === undefined ? new Map() : readIfd(exifOffset),
    gps: gpsOffset === undefined ? new Map() : readIfd(gpsOffset),
  };
}

/** Split a JPEG into its marker segments (up to SOS), for independent structural assertions. */
export function listJpegSegments(bytes: Uint8Array) {
  const segments: Array<{ marker: number; start: number; end: number }> = [];
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    const marker = (bytes[offset] << 8) | bytes[offset + 1];
    if (marker === 0xffda || marker === 0xffd9) {
      break;
    }
    const end = offset + 2 + ((bytes[offset + 2] << 8) | bytes[offset + 3]);
    segments.push({ marker, start: offset, end });
    offset = end;
  }
  return segments;
}

export function concatBytes(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const ascii = (text: string) => new TextEncoder().encode(text);

function segment(marker: number, payload: Uint8Array) {
  const out = new Uint8Array(4 + payload.length);
  out[0] = 0xff;
  out[1] = marker;
  new DataView(out.buffer).setUint16(2, payload.length + 2, false);
  out.set(payload, 4);
  return out;
}

export const EXIF_APP1_HEADER = ascii("Exif\0\0");
export const XMP_APP1_HEADER = ascii("http://ns.adobe.com/xap/1.0/\0");

export function jpegExifSegment(tiff: Uint8Array) {
  return segment(0xe1, concatBytes(EXIF_APP1_HEADER, tiff));
}

export function jpegXmpSegment(xml: string) {
  return segment(0xe1, concatBytes(XMP_APP1_HEADER, ascii(xml)));
}

export function jpegIccSegment(profile: Uint8Array, sequence = 1, count = 1) {
  return segment(
    0xe2,
    concatBytes(ascii("ICC_PROFILE\0"), Uint8Array.of(sequence, count), profile),
  );
}

/** A structurally valid baseline JPEG skeleton (no decodable image data is required by the tests). */
export function buildJpeg(options: {
  width: number;
  height: number;
  segments?: Uint8Array[];
}) {
  const jfif = segment(
    0xe0,
    concatBytes(ascii("JFIF\0"), Uint8Array.of(1, 1, 0, 0, 1, 0, 1, 0, 0)),
  );
  const sof = new Uint8Array(10 + 3 * 1);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  const sofView = new DataView(sof.buffer);
  sofView.setUint16(2, 11, false);
  sof[4] = 8;
  sofView.setUint16(5, options.height, false);
  sofView.setUint16(7, options.width, false);
  sof[9] = 1;
  const sofTail = Uint8Array.of(1, 0x11, 0);
  const sosHeader = Uint8Array.of(0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0);
  const scan = Uint8Array.of(0x12, 0x34, 0x56, 0x78);
  return concatBytes(
    Uint8Array.of(0xff, 0xd8),
    jfif,
    ...(options.segments ?? []),
    sof.subarray(0, 10),
    sofTail,
    sosHeader,
    scan,
    Uint8Array.of(0xff, 0xd9),
  );
}

export const SAMPLE_XMP = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 9.1">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmp:CreatorTool="Adobe Photoshop 27.0 (Macintosh)"
    xmp:ModifyDate="2026-03-20T04:47:46-05:00"/>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

export async function blobToBuffer(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

/** Rich EXIF used across tests: device, software, dates, offsets, GPS, orientation. */
export function sampleExifSpec(overrides: { orientation?: number; width?: number; height?: number; software?: string; littleEndian?: boolean } = {}): TiffSpec {
  return {
    littleEndian: overrides.littleEndian ?? false,
    ifd0: [
      { tag: 0x010f, type: "ascii", value: "Apple" },
      { tag: 0x0110, type: "ascii", value: "iPhone 17 Pro Max" },
      { tag: 0x0112, type: "short", value: overrides.orientation ?? 1 },
      { tag: 0x0131, type: "ascii", value: overrides.software ?? "Adobe Photoshop 27.0 (Macintosh)" },
      { tag: 0x0132, type: "ascii", value: "2026:03:20 04:47:46" },
    ],
    exif: [
      { tag: 0x9003, type: "ascii", value: "2026:03:20 04:43:17" },
      { tag: 0x9004, type: "ascii", value: "2026:03:20 04:43:17" },
      { tag: 0x9011, type: "ascii", value: "-05:00" },
      { tag: 0xa002, type: "long", value: overrides.width ?? 40 },
      { tag: 0xa003, type: "long", value: overrides.height ?? 30 },
    ],
    gps: [
      { tag: 0x0001, type: "ascii", value: "N" },
      { tag: 0x0002, type: "rational", value: [32, 1, 52, 1, 436, 100] },
      { tag: 0x0003, type: "ascii", value: "W" },
      { tag: 0x0004, type: "rational", value: [96, 1, 37, 1, 696, 100] },
      { tag: 0x0005, type: "byte", value: 0 },
      { tag: 0x0006, type: "rational", value: [16148, 100] },
      { tag: 0x0007, type: "rational", value: [9, 1, 43, 1, 17, 1] },
      { tag: 0x001d, type: "ascii", value: "2026:03:20" },
    ],
  };
}

/**
 * sampleExifSpec plus the tags a JPEG Exif block is expected to carry (ExifTool's
 * validator reports their absence), so output files can be validated strictly.
 */
export function completeExifSpec(overrides: Parameters<typeof sampleExifSpec>[0] = {}): TiffSpec {
  const spec = sampleExifSpec(overrides);
  spec.ifd0.push({ tag: 0x0213, type: "short", value: 1 }); // YCbCrPositioning
  spec.exif!.push(
    { tag: 0x9000, type: "undef", value: new TextEncoder().encode("0232") }, // ExifVersion
    { tag: 0x9101, type: "undef", value: Uint8Array.of(1, 2, 3, 0) }, // ComponentsConfiguration
    { tag: 0xa001, type: "short", value: 1 }, // ColorSpace: sRGB
  );
  spec.gps!.push({ tag: 0x0000, type: "byte", value: [2, 3, 0, 0] }); // GPSVersionID
  return spec;
}

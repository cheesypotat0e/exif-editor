// Flexible synthetic HEIF container builder for container-level tests. The
// "coded" data is fake: these files exercise parsing/editing, not decoding.
import {
  ByteWriter,
  concat,
  makeBox,
  makeFullBox,
} from "../../formats/isobmff";

export type SpecItem = {
  id: number;
  type: string;
  hidden?: boolean;
  contentType?: string;
  data: Uint8Array;
  /** Where the bytes live. Default: mdat. */
  storage?: "mdat" | "idat";
  /** Split the data into this many extents (mdat only). */
  extents?: number;
  protection?: number;
};

export type SpecProperty = { type: string; payload: Uint8Array; full?: boolean };

export type HeicSpec = {
  major?: string;
  ilocVersion?: 0 | 1 | 2;
  offsetSize?: 4 | 8;
  lengthSize?: 4 | 8;
  /** When true every item gets a non-zero base offset (a few bytes before its data). */
  useBaseOffset?: boolean;
  items: SpecItem[];
  primaryId: number;
  refs?: Array<{ type: string; from: number; to: number[] }>;
  properties?: SpecProperty[];
  /** itemId -> [property index (1-based), essential] */
  associations?: Record<number, Array<[number, boolean]>>;
  /** Boxes appended after mdat (e.g. free, moov). */
  trailing?: Uint8Array[];
  mdatFirst?: boolean;
  /** Corrupt-the-layout hooks used by negative tests. */
  overlapItems?: [number, number];
  dataReferenceIndex?: number;
  constructionMethodOverride?: Record<number, number>;
  zeroLengthExtentFor?: number;
  /** Omit the mdat containing item data; point items at the file start instead. */
  dataOutsideMdat?: boolean;
};

export function fakeHvcC(bitDepth = 8, chroma = 1) {
  const bytes = new Uint8Array(23);
  bytes[0] = 1;
  bytes[1] = 1;
  bytes[16] = 0xfc | chroma;
  bytes[17] = 0xf8 | (bitDepth - 8);
  bytes[18] = 0xf8 | (bitDepth - 8);
  bytes[21] = 0x0f;
  return bytes;
}

export function ispe(width: number, height: number) {
  return { type: "ispe", full: true, payload: new ByteWriter().u32(width).u32(height).toBytes() } satisfies SpecProperty;
}

export function irot(steps: number) {
  return { type: "irot", payload: Uint8Array.of(steps) } satisfies SpecProperty;
}

/**
 * A clap (clean aperture) property from its eight raw fields: width, height,
 * horizontal offset and vertical offset, each as numerator and denominator
 * (the offsets are signed).
 */
export function clap(...fields: [number, number, number, number, number, number, number, number]) {
  const writer = new ByteWriter();
  fields.forEach((field) => writer.u32(field >>> 0));
  return { type: "clap", payload: writer.toBytes() } satisfies SpecProperty;
}

/** The clap an encoder writes to trim padding: keeps the top-left `width` x `height` of an `imageWidth` x `imageHeight` picture. */
export function paddingClap(imageWidth: number, imageHeight: number, width: number, height: number) {
  return clap(width, 1, height, 1, width - imageWidth, 2, height - imageHeight, 2);
}

export function standardProperties(width = 64, height = 48): SpecProperty[] {
  return [{ type: "hvcC", payload: fakeHvcC() }, ispe(width, height)];
}

export function buildSpecHeic(spec: HeicSpec): Uint8Array {
  const ilocVersion = spec.ilocVersion ?? 1;
  const offsetSize = spec.offsetSize ?? 4;
  const lengthSize = spec.lengthSize ?? 4;
  const baseOffsetSize = spec.useBaseOffset ? 4 : 0;
  const idItem = (id: number) => (ilocVersion < 2 ? new ByteWriter().u16(id) : new ByteWriter().u32(id));

  const ftyp = makeBox(
    "ftyp",
    new ByteWriter()
      .fourcc(spec.major ?? "heic")
      .u32(0)
      .fourcc("mif1")
      .fourcc("heic")
      .toBytes(),
  );
  const hdlr = makeFullBox(
    "hdlr",
    0,
    0,
    new ByteWriter().u32(0).fourcc("pict").u32(0).u32(0).u32(0).cstring("").toBytes(),
  );
  const pitm = makeFullBox("pitm", 0, 0, new ByteWriter().u16(spec.primaryId).toBytes());
  const iinf = makeFullBox(
    "iinf",
    0,
    0,
    new ByteWriter().u16(spec.items.length).toBytes(),
    ...spec.items.map((item) => {
      const writer = new ByteWriter()
        .u16(item.id)
        .u16(item.protection ?? 0)
        .fourcc(item.type)
        .cstring("");
      if (item.contentType) {
        writer.cstring(item.contentType);
      }
      return makeFullBox("infe", 2, item.hidden ? 1 : 0, writer.toBytes());
    }),
  );

  const idatItems = spec.items.filter((item) => item.storage === "idat");
  const idatPayload = concat(new Uint8Array(0), ...idatItems.map((item) => item.data));
  const idat = idatItems.length ? makeBox("idat", idatPayload) : null;

  const iref = spec.refs?.length
    ? makeFullBox(
        "iref",
        0,
        0,
        ...spec.refs.map((ref) => {
          const writer = new ByteWriter().u16(ref.from).u16(ref.to.length);
          ref.to.forEach((target) => writer.u16(target));
          return makeBox(ref.type, writer.toBytes());
        }),
      )
    : null;

  const properties = spec.properties ?? standardProperties();
  const ipco = makeBox(
    "ipco",
    ...properties.map((property) =>
      property.full
        ? makeFullBox(property.type, 0, 0, property.payload)
        : makeBox(property.type, property.payload),
    ),
  );
  const defaultAssociations: Record<number, Array<[number, boolean]>> = {
    [spec.primaryId]: [[1, true], [2, false]],
  };
  const associationEntries = Object.entries(spec.associations ?? defaultAssociations);
  const ipmaWriter = new ByteWriter().u32(associationEntries.length);
  for (const [id, list] of associationEntries) {
    ipmaWriter.u16(Number(id)).u8(list.length);
    for (const [index, essential] of list) {
      ipmaWriter.u8((essential ? 0x80 : 0) | index);
    }
  }
  const ipma = makeFullBox("ipma", 0, 0, ipmaWriter.toBytes());
  const iprp = makeBox("iprp", ipco, ipma);

  // iloc size depends only on counts, so build with zero offsets first.
  const extentPlan = spec.items.map((item) =>
    item.storage === "idat" ? 1 : Math.max(1, item.extents ?? 1),
  );
  type Placement = { start: number; length: number }[];
  const makeIloc = (placements: Placement[], idatOffsets: Map<number, number>) => {
    const writer = new ByteWriter()
      .u8((offsetSize << 4) | lengthSize)
      .u8((baseOffsetSize << 4) | 0);
    if (ilocVersion < 2) {
      writer.u16(spec.items.length);
    } else {
      writer.u32(spec.items.length);
    }
    spec.items.forEach((item, index) => {
      const cm = spec.constructionMethodOverride?.[item.id] ?? (item.storage === "idat" ? 1 : 0);
      writer.bytes(idItem(item.id).toBytes());
      if (ilocVersion >= 1) {
        writer.u16(cm);
      }
      writer.u16(spec.dataReferenceIndex ?? 0);
      const pieces = placements[index];
      const base = spec.useBaseOffset ? Math.max(0, pieces[0].start - 3) : 0;
      if (baseOffsetSize) {
        writer.u32(item.storage === "idat" ? 0 : base);
      }
      writer.u16(pieces.length);
      pieces.forEach((piece) => {
        const start = item.storage === "idat" ? (idatOffsets.get(item.id) ?? 0) : piece.start - base;
        if (offsetSize === 8) {
          writer.u32(0).u32(start);
        } else {
          writer.u32(start);
        }
        const length = spec.zeroLengthExtentFor === item.id ? 0 : piece.length;
        if (lengthSize === 8) {
          writer.u32(0).u32(length);
        } else {
          writer.u32(length);
        }
      });
    });
    return makeFullBox("iloc", ilocVersion, 0, writer.toBytes());
  };
  const zeroPlacements = spec.items.map((_, index) =>
    Array.from({ length: extentPlan[index] }, () => ({ start: 0, length: 0 })),
  );
  const buildMeta = (iloc: Uint8Array) =>
    makeFullBox(
      "meta",
      0,
      0,
      hdlr,
      pitm,
      ...(idat ? [idat] : []),
      iloc,
      iinf,
      ...(iref ? [iref] : []),
      iprp,
    );
  const metaSize = buildMeta(makeIloc(zeroPlacements, new Map())).length;

  const mdatItems = spec.items.filter((item) => item.storage !== "idat");
  const dataStart = spec.mdatFirst ? ftyp.length + 8 : ftyp.length + metaSize + 8;
  let cursor = dataStart;
  const placementByItem = new Map<number, Placement>();
  const pieceBytes: Uint8Array[] = [];
  for (const item of mdatItems) {
    const count = Math.max(1, item.extents ?? 1);
    const size = Math.ceil(item.data.length / count);
    const pieces: Placement = [];
    for (let piece = 0; piece < count; piece++) {
      const chunk = item.data.subarray(piece * size, Math.min(item.data.length, (piece + 1) * size));
      pieces.push({ start: cursor, length: chunk.length });
      pieceBytes.push(chunk);
      cursor += chunk.length;
    }
    placementByItem.set(item.id, pieces);
  }
  if (spec.overlapItems) {
    const [a, b] = spec.overlapItems;
    placementByItem.set(b, [{ ...placementByItem.get(a)![0] }]);
  }
  if (spec.dataOutsideMdat) {
    for (const [id] of placementByItem) {
      placementByItem.set(id, [{ start: 4, length: 4 }]);
    }
  }
  const idatOffsets = new Map<number, number>();
  let idatCursor = 0;
  for (const item of idatItems) {
    idatOffsets.set(item.id, idatCursor);
    idatCursor += item.data.length;
  }
  const placements = spec.items.map((item) =>
    item.storage === "idat"
      ? [{ start: 0, length: item.data.length }]
      : placementByItem.get(item.id)!,
  );
  const meta = buildMeta(makeIloc(placements, idatOffsets));
  const mdat = makeBox("mdat", ...pieceBytes);
  const parts = spec.mdatFirst ? [ftyp, mdat, meta] : [ftyp, meta, mdat];
  return concat(...parts, ...(spec.trailing ?? []));
}

/** A small, valid single-image container with Exif and XMP items, as a starting point for mutations. */
export function validSpec(overrides: Partial<HeicSpec> & { exif: Uint8Array; xmp?: Uint8Array }): HeicSpec {
  const { exif, xmp, ...rest } = overrides;
  const items: SpecItem[] = [
    { id: 1, type: "hvc1", data: Uint8Array.from({ length: 120 }, (_, index) => (index * 5 + 1) & 0xff) },
    { id: 2, type: "Exif", hidden: true, data: exif },
  ];
  const refs = [{ type: "cdsc", from: 2, to: [1] }];
  if (xmp) {
    items.push({ id: 3, type: "mime", hidden: true, contentType: "application/rdf+xml", data: xmp });
    refs.push({ type: "cdsc", from: 3, to: [1] });
  }
  return {
    items,
    primaryId: 1,
    refs,
    properties: standardProperties(),
    associations: { 1: [[1, true], [2, false]] },
    ...rest,
  };
}

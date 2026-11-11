/*
 * HEIC (HEIF + HEVC) container support.
 *
 * Reading is strict and fail-closed: anything we cannot account for (sequences,
 * several master images, unknown essential properties, exotic item storage,
 * inconsistent boxes) raises an ImageFormatError instead of being guessed at.
 *
 * Writing never edits a file "in the dark":
 *   - metadata-only edits copy the file, rewrite only the Exif item (in place
 *     when the size is unchanged, otherwise relocated to the end of the file)
 *     and/or splice the XMP item out of the item tables, then re-parse the
 *     result and check that every other item's bytes are unchanged;
 *   - new files (conversions) are built from scratch by buildHeic().
 *
 * Pixel data is never touched here; decoding/encoding lives in ../codecs.
 */
import {
  ByteWriter,
  Reader,
  concat,
  makeBox,
  makeFullBox,
  malformed,
  parseBoxes,
  readFullBoxHeader,
  viewOf,
  type Box,
} from "./isobmff";
import { ImageFormatError } from "./types";

export type IlocExtent = {
  index: number;
  offset: number;
  length: number;
  /** Position of the extent_offset field, or -1 when offset_size is 0. */
  offsetFieldPos: number;
  lengthFieldPos: number;
};

export type IlocItem = {
  id: number;
  constructionMethod: number;
  dataReferenceIndex: number;
  baseOffset: number;
  baseOffsetFieldPos: number;
  /** Position of the 16-bit [reserved|construction_method] field, or -1 for iloc v0. */
  constructionFieldPos: number;
  entryStart: number;
  entryEnd: number;
  extents: IlocExtent[];
};

export type IlocLayout = {
  box: Box;
  version: number;
  offsetSize: number;
  lengthSize: number;
  baseOffsetSize: number;
  indexSize: number;
  itemCountPos: number;
  itemCountSize: 2 | 4;
  items: IlocItem[];
};

export type HeicItem = {
  id: number;
  type: string;
  name: string;
  contentType?: string;
  hidden: boolean;
  protectionIndex: number;
  box: Box;
};

export type ItemReference = { type: string; from: number; to: number[]; box: Box };

export type HeicColour =
  | { kind: "none" }
  | { kind: "icc"; profile: Uint8Array }
  | {
      kind: "nclx";
      primaries: number;
      transfer: number;
      matrix: number;
      fullRange: boolean;
    };

export type HeicImageInfo = {
  primaryType: "hvc1" | "grid";
  /** Size of the primary item as stored (ispe), before cropping, rotation and mirroring. */
  width: number;
  height: number;
  /** The part of the stored picture that is shown (clap), or null when all of it is. */
  crop: { left: number; top: number; width: number; height: number } | null;
  /** Payload of the clap property when there is one, so an encoder's crop can be copied. */
  clap: Uint8Array | null;
  /** Display size after the clap crop and the irot rotation (the decoder applies clap/irot/imir). */
  displayWidth: number;
  displayHeight: number;
  /** Counter-clockwise rotation from the irot property. */
  rotation: 0 | 90 | 180 | 270;
  mirrored: boolean;
  bitDepth: number;
  chromaFormat: number;
  /** Payload of the hvcC box (HEVC decoder configuration) of the coded image. */
  codingConfig: Uint8Array;
  colour: HeicColour;
  hasAlpha: boolean;
  tileCount: number;
  /** Things that exist in the file but are not carried over when pixels are re-encoded. */
  droppedOnReencode: string[];
};

export type HeicDocument = {
  /** The original bytes. Never mutated. */
  bytes: Uint8Array;
  boxes: Box[];
  ftypBrands: string[];
  meta: Box;
  items: Map<number, HeicItem>;
  iinf: { box: Box; version: number; countPos: number; countSize: 2 | 4 };
  iloc: IlocLayout;
  iref: { box: Box; refs: ItemReference[] } | null;
  ipma: Box[];
  idat: Box | null;
  primaryId: number;
  image: HeicImageInfo;
  exif: {
    itemId: number;
    /** The whole item payload: u32 TIFF offset, optional prefix, TIFF. */
    payload: Uint8Array;
    /** Index of the TIFF header inside the payload. */
    tiffStart: number;
  } | null;
  xmp: { itemId: number; packet: Uint8Array } | null;
};

const IMAGE_ITEM_TYPES = new Set([
  "hvc1",
  "hev1",
  "grid",
  "iovl",
  "av01",
  "avc1",
  "jpeg",
  "j2k1",
  "vvc1",
  "unci",
]);

/** Essential properties we understand well enough to rely on. */
const SUPPORTED_ESSENTIAL = new Set(["hvcC", "ispe", "clap", "irot", "imir", "colr", "pixi"]);

function unsupported(message: string): never {
  throw new ImageFormatError("unsupported-feature", message);
}

function parseInfe(bytes: Uint8Array, box: Box): HeicItem {
  const { version, flags, bodyStart } = readFullBoxHeader(bytes, box);
  if (version < 2) {
    unsupported(`Item info entry version ${version} is not supported`);
  }
  const reader = new Reader(bytes, bodyStart, box.end, "infe box");
  const id = version === 2 ? reader.u16() : reader.u32();
  const protectionIndex = reader.u16();
  const type = reader.fourcc();
  const name = reader.cstring();
  let contentType: string | undefined;
  if (type === "mime") {
    contentType = reader.cstring();
  }
  return { id, type, name, contentType, hidden: (flags & 1) === 1, protectionIndex, box };
}

function parseIinf(bytes: Uint8Array, box: Box) {
  const { version, bodyStart } = readFullBoxHeader(bytes, box);
  const countSize: 2 | 4 = version === 0 ? 2 : 4;
  const reader = new Reader(bytes, bodyStart, box.end, "iinf box");
  const countPos = reader.position;
  const count = countSize === 2 ? reader.u16() : reader.u32();
  const children = parseBoxes(bytes, reader.position, box.end, { context: "iinf" });
  const items: HeicItem[] = [];
  for (const child of children) {
    if (child.type !== "infe") {
      malformed(`Unexpected '${child.type}' box in iinf`);
    }
    items.push(parseInfe(bytes, child));
  }
  if (items.length !== count) {
    malformed("iinf entry count does not match its entries");
  }
  return { box, version, countPos, countSize, items };
}

export function parseIlocLayout(bytes: Uint8Array, box: Box): IlocLayout {
  const { version, bodyStart } = readFullBoxHeader(bytes, box);
  if (version > 2) {
    unsupported(`iloc version ${version} is not supported`);
  }
  const reader = new Reader(bytes, bodyStart, box.end, "iloc box");
  const sizesA = reader.u8();
  const sizesB = reader.u8();
  const offsetSize = sizesA >> 4;
  const lengthSize = sizesA & 0xf;
  const baseOffsetSize = sizesB >> 4;
  const indexSize = version === 0 ? 0 : sizesB & 0xf;
  for (const size of [offsetSize, lengthSize, baseOffsetSize, indexSize]) {
    if (size !== 0 && size !== 4 && size !== 8) {
      unsupported(`iloc field size ${size} is not supported`);
    }
  }
  const itemCountSize: 2 | 4 = version < 2 ? 2 : 4;
  const itemCountPos = reader.position;
  const itemCount = itemCountSize === 2 ? reader.u16() : reader.u32();
  const items: IlocItem[] = [];
  for (let index = 0; index < itemCount; index++) {
    const entryStart = reader.position;
    const id = version < 2 ? reader.u16() : reader.u32();
    let constructionMethod = 0;
    let constructionFieldPos = -1;
    if (version >= 1) {
      constructionFieldPos = reader.position;
      constructionMethod = reader.u16() & 0xf;
    }
    const dataReferenceIndex = reader.u16();
    const baseOffsetFieldPos = baseOffsetSize ? reader.position : -1;
    const baseOffset = reader.uint(baseOffsetSize);
    const extentCount = reader.u16();
    if (extentCount < 1) {
      malformed(`iloc item ${id} has no extents`);
    }
    const extents: IlocExtent[] = [];
    for (let extent = 0; extent < extentCount; extent++) {
      const extentIndex = version >= 1 && indexSize ? reader.uint(indexSize) : 0;
      const offsetFieldPos = offsetSize ? reader.position : -1;
      const offset = reader.uint(offsetSize);
      const lengthFieldPos = lengthSize ? reader.position : -1;
      const length = reader.uint(lengthSize);
      extents.push({ index: extentIndex, offset, length, offsetFieldPos, lengthFieldPos });
    }
    items.push({
      id,
      constructionMethod,
      dataReferenceIndex,
      baseOffset,
      baseOffsetFieldPos,
      constructionFieldPos,
      entryStart,
      entryEnd: reader.position,
      extents,
    });
  }
  if (reader.position !== box.end) {
    malformed("iloc box has trailing bytes");
  }
  return {
    box,
    version,
    offsetSize,
    lengthSize,
    baseOffsetSize,
    indexSize,
    itemCountPos,
    itemCountSize,
    items,
  };
}

function parseIref(bytes: Uint8Array, box: Box) {
  const { version, bodyStart } = readFullBoxHeader(bytes, box);
  if (version > 1) {
    unsupported(`iref version ${version} is not supported`);
  }
  const children = parseBoxes(bytes, bodyStart, box.end, { context: "iref" });
  const refs: ItemReference[] = [];
  for (const child of children) {
    const reader = new Reader(bytes, child.payloadStart, child.end, "iref entry");
    const from = version === 0 ? reader.u16() : reader.u32();
    const count = reader.u16();
    const to: number[] = [];
    for (let index = 0; index < count; index++) {
      to.push(version === 0 ? reader.u16() : reader.u32());
    }
    if (reader.remaining !== 0) {
      malformed("iref entry has trailing bytes");
    }
    refs.push({ type: child.type, from, to, box: child });
  }
  return { box, refs };
}

type PropertyEntry = { type: string; box: Box };
type Association = { index: number; essential: boolean };

function parseIprp(bytes: Uint8Array, box: Box) {
  const children = parseBoxes(bytes, box.payloadStart, box.end, { context: "iprp" });
  const ipco = children.find((child) => child.type === "ipco");
  const ipma = children.filter((child) => child.type === "ipma");
  if (!ipco) {
    malformed("iprp has no ipco");
  }
  const properties: PropertyEntry[] = parseBoxes(bytes, ipco.payloadStart, ipco.end, {
    context: "ipco",
  }).map((child) => ({ type: child.type, box: child }));
  const associations = new Map<number, Association[]>();
  for (const association of ipma) {
    const { version, flags, bodyStart } = readFullBoxHeader(bytes, association);
    const reader = new Reader(bytes, bodyStart, association.end, "ipma box");
    const entryCount = reader.u32();
    for (let entry = 0; entry < entryCount; entry++) {
      const itemId = version < 1 ? reader.u16() : reader.u32();
      const count = reader.u8();
      const list: Association[] = associations.get(itemId) ?? [];
      for (let index = 0; index < count; index++) {
        if (flags & 1) {
          const value = reader.u16();
          list.push({ essential: (value & 0x8000) !== 0, index: value & 0x7fff });
        } else {
          const value = reader.u8();
          list.push({ essential: (value & 0x80) !== 0, index: value & 0x7f });
        }
      }
      associations.set(itemId, list);
    }
  }
  return { ipco, ipma, properties, associations };
}

/** Absolute file position of an iloc extent, or null when it lives in idat. */
function extentLocation(
  layoutItem: IlocItem,
  extent: IlocExtent,
  idat: Box | null,
): number {
  const relative = layoutItem.baseOffset + extent.offset;
  if (layoutItem.constructionMethod === 1) {
    if (!idat) {
      malformed(`Item ${layoutItem.id} is stored in idat but the file has none`);
    }
    return idat.payloadStart + relative;
  }
  return relative;
}

export function readItemData(doc: HeicDocument, itemId: number): Uint8Array {
  const entry = doc.iloc.items.find((item) => item.id === itemId);
  if (!entry) {
    malformed(`Item ${itemId} has no location`);
  }
  const parts = entry.extents.map((extent) => {
    const start = extentLocation(entry, extent, doc.idat);
    return doc.bytes.subarray(start, start + extent.length);
  });
  return parts.length === 1 ? parts[0].slice() : concat(...parts);
}

function itemAbsoluteRanges(
  entry: IlocItem,
  idat: Box | null,
): Array<{ start: number; end: number }> {
  return entry.extents.map((extent) => {
    const start = extentLocation(entry, extent, idat);
    return { start, end: start + extent.length };
  });
}

function validateStorage(
  bytes: Uint8Array,
  boxes: Box[],
  meta: Box,
  iloc: IlocLayout,
  idat: Box | null,
  itemIds: Set<number>,
) {
  const mdats = boxes.filter((box) => box.type === "mdat");
  const fileRanges: Array<{ start: number; end: number; id: number }> = [];
  const idatRanges: Array<{ start: number; end: number; id: number }> = [];
  const seen = new Set<number>();
  for (const entry of iloc.items) {
    if (seen.has(entry.id)) {
      malformed(`Duplicate iloc entry for item ${entry.id}`);
    }
    seen.add(entry.id);
    if (!itemIds.has(entry.id)) {
      malformed(`iloc describes unknown item ${entry.id}`);
    }
    if (entry.dataReferenceIndex !== 0) {
      throw new ImageFormatError(
        "unsupported-storage",
        `Item ${entry.id} is stored in an external data reference`,
      );
    }
    if (entry.constructionMethod > 1) {
      throw new ImageFormatError(
        "unsupported-storage",
        `Item ${entry.id} uses unsupported iloc construction method ${entry.constructionMethod}`,
      );
    }
    for (const extent of entry.extents) {
      if (extent.length === 0) {
        throw new ImageFormatError(
          "unsupported-storage",
          `Item ${entry.id} has a zero-length extent`,
        );
      }
    }
    for (const range of itemAbsoluteRanges(entry, idat)) {
      if (entry.constructionMethod === 1) {
        if (!idat || range.start < idat.payloadStart || range.end > idat.end) {
          malformed(`Item ${entry.id} extends outside idat`);
        }
        idatRanges.push({ ...range, id: entry.id });
      } else {
        if (range.end > bytes.length) {
          malformed(`Item ${entry.id} extends beyond the end of the file`);
        }
        const container = mdats.find(
          (mdat) => range.start >= mdat.payloadStart && range.end <= mdat.end,
        );
        if (!container) {
          throw new ImageFormatError(
            "unsupported-storage",
            `Item ${entry.id} is not stored inside an mdat box`,
          );
        }
        fileRanges.push({ ...range, id: entry.id });
      }
    }
  }
  for (const ranges of [fileRanges, idatRanges]) {
    ranges.sort((a, b) => a.start - b.start);
    for (let index = 1; index < ranges.length; index++) {
      if (ranges[index].start < ranges[index - 1].end) {
        throw new ImageFormatError(
          "unsupported-storage",
          `Items ${ranges[index - 1].id} and ${ranges[index].id} share stored bytes`,
        );
      }
    }
  }
  // meta must not overlap item data.
  for (const range of fileRanges) {
    if (range.start < meta.end && range.end > meta.start) {
      malformed(`Item ${range.id} overlaps the meta box`);
    }
  }
}

function auxTypeOf(bytes: Uint8Array, box: Box) {
  const { bodyStart } = readFullBoxHeader(bytes, box);
  return new Reader(bytes, bodyStart, box.end, "auxC box").cstring();
}

function describeAuxType(auxType: string) {
  // HEVC uses auxid:1 for alpha and auxid:2 for depth; MPEG-B and Apple use names.
  if (/alpha|auxid:1$/i.test(auxType)) {
    return "alpha channel";
  }
  if (/depth|disparity|auxid:2$/i.test(auxType)) {
    return "depth map";
  }
  if (/hdrgainmap|gainmap/i.test(auxType)) {
    return "HDR gain map";
  }
  if (/matte/i.test(auxType)) {
    return "portrait matte";
  }
  return `auxiliary image (${auxType})`;
}

/**
 * The rectangle a clap (clean aperture) property keeps of a picture that is
 * `width` x `height`. Only exact, whole-pixel crops inside the picture are
 * accepted: that is what encoders write to trim the padding they add to reach
 * a multiple of the coding block size. Anything else is not guessed at.
 */
function readCleanAperture(bytes: Uint8Array, box: Box, width: number, height: number) {
  if (box.end - box.payloadStart !== 32) {
    malformed("The clap property has the wrong size");
  }
  const reader = new Reader(bytes, box.payloadStart, box.end, "clap box");
  const widthN = reader.u32();
  const widthD = reader.u32();
  const heightN = reader.u32();
  const heightD = reader.u32();
  const horizontalN = reader.u32() | 0; // the offsets are signed
  const horizontalD = reader.u32();
  const verticalN = reader.u32() | 0;
  const verticalD = reader.u32();
  if (widthD === 0 || heightD === 0 || horizontalD === 0 || verticalD === 0) {
    malformed("The clap property has a zero denominator");
  }
  if (widthN % widthD !== 0 || heightN % heightD !== 0) {
    unsupported("The crop (clap) does not have a whole number of pixels");
  }
  const cropWidth = widthN / widthD;
  const cropHeight = heightN / heightD;
  if (cropWidth < 1 || cropHeight < 1 || cropWidth > width || cropHeight > height) {
    unsupported("The crop (clap) does not fit in the image");
  }
  // The aperture is centred on the picture's centre plus an offset:
  //   left = (width - cropWidth) / 2 + horizontalN / horizontalD
  const place = (size: number, cropSize: number, numerator: number, denominator: number) => {
    const top = (size - cropSize) * denominator + 2 * numerator;
    const bottom = 2 * denominator;
    if (top % bottom !== 0) {
      unsupported("The crop (clap) does not start on a whole pixel");
    }
    const start = top / bottom;
    if (start < 0 || start + cropSize > size) {
      unsupported("The crop (clap) does not fit in the image");
    }
    return start;
  };
  return {
    left: place(width, cropWidth, horizontalN, horizontalD),
    top: place(height, cropHeight, verticalN, verticalD),
    width: cropWidth,
    height: cropHeight,
  };
}

export function parseHeic(bytes: Uint8Array): HeicDocument {
  const boxes = parseBoxes(bytes, 0, bytes.length, {
    allowSizeToEnd: true,
    context: "file",
  });
  const ftyp = boxes[0];
  if (!ftyp || ftyp.type !== "ftyp") {
    malformed("File does not start with an ftyp box");
  }
  if (ftyp.end - ftyp.payloadStart < 8) {
    malformed("ftyp box is too short");
  }
  const ftypReader = new Reader(bytes, ftyp.payloadStart, ftyp.end, "ftyp box");
  const ftypBrands = [ftypReader.fourcc()];
  ftypReader.skip(4);
  while (ftypReader.remaining >= 4) {
    ftypBrands.push(ftypReader.fourcc());
  }
  if (boxes.some((box) => box.type === "moov") || ["msf1", "hevc", "hevx", "heis"].includes(ftypBrands[0])) {
    throw new ImageFormatError(
      "unsupported-sequence",
      "This HEIC file is an image sequence or animation, which is not supported",
    );
  }
  const metas = boxes.filter((box) => box.type === "meta");
  if (metas.length !== 1) {
    malformed(metas.length ? "File has more than one meta box" : "File has no meta box");
  }
  const meta = metas[0];
  if (meta.largeSize || meta.toEnd) {
    unsupported("A meta box with a 64-bit or open-ended size is not supported");
  }
  const metaHeader = readFullBoxHeader(bytes, meta);
  const children = parseBoxes(bytes, metaHeader.bodyStart, meta.end, { context: "meta" });
  const only = (type: string) => {
    const matches = children.filter((child) => child.type === type);
    if (matches.length > 1) {
      malformed(`meta has more than one ${type} box`);
    }
    return matches[0] ?? null;
  };
  const hdlr = only("hdlr");
  if (!hdlr) {
    malformed("meta has no hdlr box");
  }
  const hdlrHeader = readFullBoxHeader(bytes, hdlr);
  const handlerReader = new Reader(bytes, hdlrHeader.bodyStart, hdlr.end, "hdlr box");
  handlerReader.skip(4);
  if (handlerReader.fourcc() !== "pict") {
    unsupported("meta handler is not 'pict'");
  }
  const pitm = only("pitm");
  const iinfBox = only("iinf");
  const ilocBox = only("iloc");
  const iprpBox = only("iprp");
  const irefBox = only("iref");
  const idat = only("idat");
  if (!pitm || !iinfBox || !ilocBox || !iprpBox) {
    malformed("meta is missing pitm, iinf, iloc or iprp");
  }

  const pitmHeader = readFullBoxHeader(bytes, pitm);
  const pitmReader = new Reader(bytes, pitmHeader.bodyStart, pitm.end, "pitm box");
  const primaryId = pitmHeader.version === 0 ? pitmReader.u16() : pitmReader.u32();

  const iinf = parseIinf(bytes, iinfBox);
  const items = new Map<number, HeicItem>();
  for (const item of iinf.items) {
    if (items.has(item.id)) {
      malformed(`Duplicate item id ${item.id}`);
    }
    if (item.protectionIndex !== 0) {
      unsupported(`Item ${item.id} is protected/encrypted`);
    }
    items.set(item.id, item);
  }
  const iloc = parseIlocLayout(bytes, ilocBox);
  validateStorage(bytes, boxes, meta, iloc, idat, new Set(items.keys()));
  const iref = irefBox ? parseIref(bytes, irefBox) : null;
  const iprp = parseIprp(bytes, iprpBox);
  const refs = iref?.refs ?? [];

  const doc: HeicDocument = {
    bytes,
    boxes,
    ftypBrands,
    meta,
    items,
    iinf: {
      box: iinf.box,
      version: iinf.version,
      countPos: iinf.countPos,
      countSize: iinf.countSize,
    },
    iloc,
    iref,
    ipma: iprp.ipma,
    idat,
    primaryId,
    image: undefined as unknown as HeicImageInfo,
    exif: null,
    xmp: null,
  };

  // ---- primary image ----
  const primary = items.get(primaryId);
  if (!primary) {
    malformed("Primary item does not exist");
  }
  if (primary.type !== "hvc1" && primary.type !== "grid") {
    if (primary.type === "iovl") {
      unsupported("Overlay (iovl) primary images are not supported");
    }
    throw new ImageFormatError(
      "unsupported-codec",
      `Primary image is '${primary.type}', not HEVC (HEIC)`,
    );
  }
  if (!iloc.items.some((entry) => entry.id === primaryId)) {
    malformed("Primary item has no location");
  }

  const refsFrom = (type: string, from: number) =>
    refs.filter((ref) => ref.type === type && ref.from === from).flatMap((ref) => ref.to);

  let tileIds: number[];
  if (primary.type === "grid") {
    tileIds = refsFrom("dimg", primaryId);
    const descriptor = readItemData(doc, primaryId);
    if (descriptor.length < 8) {
      malformed("Grid descriptor is too short");
    }
    const wide = (descriptor[1] & 1) === 1;
    const rows = descriptor[2] + 1;
    const columns = descriptor[3] + 1;
    if (descriptor[0] !== 0 || descriptor.length < 4 + (wide ? 8 : 4)) {
      malformed("Unsupported grid descriptor");
    }
    if (tileIds.length !== rows * columns) {
      malformed("Grid tile count does not match its descriptor");
    }
  } else {
    tileIds = [primaryId];
  }
  for (const tileId of tileIds) {
    const tile = items.get(tileId);
    if (!tile || tile.type !== "hvc1") {
      throw new ImageFormatError(
        "unsupported-codec",
        "Image tiles are not HEVC (hvc1) items",
      );
    }
    if (!iloc.items.some((entry) => entry.id === tileId)) {
      malformed(`Tile item ${tileId} has no location`);
    }
  }

  // ---- no extra master images ----
  const thumbnails = refs.filter((ref) => ref.type === "thmb" && ref.to.includes(primaryId)).map((ref) => ref.from);
  const auxImages = refs.filter((ref) => ref.type === "auxl" && ref.to.includes(primaryId)).map((ref) => ref.from);
  const allowed = new Set<number>([primaryId, ...tileIds, ...thumbnails, ...auxImages]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const ref of refs) {
      if (ref.type === "dimg" && allowed.has(ref.from)) {
        for (const target of ref.to) {
          if (!allowed.has(target)) {
            allowed.add(target);
            grew = true;
          }
        }
      }
    }
  }
  for (const item of items.values()) {
    if (IMAGE_ITEM_TYPES.has(item.type) && !allowed.has(item.id)) {
      throw new ImageFormatError(
        "unsupported-multiple-images",
        "This HEIC file contains more than one image (burst, collection or multi-frame); only single-image files are supported",
      );
    }
  }

  // ---- properties of the primary and its first tile ----
  const propertiesOf = (itemId: number) =>
    (iprp.associations.get(itemId) ?? [])
      .filter((association) => association.index !== 0)
      .map((association) => {
        const property = iprp.properties[association.index - 1];
        if (!property) {
          malformed(`Item ${itemId} references a missing property`);
        }
        if (association.essential && !SUPPORTED_ESSENTIAL.has(property.type)) {
          unsupported(`Image uses unsupported essential property '${property.type}'`);
        }
        return property;
      });

  const primaryProps = propertiesOf(primaryId);
  const codedProps = propertiesOf(tileIds[0]);
  const find = (props: PropertyEntry[], type: string) => props.find((property) => property.type === type);

  const ispe = find(primaryProps, "ispe");
  if (!ispe) {
    malformed("Primary image has no ispe property");
  }
  const ispeHeader = readFullBoxHeader(bytes, ispe.box);
  const ispeReader = new Reader(bytes, ispeHeader.bodyStart, ispe.box.end, "ispe box");
  const width = ispeReader.u32();
  const height = ispeReader.u32();
  if (width < 1 || height < 1 || width > 65535 || height > 65535) {
    unsupported(`Image size ${width}x${height} is not supported`);
  }

  const hvcC = find(codedProps, "hvcC");
  if (!hvcC) {
    malformed("Coded image has no hvcC property");
  }
  const hvcPayload = bytes.subarray(hvcC.box.payloadStart, hvcC.box.end);
  if (hvcPayload.length < 23) {
    malformed("hvcC is too short");
  }
  const chromaFormat = hvcPayload[16] & 3;
  const bitDepth = Math.max((hvcPayload[17] & 7) + 8, (hvcPayload[18] & 7) + 8);

  const claps = primaryProps.filter((property) => property.type === "clap");
  const clap = claps[0];
  if (claps.length > 1) {
    unsupported("The image has more than one crop (clap) property");
  }
  let crop: HeicImageInfo["crop"] = null;
  if (clap) {
    // The crop must come first so that it is applied to the picture as stored, which is
    // how encoders write it; a crop applied after a rotation is not supported.
    const transforms = primaryProps.filter((property) => ["clap", "irot", "imir"].includes(property.type));
    if (transforms[0] !== clap) {
      unsupported("The crop (clap) is applied after a rotation or mirroring, which is not supported");
    }
    crop = readCleanAperture(bytes, clap.box, width, height);
  }
  const shownWidth = crop?.width ?? width;
  const shownHeight = crop?.height ?? height;

  const irot = find(primaryProps, "irot");
  const rotationSteps = irot ? bytes[irot.box.payloadStart] & 3 : 0;
  const rotation = ((rotationSteps * 90) % 360) as 0 | 90 | 180 | 270;
  const mirrored = !!find(primaryProps, "imir");
  const swaps = rotation === 90 || rotation === 270;

  let colour: HeicColour = { kind: "none" };
  for (const property of primaryProps.filter((candidate) => candidate.type === "colr")) {
    const reader = new Reader(bytes, property.box.payloadStart, property.box.end, "colr box");
    const kind = reader.fourcc();
    if (kind === "prof" || kind === "rICC") {
      colour = { kind: "icc", profile: bytes.slice(reader.position, property.box.end) };
      break;
    }
    if (kind === "nclx" && colour.kind === "none") {
      const primaries = reader.u16();
      const transfer = reader.u16();
      const matrix = reader.u16();
      const fullRange = (reader.u8() & 0x80) !== 0;
      colour = { kind: "nclx", primaries, transfer, matrix, fullRange };
    }
  }

  // ---- auxiliary images: alpha is a blocker for re-encoding, the rest is disclosed ----
  let hasAlpha = false;
  const dropped: string[] = [];
  const looseProperties = (itemId: number) =>
    (iprp.associations.get(itemId) ?? [])
      .map((association) => iprp.properties[association.index - 1])
      .filter((property): property is PropertyEntry => !!property);
  for (const auxId of auxImages) {
    const auxC = find(looseProperties(auxId), "auxC");
    const label = describeAuxType(auxC ? auxTypeOf(bytes, auxC.box) : "unknown");
    if (label === "alpha channel") {
      hasAlpha = true;
    }
    dropped.push(label);
  }
  if (thumbnails.length) {
    dropped.push(thumbnails.length === 1 ? "embedded thumbnail" : "embedded thumbnails");
  }

  doc.image = {
    primaryType: primary.type,
    width,
    height,
    crop,
    clap: clap ? bytes.slice(clap.box.payloadStart, clap.box.end) : null,
    displayWidth: swaps ? shownHeight : shownWidth,
    displayHeight: swaps ? shownWidth : shownHeight,
    rotation,
    mirrored,
    bitDepth,
    chromaFormat,
    codingConfig: hvcPayload.slice(),
    colour,
    hasAlpha,
    tileCount: tileIds.length,
    droppedOnReencode: dropped,
  };

  // ---- Exif / XMP ----
  const exifItems = [...items.values()].filter((item) => item.type === "Exif");
  if (exifItems.length > 1) {
    throw new ImageFormatError("unsupported-metadata", "The file contains more than one Exif block");
  }
  if (exifItems.length === 1) {
    const exifItem = exifItems[0];
    const targets = refs.filter((ref) => ref.type === "cdsc" && ref.from === exifItem.id).flatMap((ref) => ref.to);
    if (targets.some((target) => target !== primaryId)) {
      throw new ImageFormatError("unsupported-metadata", "The Exif block describes an image other than the primary image");
    }
    const payload = readItemData(doc, exifItem.id);
    if (payload.length < 12) {
      malformed("Exif item is too short");
    }
    const tiffOffset = viewOf(payload).getUint32(0, false);
    const tiffStart = 4 + tiffOffset;
    if (tiffStart + 8 > payload.length) {
      malformed("Exif item TIFF offset is out of range");
    }
    const order = (payload[tiffStart] << 8) | payload[tiffStart + 1];
    const magic = order === 0x4949
      ? payload[tiffStart + 2] | (payload[tiffStart + 3] << 8)
      : (payload[tiffStart + 2] << 8) | payload[tiffStart + 3];
    if ((order !== 0x4949 && order !== 0x4d4d) || magic !== 42) {
      malformed("Exif item does not contain a TIFF header");
    }
    doc.exif = { itemId: exifItem.id, payload, tiffStart };
  }
  const xmpItems = [...items.values()].filter(
    (item) => item.type === "mime" && item.contentType === "application/rdf+xml",
  );
  if (xmpItems.length > 1) {
    throw new ImageFormatError("unsupported-metadata", "The file contains more than one XMP packet");
  }
  if (xmpItems.length === 1) {
    doc.xmp = { itemId: xmpItems[0].id, packet: readItemData(doc, xmpItems[0].id) };
  }

  // ---- everything else that a re-encode would not carry over ----
  const understood = new Set<number>(allowed);
  if (doc.exif) {
    understood.add(doc.exif.itemId);
  }
  if (doc.xmp) {
    understood.add(doc.xmp.itemId);
  }
  for (const item of items.values()) {
    if (!understood.has(item.id)) {
      doc.image.droppedOnReencode.push(
        item.type === "mime"
          ? `data of type ${item.contentType || "unknown"}`
          : `item of type '${item.type}'`,
      );
    }
  }
  const extraProperties = new Set<string>();
  for (const property of [...primaryProps, ...codedProps]) {
    if (!SUPPORTED_ESSENTIAL.has(property.type)) {
      extraProperties.add(property.type);
    }
  }
  for (const type of extraProperties) {
    doc.image.droppedOnReencode.push(`image property '${type}'`);
  }
  return doc;
}

export function getHeicExifTiff(doc: HeicDocument): Uint8Array | null {
  return doc.exif ? doc.exif.payload.subarray(doc.exif.tiffStart) : null;
}

// ---------------------------------------------------------------------------
// Metadata-only editing
// ---------------------------------------------------------------------------

export type HeicMetadataEdit = {
  /** Replacement TIFF block for the Exif item (the item's prefix is preserved). */
  exifTiff?: Uint8Array;
  removeXmp?: boolean;
};

function bytesEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}

function writeUint(view: DataView, position: number, size: number, value: number, what: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ImageFormatError("unsupported-storage", `${what} is out of range`);
  }
  if (size === 4 && value <= 0xffffffff) {
    view.setUint32(position, value, false);
  } else if (size === 8) {
    view.setUint32(position, Math.floor(value / 0x100000000), false);
    view.setUint32(position + 4, value >>> 0, false);
  } else {
    throw new ImageFormatError("unsupported-storage", `${what} does not fit its ${size}-byte field`);
  }
}

function zeroRanges(bytes: Uint8Array, ranges: Array<{ start: number; end: number }>) {
  for (const range of ranges) {
    bytes.fill(0, range.start, range.end);
  }
}

function replaceExifItem(doc: HeicDocument, newPayload: Uint8Array): Uint8Array {
  const exif = doc.exif!;
  const entry = doc.iloc.items.find((item) => item.id === exif.itemId)!;
  const oldRanges = itemAbsoluteRanges(entry, doc.idat);
  const oldLength = oldRanges.reduce((total, range) => total + (range.end - range.start), 0);

  if (newPayload.length === oldLength) {
    // Same size: scatter the new payload over the existing extents.
    const out = doc.bytes.slice();
    let cursor = 0;
    for (const range of oldRanges) {
      out.set(newPayload.subarray(cursor, cursor + (range.end - range.start)), range.start);
      cursor += range.end - range.start;
    }
    return out;
  }

  // Size changed: append the payload to the end of the file and repoint the iloc entry.
  if (entry.extents.length !== 1) {
    throw new ImageFormatError(
      "unsupported-storage",
      "The Exif block is stored in several pieces and cannot be resized safely",
    );
  }
  const extent = entry.extents[0];
  if (extent.offsetFieldPos < 0 || extent.lengthFieldPos < 0) {
    throw new ImageFormatError("unsupported-storage", "Exif location fields cannot be rewritten");
  }
  const last = doc.boxes[doc.boxes.length - 1];
  const extendLast = last.type === "mdat" && !last.largeSize;
  const addedHeader = extendLast ? 0 : 8;
  const out = new Uint8Array(doc.bytes.length + addedHeader + newPayload.length);
  out.set(doc.bytes);
  const view = viewOf(out);
  const newAbsolute = doc.bytes.length + addedHeader;
  if (extendLast) {
    if (!last.toEnd) {
      writeUint(view, last.start, 4, last.end - last.start + newPayload.length, "mdat size");
    }
  } else {
    view.setUint32(doc.bytes.length, 8 + newPayload.length, false);
    out.set(new TextEncoder().encode("mdat"), doc.bytes.length + 4);
  }
  out.set(newPayload, newAbsolute);
  zeroRanges(out, oldRanges);

  // After the move the item is addressed relative to the file (construction method 0).
  if (entry.constructionFieldPos >= 0) {
    view.setUint16(entry.constructionFieldPos, 0, false);
  }
  writeUint(
    view,
    extent.offsetFieldPos,
    doc.iloc.offsetSize,
    newAbsolute - entry.baseOffset,
    "Exif offset",
  );
  writeUint(view, extent.lengthFieldPos, doc.iloc.lengthSize, newPayload.length, "Exif length");
  return out;
}

type Cut = { start: number; end: number };

function removeXmpItem(doc: HeicDocument): Uint8Array {
  const xmp = doc.xmp!;
  const id = xmp.itemId;
  if (doc.meta.largeSize || doc.meta.toEnd) {
    throw new ImageFormatError("unsupported-storage", "meta box size cannot be rewritten");
  }
  const item = doc.items.get(id)!;
  const entry = doc.iloc.items.find((candidate) => candidate.id === id)!;
  const refs = doc.iref?.refs ?? [];
  if (refs.some((ref) => ref.to.includes(id))) {
    throw new ImageFormatError("unsupported-metadata", "The XMP item is referenced by other items");
  }
  // Property associations for the XMP item are not rewritten; refuse instead.
  for (const box of doc.ipma) {
    const header = readFullBoxHeader(doc.bytes, box);
    const reader = new Reader(doc.bytes, header.bodyStart, box.end, "ipma box");
    const count = reader.u32();
    for (let index = 0; index < count; index++) {
      const itemId = header.version < 1 ? reader.u16() : reader.u32();
      const associations = reader.u8();
      reader.skip(associations * (header.flags & 1 ? 2 : 1));
      if (itemId === id) {
        throw new ImageFormatError(
          "unsupported-metadata",
          "The XMP item has property associations and cannot be removed safely",
        );
      }
    }
  }

  const cuts: Cut[] = [];
  const touched: Array<{ box: Box; removed: number }> = [];
  const addCut = (cut: Cut, owners: Box[]) => {
    cuts.push(cut);
    for (const owner of owners) {
      const record = touched.find((entryRecord) => entryRecord.box === owner);
      if (record) {
        record.removed += cut.end - cut.start;
      } else {
        touched.push({ box: owner, removed: cut.end - cut.start });
      }
    }
  };
  addCut({ start: item.box.start, end: item.box.end }, [doc.iinf.box, doc.meta]);
  addCut({ start: entry.entryStart, end: entry.entryEnd }, [doc.iloc.box, doc.meta]);
  const ownRefs = refs.filter((ref) => ref.from === id);
  if (doc.iref && ownRefs.length) {
    if (ownRefs.length === refs.length) {
      addCut({ start: doc.iref.box.start, end: doc.iref.box.end }, [doc.meta]);
    } else {
      for (const ref of ownRefs) {
        addCut({ start: ref.box.start, end: ref.box.end }, [doc.iref.box, doc.meta]);
      }
    }
  }
  cuts.sort((a, b) => a.start - b.start);
  const removedTotal = cuts.reduce((total, cut) => total + (cut.end - cut.start), 0);
  const out = new Uint8Array(doc.bytes.length - removedTotal);
  let readAt = 0;
  let writeAt = 0;
  for (const cut of cuts) {
    out.set(doc.bytes.subarray(readAt, cut.start), writeAt);
    writeAt += cut.start - readAt;
    readAt = cut.end;
  }
  out.set(doc.bytes.subarray(readAt), writeAt);
  const newPosition = (old: number) =>
    old - cuts.reduce((total, cut) => total + (cut.end <= old ? cut.end - cut.start : 0), 0);

  const outView = viewOf(out);
  for (const { box, removed } of touched) {
    if (box.largeSize || box.toEnd) {
      throw new ImageFormatError("unsupported-storage", `Box '${box.type}' size cannot be rewritten`);
    }
    // Boxes removed entirely (iref) are not in the touched list as owners with sizes to fix.
    if (cuts.some((cut) => cut.start === box.start && cut.end === box.end)) {
      continue;
    }
    outView.setUint32(newPosition(box.start), box.end - box.start - removed, false);
  }
  // Entry counts.
  const iinfCountPos = newPosition(doc.iinf.countPos);
  if (doc.iinf.countSize === 2) {
    outView.setUint16(iinfCountPos, doc.items.size - 1, false);
  } else {
    outView.setUint32(iinfCountPos, doc.items.size - 1, false);
  }
  const ilocCountPos = newPosition(doc.iloc.itemCountPos);
  if (doc.iloc.itemCountSize === 2) {
    outView.setUint16(ilocCountPos, doc.iloc.items.length - 1, false);
  } else {
    outView.setUint32(ilocCountPos, doc.iloc.items.length - 1, false);
  }

  // Rebase the remaining iloc entries and zero the removed XMP bytes.
  const xmpRanges = itemAbsoluteRanges(entry, doc.idat);
  for (const other of doc.iloc.items) {
    if (other.id === id || other.constructionMethod !== 0) {
      continue;
    }
    const deltas = other.extents.map((extent) => {
      const oldAbsolute = other.baseOffset + extent.offset;
      return newPosition(oldAbsolute) - oldAbsolute;
    });
    if (deltas.every((delta) => delta === 0)) {
      continue;
    }
    // abs = base_offset + extent_offset. When every extent moves by the same amount and the
    // item has a base offset, move the base; otherwise move each extent individually.
    if (
      other.baseOffsetFieldPos >= 0 &&
      deltas.every((delta) => delta === deltas[0]) &&
      other.baseOffset + deltas[0] >= 0
    ) {
      writeUint(
        outView,
        newPosition(other.baseOffsetFieldPos),
        doc.iloc.baseOffsetSize,
        other.baseOffset + deltas[0],
        "item base offset",
      );
      continue;
    }
    other.extents.forEach((extent, index) => {
      if (deltas[index] === 0) {
        return;
      }
      if (extent.offsetFieldPos < 0) {
        throw new ImageFormatError("unsupported-storage", "iloc offsets cannot be rewritten");
      }
      writeUint(
        outView,
        newPosition(extent.offsetFieldPos),
        doc.iloc.offsetSize,
        extent.offset + deltas[index],
        "item offset",
      );
    });
  }
  zeroRanges(
    out,
    xmpRanges.map((range) => ({
      start: newPosition(range.start),
      end: newPosition(range.start) + (range.end - range.start),
    })),
  );
  return out;
}

function itemsDigest(doc: HeicDocument, exceptions: Set<number>) {
  const result = new Map<number, Uint8Array>();
  for (const entry of doc.iloc.items) {
    if (!exceptions.has(entry.id)) {
      result.set(entry.id, readItemData(doc, entry.id));
    }
  }
  return result;
}

/**
 * Apply a metadata-only edit and return the new file bytes. The input bytes are
 * never modified. The result is re-parsed and every item that was not edited is
 * compared byte-for-byte with the original before it is returned.
 */
export function editHeicMetadata(doc: HeicDocument, edit: HeicMetadataEdit): Uint8Array {
  let current = doc;
  const exceptions = new Set<number>();

  if (edit.removeXmp && current.xmp) {
    exceptions.add(current.xmp.itemId);
    current = parseHeic(removeXmpItem(current));
  }
  if (edit.exifTiff && current.exif) {
    const exif = current.exif;
    const newPayload = concat(exif.payload.subarray(0, exif.tiffStart), edit.exifTiff);
    if (!bytesEqual(newPayload, exif.payload)) {
      exceptions.add(exif.itemId);
      current = parseHeic(replaceExifItem(current, newPayload));
      const reread = current.exif;
      if (!reread || !bytesEqual(reread.payload, newPayload)) {
        throw new ImageFormatError("malformed", "Edited Exif block failed verification");
      }
    }
  }
  if (current === doc) {
    return doc.bytes.slice();
  }

  const before = itemsDigest(doc, exceptions);
  const after = itemsDigest(current, exceptions);
  for (const [id, data] of before) {
    const other = after.get(id);
    if (!other || !bytesEqual(data, other)) {
      throw new ImageFormatError("malformed", `Item ${id} changed unexpectedly during the metadata edit`);
    }
  }
  if (edit.removeXmp && current.xmp) {
    throw new ImageFormatError("malformed", "XMP removal failed verification");
  }
  return current.bytes;
}

// ---------------------------------------------------------------------------
// Building a new file
// ---------------------------------------------------------------------------

export type NewHeicImage = {
  /** Size of the picture as shown (after the crop, if any). */
  width: number;
  height: number;
  /**
   * Encoders pad the picture to a multiple of the coding block size and trim it back with a
   * clap (clean aperture) property. Give the stored (padded) size and that property's
   * payload to write the same structure; leave out when the coded picture is exactly
   * `width` x `height`.
   */
  coded?: { width: number; height: number; clap: Uint8Array };
  /** Payload of the hvcC property box (without the box header). */
  hvcC: Uint8Array;
  /** Coded image data (length-prefixed NAL units, as stored in an hvc1 item). */
  data: Uint8Array;
  icc?: Uint8Array;
  /** Full Exif item payload: u32 TIFF offset, optional prefix, TIFF. */
  exifPayload?: Uint8Array;
  xmpPacket?: Uint8Array;
};

/** Build the Exif item payload (u32 offset + "Exif\0\0" + TIFF) the way cameras and libheif do. */
export function makeExifItemPayload(tiff: Uint8Array) {
  const prefix = new TextEncoder().encode("Exif\0\0");
  const out = new Uint8Array(4 + prefix.length + tiff.length);
  new DataView(out.buffer).setUint32(0, prefix.length, false);
  out.set(prefix, 4);
  out.set(tiff, 4 + prefix.length);
  return out;
}

export function buildHeic(image: NewHeicImage): Uint8Array {
  type ItemSpec = {
    id: number;
    type: string;
    hidden: boolean;
    contentType?: string;
    data: Uint8Array;
  };
  const items: ItemSpec[] = [{ id: 1, type: "hvc1", hidden: false, data: image.data }];
  if (image.exifPayload) {
    items.push({ id: items.length + 1, type: "Exif", hidden: true, data: image.exifPayload });
  }
  if (image.xmpPacket) {
    items.push({
      id: items.length + 1,
      type: "mime",
      hidden: true,
      contentType: "application/rdf+xml",
      data: image.xmpPacket,
    });
  }

  const ftyp = makeBox(
    "ftyp",
    new ByteWriter().fourcc("heic").u32(0).fourcc("mif1").fourcc("heic").toBytes(),
  );
  const hdlr = makeFullBox(
    "hdlr",
    0,
    0,
    new ByteWriter().u32(0).fourcc("pict").u32(0).u32(0).u32(0).cstring("").toBytes(),
  );
  const pitm = makeFullBox("pitm", 0, 0, new ByteWriter().u16(1).toBytes());
  const iinf = makeFullBox(
    "iinf",
    0,
    0,
    new ByteWriter().u16(items.length).toBytes(),
    ...items.map((item) => {
      const writer = new ByteWriter().u16(item.id).u16(0).fourcc(item.type).cstring("");
      if (item.contentType) {
        writer.cstring(item.contentType);
      }
      return makeFullBox("infe", 2, item.hidden ? 1 : 0, writer.toBytes());
    }),
  );
  const describing = items.slice(1);
  const iref = describing.length
    ? makeFullBox(
        "iref",
        0,
        0,
        ...describing.map((item) =>
          makeBox("cdsc", new ByteWriter().u16(item.id).u16(1).u16(1).toBytes()),
        ),
      )
    : null;

  // Properties: hvcC (essential), ispe, optional clap (essential, before anything else that
  // transforms the picture), pixi, colr.
  const stored = image.coded ?? image;
  const properties: Uint8Array[] = [
    makeBox("hvcC", image.hvcC),
    makeFullBox("ispe", 0, 0, new ByteWriter().u32(stored.width).u32(stored.height).toBytes()),
  ];
  const associations = [
    (1 << 7) | 1, // hvcC, essential
    2, // ispe
  ];
  if (image.coded) {
    properties.push(makeBox("clap", image.coded.clap));
    associations.push((1 << 7) | properties.length);
  }
  properties.push(makeFullBox("pixi", 0, 0, new ByteWriter().u8(3).u8(8).u8(8).u8(8).toBytes()));
  associations.push(properties.length);
  // The coded image is full-range BT.601 YCbCr (what the encoder writes and its VUI declares),
  // so say so explicitly. With an embedded profile the profile defines the colours instead.
  properties.push(
    image.icc
      ? makeBox("colr", concat(new TextEncoder().encode("prof"), image.icc))
      : makeBox(
          "colr",
          new ByteWriter()
            .fourcc("nclx")
            .u16(1) // BT.709 / sRGB primaries
            .u16(13) // sRGB transfer
            .u16(6) // BT.601 matrix, as the JPEG-style RGB conversion uses
            .u8(0x80) // full range
            .toBytes(),
        ),
  );
  associations.push(properties.length);
  const ipco = makeBox("ipco", ...properties);
  const ipma = makeFullBox(
    "ipma",
    0,
    0,
    new ByteWriter().u32(1).u16(1).u8(associations.length).toBytes(),
    Uint8Array.from(associations),
  );
  const iprp = makeBox("iprp", ipco, ipma);

  const ilocFor = (offsets: number[]) =>
    makeFullBox(
      "iloc",
      1,
      0,
      (() => {
        const writer = new ByteWriter().u8(0x44).u8(0x00).u16(items.length);
        items.forEach((item, index) => {
          writer.u16(item.id).u16(0).u16(0).u16(1).u32(offsets[index]).u32(item.data.length);
        });
        return writer.toBytes();
      })(),
    );
  const metaBody = (iloc: Uint8Array) =>
    makeFullBox("meta", 0, 0, hdlr, pitm, iloc, iinf, ...(iref ? [iref] : []), iprp);

  const placeholder = metaBody(ilocFor(items.map(() => 0)));
  const mdatPayloadStart = ftyp.length + placeholder.length + 8;
  const offsets: number[] = [];
  let cursor = mdatPayloadStart;
  for (const item of items) {
    offsets.push(cursor);
    cursor += item.data.length;
  }
  const meta = metaBody(ilocFor(offsets));
  const mdat = makeBox("mdat", ...items.map((item) => item.data));
  return concat(ftyp, meta, mdat);
}

/**
 * Pull the pieces needed to re-wrap an HEVC image out of a single-image HEIC
 * produced by an encoder: coded data, hvcC, the size shown and, when the encoder
 * padded the picture, the stored size and its crop.
 */
export function extractEncodedImage(bytes: Uint8Array): {
  width: number;
  height: number;
  coded?: { width: number; height: number; clap: Uint8Array };
  hvcC: Uint8Array;
  data: Uint8Array;
} {
  const doc = parseHeic(bytes);
  if (doc.image.primaryType !== "hvc1") {
    throw new ImageFormatError("unsupported-feature", "Encoder produced a tiled image");
  }
  if (doc.image.rotation !== 0 || doc.image.mirrored) {
    throw new ImageFormatError("unsupported-feature", "Encoder produced a rotated or mirrored image");
  }
  return {
    width: doc.image.displayWidth,
    height: doc.image.displayHeight,
    ...(doc.image.clap
      ? { coded: { width: doc.image.width, height: doc.image.height, clap: doc.image.clap } }
      : {}),
    hvcC: doc.image.codingConfig,
    data: readItemData(doc, doc.primaryId),
  };
}

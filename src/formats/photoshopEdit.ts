import { md5 } from "@noble/hashes/legacy";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { PHOTOSHOP_HEADER, scanJpegStructure } from "./jpeg";
import {
  decodeText,
  describeDescriptor,
  describeResource,
  getResourceData,
  IPTC_BINARY_NUMBERS,
  IPTC_CODES,
  iptcDateTime,
  IPTC_RESOURCE_ID,
  readIptc,
  readIptcSets,
  Reader,
  readResources,
  type Resource,
} from "./photoshop";
import { ImageFormatError, type ByteRange } from "./types";

// All spans are relative to the original bytes. Rebuild from those bytes on
// every export, so a length change never invalidates another field's offset.
type Patch = ByteRange & { bytes: Uint8Array };
type Encoder = (value: string) => Uint8Array;
type Kind = "text" | "multiline" | "date" | "time" | "hex" | "color";

export type TagField = ByteRange & {
  name: string;
  initial: string;
  value: string;
  encode: Encoder;
  kind: Kind;
  choices?: string[];
};
export type TagRow = {
  label: string;
  group: string;
  summary: string;
  fields: TagField[];
  iptcId?: string;
};
export type EditableResource = {
  block: Resource;
  row: TagRow;
  iptc: TagRow[];
  pathName?: TagField;
};

const utf8 = (value: string) => new TextEncoder().encode(value);
const invalid = (message: string): never => {
  throw new ImageFormatError("unsupported-metadata", message);
};
function join(parts: Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function replace(bytes: Uint8Array, patches: Patch[]) {
  if (!patches.length) return bytes;
  let cursor = 0;
  const parts: Uint8Array[] = [];
  for (const patch of patches.sort((a, b) => a.start - b.start)) {
    parts.push(bytes.subarray(cursor, patch.start), patch.bytes);
    cursor = patch.end;
  }
  return join([...parts, bytes.subarray(cursor)]);
}

function integer(value: string, size: number, signed = false) {
  const n = Number(value);
  const max = 2 ** (8 * size - Number(signed));
  const min = signed ? -max : 0;
  if (!/^[+-]?\d+$/.test(value.trim()) || n < min || n >= max) {
    invalid(`Enter a whole number from ${min} to ${max - 1}.`);
  }
  return Uint8Array.from({ length: size }, (_, i) => (n >>> ((size - i - 1) * 8)) & 255);
}
const u16 = (n: number) => integer(String(n), 2);
const u32 = (n: number) => integer(String(n), 4);
function decimal(value: string) {
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n)) invalid("Enter a finite number.");
  return n;
}
function floating(value: string, size = 8) {
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  const n = decimal(value);
  if (size === 8) view.setFloat64(0, n);
  else if (Number.isFinite(Math.fround(n))) view.setFloat32(0, n);
  else invalid("Number too large.");
  return bytes;
}
function unicode(value: string) {
  const bytes = new Uint8Array(4 + 2 * (value.length + 1));
  const view = new DataView(bytes.buffer);
  view.setUint32(0, value.length + 1);
  for (let i = 0; i < value.length; i++) view.setUint16(4 + i * 2, value.charCodeAt(i));
  return bytes;
}
function pascal(value: string) {
  const bytes = utf8(value);
  if (bytes.length > 255) invalid("Name exceeds 255 bytes.");
  return join([Uint8Array.of(bytes.length), bytes]);
}
const padded = (bytes: Uint8Array) => (bytes.length % 2 ? join([bytes, Uint8Array.of(0)]) : bytes);

function hex(value: string) {
  const digits = value.replace(/\s/g, "");
  if (!/^(?:[\da-f]{2})*$/i.test(digits)) invalid("Enter hexadecimal byte pairs.");
  return hexToBytes(digits);
}
function field(
  start: number,
  end: number,
  value: string,
  encode: Encoder,
  name = "",
  kind: Kind = "text",
  choices?: string[],
): TagField {
  return { start, end, initial: value, value, encode, name, kind, choices };
}
function binary(bytes: Uint8Array, start = 0) {
  return field(start, start + bytes.length, bytesToHex(bytes), hex, "Raw bytes (hex)", "hex");
}

const windows = new TextDecoder("windows-1252");
const latinCodes = new Map(Array.from({ length: 256 }, (_, i) => [windows.decode(Uint8Array.of(i)), i]));
function latin(value: string) {
  return Uint8Array.from(
    Array.from(
      value,
      (c) => latinCodes.get(c) ?? invalid("This character needs UTF-8. Change the IPTC character set to UTF-8."),
    ),
  );
}

export const IPTC_PAIRS = [
  ["2:55", "2:60", "Created"],
  ["2:62", "2:63", "Digital creation"],
  ["1:70", "1:80", "Sent"],
  ["2:30", "2:35", "Release"],
  ["2:37", "2:38", "Expiration"],
  ["2:47", "", "Reference date"],
] as const;
export const validOffset = (value: string) => /^[+-](?:0\d|1\d|2[0-3]):[0-5]\d$/.test(value);
export function validDate(value: string) {
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function iptcField(id: string, bytes: Uint8Array, textEncoder: Encoder): TagField {
  const record = Number(id.split(":")[0]);
  const make = (value: string, encode: Encoder, kind: Kind = "text", choices?: string[]) =>
    field(0, bytes.length, value, encode, "", kind, choices);
  if (bytes.length && bytes.length <= 4 && (IPTC_BINARY_NUMBERS.has(id) || record > 2)) {
    const n = bytes.reduce((total, byte) => total * 256 + byte, 0);
    return make(String(n), (v) => integer(v, bytes.length));
  }
  const text = decodeText(bytes);
  if (id === "1:90") {
    const charset = text === "\x1b%G" ? "UTF-8" : text.replaceAll("\x1b", "ESC ");
    return make(charset, (v) => utf8(v === "UTF-8" ? "\x1b%G" : v.replaceAll("ESC ", "\x1b")), "text", [
      ...new Set([charset, "UTF-8", "ESC -A"]),
    ]);
  }
  const temporal = iptcDateTime(id, text);
  if (temporal?.kind === "date") {
    return make(
      temporal.value,
      (v) => {
        if (!validDate(v)) invalid("Enter a valid date (YYYY-MM-DD).");
        return utf8(v.replaceAll("-", ""));
      },
      "date",
    );
  }
  if (temporal?.kind === "time") {
    return make(
      temporal.value,
      (v) => {
        if (
          !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(v.slice(0, 8)) ||
          (v.length > 8 && !validOffset(v.slice(8)))
        ) {
          invalid("Enter a valid time and an optional offset such as -06:00.");
        }
        return utf8(v.replaceAll(":", ""));
      },
      "time",
    );
  }
  if (record > 2 || ["2:125", "2:202"].includes(id) || /[\0-\x08\x0e-\x1f]/.test(text)) return binary(bytes);
  const codes = IPTC_CODES[id];
  if (codes && codes[text] && !["2:10", "1:60", "2:8"].includes(id)) {
    return make(text, utf8, "text", Object.keys(codes));
  }
  return make(
    text,
    textEncoder,
    text.includes("\n") || ["2:40", "2:120", "2:121"].includes(id) ? "multiline" : "text",
  );
}

function iptcRows(data: Uint8Array) {
  const rows = readIptc(data).map(({ id, label, group, value }): TagRow => ({
    iptcId: id,
    label: `${label} (${id})`,
    group,
    summary: value,
    fields: [],
  }));
  const byId = new Map(rows.map((row) => [row.iptcId, row]));
  const charset = byId.get("1:90");
  const encode = (text: string) => {
    const current = charset?.fields[0]?.value;
    return current && current !== "UTF-8" ? latin(text) : utf8(text);
  };
  for (const { id, bytes, start, end } of readIptcSets(data)) {
    const input = iptcField(id, bytes, encode);
    const encodeValue = input.encode;
    input.start = start;
    input.end = end;
    input.encode = (v) => {
      const payload = encodeValue(v);
      const length = payload.length < 0x8000 ? u16(payload.length) : join([u16(0x8004), u32(payload.length)]);
      return join([data.subarray(start, start + 3), length, payload]);
    };
    byId.get(id)!.fields.push(input);
  }
  return rows;
}

function descriptorFields(data: Uint8Array) {
  const fields: TagField[] = [];
  describeDescriptor(new Reader(data), (path, type, start, end, value) => {
    const add = (v: string, encode: Encoder, choices?: string[]) =>
      fields.push(field(start, end, v, encode, path, v.includes("\n") ? "multiline" : "text", choices));
    switch (type) {
      case "TEXT":
        return add(value, unicode);
      case "long":
        return add(value, (v) => integer(v, 4, true));
      case "comp":
        return add(value, (v) => {
          if (!/^-?\d+$/.test(v) || BigInt.asIntN(64, BigInt(v)) !== BigInt(v))
            invalid("Enter a signed 64-bit integer.");
          const out = new Uint8Array(8);
          new DataView(out.buffer).setBigInt64(0, BigInt(v));
          return out;
        });
      case "bool":
        return add(value, (v) => Uint8Array.of(Number(v === "yes")), ["yes", "no"]);
      case "doub":
        return add(value, floating);
      case "UntF": {
        start += 4;
        const n = new Reader(data.subarray(start)).f64();
        path += value.slice(String(n).length);
        return add(String(n), floating);
      }
      case "enum": {
        const reader = new Reader(data.subarray(start, end));
        reader.take(reader.u32() || 4);
        start += reader.offset;
        const len = reader.u32();
        const key = reader.ascii(len || 4);
        return add(key.trim(), (v) => {
          if (!v || !/^[ -~]+$/.test(v)) invalid("Enter a Photoshop enumeration key.");
          const short = !len && v.length <= 4;
          return join([u32(short ? 0 : v.length), utf8(short ? v.padEnd(4) : v)]);
        });
      }
      case "VlLs":
        return;
      default:
        fields.push({ ...binary(data.subarray(start, end), start), name: path + " (hex)" });
    }
  });
  return fields;
}

function resourceFields(block: Resource, summary: string): TagField[] {
  const { data, id } = block;
  const reader = new Reader(data);
  const make = (v: string, encode: Encoder, name = "", choices?: string[]) =>
    field(0, data.length, v, encode, name, "text", choices);
  if (block.signature !== "8BIM" || summary.endsWith("(could not be decoded)")) return [binary(data)];
  switch (id) {
    case 0x040a:
    case 0x0410:
    case 0x0411:
    case 0x0412: {
      const choices = id === 0x040a ? ["Not marked as copyrighted", "Copyrighted"] : ["No", "Yes"];
      return [
        field(0, 1, choices[data[0] ? 1 : 0], (v) => Uint8Array.of(choices.indexOf(v)), "", "text", choices),
      ];
    }
    case 0x040b:
      return [make(decodeText(data), utf8)];
    case 0x041b:
    case 0x0bb7:
    case 0x03f0: {
      const wide = id === 0x041b;
      const value = wide ? reader.unicode() : reader.pascal();
      return [field(0, reader.offset, value, wide ? unicode : pascal)];
    }
    case 0x040d:
    case 0x0419:
      return [field(0, 4, String(reader.i32()), (v) => integer(v, 4, true), "Degrees")];
    case 0x0400:
    case 0x0414:
    case 0x0416:
    case 0x0417: {
      const size = id === 0x0414 ? 4 : 2;
      return [field(0, size, summary, (v) => integer(v, size))];
    }
    case 0x0425:
      return [
        make(
          bytesToHex(data),
          (v) => {
            const digest = hex(v);
            if (digest.length !== 16) invalid("Enter 32 hexadecimal digits.");
            return digest;
          },
          "Digest (hex)",
        ),
      ];
    case 0x042d: {
      const ids = Array.from({ length: reader.u16() }, reader.u32);
      return [
        make(
          ids.join(", "),
          (v) => {
            const ids = v.trim() ? v.trim().split(/[,\s]+/) : [];
            return join([u16(ids.length), ...ids.map((n) => integer(n, 4))]);
          },
          "Layer IDs, comma separated",
        ),
      ];
    }
    case 0x041e:
    case 0x0415:
    case 0x03ee: {
      const urls = id === 0x041e;
      const count = urls ? reader.u32() : Infinity;
      const wide = id !== 0x03ee;
      const fields: TagField[] = [];
      while (reader.remaining && fields.length < count) {
        if (urls) reader.take(8);
        const start = reader.offset;
        const v = wide ? reader.unicode() : reader.pascal();
        fields.push(
          field(
            start,
            reader.offset,
            v,
            wide ? unicode : pascal,
            `${urls ? "URL" : "Channel"} ${fields.length + 1}`,
          ),
        );
      }
      if (!fields.length) {
        return [
          make(
            "",
            (v) => (urls ? join([u32(1), u32(0), u32(0), unicode(v)]) : wide ? unicode(v) : pascal(v)),
            urls ? "URL" : "Channel",
          ),
        ];
      }
      return fields;
    }
    case 0x03ed: {
      const ppi = (v: string) => integer(String(Math.round(decimal(v) * 65536)), 4, true);
      const x = reader.fixed();
      reader.take(4);
      return [
        field(0, 4, String(x), ppi, "Horizontal ppi"),
        field(8, 12, String(reader.fixed()), ppi, "Vertical ppi"),
      ];
    }
    case 0x0421: {
      reader.take(5);
      const writer = reader.unicode();
      const middle = reader.offset;
      const viewer = reader.unicode();
      return [
        field(5, middle, writer, unicode, "Written by"),
        field(middle, reader.offset, viewer, unicode, "Readable by"),
      ];
    }
    case 0x0406: {
      const q = reader.i16() + 4;
      const formats = ["standard", "optimized", "progressive"];
      const codes = [0, 1, 0x101];
      const format = formats[codes.indexOf(reader.u16())];
      if (!format) return [binary(data)];
      return [
        field(
          0,
          2,
          String(q),
          (v) => {
            if (!/^([0-9]|1[012])$/.test(v)) invalid("Quality must be from 0 to 12.");
            return integer(String(Number(v) - 4), 2, true);
          },
          "Quality (0–12)",
        ),
        field(2, 4, format, (v) => u16(codes[formats.indexOf(v)]), "Format", "text", formats),
      ];
    }
    case 0x03f2: {
      const space = reader.u16();
      if (space === 0) {
        const rgb = Uint8Array.from({ length: 3 }, () => Math.round(reader.u16() / 257));
        return [
          field(
            2,
            8,
            "#" + bytesToHex(rgb),
            (v) => join(Array.from(hex(v.slice(1)), (c) => u16(c * 257))),
            "RGB",
            "color",
          ),
        ];
      }
      const labels: Record<number, string[]> = {
        1: ["Hue (°)", "Saturation (%)", "Brightness (%)"],
        2: ["Cyan (%)", "Magenta (%)", "Yellow (%)", "Black (%)"],
        7: ["Lightness", "a", "b"],
        8: ["Grayscale (%)"],
      };
      if (!labels[space]) return [binary(data)];
      return labels[space].map((name, index) => {
        const signed = space === 7 && index > 0;
        const raw = signed ? reader.i16() : reader.u16();
        const scale = space === 7 || space === 8 ? 100 : 65535 / (space === 1 && !index ? 360 : 100);
        const value = (space === 2 ? 65535 - raw : raw) / scale;
        return field(
          reader.offset - 2,
          reader.offset,
          String(+value.toFixed(4)),
          (v) => {
            const n = Math.round(decimal(v) * scale);
            return integer(String(space === 2 ? 65535 - n : n), 2, signed);
          },
          name,
        );
      });
    }
    case 0x0413: {
      const version = reader.u32();
      const length = reader.u32();
      const settings = reader.take(length);
      const payload = field(
        4,
        reader.offset,
        bytesToHex(settings),
        (v) => {
          const bytes = hex(v);
          return join([u32(bytes.length), bytes]);
        },
        "Screen settings (hex)",
        "hex",
      );
      return [field(0, 4, String(version), (v) => integer(v, 4), "Version"), payload];
    }
    case 0x040e:
    case 0x0431: {
      const version = reader.u32();
      const count = reader.u32();
      const size = reader.remaining / count;
      const fields: TagField[] = [];
      for (let i = 0; i < count; i++) {
        reader.offset = 8 + i * size + (version === 3 ? 4 : 0);
        for (const axis of ["X", "Y"]) {
          const start = reader.offset;
          const n = version === 1 ? reader.fixed() : reader.f32();
          fields.push(
            field(
              start,
              reader.offset,
              String(n),
              (v) => (version === 1 ? integer(String(Math.round(decimal(v) * 65536)), 4, true) : floating(v, 4)),
              `#${i + 1} ${axis}`,
            ),
          );
        }
        const space = reader.u16();
        fields.push(
          field(reader.offset - 2, reader.offset, String(space), (v) => integer(v, 2), `#${i + 1} Color space ID`),
        );
      }
      return fields.length ? fields : [binary(data)];
    }
    case 0x0429:
    case 0x0432:
    case 0x0433:
    case 0x043a:
    case 0x043b: {
      const fields = descriptorFields(data);
      return fields.length ? fields : [binary(data)];
    }
    default:
      return [binary(data)];
  }
}

function encodeRow(row: TagRow, transcode = false) {
  return row.fields
    .filter((f) => f.value !== f.initial || (transcode && f.kind !== "hex" && /[^\x00-\x7f]/.test(f.value)))
    .map((f) => {
      try {
        return { start: f.start, end: f.end, bytes: f.encode(f.value) };
      } catch (error) {
        return invalid(`${row.label} — ${error instanceof Error ? error.message : "Invalid value."}`);
      }
    });
}

export function editPhotoshop(buffer: ArrayBuffer) {
  const original = getResourceData(buffer);
  const resources = readResources(original).map((block): EditableResource => {
    const { id, label, group, value } = describeResource(block);
    const iptc = block.signature === "8BIM" && id === IPTC_RESOURCE_ID ? iptcRows(block.data) : [];
    const pathName = label === "PathInfo" ? field(0, 0, block.name, pascal, "Path name") : undefined;
    const row: TagRow = {
      label: `${label} (0x${id.toString(16).toUpperCase().padStart(4, "0")})`,
      group,
      summary: value,
      fields: [],
    };
    if (!iptc.length) {
      try {
        row.fields = resourceFields(block, value);
      } catch {
        row.fields = [binary(block.data)];
      }
    }
    return { block, row, iptc, pathName };
  });

  function serialize() {
    const changes = new Map<Resource, Uint8Array>();
    for (const { block, iptc, row } of resources) {
      const charset = iptc.find((tag) => tag.iptcId === "1:90")?.fields[0];
      const addUtf8 =
        !charset &&
        iptc.some((tag) =>
          tag.fields.some((f) => f.value !== f.initial && f.kind !== "hex" && /[^\x00-\x7f]/.test(f.value)),
        );
      const transcode = addUtf8 || charset?.value !== charset?.initial;
      const patches = iptc.length ? iptc.flatMap((tag) => encodeRow(tag, transcode)) : encodeRow(row);
      if (addUtf8) {
        // Declare the encoding before application records, including any
        // previously unlabelled Latin text that was converted along with it.
        const start = iptc.find((tag) => !tag.iptcId!.startsWith("1:"))?.fields[0].start ?? 0;
        patches.unshift({ start, end: start, bytes: Uint8Array.of(0x1c, 1, 90, 0, 3, 0x1b, 0x25, 0x47) });
      }
      if (patches.length) changes.set(block, replace(block.data, patches));
    }
    // The MD5 here is Photoshop's compatibility checksum over the exact IIM bytes.
    // A manually edited digest takes precedence. Pair each digest with its own block.
    let packet = resources.find(({ block }) => block.signature === "8BIM" && block.id === IPTC_RESOURCE_ID);
    for (const resource of resources) {
      const { block } = resource;
      if (block.signature !== "8BIM") continue;
      if (block.id === IPTC_RESOURCE_ID) packet = resource;
      if (block.id === 0x0425 && packet && changes.has(packet.block) && !changes.has(block)) {
        changes.set(block, md5(changes.get(packet.block)!));
      }
    }
    const patches: Patch[] = [];
    for (const { block, pathName } of resources) {
      const { start, end, data } = block;
      const renamed = pathName && pathName.value !== pathName.initial;
      if (!renamed && !changes.has(block)) continue;
      const header = renamed
        ? join([original.subarray(start, start + 6), padded(pascal(pathName.value))])
        : original.subarray(start, data.byteOffset - 4);
      const payload = changes.get(block) ?? data;
      patches.push({ start, end, bytes: join([header, u32(payload.length), padded(payload)]) });
    }
    return replace(original, patches);
  }

  function write(buffer: ArrayBuffer) {
    const data = serialize();
    if (data === original) return buffer;
    const bytes = new Uint8Array(buffer);
    const ranges = scanJpegStructure(buffer).metadataRanges.filter(({ start }) => bytes[start + 1] === 0xed);
    if (!ranges.length) invalid("Photoshop data is missing from this JPEG.");
    const parts: Uint8Array[] = [];
    const limit = 65533 - PHOTOSHOP_HEADER.length;
    for (let offset = 0; offset < data.length; offset += limit) {
      const part = data.subarray(offset, offset + limit);
      parts.push(u16(0xffed), u16(2 + PHOTOSHOP_HEADER.length + part.length), PHOTOSHOP_HEADER, part);
    }
    return replace(
      bytes,
      ranges.map((range, i) => ({ ...range, bytes: i ? new Uint8Array() : join(parts) })),
    ).buffer as ArrayBuffer;
  }
  return { resources, write };
}

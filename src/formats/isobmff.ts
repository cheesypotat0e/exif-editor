/*
 * Minimal, strict ISO base media file format (ISOBMFF) helpers used by the HEIC
 * module. Everything is bounds-checked: any inconsistency raises an
 * ImageFormatError("malformed") instead of being guessed around.
 */
import { ImageFormatError } from "./types";

export type Box = {
  type: string;
  /** Offset of the box header in the file. */
  start: number;
  /** One past the last byte of the box. */
  end: number;
  headerSize: number;
  payloadStart: number;
  /** True when the box declared size 0 (extends to the end of its container). */
  toEnd: boolean;
  /** True when the box uses the 64-bit largesize header. */
  largeSize: boolean;
};

export function malformed(message: string): never {
  throw new ImageFormatError("malformed", message);
}

export function readFourcc(bytes: Uint8Array, offset: number) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

export function viewOf(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Parse the boxes laid out back to back in [start, end). The range must be
 * covered exactly: trailing bytes that do not form a box are an error.
 */
export function parseBoxes(
  bytes: Uint8Array,
  start: number,
  end: number,
  options: { allowSizeToEnd?: boolean; context?: string } = {},
): Box[] {
  const view = viewOf(bytes);
  const context = options.context ?? "file";
  const boxes: Box[] = [];
  let position = start;
  while (position < end) {
    if (end - position < 8) {
      malformed(`Truncated box header in ${context}`);
    }
    let size = view.getUint32(position, false);
    const type = readFourcc(bytes, position + 4);
    let headerSize = 8;
    let largeSize = false;
    let toEnd = false;
    if (size === 1) {
      if (end - position < 16) {
        malformed(`Truncated 64-bit box header in ${context}`);
      }
      const high = view.getUint32(position + 8, false);
      const low = view.getUint32(position + 12, false);
      if (high > 0x1fffff) {
        malformed(`Box size too large in ${context}`);
      }
      size = high * 0x100000000 + low;
      headerSize = 16;
      largeSize = true;
    } else if (size === 0) {
      if (!options.allowSizeToEnd) {
        malformed(`Box '${type}' extends to end of container in ${context}`);
      }
      size = end - position;
      toEnd = true;
    }
    if (type === "uuid") {
      headerSize += 16;
    }
    if (size < headerSize) {
      malformed(`Box '${type}' is smaller than its header in ${context}`);
    }
    if (position + size > end) {
      malformed(`Box '${type}' overruns its container in ${context}`);
    }
    boxes.push({
      type,
      start: position,
      end: position + size,
      headerSize,
      payloadStart: position + headerSize,
      toEnd,
      largeSize,
    });
    position += size;
  }
  return boxes;
}

/** Bounds-checked sequential reader over a byte range. */
export class Reader {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  position: number;
  readonly end: number;
  private readonly context: string;

  constructor(bytes: Uint8Array, start: number, end: number, context: string) {
    this.bytes = bytes;
    this.view = viewOf(bytes);
    this.position = start;
    this.end = end;
    this.context = context;
  }

  private need(count: number) {
    if (count < 0 || this.position + count > this.end) {
      malformed(`Truncated ${this.context}`);
    }
  }

  u8() {
    this.need(1);
    return this.view.getUint8(this.position++);
  }

  u16() {
    this.need(2);
    const value = this.view.getUint16(this.position, false);
    this.position += 2;
    return value;
  }

  u32() {
    this.need(4);
    const value = this.view.getUint32(this.position, false);
    this.position += 4;
    return value;
  }

  /** Unsigned integer of `size` bytes (0, 4 or 8 as used by iloc); values above 2^53 are rejected. */
  uint(size: number) {
    if (size === 0) {
      return 0;
    }
    if (size === 4) {
      return this.u32();
    }
    if (size === 8) {
      const high = this.u32();
      const low = this.u32();
      if (high > 0x1fffff) {
        malformed(`Value too large in ${this.context}`);
      }
      return high * 0x100000000 + low;
    }
    return malformed(`Unsupported integer size ${size} in ${this.context}`);
  }

  skip(count: number) {
    this.need(count);
    this.position += count;
  }

  fourcc() {
    this.need(4);
    const value = readFourcc(this.bytes, this.position);
    this.position += 4;
    return value;
  }

  cstring() {
    let end = this.position;
    while (end < this.end && this.bytes[end] !== 0) {
      end++;
    }
    if (end >= this.end) {
      malformed(`Unterminated string in ${this.context}`);
    }
    const text = new TextDecoder("utf-8").decode(
      this.bytes.subarray(this.position, end),
    );
    this.position = end + 1;
    return text;
  }

  get remaining() {
    return this.end - this.position;
  }
}

/** Read the version/flags header of a full box. */
export function readFullBoxHeader(bytes: Uint8Array, box: Box) {
  if (box.payloadStart + 4 > box.end) {
    malformed(`Truncated full box header in '${box.type}'`);
  }
  const view = viewOf(bytes);
  const word = view.getUint32(box.payloadStart, false);
  return { version: word >>> 24, flags: word & 0xffffff, bodyStart: box.payloadStart + 4 };
}

/** Big-endian byte writer for building boxes. */
export class ByteWriter {
  private chunks: number[] = [];

  u8(value: number) {
    this.chunks.push(value & 0xff);
    return this;
  }

  u16(value: number) {
    this.chunks.push((value >>> 8) & 0xff, value & 0xff);
    return this;
  }

  u32(value: number) {
    this.chunks.push(
      (value >>> 24) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    );
    return this;
  }

  fourcc(value: string) {
    for (let index = 0; index < 4; index++) {
      this.chunks.push(value.charCodeAt(index) & 0xff);
    }
    return this;
  }

  cstring(value: string) {
    this.bytes(new TextEncoder().encode(value));
    this.chunks.push(0);
    return this;
  }

  bytes(value: Uint8Array) {
    for (const byte of value) {
      this.chunks.push(byte);
    }
    return this;
  }

  get length() {
    return this.chunks.length;
  }

  toBytes() {
    return Uint8Array.from(this.chunks);
  }
}

/** Serialize a box with a 32-bit size. */
export function makeBox(type: string, ...payload: Uint8Array[]) {
  const length = payload.reduce((total, part) => total + part.length, 0);
  if (8 + length > 0xffffffff) {
    throw new ImageFormatError("unsupported-feature", `Box '${type}' is too large`);
  }
  const out = new Uint8Array(8 + length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 8 + length, false);
  for (let index = 0; index < 4; index++) {
    out[4 + index] = type.charCodeAt(index);
  }
  let offset = 8;
  for (const part of payload) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function makeFullBox(
  type: string,
  version: number,
  flags: number,
  ...payload: Uint8Array[]
) {
  const header = new Uint8Array(4);
  header[0] = version;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return makeBox(type, header, ...payload);
}

export function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

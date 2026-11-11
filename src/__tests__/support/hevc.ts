/**
 * Test support: turn the coded image of a single-image HEIC into a raw HEVC
 * (Annex B) stream so it can be decoded by a decoder that shares no code with
 * the one used by the app (FFmpeg's native HEVC decoder).
 */
import { parseHeic, readItemData } from "../../formats/heic";

const START_CODE = [0, 0, 0, 1];

export type HvccSummary = {
  lengthSize: number;
  chromaFormat: number;
  bitDepthLuma: number;
  bitDepthChroma: number;
  parameterSets: Uint8Array[];
};

export function parseHvcc(hvcc: Uint8Array): HvccSummary {
  if (hvcc[0] !== 1) {
    throw new Error(`Unexpected hvcC version ${hvcc[0]}`);
  }
  const view = new DataView(hvcc.buffer, hvcc.byteOffset, hvcc.byteLength);
  const lengthSize = (hvcc[21] & 3) + 1;
  const arrayCount = hvcc[22];
  let offset = 23;
  const parameterSets: Uint8Array[] = [];
  for (let array = 0; array < arrayCount; array++) {
    offset += 1; // completeness + NAL unit type
    const count = view.getUint16(offset, false);
    offset += 2;
    for (let index = 0; index < count; index++) {
      const length = view.getUint16(offset, false);
      offset += 2;
      parameterSets.push(hvcc.subarray(offset, offset + length));
      offset += length;
    }
  }
  return {
    lengthSize,
    chromaFormat: hvcc[16] & 3,
    bitDepthLuma: (hvcc[17] & 7) + 8,
    bitDepthChroma: (hvcc[18] & 7) + 8,
    parameterSets,
  };
}

/** Annex B stream (parameter sets followed by the coded slices) of a single hvc1 image. */
export function heicToAnnexB(heic: Uint8Array): Uint8Array {
  const doc = parseHeic(heic);
  if (doc.image.primaryType !== "hvc1") {
    throw new Error("Only single hvc1 images can be converted to a raw stream");
  }
  const config = parseHvcc(doc.image.codingConfig);
  const data = readItemData(doc, doc.primaryId);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const chunks: Uint8Array[] = [];
  for (const parameterSet of config.parameterSets) {
    chunks.push(Uint8Array.from(START_CODE), parameterSet);
  }
  let offset = 0;
  while (offset < data.length) {
    let length = 0;
    for (let index = 0; index < config.lengthSize; index++) {
      length = length * 256 + view.getUint8(offset + index);
    }
    offset += config.lengthSize;
    if (length === 0 || offset + length > data.length) {
      throw new Error("Corrupt NAL unit length");
    }
    chunks.push(Uint8Array.from(START_CODE), data.subarray(offset, offset + length));
    offset += length;
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

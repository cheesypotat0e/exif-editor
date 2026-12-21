/** @jest-environment node */
/** The PNG colour profile (iCCP) round trip, which needs the stream (de)compression APIs. */
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import { editPngMetadata, getPngIccProfile, makeChunk, makeIccpData, parsePng, PNG_SIGNATURE } from "../formats/png";
import { closeExiftool, readTags } from "./support/exiftool";

const PROFILE = new Uint8Array(fs.readFileSync(path.join(__dirname, "fixtures", "heic", "p3like.icc")));

function tinyPng() {
  const ihdr = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const parts = [
    Uint8Array.from(PNG_SIGNATURE),
    makeChunk("IHDR", ihdr),
    makeChunk("sRGB", new Uint8Array([0])),
    makeChunk("IDAT", new Uint8Array(zlib.deflateSync(Buffer.from([0, 255, 0, 0])))),
    makeChunk("IEND", new Uint8Array()),
  ];
  return new Uint8Array(Buffer.concat(parts));
}

afterAll(closeExiftool);

it("attaches a colour profile in place of other colour chunks and reads it back", async () => {
  const output = editPngMetadata(parsePng(tinyPng()), { iccp: await makeIccpData(PROFILE) });
  const doc = parsePng(output);
  expect(doc.chunks.map((chunk) => chunk.type)).toEqual(["IHDR", "iCCP", "IDAT", "IEND"]);
  expect(await getPngIccProfile(doc)).toEqual(PROFILE);
  const tags = await readTags(output, ".png", ["ICC_Profile:ProfileDescription"]);
  expect(tags["ExifTool:Validate"]).toBe("0 0 0");
  expect(tags["ICC_Profile:ProfileDescription"]).toBe("Review P3-like");
});

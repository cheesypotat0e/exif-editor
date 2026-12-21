/**
 * Independent metadata reader: ExifTool (via exiftool-vendored, which bundles
 * the Perl implementation). It shares no code with the app's parsers.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as timers from "timers";
import { ExifTool } from "exiftool-vendored";

let instance: ExifTool | undefined;

/**
 * ExifTool's process manager makes Node timers for its tasks and cancels them with the global
 * `clearTimeout`. Under the jsdom test environment that global only knows jsdom's own timer ids,
 * so every task's 30 s timer would stay alive and keep the jest worker from exiting. Let it
 * cancel Node timers as well.
 */
function letClearTimeoutCancelNodeTimers() {
  const original = globalThis.clearTimeout;
  if (typeof window === "undefined" || "cancelsNodeTimers" in original) {
    return;
  }
  const clearTimeout = (id?: Parameters<typeof original>[0]) =>
    typeof id === "object" && id !== null ? timers.clearTimeout(id) : original(id);
  globalThis.clearTimeout = Object.assign(clearTimeout, { cancelsNodeTimers: true }) as typeof original;
}

function exiftool() {
  letClearTimeoutCancelNodeTimers();
  instance ??= new ExifTool({ maxProcs: 1, taskTimeoutMillis: 30_000 });
  return instance;
}

export async function closeExiftool() {
  await instance?.end();
  instance = undefined;
}

export type RawTags = Record<string, unknown>;

/**
 * Read the given tags (group-qualified keys such as "IFD0:Orientation") and
 * ExifTool's own verdict on the file's structure (`Validate` is "OK" or a count
 * of warnings/errors) from in-memory bytes.
 */
export async function readTags(bytes: Uint8Array, extension: ".heic" | ".jpg" | ".png", tags: string[] = []): Promise<RawTags> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "exif-editor-test-"));
  const file = path.join(directory, `file${extension}`);
  fs.writeFileSync(file, bytes);
  try {
    return await exiftool().readRaw(file, [
      "-G1",
      "-n",
      "-validate",
      "-warning",
      "-a",
      ...tags.map((tag) => `-${tag}`),
    ]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** The tags most tests care about, with ExifTool's group names. */
export const COMMON_TAGS = [
  "Make",
  "Model",
  "Software",
  "Orientation",
  "DateTimeOriginal",
  "CreateDate",
  "ModifyDate",
  "OffsetTimeOriginal",
  "ExifImageWidth",
  "ExifImageHeight",
  "GPSLatitude",
  "GPSLatitudeRef",
  "GPSLongitude",
  "GPSLongitudeRef",
  "GPSAltitude",
  "CreatorTool",
  "ProfileDescription",
  "Composite:GPSLatitude",
  "Composite:GPSLongitude",
  "Rotation",
];

/*
 * The HEIC codec files the app loads on demand from `codecs/`, and where they
 * come from. Shared by the production build (copies them into dist/codecs) and
 * the dev server (serves them from node_modules), so both expose the same URLs.
 *
 * The codec scripts are deliberately NOT bundled into the app: they are
 * LGPL-3.0 libraries that must stay replaceable, and they are about 3.5 MB that
 * JPEG-only users never need. See THIRD_PARTY_NOTICES.md.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const libheifDir = dirname(require.resolve("libheif-js/package.json"));
const elheifDir = dirname(require.resolve("elheif/package.json"));

/** `url` is relative to `codecs/`. */
export const CODEC_ASSETS = [
  // Executable code: must match the paths in src/codecs/heicClient.ts.
  { url: "libheif-bundle.js", file: join(libheifDir, "libheif-wasm", "libheif-bundle.js") },
  { url: "elheif-wasm.js", file: join(elheifDir, "pkg", "elheif-wasm.js") },
  // Licence texts and notice that travel with the code.
  { url: "LICENSE-libheif.txt", file: join(libheifDir, "libheif-wasm", "LICENSE") },
  { url: "LICENSE-elheif.txt", file: join(elheifDir, "LICENSE") },
  {
    url: "NOTICE.md",
    file: join(dirname(fileURLToPath(import.meta.url)), "..", "THIRD_PARTY_NOTICES.md"),
  },
];

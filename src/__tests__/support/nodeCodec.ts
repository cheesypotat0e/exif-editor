/**
 * Runs the real HEIC decoder (libheif-js) and encoder (elheif) in-process so
 * tests exercise the same WebAssembly the app ships. Node only.
 */
import * as fs from "fs";
import * as path from "path";
import type { HeicCodec } from "../../codecs/heicClient";
import {
  decodeHeic,
  encodeHevc,
  resolveElheif,
  resolveLibheif,
  type ElheifInit,
  type ElheifModule,
  type LibheifModule,
} from "../../codecs/heicCodec";

let libheif: Promise<LibheifModule> | undefined;
let elheif: Promise<ElheifModule> | undefined;

export function loadLibheif() {
  libheif ??= resolveLibheif(require("libheif-js/wasm-bundle.js"));
  return libheif;
}

export function loadElheif() {
  elheif ??= (async () => {
    const script = path.join(path.dirname(require.resolve("elheif/package.json")), "pkg", "elheif-wasm.js");
    // Evaluated in the test's own realm (not vm.runInThisContext, which would use Jest's outer realm).
    new Function(fs.readFileSync(script, "utf8"))();
    return resolveElheif((globalThis as unknown as Record<string, ElheifInit>).__init__ELHEIF_MODULE);
  })();
  return elheif;
}

export function createNodeCodec(): HeicCodec {
  return {
    async decode(bytes) {
      return decodeHeic(await loadLibheif(), bytes);
    },
    async encode(pixels) {
      return encodeHevc(await loadElheif(), pixels);
    },
  };
}

/*
 * Worker that runs the HEIC decoder (libheif-js) and encoder (elheif). The
 * codec scripts are not part of this bundle: the page fetches them (so the
 * service worker can cache them) and hands over their text on first use.
 */
import { ImageFormatError, type ImageFormatErrorCode } from "../formats/types";
import type { PixelBuffer } from "../render/pipeline";
import {
  decodeHeic,
  encodeHevc,
  resolveElheif,
  resolveLibheif,
  type ElheifInit,
  type ElheifModule,
  type EncodedHevc,
  type LibheifModule,
} from "./heicCodec";

declare function importScripts(...urls: string[]): void;

export type CodecName = "decoder" | "encoder";

export type HeicWorkerRequest =
  | { id: number; op: "load"; codec: CodecName; source: string }
  | { id: number; op: "decode"; bytes: Uint8Array }
  | { id: number; op: "encode"; pixels: PixelBuffer };

export type HeicWorkerResponse =
  | { id: number; ok: true; pixels?: PixelBuffer; encoded?: EncodedHevc }
  | { id: number; ok: false; code: ImageFormatErrorCode; message: string };

let libheif: LibheifModule | undefined;
let elheif: ElheifModule | undefined;

function evaluate(source: string) {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    importScripts(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function handle(request: HeicWorkerRequest): Promise<HeicWorkerResponse> {
  const scope = self as unknown as Record<string, unknown>;
  switch (request.op) {
    case "load":
      evaluate(request.source);
      if (request.codec === "decoder") {
        libheif = await resolveLibheif(scope.libheif);
      } else {
        elheif = await resolveElheif(scope.__init__ELHEIF_MODULE as ElheifInit | undefined);
      }
      return { id: request.id, ok: true };
    case "decode": {
      if (!libheif) {
        throw new ImageFormatError("codec-unavailable", "The HEIC decoder is not loaded");
      }
      return { id: request.id, ok: true, pixels: await decodeHeic(libheif, request.bytes) };
    }
    case "encode": {
      if (!elheif) {
        throw new ImageFormatError("codec-unavailable", "The HEIC encoder is not loaded");
      }
      return { id: request.id, ok: true, encoded: encodeHevc(elheif, request.pixels) };
    }
  }
}

self.addEventListener("message", (event: MessageEvent<HeicWorkerRequest>) => {
  const request = event.data;
  void (async () => {
    try {
      const response = await handle(request);
      const transfer: Transferable[] = [];
      if (response.ok && response.pixels) {
        transfer.push(response.pixels.data.buffer);
      }
      if (response.ok && response.encoded) {
        transfer.push(response.encoded.data.buffer, response.encoded.hvcC.buffer);
      }
      self.postMessage(response, { transfer });
    } catch (error) {
      const response: HeicWorkerResponse = {
        id: request.id,
        ok: false,
        code: error instanceof ImageFormatError ? error.code : "decode-failed",
        message: error instanceof Error ? error.message : String(error),
      };
      self.postMessage(response);
    }
  })();
});

export {};

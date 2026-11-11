/*
 * Main-thread access to the HEIC codec. The codec scripts (about 3.5 MB) are
 * loaded on first use rather than with the page, so JPEG-only use costs
 * nothing. They are fetched through the service worker, which caches them for
 * offline use; the page keeps no copy of their code.
 */
import { ImageFormatError } from "../formats/types";
import type { PixelBuffer } from "../render/pipeline";
import type { EncodedHevc } from "./heicCodec";
import HeicWorker from "./heicWorker?worker&inline";
import type { CodecName, HeicWorkerRequest, HeicWorkerResponse } from "./heicWorker";

export interface HeicCodec {
  decode(bytes: Uint8Array): Promise<PixelBuffer>;
  /** Takes ownership of `pixels.data`. */
  encode(pixels: PixelBuffer): Promise<EncodedHevc>;
}

const SCRIPT_PATHS: Record<CodecName, string> = {
  decoder: "codecs/libheif-bundle.js",
  encoder: "codecs/elheif-wasm.js",
};
/** The codec holds tens of megabytes of WebAssembly memory; release it when idle. */
const IDLE_TIMEOUT_MS = 20_000;

const OFFLINE_MESSAGE =
  "The HEIC codec could not be loaded. Connect to the internet once so it can be downloaded and cached for offline use.";

async function fetchScript(codec: CodecName) {
  let response: Response;
  try {
    response = await fetch(new URL(SCRIPT_PATHS[codec], document.baseURI).href);
  } catch {
    throw new ImageFormatError("codec-unavailable", OFFLINE_MESSAGE);
  }
  if (!response.ok) {
    throw new ImageFormatError("codec-unavailable", OFFLINE_MESSAGE);
  }
  return response.text();
}

type Pending = {
  resolve: (response: Extract<HeicWorkerResponse, { ok: true }>) => void;
  reject: (error: Error) => void;
};

class WorkerHeicCodec implements HeicCodec {
  private worker: Worker | null = null;
  private pending = new Map<number, Pending>();
  private loaded = new Set<CodecName>();
  private loading = new Map<CodecName, Promise<void>>();
  private sequence = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  private reset(error: Error) {
    this.worker?.terminate();
    this.worker = null;
    this.loaded.clear();
    this.loading.clear();
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
  }

  private getWorker() {
    if (this.worker) {
      return this.worker;
    }
    let worker: Worker;
    try {
      worker = new HeicWorker();
    } catch {
      throw new ImageFormatError(
        "codec-unavailable",
        "This browser cannot run the HEIC codec (web workers are unavailable)",
      );
    }
    worker.addEventListener("message", (event: MessageEvent<HeicWorkerResponse>) => {
      const response = event.data;
      const entry = this.pending.get(response.id);
      if (!entry) {
        return;
      }
      this.pending.delete(response.id);
      if (response.ok) {
        entry.resolve(response);
      } else {
        entry.reject(new ImageFormatError(response.code, response.message));
      }
      this.scheduleIdleStop();
    });
    worker.addEventListener("error", (event) => {
      this.reset(
        new ImageFormatError(
          "codec-unavailable",
          event.message || "The HEIC codec stopped unexpectedly",
        ),
      );
    });
    this.worker = worker;
    return worker;
  }

  private scheduleIdleStop() {
    clearTimeout(this.idleTimer);
    if (this.pending.size === 0 && this.loading.size === 0) {
      this.idleTimer = setTimeout(
        () => this.reset(new ImageFormatError("codec-unavailable", "The HEIC codec was stopped while idle")),
        IDLE_TIMEOUT_MS,
      );
    }
  }

  private send(
    request: DistributiveOmit<HeicWorkerRequest, "id">,
    transfer: Transferable[] = [],
  ) {
    clearTimeout(this.idleTimer);
    const worker = this.getWorker();
    const id = ++this.sequence;
    return new Promise<Extract<HeicWorkerResponse, { ok: true }>>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ ...request, id }, { transfer });
    });
  }

  private ensureLoaded(codec: CodecName) {
    if (this.loaded.has(codec)) {
      return Promise.resolve();
    }
    let loading = this.loading.get(codec);
    if (!loading) {
      loading = (async () => {
        const source = await fetchScript(codec);
        await this.send({ op: "load", codec, source });
        this.loaded.add(codec);
      })().finally(() => {
        this.loading.delete(codec);
      });
      this.loading.set(codec, loading);
    }
    return loading;
  }

  async decode(bytes: Uint8Array) {
    await this.ensureLoaded("decoder");
    const copy = bytes.slice();
    const response = await this.send({ op: "decode", bytes: copy }, [copy.buffer]);
    if (!response.pixels) {
      throw new ImageFormatError("decode-failed", "The HEIC decoder returned no image");
    }
    return response.pixels;
  }

  async encode(pixels: PixelBuffer) {
    await this.ensureLoaded("encoder");
    const response = await this.send({ op: "encode", pixels }, [pixels.data.buffer]);
    if (!response.encoded) {
      throw new ImageFormatError("encode-failed", "The HEIC encoder returned no image");
    }
    return response.encoded;
  }
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

let shared: HeicCodec | null = null;
let override: HeicCodec | null = null;

export function getHeicCodec(): HeicCodec {
  return override ?? (shared ??= new WorkerHeicCodec());
}

/** Tests replace the worker-backed codec with one that runs in-process. */
export function setHeicCodecForTesting(codec: HeicCodec | null) {
  override = codec;
}

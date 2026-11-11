/**
 * Where a render job runs: in the inline worker when there is one, on the main
 * thread otherwise (no Worker, a blocked or failing worker), and what the main
 * thread host does with canvases, JPEG encoding and decoding without
 * createImageBitmap.
 */
import type { PixelBuffer, RenderHost, RenderJob, RenderRequest, RenderResult } from "../render/pipeline";

/* eslint-disable @typescript-eslint/no-explicit-any */

jest.mock("../render/pipeline", () => ({ runRenderJob: jest.fn() }));

// The worker itself cannot run here: stand in for the inline worker class with one that answers as told.
type Behaviour = "reply" | "reply-with-error" | "fail" | "silent" | "throw";
jest.mock("../imageWorker?worker&inline", () => {
  const instances: any[] = [];
  const control: { behaviour: string; result: unknown } = { behaviour: "reply", result: undefined };
  class FakeWorker {
    listeners: Record<string, Array<(event: any) => void>> = {};
    terminate = jest.fn();
    posted: unknown[] = [];
    constructor() {
      if (control.behaviour === "throw") {
        throw new Error("Workers are blocked");
      }
      instances.push(this);
    }
    addEventListener(type: string, listener: (event: any) => void) {
      (this.listeners[type] ??= []).push(listener);
    }
    emit(type: string, event: unknown) {
      (this.listeners[type] ?? []).forEach((listener) => listener(event));
    }
    postMessage(request: { id: number }) {
      this.posted.push(request);
      queueMicrotask(() => {
        if (control.behaviour === "reply") {
          this.emit("message", { data: { id: request.id + 1000, result: "someone else's" } });
          this.emit("message", { data: { id: request.id, result: control.result } });
        } else if (control.behaviour === "reply-with-error") {
          this.emit("message", { data: { id: request.id, error: "decode exploded" } });
        } else if (control.behaviour === "fail") {
          this.emit("error", { message: "" });
        }
      });
    }
  }
  return { __esModule: true, default: FakeWorker, instances, control };
});

import * as client from "../render/client";
import { runRenderJob } from "../render/pipeline";
import { blobToBuffer } from "./support/builders";

const textOf = async (blob: Blob) => new TextDecoder().decode(await blobToBuffer(blob));

const runOnMainThread = jest.mocked(runRenderJob);
const fake = jest.requireMock("../imageWorker?worker&inline") as {
  instances: Array<{ terminate: jest.Mock; posted: RenderRequest[]; listeners: Record<string, unknown[]> }>;
  control: { behaviour: Behaviour; result: RenderResult | undefined };
};

const job: RenderJob = { source: { kind: "encoded", blob: new Blob(["jpeg"]) }, width: 8, height: 6 };
const pixels: PixelBuffer = { width: 1, height: 1, data: new Uint8ClampedArray(4) };
const mainThreadJpeg = new Blob(["from the main thread"], { type: "image/jpeg" });

beforeEach(() => {
  fake.instances.length = 0;
  fake.control.behaviour = "reply";
  fake.control.result = { kind: "jpeg", blob: new Blob(["from the worker"], { type: "image/jpeg" }) };
  runOnMainThread.mockReset();
  runOnMainThread.mockResolvedValue({ kind: "jpeg", blob: mainThreadJpeg });
  (globalThis as any).Worker = class {};
});

afterEach(() => {
  delete (globalThis as any).Worker;
});

describe("running a render job", () => {
  it("runs in the worker, and ends the worker afterwards", async () => {
    const blob = await client.renderJpeg(job, 0.9);

    expect(await textOf(blob)).toBe("from the worker");
    expect(fake.instances).toHaveLength(1);
    expect(fake.instances[0].posted).toEqual([{ id: expect.any(Number), job, output: { kind: "jpeg", quality: 0.9 } }]);
    expect(fake.instances[0].terminate).toHaveBeenCalled();
    expect(runOnMainThread).not.toHaveBeenCalled();
  });

  it("hands back pixels the same way", async () => {
    fake.control.result = { kind: "pixels", pixels };

    expect(await client.renderPixels(job)).toBe(pixels);
    expect(fake.instances[0].posted[0].output).toEqual({ kind: "pixels" });
  });

  it("runs on the main thread when there is no Worker at all", async () => {
    delete (globalThis as any).Worker;

    const blob = await client.renderJpeg(job, 0.8);

    expect(blob).toBe(mainThreadJpeg);
    expect(fake.instances).toHaveLength(0);
    expect(runOnMainThread).toHaveBeenCalledWith(job, { kind: "jpeg", quality: 0.8 }, expect.any(Object));
  });

  it("runs on the main thread when the worker cannot be created", async () => {
    fake.control.behaviour = "throw";

    expect(await client.renderJpeg(job, 0.8)).toBe(mainThreadJpeg);
    expect(runOnMainThread).toHaveBeenCalledTimes(1);
  });

  it("runs on the main thread when the worker reports a failure", async () => {
    fake.control.behaviour = "reply-with-error";

    expect(await client.renderJpeg(job, 0.8)).toBe(mainThreadJpeg);
    expect(runOnMainThread).toHaveBeenCalledTimes(1);
    expect(fake.instances[0].terminate).toHaveBeenCalled();
  });

  it("runs on the main thread when the worker itself breaks", async () => {
    fake.control.behaviour = "fail";

    expect(await client.renderJpeg(job, 0.8)).toBe(mainThreadJpeg);
    expect(runOnMainThread).toHaveBeenCalledTimes(1);
  });

  it("does not hide a failure of the main-thread run", async () => {
    delete (globalThis as any).Worker;
    runOnMainThread.mockRejectedValue(new Error("Unable to encode resized JPEG"));

    await expect(client.renderJpeg(job, 0.8)).rejects.toThrow("Unable to encode resized JPEG");
  });

  it("refuses an answer of the wrong kind", async () => {
    fake.control.result = { kind: "pixels", pixels };
    await expect(client.renderJpeg(job, 0.8)).rejects.toThrow("Unexpected render result");

    fake.control.result = { kind: "jpeg", blob: new Blob([]) };
    await expect(client.renderPixels(job)).rejects.toThrow("Unexpected render result");
  });

  describe("previews that are replaced by newer ones", () => {
    it("ends the older worker and rejects the older render with an abort, without re-running it", async () => {
      const slot: client.PreviewJobSlot = {};
      fake.control.behaviour = "silent";
      const older = client.renderJpeg(job, 0.5, slot);
      const olderAssertion = expect(older).rejects.toMatchObject({ name: "AbortError" });
      await Promise.resolve();
      expect(slot.previewJob).toBeDefined();

      fake.control.behaviour = "reply";
      const newer = await client.renderJpeg(job, 0.5, slot);

      await olderAssertion;
      expect(fake.instances).toHaveLength(2);
      expect(fake.instances[0].terminate).toHaveBeenCalled();
      expect(await textOf(newer)).toBe("from the worker");
      expect(runOnMainThread).not.toHaveBeenCalled();
      expect(slot.previewJob).toBeUndefined();
    });
  });
});

describe("the main-thread host", () => {
  async function host() {
    delete (globalThis as any).Worker;
    await client.renderJpeg(job, 0.8);
    return runOnMainThread.mock.calls[0][2] as RenderHost;
  }

  it("makes real canvases of the requested size", async () => {
    const canvas = (await host()).createCanvas(7, 5) as HTMLCanvasElement;

    expect(canvas).toBeInstanceOf(HTMLCanvasElement);
    expect({ width: canvas.width, height: canvas.height }).toEqual({ width: 7, height: 5 });
  });

  it("encodes a canvas as JPEG at the given quality", async () => {
    const toBlob = jest.fn((callback: BlobCallback, type?: string, quality?: number) => {
      callback(new Blob([`${type} ${quality}`], { type }));
    });
    const canvas = { toBlob } as unknown as HTMLCanvasElement;

    const blob = await (await host()).encodeJpeg(canvas, 0.7);

    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), "image/jpeg", 0.7);
    expect(await textOf(blob)).toBe("image/jpeg 0.7");
  });

  it("reports a canvas that could not be encoded", async () => {
    const canvas = { toBlob: (callback: BlobCallback) => callback(null) } as unknown as HTMLCanvasElement;

    await expect((await host()).encodeJpeg(canvas, 0.7)).rejects.toThrow("Unable to encode resized JPEG");
  });

  describe("decoding without createImageBitmap", () => {
    let revoked: string[];
    let decoded: Array<{ src: string }>;

    beforeEach(() => {
      revoked = [];
      decoded = [];
      (URL as any).createObjectURL = jest.fn(() => "blob:mock/1");
      (URL as any).revokeObjectURL = jest.fn((url: string) => revoked.push(url));
      Object.defineProperty(HTMLImageElement.prototype, "decode", {
        configurable: true,
        value: jest.fn(function (this: HTMLImageElement) {
          decoded.push({ src: this.src });
          return Promise.resolve();
        }),
      });
      Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", { configurable: true, get: () => 40 });
      Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", { configurable: true, get: () => 30 });
    });

    afterEach(() => {
      delete (HTMLImageElement.prototype as any).decode;
      delete (HTMLImageElement.prototype as any).naturalWidth;
      delete (HTMLImageElement.prototype as any).naturalHeight;
    });

    it("decodes with an image element, which has already applied the orientation", async () => {
      const result = await (await host()).decodeWithoutBitmap!(new Blob(["jpeg"]));

      expect(result).toMatchObject({ orientation: 1, width: 40, height: 30 });
      expect(result.image).toBeInstanceOf(HTMLImageElement);
      expect(decoded).toEqual([{ src: expect.stringContaining("blob:mock/1") }]);
      expect(revoked).toEqual(["blob:mock/1"]);
    });

    it("lets go of the object URL when the picture cannot be decoded", async () => {
      (HTMLImageElement.prototype.decode as jest.Mock).mockRejectedValueOnce(new Error("broken"));

      await expect((await host()).decodeWithoutBitmap!(new Blob(["jpeg"]))).rejects.toThrow("broken");

      expect(revoked).toEqual(["blob:mock/1"]);
    });
  });
});

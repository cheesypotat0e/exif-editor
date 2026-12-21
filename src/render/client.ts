/*
 * Main-thread entry point for rendering. Runs a render job in the inline
 * worker when possible and falls back to the main thread otherwise (no Worker,
 * worker construction blocked, or the worker failing).
 */
import ImageWorker from "../imageWorker?worker&inline";
import {
  runRenderJob,
  type DecodedImage,
  type PixelBuffer,
  type RenderHost,
  type RenderJob,
  type RenderOutput,
  type RenderRequest,
  type RenderResponse,
  type RenderResult,
} from "./pipeline";

/** Holder for the in-flight preview job of one photo, so a newer render supersedes an older one. */
export type PreviewJobSlot = {
  previewJob?: {
    worker: Worker;
    reject: (reason?: unknown) => void;
  };
};

let renderSequence = 0;

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error(`Unable to encode resized ${type.slice(6).toUpperCase()}`));
        }
      },
      type,
      quality,
    );
  });
}

async function decodeWithImageElement(blob: Blob): Promise<DecodedImage> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    // The browser has already applied EXIF orientation when decoding an <img>.
    return {
      image,
      orientation: 1,
      width: image.naturalWidth,
      height: image.naturalHeight,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

const mainThreadHost: RenderHost = {
  createCanvas(width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  },
  encodeJpeg: (canvas, quality) =>
    canvasToBlob(canvas as HTMLCanvasElement, "image/jpeg", quality),
  encodePng: (canvas) => canvasToBlob(canvas as HTMLCanvasElement, "image/png"),
  decodeWithoutBitmap: decodeWithImageElement,
};

export async function renderImage(
  job: RenderJob,
  output: RenderOutput,
  slot?: PreviewJobSlot,
): Promise<RenderResult> {
  if (typeof Worker === "undefined") {
    return runRenderJob(job, output, mainThreadHost);
  }

  if (slot?.previewJob) {
    slot.previewJob.worker.terminate();
    slot.previewJob.reject(
      new DOMException("Superseded preview render", "AbortError"),
    );
    slot.previewJob = undefined;
  }

  let worker: Worker;
  try {
    worker = new ImageWorker();
  } catch {
    return runRenderJob(job, output, mainThreadHost);
  }

  const id = ++renderSequence;
  try {
    return await new Promise<RenderResult>((resolve, reject) => {
      if (slot) {
        slot.previewJob = { worker, reject };
      }
      worker.addEventListener("message", (event: MessageEvent<RenderResponse>) => {
        if (event.data?.id !== id) {
          return;
        }
        if ("error" in event.data) {
          reject(new Error(event.data.error));
          return;
        }
        resolve(event.data.result);
      });
      worker.addEventListener("error", (event) => {
        reject(new Error(event.message || "Image worker failed"));
      });
      const request: RenderRequest = { id, job, output };
      worker.postMessage(request);
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return runRenderJob(job, output, mainThreadHost);
  } finally {
    worker.terminate();
    if (slot?.previewJob?.worker === worker) {
      slot.previewJob = undefined;
    }
  }
}

export async function renderJpeg(
  job: RenderJob,
  quality: number,
  slot?: PreviewJobSlot,
): Promise<Blob> {
  const result = await renderImage(job, { kind: "jpeg", quality }, slot);
  if (result.kind !== "jpeg") {
    throw new Error("Unexpected render result");
  }
  return result.blob;
}

export async function renderPng(
  job: RenderJob,
  slot?: PreviewJobSlot,
): Promise<Blob> {
  const result = await renderImage(job, { kind: "png" }, slot);
  if (result.kind !== "png") {
    throw new Error("Unexpected render result");
  }
  return result.blob;
}

export async function renderPixels(
  job: RenderJob,
  slot?: PreviewJobSlot,
): Promise<PixelBuffer> {
  const result = await renderImage(job, { kind: "pixels" }, slot);
  if (result.kind !== "pixels") {
    throw new Error("Unexpected render result");
  }
  return result.pixels;
}

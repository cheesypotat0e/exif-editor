import {
  runRenderJob,
  type RenderHost,
  type RenderRequest,
  type RenderResponse,
} from "./render/pipeline";

const host: RenderHost = {
  createCanvas: (width, height) => new OffscreenCanvas(width, height),
  encodeJpeg: (canvas, quality) =>
    (canvas as OffscreenCanvas).convertToBlob({ type: "image/jpeg", quality }),
  encodePng: (canvas) => (canvas as OffscreenCanvas).convertToBlob({ type: "image/png" }),
};

self.addEventListener("message", (event: MessageEvent<RenderRequest>) => {
  const request = event.data;
  void (async () => {
    try {
      const result = await runRenderJob(request.job, request.output, host);
      const response: RenderResponse = { id: request.id, result };
      self.postMessage(response, {
        transfer: result.kind === "pixels" ? [result.pixels.data.buffer] : [],
      });
    } catch (error) {
      const response: RenderResponse = {
        id: request.id,
        error: error instanceof Error ? error.message : String(error),
      };
      self.postMessage(response);
    }
  })();
});

export {};

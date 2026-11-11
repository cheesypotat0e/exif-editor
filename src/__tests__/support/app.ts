/**
 * A page to drive in jsdom: photos go in through the file input, buttons are
 * pressed in the cards, and downloads are read back from the anchors the page
 * clicks. Only the browser's canvas is replaced (the render client), so the
 * page's own import, export and ZIP code all run for real.
 */
import { fireEvent, waitFor } from "@testing-library/dom";
import type { RenderJob } from "../../render/pipeline";
import {
  blobToBuffer,
  buildJpeg,
  buildTiff,
  completeExifSpec,
  jpegExifSegment,
} from "./builders";
import { setupMainDom } from "./helpers";

export type Download = { name: string; blob: Blob };

const blobsByUrl = new Map<string, Blob>();

/** Browser APIs jsdom lacks, as far as the page needs them. Call before importing the page. */
export function installBrowserStandIns() {
  setupMainDom();
  if (!Blob.prototype.arrayBuffer) {
    Blob.prototype.arrayBuffer = function (this: Blob) {
      return blobToBuffer(this);
    };
  }
  Object.assign(URL, {
    createObjectURL: jest.fn((blob: Blob) => {
      const url = `blob:mock/${blobsByUrl.size + 1}`;
      blobsByUrl.set(url, blob);
      return url;
    }),
    revokeObjectURL: jest.fn(),
  });
  window.alert = jest.fn();
}

/** A decodable-enough JPEG with Exif (dates, GPS) so the whole editor card is built. */
export function jpegBytes(width = 80, height = 60) {
  const tiff = buildTiff(completeExifSpec({ orientation: 1, width, height }));
  return buildJpeg({ width, height, segments: [jpegExifSegment(tiff)] });
}

export function jpegFile(name: string, width = 80, height = 60) {
  return new File([jpegBytes(width, height) as BlobPart], name, {
    type: "image/jpeg",
  });
}

export function jpegBlob(width: number, height: number) {
  return new Blob([buildJpeg({ width, height }) as BlobPart], {
    type: "image/jpeg",
  });
}

/**
 * What the render client does in these tests. Previews and thumbnails (which
 * have a `maxEdge`) come back at once; each export render is passed to `onExport`
 * with its 1-based position, so a test can hold one back or fail it.
 */
export function renderStandIn(
  onExport?: (job: RenderJob, position: number) => Promise<Blob | void> | Blob | void,
) {
  let exports = 0;
  return async (job: RenderJob): Promise<Blob> => {
    if (job.maxEdge !== undefined) {
      return jpegBlob(7, 5);
    }
    const position = ++exports;
    const result = await onExport?.(job, position);
    return result ?? jpegBlob(job.width ?? 1, job.height ?? 1);
  };
}

/** A promise settled from outside, to hold a render back until the test lets it go. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Records what the page downloads (anchors with a `download` name that are clicked). */
export function recordDownloads() {
  const downloads: Download[] = [];
  const spy = jest
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(function (this: HTMLAnchorElement) {
      if (this.download) {
        downloads.push({ name: this.download, blob: blobsByUrl.get(this.href)! });
      }
    });
  return { downloads, restore: () => spy.mockRestore() };
}

export function cards() {
  return Array.from(
    document.querySelectorAll<HTMLElement>(".file-editor[data-file-id]"),
  );
}

/** Puts files through the file input and waits until every card is built. */
export async function openFiles(...files: File[]) {
  const input = document.getElementById("fileInput") as HTMLInputElement;
  Object.defineProperty(input, "files", { configurable: true, value: files });
  fireEvent.change(input);
  await waitForImports();
  return cards();
}

export async function waitForImports() {
  await waitFor(
    () => expect(document.querySelector('[aria-busy="true"]')).toBeNull(),
    { timeout: 20_000 },
  );
}

export function button(scope: HTMLElement | Document, text: string) {
  const found = Array.from(scope.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === text,
  );
  if (!found) {
    throw new Error(`There is no "${text}" button`);
  }
  return found;
}

/**
 * A control by its aria-label. (Testing Library's getByLabelText works through
 * every label in the card, which jsdom makes slow for a card this size.)
 */
export function field(card: HTMLElement, label: string) {
  const found = card.querySelector<HTMLInputElement>(
    `[aria-label="${label}"]`,
  );
  if (!found) {
    throw new Error(`The card has no control labelled "${label}"`);
  }
  return found;
}

/** Changes the output width, which makes saving re-render the photo. */
export function setWidth(card: HTMLElement, width: number) {
  fireEvent.input(field(card, "Image width in pixels"), {
    target: { value: String(width) },
  });
}

export function enableLabel(card: HTMLElement, ...addressLines: string[]) {
  const toggle = field(card, "Add timestamp to photo");
  toggle.checked = true;
  fireEvent.change(toggle);
  addressLines.forEach((line, index) => {
    fireEvent.input(field(card, `Timestamp address line ${index + 1}`), {
      target: { value: line },
    });
  });
}

/** The entries of a stored (uncompressed) ZIP, as the page writes them. */
export function readZip(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  let offset = 0;
  while (view.getUint32(offset, true) === 0x04034b50) {
    const size = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const start = offset + 30 + nameLength + extraLength;
    entries.push({
      name: new TextDecoder().decode(
        bytes.subarray(offset + 30, offset + 30 + nameLength),
      ),
      data: bytes.slice(start, start + size),
    });
    offset = start + size;
  }
  return entries;
}

export async function bytesOf(blob: Blob) {
  return new Uint8Array(await blobToBuffer(blob));
}

/** Gives pending promise callbacks and zero-delay timers a chance to run. */
export function settle() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

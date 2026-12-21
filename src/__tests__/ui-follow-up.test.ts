/**
 * The page as a person meets it after the follow-up UI changes: no intro pills,
 * zoom buttons clear of the address search, files dropped anywhere on the page,
 * and a toast that follows saving a photo or a whole batch.
 *
 * Layout itself (what overlaps what, at which width) cannot be checked in jsdom;
 * the real-browser run covers that. Everything else a person can see or hear
 * from the page is checked here.
 */
import * as fs from "fs";
import * as path from "path";
import { fireEvent, waitFor } from "@testing-library/dom";
import { ImageFormatError } from "../formats/types";
import * as client from "../render/client";
import {
  button,
  bytesOf,
  cards,
  deferred,
  installBrowserStandIns,
  jpegFile,
  openFiles,
  readZip,
  recordDownloads,
  renderStandIn,
  setWidth,
  settle,
  waitForImports,
  type Download,
} from "./support/app";

jest.mock("../render/client", () => ({
  renderJpeg: jest.fn(),
  renderPixels: jest.fn(),
  renderImage: jest.fn(),
}));

jest.setTimeout(30_000);

let downloads: Download[];
let stopRecording: () => void;
let errorLog: jest.SpyInstance;

beforeAll(async () => {
  installBrowserStandIns();
  jest.mocked(client.renderJpeg).mockImplementation(renderStandIn());
  await import("../main");
});

beforeEach(() => {
  const recording = recordDownloads();
  downloads = recording.downloads;
  stopRecording = recording.restore;
  // Photos that cannot be saved are logged by the page; the tests read its messages instead.
  errorLog = jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.mocked(window.alert).mockClear();
  jest.mocked(client.renderJpeg).mockClear();
});

afterEach(() => {
  stopRecording();
  errorLog.mockRestore();
  cards().forEach((card) => button(card, "Clear").click());
  document.getElementById("fileList")!.replaceChildren();
  document.getElementById("status")!.textContent = "";
  document.querySelector(".download-toasts")?.querySelectorAll(".download-toast").forEach((toast) => toast.remove());
  delete (navigator as unknown as Record<string, unknown>).userAgent;
  delete (navigator as unknown as Record<string, unknown>).share;
  delete (navigator as unknown as Record<string, unknown>).canShare;
  jest.mocked(client.renderJpeg).mockImplementation(renderStandIn());
});

const status = () => document.getElementById("status")!.textContent;
const toastCards = () =>
  Array.from(document.querySelectorAll<HTMLElement>(".download-toast"));
const toastTitle = (toast: HTMLElement) =>
  toast.querySelector(".download-toast-title")!.textContent;
const toastDetail = (toast: HTMLElement) => {
  const detail = toast.querySelector<HTMLElement>(".download-toast-detail")!;
  return detail.hidden ? "" : detail.textContent;
};
const itemTexts = (toast: HTMLElement) =>
  Array.from(toast.querySelectorAll(".download-toast-item")).map(
    (row) =>
      `${row.querySelector(".download-toast-item-name")!.textContent}: ${row.querySelector(".download-toast-item-state")!.textContent}`,
  );
const bar = (toast: HTMLElement) =>
  toast.querySelector<HTMLElement>('[role="progressbar"]')!;
const isBusy = (target: HTMLElement) => target.getAttribute("aria-disabled") === "true";
const exportRenders = () =>
  jest.mocked(client.renderJpeg).mock.calls.filter(([job]) => job.maxEdge === undefined).length;

/** Opens photos and sets each one's width so that saving it re-renders it (which is when the stand-in can hold or fail it). */
async function openResized(...names: string[]) {
  const opened = await openFiles(...names.map((name) => jpegFile(name)));
  opened.forEach((card) => setWidth(card, 40));
  return opened;
}

describe("the intro", () => {
  const root = path.join(__dirname, "../..");

  it("has no pills, in the markup or the stylesheet", () => {
    const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
    const css = fs.readFileSync(path.join(root, "src/style.css"), "utf8");

    for (const text of ["Local EXIF edits", "No uploads", "Map tiles require internet"]) {
      expect(html).not.toContain(text);
    }
    expect(html).not.toMatch(/intro-pill|intro-points/);
    expect(css).not.toMatch(/intro-pill|intro-points/);
  });

  it("still explains what the page does", () => {
    const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
    expect(html).toContain("Edit EXIF date fields in a JPEG, HEIC or PNG photo, directly in your browser.");
    expect(html).toContain("GPSTimeStamp");
  });
});

describe("the map's zoom buttons", () => {
  it("are at the bottom left, away from the search and fullscreen controls along the top", async () => {
    const [card] = await openFiles(jpegFile("a.jpg"));
    const map = card.querySelector<HTMLElement>(".gps-map")!;

    expect(map.querySelectorAll(".leaflet-control-zoom")).toHaveLength(1);
    const zoom = map.querySelector(".leaflet-control-zoom")!;
    const corner = zoom.parentElement!;
    expect(corner.classList.contains("leaflet-bottom")).toBe(true);
    expect(corner.classList.contains("leaflet-left")).toBe(true);
    expect(map.querySelector(".leaflet-top .leaflet-control-zoom")).toBeNull();
    expect(card.querySelector(".gps-map-chrome")!.contains(zoom)).toBe(false);
  });

  it("are still zoom in and zoom out, and the attribution stays where it was", async () => {
    const [card] = await openFiles(jpegFile("a.jpg"));
    const map = card.querySelector<HTMLElement>(".gps-map")!;

    expect(map.querySelector(".leaflet-control-zoom-in")!.getAttribute("title")).toBe("Zoom in");
    expect(map.querySelector(".leaflet-control-zoom-out")!.getAttribute("title")).toBe("Zoom out");
    expect(
      map.querySelector(".leaflet-bottom.leaflet-right .leaflet-control-attribution"),
    ).not.toBeNull();
  });

  it("are the same in fullscreen, because it is the same map", async () => {
    const [card] = await openFiles(jpegFile("a.jpg"));
    fireEvent.click(button(card, "Fullscreen"));

    expect(card.querySelector(".gps-editor")!.classList.contains("is-fullscreen")).toBe(true);
    expect(card.querySelector(".leaflet-bottom.leaflet-left .leaflet-control-zoom")).not.toBeNull();
    expect(card.querySelector(".leaflet-top.leaflet-left .leaflet-control-zoom")).toBeNull();

    fireEvent.click(button(card, "Exit fullscreen"));
  });
});

describe("dropping photos anywhere on the page", () => {
  const fileDrag = (...files: File[]) => ({
    dataTransfer: { types: ["Files"], files },
  });
  const overlay = () => document.querySelector<HTMLElement>(".drop-overlay");

  it("covers the page while files are dragged over it", () => {
    fireEvent.dragEnter(document.body, fileDrag(jpegFile("a.jpg")));
    expect(overlay()).not.toBeNull();
    expect(overlay()!.hidden).toBe(false);

    fireEvent.dragLeave(document.body, fileDrag());
    expect(overlay()!.hidden).toBe(true);
  });

  it("adds a dropped photo to the list, as the uploader does", async () => {
    fireEvent.dragEnter(document.body, fileDrag(jpegFile("dropped.jpg")));
    const delivered = fireEvent.drop(overlay()!, fileDrag(jpegFile("dropped.jpg")));
    await waitForImports();

    // Cancelled, so the browser does not navigate to the file.
    expect(delivered).toBe(false);
    expect(cards().map((card) => card.querySelector(".preview-filename")!.textContent)).toEqual([
      "dropped.jpg",
    ]);
    expect(overlay()!.hidden).toBe(true);
  });

  it("appends further drops after the photos already loaded", async () => {
    fireEvent.drop(document.body, fileDrag(jpegFile("first.jpg")));
    await waitForImports();
    fireEvent.drop(document.body, fileDrag(jpegFile("second.jpg"), jpegFile("third.jpg")));
    await waitFor(() => expect(cards()).toHaveLength(3));
    await waitForImports();

    expect(cards().map((card) => card.querySelector(".preview-filename")!.textContent).sort()).toEqual([
      "first.jpg",
      "second.jpg",
      "third.jpg",
    ]);
  });

  it("imports a drop on the uploader once, not once for the uploader and once for the page", async () => {
    fireEvent.drop(document.getElementById("uploader")!, fileDrag(jpegFile("uploaded.jpg")));
    await waitForImports();
    await settle();

    expect(cards()).toHaveLength(1);
  });

  it("imports a drop on the card or the status line just the same", async () => {
    fireEvent.drop(document.getElementById("status")!, fileDrag(jpegFile("status.jpg")));
    await waitForImports();

    expect(cards()).toHaveLength(1);
  });

  it("reports unsupported files the way the uploader does", async () => {
    fireEvent.drop(
      document.body,
      fileDrag(new File(["x"], "notes.txt", { type: "text/plain" })),
    );
    await settle();

    expect(window.alert).toHaveBeenCalledWith("Only JPEG, HEIC and PNG images are supported.");
    expect(cards()).toHaveLength(0);
  });

  it("imports the supported files of a mixed drop and skips the rest", async () => {
    fireEvent.drop(
      document.body,
      fileDrag(jpegFile("keep.jpg"), new File(["x"], "notes.txt", { type: "text/plain" })),
    );
    await waitForImports();

    expect(cards()).toHaveLength(1);
    await waitFor(() => expect(status()).toContain("Skipped 1 file(s) that are not JPEG, HEIC or PNG images."));
  });

  it("leaves a drop of text alone", async () => {
    const delivered = fireEvent.drop(document.body, {
      dataTransfer: { types: ["text/plain"], files: [] },
    });
    await settle();

    expect(delivered).toBe(true);
    expect(window.alert).not.toHaveBeenCalled();
    expect(cards()).toHaveLength(0);
  });
});

describe("saving one photo", () => {
  it("shows the photo being prepared, then says it was handed to the browser", async () => {
    const gate = deferred<void>();
    jest.mocked(client.renderJpeg).mockImplementation(renderStandIn(() => gate.promise));
    const [card] = await openResized("a.jpg");

    button(card, "Download").click();

    expect(toastCards()).toHaveLength(1);
    expect(toastTitle(toastCards()[0])).toBe("Preparing a.jpg…");
    expect(toastCards()[0].dataset.state).toBe("working");
    expect(downloads).toHaveLength(0);

    gate.resolve();
    await waitFor(() => expect(downloads).toHaveLength(1));

    expect(downloads[0].name).toBe("a.jpg");
    expect(toastCards()[0].dataset.state).toBe("done");
    expect(toastTitle(toastCards()[0])).toBe("a.jpg is ready");
    expect(toastDetail(toastCards()[0])).toBe("Handed to your browser to save.");
    expect(toastCards()[0].textContent).not.toMatch(/downloaded|saved to/i);
  });

  it("still reports on the status line as before", async () => {
    const [card] = await openResized("a.jpg");
    button(card, "Download").click();
    await waitFor(() => expect(downloads).toHaveLength(1));

    expect(status()).toBe("Downloaded a.jpg.");
  });

  it("shows the toast even when saving needs no re-render", async () => {
    const [card] = await openFiles(jpegFile("plain.jpg"));
    button(card, "Download").click();
    await waitFor(() => expect(downloads).toHaveLength(1));

    expect(toastTitle(toastCards()[0])).toBe("plain.jpg is ready");
  });

  it("explains a photo that cannot be saved, and keeps saying so", async () => {
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn(() => {
        throw new ImageFormatError("unsupported-conversion", "This photo cannot be saved that way");
      }),
    );
    const [card] = await openResized("a.jpg");

    button(card, "Download").click();
    await waitFor(() => expect(toastCards()[0].dataset.state).toBe("failed"));

    expect(toastTitle(toastCards()[0])).toBe("Could not save a.jpg");
    expect(toastDetail(toastCards()[0])).toBe("This photo cannot be saved that way.");
    expect(status()).toBe("Could not save a.jpg. This photo cannot be saved that way.");
    expect(downloads).toHaveLength(0);
    // Failures are announced at once, not politely after whatever else is being read.
    expect(document.querySelector('.download-toasts [role="alert"]')!.textContent).toBe(
      "Could not save a.jpg. This photo cannot be saved that way.",
    );
  });

  it("gives an unexpected failure something to do next", async () => {
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn(() => {
        throw new Error("canvas exploded");
      }),
    );
    const [card] = await openResized("a.jpg");

    button(card, "Download").click();
    await waitFor(() => expect(toastCards()[0].dataset.state).toBe("failed"));

    expect(toastDetail(toastCards()[0])).toBe("Something went wrong while preparing it. Try again.");
    expect(toastDetail(toastCards()[0])).not.toContain("canvas exploded");
  });

  it("can be tried again after a failure", async () => {
    let fail = true;
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn(() => {
        if (fail) {
          throw new Error("once");
        }
      }),
    );
    const [card] = await openResized("a.jpg");
    button(card, "Download").click();
    await waitFor(() => expect(toastCards()[0].dataset.state).toBe("failed"));

    fail = false;
    button(card, "Download").click();
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(toastCards().map((toast) => toast.dataset.state)).toEqual(["failed", "done"]);
  });

  it("marks the Download button busy meanwhile, without taking it out of the tab order", async () => {
    const gate = deferred<void>();
    jest.mocked(client.renderJpeg).mockImplementation(renderStandIn(() => gate.promise));
    const [card] = await openResized("a.jpg");
    const download = button(card, "Download");

    download.click();
    expect(isBusy(download)).toBe(true);
    expect(download.disabled).toBe(false);

    gate.resolve();
    await waitFor(() => expect(isBusy(download)).toBe(false));
  });

  it("ignores a second press while the first is still being prepared", async () => {
    const gate = deferred<void>();
    jest.mocked(client.renderJpeg).mockImplementation(renderStandIn(() => gate.promise));
    const [card] = await openResized("a.jpg");

    button(card, "Download").click();
    button(card, "Download").click();
    button(card, "Download").click();
    expect(toastCards()).toHaveLength(1);

    gate.resolve();
    await waitFor(() => expect(downloads).toHaveLength(1));
    await settle();

    expect(downloads).toHaveLength(1);
    expect(exportRenders()).toBe(1);
  });

  it("saves two different photos at once, each with its own toast", async () => {
    const gates = [deferred<void>(), deferred<void>()];
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn((_job, position) => gates[position - 1].promise),
    );
    const [first, second] = await openResized("a.jpg", "b.jpg");

    button(first, "Download").click();
    button(second, "Download").click();
    expect(toastCards().map(toastTitle)).toEqual(["Preparing a.jpg…", "Preparing b.jpg…"]);

    // The second photo's render was asked for second, but may finish first.
    gates[1].resolve();
    await waitFor(() => expect(downloads.map((download) => download.name)).toEqual(["b.jpg"]));
    expect(toastCards().map((toast) => toast.dataset.state)).toEqual(["working", "done"]);

    gates[0].resolve();
    await waitFor(() => expect(downloads).toHaveLength(2));
    expect(toastCards().map((toast) => toast.dataset.state)).toEqual(["done", "done"]);
  });
});

describe("saving on a phone that shares instead of downloading", () => {
  async function openSharing() {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
    });
    const share = jest.fn();
    Object.assign(navigator, { share, canShare: () => true });
    const [card] = await openFiles(jpegFile("a.jpg"));
    return { card, share };
  }

  it("waits on the share sheet, then confirms", async () => {
    const { card, share } = await openSharing();
    const sheet = deferred<void>();
    share.mockReturnValue(sheet.promise);

    button(card, "Download").click();
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    expect(toastTitle(toastCards()[0])).toBe("Waiting for the share sheet…");
    expect(downloads).toHaveLength(0);

    sheet.resolve();
    await waitFor(() => expect(toastCards()[0].dataset.state).toBe("done"));
    expect(toastTitle(toastCards()[0])).toBe("Shared a.jpg");
    expect(status()).toBe("Shared a.jpg.");
  });

  it("leaves no trace when the share sheet is dismissed", async () => {
    const { card, share } = await openSharing();
    share.mockRejectedValue(new DOMException("dismissed", "AbortError"));
    const before = status();

    button(card, "Download").click();
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    await settle();

    expect(toastCards()).toHaveLength(0);
    expect(status()).toBe(before);
    expect(isBusy(button(card, "Download"))).toBe(false);
  });

  it("reports a share that failed", async () => {
    const { card, share } = await openSharing();
    share.mockRejectedValue(new Error("no"));

    button(card, "Download").click();
    await waitFor(() => expect(toastCards()[0]?.dataset.state).toBe("failed"));

    expect(toastTitle(toastCards()[0])).toBe("Could not share a.jpg");
    expect(status()).toBe("Share failed.");
  });
});

describe("saving every photo as a ZIP", () => {
  it("follows the batch photo by photo and ends with the ZIP", async () => {
    const gate = deferred<void>();
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn((_job, position) => (position === 2 ? gate.promise : undefined)),
    );
    const opened = await openResized("a.jpg", "b.jpg", "c.jpg");
    expect(opened).toHaveLength(3);

    document.getElementById("downloadAllButton")!.click();
    await waitFor(() =>
      expect(itemTexts(toastCards()[0])).toEqual([
        "a.jpg: Ready",
        "b.jpg: Preparing…",
        "c.jpg: Waiting",
      ]),
    );

    const toast = toastCards()[0];
    expect(toastTitle(toast)).toBe("Preparing 2 of 3…");
    expect(bar(toast).getAttribute("aria-valuenow")).toBe("1");
    expect(bar(toast).getAttribute("aria-valuemax")).toBe("3");
    expect(status()).toBe("Preparing 2 of 3…");
    expect(downloads).toHaveLength(0);

    gate.resolve();
    await waitFor(() => expect(downloads).toHaveLength(1));

    expect(downloads[0].name).toBe("exif-edits.zip");
    expect(readZip(await bytesOf(downloads[0].blob)).map((entry) => entry.name)).toEqual([
      "a.jpg",
      "b.jpg",
      "c.jpg",
    ]);
    expect(toast.dataset.state).toBe("done");
    expect(toastTitle(toast)).toBe("exif-edits.zip is ready");
    expect(toastDetail(toast)).toBe("3 photos. Handed to your browser to save.");
    expect(itemTexts(toast)).toEqual(["a.jpg: Ready", "b.jpg: Ready", "c.jpg: Ready"]);
    expect(status()).toBe("Downloaded 3 file(s) as ZIP.");
  });

  it("shows building the ZIP as work without a percentage", async () => {
    await openResized("a.jpg", "b.jpg");
    // Building the ZIP is brief, so watch the toast as it changes rather than poll for it.
    const seen: Array<{ indeterminate: boolean; now: string | null }> = [];
    const observer = new MutationObserver(() => {
      const toast = toastCards()[0];
      if (toast && toastTitle(toast) === "Building ZIP…") {
        seen.push({
          indeterminate: bar(toast).classList.contains("is-indeterminate"),
          now: bar(toast).getAttribute("aria-valuenow"),
        });
      }
    });
    observer.observe(document.body, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });

    try {
      document.getElementById("downloadAllButton")!.click();
      await waitFor(() => expect(downloads).toHaveLength(1));
    } finally {
      // A watcher left behind by a failing run would outlive the page it watches.
      observer.disconnect();
    }

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((moment) => moment.indeterminate && moment.now === null)).toBe(true);
  });

  it("stops at a photo that cannot be saved, says which, and writes no ZIP", async () => {
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn((_job, position) => {
        if (position === 2) {
          throw new ImageFormatError("unsupported-conversion", "This photo cannot be saved as HEIC");
        }
      }),
    );
    await openResized("a.jpg", "b.jpg", "c.jpg");

    document.getElementById("downloadAllButton")!.click();
    await waitFor(() => expect(toastCards()[0].dataset.state).toBe("failed"));
    const toast = toastCards()[0];

    expect(itemTexts(toast)).toEqual(["a.jpg: Ready", "b.jpg: Failed", "c.jpg: Not prepared"]);
    expect(toastTitle(toast)).toBe("Could not save b.jpg");
    expect(toastDetail(toast)).toBe(
      "This photo cannot be saved as HEIC. Nothing was downloaded. Fix or remove that photo, then try again.",
    );
    expect(status()).toBe(
      "Could not save b.jpg. This photo cannot be saved as HEIC. Nothing was downloaded.",
    );
    expect(downloads).toHaveLength(0);
    expect(exportRenders()).toBe(2);
  });

  it("does not say to try again twice when the failure is unexplained", async () => {
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn((_job, position) => {
        if (position === 2) {
          throw new Error("canvas exploded");
        }
      }),
    );
    await openResized("a.jpg", "b.jpg");

    document.getElementById("downloadAllButton")!.click();
    await waitFor(() => expect(toastCards()[0].dataset.state).toBe("failed"));

    expect(toastDetail(toastCards()[0])).toBe(
      "Something went wrong while preparing it. Nothing was downloaded. Try again, or remove that photo.",
    );
  });

  it("can be run again after a failure", async () => {
    let failing = true;
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn(() => {
        if (failing) {
          throw new Error("once");
        }
      }),
    );
    await openResized("a.jpg", "b.jpg");
    const all = document.getElementById("downloadAllButton") as HTMLButtonElement;

    all.click();
    await waitFor(() => expect(toastCards()[0].dataset.state).toBe("failed"));
    expect(isBusy(all)).toBe(false);

    failing = false;
    all.click();
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(toastCards().map((toast) => toast.dataset.state)).toEqual(["failed", "done"]);
  });

  it("ignores a second press while a batch is running", async () => {
    const gate = deferred<void>();
    jest.mocked(client.renderJpeg).mockImplementation(renderStandIn(() => gate.promise));
    await openResized("a.jpg", "b.jpg");
    const all = document.getElementById("downloadAllButton") as HTMLButtonElement;

    all.click();
    expect(isBusy(all)).toBe(true);
    expect(all.disabled).toBe(false);
    all.click();
    all.click();
    expect(toastCards()).toHaveLength(1);

    gate.resolve();
    await waitFor(() => expect(downloads).toHaveLength(1));
    await settle();

    expect(downloads).toHaveLength(1);
    expect(isBusy(all)).toBe(false);
  });

  it("leaves out a photo cleared while the batch was being prepared", async () => {
    const gate = deferred<void>();
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn((_job, position) => (position === 2 ? gate.promise : undefined)),
    );
    const [, , third] = await openResized("a.jpg", "b.jpg", "c.jpg");

    document.getElementById("downloadAllButton")!.click();
    await waitFor(() => expect(itemTexts(toastCards()[0])[1]).toBe("b.jpg: Preparing…"));
    button(third, "Clear").click();
    gate.resolve();
    await waitFor(() => expect(downloads).toHaveLength(1));

    expect(readZip(await bytesOf(downloads[0].blob)).map((entry) => entry.name)).toEqual([
      "a.jpg",
      "b.jpg",
    ]);
    expect(itemTexts(toastCards()[0])).toEqual(["a.jpg: Ready", "b.jpg: Ready", "c.jpg: Removed"]);
    expect(toastDetail(toastCards()[0])).toBe("2 photos. Handed to your browser to save.");
  });

  it("leaves out a photo added while the batch was being prepared, without disturbing the names", async () => {
    const gate = deferred<void>();
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn((_job, position) => (position === 1 ? gate.promise : undefined)),
    );
    await openResized("a.jpg", "b.jpg");

    document.getElementById("downloadAllButton")!.click();
    await waitFor(() => expect(itemTexts(toastCards()[0])[0]).toBe("a.jpg: Preparing…"));
    await openFiles(jpegFile("late.jpg"));
    gate.resolve();
    await waitFor(() => expect(downloads).toHaveLength(1));

    expect(readZip(await bytesOf(downloads[0].blob)).map((entry) => entry.name)).toEqual([
      "a.jpg",
      "b.jpg",
    ]);
  });

  it("keeps duplicate names apart, as it always has", async () => {
    await openFiles(jpegFile("same.jpg"), jpegFile("same.jpg"));

    document.getElementById("downloadAllButton")!.click();
    await waitFor(() => expect(downloads).toHaveLength(1));

    const names = readZip(await bytesOf(downloads[0].blob)).map((entry) => entry.name);
    expect(new Set(names).size).toBe(2);
    expect(itemTexts(toastCards()[0]).map((text) => text.split(":")[0])).toEqual(names);
  });

  it("runs alongside saving a single photo, each with its own toast", async () => {
    const gate = deferred<void>();
    jest.mocked(client.renderJpeg).mockImplementation(
      renderStandIn((_job, position) => (position === 2 ? gate.promise : undefined)),
    );
    const [, , third] = await openResized("a.jpg", "b.jpg", "c.jpg");

    document.getElementById("downloadAllButton")!.click();
    await waitFor(() => expect(itemTexts(toastCards()[0])[1]).toBe("b.jpg: Preparing…"));
    button(third, "Download").click();
    await waitFor(() => expect(downloads.map((download) => download.name)).toEqual(["c.jpg"]));

    expect(toastCards().map((toast) => toast.dataset.state)).toEqual(["working", "done"]);

    gate.resolve();
    await waitFor(() => expect(downloads).toHaveLength(2));
    expect(downloads.map((download) => download.name)).toEqual(["c.jpg", "exif-edits.zip"]);
    expect(toastCards().map((toast) => toast.dataset.state)).toEqual(["done", "done"]);
  });
});

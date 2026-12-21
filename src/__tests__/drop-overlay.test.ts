/**
 * The full-page drop target on its own: when it shows, how it copes with the
 * burst of nested dragenter/dragleave events browsers send, what a drop does,
 * and what it leaves alone.
 */
import { fireEvent } from "@testing-library/dom";
import { installDropOverlay, type DropOverlay } from "../dropOverlay";

const IDLE_MS = 2000;

const photos = [
  new File(["a"], "a.jpg", { type: "image/jpeg" }),
  new File(["b"], "b.heic", { type: "image/heic" }),
];
const fileDrag = (extra: Record<string, unknown> = {}) => ({
  dataTransfer: { types: ["Files"], files: photos, ...extra },
});
const textDrag = () => ({
  dataTransfer: { types: ["text/plain", "text/html"], files: [] },
});

let onDrop: jest.Mock;
let overlay: DropOverlay;

const el = (id: string) => document.getElementById(id)!;
const overlayElement = () => document.querySelector<HTMLElement>(".drop-overlay");
const visible = () => !!overlayElement() && !overlayElement()!.hidden;

beforeEach(() => {
  jest.useFakeTimers();
  document.body.innerHTML = `
    <main id="page">
      <section id="outer"><button id="inner" type="button">Inner</button></section>
      <aside id="other"></aside>
    </main>`;
  onDrop = jest.fn();
  overlay = installDropOverlay({ onDrop });
});

afterEach(() => {
  overlay.dispose();
  jest.useRealTimers();
});

describe("showing", () => {
  it("stays out of the way until files are dragged over the page", () => {
    expect(visible()).toBe(false);
    expect(overlay.isActive()).toBe(false);
  });

  it("covers the page as soon as files enter it, wherever they enter", () => {
    fireEvent.dragEnter(el("other"), fileDrag());

    expect(visible()).toBe(true);
    expect(overlay.isActive()).toBe(true);
    expect(document.body.lastElementChild).toBe(overlayElement());
  });

  it("says what a drop will do", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    expect(overlayElement()!.textContent).toContain("Drop to add photos");
    expect(overlayElement()!.textContent).toContain("JPEG, HEIC or PNG");
  });

  it("is a visual cue only, hidden from assistive technology", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    expect(overlayElement()!.getAttribute("aria-hidden")).toBe("true");
    expect(overlayElement()!.querySelector("button, a, input")).toBeNull();
  });

  it("leaves drags without files alone: text, links, selections", () => {
    const entered = fireEvent.dragEnter(el("other"), textDrag());
    const over = fireEvent.dragOver(el("other"), textDrag());

    expect(visible()).toBe(false);
    // Not cancelled, so dropping text into a field still works.
    expect(entered).toBe(true);
    expect(over).toBe(true);
  });

  it("re-attaches itself if the page replaced the body", () => {
    document.body.innerHTML = '<p id="fresh"></p>';
    fireEvent.dragEnter(el("fresh"), fileDrag());
    expect(document.body.contains(overlayElement())).toBe(true);
    expect(visible()).toBe(true);
  });
});

describe("accepting the drop", () => {
  it("cancels dragenter, so the page is a drop target from the first moment", () => {
    expect(fireEvent.dragEnter(el("other"), fileDrag())).toBe(false);
  });

  it("cancels dragover, or the browser would open the file instead", () => {
    const cancelledNotDelivered = fireEvent.dragOver(el("other"), fileDrag());
    expect(cancelledNotDelivered).toBe(false);
  });

  it("asks for a copy cursor", () => {
    const dataTransfer = { types: ["Files"], files: photos, dropEffect: "none" };
    fireEvent.dragOver(el("other"), { dataTransfer });
    expect(dataTransfer.dropEffect).toBe("copy");
  });

  it("copes with drags that only allow other effects", () => {
    const dataTransfer = {
      types: ["Files"],
      files: photos,
      set dropEffect(_value: string) {
        throw new Error("not allowed");
      },
    };
    expect(() => fireEvent.dragOver(el("other"), { dataTransfer })).not.toThrow();
  });
});

describe("nested drag events", () => {
  it("stays up while the drag moves into nested elements", () => {
    fireEvent.dragEnter(el("outer"), fileDrag());
    // Browsers send the enter for the child before the leave for the parent.
    fireEvent.dragEnter(el("inner"), fileDrag());
    fireEvent.dragLeave(el("outer"), fileDrag());
    expect(visible()).toBe(true);

    fireEvent.dragLeave(el("inner"), fileDrag());
    expect(visible()).toBe(false);
  });

  it("stays up when the drag moves onto the overlay that has just appeared", () => {
    fireEvent.dragEnter(el("outer"), fileDrag());
    fireEvent.dragEnter(overlayElement()!, fileDrag());
    fireEvent.dragLeave(el("outer"), fileDrag());
    expect(visible()).toBe(true);

    fireEvent.dragLeave(overlayElement()!, fileDrag());
    expect(visible()).toBe(false);
  });

  it("hides when the drag leaves the window", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    fireEvent.dragLeave(el("other"), fileDrag());
    expect(visible()).toBe(false);
  });

  it("copes with leaves it was never told about", () => {
    expect(() => fireEvent.dragLeave(el("other"), fileDrag())).not.toThrow();
    expect(visible()).toBe(false);

    fireEvent.dragEnter(el("other"), fileDrag());
    fireEvent.dragLeave(el("other"), fileDrag());
    fireEvent.dragLeave(el("other"), fileDrag());
    // An extra leave must not leave it needing two enters to show again.
    fireEvent.dragEnter(el("other"), fileDrag());
    expect(visible()).toBe(true);
    fireEvent.dragLeave(el("other"), fileDrag());
    expect(visible()).toBe(false);
  });

  it("forgets elements removed from the page mid-drag, which never report a leave", () => {
    fireEvent.dragEnter(el("outer"), fileDrag());
    fireEvent.dragEnter(el("inner"), fileDrag());
    el("outer").remove();

    fireEvent.dragEnter(el("other"), fileDrag());
    fireEvent.dragLeave(el("other"), fileDrag());
    expect(visible()).toBe(false);
  });
});

describe("dropping", () => {
  it("hands the files to the importer once and clears the overlay", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    const delivered = fireEvent.drop(overlayElement()!, fileDrag());

    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledWith(photos);
    expect(visible()).toBe(false);
    // Cancelled: the browser must not navigate to the file.
    expect(delivered).toBe(false);
  });

  it("accepts a drop anywhere on the page, even one with no dragenter before it", () => {
    const delivered = fireEvent.drop(el("inner"), fileDrag());

    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledWith(photos);
    expect(delivered).toBe(false);
  });

  it("does not import files the uploader has already taken", () => {
    el("other").addEventListener("drop", (event) => event.preventDefault());

    const delivered = fireEvent.drop(el("other"), fileDrag());

    expect(onDrop).not.toHaveBeenCalled();
    expect(delivered).toBe(false);
  });

  it("passes on a missing file list as the uploader does", () => {
    fireEvent.drop(el("other"), { dataTransfer: { types: ["Files"] } });
    expect(onDrop).toHaveBeenCalledWith(null);
  });

  it("does not take a drop of text, and still clears any overlay", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    const delivered = fireEvent.drop(el("other"), textDrag());

    expect(onDrop).not.toHaveBeenCalled();
    expect(delivered).toBe(true);
    expect(visible()).toBe(false);
  });

  it("can take another drop after the first", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    fireEvent.drop(el("other"), fileDrag());
    fireEvent.dragEnter(el("other"), fileDrag());
    expect(visible()).toBe(true);
    fireEvent.drop(el("other"), fileDrag());

    expect(onDrop).toHaveBeenCalledTimes(2);
    expect(visible()).toBe(false);
  });
});

describe("drags the page starts itself", () => {
  // Chrome lists a dragged image as a file, so the type alone is not enough.
  it("are not treated as file drops", () => {
    fireEvent.dragStart(el("inner"));

    const entered = fireEvent.dragEnter(el("other"), fileDrag());
    const over = fireEvent.dragOver(el("other"), fileDrag());
    const dropped = fireEvent.drop(el("other"), fileDrag());

    expect(visible()).toBe(false);
    expect(entered).toBe(true);
    expect(over).toBe(true);
    expect(dropped).toBe(true);
    expect(onDrop).not.toHaveBeenCalled();
  });

  it("stop mattering when they end", () => {
    fireEvent.dragStart(el("inner"));
    fireEvent.dragEnd(el("inner"));

    fireEvent.dragEnter(el("other"), fileDrag());
    expect(visible()).toBe(true);
  });

  it("stop mattering at the next press, if the dragged element vanished and never reported the end", () => {
    fireEvent.dragStart(el("inner"));
    fireEvent.pointerDown(el("other"));

    fireEvent.dragEnter(el("other"), fileDrag());
    expect(visible()).toBe(true);
  });
});

describe("a drag that is cancelled without the browser saying so", () => {
  it("does not leave the page covered", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    expect(visible()).toBe(true);

    jest.advanceTimersByTime(IDLE_MS);
    expect(visible()).toBe(false);
  });

  it("stays up as long as the drag keeps reporting that it is there", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    for (let beat = 0; beat < 5; beat++) {
      jest.advanceTimersByTime(IDLE_MS - 500);
      // Never dismissed in between, not just showing again at the end.
      expect(visible()).toBe(true);
      fireEvent.dragOver(el("other"), fileDrag());
    }
    expect(visible()).toBe(true);
  });

  it("comes back if the drag turns out to be still going", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    jest.advanceTimersByTime(IDLE_MS);
    expect(visible()).toBe(false);

    fireEvent.dragOver(el("other"), fileDrag());
    expect(visible()).toBe(true);
  });

  it("stops watching once the drag ends", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    fireEvent.dragLeave(el("other"), fileDrag());
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe("dispose", () => {
  it("removes the overlay and stops listening", () => {
    fireEvent.dragEnter(el("other"), fileDrag());
    overlay.dispose();

    expect(overlayElement()).toBeNull();
    const delivered = fireEvent.drop(el("other"), fileDrag());
    expect(onDrop).not.toHaveBeenCalled();
    expect(delivered).toBe(true);
  });
});

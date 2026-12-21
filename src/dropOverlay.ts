/**
 * A full-page drop target for photos dragged in from the desktop.
 *
 * While files are dragged over the page an overlay covers the viewport, and a
 * drop anywhere hands the files to the same importer the uploader uses. The
 * browser never navigates to a dropped file, whatever the page was showing
 * under the pointer.
 *
 * Only drags that carry files are treated as drops. Text, links and anything
 * the page itself starts dragging keep their normal behaviour.
 */

import { UPLOAD_ICON_SVG } from "./icons";

const FILES_TYPE = "Files";
/**
 * Browsers repeat `dragover` several times a second for as long as a drag is
 * over the page. If none arrive for this long and no `dragleave` or `drop` was
 * seen either (the drag was cancelled in a way the browser did not report), the
 * overlay is dismissed rather than left covering the page.
 */
const DRAG_IDLE_TIMEOUT_MS = 2000;

export interface DropOverlayOptions {
  /** Receives the dropped files, exactly as the uploader hands them to the importer. */
  onDrop: (files: FileList | null) => void;
  /** The document to listen on; defaults to the page's. */
  document?: Document;
}

export interface DropOverlay {
  /** Whether the overlay is currently showing. */
  isActive(): boolean;
  /** Removes the listeners and the overlay. */
  dispose(): void;
}

function carriesFiles(event: DragEvent) {
  const types = event.dataTransfer?.types;
  return !!types && Array.from(types).includes(FILES_TYPE);
}

function createOverlayElement(doc: Document) {
  const overlay = doc.createElement("div");
  const frame = doc.createElement("div");
  const icon = doc.createElement("span");
  const title = doc.createElement("div");
  const hint = doc.createElement("div");

  overlay.className = "drop-overlay";
  overlay.hidden = true;
  // Purely a visual drop target: dragging needs a pointer, and the uploader's
  // file picker remains the route for everyone else.
  overlay.setAttribute("aria-hidden", "true");
  frame.className = "drop-overlay-frame";
  icon.className = "drop-overlay-icon";
  icon.innerHTML = UPLOAD_ICON_SVG;
  title.className = "drop-overlay-title";
  title.textContent = "Drop to add photos";
  hint.className = "drop-overlay-hint";
  hint.textContent = "JPEG, HEIC or PNG. New photos are added to the end of the list.";

  frame.append(icon, title, hint);
  overlay.appendChild(frame);
  return overlay;
}

export function installDropOverlay(options: DropOverlayOptions): DropOverlay {
  const doc = options.document ?? document;
  const win = doc.defaultView ?? window;
  const overlay = createOverlayElement(doc);

  /**
   * Every element the drag has entered and not yet left. `dragenter` and
   * `dragleave` fire for each nested element the pointer crosses (and again for
   * the overlay itself once it appears), so a simple on/off flip would flicker
   * or hide too early. The overlay stays up until the drag has left them all.
   */
  const targets = new Set<EventTarget>();
  let internalDrag = false;
  let idleTimer: number | undefined;

  const stopIdleTimer = () => {
    if (idleTimer !== undefined) {
      win.clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const reset = () => {
    targets.clear();
    stopIdleTimer();
    overlay.hidden = true;
  };

  const armIdleTimer = () => {
    stopIdleTimer();
    idleTimer = win.setTimeout(reset, DRAG_IDLE_TIMEOUT_MS);
  };

  const show = () => {
    if (!overlay.isConnected) {
      doc.body.appendChild(overlay);
    }
    overlay.hidden = false;
    armIdleTimer();
  };

  /** Elements removed mid-drag (a card replaced, say) never report `dragleave`. */
  const forgetDetachedTargets = () => {
    targets.forEach((target) => {
      if (target instanceof Node && !target.isConnected) {
        targets.delete(target);
      }
    });
  };

  /**
   * A drag the page started itself (a dragged image, selected text) is not a
   * file drop, even where the browser lists the image as a file.
   */
  const onDragStart = () => {
    internalDrag = true;
  };

  const onDragEnd = () => {
    internalDrag = false;
    reset();
  };

  /**
   * `dragend` goes to the dragged element, so it never arrives if that element
   * was removed mid-drag. Any new pointer press means that drag is over.
   */
  const onPointerDown = () => {
    internalDrag = false;
  };

  const onDragEnter = (event: DragEvent) => {
    if (internalDrag || !carriesFiles(event)) {
      return;
    }
    event.preventDefault();
    forgetDetachedTargets();
    if (event.target) {
      targets.add(event.target);
    }
    show();
  };

  const onDragOver = (event: DragEvent) => {
    if (internalDrag || !carriesFiles(event)) {
      return;
    }
    // Without this the browser refuses the drop and opens the file instead.
    event.preventDefault();
    try {
      event.dataTransfer!.dropEffect = "copy";
    } catch {
      // Some drags only allow other effects; the drop still works.
    }
    if (overlay.hidden) {
      // The drag is clearly still going: the overlay was dismissed early.
      if (event.target) {
        targets.add(event.target);
      }
      show();
    } else {
      armIdleTimer();
    }
  };

  const onDragLeave = (event: DragEvent) => {
    if (targets.size === 0) {
      return;
    }
    if (event.target) {
      targets.delete(event.target);
    }
    forgetDetachedTargets();
    if (targets.size === 0) {
      reset();
    }
  };

  const onDrop = (event: DragEvent) => {
    if (internalDrag || !carriesFiles(event)) {
      reset();
      return;
    }
    // The uploader handles its own drops; do not import the same files twice.
    const handled = event.defaultPrevented;
    // Stops the browser navigating to the file.
    event.preventDefault();
    reset();
    if (!handled) {
      options.onDrop(event.dataTransfer?.files ?? null);
    }
  };

  const listeners: Array<[string, (event: DragEvent) => void]> = [
    ["dragstart", onDragStart],
    ["dragend", onDragEnd],
    ["pointerdown", onPointerDown],
    ["dragenter", onDragEnter],
    ["dragover", onDragOver],
    ["dragleave", onDragLeave],
    ["drop", onDrop],
  ];
  listeners.forEach(([type, listener]) =>
    doc.addEventListener(type, listener as EventListener),
  );

  return {
    isActive: () => !overlay.hidden,
    dispose() {
      listeners.forEach(([type, listener]) =>
        doc.removeEventListener(type, listener as EventListener),
      );
      reset();
      overlay.remove();
    },
  };
}

/**
 * Bottom-left progress toasts for saving photos.
 *
 * A toast reports the editor's own work: preparing each photo (resizing,
 * re-encoding, writing metadata) and building the ZIP. The browser takes over
 * once a file is handed to it, and the page cannot see when the download
 * finishes. So a finished toast says the file is ready and was handed to the
 * browser; it never claims the file was downloaded.
 *
 * Several toasts can be on screen at once (a batch and a single photo, say);
 * each one tracks its own work. Progress is only ever shown as a fraction when
 * the work is genuinely countable (photos prepared out of the photos in the
 * batch). Everything else shows activity without a number.
 *
 * Accessibility: the toasts never take focus. Progress milestones are announced
 * politely and failures assertively, through two hidden live regions that exist
 * before anything is announced. The visible text is not itself live, so nothing
 * is read twice. Failures stay until dismissed; finished toasts leave on their
 * own, but not while the pointer is over them or focus is inside them.
 */

import {
  ALERT_ICON_SVG,
  CHECK_ICON_SVG,
  CIRCLE_ICON_SVG,
  CLOSE_ICON_SVG,
  DASH_ICON_SVG,
} from "./icons";

export type ToastItemState =
  | "waiting"
  | "working"
  | "done"
  | "failed"
  | "skipped";

export interface ToastOptions {
  /** Headline while the work is under way. Announced when the toast appears. */
  title: string;
  /** One name per photo for a batch. Leave out for a single photo. */
  items?: string[];
}

export interface ToastTask {
  /** Replaces the headline and announces it. */
  setTitle(title: string): void;
  /** Shows `done` of `total` steps finished. */
  setProgress(done: number, total: number): void;
  /** Shows that work is under way without claiming how much is left. */
  setIndeterminate(): void;
  /** Sets one photo's state; `note` replaces the state's usual wording. */
  setItem(index: number, state: ToastItemState, note?: string): void;
  /** The work finished and was handed over. */
  succeed(title: string, detail?: string): void;
  /** The work failed. Stays on screen until dismissed. */
  fail(title: string, detail?: string): void;
  /** Removes the toast without a result (the user cancelled). */
  dismiss(): void;
}

export interface DownloadToasts {
  begin(options: ToastOptions): ToastTask;
  /** Removes every toast and the container, for teardown. */
  destroy(): void;
}

/** How long a finished (successful) toast stays. */
const SUCCESS_LINGER_MS = 6000;
/** How long an announcement stays in its live region before it is cleared. */
const ANNOUNCEMENT_LINGER_MS = 5000;
/** Toasts beyond this many push out the oldest finished ones. */
const MAX_TOASTS = 4;

const ITEM_STATE_LABEL: Record<ToastItemState, string> = {
  waiting: "Waiting",
  working: "Preparing…",
  done: "Ready",
  failed: "Failed",
  skipped: "Skipped",
};

const ITEM_ICON: Record<Exclude<ToastItemState, "working">, string> = {
  waiting: CIRCLE_ICON_SVG,
  done: CHECK_ICON_SVG,
  failed: ALERT_ICON_SVG,
  skipped: DASH_ICON_SVG,
};

export function createDownloadToasts(doc: Document = document): DownloadToasts {
  const win = doc.defaultView ?? window;
  let container: HTMLElement | null = null;
  let politeRegion: HTMLElement;
  let alertRegion: HTMLElement;
  let sequence = 0;
  const announcementTimers = new Map<HTMLElement, number>();
  /** Takes a toast down and cancels its timers. */
  const removers = new Map<HTMLElement, () => void>();

  const create = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
  ) => {
    const element = doc.createElement(tag);
    if (className) {
      element.className = className;
    }
    return element;
  };

  const ensureContainer = () => {
    if (container?.isConnected) {
      return container;
    }
    const created = create("div", "download-toasts");
    politeRegion = create("div", "visually-hidden");
    politeRegion.setAttribute("role", "status");
    politeRegion.setAttribute("aria-live", "polite");
    politeRegion.setAttribute("aria-atomic", "true");
    alertRegion = create("div", "visually-hidden");
    alertRegion.setAttribute("role", "alert");
    created.append(politeRegion, alertRegion);
    doc.body.appendChild(created);
    container = created;
    return created;
  };

  const announce = (message: string, assertive: boolean) => {
    ensureContainer();
    const region = assertive ? alertRegion : politeRegion;
    region.textContent = message;
    const previous = announcementTimers.get(region);
    if (previous !== undefined) {
      win.clearTimeout(previous);
    }
    announcementTimers.set(
      region,
      win.setTimeout(() => {
        region.textContent = "";
        announcementTimers.delete(region);
      }, ANNOUNCEMENT_LINGER_MS),
    );
  };

  /** Makes room by removing the oldest toasts that are no longer working. */
  const trim = (host: HTMLElement) => {
    const cards = Array.from(
      host.querySelectorAll<HTMLElement>(".download-toast"),
    );
    let excess = cards.length - MAX_TOASTS;
    for (const card of cards) {
      if (excess <= 0) {
        break;
      }
      if (card.dataset.state !== "working") {
        removers.get(card)?.();
        excess--;
      }
    }
  };

  const begin = (options: ToastOptions): ToastTask => {
    const host = ensureContainer();
    const titleId = `download-toast-title-${++sequence}`;

    const card = create("div", "download-toast");
    const head = create("div", "download-toast-head");
    const statusIcon = create("span", "download-toast-icon");
    const title = create("div", "download-toast-title");
    const dismissButton = create("button", "download-toast-dismiss");
    const bar = create("div", "download-toast-bar");
    const fill = create("div", "download-toast-bar-fill");
    const detail = create("p", "download-toast-detail");

    card.dataset.state = "working";
    card.dataset.kind = options.items ? "batch" : "single";
    card.setAttribute("role", "group");
    card.setAttribute("aria-labelledby", titleId);
    statusIcon.setAttribute("aria-hidden", "true");
    title.id = titleId;
    title.textContent = options.title;
    dismissButton.type = "button";
    dismissButton.setAttribute("aria-label", "Dismiss");
    dismissButton.title = "Dismiss";
    dismissButton.innerHTML = CLOSE_ICON_SVG;
    dismissButton.hidden = true;
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-labelledby", titleId);
    bar.setAttribute("aria-valuemin", "0");
    detail.hidden = true;

    const spinner = () => create("span", "download-toast-spinner");
    statusIcon.appendChild(spinner());

    const rows = (options.items ?? []).map((name) => {
      const row = create("li", "download-toast-item");
      const rowIcon = create("span", "download-toast-item-icon");
      const label = create("span", "download-toast-item-name");
      const state = create("span", "download-toast-item-state");
      rowIcon.setAttribute("aria-hidden", "true");
      label.textContent = name;
      label.title = name;
      row.append(rowIcon, label, state);
      return { row, rowIcon, state };
    });
    const list = rows.length ? create("ul", "download-toast-items") : null;
    list?.append(...rows.map(({ row }) => row));

    head.append(statusIcon, title, dismissButton);
    card.append(head, bar);
    bar.appendChild(fill);
    card.appendChild(detail);
    if (list) {
      card.appendChild(list);
    }

    const showItem = (index: number, state: ToastItemState, note?: string) => {
      const item = rows[index];
      if (!item) {
        return;
      }
      item.row.dataset.state = state;
      item.state.textContent = note ?? ITEM_STATE_LABEL[state];
      if (state === "working") {
        item.rowIcon.replaceChildren(spinner());
        keepInView(item.row);
      } else {
        item.rowIcon.innerHTML = ITEM_ICON[state];
      }
    };

    /** Scrolls only the list, so the page behind the toast never moves. */
    const keepInView = (row: HTMLElement) => {
      if (!list) {
        return;
      }
      const bottom = row.offsetTop + row.offsetHeight;
      if (bottom > list.scrollTop + list.clientHeight) {
        list.scrollTop = bottom - list.clientHeight;
      } else if (row.offsetTop < list.scrollTop) {
        list.scrollTop = row.offsetTop;
      }
    };

    const setIndeterminate = () => {
      bar.classList.add("is-indeterminate");
      bar.removeAttribute("aria-valuenow");
      bar.removeAttribute("aria-valuemax");
      bar.removeAttribute("aria-valuetext");
      fill.style.transform = "";
    };

    const setProgress = (done: number, total: number) => {
      const safeTotal = Math.max(total, 1);
      const clamped = Math.min(Math.max(done, 0), safeTotal);
      bar.classList.remove("is-indeterminate");
      bar.setAttribute("aria-valuemax", String(safeTotal));
      bar.setAttribute("aria-valuenow", String(clamped));
      bar.setAttribute("aria-valuetext", `${clamped} of ${safeTotal}`);
      fill.style.transform = `scaleX(${clamped / safeTotal})`;
    };

    rows.forEach((_, index) => showItem(index, "waiting"));
    setIndeterminate();

    let finished = false;
    let lingerTimer: number | undefined;
    let pointerInside = false;
    let focusInside = false;

    const stopLinger = () => {
      if (lingerTimer !== undefined) {
        win.clearTimeout(lingerTimer);
        lingerTimer = undefined;
      }
    };

    const remove = () => {
      stopLinger();
      // Focus on a removed element drops to the page; hand it to a neighbour.
      const hadFocus = card.contains(doc.activeElement);
      const neighbour = Array.from(
        host.querySelectorAll<HTMLButtonElement>(
          ".download-toast-dismiss:not([hidden])",
        ),
      ).find((button) => !card.contains(button));
      card.remove();
      removers.delete(card);
      if (hadFocus) {
        neighbour?.focus({ preventScroll: true });
      }
    };
    removers.set(card, remove);

    /**
     * A successful toast leaves on its own, but not while it is being looked at:
     * the pointer is over it or focus is inside it.
     */
    const refreshLinger = () => {
      stopLinger();
      if (card.dataset.state === "done" && !pointerInside && !focusInside) {
        lingerTimer = win.setTimeout(remove, SUCCESS_LINGER_MS);
      }
    };
    card.addEventListener("pointerenter", () => {
      pointerInside = true;
      refreshLinger();
    });
    card.addEventListener("pointerleave", () => {
      pointerInside = false;
      refreshLinger();
    });
    card.addEventListener("focusin", () => {
      focusInside = true;
      refreshLinger();
    });
    card.addEventListener("focusout", () => {
      focusInside = false;
      refreshLinger();
    });
    dismissButton.addEventListener("click", remove);

    const finish = (
      state: "done" | "failed",
      headline: string,
      explanation?: string,
    ) => {
      if (finished) {
        return;
      }
      finished = true;
      card.dataset.state = state;
      statusIcon.innerHTML = state === "done" ? CHECK_ICON_SVG : ALERT_ICON_SVG;
      title.textContent = headline;
      detail.textContent = explanation ?? "";
      detail.hidden = !explanation;
      bar.hidden = true;
      dismissButton.hidden = false;
      announce(
        explanation ? `${headline}. ${explanation}` : headline,
        state === "failed",
      );
      refreshLinger();
    };

    host.appendChild(card);
    trim(host);
    announce(options.title, false);

    return {
      setTitle(next) {
        if (finished) {
          return;
        }
        title.textContent = next;
        announce(next, false);
      },
      setProgress(done, total) {
        if (!finished) {
          setProgress(done, total);
        }
      },
      setIndeterminate() {
        if (!finished) {
          setIndeterminate();
        }
      },
      setItem: showItem,
      succeed: (headline, explanation) =>
        finish("done", headline, explanation),
      fail: (headline, explanation) =>
        finish("failed", headline, explanation),
      dismiss: remove,
    };
  };

  // Live regions are only reliably announced when they were in the page before
  // their text changed, so the container exists from the start.
  if (doc.body) {
    ensureContainer();
  }

  return {
    begin,
    destroy() {
      Array.from(removers.values()).forEach((remove) => remove());
      announcementTimers.forEach((timer) => win.clearTimeout(timer));
      announcementTimers.clear();
      container?.remove();
      container = null;
    },
  };
}

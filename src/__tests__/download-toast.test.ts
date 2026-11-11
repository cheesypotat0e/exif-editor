/**
 * The progress toast on its own: what it shows for one photo and for a batch,
 * how it words an outcome, how it behaves with several at once, and what it
 * does for keyboard and screen-reader users.
 */
import { fireEvent, screen, within } from "@testing-library/dom";
import { createDownloadToasts, type DownloadToasts } from "../downloadToast";

const LINGER_MS = 6000;
const ANNOUNCEMENT_MS = 5000;

let toasts: DownloadToasts;

beforeEach(() => {
  jest.useFakeTimers();
  document.body.innerHTML = "";
  toasts = createDownloadToasts();
});

afterEach(() => {
  toasts.destroy();
  jest.useRealTimers();
});

const polite = () => document.querySelector('[role="status"]')!;
const assertive = () => document.querySelector('[role="alert"]')!;
const onScreen = () =>
  Array.from(document.querySelectorAll<HTMLElement>(".download-toast"));
const rowsOf = (card: HTMLElement) =>
  Array.from(card.querySelectorAll<HTMLElement>(".download-toast-item"));
const rowText = (row: HTMLElement) =>
  `${row.querySelector(".download-toast-item-name")!.textContent}|${row.querySelector(".download-toast-item-state")!.textContent}`;
const dismissButton = (card: HTMLElement) =>
  within(card).getByRole("button", { name: "Dismiss", hidden: true });

describe("a toast for one photo", () => {
  it("is a labelled group with a progress bar that shows activity but no number", () => {
    toasts.begin({ title: "Preparing a.jpg…" });

    const card = screen.getByRole("group", { name: "Preparing a.jpg…" });
    expect(card.getAttribute("data-state")).toBe("working");
    const bar = within(card).getByRole("progressbar");
    expect(bar.classList.contains("is-indeterminate")).toBe(true);
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    expect(card.querySelector(".download-toast-items")).toBeNull();
  });

  it("cannot be dismissed while the work is under way", () => {
    toasts.begin({ title: "Preparing a.jpg…" });
    expect(
      within(onScreen()[0]).queryByRole("button", { name: "Dismiss" }),
    ).toBeNull();
  });

  it("never takes focus", () => {
    const before = document.activeElement;
    const task = toasts.begin({ title: "Preparing a.jpg…" });
    task.succeed("a.jpg is ready");
    expect(document.activeElement).toBe(before);
  });

  it("says the file is ready and handed over, not that it was downloaded", () => {
    const task = toasts.begin({ title: "Preparing a.jpg…" });
    task.succeed("a.jpg is ready", "Handed to your browser to save.");

    const card = onScreen()[0];
    expect(card.getAttribute("data-state")).toBe("done");
    expect(card.textContent).toContain("a.jpg is ready");
    expect(card.textContent).toContain("Handed to your browser to save.");
    expect(card.textContent).not.toMatch(/downloaded|saved to/i);
    expect(
      within(card).queryByRole("progressbar", { hidden: true })!.hasAttribute("hidden"),
    ).toBe(true);
    expect(dismissButton(card).hasAttribute("hidden")).toBe(false);
  });

  it("describes a failure and keeps it until it is dismissed", () => {
    const task = toasts.begin({ title: "Preparing a.jpg…" });
    task.fail("Could not save a.jpg", "This photo cannot be saved as HEIC.");

    const card = onScreen()[0];
    expect(card.getAttribute("data-state")).toBe("failed");
    expect(card.querySelector(".download-toast-title")!.textContent).toBe(
      "Could not save a.jpg",
    );
    expect(card.querySelector(".download-toast-detail")!.textContent).toBe(
      "This photo cannot be saved as HEIC.",
    );

    jest.advanceTimersByTime(60 * 60 * 1000);
    expect(onScreen()).toHaveLength(1);

    fireEvent.click(dismissButton(card));
    expect(onScreen()).toHaveLength(0);
  });

  it("leaves by itself once it has succeeded", () => {
    toasts.begin({ title: "Preparing a.jpg…" }).succeed("a.jpg is ready");

    jest.advanceTimersByTime(LINGER_MS - 1);
    expect(onScreen()).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(onScreen()).toHaveLength(0);
  });

  it("does not leave while the pointer is over it, and leaves after the pointer goes", () => {
    toasts.begin({ title: "Preparing a.jpg…" }).succeed("a.jpg is ready");
    const card = onScreen()[0];

    fireEvent.pointerEnter(card);
    jest.advanceTimersByTime(10 * LINGER_MS);
    expect(onScreen()).toHaveLength(1);

    fireEvent.pointerLeave(card);
    jest.advanceTimersByTime(LINGER_MS);
    expect(onScreen()).toHaveLength(0);
  });

  it("does not leave while it is hovered at the moment it finishes", () => {
    const task = toasts.begin({ title: "Preparing a.jpg…" });
    fireEvent.pointerEnter(onScreen()[0]);
    task.succeed("a.jpg is ready");

    jest.advanceTimersByTime(10 * LINGER_MS);
    expect(onScreen()).toHaveLength(1);
  });

  it("does not leave while focus is inside it", () => {
    toasts.begin({ title: "Preparing a.jpg…" }).succeed("a.jpg is ready");
    const card = onScreen()[0];

    fireEvent.focusIn(card);
    jest.advanceTimersByTime(10 * LINGER_MS);
    expect(onScreen()).toHaveLength(1);

    fireEvent.focusOut(card);
    jest.advanceTimersByTime(LINGER_MS);
    expect(onScreen()).toHaveLength(0);
  });

  it("is removed by dismiss(), however many times that is called", () => {
    const task = toasts.begin({ title: "Waiting for the share sheet…" });
    task.dismiss();
    task.dismiss();
    expect(onScreen()).toHaveLength(0);
  });

  it("ignores updates after it has finished", () => {
    const task = toasts.begin({ title: "Preparing a.jpg…" });
    task.fail("Could not save a.jpg", "Why.");
    task.setTitle("Preparing a.jpg…");
    task.setProgress(1, 2);
    task.succeed("a.jpg is ready");

    const card = onScreen()[0];
    expect(card.getAttribute("data-state")).toBe("failed");
    expect(card.querySelector(".download-toast-title")!.textContent).toBe(
      "Could not save a.jpg",
    );
  });
});

describe("a toast for a batch", () => {
  const begin = () =>
    toasts.begin({ title: "Preparing 1 of 3…", items: ["a.jpg", "b.jpg", "c.jpg"] });

  it("lists every photo as waiting to begin with", () => {
    begin();
    expect(rowsOf(onScreen()[0]).map(rowText)).toEqual([
      "a.jpg|Waiting",
      "b.jpg|Waiting",
      "c.jpg|Waiting",
    ]);
  });

  it("shows each photo's own progress", () => {
    const task = begin();
    task.setItem(0, "working");
    expect(rowsOf(onScreen()[0]).map(rowText)[0]).toBe("a.jpg|Preparing…");

    task.setItem(0, "done");
    task.setItem(1, "working");
    task.setItem(2, "skipped", "Removed");
    expect(rowsOf(onScreen()[0]).map(rowText)).toEqual([
      "a.jpg|Ready",
      "b.jpg|Preparing…",
      "c.jpg|Removed",
    ]);
    expect(rowsOf(onScreen()[0]).map((row) => row.dataset.state)).toEqual([
      "done",
      "working",
      "skipped",
    ]);

    task.setItem(1, "failed");
    expect(rowText(rowsOf(onScreen()[0])[1])).toBe("b.jpg|Failed");
  });

  it("states each photo in words, not just icons or colour", () => {
    const task = begin();
    task.setItem(0, "done");
    task.setItem(1, "failed");
    const rows = rowsOf(onScreen()[0]);
    expect(rows[0].textContent).toContain("Ready");
    expect(rows[1].textContent).toContain("Failed");
    expect(rows.every((row) => row.querySelector('[aria-hidden="true"]'))).toBe(true);
  });

  it("shows overall progress as photos prepared out of photos in the batch", () => {
    const task = begin();
    task.setProgress(0, 3);
    const bar = within(onScreen()[0]).getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("0");

    task.setProgress(1, 3);
    expect(bar.getAttribute("aria-valuenow")).toBe("1");
    expect(bar.getAttribute("aria-valuemax")).toBe("3");
    expect(bar.getAttribute("aria-valuetext")).toBe("1 of 3");
    expect(bar.classList.contains("is-indeterminate")).toBe(false);
    // A third of the track, drawn as a scale so the bar never has to change layout.
    expect((bar.firstElementChild as HTMLElement).style.transform).toMatch(
      /^scaleX\(0\.333/,
    );
  });

  it("goes back to showing activity without a number when the amount is unknown", () => {
    const task = begin();
    task.setProgress(3, 3);
    task.setIndeterminate();
    const bar = within(onScreen()[0]).getByRole("progressbar");
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    expect(bar.classList.contains("is-indeterminate")).toBe(true);
    // The stale fraction must not outrank the indeterminate styling.
    expect((bar.firstElementChild as HTMLElement).style.transform).toBe("");
  });

  it("keeps progress within the bar whatever it is told", () => {
    const task = begin();
    const bar = within(onScreen()[0]).getByRole("progressbar");

    task.setProgress(9, 3);
    expect(bar.getAttribute("aria-valuenow")).toBe("3");
    task.setProgress(-2, 3);
    expect(bar.getAttribute("aria-valuenow")).toBe("0");
    task.setProgress(1, 0);
    expect(bar.getAttribute("aria-valuemax")).toBe("1");
  });

  it("gives long names a tooltip so the full name is never lost", () => {
    const long = `${"very-long-".repeat(10)}name.jpg`;
    toasts.begin({ title: "Preparing 1 of 1…", items: [long] });
    expect(
      onScreen()[0].querySelector(".download-toast-item-name")!.getAttribute("title"),
    ).toBe(long);
  });

  it("ignores a photo that is not in the batch", () => {
    const task = begin();
    expect(() => task.setItem(7, "done")).not.toThrow();
    expect(rowsOf(onScreen()[0])).toHaveLength(3);
  });
});

describe("several toasts at once", () => {
  it("track their own work", () => {
    const first = toasts.begin({ title: "Preparing a.jpg…" });
    const second = toasts.begin({ title: "Preparing b.jpg…" });

    first.fail("Could not save a.jpg", "Why.");
    expect(onScreen().map((card) => card.dataset.state)).toEqual(["failed", "working"]);

    second.succeed("b.jpg is ready");
    expect(onScreen().map((card) => card.dataset.state)).toEqual(["failed", "done"]);

    jest.advanceTimersByTime(LINGER_MS);
    expect(onScreen().map((card) => card.dataset.state)).toEqual(["failed"]);
  });

  it("dismissing one leaves the others", () => {
    toasts.begin({ title: "Preparing a.jpg…" }).fail("Could not save a.jpg");
    toasts.begin({ title: "Preparing b.jpg…" }).fail("Could not save b.jpg");

    fireEvent.click(dismissButton(onScreen()[0]));
    expect(
      onScreen().map((card) => card.querySelector(".download-toast-title")!.textContent),
    ).toEqual(["Could not save b.jpg"]);
  });

  it("hands keyboard focus to another toast when the focused one is dismissed", () => {
    toasts.begin({ title: "Preparing a.jpg…" }).fail("Could not save a.jpg");
    toasts.begin({ title: "Preparing b.jpg…" }).fail("Could not save b.jpg");
    const [first, second] = onScreen();

    dismissButton(first).focus();
    fireEvent.click(dismissButton(first));

    expect(document.activeElement).toBe(dismissButton(second));
  });

  it("makes room by removing the oldest finished toasts, never one still working", () => {
    const first = toasts.begin({ title: "one" });
    toasts.begin({ title: "two" });
    toasts.begin({ title: "three" });
    toasts.begin({ title: "four" });
    first.fail("one failed");

    toasts.begin({ title: "five" });
    const titles = () =>
      onScreen().map((card) => card.querySelector(".download-toast-title")!.textContent);
    expect(titles()).toEqual(["two", "three", "four", "five"]);

    // Everything left is still working, so nothing may be removed.
    toasts.begin({ title: "six" });
    expect(titles()).toEqual(["two", "three", "four", "five", "six"]);
  });
});

describe("for screen readers", () => {
  it("has its live regions in the page before anything is announced", () => {
    expect(polite().getAttribute("aria-live")).toBe("polite");
    expect(polite().textContent).toBe("");
    expect(assertive().textContent).toBe("");
  });

  it("announces the start and each new headline politely", () => {
    const task = toasts.begin({ title: "Preparing 1 of 2…", items: ["a.jpg", "b.jpg"] });
    expect(polite().textContent).toBe("Preparing 1 of 2…");

    task.setTitle("Preparing 2 of 2…");
    expect(polite().textContent).toBe("Preparing 2 of 2…");
    expect(assertive().textContent).toBe("");
  });

  it("announces an outcome with its explanation", () => {
    toasts.begin({ title: "Preparing a.jpg…" }).succeed("a.jpg is ready", "Handed to your browser to save.");
    expect(polite().textContent).toBe("a.jpg is ready. Handed to your browser to save.");
  });

  it("announces a failure assertively, so it interrupts", () => {
    toasts.begin({ title: "Preparing a.jpg…" }).fail("Could not save a.jpg", "Why.");
    expect(assertive().textContent).toBe("Could not save a.jpg. Why.");
    expect(polite().textContent).toBe("Preparing a.jpg…");
  });

  it("clears an announcement after a while so it is not read again in browse mode", () => {
    toasts.begin({ title: "Preparing a.jpg…" });
    jest.advanceTimersByTime(ANNOUNCEMENT_MS);
    expect(polite().textContent).toBe("");
  });

  it("keeps the visible text out of the live regions", () => {
    const task = toasts.begin({ title: "Preparing 1 of 2…", items: ["a.jpg", "b.jpg"] });
    task.setItem(0, "working");
    expect(onScreen()[0].closest("[aria-live]")).toBeNull();
    expect(polite().contains(onScreen()[0])).toBe(false);
  });

  it("is not a landmark, so it does not clutter landmark navigation", () => {
    toasts.begin({ title: "Preparing a.jpg…" });
    expect(document.querySelector(".download-toasts")!.hasAttribute("role")).toBe(false);
  });
});

describe("its place in the page", () => {
  it("comes back if the page replaced its container", () => {
    document.body.innerHTML = "<p>new page</p>";
    toasts.begin({ title: "Preparing a.jpg…" });

    expect(document.querySelector(".download-toasts")).not.toBeNull();
    expect(onScreen()).toHaveLength(1);
    expect(polite().textContent).toBe("Preparing a.jpg…");
  });

  it("is removed entirely by destroy()", () => {
    toasts.begin({ title: "Preparing a.jpg…" });
    toasts.destroy();
    expect(document.querySelector(".download-toasts")).toBeNull();
  });
});

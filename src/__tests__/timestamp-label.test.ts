/**
 * Sharing a timestamp label between photos: the existing "Copy timestamp label"
 * button, pinned down as it behaves today, and "Copy timestamp label to all",
 * which does the same for every photo that does not have the label yet.
 */
import { fireEvent } from "@testing-library/dom";
import * as client from "../render/client";
import {
  button,
  cards,
  enableLabel,
  field,
  installBrowserStandIns,
  jpegFile,
  openFiles,
  renderStandIn,
} from "./support/app";

jest.mock("../render/client", () => ({
  renderJpeg: jest.fn(),
  renderPixels: jest.fn(),
  renderImage: jest.fn(),
}));

beforeAll(async () => {
  installBrowserStandIns();
  jest.mocked(client.renderJpeg).mockImplementation(renderStandIn());
  await import("../main");
});

afterEach(() => {
  cards().forEach((card) => button(card, "Clear").click());
  document.getElementById("fileList")!.replaceChildren();
  document.getElementById("status")!.textContent = "";
});

const status = () => document.getElementById("status")!.textContent;
const copy = (card: HTMLElement) => button(card, "Copy timestamp label");
const copyToAll = (card: HTMLElement) => button(card, "Copy timestamp label to all");
const lines = (card: HTMLElement) =>
  [1, 2, 3, 4].map((index) => field(card, `Timestamp address line ${index}`).value);
const hasLabel = (card: HTMLElement) =>
  field(card, "Add timestamp to photo").checked;
const typeLine = (card: HTMLElement, index: number, value: string) =>
  fireEvent.input(field(card, `Timestamp address line ${index}`), {
    target: { value },
  });

async function openPhotos(count: number) {
  const opened = await openFiles(
    ...Array.from({ length: count }, (_, index) => jpegFile(`photo-${index + 1}.jpg`)),
  );
  expect(opened).toHaveLength(count);
  return opened;
}

/** Whether each card currently offers the label, one flag per button. */
const offers = (all: HTMLElement[]) =>
  all.map((card) => ({
    single: !copy(card).hidden,
    toAll: !copyToAll(card).hidden,
  }));

describe("Copy timestamp label", () => {
  it("is not offered until some photo has a label", async () => {
    const all = await openPhotos(3);
    expect(offers(all)).toEqual(Array(3).fill({ single: false, toAll: false }));
  });

  it("is offered to the photos without the label once one photo has it", async () => {
    const [first, ...others] = await openPhotos(3);
    enableLabel(first, "Home", "Dallas");

    expect(offers([first])[0].single).toBe(false);
    expect(offers(others).map((offer) => offer.single)).toEqual([true, true]);
  });

  it("copies the label into that photo and keeps the two in step", async () => {
    const [first, second, third] = await openPhotos(3);
    enableLabel(first, "Home", "Dallas");

    copy(second).click();

    expect(hasLabel(second)).toBe(true);
    expect(lines(second)).toEqual(["Home", "Dallas", "", ""]);
    expect(field(second, "Timestamp address line 1").disabled).toBe(false);
    expect(hasLabel(third)).toBe(false);

    typeLine(first, 1, "Work");
    expect(lines(second)[0]).toBe("Work");
    typeLine(second, 2, "Austin");
    expect(lines(first)[1]).toBe("Austin");
    expect(lines(third)).toEqual(["", "", "", ""]);
  });

  it("stops being offered to the photo that took it, and goes on being offered to the rest", async () => {
    const [first, second, third] = await openPhotos(3);
    enableLabel(first, "Home");

    copy(second).click();

    expect(offers([first, second, third]).map((offer) => offer.single)).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("is withdrawn when two different labels exist, as there is no single one to copy", async () => {
    const [first, second, third] = await openPhotos(3);
    enableLabel(first, "Home");
    enableLabel(second, "Office");

    expect(offers([first, second, third]).map((offer) => offer.single)).toEqual([
      false,
      false,
      false,
    ]);
    copy(third).click();
    expect(hasLabel(third)).toBe(false);
  });

  it("comes back when only one label is left", async () => {
    const [first, second, third] = await openPhotos(3);
    enableLabel(first, "Home");
    enableLabel(second, "Office");

    typeLine(second, 1, "");

    expect(offers([second, third]).map((offer) => offer.single)).toEqual([true, true]);
    expect(offers([first])[0].single).toBe(false);
  });

  it("is withdrawn again when the label is switched off", async () => {
    const [first, second] = await openPhotos(2);
    enableLabel(first, "Home");
    expect(offers([second])[0].single).toBe(true);

    const toggle = field(first, "Add timestamp to photo");
    toggle.checked = false;
    fireEvent.change(toggle);

    expect(offers([first, second]).map((offer) => offer.single)).toEqual([false, false]);
  });
});

describe("Copy timestamp label to all", () => {
  it("sits directly below Copy timestamp label", async () => {
    const [first] = await openPhotos(1);

    expect(copy(first).nextElementSibling).toBe(copyToAll(first));
    expect(copyToAll(first).className).toBe(copy(first).className);
    expect(copyToAll(first).getAttribute("type")).toBe("button");
  });

  it("has a name that says what it does and starts with what it shows", async () => {
    const [first] = await openPhotos(1);
    const label = copyToAll(first).getAttribute("aria-label")!;

    expect(label).toBe("Copy timestamp label to all other photos");
    expect(label.startsWith(copyToAll(first).textContent!)).toBe(true);
  });

  it("is shown and hidden exactly when Copy timestamp label is", async () => {
    const all = await openPhotos(3);
    const [first, second, third] = all;
    const sameVisibility = () =>
      offers(all).forEach((offer) => expect(offer.toAll).toBe(offer.single));

    sameVisibility();
    expect(offers(all).some((offer) => offer.toAll)).toBe(false);

    enableLabel(first, "Home");
    sameVisibility();
    expect(offers(all).map((offer) => offer.toAll)).toEqual([false, true, true]);

    copy(second).click();
    sameVisibility();
    expect(offers(all).map((offer) => offer.toAll)).toEqual([false, false, true]);

    enableLabel(third, "Elsewhere");
    sameVisibility();
    expect(offers(all).some((offer) => offer.toAll)).toBe(false);

    typeLine(third, 1, "");
    sameVisibility();
    expect(offers(all).map((offer) => offer.toAll)).toEqual([false, false, true]);
  });

  it("gives every photo that lacks the label that label", async () => {
    const [first, second, third, fourth] = await openPhotos(4);
    enableLabel(first, "Home", "Dallas");

    copyToAll(third).click();

    [second, third, fourth].forEach((card) => {
      expect(hasLabel(card)).toBe(true);
      expect(lines(card)).toEqual(["Home", "Dallas", "", ""]);
      expect(field(card, "Timestamp address line 1").disabled).toBe(false);
    });
    expect(lines(first)).toEqual(["Home", "Dallas", "", ""]);
    expect(status()).toBe("Copied the timestamp label to 3 photos.");
  });

  it("includes the photo it was pressed on", async () => {
    const [first, second] = await openPhotos(2);
    enableLabel(first, "Home");

    copyToAll(second).click();

    expect(lines(second)).toEqual(["Home", "", "", ""]);
    expect(status()).toBe("Copied the timestamp label to 1 photo.");
  });

  it("links the photos as Copy timestamp label does, so later edits reach all of them", async () => {
    const all = await openPhotos(4);
    const [first, second, third, fourth] = all;
    enableLabel(first, "Home");
    copyToAll(second).click();

    typeLine(fourth, 2, "Dallas");
    all.forEach((card) => expect(lines(card)).toEqual(["Home", "Dallas", "", ""]));

    typeLine(first, 1, "Work");
    expect(lines(third)[0]).toBe("Work");
  });

  it("withdraws both buttons everywhere once every photo has the label", async () => {
    const all = await openPhotos(3);
    enableLabel(all[0], "Home");

    copyToAll(all[1]).click();

    expect(offers(all)).toEqual(Array(3).fill({ single: false, toAll: false }));
  });

  it("leaves photos that already have the label as they are", async () => {
    const [first, second, third, fourth] = await openPhotos(4);
    enableLabel(first, "Home");
    copy(second).click();

    copyToAll(third).click();

    expect(lines(fourth)).toEqual(["Home", "", "", ""]);
    // Only the two that were missing it.
    expect(status()).toBe("Copied the timestamp label to 2 photos.");
  });

  it("does nothing when there is no single label to copy", async () => {
    const [first, second, third] = await openPhotos(3);
    enableLabel(first, "Home");
    enableLabel(second, "Office");

    // The button is hidden here, but pressing it by other means must not do anything either.
    fireEvent.click(copyToAll(third));

    expect(hasLabel(third)).toBe(false);
    expect(lines(first)).toEqual(["Home", "", "", ""]);
    expect(lines(second)).toEqual(["Office", "", "", ""]);
  });

  it("does not touch the photos' labels when the single-copy button is used", async () => {
    const [first, second, third] = await openPhotos(3);
    enableLabel(first, "Home");

    copy(second).click();

    expect(hasLabel(third)).toBe(false);
    expect(offers([third])[0]).toEqual({ single: true, toAll: true });
  });

  it("is offered to a photo added later", async () => {
    const [first] = await openPhotos(1);
    enableLabel(first, "Home");

    const [, added] = await openFiles(jpegFile("later.jpg"));

    expect(offers([added])[0]).toEqual({ single: true, toAll: true });
  });

  it("keeps keyboard focus nearby when the button it was pressed with goes away", async () => {
    const [first, second] = await openPhotos(2);
    enableLabel(first, "Home");

    copyToAll(second).focus();
    copyToAll(second).click();

    expect(document.activeElement).toBe(field(second, "Add timestamp to photo"));
  });

  it("does not take focus when it was not holding it", async () => {
    const [first, second] = await openPhotos(2);
    enableLabel(first, "Home");
    (document.activeElement as HTMLElement | null)?.blur();

    copyToAll(second).click();

    expect(document.activeElement).toBe(document.body);
  });
});

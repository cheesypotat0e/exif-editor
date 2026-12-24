/** Photoshop resources (APP13) and the IPTC tags in them: decoding, checked against ExifTool where it decodes the same tag, and the panels. */
jest.mock("../render/client", () => ({ renderJpeg: jest.fn(), renderPixels: jest.fn() }));

import { parseIptcTags, parsePhotoshopTags } from "../formats/photoshop";
import { fireEvent, waitFor } from "@testing-library/dom";
import { editPhotoshop } from "../formats/photoshopEdit";
import * as client from "../render/client";
import {
  button,
  bytesOf,
  field,
  installBrowserStandIns,
  openFiles,
  recordDownloads,
  renderStandIn,
  setWidth,
} from "./support/app";
import { buildJpeg, buildTiff, completeExifSpec, concatBytes, jpegExifSegment, jpegXmpSegment } from "./support/builders";
import { closeExiftool, readTags } from "./support/exiftool";
import { setupMainDom } from "./support/helpers";

const ascii = (text: string) => new TextEncoder().encode(text);
const u8 = (...values: number[]) => Uint8Array.from(values);
const u16 = (...values: number[]) => u8(...values.flatMap((v) => [(v >> 8) & 0xff, v & 0xff]));
const u32 = (...values: number[]) => u16(...values.flatMap((v) => [v >>> 16, v & 0xffff]));
const pascal = (text: string) => concatBytes(u8(text.length), ascii(text));
const utf16 = (text: string) => u16(...[...text].map((c) => c.charCodeAt(0)));
const unicode = (text: string) => concatBytes(u32(text.length + 1), utf16(`${text}\0`));
const f32 = (value: number) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setFloat32(0, value);
  return out;
};
const f64 = (value: number) => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value);
  return out;
};
const pad = (bytes: Uint8Array) => (bytes.length % 2 ? concatBytes(bytes, u8(0)) : bytes);
const resource = (id: number, data: Uint8Array, name = "") =>
  concatBytes(ascii("8BIM"), u16(id), pad(pascal(name)), u32(data.length), pad(data));
const app13 = (data: Uint8Array) => {
  const payload = concatBytes(ascii("Photoshop 3.0\0"), data);
  return concatBytes(u8(0xff, 0xed), u16(payload.length + 2), payload);
};
const jpeg = (...segments: Uint8Array[]) => buildJpeg({ width: 80, height: 60, segments });
const parse = (bytes: Uint8Array) => parsePhotoshopTags(bytes.slice().buffer);
const valueOf = (id: number, data: Uint8Array, name = "") => parse(jpeg(app13(resource(id, data, name))))[0].value;

const iptc = (record: number, dataSet: number, data: Uint8Array) =>
  concatBytes(u8(0x1c, record, dataSet), u16(data.length), data);
const item = (key: string, type: string, data: Uint8Array) =>
  concatBytes(key.length === 4 ? u32(0) : u32(key.length), ascii(key), ascii(type), data);
const object = (...items: Uint8Array[]) =>
  concatBytes(unicode(""), u32(0), ascii("null"), u32(items.length), ...items);
const descriptor = (...items: Uint8Array[]) => concatBytes(u32(16), object(...items));
const knot = (selector: number) => concatBytes(u16(selector), new Uint8Array(24));

const COMMON = [
  resource(0x040a, u8(1)),
  resource(0x040b, ascii("https://example.com/a")),
  resource(
    0x041e,
    concatBytes(u32(2), u32(0, 1), unicode("https://one.example"), u32(0, 2), unicode("https://two.example")),
  ),
  resource(0x03ee, concatBytes(pascal("Sky"), pascal("Hair mask"))),
  resource(0x042d, concatBytes(u16(2), u32(7, 12))),
  resource(0x0bb7, concatBytes(pascal("Cutout"), u32(0), u16(0))),
  resource(
    0x0404,
    concatBytes(
      iptc(1, 90, ascii("\x1b%G")),
      iptc(2, 0, u16(4)),
      iptc(2, 25, ascii("naïve")),
      iptc(2, 25, ascii("beach")),
      iptc(2, 80, ascii("Ada")),
      // An extended data set: the size follows in 4 bytes.
      concatBytes(u8(0x1c, 2, 120), u16(0x8004), u32(7), ascii("Caption")),
    ),
  ),
];

afterAll(closeExiftool);

describe("parsePhotoshopTags", () => {
  it("agrees with ExifTool", async () => {
    const file = jpeg(app13(concatBytes(...COMMON)));
    const values = Object.fromEntries(parse(file).map((tag) => [tag.label, tag.value]));
    expect(values).toEqual({
      CopyrightFlag: "Copyrighted",
      URL: "https://example.com/a",
      URL_List: "https://one.example\nhttps://two.example",
      AlphaChannelsNames: "Sky\nHair mask",
      LayerSelectionIDs: "7, 12",
      ClippingPathName: "Cutout",
      IPTCData: "5 tags, listed under IPTC tags",
    });

    expect(parseIptcTags(file.slice().buffer).map(({ id, label, value }) => [id, label, value])).toEqual([
      ["1:90", "Character set", "UTF-8"],
      ["2:0", "Record version", "4"],
      ["2:25", "Keywords", "naïve; beach"],
      ["2:80", "By-line", "Ada"],
      ["2:120", "Caption", "Caption"],
    ]);

    const tags = await readTags(file, ".jpg", ["U", "Photoshop:all", "IPTC:all"]);
    expect(tags).toMatchObject({
      "Photoshop:CopyrightFlag": 1,
      "Photoshop:URL": "https://example.com/a",
      "Photoshop:URL_List": [
        expect.stringContaining("https://one.example"),
        expect.stringContaining("https://two.example"),
      ],
      "Photoshop:LayerSelectionIDs": "7 12",
      "Photoshop:ClippingPathName": "Cutout",
      "IPTC:Keywords": ["naïve", "beach"],
      "IPTC:By-line": "Ada",
      "IPTC:Caption-Abstract": "Caption",
    });
    expect(tags["Photoshop:AlphaChannelsNames"]).toMatch(/Sky.*Hair mask/);
  }, 30_000);

  it("decodes paths, flags and colors", () => {
    const path = concatBytes(knot(6), knot(8), knot(0), knot(1), knot(2), knot(1), knot(3), knot(4), knot(5));
    expect(valueOf(0x07d0, path, "Path 1")).toBe('"Path 1": 1 closed subpath, 1 open subpath, 5 anchor points');
    expect(parse(jpeg(app13(resource(0x0bb6, path)))).map((tag) => tag.label)).toEqual(["PathInfo"]);
    expect(valueOf(0x0410, u8(0))).toBe("No");
    expect(valueOf(0x0411, u8(1))).toBe("Yes, intentionally not color-managed");
    expect(valueOf(0x0415, concatBytes(unicode("Ciel é"), unicode("B")))).toBe("Ciel é\nB");
    expect(valueOf(0x0413, concatBytes(u32(1, 4), u32(0)))).toBe("Version 1, 4 bytes of screen settings");
    expect(valueOf(0x03f2, u16(0, 65535, 0, 0, 0))).toBe("RGB 255, 0, 0 (#ff0000)");
    expect(valueOf(0x03f2, u16(2, 0, 65535, 65535, 65535))).toBe("CMYK 100%, 0%, 0%, 0%");
    expect(valueOf(0x03f2, u16(7, 5000, -1250, 300, 0))).toBe("Lab 50, -12.5, 3");
  });

  it("decodes every color sampler version", () => {
    expect(valueOf(0x0431, concatBytes(u32(1, 1), u32(12.5 * 65536, 34 * 65536), u16(0)))).toBe(
      "#1: X 12.5, Y 34 (RGB)",
    );
    expect(valueOf(0x0431, concatBytes(u32(2, 1), f32(12.5), f32(34), u16(2, 8)))).toBe("#1: X 12.5, Y 34 (CMYK)");
    const third = concatBytes(u32(1), f32(12.5), f32(34), u16(0));
    expect(valueOf(0x0431, concatBytes(u32(3, 2), third, third))).toBe(
      "#1: X 12.5, Y 34 (RGB)\n#2: X 12.5, Y 34 (RGB)",
    );
  });

  it("lists layer comps, timeline and measurement scale", () => {
    const comp = concatBytes(
      ascii("Objc"),
      object(item("Nm  ", "TEXT", unicode("Night")), item("compID", "long", u32(5))),
    );
    expect(valueOf(0x0429, descriptor(item("list", "VlLs", concatBytes(u32(1), comp))))).toBe(
      "list[1].name: Night\nlist[1].compID: 5",
    );
    expect(
      valueOf(0x0433, descriptor(item("enabled", "bool", u8(1)), item("frameRate", "doub", f64(29.97)))),
    ).toBe("enabled: yes\nframeRate: 29.97");
    expect(
      valueOf(
        0x0432,
        descriptor(
          item("pixelLength", "UntF", concatBytes(ascii("#Pxl"), f64(10))),
          item("odd", "????", u8()),
          item("x", "long", u32(1)),
        ),
      ),
    ).toBe("pixelLength: 10 px\n(the rest could not be decoded)");
  });

  it("names the platform and printer of print settings", () => {
    const deviceName = u8(...[..."HP LaserJet"].flatMap((c) => [c.charCodeAt(0), 0]));
    expect(valueOf(0x043d, concatBytes(u16(0), deviceName, new Uint8Array(42)))).toBe(
      "Windows print settings, printer: HP LaserJet (66 bytes)",
    );
    expect(valueOf(0x043c, u8(1, 2))).toBe("macOS print settings (2 bytes)");
  });

  it("joins resources split across segments and lists unknown ones by size", () => {
    const data = concatBytes(resource(0x2222, new Uint8Array(3)), resource(0x040b, ascii("https://example.com")));
    expect(parse(jpeg(app13(data.subarray(0, 30)), app13(data.subarray(30))))).toEqual([
      expect.objectContaining({ id: 0x2222, label: "Unknown", value: "3 bytes" }),
      expect.objectContaining({ id: 0x040b, value: "https://example.com" }),
    ]);
  });

  it("formats IPTC dates, codes, numbers and text", () => {
    const values = (...sets: Uint8Array[]) =>
      parseIptcTags(jpeg(app13(resource(0x0404, concatBytes(...sets)))).slice().buffer).map((tag) => [
        tag.group,
        tag.label,
        tag.value,
      ]);
    expect(
      values(
        iptc(2, 55, ascii("20260102")),
        iptc(2, 60, ascii("062751-0500")),
        iptc(2, 62, ascii("sometime")),
        iptc(2, 10, ascii("1")),
        iptc(2, 116, u8(0xa9, 0x20, 0x41)), // Latin-1
        iptc(2, 202, u8(1, 0, 2, 3, 4)),
        iptc(2, 199, ascii("x")),
        iptc(3, 20, u16(0x4142)),
        iptc(2, 105, ascii("cut off")).subarray(0, 8),
      ),
    ).toEqual([
      ["Application", "Date created", "2026-01-02"],
      ["Application", "Time created", "06:27:51-05:00"],
      ["Application", "Digital creation date", "sometime"],
      ["Application", "Urgency", "1 (most urgent)"],
      ["Application", "Copyright notice", "© A"],
      ["Application", "Preview data", "5 bytes"],
      ["Application", "Unknown", "x"],
      ["News photo", "Image width", "16706"],
    ]);
  });

  it("survives damaged data", () => {
    const data = concatBytes(...COMMON, resource(0x0429, descriptor(item("a", "long", u32(1)))));
    for (let length = 0; length < data.length; length++) {
      const file = jpeg(app13(data.subarray(0, length)));
      expect(() => [parse(file), parseIptcTags(file.slice().buffer)]).not.toThrow();
    }
    expect(valueOf(0x041e, u32(0xffffffff))).toBe("4 bytes (could not be decoded)");
    expect(parse(jpeg())).toEqual([]);
  });
});

describe("IPTC and Photoshop panels", () => {
  beforeAll(async () => {
    setupMainDom();
    installBrowserStandIns();
    jest.mocked(client.renderJpeg).mockImplementation(renderStandIn());
    await import("../main");
  });

  it("shows editable grouped tags, only for photos that have them", async () => {
    const file = (name: string, bytes: Uint8Array) => new File([bytes as BlobPart], name, { type: "image/jpeg" });
    const url = "<img src=x>";
    const [withTags, without] = await openFiles(
      file(
        "a.jpg",
        jpeg(
          app13(
            concatBytes(
              resource(0x040b, ascii(url)),
              resource(0x0410, u8(1)),
              resource(0x03f2, u16(0, 0, 0, 0, 0)),
              resource(0x0404, iptc(2, 80, ascii("Ada"))),
            ),
          ),
        ),
      ),
      file("b.jpg", jpeg()),
    );
    const [iptcPanel, panel] = withTags.querySelectorAll(".tag-panel");
    // Right below the form fields, above the map.
    expect(iptcPanel.previousElementSibling).toBe(withTags.querySelector("form.file-fields"));
    expect(panel.nextElementSibling).toBe(withTags.querySelector(".gps-editor"));
    expect(iptcPanel.querySelector("summary")!.textContent).toBe("IPTC tags: 1");
    expect(field(withTags, "By-line (2:80)").value).toBe("Ada");
    expect(panel.querySelector("summary")!.textContent).toBe("Photoshop tags (APP13): 4");
    expect([...panel.querySelectorAll(".metadata-subheading")].map((el) => el.textContent)).toEqual([
      "Copyright & attribution",
      "Workspace & editing state",
      "Embedded metadata & print drivers",
    ]);
    expect(field(withTags, "URL (0x040B)").value).toBe(url);
    expect(panel.querySelector("img")).toBeNull();
    expect(field(withTags, "Watermark (0x0410)").value).toBe("Yes");
    expect(field(withTags, "BackgroundColor (0x03F2) RGB").value).toBe("#000000");
    expect(button(withTags, "Edit 1 IPTC tag")).toBeDefined();
    expect(without.querySelector(".tag-panel")).toBeNull();
  });

  it("puts IIM dates first and saves independent changes through repeated downloads and Sanitize", async () => {
    const packet = concatBytes(
      iptc(1, 90, ascii("\x1b%G")),
      iptc(1, 70, ascii("20260325")),
      iptc(1, 80, ascii("045900+0000")),
      iptc(2, 0, u16(4)),
      iptc(2, 25, ascii("Été")),
      iptc(2, 25, ascii("Beach")),
      iptc(2, 30, ascii("20260330")),
      iptc(2, 35, ascii("120000+0200")),
      iptc(2, 37, ascii("20260401")),
      iptc(2, 38, ascii("130000")),
      iptc(2, 47, ascii("20250910")),
      iptc(2, 47, ascii("20250911")),
      iptc(2, 55, ascii("20260320")),
      iptc(2, 60, ascii("094317+0530")),
      iptc(2, 62, ascii("20260321")),
      iptc(2, 63, ascii("094317-0500")),
      iptc(2, 120, ascii("Caption")),
    );
    const photo = jpeg(
      app13(concatBytes(resource(0x0404, packet), resource(0x0425, new Uint8Array(16)), ...COMMON.slice(0, 6))),
      jpegExifSegment(buildTiff(completeExifSpec())),
    );
    const card = (await openFiles(new File([photo as BlobPart], "edits.jpg", { type: "image/jpeg" }))).at(-1)!;
    const { downloads, restore } = recordDownloads();
    const edit = (name: string, value: string) => fireEvent.input(field(card, name), { target: { value } });
    async function download() {
      const index = downloads.length;
      fireEvent.click(button(card, "Download"));
      await waitFor(() => expect(downloads).toHaveLength(index + 1));
      return bytesOf(downloads[index].blob);
    }
    try {
      expect(card.querySelectorAll(".iptc-date-row")).toHaveLength(7);
      expect(card.querySelector(".gps-coordinate-group")!.previousElementSibling!.classList).toContain(
        "iptc-date-row",
      );
      expect(card.querySelector(".tag-panel summary")!.textContent).toBe("IPTC tags: 4");
      expect(field(card, "IPTC Created UTC offset").value).toBe("+05:30");
      edit("IPTC Created date", "2024-02-29");
      edit("IPTC Created time", "00:15:01");
      edit("IPTC Created UTC offset", "+05:45");
      expect(card.querySelector(".iptc-date-row")!.textContent).toContain("UTC 2024-02-28 18:30:01");
      edit("Keywords (2:25) 2", "Spring; literal");
      edit("Caption (2:120)", "New 🗻 caption");
      edit("URL (0x040B)", "https://example.org/longer");
      edit("CopyrightFlag (0x040A)", "Not marked as copyrighted");
      edit("LayerSelectionIDs (0x042D) Layer IDs, comma separated", "4, 5, 100");
      const saved = await download();
      const tags = await readTags(saved, ".jpg", ["IPTC:all", "Photoshop:all", "CurrentIPTCDigest", "U"]);
      expect(tags).toMatchObject({
        "IPTC:DateCreated": "2024:02:29",
        "IPTC:TimeCreated": "00:15:01+05:45",
        "IPTC:Keywords": ["Été", "Spring; literal"],
        "IPTC:Caption-Abstract": "New 🗻 caption",
        "Photoshop:URL": "https://example.org/longer",
        "Photoshop:CopyrightFlag": 0,
        "Photoshop:LayerSelectionIDs": "4 5 100",
      });
      expect(tags["Photoshop:IPTCDigest"]).toMatch(/^[0-9a-f]{32}$/);
      expect(tags["Photoshop:IPTCDigest"]).toBe(tags["File:CurrentIPTCDigest"]);
      setWidth(card, 60);
      const resized = await download();
      expect(parse(resized)).toEqual(parse(saved));
      expect(parseIptcTags(resized.slice().buffer)).toEqual(parseIptcTags(saved.slice().buffer));

      // A pending invalid edit must not block removal of the entire resource.
      edit("IPTC Created UTC offset", "+25:99");
      const capture = [...card.querySelectorAll(".row")].find((r) => r.textContent!.includes("DateTimeOriginal"))!;
      fireEvent.input(capture.querySelector("input[type=hidden]")!, { target: { value: "2026-12-31T23:45:12" } });
      fireEvent.click(button(card, "Sanitize"));
      expect(card.querySelector(".iptc-date-row, .tag-panel")).toBeNull();
      const sanitized = await download();
      expect(parse(sanitized)).toEqual([]);
      expect(Buffer.from(sanitized).includes(ascii("Photoshop 3.0\0"))).toBe(false);
      const synced = await readTags(sanitized, ".jpg", [
        "IPTC:all", "Photoshop:all", "CurrentIPTCDigest", "GPSDateStamp", "GPSTimeStamp", "DateTimeOriginal", "U",
      ]);
      expect(Object.keys(synced).filter((key) => /^(IPTC:|Photoshop:|File:CurrentIPTCDigest)/.test(key))).toEqual([]);
      expect(synced).toMatchObject({
        "ExifIFD:DateTimeOriginal": "2026:12:31 23:45:12",
        "GPS:GPSDateStamp": "2027:01:01",
        "GPS:GPSTimeStamp": "04:45:12",
      });
      setWidth(card, 80);
      fireEvent.click(button(card, "Sanitize"));
      const plain = await download();
      expect(parse(plain)).toEqual([]);
      expect(Buffer.from(plain).includes(ascii("Photoshop 3.0\0"))).toBe(false);
    } finally {
      restore();
    }
  }, 30000);

  it("strips split and damaged Photoshop data without dates and preserves unrelated APP13", async () => {
    const other = concatBytes(u16(0xffed, 8), ascii("other!"));
    const legacy = ascii("Adobe_Photoshop2.5:12345678");
    const extension = ascii("http://ns.adobe.com/xmp/extension/\0private");
    const packet = concatBytes(...COMMON, resource(0x4444, ascii("private")), ascii("8BIM"));
    const photo = jpeg(
      app13(packet.subarray(0, 11)), app13(packet.subarray(11)), other,
      concatBytes(u16(0xffed, legacy.length + 2), legacy),
      jpegXmpSegment('<x xmlns:photoshop="urn:photoshop" photoshop:DateCreated="2024-01-02"/>'),
      concatBytes(u16(0xffe1, extension.length + 2), extension),
    );
    const card = (await openFiles(new File([photo as BlobPart], "no-dates.jpg", {
      type: "image/jpeg", lastModified: 0,
    }))).at(-1)!;
    const { downloads, restore } = recordDownloads();
    try {
      expect(card.querySelectorAll(".tag-panel")).toHaveLength(2);
      fireEvent.click(button(card, "Sanitize"));
      expect(card.querySelector(".tag-panel")).toBeNull();
      fireEvent.click(button(card, "Download"));
      await waitFor(() => expect(downloads).toHaveLength(1));
      expect(await bytesOf(downloads[0].blob)).toEqual(jpeg(other));
    } finally {
      restore();
    }
  });

  it("keeps IPTC and Photoshop when clearing only XMP", async () => {
    const resources = app13(concatBytes(...COMMON));
    const xmp = jpegXmpSegment('<x xmlns:xmp="urn:xmp" xmp:CreatorTool="Example"/>');
    const photo = jpeg(resources, xmp);
    const card = (await openFiles(new File([photo as BlobPart], "xmp.jpg", { type: "image/jpeg" }))).at(-1)!;
    const { downloads, restore } = recordDownloads();
    try {
      fireEvent.click(button(card, "Clear XMP"));
      expect(card.querySelectorAll(".tag-panel")).toHaveLength(2);
      fireEvent.click(button(card, "Download"));
      await waitFor(() => expect(downloads).toHaveLength(1));
      expect(await bytesOf(downloads[0].blob)).toEqual(jpeg(resources));
    } finally {
      restore();
    }
  });
});

describe("Photoshop resource edits", () => {
  it("retains unedited bytes, opaque data, names, padding and split resources during length changes", () => {
    const desc = descriptor(
      item("enabled", "bool", u8(1)),
      item("Nm  ", "TEXT", unicode("A")),
      item("units", "UntF", concatBytes(ascii("#Pxl"), f64(9))),
    );
    const original = concatBytes(
      resource(0x0404, iptc(2, 120, ascii("test"))),
      resource(0x2222, u8(1, 2, 3)),
      resource(0x0429, desc),
      resource(0x07d0, knot(6), "First"),
      resource(0x040b, ascii("old")),
      resource(0x040b, ascii("different")),
      u8(8, 9),
    );
    const other = concatBytes(u16(0xffed, 8), ascii("other!"));
    const buffer = jpeg(app13(original.slice(0, 15)), app13(original.slice(15)), other).slice().buffer;
    const { resources, write } = editPhotoshop(buffer);
    expect(write(buffer)).toBe(buffer);
    resources[0].iptc[0].fields[0].value = "a".repeat(70000);
    resources[2].row.fields[0].value = "no";
    resources[2].row.fields[1].value = "New 🌙";
    resources[2].row.fields[2].value = "123.5";
    resources[3].pathName!.value = "Renamed";
    resources[5].row.fields[0].value = "changed";
    const edited = write(buffer);
    expect(parseIptcTags(edited)[0].value).toBe("a".repeat(70000));
    expect(parsePhotoshopTags(edited).map((tag) => tag.value)).toEqual([
      "1 tag, listed under IPTC tags",
      "3 bytes",
      "enabled: no\nname: New 🌙\nunits: 123.5 px",
      '"Renamed": 0 closed subpaths, 0 anchor points',
      "old",
      "changed",
    ]);
    expect(Buffer.from(edited).includes(other)).toBe(true);
    expect(Buffer.from(edited).includes(resource(0x2222, u8(1, 2, 3)))).toBe(true);
    expect(Buffer.from(edited).includes(u8(8, 9, 255, 237))).toBe(true);
    expect(parsePhotoshopTags(buffer)[5].value).toBe("different");
    expect(Buffer.from(write(buffer)).equals(Buffer.from(edited))).toBe(true);
  });

  it("validates before writing and accepts corrections for dates, offsets, numbers and binary data", () => {
    const data = concatBytes(
      resource(0x0404, concatBytes(iptc(2, 55, ascii("20200102")), iptc(2, 60, ascii("153000-0330")))),
      resource(0x040d, u32(42)),
      resource(0x2222, u8(7)),
    );
    const buffer = jpeg(app13(data)).slice().buffer;
    const { resources, write } = editPhotoshop(buffer);
    const [date, time] = resources[0].iptc.map((row) => row.fields[0]);
    date.value = "2025-02-29";
    expect(() => write(buffer)).toThrow("valid date");
    date.value = "2028-02-29";
    time.value = "00:00:00+05:91";
    expect(() => write(buffer)).toThrow("valid time");
    time.value = "00:00:00-03:30";
    resources[1].row.fields[0].value = "5000000000";
    expect(() => write(buffer)).toThrow("whole number");
    resources[1].row.fields[0].value = "-65";
    resources[2].row.fields[0].value = "a bc";
    expect(() => write(buffer)).toThrow("hexadecimal");
    resources[2].row.fields[0].value = "de ad be ef";
    expect(parsePhotoshopTags(write(buffer)).map((tag) => tag.value)).toEqual([
      "2 tags, listed under IPTC tags",
      "-65°",
      "4 bytes",
    ]);
  });
});

describe("IPTC encodings and structured Photoshop values", () => {
  it("declares UTF-8 for new Unicode and converts legacy text in the same packet", async () => {
    const original = jpeg(
      app13(
        resource(
          0x0404,
          concatBytes(iptc(2, 0, u16(4)), iptc(2, 80, u8(65, 110, 100, 114, 233)), iptc(2, 120, ascii("Old"))),
        ),
      ),
    ).slice().buffer;
    const { resources, write } = editPhotoshop(original);
    resources[0].iptc[2].fields[0].value = "春";
    const tags = await readTags(new Uint8Array(write(original)), ".jpg", ["IPTC:all"]);
    expect(tags).toMatchObject({
      "IPTC:CodedCharacterSet": "\x1b%G",
      "IPTC:By-line": "André",
      "IPTC:Caption-Abstract": "春",
    });
  });

  it("keeps slice IDs, trailing data and sampler precision when editing individual values", () => {
    const data = concatBytes(
      ...COMMON,
      resource(0x0431, concatBytes(u32(2, 1), f32(2), f32(4.125), u16(0, 8))),
      resource(0x03f2, u16(7, 5000, -1250, 300, 0)),
      resource(0x0413, concatBytes(u32(1, 4), u32(0))),
      resource(0x03ed, concatBytes(u32(72 << 16), u16(1, 1), u32(72 << 16), u16(1, 1))),
      resource(0x0406, concatBytes(u16(7, 1, 1), u8(1))),
      resource(0x0421, concatBytes(u32(1), u8(1), unicode("A"), unicode("B"), u32(2))),
    );
    const original = jpeg(app13(data)).slice().buffer;
    const { resources, write } = editPhotoshop(original);
    const edit = (id: number, index: number, value: string) => {
      resources.find((r) => r.block.id === id)!.row.fields[index].value = value;
    };
    edit(0x041e, 1, "https://changed.example");
    edit(0x03ee, 0, "Blue sky");
    edit(0x0bb7, 0, "Edge");
    edit(0x0431, 0, "12.75");
    edit(0x03f2, 1, "-22.25");
    edit(0x0413, 1, "FF 00");
    edit(0x03ed, 0, "300");
    edit(0x0406, 1, "progressive");
    edit(0x0421, 0, "Writer 🗻");
    const bytes = write(original);
    const values = Object.fromEntries(parsePhotoshopTags(bytes).map((tag) => [tag.label, tag.value]));
    expect(values).toMatchObject({
      URL_List: "https://one.example\nhttps://changed.example",
      AlphaChannelsNames: "Blue sky\nHair mask",
      ClippingPathName: "Edge",
      ColorSamplers: "#1: X 12.75, Y 4.13 (RGB)",
      BackgroundColor: "Lab 50, -22.25, 3",
      SpotHalftone: "Version 1, 2 bytes of screen settings",
      ResolutionInfo: "300 × 72 ppi",
      JPEG_Quality: "11, progressive",
      VersionInfo: "Written by: Writer 🗻\nReadable by: B",
    });
    expect(Buffer.from(bytes).includes(concatBytes(u32(0, 2), unicode("https://changed.example")))).toBe(true);
    expect(Buffer.from(bytes).includes(concatBytes(pascal("Edge"), u32(0), u16(0)))).toBe(true);
  });
});

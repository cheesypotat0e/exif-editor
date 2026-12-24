import { IPTC_CODES, PHOTOSHOP_GROUPS } from "./formats/photoshop";
import {
  editPhotoshop,
  IPTC_PAIRS,
  validDate,
  validOffset,
  type TagField,
  type TagRow,
} from "./formats/photoshopEdit";
import { COPY_ICON_SVG, PASTE_ICON_SVG } from "./icons";

type Clipboard = {
  copy: (value: string) => Promise<void>;
  paste: (offset?: string) => Promise<string | null>;
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = "") {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function control(f: TagField, label: string, id?: string) {
  const wrap = element("label", "tag-control");
  if (f.name) wrap.append(element("span", "tag-note", f.name));
  const input = f.choices
    ? document.createElement("select")
    : f.kind === "multiline" || f.kind === "hex"
      ? document.createElement("textarea")
      : document.createElement("input");
  if (input instanceof HTMLSelectElement) {
    for (const choice of f.choices!) {
      const meaning = id === "1:90" && choice === "ESC -A" ? "Latin-1" : id && IPTC_CODES[id]?.[choice];
      input.add(new Option(meaning ? `${choice} (${meaning})` : choice, choice));
    }
  } else if (input instanceof HTMLInputElement) {
    input.type = f.kind === "color" ? "color" : "text";
  } else {
    input.rows = 3;
    if (f.kind === "hex") {
      input.spellcheck = false;
      input.className = "tag-hex";
    }
  }
  input.setAttribute("aria-label", [label, f.name].filter(Boolean).join(" "));
  input.value = f.value;
  const error = element("span", "tag-error");
  error.setAttribute("role", "alert");
  function update() {
    f.value = input.value;
    error.textContent = "";
    if (f.initial !== f.value) {
      try {
        f.encode(f.value);
      } catch (e) {
        error.textContent = e instanceof Error ? e.message : "Invalid value";
      }
    }
    input.setAttribute("aria-invalid", String(!!error.textContent));
  }
  input.addEventListener("input", update);
  input.addEventListener("change", update);
  wrap.append(input, error);
  return wrap;
}

function tagRow(tag: TagRow) {
  const row = element("div", "metadata-row");
  const values = element("div", "tag-values");
  row.append(element("div", "metadata-label", tag.label), values);
  const { fields, summary, iptcId } = tag;
  const many = fields.length > 3 && !iptcId;
  let target: HTMLElement = values;
  if (many) {
    target = element("details", "tag-parts");
    target.append(element("summary", "", `Edit ${fields.length} settings`));
    values.append(target);
  }
  fields.forEach((f, index) => {
    const label = fields.length > 1 && !f.name ? `${tag.label} ${index + 1}` : tag.label;
    if (f.kind === "hex") {
      const advanced = element("details", "tag-parts");
      advanced.append(element("summary", "", `${summary} · Edit hex`));
      advanced.addEventListener("toggle", () => {
        if (advanced.open && !advanced.querySelector("textarea")) {
          advanced.append(
            element("span", "tag-note", "Invalid bytes can damage this resource."),
            control(f, label),
          );
        }
      });
      target.append(advanced);
    } else {
      target.append(control(f, label, iptcId));
    }
  });
  if (iptcId && IPTC_CODES[iptcId] && !fields[0].choices) {
    values.append(
      element(
        "span",
        "tag-note",
        Object.entries(IPTC_CODES[iptcId])
          .map(([code, meaning]) => `${code} = ${meaning}`)
          .join(" · "),
      ),
    );
  }
  return { row, values };
}

function panel(title: string, rows: TagRow[], groups: string[]) {
  const details = element("details", "tag-panel");
  const body = element("div", "tag-body");
  details.append(element("summary", "tag-summary", `${title}: ${rows.length}`), body);
  const values = new Map<TagRow, HTMLElement>();
  for (const group of groups) {
    const tags = rows.filter((tag) => tag.group === group);
    if (!tags.length) continue;
    body.append(element("div", "metadata-subheading", group));
    for (const tag of tags) {
      const parts = tagRow(tag);
      values.set(tag, parts.values);
      body.append(parts.row);
    }
  }
  return { details, values };
}

// IIM stores a calendar date and a wall time separately. An absent date,
// time or zone stays absent. Never infer a missing offset from the browser.
function dateRow(title: string, date: TagField | undefined, time: TagField | undefined, clipboard: Clipboard) {
  const row = element("div", "row iptc-date-row");
  const fields = element("div", "iptc-date-fields");
  const note = element("span", "tag-note");
  const label = `IPTC ${title}`;
  row.append(element("label", "", label), fields);
  function input(type: string, name: string, value: string) {
    const el = document.createElement("input");
    el.type = type;
    el.value = value;
    el.setAttribute("aria-label", name);
    el.addEventListener("input", update);
    el.addEventListener("change", update);
    fields.append(el);
    return el;
  }
  const day =
    date &&
    input(
      validDate(date.value) ? "date" : "text",
      title === "Reference date" ? label : label + " date",
      date.value,
    );
  const match = time?.value.match(/^((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)([+-]\d\d:\d\d)?$/);
  const clock = time && input(match ? "time" : "text", label + " time", match?.[1] ?? time.value);
  const offset = time && input("text", label + " UTC offset", match?.[2] ?? "");
  const actions = element("div", "iptc-date-actions");
  if (clock && offset) {
    const timezone = element("label", "tag-note", "UTC offset");
    timezone.append(offset);
    actions.append(timezone);
    fields.append(actions);
    clock.step = "1";
    offset.placeholder = "±HH:MM";
    offset.className = "iptc-offset";
    offset.title = "UTC offset (±HH:MM)";
  }

  const copy = element("button", "datetime-picker-action datetime-picker-copy");
  const paste = element("button", "datetime-picker-action datetime-picker-copy");
  if (day && clock && offset) {
    copy.type = paste.type = "button";
    copy.innerHTML = COPY_ICON_SVG;
    paste.innerHTML = PASTE_ICON_SVG;
    copy.title = "Copy epoch timestamp";
    paste.title = "Paste date and time";
    for (const button of [copy, paste]) button.setAttribute("aria-label", label + " — " + button.title);
    actions.append(copy, paste);
    copy.addEventListener("click", async () => {
      try {
        await clipboard.copy(copy.value);
        note.textContent = "Epoch timestamp copied";
      } catch {
        note.textContent = "Could not copy the timestamp.";
      }
    });
    paste.addEventListener("click", async () => {
      try {
        const value = await clipboard.paste(offset.value || undefined);
        if (!value) {
          note.textContent = "Paste a date and time or an epoch timestamp.";
          return;
        }
        [day.value, clock.value] = value.split("T");
        update();
      } catch {
        note.textContent = "Could not read the clipboard.";
      }
    });
  }
  fields.append(note);
  function update() {
    if (date && day) date.value = day.value;
    if (time && clock && offset) {
      time.value = (clock.value.length === 5 ? clock.value + ":00" : clock.value) + offset.value;
    }
    refresh();
  }
  function refresh() {
    const zone = offset?.value ?? "";
    const stamp = date && time && validOffset(zone) ? Date.parse(date.value + "T" + time.value) : NaN;
    copy.disabled = !Number.isFinite(stamp);
    copy.value = String(stamp / 1000);
    note.textContent = "";
    for (const f of [date, time]) {
      if (!f || f.initial === f.value) continue;
      try {
        f.encode(f.value);
      } catch (e) {
        note.textContent = e instanceof Error ? e.message : "Invalid date or time.";
        note.className = "tag-error";
        return;
      }
    }
    note.className = "tag-note";
    if (!copy.disabled) note.textContent = `UTC ${new Date(stamp).toISOString().slice(0, 19).replace("T", " ")}`;
    else if (time && !zone) note.textContent = "No UTC offset stored";
  }
  refresh();

  return row;
}

export function createPhotoshopEditor(buffer: ArrayBuffer, clipboard: Clipboard) {
  const { resources, write } = editPhotoshop(buffer);
  const dates: HTMLElement[] = [];
  const iptc: TagRow[] = [];
  for (const resource of resources) {
    const byId = new Map(resource.iptc.map((tag) => [tag.iptcId, tag]));
    for (const [dateId, timeId, title] of IPTC_PAIRS) {
      const days = byId.get(dateId)?.fields ?? [];
      const times = byId.get(timeId)?.fields ?? [];
      for (let i = 0; i < Math.max(days.length, times.length); i++) {
        dates.push(dateRow(title, days[i], times[i], clipboard));
      }
      byId.delete(dateId);
      byId.delete(timeId);
    }
    iptc.push(...byId.values());
  }
  const panels: HTMLElement[] = [];
  const tags = panel("IPTC tags", iptc, [...new Set(iptc.map((tag) => tag.group))]);
  if (iptc.length) panels.push(tags.details);
  const ps = panel(
    "Photoshop tags (APP13)",
    resources.map((r) => r.row),
    PHOTOSHOP_GROUPS,
  );
  if (resources.length) panels.push(ps.details);
  for (const { row, pathName, iptc: packet, block } of resources) {
    const values = ps.values.get(row)!;
    if (pathName) values.prepend(control(pathName, row.label));
    if (block.signature === "8BIM" && block.id === 0x0425) {
      values.append(element("span", "tag-note", "Recalculated on save after IPTC edits unless you override it."));
    }
    if (block.signature === "8BIM" && block.id === 0x0406) {
      values.append(
        element("span", "tag-note", "This changes the saved tag only. Image compression stays the same."),
      );
    }
    if (packet.length) {
      const jump = element("button", "ghost", `Edit ${packet.length} IPTC tag${packet.length === 1 ? "" : "s"}`);
      jump.type = "button";
      jump.addEventListener("click", () => {
        const target = packet.find((tag) => tags.values.has(tag));
        if (target) tags.details.open = true;
        const container = target ? tags.values.get(target) : dates[0];
        container?.querySelector<HTMLElement>("input, select, textarea, summary")?.focus();
      });
      values.append(jump);
      if (dates.length) values.append(element("span", "tag-note", "Dates and times are above the tag groups."));
    }
  }
  return { dates, panels, write };
}

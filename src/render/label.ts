/*
 * The visible timestamp label burned into the pixels ("Mar 20, 2026 at 4:43:17
 * AM" plus up to four address lines, bottom-left). Pure drawing code: it only
 * needs a 2D context and the output size.
 */
import type { Canvas2D } from "./resize";

export const MAX_ADDRESS_LINES = 4;

/** What the UI knows about a label. */
export type TimestampLabel = {
  date: Date;
  addressLines: string[];
};

/** Serializable form that can be posted to a worker. */
export type TimestampLabelSpec = {
  timestampLine: string;
  addressLines: string[];
};

export function getTimestampLine(date: Date) {
  const dateStr = date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const timeStr = date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  return `${dateStr} at ${timeStr}`;
}

export function createLabelSpec(label: TimestampLabel): TimestampLabelSpec {
  return {
    timestampLine: getTimestampLine(label.date),
    addressLines: label.addressLines.filter(Boolean),
  };
}

export function drawTimestampLabel(
  context: Canvas2D,
  width: number,
  height: number,
  label: TimestampLabelSpec,
) {
  const lines = [
    label.timestampLine,
    ...label.addressLines.slice(0, MAX_ADDRESS_LINES),
  ];
  const shortEdge = Math.min(width, height);
  const fontSize = shortEdge * 0.0562;
  const lineHeight = shortEdge * 0.0618;
  const marginX = shortEdge * 0.0565;
  const marginBottom = shortEdge * 0.0565;
  const shadowOffset = Math.max(1, shortEdge * 0.0007);
  context.font = `${fontSize}px -apple-system, BlinkMacSystemFont, "SF Pro", Roboto, Arial, sans-serif`;
  context.fillStyle = "#fff";
  context.textAlign = "left";
  context.textBaseline = "bottom";
  context.shadowColor = "#000";
  context.shadowOffsetX = shadowOffset;
  context.shadowOffsetY = shadowOffset;
  context.shadowBlur = Math.max(1, shadowOffset * 0.5);

  let currentY = height - marginBottom;
  for (let index = lines.length - 1; index >= 0; index--) {
    context.fillText(lines[index], marginX, currentY);
    currentY -= lineHeight;
  }
}

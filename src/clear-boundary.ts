import type { ClearBoundary, LogRow } from "./shared";
import { lowerBound } from "./log-search";

export function rowsAfterClear(
  rows: LogRow[],
  boundary: ClearBoundary,
): LogRow[] {
  if (!boundary.afterRowId && !boundary.partial) return rows;
  const start = lowerBound(rows, boundary.afterRowId + 1);
  const partial = boundary.partial;
  if (partial) {
    // TX and markers can precede the first RX after a clear, even mid-line.
    for (let i = start; i < rows.length; i++) {
      const row = rows[i];
      if (row.rxLine === undefined) continue;
      if (row.rxLine === partial.line) {
        const text = row.text.slice(partial.chars);
        const visible = rows.slice(start, i);
        if (text) visible.push({ ...row, text });
        return visible.concat(rows.slice(i + 1));
      }
      break;
    }
  }
  return start ? rows.slice(start) : rows;
}

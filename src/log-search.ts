import type { LogRow } from "./shared";

export const logKinds = ["all", "RX", "TX", "MARK", "SYS", "alerts"] as const;
export const contextSizes = [0, 2, 5, 10] as const;
export interface LogFilter {
  query: string;
  exclude: string;
  caseSensitive: boolean;
  onlyMatches: boolean;
  kind?: (typeof logKinds)[number];
  context?: (typeof contextSizes)[number];
}
export function searchTerms(text: string): string[] {
  return [
    ...new Set(
      text
        .split("|")
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ]
    .slice(0, 6)
    .map((t) => t.slice(0, 80));
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const alertText =
  /\b(?:error|warn(?:ing)?|fatal)\b|(?:^|\])[EW]:|错误|警告|告警|异常/i;
function acceptsKind(row: LogRow, kind: LogFilter["kind"]) {
  if (!kind || kind === "all") return true;
  if (kind === "alerts") return row.dir === "ERROR" || alertText.test(row.text);
  return row.dir === kind;
}

export function lowerBound(items: (number | LogRow)[], id: number, low = 0) {
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const item = items[mid];
    if ((typeof item === "number" ? item : item.id) < id) low = mid + 1;
    else high = mid;
  }
  return low;
}

// Context is measured in original display rows. Never reintroduce an excluded row.
function withContext(rows: LogRow[], hits: number[], radius: number) {
  const visible: LogRow[] = [];
  let index = 0;
  for (const id of hits) {
    if (index === rows.length) break;
    if (rows[index].id < id - radius)
      index = lowerBound(rows, id - radius, index);
    while (index < rows.length && rows[index].id <= id + radius)
      visible.push(rows[index++]);
  }
  return visible;
}

export function compileSearch(filter: LogFilter) {
  const terms = searchTerms(filter.query);
  const excludes = searchTerms(filter.exclude);
  const flags = filter.caseSensitive ? "u" : "iu";
  const pattern = terms.length ? terms.map(escape).join("|") : "";
  const matcher = pattern ? new RegExp(pattern, flags) : null;
  const highlights = pattern ? new RegExp(pattern, flags + "g") : null;
  const exclude = excludes.length
    ? new RegExp(excludes.map(escape).join("|"), flags)
    : null;
  const restrict = Boolean(matcher && filter.onlyMatches);
  const radius = restrict ? (filter.context ?? 0) : 0;
  const collect = Boolean(
    exclude || (filter.kind && filter.kind !== "all") || (restrict && !radius),
  );
  let previous: LogRow[] = [],
    candidates: LogRow[] = [],
    hits: number[] = [];
  // mergeSnapshot shares the immutable middle, evicts a prefix and replaces
  // the provisional last row. Copies and full resets have new row identities.
  function select(rows: LogRow[]) {
    if (!collect && !matcher) return { rows, matches: [] as number[] };
    if (rows !== previous) {
      let start = 0;
      const first = rows[0],
        tail = previous.at(-1);
      if (
        first &&
        tail &&
        first.id < tail.id &&
        previous[lowerBound(previous, first.id)] === first
      ) {
        const end = lowerBound(rows, tail.id);
        if (end && rows[end - 1] === previous.at(-2)) start = end;
      }
      const keepLast = start ? rows[start - 1].id + 1 : 0;
      hits = start
        ? hits.slice(lowerBound(hits, first.id), lowerBound(hits, keepLast))
        : [];
      if (collect)
        candidates = start
          ? candidates.slice(
              lowerBound(candidates, first.id),
              lowerBound(candidates, keepLast),
            )
          : [];
      for (let i = start; i < rows.length; i++) {
        const row = rows[i];
        if (!acceptsKind(row, filter.kind) || exclude?.test(row.text)) continue;
        const hit = matcher?.test(row.text);
        if (hit) hits.push(row.id);
        if (collect && (hit || !restrict || radius)) candidates.push(row);
      }
      previous = rows;
    }
    const eligible = collect ? candidates : rows;
    return {
      rows: radius ? withContext(eligible, hits, radius) : eligible,
      matches: hits,
    };
  }
  return {
    select,
    active: Boolean(matcher),
    excluding: Boolean(exclude),
    matches: (text: string) => Boolean(matcher?.test(text)),
    visible: (text: string) =>
      !exclude?.test(text) &&
      (!filter.onlyMatches || !matcher || matcher.test(text)),
    highlights: (text: string): { start: number; end: number }[] => {
      if (!highlights) return [];
      return Array.from(text.matchAll(highlights), (m) => ({
        start: m.index!,
        end: m.index! + m[0].length,
      }));
    },
  };
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { compileSearch, searchTerms } from "../src/log-search";
import type { LogRow } from "../src/shared";
const base = {
  query: "error | timeout",
  exclude: "heartbeat",
  caseSensitive: false,
  onlyMatches: true,
};
const row = (id: number, text: string, dir = "RX"): LogRow => ({
  id,
  text,
  dir,
  at: "",
});
test("alert filter recognizes system errors and common plain log prefixes", () => {
  const rows = [
    row(1, "timeout", "ERROR"),
    row(2, "errorless"),
    row(3, "W: low"),
    row(4, "告警", ""),
    row(5, "WARN heartbeat"),
    row(6, "[boot]E: timeout"),
  ];
  const search = compileSearch({ ...base, query: "", kind: "alerts" });
  assert.deepEqual(
    search.select(rows).rows.map((r) => r.id),
    [1, 3, 4, 6],
  );
});
test("context merges overlapping ranges and respects exclusion, direction and physical distance", () => {
  const rows = [
    row(1, "before"),
    row(2, "error", "TX"),
    row(3, "a"),
    row(4, "heartbeat"),
    row(5, "ERROR"),
    row(6, "request", "TX"),
    row(7, "after"),
    row(8, "timeout"),
    row(9, "end"),
    row(10, "b"),
    row(11, "far"),
  ];
  const search = compileSearch({ ...base, kind: "RX", context: 2 });
  const result = search.select(rows);
  assert.deepEqual(result.matches, [5, 8]);
  assert.deepEqual(
    result.rows.map((r) => r.id),
    [3, 5, 7, 8, 9, 10],
  );
  assert.equal(
    compileSearch({ ...base, onlyMatches: false, context: 5 }).select(rows).rows
      .length,
    10,
  );
});
test("incremental selection agrees with fresh scans across eviction, replacement and resets", () => {
  for (const filter of [
    base,
    { ...base, query: "" },
    { ...base, onlyMatches: false },
    { ...base, context: 5 as const, kind: "RX" as const },
    { ...base, context: 2 as const, exclude: "" },
  ]) {
    const search = compileSearch(filter);
    let rows: LogRow[] = [];
    const check = () =>
      assert.deepEqual(search.select(rows), compileSearch(filter).select(rows));
    for (let i = 1; i <= 120; i++) {
      rows = rows
        .slice(-24)
        .concat(row(i, i % 4 ? "ok" : "error", i % 7 ? "RX" : "TX"));
      check();
      if (i % 3 === 0) {
        rows = [
          ...rows.slice(0, -1),
          row(i, i % 2 === 0 ? "error heartbeat" : "timeout"),
        ];
        check();
      }
      if (i % 23 === 0) {
        rows = rows.map((r) => row(r.id, "reset"));
        check();
      }
    }
    rows = [];
    check();
  }
});
test("literal multi-keyword search supports case, exclusion and highlight-only mode", () => {
  const search = compileSearch(base);
  assert.ok(search.visible("ERROR <script>"));
  assert.ok(!search.visible("error heartbeat"));
  assert.ok(!search.visible("normal"));
  assert.ok(compileSearch({ ...base, onlyMatches: false }).visible("normal"));
  assert.ok(!compileSearch({ ...base, caseSensitive: true }).matches("ERROR"));
  const literal = compileSearch({ ...base, query: "a.* | [x]", exclude: "" });
  assert.ok(!literal.matches("aaaa"));
  assert.ok(literal.matches("a.* [x]"));
  assert.deepEqual(literal.highlights("<a.*> [x]"), [
    { start: 1, end: 4 },
    { start: 6, end: 9 },
  ]);
  assert.equal(searchTerms("a|a|b|c|d|e|f|g").length, 6);
  assert.deepEqual(
    compileSearch({ ...base, query: "中" }).highlights("前中文"),
    [{ start: 1, end: 2 }],
  );
});

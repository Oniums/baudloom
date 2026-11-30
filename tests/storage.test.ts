import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  defaultExportFilename,
  storagePaths,
  prepareStorage,
} from "../src/desktop/storage";

test("export filename follows the local timezone at export time", () => {
  const previous = process.env.TZ;
  const instant = new Date("2026-06-30T16:05:09.007Z");
  try {
    process.env.TZ = "Asia/Hong_Kong";
    assert.equal(
      defaultExportFilename(instant),
      "Baudloom-2026-07-01T00-05-09-007.txt",
    );
    process.env.TZ = "America/New_York";
    assert.equal(
      defaultExportFilename(instant),
      "Baudloom-2026-06-30T12-05-09-007.txt",
    );
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("portable data uses original launcher directory, not the extraction directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "baudloom-paths-"));
  try {
    const paths = storagePaths({
      portableDir: dir,
      packaged: true,
      executable: join(dir, "temp", "app.exe"),
      project: "unused",
    });
    assert.equal(paths.root, join(dir, "Baudloom-data"));
    prepareStorage(paths);
    assert.deepEqual((await readdir(paths.root)).sort(), [
      "cache",
      "crashes",
      "logs",
      "profile",
    ]);
    assert.equal(
      storagePaths({
        packaged: true,
        executable: join(dir, "app.exe"),
        project: "unused",
      }).root,
      paths.root,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

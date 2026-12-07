import { test } from "node:test";
import assert from "node:assert/strict";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { EventEmitter } from "node:events";
import { SerialPortMock } from "serialport";
import { Capture } from "../src/core/capture";
import { SerialTransport, type Transport } from "../src/core/transport";
import { Journal, readSession } from "../src/core/journal";
import { mergeSnapshot } from "../src/snapshot";
const config = {
  target: "demo",
  source: "synthetic" as const,
  baudRate: 115200,
  saveSession: true,
};
class Wire extends EventEmitter implements Transport {
  sent: Buffer[] = [];
  opened = false;
  async open() {
    this.opened = true;
  }
  async write(bytes: Buffer) {
    if (!this.opened) throw Error("closed");
    this.sent.push(Buffer.from(bytes));
  }
  async close() {
    if (this.opened) {
      this.opened = false;
      this.emit("closed");
    }
  }
}
async function setup(t: any, writer?: typeof Journal.create) {
  const dir = await mkdtemp(join(tmpdir(), "baudloom-capture-"));
  const wire = new Wire();
  const c = new Capture(dir, () => wire, writer);
  t.after(async () => {
    await c.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return { c, wire, dir };
}
const until = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++)
    await new Promise((r) => setTimeout(r, 5));
  assert.ok(f(), "condition timed out");
};
test("incremental snapshots preserve partial lines, eviction, mode changes and reconnects", async (t) => {
  const { c, wire } = await setup(t);
  c.setViewLimits({ maxRows: 1000, maxChars: 1048576 });
  await c.connect({ ...config, saveSession: false, baudRate: 123456 });
  let current = c.snapshot();
  const idle = c.snapshot("text", current.viewUpdate!.cursor);
  assert.equal(idle.rows.length, 0);
  assert.equal(mergeSnapshot(current, idle).rows, current.rows);
  for (const text of ["prompt> ", "OK\r", "\n", "x\n".repeat(1200), "last"]) {
    const before = c.snapshot().rxBytes;
    wire.emit("bytes", Buffer.from(text));
    await until(() => c.snapshot().rxBytes > before);
    // RX persistence is async; wait for the view as well.
    await new Promise((r) => setImmediate(r));
    const patch = c.snapshot("text", current.viewUpdate!.cursor);
    current = mergeSnapshot(current, patch);
    assert.deepEqual(current.rows, c.snapshot().rows);
  }
  const hex = c.snapshot("hex", current.viewUpdate!.cursor);
  assert.equal(hex.viewUpdate!.reset, true);
  assert.deepEqual(mergeSnapshot(current, hex).rows, c.snapshot("hex").rows);
  current = mergeSnapshot(hex, c.snapshot("text", hex.viewUpdate!.cursor));
  await c.stop();
  current = mergeSnapshot(
    current,
    c.snapshot("text", current.viewUpdate!.cursor),
  );
  assert.deepEqual(current.rows, c.snapshot().rows);
  await c.connect({ ...config, saveSession: false });
  const reset = c.snapshot("text", current.viewUpdate!.cursor);
  assert.equal(reset.viewUpdate!.reset, true);
  assert.deepEqual(mergeSnapshot(current, reset).rows, c.snapshot().rows);
});

test("50k retained rows send only the changed tail; shrinking the cache stays consistent", async (t) => {
  const { c, wire } = await setup(t);
  c.setViewLimits({ maxRows: 50000, maxChars: 16 * 1048576 });
  await c.connect({ ...config, saveSession: false });
  wire.emit("bytes", Buffer.from("load\n".repeat(51000)));
  await new Promise((r) => setImmediate(r));
  const full = c.snapshot();
  assert.equal(full.rows.length, 50000);
  wire.emit("bytes", Buffer.from("tail"));
  await new Promise((r) => setImmediate(r));
  const patch = c.snapshot("text", full.viewUpdate!.cursor);
  assert.ok(patch.rows.length <= 2);
  const merged = mergeSnapshot(full, patch);
  assert.deepEqual(merged.rows, c.snapshot().rows);
  assert.ok(JSON.stringify(patch).length < 2048);
  c.setViewLimits({ maxRows: 1000, maxChars: 1048576 });
  const smaller = mergeSnapshot(
    merged,
    c.snapshot("text", merged.viewUpdate!.cursor),
  );
  assert.equal(smaller.rows.length, 1000);
  assert.deepEqual(smaller.rows, c.snapshot().rows);
  assert.equal(
    c.snapshot("text", { ...smaller.viewUpdate!.cursor, lastId: NaN })
      .viewUpdate!.reset,
    true,
  );
});

test("invalid baud rates are rejected before touching the transport", async (t) => {
  const { c, wire } = await setup(t);
  for (const baudRate of [0, 49, 4000001, 115200.5, Infinity, NaN])
    await assert.rejects(c.connect({ ...config, baudRate }), /无效串口参数/);
  assert.equal(wire.opened, false);
  assert.equal(c.snapshot().state, "idle");
});
test("receive split text but persist exact chunks and independent sending", async (t) => {
  const { c, wire } = await setup(t);
  await c.connect(config);
  const id = c.snapshot().sessionId;
  wire.emit("bytes", Buffer.from([0xe4, 0xb8]));
  wire.emit("bytes", Buffer.from([0xad, 13, 10]));
  await until(() => c.snapshot().rows.some((r) => r.text === "中"));
  await c.send({
    target: "demo",
    sessionId: id,
    text: "status",
    format: "text",
    ending: "crlf",
  });
  await c.stop();
  const r = await readSession(c.snapshot().sessionFile);
  assert.equal(
    Buffer.concat(
      r.events
        .filter((e) => e.kind === "rx")
        .map((e) => Buffer.from(e.data!, "base64")),
    ).toString("hex"),
    "e4b8ad0d0a",
  );
  assert.equal(wire.sent[0].toString(), "status\r\n");
  assert.equal(
    r.events.find((e) => e.kind === "tx-result")?.outcome,
    "host-write-completed",
  );
  assert.equal(r.complete, true);
  assert.equal(c.snapshot().state, "stopped");
});
test("wrong target, stale session and invalid hex never reach the device", async (t) => {
  const { c, wire } = await setup(t);
  await c.connect(config);
  const req = {
    target: "demo",
    sessionId: c.snapshot().sessionId,
    text: "GG",
    format: "hex" as const,
    ending: "none" as const,
  };
  await assert.rejects(c.send(req));
  await assert.rejects(c.send({ ...req, text: "AA", target: "other" }));
  await assert.rejects(c.send({ ...req, text: "AA", sessionId: "old" }));
  assert.equal(wire.sent.length, 0);
  await c.stop();
  await assert.rejects(c.send({ ...req, text: "AA" }));
});
test("disconnect is visible and never silently reconnects or replays sends", async (t) => {
  const { c, wire } = await setup(t);
  await c.connect(config);
  await wire.close();
  await until(() => c.snapshot().state === "error");
  assert.match(c.snapshot().error!, /断开/);
  assert.equal(wire.sent.length, 0);
  await c.stop();
});
test("bounded view is independent of complete disk recording", async (t) => {
  const { c, wire } = await setup(t);
  await c.connect(config);
  for (let i = 0; i < 1500; i++) wire.emit("bytes", Buffer.from(`row-${i}\n`));
  await until(() => c.snapshot().rxBytes > 0);
  await c.stop();
  assert.ok(c.snapshot().rows.length <= c.snapshot().viewLimits.maxRows);
  const r = await readSession(c.snapshot().sessionFile);
  assert.equal(r.events.filter((e) => e.kind === "rx").length, 1500);
  assert.ok(c.snapshot().totalRows >= 1500);
});
test("record limit stops acquisition with an explicit error", async (t) => {
  const writer: typeof Journal.create = (dir, meta) =>
    Journal.create(dir, meta, { maxBytes: 3000, maxQueueBytes: 1000 });
  const { c, wire } = await setup(t, writer);
  await c.connect(config);
  wire.emit("bytes", Buffer.alloc(3000));
  await until(() => c.snapshot().state === "error");
  assert.match(c.snapshot().error!, /队列|容量/);
  await c.stop();
  assert.equal(wire.opened, false);
});
test("serial adapter uses actual SerialPort stream and never auto-opens", async () => {
  const path = "/dev/baudloom-mock";
  SerialPortMock.binding.reset();
  SerialPortMock.binding.createPort(path, { echo: true, record: true });
  let port!: SerialPortMock;
  const transport = new SerialTransport(
    { target: path, source: "serial", baudRate: 123456 },
    (options) => (port = new SerialPortMock(options)),
  );
  const rx: Buffer[] = [];
  transport.on("bytes", (b) => rx.push(b));
  transport.on("fault", () => {});
  assert.equal(port.isOpen, false);
  assert.equal(port.settings.baudRate, 123456);
  await transport.open();
  await transport.write(Buffer.from([0, 255, 13, 10]));
  await until(() => Buffer.concat(rx).length === 4);
  assert.deepEqual([...Buffer.concat(rx)], [0, 255, 13, 10]);
  await transport.close();
  assert.equal(port.isOpen, false);
});
test("a fault while opening still closes a late-opened transport", async (t) => {
  const { dir } = await setup(t);
  let release!: () => void;
  class LateWire extends Wire {
    async open() {
      await new Promise<void>((r) => {
        release = r;
      });
      this.opened = true;
    }
  }
  const wire = new LateWire();
  const c = new Capture(dir, () => wire);
  t.after(() => c.stop());
  const connecting = c.connect(config);
  const rejected = assert.rejects(connecting, /opening fault/);
  await until(() => Boolean(release));
  wire.emit("fault", Error("opening fault"));
  await new Promise((r) => setImmediate(r));
  release();
  await rejected;
  await c.stop();
  assert.equal(wire.opened, false);
});
test("opening offline history reserves the session before an asynchronous read", async (t) => {
  const { c } = await setup(t);
  await c.connect(config);
  const file = c.snapshot().sessionFile;
  await c.stop();
  const opening = c.openFile(file);
  await assert.rejects(c.connect(config), /停止|读取/);
  await opening;
  assert.equal(c.snapshot().state, "offline");
});
test("offline TX counts completed host writes, not uncertain requests", async (t) => {
  const { c, wire } = await setup(t);
  await c.connect(config);
  wire.write = async () => {
    throw Error("write outcome unknown");
  };
  await assert.rejects(
    c.send({
      target: "demo",
      sessionId: c.snapshot().sessionId,
      text: "status",
      format: "text",
      ending: "none",
    }),
  );
  await c.stop();
  const file = c.snapshot().sessionFile;
  assert.equal(c.snapshot().txBytes, 0);
  await c.openFile(file);
  assert.equal(c.snapshot().txBytes, 0);
});

test("scheduled commands rotate a frozen batch, stop immediately, and never resume on reconnect", async (t) => {
  const { c, wire } = await setup(t);
  await c.connect(config);
  const first = {
    target: "demo",
    sessionId: c.snapshot().sessionId,
    text: "A",
    format: "text" as const,
    ending: "none" as const,
  };
  const commands = [first, { ...first, text: "B" }];
  const job = { commands, kind: "multi" as const, intervalMs: 100 };
  c.startSchedule(job);
  job.intervalMs = 3600000;
  first.text = "changed";
  await until(() => wire.sent.length >= 3);
  c.stopSchedule();
  assert.deepEqual(
    wire.sent.slice(0, 3).map((b) => b.toString()),
    ["A", "B", "A"],
  );
  const count = wire.sent.length;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(wire.sent.length, count);
  c.startSchedule({
    commands: [{ ...first, sessionId: c.snapshot().sessionId }],
    kind: "single",
    intervalMs: 100,
  });
  await c.stop();
  await c.connect(config);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(wire.sent.length, count);
  assert.equal(c.snapshot().schedule.active, false);
});
test("schedule validates the entire batch before writing and stops on transport failure", async (t) => {
  const { c, wire } = await setup(t);
  await c.connect(config);
  const cmd = {
    target: "demo",
    sessionId: c.snapshot().sessionId,
    text: "AA",
    format: "hex" as const,
    ending: "none" as const,
  };
  assert.throws(() =>
    c.startSchedule({
      commands: [cmd, { ...cmd, text: "GG" }],
      kind: "multi",
      intervalMs: 100,
    }),
  );
  assert.throws(() =>
    c.startSchedule({
      commands: [{ ...cmd, sessionId: "stale" }],
      kind: "single",
      intervalMs: 100,
    }),
  );
  assert.throws(() =>
    c.startSchedule({ commands: [cmd], kind: "single", intervalMs: 0 }),
  );
  assert.equal(wire.sent.length, 0);
  wire.write = async () => {
    throw Error("write failed");
  };
  c.startSchedule({ commands: [cmd], kind: "single", intervalMs: 100 });
  await until(() => c.snapshot().state === "error");
  assert.equal(c.snapshot().schedule.active, false);
});

test("slow scheduled writes never overlap or catch up, cancellation discards queued work", async (t) => {
  const { c, wire } = await setup(t);
  await c.connect(config);
  let release: (() => void) | undefined;
  let writes = 0;
  wire.write = async (bytes) => {
    writes++;
    wire.sent.push(Buffer.from(bytes));
    await new Promise<void>((r) => {
      release = r;
    });
  };
  const cmd = {
    target: "demo",
    sessionId: c.snapshot().sessionId,
    text: "A",
    format: "text" as const,
    ending: "none" as const,
  };
  c.startSchedule({ commands: [cmd], kind: "single", intervalMs: 100 });
  await until(() => writes === 1);
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(writes, 1);
  c.stopSchedule();
  // A new job queued behind the old in-flight write can be cancelled before it reaches the wire.
  c.startSchedule({ commands: [cmd], kind: "single", intervalMs: 100 });
  await new Promise((r) => setTimeout(r, 20));
  c.stopSchedule();
  release!();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(writes, 1);
  assert.equal(c.snapshot().state, "connected");
});

test("cancelling during journal persistence prevents the scheduled device write", async (t) => {
  let release: (() => void) | undefined;
  let recording = false;
  const { c, wire } = await setup(t, async (...args) => {
    const journal = await Journal.create(...args);
    const append = journal.append.bind(journal);
    journal.append = async (input) => {
      const event = await append(input);
      if (input.kind === "tx-request") {
        recording = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return event;
    };
    return journal;
  });
  await c.connect(config);
  c.startSchedule({
    commands: [
      {
        target: "demo",
        sessionId: c.snapshot().sessionId,
        text: "AA",
        format: "hex",
        ending: "none",
      },
    ],
    kind: "single",
    intervalMs: 100,
  });
  await until(() => recording);
  c.stopSchedule();
  release!();
  await c.stop();
  assert.equal(wire.sent.length, 0);
  const records = await readSession(c.snapshot().sessionFile);
  assert.ok(
    records.events.some(
      (e) =>
        e.kind === "tx-result" &&
        e.outcome === "uncertain" &&
        e.message?.includes("未写入"),
    ),
  );
});

test("explicit memory-only callers never create a session file", async (t) => {
  const { c, wire, dir } = await setup(t, async () => {
    throw Error("disk writer must not be called");
  });
  const unsaved = { ...config, saveSession: false };
  await c.connect(unsaved);
  wire.emit("bytes", Buffer.from("hello\r\n"));
  await until(() => c.snapshot().rxBytes === 7);
  const id = c.snapshot().sessionId;
  await c.send({
    target: "demo",
    sessionId: id,
    text: "A",
    format: "text",
    ending: "none",
  });
  assert.equal(c.snapshot().sessionFile, "");
  assert.equal(c.snapshot().writtenBytes, 0);
  assert.equal(c.snapshot().txBytes, 1);
  await c.stop();
  assert.deepEqual(await (await import("node:fs/promises")).readdir(dir), []);
  await c.connect({ ...unsaved, saveSession: false });
  await assert.rejects(
    c.send({
      target: "demo",
      sessionId: id,
      text: "A",
      format: "text",
      ending: "none",
    }),
  );
});

test("default draft retains evicted RX, archives all parts during capture and continues in order", async (t) => {
  const { c, wire, dir } = await setup(t, (folder, meta) =>
    Journal.create(folder, meta, {
      maxBytes: 4096,
      maxQueueBytes: 4 * 1024 * 1024,
    }),
  );
  c.setViewLimits({ maxRows: 1000, maxChars: 1048576 });
  await c.connect({ ...config, saveSession: undefined });
  const draft = c.snapshot();
  assert.equal(draft.draft, true);
  assert.equal(dirname(dirname(draft.sessionFile)), join(dir, "草稿"));
  const chunks = [
    Buffer.from("early-line\n"),
    ...Array.from({ length: 12 }, () => Buffer.from("x\n".repeat(100))),
  ];
  for (const bytes of chunks) wire.emit("bytes", bytes);
  await until(() => c.snapshot().totalRows >= 1200);
  assert.ok(!c.snapshot().rows.some((r) => r.text.includes("early-line")));
  const exported = join(dir, "full.txt");
  await c.exportLog(exported, {
    scope: "session",
    sessionId: draft.sessionId,
    mode: "text",
    timestamps: false,
    direction: false,
    afterRowId: 0,
    query: "",
    exclude: "",
    caseSensitive: false,
    onlyMatches: false,
  });
  assert.match(await readFile(exported, "utf8"), /early-line/);
  const saving = c.startRecording(draft.sessionId);
  const tail = Buffer.from([0, 0xfe, 0x11]);
  wire.emit("bytes", tail);
  await saving;
  wire.emit("bytes", tail);
  await c.stop();
  const saved = c.snapshot();
  assert.equal(saved.draft, false);
  assert.equal(saved.sessionId, draft.sessionId);
  assert.equal(dirname(dirname(saved.sessionFile)), dir);
  await assert.rejects(access(draft.sessionFile), { code: "ENOENT" });
  const read = await readSession(saved.sessionFile);
  assert.ok(read.complete && read.segments > 1);
  assert.deepEqual(
    Buffer.concat(
      read.events
        .filter((e) => e.kind === "rx")
        .map((e) => Buffer.from(e.data!, "base64")),
    ),
    Buffer.concat([...chunks, tail, tail]),
  );
});

test("draft archive collision keeps logging; stopped draft can be reopened and archived", async (t) => {
  const { c, wire, dir } = await setup(t);
  await c.connect({ ...config, saveSession: undefined });
  const draft = c.snapshot();
  const conflict = join(dir, basename(dirname(draft.sessionFile)));
  await mkdir(conflict);
  await writeFile(join(conflict, "other"), "keep");
  await assert.rejects(c.startRecording(draft.sessionId));
  assert.equal(c.snapshot().draft, true);
  assert.equal(await readFile(join(conflict, "other"), "utf8"), "keep");
  wire.emit("bytes", Buffer.from("after failure\n"));
  await c.stop();
  const reopened = await new Capture(dir).openFile(draft.sessionFile);
  assert.ok(reopened.rows.some((r) => r.text === "after failure"));
  await rm(join(conflict, "other"));
  await rmdir(conflict);
  await c.startRecording(draft.sessionId);
  assert.ok((await readSession(c.snapshot().sessionFile)).complete);
  assert.equal(c.snapshot().draft, false);
  await c.connect({ ...config, saveSession: undefined });
  assert.notEqual(c.snapshot().sessionId, draft.sessionId);
});

test("default draft must be writable before the serial adapter opens", async (t) => {
  const { c, wire } = await setup(t, async () => {
    throw Error("disk full");
  });
  await assert.rejects(
    c.connect({ ...config, saveSession: undefined }),
    /disk full/,
  );
  assert.equal(wire.opened, false);
  assert.equal(c.snapshot().state, "error");
});

test("reconnecting without saving leaves both complete drafts readable in a new workspace", async (t) => {
  const { c, dir, wire } = await setup(t);
  const files = [];
  for (const sample of ["cold boot", "next boot"]) {
    await c.connect({ ...config, saveSession: undefined });
    wire.emit("bytes", Buffer.from(sample + "\n"));
    await c.stop();
    assert.equal(c.snapshot().draft, true);
    files.push(c.snapshot().sessionFile);
  }
  assert.notEqual(files[0], files[1]);
  const reader = new Capture(dir);
  for (const [i, sample] of ["cold boot", "next boot"].entries()) {
    const snapshot = await reader.openFile(files[i]);
    assert.equal(snapshot.warning, null);
    assert.deepEqual(
      snapshot.rows.filter((r) => r.dir === "RX").map((r) => r.text),
      [sample],
    );
  }
});

test("bytes delivered while closing the port reach the journal before its stop event", async (t) => {
  const { c, wire } = await setup(t);
  const close = wire.close.bind(wire);
  wire.close = async () => {
    wire.emit("bytes", Buffer.from("last line\n"));
    await close();
  };
  await c.connect({ ...config, saveSession: undefined });
  await c.stop();
  wire.emit("bytes", Buffer.from("stale callback\n"));
  const { events, complete } = await readSession(c.snapshot().sessionFile);
  assert.equal(complete, true);
  assert.equal(events.at(-1)?.kind, "stop");
  assert.equal(
    Buffer.from(events.at(-2)!.data!, "base64").toString(),
    "last line\n",
  );
  assert.equal(c.snapshot().rxBytes, 10);
});

test("starting recording backfills exact cached events, preserves times and connection identity", async (t) => {
  let release!: () => void;
  let creating = false;
  const { c, wire } = await setup(t, async (...args) => {
    creating = true;
    await new Promise<void>((r) => {
      release = r;
    });
    return Journal.create(...args);
  });
  await c.connect({ ...config, saveSession: false });
  const id = c.snapshot().sessionId;
  wire.emit("bytes", Buffer.from([0xe4, 0xb8]));
  const command = {
    target: "demo",
    sessionId: id,
    text: "before",
    format: "text" as const,
    ending: "none" as const,
  };
  await c.send(command);
  const beforeAt = c.snapshot().rows.find((r) => r.dir === "TX")!.at;
  const saving = c.startRecording(id);
  await until(() => creating);
  wire.emit("bytes", Buffer.from([0xad, 13, 10]));
  release();
  await saving;
  assert.equal(c.snapshot().sessionId, id);
  assert.equal(c.snapshot().state, "connected");
  assert.ok(c.snapshot().backfilledEvents >= 4);
  wire.emit("bytes", Buffer.from("after\n"));
  await c.send({ ...command, text: "after" });
  const file = c.snapshot().sessionFile;
  await c.startRecording(id);
  assert.equal(c.snapshot().sessionFile, file);
  await c.stop();
  const result = await readSession(file);
  assert.equal(result.complete, true);
  assert.equal(
    Buffer.concat(
      result.events
        .filter((e) => e.kind === "rx")
        .map((e) => Buffer.from(e.data!, "base64")),
    ).toString(),
    "中\r\nafter\n",
  );
  const tx = result.events.filter((e) => e.kind === "tx-request");
  assert.equal(tx.length, 2);
  assert.equal(tx[0].at, beforeAt);
  assert.equal(Buffer.from(tx[0].data!, "base64").toString(), "before");
});
test("failed recording creation leaves unsaved capture usable; stale recording requests are rejected", async (t) => {
  const { c } = await setup(t, async () => {
    throw Error("disk unavailable");
  });
  await c.connect({ ...config, saveSession: false });
  const id = c.snapshot().sessionId;
  await assert.rejects(c.startRecording("stale"), /会话/);
  await assert.rejects(c.startRecording(id), /disk unavailable/);
  assert.equal(c.snapshot().state, "connected");
  assert.equal(c.snapshot().sessionFile, "");
  await c.send({
    target: "demo",
    sessionId: id,
    text: "still works",
    format: "text",
    ending: "none",
  });
});
test("stop during recording creation never replaces the closed memory journal", async (t) => {
  let release!: () => void;
  const { c, wire } = await setup(t, async (...args) => {
    await new Promise<void>((r) => {
      release = r;
    });
    return Journal.create(...args);
  });
  await c.connect({ ...config, saveSession: false });
  const saving = c.startRecording(c.snapshot().sessionId);
  await until(() => Boolean(release));
  const stopped = c.stop();
  release();
  await assert.rejects(saving, /连接|会话/);
  await stopped;
  assert.equal(wire.opened, false);
  assert.equal(c.snapshot().sessionFile, "");
});

test("backfill reports eviction and continues an active timer without replaying commands to the device", async (t) => {
  const { c, wire } = await setup(t);
  c.setViewLimits({ maxRows: 1000, maxChars: 1048576 });
  await c.connect({ ...config, saveSession: false });
  for (let i = 0; i < 1100; i++) wire.emit("bytes", Buffer.from(`line${i}\n`));
  const id = c.snapshot().sessionId;
  c.startSchedule({
    commands: [
      {
        target: "demo",
        sessionId: id,
        text: "tick",
        format: "text",
        ending: "none",
      },
    ],
    kind: "single",
    intervalMs: 100,
  });
  await until(() => wire.sent.length > 0);
  await c.startRecording(id);
  const count = wire.sent.length;
  assert.ok(c.snapshot().droppedEvents >= 101);
  assert.equal(c.snapshot().backfilledEvents, 1000);
  await until(() => wire.sent.length > count);
  assert.equal(c.snapshot().schedule.active, true);
  await c.stop();
  const saved = await readSession(c.snapshot().sessionFile, 5000);
  assert.equal(saved.complete, true);
  assert.ok(saved.events.some((e) => e.message?.includes("此前已淘汰")));
  assert.ok(
    !saved.events.some(
      (e) => e.data === Buffer.from("line0\n").toString("base64"),
    ),
  );
  assert.ok(wire.sent.every((b) => b.toString() === "tick"));
});

test("offline reopen respects the expanded view budget instead of the old 2000-event tail", async (t) => {
  const { c, wire } = await setup(t);
  c.setViewLimits({ maxRows: 3000, maxChars: 4 * 1048576 });
  await c.connect(config);
  for (let i = 0; i < 2500; i++)
    wire.emit("bytes", Buffer.from(`saved-${i}\n`));
  await c.stop();
  await c.openFile(c.snapshot().sessionFile);
  assert.equal(c.snapshot().rows.filter((r) => r.dir === "RX").length, 2500);
});

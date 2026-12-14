import { test } from "node:test";
import assert from "node:assert/strict";
import { TrafficMeter } from "../src/traffic";

test("rate samples account for elapsed time, bound history and reset across gaps and sessions", () => {
  const meter = new TrafficMeter();
  const live = {
    sessionId: "one",
    state: "connected" as const,
    rxBytes: 100,
    txBytes: 10,
  };
  assert.equal(meter.update(live, 0), null);
  assert.equal(meter.update({ ...live, rxBytes: 180 }, 500), undefined);
  assert.deepEqual(meter.update({ ...live, rxBytes: 250, txBytes: 25 }, 1500), {
    rxRate: 100,
    txRate: 10,
    history: [100],
  });
  assert.equal(meter.update(live, 2500), null);
  for (let i = 1; i <= 34; i++) meter.update(live, 2500 + i * 1000);
  assert.equal(meter.update(live, 37500)?.history.length, 30);
  assert.equal(meter.update(live, 42500), null);
  assert.equal(meter.update({ ...live, sessionId: "two" }, 43500), null);
  assert.equal(meter.update({ ...live, state: "stopped" }, 44500), null);
  assert.equal(meter.update(live, 45500), null);
});

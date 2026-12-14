import type { Snapshot } from "./shared";

type Sample = Pick<Snapshot, "sessionId" | "rxBytes" | "txBytes" | "state">;
export function humanBytes(bytes: number) {
  if (bytes < 1024) return Math.round(bytes) + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KiB";
  return (bytes / 1048576).toFixed(2) + " MiB";
}

// Use byte counters, not the visible rows. A frozen view still has live traffic.
export class TrafficMeter {
  private sample?: { id: string; rx: number; tx: number; time: number };
  private history: number[] = [];
  update(snapshot: Sample, now: number) {
    const { state, sessionId: id, rxBytes: rx, txBytes: tx } = snapshot;
    const last = this.sample;
    if (
      state !== "connected" ||
      !last ||
      id !== last.id ||
      now - last.time > 3000 ||
      rx < last.rx ||
      tx < last.tx
    ) {
      this.sample =
        state === "connected" ? { id, rx, tx, time: now } : undefined;
      this.history = [];
      return null;
    }
    const seconds = (now - last.time) / 1000;
    if (seconds < 1) return undefined;
    this.sample = { id, rx, tx, time: now };
    const rxRate = (rx - last.rx) / seconds;
    const txRate = (tx - last.tx) / seconds;
    this.history = [...this.history.slice(-29), rxRate];
    return { rxRate, txRate, history: this.history };
  }
}

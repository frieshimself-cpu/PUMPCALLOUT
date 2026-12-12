export interface Clock {
  now(): number;
  schedule(fn: () => void, delayMs: number): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const t = setTimeout(fn, Math.max(0, ms));
    return () => clearTimeout(t);
  },
};

/** Run fn every `ms` on the given clock. Returns a cancel function. */
export function every(clock: Clock, ms: number, fn: () => void): () => void {
  let cancel = () => {};
  let stopped = false;
  const loop = () => {
    if (stopped) return;
    fn();
    cancel = clock.schedule(loop, ms);
  };
  cancel = clock.schedule(loop, ms);
  return () => {
    stopped = true;
    cancel();
  };
}

/** Deterministic clock for tests and simulations. */
export class ManualClock implements Clock {
  private timers: { at: number; fn: () => void; id: number }[] = [];
  private seq = 0;
  constructor(private t: number) {}

  now(): number {
    return this.t;
  }

  schedule(fn: () => void, delayMs: number): () => void {
    const id = ++this.seq;
    this.timers.push({ at: this.t + Math.max(0, delayMs), fn, id });
    return () => {
      this.timers = this.timers.filter((x) => x.id !== id);
    };
  }

  /** Advance time, firing due timers in order and letting promise callbacks run between them. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = next.at;
      next.fn();
      await new Promise((r) => setImmediate(r));
    }
    this.t = end;
    await new Promise((r) => setImmediate(r));
  }
}

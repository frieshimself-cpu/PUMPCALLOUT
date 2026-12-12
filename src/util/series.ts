/** Counts events in a trailing window. */
export class SlidingCounter {
  private ts: number[] = [];
  constructor(private readonly windowMs: number) {}
  add(t: number): void {
    this.ts.push(t);
  }
  count(now: number): number {
    const cutoff = now - this.windowMs;
    while (this.ts.length && this.ts[0]! <= cutoff) this.ts.shift();
    return this.ts.length;
  }
}

/** Timestamped samples kept for a retention window. */
export class TimeSeries {
  private s: { t: number; v: number }[] = [];
  constructor(private readonly retainMs: number) {}

  add(t: number, v: number): void {
    this.s.push({ t, v });
    const cutoff = t - this.retainMs;
    while (this.s.length > 1 && this.s[1]!.t <= cutoff) this.s.shift();
  }

  /** Latest sample at or before t; the oldest sample if none is that old; undefined if empty. */
  at(t: number): number | undefined {
    if (!this.s.length) return undefined;
    let v = this.s[0]!.v;
    for (const x of this.s) {
      if (x.t > t) break;
      v = x.v;
    }
    return v;
  }

  since(t: number): { t: number; v: number }[] {
    return this.s.filter((x) => x.t >= t);
  }

  get last(): { t: number; v: number } | undefined {
    return this.s[this.s.length - 1];
  }
}

/** Nearest-rank percentile. */
export function percentile(xs: number[], p: number): number {
  if (!xs.length) return NaN;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
}

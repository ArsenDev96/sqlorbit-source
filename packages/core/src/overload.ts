import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';

/**
 * A token bucket (M3, PRD-03): `burst` tokens, refilled continuously at `perSecond`. One `take()` per admission; no
 * timer, no queue. A clock that moves backwards refills nothing.
 */
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    readonly perSecond: number,
    readonly burst: number,
    now: number = Date.now(),
  ) {
    this.tokens = burst;
    this.last = now;
  }

  /** Takes one token if there is one. */
  take(now: number = Date.now()): boolean {
    if (now > this.last) {
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) * this.perSecond) / 1000);
      this.last = now;
    } else if (!(now === this.last)) {
      // Moved backwards (or NaN): restart the refill from here, without adding tokens.
      if (Number.isFinite(now)) this.last = now;
    }
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  /** Whole tokens available now (for reporting). */
  available(now: number = Date.now()): number {
    const refill = now > this.last ? ((now - this.last) * this.perSecond) / 1000 : 0;
    return Math.floor(Math.min(this.burst, this.tokens + refill));
  }

  /** Full again (SQLOrbit.reset()). */
  refill(now: number = Date.now()): void {
    this.tokens = this.burst;
    this.last = now;
  }
}

/** One reading of the signals the overload guard watches. */
export interface OverloadSample {
  /** 99th percentile event-loop delay over the interval, in ms. */
  eventLoopDelayMs: number;
  /** V8 used heap / heap size limit, 0..1. */
  heapUsedRatio: number;
  /** Queries offered to record() per second over the interval. */
  queriesPerSecond: number;
}

export interface OverloadThresholds {
  eventLoopDelayMs: number;
  heapUsedRatio: number;
  queriesPerSecond: number;
}

export type CollectionState = 'active' | 'suspended';
/** Why collection was last suspended; a fixed label, never data. */
export type SuspensionReason = 'event-loop-delay' | 'heap' | 'query-rate';

/** Fixed parameters of the guard's hysteresis (documented in SQLOrbitOptions.overload). */
export const OVERLOAD_POLICY = {
  /** Check interval of the monitor. */
  intervalMs: 1000,
  /** Consecutive checks at or above a threshold before suspending. */
  suspendAfter: 3,
  /** Consecutive checks with every signal below `calmRatio` × its threshold before resuming. */
  resumeAfter: 5,
  calmRatio: 0.7,
  /** First minimum suspension; doubled for each suspension that starts within `backoffWindowMs` of the last resume. */
  minSuspendMs: 30_000,
  maxSuspendMs: 600_000,
  backoffWindowMs: 600_000,
} as const;

/** What resources() and the snapshot report about collection (M3). Numbers and fixed labels only. */
export interface CollectionStatus {
  state: CollectionState;
  /** Epoch ms of the last state change, null when never changed. */
  since: number | null;
  /** Why collection is suspended, or, once it has resumed, why it was last suspended; null before any suspension. `state` says whether it is suspended now. */
  reason: SuspensionReason | null;
  /** Suspensions since start (not reset by reset()). */
  suspensions: number;
  /** Earliest time collection can resume while suspended (epoch ms), else null. */
  resumeNotBefore: number | null;
  /** Whether the monitor runs (overload.enabled and the instance enabled, after the first query or request). */
  monitoring: boolean;
  /** The last sample read, or null before the first check. */
  lastSample: OverloadSample | null;
  thresholds: OverloadThresholds;
}

/**
 * The overload state machine (M3, PRD-04). Pure: it is fed samples and a clock, so its hysteresis is tested without
 * timers. `check()` is O(1).
 */
export class OverloadGuard {
  state: CollectionState = 'active';
  since: number | null = null;
  reason: SuspensionReason | null = null;
  suspensions = 0;
  lastSample: OverloadSample | null = null;
  private highStreak = 0;
  private calmStreak = 0;
  private resumeNotBefore = 0;
  private currentMinSuspendMs: number = OVERLOAD_POLICY.minSuspendMs;
  private lastResume = -Infinity;

  constructor(readonly thresholds: OverloadThresholds) {}

  /** The first signal at or above its threshold, in a fixed order; undefined when none is. NaN counts as not over. */
  private over(s: OverloadSample): SuspensionReason | undefined {
    const t = this.thresholds;
    if (s.eventLoopDelayMs >= t.eventLoopDelayMs) return 'event-loop-delay';
    if (s.heapUsedRatio >= t.heapUsedRatio) return 'heap';
    if (s.queriesPerSecond >= t.queriesPerSecond) return 'query-rate';
    return undefined;
  }

  /** Every signal below the calm ratio of its threshold. NaN is not calm. */
  private calm(s: OverloadSample): boolean {
    const t = this.thresholds;
    const r = OVERLOAD_POLICY.calmRatio;
    return s.eventLoopDelayMs < t.eventLoopDelayMs * r && s.heapUsedRatio < t.heapUsedRatio * r && s.queriesPerSecond < t.queriesPerSecond * r;
  }

  /** Feeds one sample. Returns the state after it. */
  check(sample: OverloadSample, now: number): CollectionState {
    this.lastSample = { eventLoopDelayMs: sample.eventLoopDelayMs, heapUsedRatio: sample.heapUsedRatio, queriesPerSecond: sample.queriesPerSecond };
    if (this.state === 'active') {
      const reason = this.over(sample);
      this.highStreak = reason ? this.highStreak + 1 : 0;
      if (reason && this.highStreak >= OVERLOAD_POLICY.suspendAfter) {
        // Backoff: a suspension soon after the last resume lasts longer (no rapid oscillation).
        this.currentMinSuspendMs =
          now - this.lastResume <= OVERLOAD_POLICY.backoffWindowMs ? Math.min(OVERLOAD_POLICY.maxSuspendMs, this.currentMinSuspendMs * 2) : OVERLOAD_POLICY.minSuspendMs;
        this.state = 'suspended';
        this.since = now;
        this.reason = reason;
        this.suspensions++;
        this.resumeNotBefore = now + this.currentMinSuspendMs;
        this.highStreak = 0;
        this.calmStreak = 0;
      }
    } else {
      this.calmStreak = this.calm(sample) ? this.calmStreak + 1 : 0;
      if (now >= this.resumeNotBefore && this.calmStreak >= OVERLOAD_POLICY.resumeAfter) {
        this.state = 'active';
        this.since = now;
        this.lastResume = now;
        this.calmStreak = 0;
        this.highStreak = 0;
      }
    }
    return this.state;
  }

  status(monitoring: boolean): CollectionStatus {
    return {
      state: this.state,
      since: this.since,
      reason: this.reason,
      suspensions: this.suspensions,
      resumeNotBefore: this.state === 'suspended' ? this.resumeNotBefore : null,
      monitoring,
      lastSample: this.lastSample ? { ...this.lastSample } : null,
      thresholds: { ...this.thresholds },
    };
  }
}

/**
 * Reads the signals once per interval and feeds the guard (M3). One unreferenced `setInterval` (it never keeps the
 * process alive) and one event-loop-delay histogram; both are released by `stop()`, or at the first tick after the owner was garbage-collected. Every read is O(1): a histogram
 * percentile, `v8.getHeapStatistics()` and a counter.
 */
export class OverloadMonitor {
  private timer: NodeJS.Timeout | undefined;
  private histogram: IntervalHistogram | undefined;
  private lastAt = 0;
  private lastOffered = 0;

  constructor(
    private readonly onTick: (sample: OverloadSample, now: number) => void,
    /** Queries offered so far; undefined once the owner is gone, which stops the monitor. */
    private readonly offered: () => number | undefined,
  ) {}

  get running(): boolean {
    return this.timer !== undefined;
  }

  start(now: number = Date.now()): void {
    if (this.timer) return;
    try {
      this.histogram = monitorEventLoopDelay({ resolution: 20 });
      this.histogram.enable();
    } catch {
      this.histogram = undefined;
    }
    this.lastAt = now;
    this.lastOffered = this.offered() ?? 0;
    this.timer = setInterval(() => this.tick(), OVERLOAD_POLICY.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    try {
      this.histogram?.disable();
    } catch {
      // nothing to report to
    }
    this.histogram = undefined;
  }

  private tick(): void {
    try {
      const now = Date.now();
      const elapsed = Math.max(1, now - this.lastAt);
      const offered = this.offered();
      if (offered === undefined) {
        this.stop();
        return;
      }
      const queriesPerSecond = (Math.max(0, offered - this.lastOffered) * 1000) / elapsed;
      this.lastAt = now;
      this.lastOffered = offered;
      let eventLoopDelayMs = 0;
      if (this.histogram) {
        // percentile() is NaN before any sample; a histogram with no sample says nothing.
        const p99 = this.histogram.percentile(99) / 1e6;
        eventLoopDelayMs = Number.isFinite(p99) ? p99 : 0;
        this.histogram.reset();
      }
      const heap = getHeapStatistics();
      const heapUsedRatio = heap.heap_size_limit > 0 ? heap.used_heap_size / heap.heap_size_limit : 0;
      this.onTick({ eventLoopDelayMs, heapUsedRatio, queriesPerSecond }, now);
    } catch {
      // Monitoring must never throw into the event loop.
    }
  }
}

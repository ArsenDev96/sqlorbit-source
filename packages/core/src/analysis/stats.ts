/**
 * Nearest-rank percentile over an ascending-sorted array.
 * p95 of [1..20] is the 19th value. Returns 0 for an empty array.
 */
export function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  const index = Math.min(sortedAsc.length - 1, Math.max(0, rank - 1));
  return sortedAsc[index] as number;
}

export interface DurationSummary {
  count: number;
  totalMs: number;
  avgMs: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export function summarize(durations: number[]): DurationSummary {
  if (durations.length === 0) return { count: 0, totalMs: 0, avgMs: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...durations].sort((a, b) => a - b);
  let total = 0;
  for (const d of sorted) total += d;
  return {
    count: sorted.length,
    totalMs: round(total),
    avgMs: round(total / sorted.length),
    minMs: round(sorted[0] as number),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    maxMs: round(sorted[sorted.length - 1] as number),
  };
}

export function round(value: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/** Upper bounds (ms, exclusive) of the duration histogram buckets. */
export const HISTOGRAM_BOUNDS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, Infinity];

export interface HistogramBucket {
  label: string;
  minMs: number;
  maxMs: number | null;
  count: number;
}

export function histogram(durations: Iterable<number>): HistogramBucket[] {
  const counts = new Array<number>(HISTOGRAM_BOUNDS.length).fill(0);
  for (const d of durations) {
    let i = 0;
    while (d >= (HISTOGRAM_BOUNDS[i] as number)) i++;
    counts[i] = (counts[i] as number) + 1;
  }
  let lower = 0;
  return HISTOGRAM_BOUNDS.map((upper, i) => {
    const bucket: HistogramBucket = {
      label: upper === Infinity ? `≥${fmt(lower)}` : `${fmt(lower)}–${fmt(upper)}`,
      minMs: lower,
      maxMs: upper === Infinity ? null : upper,
      count: counts[i] as number,
    };
    lower = upper;
    return bucket;
  });
}

function fmt(ms: number): string {
  return ms >= 1000 ? `${ms / 1000}s` : `${ms}ms`;
}

const BUCKET_SIZES_MS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400].map((s) => s * 1000);

/** Upper bound on the number of timeline buckets a snapshot allocates, whatever the span of the events (R-1). */
export const MAX_TIMELINE_BUCKETS = 64;

/**
 * Bucket size for a span: the smallest standard size giving at most `maxBuckets` buckets, and for spans longer than
 * `maxBuckets` days a whole number of days chosen the same way (R-1: previously one day, so the bucket count grew with
 * the span). A span that is no positive finite number gets the smallest size.
 */
export function chooseBucketMs(spanMs: number, maxBuckets = 60): number {
  if (!(spanMs > 0) || !Number.isFinite(spanMs)) return BUCKET_SIZES_MS[0] as number;
  for (const size of BUCKET_SIZES_MS) if (spanMs / size <= maxBuckets) return size;
  const day = BUCKET_SIZES_MS[BUCKET_SIZES_MS.length - 1] as number;
  return Math.ceil(spanMs / maxBuckets / day) * day;
}

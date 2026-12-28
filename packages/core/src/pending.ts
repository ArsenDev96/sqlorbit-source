import { randomBytes } from 'node:crypto';

/**
 * An adapter's entry for one query in flight, tracked by {@link PendingQueries}. SQLOrbit may release it before the
 * query completes; the adapter then treats the query as one it holds no start for.
 */
export interface PendingSlot {
  /** The adapter instance the entry belongs to (see {@link PendingQueries.forget}). */
  readonly owner: object;
  /** When the query started, in epoch milliseconds (Date.now()); used for `maxPendingAgeMs` (M3). */
  readonly startedAt: number;
  /** Removes the adapter's entry. Called at most once, when SQLOrbit releases the slot; must not affect the query. */
  release(): void;
}

/**
 * Queries in flight for which adapters hold a pairing entry, across every adapter, DataSource, runner and Knex
 * instance of one SQLOrbit instance (M2, PRD-02 and PRD-09). It bounds their number: past `max`, the oldest entry is
 * released and counted. Per-adapter bounds (TypeORM `maxPendingPerRunner`, Knex `MAX_IN_FLIGHT`) still apply.
 *
 * Releasing an entry never touches the query: the adapter only loses what it needs to pair the completion with its
 * start, and records that completion without a request, or not at all, as its own documentation says. A count of
 * entries, not of bytes: each adapter keeps its entries small and free of SQL text and parameter values.
 *
 * Age (M3): an entry older than `maxAgeMs` is released the same way and counted as expired. There is no timer per entry:
 * expired entries are released, oldest first, when a new entry is admitted and when SQLOrbit's overload monitor checks
 * (once per second while it runs). A query whose entry expired keeps running; its late completion finds no entry and
 * is handled as for any released entry, so it is never paired with another query's start.
 */
export class PendingQueries {
  /** Insertion order is age: the first is the oldest. */
  private readonly slots = new Set<PendingSlot>();

  constructor(
    readonly max: number,
    private readonly onEvict: () => void,
    /** Entries older than this many milliseconds are released (M3). Infinity: never. */
    readonly maxAgeMs: number = Infinity,
    private readonly onExpire: () => void = () => undefined,
  ) {}

  /** Entries tracked now. */
  get size(): number {
    return this.slots.size;
  }

  /** Tracks `slot`. Expired entries are released first; then, when `max` entries are tracked, the oldest. */
  admit(slot: PendingSlot, now: number = Date.now()): void {
    this.expire(now);
    while (this.slots.size >= this.max) {
      const oldest = this.slots.values().next().value as PendingSlot | undefined;
      if (oldest === undefined) break;
      this.slots.delete(oldest);
      this.onEvict();
      try {
        oldest.release();
      } catch {
        // An adapter's release must never break the query that is starting.
      }
    }
    this.slots.add(slot);
  }

  /**
   * Releases entries older than `maxAgeMs`, oldest first, and counts each (`pendingExpired`). Stops at the first entry
   * that has not expired: entries are kept in the order they were admitted, which is the order they started. Bounded
   * by the number of expired entries, at most `max`.
   */
  expire(now: number = Date.now()): void {
    if (this.maxAgeMs === Infinity || this.slots.size === 0) return;
    const cutoff = now - this.maxAgeMs;
    for (const slot of this.slots) {
      // NaN or a start in the future (clock moved back) is not expired: it is released by count or completion instead.
      if (!(slot.startedAt <= cutoff)) break;
      this.slots.delete(slot);
      this.onExpire();
      try {
        slot.release();
      } catch {
        // An adapter's release must never break the caller.
      }
    }
  }

  /** Stops tracking `slot`: its query completed, or the adapter released the entry itself. */
  done(slot: PendingSlot): void {
    this.slots.delete(slot);
  }

  /** Stops tracking every entry of `owner` without calling release (the adapter dropped its entries itself). */
  forget(owner: object): void {
    for (const slot of this.slots) if (slot.owner === owner) this.slots.delete(slot);
  }

  /** Releases every entry (SQLOrbit.close()). Not counted as evictions. */
  clear(): void {
    const all = [...this.slots];
    this.slots.clear();
    for (const slot of all) {
      try {
        slot.release();
      } catch {
        // nothing to report to; close() never throws
      }
    }
  }
}

/** Random per process; never leaves memory. */
const SEED = randomBytes(4).readUInt32LE(0);

/**
 * A seeded 53-bit hash of a statement's text, for adapters that must tell in-flight statements apart by text (TypeORM
 * pairs `afterQuery` with `beforeQuery` by runner, SQL text and parameters). Holding it instead of the text keeps no SQL,
 * with whatever literals it carries, reachable from an entry whose query never completes (PRD-09).
 *
 * Equal texts give equal keys. It reads every UTF-16 code unit, so texts that differ anywhere, unpaired surrogates
 * included, differ in their input. It is not a cryptographic hash (cyrb53 construction, random seed per process): M2
 * measured SHA-256 at 1.6 to 1.8 µs per short statement against 0.1 to 0.3 µs, and it runs twice per query. That
 * suffices here: a key is never shown or stored outside the process, and two different texts of one runner and
 * parameters pool would have to be in flight at once and collide (about 2⁻⁵³ per pair; TypeORM also compares their
 * lengths) for one completion to take another's start. A key does not protect a low-entropy literal from someone who
 * can read the process memory; such a reader can read the seed, and the statements in flight, as well (SECURITY.md).
 */
export function pairingKey(sql: string): number {
  let h1 = 0xdeadbeef ^ SEED;
  let h2 = 0x41c6ce57 ^ SEED;
  const n = sql.length;
  let i = 0;
  // Two UTF-16 code units per step (M3): every unit is still read, and a pair maps to one 32-bit value one-to-one, so
  // texts that differ anywhere still differ in the input; half the multiplications of one unit per step.
  for (; i + 1 < n; i += 2) {
    const c = sql.charCodeAt(i) | (sql.charCodeAt(i + 1) << 16);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  if (i < n) {
    const c = sql.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  // The length is mixed in, so a text and the same text with a trailing NUL (code unit 0) do not share an input.
  h1 = Math.imul(h1 ^ n, 2654435761);
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

import { RingBuffer } from './ring-buffer';
import type { FailureGroup, FingerprintInfo, QueryEvent, RequestContext, StatementType, TextLimit } from '../types';

export interface StoreCounters {
  /** Events accepted into the store since start (or last reset). */
  captured: number;
  /**
   * Events pushed out of the store by newer ones: because `maxEvents` were retained, or to stay within
   * `maxRetainedBytes` (those are also counted in `evictedForBudget`).
   */
  evicted: number;
  /** Of `evicted`: events removed to keep the accounted retained bytes within `maxRetainedBytes` (M2). */
  evictedForBudget: number;
  /** Queries skipped by sampling. */
  sampledOut: number;
  /** Queries dropped by `ignoreQueries`. */
  ignored: number;
  /** Queries that failed to be recorded because of an internal SQLOrbit error. */
  internalErrors: number;
  /** Finished requests recorded. */
  requests: number;
  /**
   * Finished-request records pushed out of the store by newer data: because `maxRequests` were retained, or to stay
   * within `maxRetainedBytes` (those are also counted in `requestsEvictedForBudget`). M2.
   */
  requestsEvicted: number;
  /** Of `requestsEvicted`: request records removed to keep the accounted retained bytes within `maxRetainedBytes` (M2). */
  requestsEvictedForBudget: number;
  /**
   * Queries not retained because their record alone, with its fingerprint and request, would exceed `maxRetainedBytes`.
   * The option validation makes this impossible for the records SQLOrbit builds; counted, not silent, if it ever happens. M2.
   */
  oversized: number;
  /**
   * Queries in flight whose adapter entry was released to stay within `maxPendingQueries` (M2). Such a query still runs
   * and completes normally; the adapter records it without a request or not at all, as its documentation says.
   */
  pendingEvicted: number;
  /**
   * Analyses (snapshot, details) built but not kept because their accounted size exceeded the analysis cache's budget,
   * equal to `maxRetainedBytes` (M2). Each such call builds the analysis again; nothing is lost.
   */
  analysisNotCached: number;
  /**
   * Slow or failed queries of sampled-out requests (or sampled out individually) recorded because of
   * `alwaysCaptureSlowAndFailed`, within the `exceptionalCapture` budget (M3). Included in `captured` when stored.
   */
  exceptionalAdmitted: number;
  /** Slow or failed queries of sampled-out requests not recorded because the `exceptionalCapture` budget was empty (M3). */
  exceptionalSkipped: number;
  /** Queries not recorded because collection was suspended by the overload guard (M3). */
  droppedWhileSuspended: number;
  /** Adapter entries for queries in flight released because they were older than `maxPendingAgeMs` (M3). */
  pendingExpired: number;
  /** Analyses built over the newest part of the store only, because the whole was over `maxAnalysisBytes` (M3). */
  analysisPartial: number;
}

/**
 * Accounted bytes of retained diagnostic data (M2, PRD-02). These are deterministic estimates from fixed per-object
 * costs and string lengths, never a measurement of the heap. Strings count 2 bytes per UTF-16 code unit, the most V8
 * stores per character, so text is not under-counted whatever its internal representation. The per-object costs are
 * rounded up from heap measurements on Node.js 22, and were checked against workload measurements on Node.js 24.
 */
export const RETAINED_BYTE_ESTIMATES = {
  /** One query event, including its small fields and digests, excluding the fingerprint and request it references. */
  event: 384,
  /** One interned fingerprint entry (shared by all events of that shape), plus 2 bytes per character of its key and SQL. */
  fingerprint: 320,
  /** One request record (shared by its events and the request store), plus 2 bytes per character of its id, method, path and route. */
  request: 320,
  /** Per UTF-16 code unit of retained text. */
  perChar: 2,
} as const;

/** Longest text of a request record's own fields: id (prefix and base-36 sequence), method (16), path (normalized) and route (256). */
const MAX_REQUEST_TEXT = 64 + 16 + 64 + 256;
/** Longest fingerprint key (16 hex characters today; room for a longer one). */
const MAX_FINGERPRINT_KEY = 64;

/**
 * The most bytes one recorded query can add: its event, a new fingerprint entry with SQL of `maxQueryLength`
 * characters (plus the truncation mark) and a request record not yet accounted. `maxRetainedBytes` must be at least
 * this, so that the newest query always fits.
 */
export function largestRecordBytes(maxQueryLength: number): number {
  const e = RETAINED_BYTE_ESTIMATES;
  return e.event + e.fingerprint + e.perChar * (MAX_FINGERPRINT_KEY + maxQueryLength + 1) + e.request + e.perChar * MAX_REQUEST_TEXT;
}

function fingerprintBytes(info: FingerprintInfo): number {
  return RETAINED_BYTE_ESTIMATES.fingerprint + RETAINED_BYTE_ESTIMATES.perChar * (info.fingerprint.length + info.sql.length);
}

function requestBytes(request: RequestContext): number {
  const text = request.id.length + request.method.length + request.path.length + (request.route?.length ?? 0);
  return RETAINED_BYTE_ESTIMATES.request + RETAINED_BYTE_ESTIMATES.perChar * Math.min(text, MAX_REQUEST_TEXT);
}

/** How a request record is held by the store: by events, by the request ring, or both, and what it was accounted at. */
interface RequestHold {
  events: number;
  inRing: boolean;
  bytes: number;
}

/**
 * Bounded in-memory storage.
 *
 * Two kinds of bound apply together:
 *  - entry counts: at most `maxEvents` events, `maxRequests` finished-request records, and as many interned
 *    fingerprint entries as retained events reference (each with SQL of at most `maxQueryLength` characters);
 *  - accounted bytes (M2): the estimated size of everything above, each shared fingerprint and request counted once,
 *    stays at or below `maxRetainedBytes`. Over it, the oldest event or request record is removed first and counted.
 *
 * Accounted bytes are an estimate of the store's own retained data, not of process memory: temporary allocations,
 * analysis and snapshot caches, adapters' in-flight entries and V8 overhead are outside it (LIMITATIONS.md).
 */
export class EventStore {
  private readonly events: RingBuffer<QueryEvent>;
  private readonly requests: RingBuffer<RequestContext>;
  /** Fingerprint entries referenced by at least one retained event. */
  private readonly fingerprints = new Map<string, FingerprintInfo>();
  /** Accounted bytes of each retained fingerprint entry. */
  private fingerprintCost = new WeakMap<FingerprintInfo, number>();
  /** Request records held by retained events or the request ring. */
  private held = new WeakMap<RequestContext, RequestHold>();
  private retained = 0;
  private seq = 0;
  /** Incremented by clear(); part of {@link EventStore.version}. */
  private generation_ = 0;
  counters: StoreCounters = EventStore.emptyCounters();
  readonly maxRetainedBytes: number;

  constructor(
    readonly maxEvents: number,
    readonly maxRequests: number,
    maxRetainedBytes: number = Number.MAX_SAFE_INTEGER,
  ) {
    this.events = new RingBuffer(maxEvents);
    this.requests = new RingBuffer(maxRequests);
    if (!Number.isSafeInteger(maxRetainedBytes) || maxRetainedBytes < 1) throw new RangeError('maxRetainedBytes must be a positive safe integer');
    this.maxRetainedBytes = maxRetainedBytes;
  }

  private static emptyCounters(): StoreCounters {
    return {
      captured: 0,
      evicted: 0,
      evictedForBudget: 0,
      sampledOut: 0,
      ignored: 0,
      internalErrors: 0,
      requests: 0,
      requestsEvicted: 0,
      requestsEvictedForBudget: 0,
      oversized: 0,
      pendingEvicted: 0,
      analysisNotCached: 0,
      exceptionalAdmitted: 0,
      exceptionalSkipped: 0,
      droppedWhileSuspended: 0,
      pendingExpired: 0,
      analysisPartial: 0,
    };
  }

  /**
   * Returns the shared fingerprint entry, or a new one. One row can receive statements of different types: withheld forms share one
   * fixed text, so their fingerprint (DI-4). Such a row is typed OTHER from then on, never with the type of whichever came first, so it feeds
   * no SELECT heuristic and says nothing about a type it does not hold alone.
   *
   * A new entry is retained (and accounted) only when its first event is added (M2): a recording that fails between intern() and
   * addEvent() leaves nothing behind. Before M2 such a failure left the entry in the store, without any event, until reset.
   */
  intern(
    fingerprint: string,
    sql: string,
    sqlTruncated: boolean,
    statementType: StatementType,
    sqlWithheld = false,
    failureGroup?: FailureGroup,
    structureWithheld = false,
    textLimit?: TextLimit,
  ): FingerprintInfo {
    const info = this.fingerprints.get(fingerprint);
    if (!info) {
      return { fingerprint, sql, sqlTruncated, sqlWithheld, ...(failureGroup ? { failureGroup } : {}), ...(structureWithheld ? { structureWithheld: true } : {}), ...(textLimit ? { textLimit } : {}), statementType, refCount: 0 };
    }
    if (info.statementType !== statementType) info.statementType = 'OTHER';
    return info;
  }

  /**
   * Stores an event and returns it, or returns undefined when it cannot be retained at all (counted in `oversized`).
   * Older events and request records are removed as needed to stay within both bounds.
   */
  addEvent(event: Omit<QueryEvent, 'id'>): QueryEvent | undefined {
    const stored = event as QueryEvent;
    // One entry for each fingerprint. Code of the application that ran since intern() may have recorded the first statement of the same one: its entry stays.
    const kept = this.fingerprints.get(stored.info.fingerprint);
    if (kept !== undefined && kept !== stored.info) {
      if (kept.statementType !== stored.info.statementType) kept.statementType = 'OTHER';
      stored.info = kept;
    }
    const info = stored.info;
    const newFingerprint = kept === undefined;
    const addedBytes =
      RETAINED_BYTE_ESTIMATES.event + (newFingerprint ? fingerprintBytes(info) : 0) + (stored.request && !this.held.has(stored.request) ? requestBytes(stored.request) : 0);
    if (addedBytes > this.maxRetainedBytes) {
      this.counters.oversized++;
      return undefined;
    }
    this.seq = (this.seq + 1) % Number.MAX_SAFE_INTEGER;
    stored.id = this.seq;
    if (newFingerprint) {
      info.refCount = 0;
      this.fingerprints.set(info.fingerprint, info);
      const bytes = fingerprintBytes(info);
      this.fingerprintCost.set(info, bytes);
      this.retained += bytes;
    }
    info.refCount++;
    this.retained += RETAINED_BYTE_ESTIMATES.event;
    if (stored.request) this.holdRequest(stored.request, 'event');
    const evicted = this.events.push(stored);
    this.counters.captured++;
    if (evicted) {
      this.counters.evicted++;
      this.releaseEvent(evicted);
    }
    this.enforceBudget(stored);
    return stored;
  }

  addRequest(request: RequestContext): void {
    this.holdRequest(request, 'ring');
    const evicted = this.requests.push(request);
    this.counters.requests++;
    if (evicted) {
      this.counters.requestsEvicted++;
      this.releaseRequest(evicted, 'ring');
    }
    this.enforceBudget();
  }

  private holdRequest(request: RequestContext, by: 'event' | 'ring'): void {
    let hold = this.held.get(request);
    if (!hold) {
      hold = { events: 0, inRing: false, bytes: requestBytes(request) };
      this.held.set(request, hold);
      this.retained += hold.bytes;
    } else if (by === 'ring') {
      // Finished since its events were stored: its route may have been added. Account it at its final size.
      const bytes = requestBytes(request);
      this.retained += bytes - hold.bytes;
      hold.bytes = bytes;
    }
    if (by === 'event') hold.events++;
    else hold.inRing = true;
  }

  private releaseRequest(request: RequestContext, by: 'event' | 'ring'): void {
    const hold = this.held.get(request);
    if (!hold) return;
    if (by === 'event') hold.events = Math.max(0, hold.events - 1);
    else hold.inRing = false;
    if (hold.events === 0 && !hold.inRing) {
      this.held.delete(request);
      this.retained -= hold.bytes;
    }
  }

  private releaseEvent(event: QueryEvent): void {
    this.retained -= RETAINED_BYTE_ESTIMATES.event;
    const info = event.info;
    info.refCount--;
    if (info.refCount <= 0 && this.fingerprints.get(info.fingerprint) === info) {
      this.fingerprints.delete(info.fingerprint);
      this.retained -= this.fingerprintCost.get(info) ?? 0;
      this.fingerprintCost.delete(info);
    }
    if (event.request) this.releaseRequest(event.request, 'event');
  }

  /**
   * Removes the oldest retained data, event or request record, whichever started first, until the accounted bytes are
   * within the budget. `keep`, the event just added, is never removed: the option validation guarantees that it fits.
   */
  private enforceBudget(keep?: QueryEvent): void {
    while (this.retained > this.maxRetainedBytes) {
      const event = this.events.peek();
      const request = this.requests.peek();
      const eventRemovable = event !== undefined && event !== keep;
      if (eventRemovable && (request === undefined || event.startedAt <= request.startedAt)) {
        this.events.shift();
        this.counters.evicted++;
        this.counters.evictedForBudget++;
        this.releaseEvent(event);
      } else if (request !== undefined) {
        this.requests.shift();
        this.counters.requestsEvicted++;
        this.counters.requestsEvictedForBudget++;
        this.releaseRequest(request, 'ring');
      } else {
        // Only the newest event is left. Unreachable with validated options; never loop.
        return;
      }
    }
  }

  getEvents(): QueryEvent[] {
    return this.events.toArray();
  }

  getRequests(): RequestContext[] {
    return this.requests.toArray();
  }

  get eventCount(): number {
    return this.events.size;
  }

  get requestCount(): number {
    return this.requests.size;
  }

  /** Accounted bytes of the retained events, fingerprint entries and request records (an estimate, see {@link RETAINED_BYTE_ESTIMATES}). */
  get retainedBytes(): number {
    return this.retained;
  }

  /**
   * Changes whenever the retained data changes: an event or a finished request is added, or the
   * store is cleared. Analysis results can be reused while it stays the same.
   */
  get version(): string {
    return `${this.generation_}:${this.seq}:${this.counters.requests}`;
  }

  /** Changes only when the store is cleared (reset): data from before must not be shown after it. */
  get generation(): number {
    return this.generation_;
  }

  get fingerprintCount(): number {
    return this.fingerprints.size;
  }

  clear(): void {
    this.generation_++;
    for (const e of this.events.toArray()) e.info.refCount = 0;
    this.events.clear();
    this.requests.clear();
    this.fingerprints.clear();
    this.fingerprintCost = new WeakMap();
    this.held = new WeakMap();
    this.retained = 0;
    this.counters = EventStore.emptyCounters();
  }
}

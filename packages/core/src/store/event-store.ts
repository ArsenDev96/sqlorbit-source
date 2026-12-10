import { RingBuffer } from './ring-buffer';
import type { FailureGroup, FingerprintInfo, QueryEvent, RequestContext, StatementType, TextLimit } from '../types';

export interface StoreCounters {
  /** Events accepted into the store since start (or last reset). */
  captured: number;
  /** Events pushed out of the ring buffer by newer ones. */
  evicted: number;
  /** Queries skipped by sampling. */
  sampledOut: number;
  /** Queries dropped by `ignoreQueries`. */
  ignored: number;
  /** Queries that failed to be recorded because of an internal SQLOrbit error. */
  internalErrors: number;
  /** Finished requests recorded. */
  requests: number;
}

/**
 * Bounded in-memory storage.
 *
 * Memory is bounded by `maxEvents` events, `maxRequests` request records and
 * at most `maxEvents` interned fingerprint entries (each holding SQL of at
 * most `maxQueryLength` characters). Fingerprint entries are reference
 * counted and removed when their last event is evicted.
 */
export class EventStore {
  private readonly events: RingBuffer<QueryEvent>;
  private readonly requests: RingBuffer<RequestContext>;
  private readonly fingerprints = new Map<string, FingerprintInfo>();
  private seq = 0;
  /** Incremented by clear(); part of {@link EventStore.version}. */
  private generation_ = 0;
  counters: StoreCounters = EventStore.emptyCounters();

  constructor(
    readonly maxEvents: number,
    readonly maxRequests: number,
  ) {
    this.events = new RingBuffer(maxEvents);
    this.requests = new RingBuffer(maxRequests);
  }

  private static emptyCounters(): StoreCounters {
    return { captured: 0, evicted: 0, sampledOut: 0, ignored: 0, internalErrors: 0, requests: 0 };
  }

  /**
   * Returns the shared fingerprint entry, creating it if needed. One row can receive statements of different types: withheld forms share one
   * fixed text, so their fingerprint (DI-4). Such a row is typed OTHER from then on, never with the type of whichever came first, so it feeds
   * no SELECT heuristic and says nothing about a type it does not hold alone.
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
    let info = this.fingerprints.get(fingerprint);
    if (!info) {
      info = { fingerprint, sql, sqlTruncated, sqlWithheld, ...(failureGroup ? { failureGroup } : {}), ...(structureWithheld ? { structureWithheld: true } : {}), ...(textLimit ? { textLimit } : {}), statementType, refCount: 0 };
      this.fingerprints.set(fingerprint, info);
    } else if (info.statementType !== statementType) {
      info.statementType = 'OTHER';
    }
    return info;
  }

  addEvent(event: Omit<QueryEvent, 'id'>): QueryEvent {
    const stored = event as QueryEvent;
    this.seq = (this.seq + 1) % Number.MAX_SAFE_INTEGER;
    stored.id = this.seq;
    stored.info.refCount++;
    const evicted = this.events.push(stored);
    this.counters.captured++;
    if (evicted) {
      this.counters.evicted++;
      evicted.info.refCount--;
      if (evicted.info.refCount <= 0 && this.fingerprints.get(evicted.info.fingerprint) === evicted.info) {
        this.fingerprints.delete(evicted.info.fingerprint);
      }
    }
    return stored;
  }

  addRequest(request: RequestContext): void {
    this.requests.push(request);
    this.counters.requests++;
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
    this.counters = EventStore.emptyCounters();
  }
}

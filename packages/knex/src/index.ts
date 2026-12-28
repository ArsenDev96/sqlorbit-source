import { performance } from 'node:perf_hooks';
import { SQLOrbitConfigError, type HandoffOffer, type PendingSlot, type SQLOrbit, type RequestContext } from '@sqlorbit/core';

/**
 * Knex.js instrumentation.
 *
 * Uses only Knex's documented instance events — nothing is patched:
 *
 *  - `query`: emitted by Knex after the pool has handed out a connection, right
 *    before the query goes to the driver, in the caller's async context. The
 *    request context and start time are taken here.
 *  - `query-response`: emitted after the driver returned and Knex processed the
 *    response (including `postProcessResponse`).
 *  - `query-error`: emitted when the driver reports an error.
 *
 * The two are matched by `__knexQueryUid`, which Knex sets on every
 * query-builder and `raw` query (checked in Knex 3.0.1 and 3.3.0). Events
 * without it are counted as `untracked` and not recorded: Knex's own
 * BEGIN/COMMIT/ROLLBACK/SAVEPOINT statements and schema-builder statements.
 * Streams (`.stream()`, `.pipe()`) and queries abandoned by a Knex `.timeout()`
 * without `cancel: true` get no completion event and are not recorded either;
 * their entries are dropped (counted as `abandoned`) once {@link MAX_IN_FLIGHT}
 * queries are waiting for completion.
 *
 * Transactions emit their events on the instance they were started from, so
 * instrumenting the root instance covers them.
 *
 * With `@sqlorbit/pg` or `@sqlorbit/mysql2` attached to the same connections
 * and the same SQLOrbit, each query is offered to the driver adapter through
 * `lens.handoff`; the driver adapter records it and this adapter skips it.
 */

export interface KnexInstrumentationOptions {
  /**
   * Engine label: selects the SQL dialect and error classifier and is shown in
   * the dashboard. Default: derived from the Knex client ("postgres", "mysql",
   * "cockroachdb", "sqlite", "mssql", "oracle", "redshift").
   */
  engine?: string;
}

export interface KnexInstrumentationStats {
  /** Queries recorded by this adapter. */
  recorded: number;
  /** Queries a driver adapter (pg, mysql2) took over and recorded instead. */
  handedOff: number;
  /** `query` events without `__knexQueryUid` (Knex's transaction statements, schema statements): not recorded. */
  untracked: number;
  /** Queries whose completion Knex never reported (streams, timeouts without cancel), dropped from the waiting list. */
  abandoned: number;
}

/** The parts of a Knex instance this adapter uses (a `Knex` instance satisfies it). */
export interface KnexLike {
  // `any[]`: Knex declares its listeners this way; a narrower type would reject Knex instances.
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
  client: object;
}

/** Queries waiting for their completion event, per instrumentation; the oldest is dropped beyond this. */
export const MAX_IN_FLIGHT = 1000;

/**
 * One query waiting for its completion event. It keeps the hand-off offer, which carries the SQL text, only until the
 * offer has expired (the microtask after it was made); from then on only whether a driver adapter took it (M2, PRD-09),
 * so a query whose completion never arrives keeps no SQL text reachable. Also a slot of the SQLOrbit instance's
 * pending bound (`maxPendingQueries`): released by it, the query is handled as one dropped beyond MAX_IN_FLIGHT.
 */
class InFlight implements PendingSlot {
  private offer: HandoffOffer | undefined;
  private taken = false;

  constructor(
    readonly owner: object,
    private readonly map: Map<string, InFlight>,
    private readonly uid: string,
    readonly start: number,
    readonly startedAt: number,
    readonly context: RequestContext | undefined,
    offer: HandoffOffer | undefined,
  ) {
    this.offer = offer;
    // Queued after the offer's own expiry (QueryHandoff.offer), so no driver adapter can take it any more by then.
    if (offer) queueMicrotask(() => this.settle());
  }

  private settle(): void {
    if (this.offer) this.taken = this.offer.taken;
    this.offer = undefined;
  }

  /** Whether a driver adapter took the query over. */
  get handedOff(): boolean {
    return this.offer ? this.offer.taken : this.taken;
  }

  release(): void {
    if (this.map.get(this.uid) === this) this.map.delete(this.uid);
  }
}

interface QueryEventData {
  __knexQueryUid?: unknown;
  sql?: unknown;
  bindings?: unknown;
}

interface Instrumentation {
  dispose: () => void;
  stats: KnexInstrumentationStats;
}

const instrumented = new WeakMap<object, Map<SQLOrbit, Instrumentation>>();

function isKnex(target: unknown): target is KnexLike {
  const t = target as Partial<KnexLike> | null;
  return typeof target === 'function' && typeof t?.on === 'function' && typeof t.removeListener === 'function' && !!t.client && typeof t.client === 'object';
}

function engineOf(knex: KnexLike): string {
  const { dialect, driverName } = knex.client as { dialect?: unknown; driverName?: unknown };
  switch (dialect) {
    case 'postgresql':
      return driverName === 'cockroachdb' ? 'cockroachdb' : 'postgres';
    case 'sqlite3':
      return 'sqlite';
    case 'mysql':
    case 'mssql':
    case 'oracle':
    case 'redshift':
      return dialect;
    default:
      return typeof dialect === 'string' && dialect ? dialect : 'unknown';
  }
}

function uidOf(data: unknown): string | undefined {
  const uid = data !== null && typeof data === 'object' ? (data as QueryEventData).__knexQueryUid : undefined;
  return typeof uid === 'string' ? uid : undefined;
}

/**
 * Starts recording the queries of a Knex instance (and its transactions) into
 * `lens`. Returns a function that stops it and removes the listeners (also
 * called by `sqlOrbit.close()`). Idempotent per (Knex instance, SQLOrbit).
 * Opens no connection. Does nothing when SQLOrbit is disabled.
 */
export function instrumentKnex(knex: KnexLike, lens: SQLOrbit, options: KnexInstrumentationOptions = {}): () => void {
  if (!isKnex(knex)) throw new SQLOrbitConfigError('instrumentKnex() expects a Knex instance');
  if (options.engine !== undefined && (typeof options.engine !== 'string' || options.engine === '')) {
    throw new SQLOrbitConfigError('engine must be a non-empty string');
  }
  if (!lens.enabled) return () => undefined;
  let perLens = instrumented.get(knex);
  const existing = perLens?.get(lens);
  if (existing) return existing.dispose;

  const engine = (options.engine ?? engineOf(knex)).slice(0, 32);
  const stats: KnexInstrumentationStats = { recorded: 0, handedOff: 0, untracked: 0, abandoned: 0 };
  const inFlight = new Map<string, InFlight>();
  /** Identifies this instrumentation's entries in the SQLOrbit pending bound. */
  const owner = {};
  let disposed = false;

  const onQuery = (data: unknown): void => {
    if (disposed || !lens.enabled) return;
    try {
      const uid = uidOf(data);
      const { sql, bindings } = (data ?? {}) as QueryEventData;
      if (uid === undefined || typeof sql !== 'string') {
        stats.untracked++;
        return;
      }
      // An instance cloned with withUserParams() copies these listeners: the same query arrives twice.
      if (inFlight.has(uid)) return;
      const context = lens.context.current();
      if (!lens.wantsTiming(context)) {
        // Early sampling (M3): nothing about this query can be recorded. No entry, no hand-off offer; its completion finds no entry.
        // A driver adapter attached as well (pg, mysql2) gets no offer, records the query itself and counts it as sampled out too.
        lens.store.counters.sampledOut++;
        return;
      }
      if (inFlight.size >= MAX_IN_FLIGHT) {
        const oldest = inFlight.values().next().value;
        if (oldest !== undefined) {
          oldest.release();
          lens.pending.done(oldest);
        }
        stats.abandoned++;
      }
      const entry = new InFlight(owner, inFlight, uid, performance.now(), Date.now(), context, lens.handoff.offer(bindings, sql));
      // May release the oldest entry of any adapter first (maxPendingQueries); counted by SQLOrbit as pendingEvicted.
      lens.pending.admit(entry);
      inFlight.set(uid, entry);
    } catch {
      // never affect the query
    }
  };

  const complete = (data: unknown, error: unknown): void => {
    if (disposed) return;
    try {
      const uid = uidOf(data);
      const entry = uid === undefined ? undefined : inFlight.get(uid);
      if (!entry) return;
      inFlight.delete(uid!);
      lens.pending.done(entry);
      if (entry.handedOff) {
        stats.handedOff++;
        return;
      }
      const { sql, bindings } = data as QueryEventData;
      if (typeof sql !== 'string') return;
      lens.record({
        sql,
        parameters: bindings,
        durationMs: performance.now() - entry.start,
        startedAt: entry.startedAt,
        error,
        engine,
        source: 'knex',
        context: entry.context ?? null,
      });
      stats.recorded++;
    } catch {
      // never affect the query
    }
  };

  const onResponse = (_response: unknown, data: unknown): void => complete(data, undefined);
  const onError = (error: unknown, data: unknown): void => complete(data, error ?? new Error('query failed'));

  knex.on('query', onQuery);
  knex.on('query-response', onResponse);
  knex.on('query-error', onError);

  let unregister = (): void => undefined;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unregister();
    knex.removeListener('query', onQuery);
    knex.removeListener('query-response', onResponse);
    knex.removeListener('query-error', onError);
    lens.pending.forget(owner);
    inFlight.clear();
    instrumented.get(knex)?.delete(lens);
  };
  if (!perLens) {
    perLens = new Map();
    instrumented.set(knex, perLens);
  }
  perLens.set(lens, { dispose, stats });
  unregister = lens.onClose(dispose);
  return dispose;
}

/** Counters of an active instrumentation, or undefined when `knex` is not instrumented for `lens`. */
export function knexInstrumentationStats(knex: KnexLike, lens: SQLOrbit): KnexInstrumentationStats | undefined {
  const entry = instrumented.get(knex)?.get(lens);
  return entry ? { ...entry.stats } : undefined;
}

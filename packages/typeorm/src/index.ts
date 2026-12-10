import { performance } from 'node:perf_hooks';
import type { SQLOrbit, RequestContext } from '@sqlorbit/core';
import { EventSubscriber, type DataSource, type EntitySubscriberInterface } from 'typeorm';

/**
 * TypeORM instrumentation.
 *
 * Mechanism: TypeORM's public subscriber hooks `beforeQuery` and `afterQuery`
 * (EntitySubscriberInterface, TypeORM >= 0.3.18). Both fire from
 * `QueryRunner.query()` for every SQL statement, including those issued by
 * repositories, the query builder, transactions and migrations.
 *
 * Verified against typeorm@1.1.2 (MysqlQueryRunner, also used for "mariadb"):
 *  - `beforeQuery` runs after a connection was acquired, in the caller's async
 *    context. The request context is captured here.
 *  - `afterQuery` receives `executionTime` only on success (measured with
 *    Date.now(), millisecond resolution); on failure it is undefined.
 *    SQLOrbit therefore measures its own duration with performance.now()
 *    between the two hooks, pairing them per QueryRunner by SQL text and
 *    parameters reference (TypeOrmInstrumentation.afterQuery). A completion
 *    whose start cannot be identified gets no request.
 *  - A `beforeQuery` can be followed by no `afterQuery` at all: when another
 *    subscriber's `beforeQuery` rejects (both versions), and on failures of
 *    better-sqlite3 in typeorm@0.3.31. Nothing tells such a start apart from a
 *    query that is still running.
 *  - A subscriber that throws synchronously inside a successful `afterQuery`
 *    is not supported and not detected (LIMITATIONS.md). What follows depends
 *    on the TypeORM version:
 *     - typeorm@1.1.2: the runner's own try/catch dispatches the execution
 *       again as a failure, so it gets two `afterQuery` calls. Observed with
 *       MariaDB 11.4.13 and mysql2 3.24.6, sql.js and better-sqlite3;
 *       PostgreSQL by source. The second completion is paired like any other.
 *     - typeorm@0.3.31 with MariaDB 11.4.13 and mysql2 3.24.6: no second
 *       `afterQuery`. The runner dispatches it from mysql2's result callback,
 *       outside its try/catch; the exception escaped from that callback and
 *       terminated the test process under default Node.js settings.
 *  - `QueryRunner.stream()` does not fire either hook: streamed queries are
 *    not captured.
 *
 * No TypeORM code is patched. The subscriber is registered either through the
 * documented `subscribers` DataSource option or by appending to the public
 * `dataSource.subscribers` array after initialization.
 */

/** Structural subset of TypeORM's BeforeQueryEvent / AfterQueryEvent (not exported from the package root). */
interface QueryEventLike {
  query: string;
  parameters?: unknown;
  queryRunner?: object;
  dataSource?: { options?: { type?: string }; subscribers?: unknown };
  connection?: { options?: { type?: string }; subscribers?: unknown };
}

interface AfterQueryEventLike extends QueryEventLike {
  success: boolean;
  executionTime?: number;
  error?: unknown;
}

interface Pending {
  query: string;
  parameters: unknown;
  start: number;
  startedAt: number;
  context: RequestContext | undefined;
  /** An ambiguous completion may have taken this entry's place: its start time is not known. */
  startUnknown?: true;
  /** That ambiguity involved more than one request: its request is not known. */
  requestUnknown?: true;
}

export interface TypeOrmInstrumentationOptions {
  /** Engine label. Default: the DataSource `type`; core recognizes its SQLite-family aliases. Explicit overrides win. */
  engine?: string;
  /** Upper bound of in-flight queries tracked per QueryRunner. Default: 1000. */
  maxPendingPerRunner?: number;
}

const NO_RUNNER = {};

/**
 * Executions in flight on one runner. Only numbers and weak keys: no SQL text, parameter value, request or runner is
 * kept alive. An execution stays counted until its afterQuery arrives, also after its pending entry was evicted or
 * released, so a completion SQLOrbit holds no start for is never paired with another execution's start.
 */
interface Flight {
  /** Executions whose parameters were not an object (TypeORM passes undefined when a query has none). */
  bare: number;
  /** Executions whose parameters were an object: in total, and per parameters reference. */
  objects: number;
  readonly byParameters: WeakMap<object, number>;
}

/**
 * The executions in flight of a lineage: the attachments of one SQLOrbit to one DataSource that replace each other,
 * or one subscriber class. Each attachment also counts the executions it saw start itself; the difference is what it
 * inherited from an attachment that was detached while they ran.
 */
interface Lineage {
  /**
   * The DataSource `subscribers` list it counts for. TypeORM's `initialize()` replaces that list and, with the
   * connection, the query runners: nothing counted for an earlier list can complete on a runner of a later one.
   */
  readonly subscribers?: unknown;
  readonly runners: WeakMap<object, Flight>;
  /** Executions counted in `runners`, over all runners. Zero when no counted execution is in flight. */
  inFlight: number;
  /** Removes a detached attachment that is still counting its executions in flight (see instrumentDataSource). */
  drain?: () => void;
}

/** Where a completing execution can be among the executions in flight on its runner. */
type Pool = 'bare' | 'objects' | { readonly key: object };

const newLineage = (subscribers?: unknown): Lineage => ({ subscribers, runners: new WeakMap(), inFlight: 0 });

const lineageOf = new WeakMap<TypeOrmInstrumentation, Lineage>();

/** Switches a runtime attachment's instrumentation to counting only (see TypeOrmInstrumentation.drain). */
const drainOf = new WeakMap<TypeOrmInstrumentation, (onQuiescent: () => void) => void>();

const isObject = (value: unknown): value is object => (typeof value === 'object' && value !== null) || typeof value === 'function';

function flightOf(runners: WeakMap<object, Flight>, runner: object): Flight {
  let flight = runners.get(runner);
  if (!flight) runners.set(runner, (flight = { bare: 0, objects: 0, byParameters: new WeakMap() }));
  return flight;
}

function countStart(flight: Flight, parameters: unknown): void {
  if (!isObject(parameters)) {
    flight.bare++;
    return;
  }
  flight.objects++;
  flight.byParameters.set(parameters, (flight.byParameters.get(parameters) ?? 0) + 1);
}

/**
 * The completion's pool: the executions with its parameters reference; or, without parameters, all without; or, for a
 * driver that rebinds its parameters, all with parameters. Undefined when no counted execution can be the one.
 */
function poolOf(flight: Flight | undefined, parameters: unknown, rebinding: boolean): Pool | undefined {
  if (!flight) return undefined;
  if (!isObject(parameters)) return flight.bare > 0 ? 'bare' : undefined;
  // A rebinding driver's completion carries either a new array or, when it fails before rebinding, the original one:
  // its reference identifies nothing, so it is never matched by reference.
  if (rebinding) return flight.objects > 0 ? 'objects' : undefined;
  return (flight.byParameters.get(parameters) ?? 0) > 0 ? { key: parameters } : undefined;
}

function sizeOf(flight: Flight | undefined, pool: Pool): number {
  if (!flight) return 0;
  return pool === 'bare' ? flight.bare : pool === 'objects' ? flight.objects : (flight.byParameters.get(pool.key) ?? 0);
}

function inPool(p: Pending, pool: Pool): boolean {
  return pool === 'bare' ? !isObject(p.parameters) : pool === 'objects' ? isObject(p.parameters) : p.parameters === pool.key;
}

/** Counts out one completed execution of `pool` (`start`: its pending entry, when known). False when none was counted. */
function countCompletion(flight: Flight | undefined, pool: Pool, start?: Pending): boolean {
  if (!flight || sizeOf(flight, pool) === 0) return false;
  if (pool === 'bare') {
    flight.bare--;
    return true;
  }
  const counted = flight.objects > 0;
  flight.objects = Math.max(0, flight.objects - 1);
  // A rebound array is in no count: count out the start it was paired with, if any.
  const key = pool === 'objects' ? (start && isObject(start.parameters) ? start.parameters : undefined) : pool.key;
  if (key) {
    const n = (flight.byParameters.get(key) ?? 0) - 1;
    if (n > 0) flight.byParameters.set(key, n);
    else flight.byParameters.delete(key);
  }
  return counted;
}

/**
 * TypeORM drivers that may pass `afterQuery` a new parameters array instead of the one `beforeQuery` received
 * (sql.js in TypeORM 0.3.31 and 1.1.2: `parameters = parameters.map(...)` after `prepare()`; a failing `prepare()`
 * reports the original array, a success or a later failure the new one). For these drivers a completion is identified
 * by runner and SQL text only. Every other driver of those versions passes one reference to both hooks.
 */
const REBINDING_DRIVERS: ReadonlySet<unknown> = new Set(['sqljs']);

export class TypeOrmInstrumentation {
  private pending: WeakMap<object, Pending[]> | undefined = new WeakMap();
  /** Executions this instrumentation saw start and has not seen complete, including those whose pending entry was released. */
  private readonly own = new WeakMap<object, Flight>();
  /** `counting`: detached while executions were in flight; it only counts starts and completions and holds no query data. */
  private state: 'live' | 'counting' | 'disposed' = 'live';
  private onQuiescent?: () => void;
  private readonly unregisterClose?: () => void;
  private readonly maxPending: number;
  /** Completions of queries this instrumentation's lineage never saw start (recorded without a request). */
  unpaired = 0;
  /** Pending entries discarded because a runner exceeded maxPendingPerRunner. */
  dropped = 0;
  /**
   * Completions not recorded because they may belong to an execution that started before this attachment, under one
   * that was detached while it ran. At most one per such execution.
   */
  discarded = 0;
  /**
   * Completions recorded with TypeORM's executionTime because their start cannot be identified: several starts
   * match, or one whose pending entry was released (evicted, or set aside by an earlier ambiguous completion) may be
   * the one. They have a request only when every start they can be belongs to that request.
   */
  ambiguous = 0;

  constructor(
    private readonly lens: SQLOrbit,
    private readonly options: TypeOrmInstrumentationOptions = {},
  ) {
    this.maxPending = options.maxPendingPerRunner ?? 1000;
    lineageOf.set(this, newLineage());
    drainOf.set(this, (onQuiescent) => this.drain(onQuiescent));
    this.unregisterClose = lens.onClose(() => this.dispose());
  }

  /** Stops this instrumentation and releases all of its in-flight query data. */
  dispose(): void {
    if (this.state === 'disposed') return;
    this.state = 'disposed';
    this.pending = undefined;
    this.onQuiescent = undefined;
    this.unregisterClose?.();
  }

  /**
   * Releases all in-flight query data and stops recording, but keeps counting the lineage's starts and completions
   * until none is in flight, then calls `onQuiescent` (deferred, so the caller can unregister the subscriber outside
   * TypeORM's broadcast loop). A later attachment of the lineage then knows exactly which completions are not its own.
   */
  private drain(onQuiescent: () => void): void {
    if (this.state !== 'live') return;
    this.state = 'counting';
    this.pending = undefined;
    this.onQuiescent = onQuiescent;
  }

  beforeQuery(event: QueryEventLike): void {
    if (this.state === 'disposed' || !this.lens.enabled) return;
    try {
      const runner = event.queryRunner ?? NO_RUNNER;
      const lineage = lineageOf.get(this)!;
      countStart(flightOf(lineage.runners, runner), event.parameters);
      lineage.inFlight++;
      const pending = this.pending;
      if (!pending) return;
      countStart(flightOf(this.own, runner), event.parameters);
      let list = pending.get(runner);
      if (!list) pending.set(runner, (list = []));
      if (list.length >= this.maxPending) {
        // The evicted query still runs and stays counted: its completion is recorded without a request, never paired.
        list.shift();
        this.dropped++;
      }
      list.push({
        query: event.query,
        parameters: event.parameters,
        start: performance.now(),
        startedAt: Date.now(),
        context: this.lens.context.current(),
      });
    } catch {
      // Instrumentation must never break a query.
    }
  }

  afterQuery(event: AfterQueryEventLike): void {
    if (this.state === 'disposed' || !this.lens.enabled) return;
    try {
      const end = performance.now();
      const runner = event.queryRunner ?? NO_RUNNER;
      const lineage = lineageOf.get(this)!;
      const flight = lineage.runners.get(runner);
      const parameters = event.parameters;
      // The hooks carry no identity beyond the runner, the SQL text and the parameters reference.
      const pool = poolOf(flight, parameters, REBINDING_DRIVERS.has(this.driverType(event)));
      const countOut = (start?: Pending) => {
        if (pool && countCompletion(flight, pool, start)) lineage.inFlight = Math.max(0, lineage.inFlight - 1);
      };
      const pending = this.pending;
      if (!pending) {
        // Counting only, after a detach: nothing is recorded.
        countOut();
        const onQuiescent = this.onQuiescent;
        if (lineage.inFlight === 0 && onQuiescent) {
          queueMicrotask(() => {
            if (this.state === 'counting' && lineage.inFlight === 0) onQuiescent();
          });
        }
        return;
      }
      const list = pending.get(runner) ?? [];
      const known = pool ? list.filter((p) => inPool(p, pool)) : [];
      const candidates = known.filter((p) => p.query === event.query);
      const total = pool ? sizeOf(flight, pool) : 0;
      const mine = pool ? Math.min(total, sizeOf(this.own.get(runner), pool)) : 0;
      // In flight in this pool without a pending entry: started under an earlier attachment, or released here.
      const inherited = total - mine;
      const released = Math.max(0, mine - known.length);
      const remove = (p: Pending) => list.splice(list.indexOf(p), 1);

      if (inherited > 0) {
        // It may be an execution that started under an earlier attachment: not recorded, and that execution is
        // counted out, so each one costs at most one completion. The matching starts can no longer be told apart
        // from it: their data is released and they stay counted here, so their completions get no request.
        countOut();
        for (const p of candidates) remove(p);
        this.discarded++;
        return;
      }

      let durationMs: number;
      let startedAt: number;
      let context: RequestContext | null;
      if (released > 0) {
        // It may be one whose pending entry was released: recorded, without a start or request. The matching starts
        // can no longer be told apart from it, so their data is released too.
        countOut();
        if (pool) countCompletion(this.own.get(runner), pool);
        for (const p of candidates) remove(p);
        this.ambiguous++;
        durationMs = typeof event.executionTime === 'number' ? event.executionTime : 0;
        startedAt = Date.now() - durationMs;
        context = null;
      } else if (candidates.length === 0) {
        // Started before this lineage existed, or outside it.
        this.unpaired++;
        durationMs = typeof event.executionTime === 'number' ? event.executionTime : 0;
        startedAt = Date.now() - durationMs;
        context = null;
      } else {
        const first = candidates[0]!;
        remove(first);
        countOut(first);
        countCompletion(this.own.get(runner), pool!, first);
        if (candidates.length === 1 && !first.startUnknown && !first.requestUnknown) {
          durationMs = end - first.start;
          startedAt = first.startedAt;
          context = first.context ?? null;
        } else {
          // Several starts match and nothing tells which one completed. TypeORM's executionTime belongs to this
          // execution; without it (failures), the time since the latest matching start is a lower bound.
          this.ambiguous++;
          const oneRequest = candidates.every((p) => !p.requestUnknown && p.context === first.context);
          for (const p of candidates.slice(1)) {
            p.startUnknown = true;
            if (!oneRequest) {
              p.requestUnknown = true;
              // Its request can never be given any more: do not keep a reference to it.
              p.context = undefined;
            }
          }
          durationMs = typeof event.executionTime === 'number' ? event.executionTime : end - Math.max(...candidates.map((p) => p.start));
          startedAt = Date.now() - durationMs;
          context = oneRequest ? (first.context ?? null) : null;
        }
      }
      this.lens.record({
        sql: event.query,
        parameters: event.parameters,
        durationMs,
        startedAt,
        error: event.success ? undefined : (event.error ?? new Error('query failed')),
        engine: this.options.engine ?? this.driverType(event) ?? 'unknown',
        source: 'typeorm',
        // Only a start that this completion provably belongs to, or several of one request, gives a request.
        context,
      });
    } catch {
      // Instrumentation must never break a query.
    }
  }

  private driverType(event: QueryEventLike): string | undefined {
    return event.dataSource?.options?.type ?? event.connection?.options?.type;
  }
}

/**
 * Returns a subscriber class for the DataSource `subscribers` option:
 *
 * ```ts
 * new DataSource({ ..., subscribers: [createSQLOrbitSubscriber(sqlOrbit)] })
 * ```
 *
 * When SQLOrbit is disabled the class has no hooks, so TypeORM skips it entirely.
 *
 * The class is registered with TypeORM's `@EventSubscriber()` decorator:
 * TypeORM silently ignores classes in the `subscribers` option that are not
 * registered in its metadata storage (verified in typeorm@1.1.2,
 * ConnectionMetadataBuilder.buildSubscribers -> filterSubscribers). The
 * registration has no effect on DataSources that do not list the class.
 */
export function createSQLOrbitSubscriber(
  lens: SQLOrbit,
  options?: TypeOrmInstrumentationOptions,
): new () => EntitySubscriberInterface {
  // One class per SQLOrbit and options: every class is registered in TypeORM's global
  // metadata storage for the lifetime of the process.
  // Undefined selects the DataSource type; an explicit empty label selects generic normalization.
  const key = JSON.stringify([options?.engine ?? null, options?.maxPendingPerRunner ?? null]);
  let byOptions = subscriberClasses.get(lens);
  const cached = byOptions?.get(key);
  if (cached) return cached;
  const Subscriber = lens.enabled ? enabledSubscriber(lens, options) : disabledSubscriber();
  EventSubscriber()(Subscriber);
  if (!byOptions) subscriberClasses.set(lens, (byOptions = new Map()));
  byOptions.set(key, Subscriber);
  return Subscriber;
}

type SubscriberClass = new () => EntitySubscriberInterface;

const subscriberClasses = new WeakMap<SQLOrbit, Map<string, SubscriberClass>>();

/** Marks a subscriber instance with the SQLOrbit it reports to. */
const LENS = Symbol('sqlorbit.lens');

function disabledSubscriber(): SubscriberClass {
  return class SQLOrbitDisabledSubscriber implements EntitySubscriberInterface {};
}

function enabledSubscriber(lens: SQLOrbit, options?: TypeOrmInstrumentationOptions): SubscriberClass & { instrumentation: TypeOrmInstrumentation } {
  const instrumentation = new TypeOrmInstrumentation(lens, options);
  return class SQLOrbitSubscriber implements EntitySubscriberInterface {
    static readonly instrumentation = instrumentation;
    readonly [LENS] = lens;
    beforeQuery(event: QueryEventLike): void {
      if (isFirstFor(this, lens, event)) instrumentation.beforeQuery(event);
    }
    afterQuery(event: AfterQueryEventLike): void {
      if (isFirstFor(this, lens, event)) instrumentation.afterQuery(event);
    }
  };
}

/**
 * Runtime subscribers that were removed but may still be in the `subscribers` array until the current dispatch has
 * ended (see instrumentDataSource). They do nothing and count as absent.
 */
const retired = new WeakSet<object>();

const reportsTo = (s: unknown, lens: SQLOrbit): boolean =>
  (s as { [LENS]?: SQLOrbit } | null)?.[LENS] === lens && !retired.has(s as object);

function hasSubscriberFor(subscribers: unknown, lens: SQLOrbit): boolean {
  return Array.isArray(subscribers) && subscribers.some((s) => reportsTo(s, lens));
}

/**
 * True when `self` is the first subscriber of the event's DataSource that
 * reports to `lens`. SQLOrbit may be registered twice on one DataSource
 * (the `subscribers` option plus instrumentDataSource(), or the class listed
 * twice); each query must still be recorded once. Other DataSources and other
 * SQLOrbit instances are unaffected.
 */
function isFirstFor(self: object, lens: SQLOrbit, event: QueryEventLike): boolean {
  try {
    if (retired.has(self)) return false;
    const subscribers = (event.dataSource ?? event.connection)?.subscribers;
    if (!Array.isArray(subscribers)) return true;
    for (const s of subscribers) if (reportsTo(s, lens)) return s === self;
    return true;
  } catch {
    return true;
  }
}

interface Attachment {
  /** The `subscribers` array it was added to: TypeORM's `initialize()` replaces it. */
  readonly subscribers: unknown;
  readonly dispose: () => void;
  readonly remove: () => void;
}

/** Per DataSource, the SQLOrbit instances attached to it. */
const instrumented = new WeakMap<DataSource, Map<SQLOrbit, Attachment>>();

/** Per DataSource and SQLOrbit, the in-flight counts shared by successive runtime attachments. */
const sharedLineages = new WeakMap<DataSource, WeakMap<SQLOrbit, Lineage>>();

function sharedLineage(dataSource: DataSource, lens: SQLOrbit): Lineage {
  let byLens = sharedLineages.get(dataSource);
  if (!byLens) sharedLineages.set(dataSource, (byLens = new WeakMap()));
  let lineage = byLens.get(lens);
  if (lineage && lineage.subscribers !== dataSource.subscribers) {
    // The DataSource was initialized again: its earlier executions ran on runners that no longer exist, and a detached
    // subscriber still counting them (one without afterQuery, say) is obsolete. Removing it ends its registrations.
    lineage.drain?.();
    lineage = undefined;
  }
  if (!lineage) byLens.set(lens, (lineage = newLineage(dataSource.subscribers)));
  return lineage;
}

/**
 * Attaches SQLOrbit to an already initialized DataSource (e.g. one created by
 * @nestjs/typeorm). Returns a function that detaches it. Idempotent, also when
 * the DataSource already lists `createSQLOrbitSubscriber(lens)` in its
 * `subscribers` option: then nothing is added and the returned function does
 * nothing.
 * The first registration's options remain effective. A repeated call does not update its engine override.
 * Dispose an attachment before registering different options; configure an options subscriber when creating it.
 *
 * Must be called after `dataSource.initialize()`: initialization replaces the
 * `subscribers` array, which would silently drop a subscriber added earlier.
 * Attach before the DataSource runs queries: a query already running when the
 * first attachment is made cannot be told apart from a later one (LIMITATIONS.md).
 *
 * Detaching stops recording and releases all pending query data at once. If
 * queries it saw start are still running, its subscriber stays registered,
 * holding counts only, until they have completed, and then removes itself; a
 * new attachment takes over from it. `sqlOrbit.close()` removes it at once.
 * So does initializing the DataSource again (`destroy()`, then `initialize()`):
 * that replaces the subscribers list, and the next instrumentDataSource() call
 * attaches anew.
 *
 * A removed subscriber does nothing from that moment, and it leaves the
 * `subscribers` array in a microtask: TypeORM dispatches every event by
 * iterating that array, and removing an element during a dispatch would make
 * TypeORM skip the subscriber after it.
 */
export function instrumentDataSource(dataSource: DataSource, lens: SQLOrbit, options?: TypeOrmInstrumentationOptions): () => void {
  if (!lens.enabled) return () => undefined;
  let attached = instrumented.get(dataSource);
  const existing = attached?.get(lens);
  if (existing) {
    if (existing.subscribers === dataSource.subscribers) return existing.dispose;
    // Initialized again since: TypeORM no longer dispatches to that attachment. Release it and attach anew.
    existing.remove();
  }
  if (!dataSource.isInitialized) {
    throw new Error(
      'SQLOrbit: instrumentDataSource() was called before dataSource.initialize(). TypeORM replaces the subscribers list ' +
        'during initialization, so call it afterwards, or pass createSQLOrbitSubscriber(sqlOrbit) in the DataSource "subscribers" option.',
    );
  }
  const lineage = sharedLineage(dataSource, lens);
  // An earlier attachment still counting the queries that ran when it was detached: this one continues its counts.
  lineage.drain?.();
  if (hasSubscriberFor(dataSource.subscribers, lens)) return () => undefined;
  // A runtime attachment owns its queue so disposing it does not drop another data source's pending queries.
  const Subscriber = enabledSubscriber(lens, options);
  // Successive attachments share the in-flight counts, so a replacement knows which completions it holds no start for.
  lineageOf.set(Subscriber.instrumentation, lineage);
  const subscriber = new Subscriber();
  const list = dataSource.subscribers as EntitySubscriberInterface[];
  list.push(subscriber);
  let unregister = (): void => undefined;
  let state: 'attached' | 'counting' | 'removed' = 'attached';
  const remove = () => {
    if (state === 'removed') return;
    state = 'removed';
    retired.add(subscriber);
    Subscriber.instrumentation.dispose();
    unregister();
    if (lineage.drain === remove) lineage.drain = undefined;
    const byLens = instrumented.get(dataSource);
    if (byLens?.get(lens)?.dispose === dispose) byLens.delete(lens);
    // It may be called from within a TypeORM dispatch, which iterates this array: splicing now would make TypeORM
    // skip the next subscriber. The subscriber is inert already; it leaves the array once the dispatch has ended.
    queueMicrotask(() => {
      const i = list.indexOf(subscriber);
      if (i !== -1) list.splice(i, 1);
    });
  };
  const dispose = () => {
    // Releases only this attachment's resources: a stale disposer leaves a later attachment registered.
    if (state !== 'attached') return;
    const byLens = instrumented.get(dataSource);
    if (byLens?.get(lens)?.dispose === dispose) byLens.delete(lens);
    if (lineage.inFlight === 0) {
      remove();
      return;
    }
    // Queries it saw start are still running. TypeORM delivers their completions only to registered subscribers,
    // so it stays registered, counting without recording or holding query data, until none is in flight.
    state = 'counting';
    lineage.drain = remove;
    drainOf.get(Subscriber.instrumentation)!(() => {
      if (lineage.inFlight === 0) remove();
    });
  };
  if (!attached) instrumented.set(dataSource, (attached = new Map()));
  attached.set(lens, { subscribers: list, dispose, remove });
  // sqlOrbit.close() removes the subscriber, as it removes every other instrumentation (G1-08), also while it counts.
  unregister = lens.onClose(remove);
  return dispose;
}

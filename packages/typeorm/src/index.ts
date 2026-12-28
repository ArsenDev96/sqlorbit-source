import { performance } from 'node:perf_hooks';
import { SQLOrbitConfigError, pairingKey, type PendingSlot, type SQLOrbit, type RequestContext } from '@sqlorbit/core';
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

/**
 * How a start is compared by text: the text's pairing key (core pairingKey) and its length. A query that is not a string (malformed input)
 * gets -1 for both. Two numbers, not an object: computed for every start and every completion (M5.1).
 */
const textKeyOf = (query: unknown): number => (typeof query === 'string' ? pairingKey(query) : -1);
/**
 * In place of a key: the text was not read, because recording was suspended (E3-03). Such a text can be any of its length, so it is never
 * told apart from another of the same length and pool, and a key that was read never pairs with it for certain. No key is negative.
 */
const UNREAD = -2;
const textLengthOf = (query: unknown): number => (typeof query === 'string' ? query.length : -1);

/**
 * One start waiting for its completion. It holds no SQL text and no parameter values (M2, PRD-09): a seeded hash and the
 * length of the text, and a number standing for its parameters object (see parameterIdOf), enough to pair by text and by parameters
 * reference as before. A start
 * whose query never completes therefore keeps neither reachable. It is also a slot of the SQLOrbit instance's
 * {@link SQLOrbit.pending} bound; when that releases it, the start is handled like one evicted by maxPendingPerRunner.
 */
class Pending implements PendingSlot {
  /** An ambiguous completion may have taken this entry's place: its start time is not known. */
  startUnknown?: true;
  /** That ambiguity involved more than one request: its request is not known. */
  requestUnknown?: true;

  constructor(
    readonly owner: object,
    private readonly list: Pending[],
    /** The text's pairing key (core pairingKey), or UNREAD, and its length. An ambiguous completion can set the key to UNREAD. */
    public key: number,
    readonly length: number,
    /**
     * The parameters object's number (see parameterIdOf); 0 when the parameters were not an object; -1 for an object of a driver that rebinds
     * its parameters, whose reference identifies nothing (REBINDING_DRIVERS).
     */
    readonly paramsId: number,
    readonly start: number,
    readonly startedAt: number,
    public context: RequestContext | undefined,
  ) {}

  /** Whether the start's parameters were an object (TypeORM passes undefined when a query has none). */
  get objectParams(): boolean {
    return this.paramsId !== 0;
  }

  /** Called by the SQLOrbit instance's pending bound: the start is released, its query stays counted in flight. */
  release(): void {
    const i = this.list.indexOf(this);
    if (i !== -1) this.list.splice(i, 1);
  }
}

export interface TypeOrmInstrumentationOptions {
  /** Engine label. Default: the DataSource `type`; core recognizes its SQLite-family aliases. Explicit overrides win. */
  engine?: string;
  /**
   * Upper bound of in-flight queries tracked per QueryRunner: an integer from 1 to 100 000. Default: 1000. When a runner holds that many
   * queries that have not finished, the oldest is released and counted in `dropped`. Anything else, null included, throws
   * SQLOrbitConfigError. A tracked query holds a seeded hash and the length of its SQL text, a number standing for its parameters object, its start times and its
   * request (M2: no SQL text or parameter values). Across all runners, DataSources and adapters, the SQLOrbit option `maxPendingQueries`
   * (default 10 000) also applies: past it the oldest entry anywhere is released and counted in the SQLOrbit counter `pendingEvicted`.
   * Both are counts of entries, not memory budgets.
   */
  maxPendingPerRunner?: number;
}

/**
 * Accepted range of {@link TypeOrmInstrumentationOptions.maxPendingPerRunner}. The maximum is 100 000 (M1.1; 1 000 000 in M1): evicting or
 * pairing scans the runner's list, so a larger bound would cost more per query without a known use. Until M2 a tracked query also held its
 * raw SQL and parameters; since M2 it holds a seeded hash of the text and a number standing for the parameters object instead.
 */
const MAX_PENDING_PER_RUNNER = { default: 1000, min: 1, max: 100_000 } as const;

/**
 * The validated maxPendingPerRunner (PRD-08). NaN, Infinity, 0, a negative, fractional or non-number value would turn the bound off or into
 * something else (a list that never drops, or never tracks), so each throws, whether or not the SQLOrbit instance is enabled, as the other
 * adapters do for their options.
 */
function maxPendingOf(options: TypeOrmInstrumentationOptions | undefined): number {
  const value: unknown = options?.maxPendingPerRunner;
  if (value === undefined) return MAX_PENDING_PER_RUNNER.default;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MAX_PENDING_PER_RUNNER.min || value > MAX_PENDING_PER_RUNNER.max) {
    const got = typeof value === 'number' ? String(value) : value === null ? 'null' : `a ${typeof value}`;
    throw new SQLOrbitConfigError(`maxPendingPerRunner must be an integer from ${MAX_PENDING_PER_RUNNER.min} to ${MAX_PENDING_PER_RUNNER.max} (got ${got})`);
  }
  return value;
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
  /**
   * Per parameters reference, by its number (parameterIdOf): numbers only, so this holds no parameters object. Until M5.1 a WeakMap keyed
   * by the object, allocated per flight and written per execution: TypeORM creates a query runner for most repository calls, so that was
   * a WeakMap per query, the adapter's largest cost under the production profile (M5 report §4.3). Now the first number in flight is kept
   * in two fields (`id1`, `n1`), which covers a runner running one query at a time; `more` holds any other number, created only when
   * two parameters references are in flight on one runner at once, and an entry is deleted when its count returns to zero. Numbers of
   * executions that never complete stay until `more` is over its bound (boundNumbers), so at most that many per runner. Not kept for a
   * rebinding driver (idOf gives -1).
   */
  id1: number;
  n1: number;
  more: Map<number, number> | undefined;
  /**
   * Executions in flight whose number was forgotten (boundNumbers): still counted, no longer by number. Every forgotten number is at most
   * `forgottenId`, so the completion of a number up to it may be one of them, and that of a later number cannot.
   */
  forgotten: number;
  forgottenId: number;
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

/** Where a completing execution can be among the executions in flight on its runner: by kind, or by the number of its parameters reference. */
type Pool = 'bare' | 'objects' | number;

/**
 * A number per parameters object seen by a live start (M2): pending entries hold the number, never the object. The map
 * is weak, so it keeps no parameters alive; a number is compared once per completion instead of dereferencing a weak
 * reference per pending entry.
 */
const parameterIds = new WeakMap<object, number>();
let nextParameterId = 1;

function parameterIdOf(parameters: unknown): number {
  if (!isObject(parameters)) return 0;
  let id = parameterIds.get(parameters);
  if (id === undefined) {
    id = nextParameterId++;
    parameterIds.set(parameters, id);
  }
  return id;
}

/** The number a start or completion is counted under: 0 without a parameters object, -1 for a rebinding driver's, else parameterIdOf. */
const idOf = (parameters: unknown, rebinding: boolean): number => (!isObject(parameters) ? 0 : rebinding ? -1 : parameterIdOf(parameters));

const newLineage = (subscribers?: unknown): Lineage => ({ subscribers, runners: new WeakMap(), inFlight: 0 });

const lineageOf = new WeakMap<TypeOrmInstrumentation, Lineage>();

/** Switches a runtime attachment's instrumentation to counting only (see TypeOrmInstrumentation.drain). */
const drainOf = new WeakMap<TypeOrmInstrumentation, (onQuiescent: () => void) => void>();

const isObject = (value: unknown): value is object => (typeof value === 'object' && value !== null) || typeof value === 'function';

function flightOf(runners: WeakMap<object, Flight>, runner: object): Flight {
  let flight = runners.get(runner);
  if (!flight) runners.set(runner, (flight = newFlight()));
  return flight;
}

const newFlight = (): Flight => ({ bare: 0, objects: 0, id1: 0, n1: 0, more: undefined, forgotten: 0, forgottenId: 0 });

/** Executions in flight under parameters number `id` (> 0). A number is counted in one place only: the fields or `more`. */
const countOf = (flight: Flight, id: number): number => (flight.n1 > 0 && flight.id1 === id ? flight.n1 : (flight.more?.get(id) ?? 0));

/** Executions in flight that a completion under number `id` may be, although their own number was forgotten. */
const forgottenOf = (flight: Flight, id: number): number => (id <= flight.forgottenId ? flight.forgotten : 0);

/** The least number of parameters references kept per runner (see boundNumbers), whatever maxPendingPerRunner is. */
const MIN_NUMBERS_PER_RUNNER = 1000;

/** Moves the executions counted under `id` to `forgotten`: they stay in flight, but can no longer be told apart by number. */
function forget(flight: Flight, id: number, forgottenId: number): void {
  const n = countOf(flight, id);
  if (n > 0) {
    if (flight.n1 > 0 && flight.id1 === id) flight.n1 = 0;
    else flight.more?.delete(id);
    flight.forgotten += n;
  }
  flight.forgottenId = forgottenId;
}

/**
 * Bounds the numbers kept for one runner (E3-02): past `max` in `more`, the one counted first is forgotten. Without this, executions whose
 * completion never arrives (a driver path without afterQuery) would leave a number each for as long as the runner lives. The bound is per
 * runner, not over all runners. The three flights of a runner forget the same number at once, so their counts keep adding up; a completion
 * that may be a forgotten execution is then handled like one whose pending entry was released: it never gets another start's request.
 */
function boundNumbers(max: number, flight: Flight, own?: Flight, skipped?: Flight): void {
  if (flight.more === undefined || flight.more.size <= max) return;
  const id = flight.more.keys().next().value as number;
  const forgottenId = Math.max(flight.forgottenId, id);
  forget(flight, id, forgottenId);
  if (own) forget(own, id, forgottenId);
  if (skipped) forget(skipped, id, forgottenId);
}

/** Counts one start under its number (idOf). */
function countStart(flight: Flight, id: number): void {
  if (id === 0) {
    flight.bare++;
    return;
  }
  flight.objects++;
  if (id < 0) return;
  if (flight.n1 > 0 && flight.id1 === id) flight.n1++;
  else if (flight.more?.has(id)) flight.more.set(id, flight.more.get(id)! + 1);
  else if (flight.n1 === 0) {
    flight.id1 = id;
    flight.n1 = 1;
  } else (flight.more ??= new Map()).set(id, 1);
}

/** Counts out one execution under parameters number `id` (> 0), when one is counted; a forgotten one when none is counted by that number. */
function countOutId(flight: Flight, id: number): void {
  if (flight.n1 > 0 && flight.id1 === id) {
    flight.n1--;
    return;
  }
  const n = flight.more?.get(id);
  if (n === undefined) {
    if (forgottenOf(flight, id) > 0) flight.forgotten--;
  } else if (n > 1) flight.more!.set(id, n - 1);
  else flight.more!.delete(id);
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
  // A reference no start was counted under has no number: no counted execution can be this one.
  const id = parameterIds.get(parameters);
  return id !== undefined && countOf(flight, id) + forgottenOf(flight, id) > 0 ? id : undefined;
}

function sizeOf(flight: Flight | undefined, pool: Pool): number {
  if (!flight) return 0;
  return pool === 'bare' ? flight.bare : pool === 'objects' ? flight.objects : countOf(flight, pool) + forgottenOf(flight, pool);
}

function inPool(p: Pending, pool: Pool): boolean {
  return pool === 'bare' ? !p.objectParams : pool === 'objects' ? p.objectParams : p.paramsId === pool;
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
  // Pool 'objects' only occurs for a rebinding driver, whose starts are not counted by reference (idOf gives -1).
  if (pool !== 'objects') countOutId(flight, pool);
  return counted;
}

/**
 * TypeORM drivers that may pass `afterQuery` a new parameters array instead of the one `beforeQuery` received
 * (sql.js in TypeORM 0.3.31 and 1.1.2: `parameters = parameters.map(...)` after `prepare()`; a failing `prepare()`
 * reports the original array, a success or a later failure the new one). For these drivers a completion is identified
 * by runner and SQL text only. Every other driver of those versions passes one reference to both hooks.
 */
const REBINDING_DRIVERS: ReadonlySet<unknown> = new Set(['sqljs']);

/**
 * What one instrumentation keeps per runner (M5.1): one WeakMap lookup per hook instead of one per structure. Its flights hold numbers
 * only; its list holds the pending entries, which hold no SQL text or parameter values. Released as a whole on drain and dispose.
 */
interface RunnerState {
  readonly lineage: Lineage;
  /** The lineage's flight for this runner (shared with the other attachments of the lineage). */
  readonly flight: Flight;
  /** Executions this instrumentation saw start and has not seen complete, including those whose pending entry was released. */
  readonly own: Flight;
  /**
   * Starts skipped by early sampling (M3), counted like `own` and kept apart from it: a completion is told to be one of them from these
   * counts, not from the async context it runs in, which a driver's result callback can lose.
   */
  readonly skipped: Flight;
  readonly list: Pending[];
}

export class TypeOrmInstrumentation {
  /** Per runner; undefined once drained or disposed, which releases every pending entry. */
  private states: WeakMap<object, RunnerState> | undefined = new WeakMap();
  /** `counting`: detached while executions were in flight; it only counts starts and completions and holds no query data. */
  private state: 'live' | 'counting' | 'disposed' = 'live';
  private onQuiescent?: () => void;
  private readonly unregisterClose?: () => void;
  private readonly maxPending: number;
  /** Parameters numbers kept per runner beyond the one kept inline (boundNumbers): never fewer than the pending entries it may hold. */
  private readonly maxNumbers: number;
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
    this.maxPending = maxPendingOf(options);
    this.maxNumbers = Math.max(this.maxPending, MIN_NUMBERS_PER_RUNNER);
    lineageOf.set(this, newLineage());
    drainOf.set(this, (onQuiescent) => this.drain(onQuiescent));
    this.unregisterClose = lens.onClose(() => this.dispose());
  }

  /** Stops this instrumentation and releases all of its in-flight query data. */
  dispose(): void {
    if (this.state === 'disposed') return;
    this.state = 'disposed';
    this.lens.pending.forget(this);
    this.states = undefined;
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
    this.lens.pending.forget(this);
    this.states = undefined;
    this.onQuiescent = onQuiescent;
  }

  /** The runner's state. The lineage is fixed before the first query (instrumentDataSource sets it right after construction). */
  private stateOf(states: WeakMap<object, RunnerState>, runner: object): RunnerState {
    let st = states.get(runner);
    if (!st) {
      const lineage = lineageOf.get(this)!;
      st = { lineage, flight: flightOf(lineage.runners, runner), own: newFlight(), skipped: newFlight(), list: [] };
      states.set(runner, st);
    }
    return st;
  }

  beforeQuery(event: QueryEventLike): void {
    if (this.state === 'disposed' || !this.lens.enabled) return;
    try {
      const runner = event.queryRunner ?? NO_RUNNER;
      const id = idOf(event.parameters, REBINDING_DRIVERS.has(this.driverType(event)));
      const states = this.states;
      if (!states) {
        // Counting only, after a detach.
        const lineage = lineageOf.get(this)!;
        const flight = flightOf(lineage.runners, runner);
        countStart(flight, id);
        boundNumbers(this.maxNumbers, flight);
        lineage.inFlight++;
        return;
      }
      const st = this.stateOf(states, runner);
      countStart(st.flight, id);
      st.lineage.inFlight++;
      const context = this.lens.context.current();
      if (!this.lens.wantsTiming(context)) {
        // Early sampling (M3): nothing about this query can be recorded (sampled-out request, alwaysCaptureSlowAndFailed off). Counted in
        // flight as skipped, so its completion is counted out and never paired with another start; no key is computed, no entry kept.
        countStart(st.skipped, id);
        boundNumbers(this.maxNumbers, st.flight, st.own, st.skipped);
        this.lens.store.counters.sampledOut++;
        return;
      }
      countStart(st.own, id);
      boundNumbers(this.maxNumbers, st.flight, st.own, st.skipped);
      const list = st.list;
      if (list.length >= this.maxPending) {
        // The evicted query still runs and stays counted: its completion is recorded without a request, never paired.
        const evicted = list.shift();
        if (evicted) this.lens.pending.done(evicted);
        this.dropped++;
      }
      const query = event.query;
      const startedAt = Date.now();
      const entry = new Pending(this, list, this.keyOf(query), textLengthOf(query), id, performance.now(), startedAt, context);
      // May release the oldest entry of any runner first, this one's included (maxPendingQueries).
      this.lens.pending.admit(entry, startedAt);
      list.push(entry);
    } catch {
      // Instrumentation must never break a query.
    }
  }

  afterQuery(event: AfterQueryEventLike): void {
    if (this.state === 'disposed' || !this.lens.enabled) return;
    try {
      const end = performance.now();
      const runner = event.queryRunner ?? NO_RUNNER;
      const parameters = event.parameters;
      const driver = this.driverType(event);
      const rebinding = REBINDING_DRIVERS.has(driver);
      const states = this.states;
      if (!states) {
        // Counting only, after a detach: nothing is recorded.
        const lineage = lineageOf.get(this)!;
        const flight = lineage.runners.get(runner);
        const pool = poolOf(flight, parameters, rebinding);
        if (pool !== undefined && countCompletion(flight, pool)) lineage.inFlight = Math.max(0, lineage.inFlight - 1);
        const onQuiescent = this.onQuiescent;
        if (lineage.inFlight === 0 && onQuiescent) {
          queueMicrotask(() => {
            if (this.state === 'counting' && lineage.inFlight === 0) onQuiescent();
          });
        }
        return;
      }
      const st = this.stateOf(states, runner);
      const lineage = st.lineage;
      const flight = st.flight;
      const list = st.list;
      // The hooks carry no identity beyond the runner, the SQL text and the parameters reference.
      const pool = poolOf(flight, parameters, rebinding);
      let known = 0;
      if (pool !== undefined) for (const p of list) if (inPool(p, pool)) known++;
      const skipped = pool !== undefined ? sizeOf(st.skipped, pool) : 0;
      // The completion of a start skipped by early sampling (M3): counted out, not recorded, no key computed. It is one when a skipped start can be
      // and no tracked start can be; when both can (two requests sampled differently sharing a runner), the completion's own request decides.
      if (skipped > 0 && (known === 0 || !this.lens.wantsTiming(this.lens.context.current()))) {
        this.countOut(lineage, flight, pool!);
        countCompletion(st.skipped, pool!);
        return;
      }
      // The text is digested only when there is a start to compare it with, and not while recording is suspended (UNREAD).
      const key = known > 0 ? this.keyOf(event.query) : -1;
      const length = known > 0 ? textLengthOf(event.query) : -1;
      const isMatch = (p: Pending): boolean => inPool(p, pool!) && p.length === length && (p.key === key || p.key === UNREAD || key === UNREAD);
      // The start to remove: one whose text is known to be this one before one whose text was not read.
      let first: Pending | undefined;
      let matching = 0;
      if (known > 0) {
        for (const p of list) {
          if (isMatch(p)) {
            if (first === undefined || (first.key !== key && p.key === key)) first = p;
            matching++;
          }
        }
      }
      // Every start matching this completion: built only on the rare paths that need them all.
      const candidates = (): Pending[] => (matching === 0 ? [] : list.filter(isMatch));
      const total = pool !== undefined ? sizeOf(flight, pool) : 0;
      const mine = pool !== undefined ? Math.min(total, sizeOf(st.own, pool)) : 0;
      // In flight in this pool without a pending entry: started under an earlier attachment, or released here.
      const inherited = Math.max(0, total - mine - skipped);
      const released = Math.max(0, mine - known);

      if (inherited > 0) {
        // It may be an execution that started under an earlier attachment: not recorded, and that execution is
        // counted out, so each one costs at most one completion. The matching starts can no longer be told apart
        // from it: their data is released and they stay counted here, so their completions get no request.
        this.countOut(lineage, flight, pool);
        for (const p of candidates()) this.remove(list, p);
        this.discarded++;
        return;
      }

      let durationMs: number;
      let startedAt: number;
      let context: RequestContext | null;
      if (released > 0) {
        // It may be one whose pending entry was released: recorded, without a start or request. The matching starts
        // can no longer be told apart from it, so their data is released too.
        this.countOut(lineage, flight, pool);
        if (pool !== undefined) countCompletion(st.own, pool);
        for (const p of candidates()) this.remove(list, p);
        this.ambiguous++;
        durationMs = typeof event.executionTime === 'number' ? event.executionTime : 0;
        startedAt = Date.now() - durationMs;
        context = null;
      } else if (first === undefined) {
        // Started before this lineage existed, or outside it.
        this.unpaired++;
        durationMs = typeof event.executionTime === 'number' ? event.executionTime : 0;
        startedAt = Date.now() - durationMs;
        context = null;
      } else if (matching === 1 && !first.startUnknown && !first.requestUnknown && (first.key === key || key === UNREAD)) {
        this.remove(list, first);
        this.countOut(lineage, flight, pool!);
        countCompletion(st.own, pool!, first);
        durationMs = end - first.start;
        startedAt = first.startedAt;
        context = first.context ?? null;
      } else {
        // Several starts match and nothing tells which one completed, or the only one was not read when it started. TypeORM's executionTime belongs to this
        // execution; without it (failures), the time since the latest matching start is a lower bound.
        const all = candidates();
        this.remove(list, first);
        this.countOut(lineage, flight, pool!);
        countCompletion(st.own, pool!, first);
        this.ambiguous++;
        // A text that is read here can differ from that of a start that was not: then no request is given at all.
        const oneRequest = all.every((p) => !p.requestUnknown && p.context === first.context && (p.key === key || key === UNREAD));
        for (const p of all) {
          if (p === first) continue;
          p.startUnknown = true;
          // An unread completion may have been any of them, so those left can be any of these texts.
          if (key === UNREAD) p.key = UNREAD;
          if (!oneRequest) {
            p.requestUnknown = true;
            // Its request can never be given any more: do not keep a reference to it.
            p.context = undefined;
          }
        }
        durationMs = typeof event.executionTime === 'number' ? event.executionTime : end - Math.max(...all.map((p) => p.start));
        startedAt = Date.now() - durationMs;
        context = oneRequest ? (first.context ?? null) : null;
      }
      this.lens.record({
        sql: event.query,
        parameters,
        durationMs,
        startedAt,
        error: event.success ? undefined : (event.error ?? new Error('query failed')),
        engine: this.options.engine ?? driver ?? 'unknown',
        source: 'typeorm',
        // Only a start that this completion provably belongs to, or several of one request, gives a request.
        context,
      });
    } catch {
      // Instrumentation must never break a query.
    }
  }

  /**
   * The key of a start's or completion's text. While recording is suspended every completion is dropped, so its text is not read (E3-03);
   * starts and completions are still tracked and counted, for the overload guard's query rate and each request's count of lost queries.
   */
  private keyOf(query: unknown): number {
    return this.lens.overload.state === 'suspended' ? UNREAD : textKeyOf(query);
  }

  /** Counts out one completed execution of the lineage (none when `pool` is undefined or nothing was counted in it). */
  private countOut(lineage: Lineage, flight: Flight, pool: Pool | undefined): void {
    if (pool !== undefined && countCompletion(flight, pool)) lineage.inFlight = Math.max(0, lineage.inFlight - 1);
  }

  private remove(list: Pending[], p: Pending): void {
    const i = list.indexOf(p);
    if (i !== -1) list.splice(i, 1);
    this.lens.pending.done(p);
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
  maxPendingOf(options);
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
  maxPendingOf(options);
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

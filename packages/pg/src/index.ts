import { AsyncResource } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { SQLOrbitConfigError, type SQLOrbit, type RequestContext } from '@sqlorbit/core';

/**
 * node-postgres (`pg`) instrumentation.
 *
 * pg has no query hooks or diagnostics channels (checked in pg 8.23.1), so
 * SQLOrbit wraps `query` on individual client *instances* — never on
 * `pg.Client.prototype` — and only on clients you hand to it:
 *
 *  - a `pg.Client`: its `query` method is wrapped directly;
 *  - a `pg.Pool`: every client the pool checks out (pool.query, pool.connect)
 *    is wrapped when the pool emits its public `acquire` event, which happens
 *    synchronously before the client is handed out. The pool's own `connect`
 *    is wrapped only to run its callback in the caller's async context: pg-pool
 *    runs queued callbacks in the context of whichever request released a
 *    client, which would attribute queries to the wrong request.
 *
 * Recorded: text queries and query config objects (`{ text, values, name, … }`)
 * in callback and promise form, with their duration from the call to the
 * result (including time queued on the client), failures and the request
 * context of the caller. Not recorded: objects with a `submit` method passed to
 * `query` (pg-query-stream, pg-cursor, `new pg.Query()`), which are passed
 * through untouched; queries on clients checked out before instrumentation
 * (until they are checked out again); `pg-native` (untested).
 */

export interface PgInstrumentationOptions {
  /**
   * Engine label in the dashboard. Default: "postgres". It is your statement about the server: pg keeps no server identity, and SQLOrbit sends no
   * query to find out. "postgres" and "postgresql" select the rules verified on PostgreSQL. A server that speaks PostgreSQL's protocol with a
   * grammar of its own (CockroachDB, Redshift, YugabyteDB and the like) must be labelled as itself, for example `engine: 'cockroachdb'`: its
   * statements are then withheld whole. Left at the default, they are read with PostgreSQL's rules, which were not verified on them (SRC-01, X-5).
   */
  engine?: string;
}

export interface PgInstrumentationStats {
  /** Queries passed through unrecorded because they were submittable objects (streams, cursors). */
  submittablesSkipped: number;
}

type AnyFn = (...args: unknown[]) => unknown;

interface Sink {
  lens: SQLOrbit;
  engine: string;
  stats: PgInstrumentationStats;
}

interface ClientState {
  original: AnyFn;
  wrapper: AnyFn;
  hadOwn: boolean;
  sinks: Set<Sink>;
}

interface PoolState {
  original: AnyFn;
  wrapper: AnyFn;
  hadOwn: boolean;
  users: number;
}

// Symbol.for: one state per object even if two copies of this package are loaded.
const CLIENT_STATE = Symbol.for('sqlorbit.pg.client');
const POOL_STATE = Symbol.for('sqlorbit.pg.pool');

interface PgClientLike {
  query: AnyFn;
}
interface PgPoolLike {
  query: AnyFn;
  connect: AnyFn;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
  totalCount: number;
}

function isPool(target: unknown): target is PgPoolLike {
  const t = target as Partial<PgPoolLike> | null;
  return !!t && typeof t.connect === 'function' && typeof t.on === 'function' && typeof t.removeListener === 'function' && typeof t.totalCount === 'number';
}

function isClient(target: unknown): target is PgClientLike {
  const t = target as Partial<PgClientLike> & { connect?: unknown } | null;
  return !!t && typeof t.query === 'function' && typeof t.connect === 'function';
}

interface Started {
  sql: string;
  values: unknown;
  start: number;
  startedAt: number;
  contexts: Array<{ sink: Sink; context: RequestContext | undefined }>;
  done: boolean;
}

/** Inspects the arguments of `client.query()`. Returns undefined for anything that is passed through unrecorded. */
function begin(state: ClientState, config: unknown, values: unknown): Started | undefined {
  if (state.sinks.size === 0 || config === null || config === undefined) return undefined;
  if (typeof (config as { submit?: unknown }).submit === 'function') {
    for (const sink of state.sinks) sink.stats.submittablesSkipped++;
    return undefined;
  }
  let sql: unknown;
  let params: unknown;
  if (typeof config === 'string') {
    sql = config;
    params = Array.isArray(values) ? values : undefined;
  } else if (typeof config === 'object') {
    sql = (config as { text?: unknown }).text;
    params = Array.isArray(values) ? values : (config as { values?: unknown }).values;
  }
  if (typeof sql !== 'string') return undefined;
  const contexts: Started['contexts'] = [];
  for (const sink of state.sinks) {
    if (!sink.lens.enabled) continue;
    // A query builder or ORM adapter (Knex, Sequelize, Prisma) offered this query: pg records it instead,
    // attributed to the request that adapter determined when it says so (Prisma's batching).
    const offer = sink.lens.handoff.take(params, sql);
    const context = offer && offer.context !== undefined ? (offer.context ?? undefined) : sink.lens.context.current();
    contexts.push({ sink, context });
  }
  if (contexts.length === 0) return undefined;
  return { sql, values: params, start: performance.now(), startedAt: Date.now(), contexts, done: false };
}

/** Recorded for a rejection without a reason. Fixed: no text of anything the application or driver supplied. */
const QUERY_FAILED: Error = Object.freeze(new Error('query failed'));

function finish(started: Started, error: unknown): void {
  if (started.done) return;
  started.done = true;
  const durationMs = performance.now() - started.start;
  for (const { sink, context } of started.contexts) {
    try {
      sink.lens.record({
        sql: started.sql,
        parameters: started.values,
        durationMs,
        startedAt: started.startedAt,
        error: error ?? undefined,
        engine: sink.engine,
        source: 'pg',
        context: context ?? null,
      });
    } catch {
      // record() never throws; this guards against a broken custom build.
    }
  }
}

function createClientWrapper(state: ClientState): AnyFn {
  return function queryWithSQLOrbit(this: unknown, ...args: unknown[]): unknown {
    const original = state.original;
    let started: Started | undefined;
    try {
      started = begin(state, args[0], args[1]);
    } catch {
      started = undefined;
    }
    if (!started) return original.apply(this, args);
    const s = started;

    // Callback forms: query(config, cb), query(config, values, cb), query({ …, callback }).
    let cbIndex = -1;
    if (typeof args[1] === 'function') cbIndex = 1;
    else if (typeof args[2] === 'function') cbIndex = 2;
    const configCallback = cbIndex === -1 && typeof args[0] === 'object' ? (args[0] as { callback?: unknown }).callback : undefined;
    if (cbIndex !== -1 || typeof configCallback === 'function') {
      const userCallback = (cbIndex !== -1 ? args[cbIndex] : configCallback) as AnyFn;
      // A callback `err` of null or undefined is recorded as a success; any other value (pg passes an Error), falsy
      // ones such as 0, '' or false included, as a failure (see finish(); R-3). A synchronous throw of the call itself
      // (pg's argument validation) propagates unchanged and is not recorded, like in the promise form.
      let wrapped: AnyFn = function (this: unknown, err: unknown, ...rest: unknown[]) {
        try {
          finish(s, err);
        } catch {
          // never affect the caller
        }
        return userCallback.call(this, err, ...rest);
      };
      // pg runs the callback from the socket's data event, i.e. in the async context of whichever
      // request opened the connection; queries started in the callback belong to the caller's request.
      try {
        wrapped = AsyncResource.bind(wrapped);
      } catch {
        // keep the unbound callback
      }
      const callArgs = args.slice();
      if (cbIndex !== -1) callArgs[cbIndex] = wrapped;
      else {
        // pg uses an explicit callback argument in preference to config.callback.
        while (callArgs.length < 2) callArgs.push(undefined);
        callArgs[2] = wrapped;
      }
      return original.apply(this, callArgs);
    }

    // Promise form. A synchronous throw (invalid arguments) propagates unchanged and is not recorded.
    const result = original.apply(this, args);
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      return (result as Promise<unknown>).then(
        (value) => {
          finish(s, undefined);
          return value;
        },
        (err: unknown) => {
          // A rejection is a failure whatever its reason, null and undefined included (F-2). In the callback form only
          // a null or undefined err is a success (see above).
          finish(s, err ?? QUERY_FAILED);
          throw err;
        },
      );
    }
    return result;
  };
}

function attachClient(client: PgClientLike, sink: Sink): void {
  const holder = client as unknown as Record<symbol, ClientState | undefined>;
  let state = holder[CLIENT_STATE];
  if (!state) {
    const hadOwn = Object.prototype.hasOwnProperty.call(client, 'query');
    state = { original: client.query, wrapper: undefined as unknown as AnyFn, hadOwn, sinks: new Set() };
    state.wrapper = createClientWrapper(state);
    Object.defineProperty(client, CLIENT_STATE, { value: state, configurable: true, enumerable: false, writable: false });
    client.query = state.wrapper;
  }
  state.sinks.add(sink);
}

function detachClient(client: PgClientLike, sink: Sink): void {
  const holder = client as unknown as Record<symbol, ClientState | undefined>;
  const state = holder[CLIENT_STATE];
  if (!state) return;
  state.sinks.delete(sink);
  if (state.sinks.size > 0) return;
  // Restore only if nothing wrapped the method after us; otherwise the wrapper stays and passes through.
  if (client.query === state.wrapper) {
    if (state.hadOwn) client.query = state.original;
    else delete (client as Partial<PgClientLike>).query;
    delete holder[CLIENT_STATE];
  }
}

/** Runs pool.connect callbacks in the caller's async context (pg-pool runs queued callbacks in the releaser's). */
function bindPoolConnect(pool: PgPoolLike): () => void {
  const holder = pool as unknown as Record<symbol, PoolState | undefined>;
  let state = holder[POOL_STATE];
  if (!state) {
    const hadOwn = Object.prototype.hasOwnProperty.call(pool, 'connect');
    const s: PoolState = { original: pool.connect, wrapper: undefined as unknown as AnyFn, hadOwn, users: 0 };
    s.wrapper = function connectWithContext(this: unknown, ...args: unknown[]): unknown {
      if (s.users > 0 && typeof args[0] === 'function') {
        let bound: unknown = args[0];
        try {
          bound = AsyncResource.bind(args[0] as AnyFn);
        } catch {
          // keep the original callback
        }
        return s.original.call(this, bound, ...args.slice(1));
      }
      return s.original.apply(this, args);
    };
    Object.defineProperty(pool, POOL_STATE, { value: s, configurable: true, enumerable: false, writable: false });
    pool.connect = s.wrapper;
    state = s;
  }
  const s = state;
  s.users++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    s.users--;
    if (s.users > 0 || pool.connect !== s.wrapper) return;
    if (s.hadOwn) pool.connect = s.original;
    else delete (pool as Partial<PgPoolLike>).connect;
    delete holder[POOL_STATE];
  };
}

interface Instrumentation {
  /** Removes the instrumentation (on close, or when the last holder released it). */
  remove: () => void;
  stats: PgInstrumentationStats;
  /** Holders: the application's instrumentPg() handle (one) plus every retainPg() handle. */
  holders: number;
  /** The application's handle while it holds the instrumentation; repeated instrumentPg() calls return it. */
  app: (() => void) | undefined;
}

const instrumented = new WeakMap<object, Map<SQLOrbit, Instrumentation>>();

/** Takes one hold on the instrumentation of (target, lens), installing it first if needed. */
function hold(target: unknown, lens: SQLOrbit, options: PgInstrumentationOptions): { entry: Instrumentation; release: () => void } {
  const entry = install(target, lens, options);
  entry.holders++;
  let released = false;
  return {
    entry,
    release: () => {
      if (released) return;
      released = true;
      if (--entry.holders === 0) entry.remove();
    },
  };
}

/**
 * Attaches SQLOrbit to a `pg.Pool` or `pg.Client`. Returns a function that
 * removes it again (also called by `sqlOrbit.close()`). Idempotent per
 * (target, SQLOrbit): repeated calls return the same function. Several
 * SQLOrbit instances may share a target. When another SQLOrbit adapter
 * (`@sqlorbit/drizzle`) also uses this target's instrumentation, it stays
 * installed until both have released it.
 *
 * Call it at startup, before the pool hands out clients: clients that are
 * checked out at that moment are instrumented on their next checkout.
 *
 * Throws a SQLOrbitConfigError when `target` is neither. Does nothing (and
 * installs nothing) when SQLOrbit is disabled.
 */
export function instrumentPg(target: unknown, lens: SQLOrbit, options: PgInstrumentationOptions = {}): () => void {
  if (!lens.enabled) return () => undefined;
  const existing = typeof target === 'object' && target !== null ? instrumented.get(target)?.get(lens) : undefined;
  if (existing?.app) return existing.app;
  const { entry, release } = hold(target, lens, options);
  const app = () => {
    if (entry.app === app) entry.app = undefined;
    release();
  };
  entry.app = app;
  return app;
}

/**
 * For other SQLOrbit adapters that record through this package (`@sqlorbit/drizzle`): takes a
 * hold of its own on the instrumentation of (target, lens), independent of the application's
 * {@link instrumentPg} handle, and returns its release function. The instrumentation is removed when
 * every holder released it, or on `sqlOrbit.close()`. Does nothing when SQLOrbit is disabled.
 */
export function retainPg(target: unknown, lens: SQLOrbit, options: PgInstrumentationOptions = {}): () => void {
  if (!lens.enabled) return () => undefined;
  return hold(target, lens, options).release;
}

function install(target: unknown, lens: SQLOrbit, options: PgInstrumentationOptions): Instrumentation {
  const pool = isPool(target);
  if (!pool && !isClient(target)) {
    throw new SQLOrbitConfigError('instrumentPg() expects a pg.Pool or pg.Client instance');
  }
  const t = target as object;
  let byLens = instrumented.get(t);
  const existing = byLens?.get(lens);
  if (existing) return existing;

  const stats: PgInstrumentationStats = { submittablesSkipped: 0 };
  const sink: Sink = { lens, engine: (options.engine ?? 'postgres').slice(0, 32), stats };
  let dispose: () => void;

  if (pool) {
    const p = target as PgPoolLike;
    // WeakRefs: the pool replaces clients over time; disposed clients must not be kept alive.
    let clients = new Set<WeakRef<PgClientLike>>();
    const seen = new WeakSet<object>();
    const onAcquire = (client: unknown) => {
      try {
        if (!isClient(client)) return;
        attachClient(client, sink);
        if (!seen.has(client)) {
          seen.add(client);
          clients.add(new WeakRef(client));
          if (clients.size > 64) clients = new Set([...clients].filter((r) => r.deref() !== undefined));
        }
      } catch {
        // An unexpected client shape is left uninstrumented rather than breaking the checkout.
      }
    };
    p.on('acquire', onAcquire);
    const releaseConnect = bindPoolConnect(p);
    dispose = () => {
      p.removeListener('acquire', onAcquire);
      releaseConnect();
      for (const ref of clients) {
        const c = ref.deref();
        if (c) detachClient(c, sink);
      }
      clients.clear();
    };
  } else {
    const c = target as PgClientLike;
    attachClient(c, sink);
    dispose = () => detachClient(c, sink);
  }

  let disposed = false;
  let unregister = () => undefined as void;
  const once = () => {
    if (disposed) return;
    disposed = true;
    unregister();
    try {
      dispose();
    } finally {
      instrumented.get(t)?.delete(lens);
    }
  };
  if (!byLens) instrumented.set(t, (byLens = new Map()));
  const entry: Instrumentation = { remove: once, stats, holders: 0, app: undefined };
  byLens.set(lens, entry);
  unregister = lens.onClose(once);
  return entry;
}

/** Counters of an instrumentation created by {@link instrumentPg}, or undefined. */
export function pgInstrumentationStats(target: object, lens: SQLOrbit): Readonly<PgInstrumentationStats> | undefined {
  return instrumented.get(target)?.get(lens)?.stats;
}

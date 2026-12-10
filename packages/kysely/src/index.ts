import { performance } from 'node:perf_hooks';
import { SQLOrbitConfigError, type HandoffOffer, type SQLOrbit, type RequestContext } from '@sqlorbit/core';

/**
 * Kysely instrumentation.
 *
 * Kysely sends every SQL statement through the public driver interface a
 * dialect provides: `Dialect.createDriver()` → `Driver.acquireConnection()` →
 * `DatabaseConnection.executeQuery(compiledQuery)`, and `streamQuery` for
 * `.stream()`. Its drivers send `begin` / `commit` / `rollback` and savepoints
 * through the same `executeQuery`. `so.dialect(dialect)` returns the
 * application's dialect inside a `Proxy`; the drivers and connections it
 * creates are proxied the same way, and only `executeQuery` / `streamQuery`
 * are timed, with `performance.now()` around the call on an already acquired
 * connection: the interval Kysely's own `log` option reports. Plugins are not
 * used (their `transformQuery` runs while compiling, before execution), and
 * Kysely, its plugins, its `log` option and the driver are not changed.
 *
 * Each statement is offered to the driver adapters on the same SQLOrbit
 * (`@sqlorbit/pg`, `@sqlorbit/mysql2`, the better-sqlite3 recorder of
 * `@sqlorbit/drizzle`) through `lens.handoff`; one that takes it records it
 * and this adapter skips it, so a pool that is also instrumented is recorded
 * once.
 */

export interface KyselyInstrumentationOptions {
  /**
   * Engine label: selects the SQL dialect and error classifier and is shown in the dashboard.
   * Default: from the dialect's adapter: "postgres", "mysql" (pass "mariadb" for MariaDB) or "sqlite".
   */
  engine?: string;
}

export interface KyselyInstrumentationStats {
  /** Statements recorded by this adapter (including failures and streams). */
  recorded: number;
  /** Recorded statements that failed. */
  failed: number;
  /** Statements a driver adapter on the same SQLOrbit took over and recorded instead. */
  handedOff: number;
  /** Streamed statements (`.stream()`) recorded. */
  streams: number;
}

export interface KyselyInstrumentation {
  /**
   * Returns `dialect` (a Kysely `Dialect`, e.g. `new PostgresDialect({ pool })`) instrumented, for
   * `new Kysely({ dialect: so.dialect(…) })`. Returns it unchanged when SQLOrbit is disabled.
   */
  dialect<D extends object>(dialect: D): D;
  /** Counters of this instrumentation. */
  stats(): Readonly<KyselyInstrumentationStats>;
  /**
   * Stops recording. Dialects, drivers and connections already handed out keep passing everything
   * through. Destroys nothing. Also called by `sqlOrbit.close()`.
   */
  dispose(): void;
}

type AnyFn = (...args: unknown[]) => unknown;

interface CompiledQueryLike {
  sql?: unknown;
  parameters?: unknown;
}

interface Started {
  sql: string;
  parameters: unknown;
  context: RequestContext | undefined;
  startedAt: number;
  start: number;
  scoped?: HandoffOffer;
  byArray?: HandoffOffer;
}

// Kysely's adapters, by class name (subclasses included).
const ADAPTER_ENGINES: Readonly<Record<string, string>> = { PostgresAdapter: 'postgres', MysqlAdapter: 'mysql', SqliteAdapter: 'sqlite' };

// Dialects this package handed out, and the SQLOrbit each records into.
const ownDialects = new WeakMap<object, SQLOrbit>();

function isDialect(value: unknown): value is Record<string, AnyFn> {
  const d = value as Record<string, unknown> | null;
  return (
    !!d &&
    typeof d === 'object' &&
    typeof d.createDriver === 'function' &&
    typeof d.createAdapter === 'function' &&
    typeof d.createQueryCompiler === 'function' &&
    typeof d.createIntrospector === 'function'
  );
}

function engineOfAdapter(adapter: unknown): string | undefined {
  for (let p = adapter as object | null; p && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) {
    const name = (p as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === 'string' && Object.hasOwn(ADAPTER_ENGINES, name)) return ADAPTER_ENGINES[name];
  }
  return undefined;
}

/**
 * A Proxy that forwards everything to `target` and calls its methods on `target` itself (Kysely's
 * classes use #private fields), except the properties `intercept` provides.
 */
function forwarding(target: object, intercept: (prop: PropertyKey) => AnyFn | undefined): object {
  const bound = new Map<PropertyKey, { original: AnyFn; fn: AnyFn }>();
  // Properties assigned through the proxy (Kysely's `log` option replaces executeQuery and
  // streamQuery on each connection) stay on the proxy: they wrap the instrumented methods.
  const assigned = new Map<PropertyKey, unknown>();
  return new Proxy(target, {
    get(t, prop) {
      if (assigned.has(prop)) return assigned.get(prop);
      const own = intercept(prop);
      if (own) return own;
      const value = Reflect.get(t, prop, t) as unknown;
      if (typeof value !== 'function') return value;
      const cached = bound.get(prop);
      if (cached && cached.original === value) return cached.fn;
      const fn = (value as AnyFn).bind(t);
      bound.set(prop, { original: value as AnyFn, fn });
      return fn;
    },
    set(_t, prop, value) {
      assigned.set(prop, value);
      return true;
    },
  });
}

/**
 * Records the SQL statements Kysely sends through dialects passed to `so.dialect()` into `lens`.
 * `so.dialect()` throws a SQLOrbitConfigError for something that is not a Kysely dialect, for a
 * dialect whose adapter is not Kysely's PostgreSQL, MySQL or SQLite adapter (MSSQL, unknown
 * adapters), and for a dialect it returned for the same SQLOrbit. Opens no connection and never
 * destroys a Kysely instance, driver or pool.
 */
export function instrumentKysely(lens: SQLOrbit, options: KyselyInstrumentationOptions = {}): KyselyInstrumentation {
  if (options.engine !== undefined && (typeof options.engine !== 'string' || options.engine === '')) {
    throw new SQLOrbitConfigError('engine must be a non-empty string');
  }
  const stats: KyselyInstrumentationStats = { recorded: 0, failed: 0, handedOff: 0, streams: 0 };
  let disposed = false;
  const connections = new WeakMap<object, object>();

  /**
   * Captures the request and start time and runs `send` (the driver call) once, with the hand-off
   * offers in place. A synchronous throw of the driver call is returned in `threw` (Kysely 0.28's
   * SQLite connection compiles the statement before returning a promise).
   */
  const begin = <T>(query: CompiledQueryLike, send: () => T): { started: Started; result: T | undefined; threw?: { error: unknown } } | undefined => {
    if (disposed || !lens.enabled || typeof query?.sql !== 'string') return undefined;
    let context: RequestContext | undefined;
    try {
      context = lens.context.current();
    } catch {
      context = undefined;
    }
    const started: Started = { sql: query.sql, parameters: query.parameters, context, startedAt: Date.now(), start: performance.now() };
    // Scoped offer: drivers that reach the database after an await or with a copy of the parameters
    // (pg in Kysely 0.28). Array offer: drivers called synchronously with Kysely's own parameter array
    // (mysql2; pg and better-sqlite3 in Kysely 0.29).
    let threw: { error: unknown } | undefined;
    const result = lens.handoff.scope(started.sql, context ?? null, (offer) => {
      started.scoped = offer;
      try {
        if (Array.isArray(query.parameters)) started.byArray = lens.handoff.offer(query.parameters, started.sql);
      } catch {
        // no array offer
      }
      try {
        return send();
      } catch (error) {
        threw = { error };
        return undefined;
      }
    });
    return threw ? { started, result, threw } : { started, result };
  };

  const finish = (s: Started, engine: string, error: unknown, stream: boolean): void => {
    // A statement or stream started before dispose() and ending after it is not recorded.
    if (disposed) return;
    try {
      if (s.scoped?.taken || s.byArray?.taken) {
        stats.handedOff++;
        return;
      }
      lens.record({ sql: s.sql, parameters: s.parameters, durationMs: performance.now() - s.start, startedAt: s.startedAt, error, engine, source: 'kysely', context: s.context ?? null });
      stats.recorded++;
      if (error !== undefined) stats.failed++;
      if (stream) stats.streams++;
    } catch {
      // record() never throws; this guards against a broken custom build.
    }
  };

  const wrapConnection = (connection: object, engine: string): object => {
    const existing = connections.get(connection);
    if (existing) return existing;
    const target = connection as Record<PropertyKey, unknown>;

    const executeQuery = (query: CompiledQueryLike, ...rest: unknown[]): unknown => {
      const original = target.executeQuery as AnyFn;
      const call = () => original.call(target, query, ...rest);
      const begun = begin(query, call);
      if (!begun) return call();
      const { started, result, threw } = begun;
      if (threw) {
        // Recorded, then thrown synchronously as the driver did.
        finish(started, engine, threw.error ?? new Error('query failed'), false);
        throw threw.error;
      }
      return Promise.resolve(result).then(
        (value) => {
          finish(started, engine, undefined, false);
          return value;
        },
        (error: unknown) => {
          finish(started, engine, error ?? new Error('query failed'), false);
          throw error;
        },
      );
    };

    // A delegating async iterator: the statement starts with the first next(), within the offers,
    // and is recorded once when the stream ends, fails or is closed by the consumer with return().
    // An iterator that handles throw() and answers done: false is still open.
    const streamQuery = (query: CompiledQueryLike, ...rest: unknown[]): unknown => {
      const inner = (target.streamQuery as AnyFn).call(target, query, ...rest) as AsyncIterator<unknown> & Partial<AsyncIterable<unknown>>;
      let started: Started | undefined;
      let first = true;
      let done = false;
      const end = (error: unknown) => {
        if (done) return;
        done = true;
        if (started) finish(started, engine, error, true);
      };
      const step = async (op: () => Promise<IteratorResult<unknown>>, closing: boolean): Promise<IteratorResult<unknown>> => {
        try {
        let pending: Promise<IteratorResult<unknown>>;
        if (first) {
          first = false;
          const begun = begin(query, op);
          started = begun?.started;
          pending = !begun ? op() : begun.threw ? Promise.reject(begun.threw.error) : (begun.result as Promise<IteratorResult<unknown>>);
        } else pending = op();
          const r = await pending;
          if (r.done || closing) end(undefined);
          return r;
        } catch (error) {
          end(error ?? new Error('stream failed'));
          throw error;
        }
      };
      const iterator: AsyncIterableIterator<unknown> = {
        next: (...args: [] | [unknown]) => step(() => inner.next(...args), false),
        return: (value?: unknown) => step(() => (inner.return ? inner.return(value) : Promise.resolve({ done: true, value })), true),
        throw: (error?: unknown) => step(() => (inner.throw ? inner.throw(error) : Promise.reject(error)), false),
        [Symbol.asyncIterator]() {
          return iterator;
        },
      };
      return iterator;
    };

    const proxy = forwarding(connection, (prop) => {
      if (prop === 'executeQuery' && typeof target.executeQuery === 'function') return executeQuery as AnyFn;
      if (prop === 'streamQuery' && typeof target.streamQuery === 'function') return streamQuery as AnyFn;
      return undefined;
    });
    connections.set(connection, proxy);
    return proxy;
  };

  const wrapDriver = (driver: object, engine: string): object => {
    const target = driver as Record<PropertyKey, AnyFn>;
    const acquireConnection = async (...args: unknown[]): Promise<unknown> => {
      const connection = await target.acquireConnection!.apply(target, args);
      if (connection === null || typeof connection !== 'object') return connection;
      try {
        return wrapConnection(connection, engine);
      } catch {
        return connection;
      }
    };
    return forwarding(driver, (prop) => (prop === 'acquireConnection' && typeof target.acquireConnection === 'function' ? acquireConnection : undefined));
  };

  let unregister = (): void => undefined;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unregister();
  };
  unregister = lens.onClose(dispose);

  return {
    dialect<D extends object>(dialect: D): D {
      if (!isDialect(dialect)) {
        throw new SQLOrbitConfigError('instrumentKysely().dialect() expects a Kysely dialect (createDriver, createAdapter, createQueryCompiler, createIntrospector)');
      }
      if (ownDialects.get(dialect) === lens) throw new SQLOrbitConfigError('instrumentKysely().dialect(): this dialect already records into this SQLOrbit');
      if (!lens.enabled || disposed) return dialect;
      const adapterEngine = engineOfAdapter((dialect as Record<string, AnyFn>).createAdapter!.call(dialect));
      if (!adapterEngine) {
        throw new SQLOrbitConfigError(
          "instrumentKysely().dialect(): this dialect's adapter is not supported (supported: Kysely's PostgresDialect with pg, MysqlDialect with mysql2, SqliteDialect with better-sqlite3, and dialects built on their adapters; not MSSQL)",
        );
      }
      const engine = (options.engine ?? adapterEngine).slice(0, 32);
      const target = dialect as Record<PropertyKey, AnyFn>;
      const createDriver = (...args: unknown[]): unknown => {
        const driver = target.createDriver!.apply(target, args);
        if (driver === null || typeof driver !== 'object') return driver;
        try {
          return wrapDriver(driver, engine);
        } catch {
          return driver;
        }
      };
      const proxy = forwarding(dialect, (prop) => (prop === 'createDriver' ? createDriver : undefined)) as D;
      ownDialects.set(proxy, lens);
      return proxy;
    },
    stats: () => ({ ...stats }),
    dispose,
  };
}

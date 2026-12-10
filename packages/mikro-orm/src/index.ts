import { MYSQL_CLAIM, SQLOrbitConfigError, type SQLOrbit } from '@sqlorbit/core';

/**
 * MikroORM 6 and 7 instrumentation through MikroORM's public logger API
 * (from 6.6.14 and 7.0.14, which fix MikroORM's own SQL-injection and
 * prototype-pollution advisories; tested 6.6.14, 6.6.17, 7.0.14 and 7.2.5).
 *
 * MikroORM runs every SQL statement it executes itself — EntityManager
 * operations on any fork, flushes, `em.execute()`, `connection.execute()`,
 * query builders run through MikroORM, schema and migration statements —
 * through its connection's `executeQuery()`, which measures the statement and
 * then calls `logger.logQuery(context)` with the SQL, `took` (milliseconds) and
 * `level: 'error'` when it failed. It does so whether or not query logging is
 * enabled: the logger itself decides what to print.
 *
 * MikroORM creates its logger once, at initialization, from the
 * `loggerFactory` option. {@link instrumentMikroOrm} returns a factory to pass
 * there instead: it calls the application's own factory (or MikroORM's
 * `DefaultLogger`) and returns that logger wrapped in a Proxy whose
 * `logQuery` records the query and then calls the application logger's
 * `logQuery` unchanged. Every other property and method is the application
 * logger's own. Nothing in MikroORM is patched.
 *
 * What the logger API cannot provide, and therefore SQLOrbit does not claim:
 *  - The failure reason: MikroORM passes no error to `logQuery`, so failed
 *    queries are recorded with category "unknown".
 *  - Sub-millisecond timing: `took` is measured with `Date.now()`. For a query
 *    outside a transaction it includes waiting for a pooled connection.
 *  - Transaction control statements (begin, commit, rollback, savepoints),
 *    `em.stream()` (MikroORM 7) and connection-session statements are logged
 *    without `took`, and only after they succeeded: they are counted as
 *    `untimed` and not recorded. The queries inside a transaction are.
 *  - Queries MikroORM does not run itself: Kysely (`em.getKysely()`) or Knex
 *    (`em.getKnex()`) used directly, and statements its drivers send on a new
 *    connection.
 * `slow-query` log calls (MikroORM 7) repeat a query already logged and are
 * ignored. MikroORM 6 logs the SQL with its values written in as literals;
 * normalization removes them like any literal (see LIMITATIONS.md).
 */

/** The parts of a MikroORM `Logger` this adapter uses. */
export interface MikroOrmLoggerLike {
  logQuery(context: unknown): unknown;
}

export interface MikroOrmInstrumentationOptions<O, L extends MikroOrmLoggerLike> {
  /**
   * Engine label: selects the SQL dialect and error classifier and is shown in
   * the dashboard ("postgresql", "mysql", "mariadb", …). Required: MikroORM
   * does not tell its logger which driver it uses.
   */
  engine: string;
  /**
   * The logger factory MikroORM would otherwise use: your own `loggerFactory`,
   * or `(options) => new DefaultLogger(options)` from `@mikro-orm/core`.
   */
  loggerFactory: (options: O) => L;
}

export interface MikroOrmInstrumentationStats {
  /** Queries recorded (including failed ones). */
  recorded: number;
  /** Of those, queries MikroORM logged as failed. */
  failed: number;
  /** Statements logged without a duration (transaction control, streams, session statements): not recorded. */
  untimed: number;
  /** `logQuery` calls without SQL text: passed through unrecorded. */
  skipped: number;
}

export interface MikroOrmInstrumentation<O, L extends MikroOrmLoggerLike> {
  /** Pass as MikroORM's `loggerFactory` option. Each ORM initialized with it is recorded. */
  readonly loggerFactory: (options: O) => L;
  /** Counters across every ORM initialized with this factory. */
  stats(): MikroOrmInstrumentationStats;
  /**
   * Stops recording (also called by `sqlOrbit.close()`). Loggers already
   * created keep working and behave exactly like the application logger.
   */
  dispose(): void;
}

/** Engines whose MikroORM drivers (MikroORM 7 mysql and mariadb, MikroORM 6 mysql) send queries through mysql2. */
const MYSQL_ENGINES = new Set(['mysql', 'mariadb']);

/** Every factory and logger this module produced, with the SQLOrbit instances it records into. */
const factoryLenses = new WeakMap<object, ReadonlySet<SQLOrbit>>();
const loggerLenses = new WeakMap<object, ReadonlySet<SQLOrbit>>();

const QUERY_FAILED = Object.freeze(new Error('query failed (MikroORM does not report the reason to its logger)'));

/**
 * Creates a MikroORM logger factory that records every query MikroORM logs
 * into `lens`. Pass its `loggerFactory` to `MikroORM.init()`:
 *
 *     const so = instrumentMikroOrm(sqlOrbit, { engine: 'postgresql', loggerFactory: (o) => new DefaultLogger(o) });
 *     const orm = await MikroORM.init({ ...config, loggerFactory: so.loggerFactory });
 *
 * Does nothing when SQLOrbit is disabled: `loggerFactory` is then your own
 * factory, unchanged. Throws a SQLOrbitConfigError for a missing engine or
 * factory, for a factory that already records into `lens`, and for the
 * mysql/mariadb engines when `@sqlorbit/mysql2` is attached to `lens` (it
 * already records every query MikroORM sends through mysql2).
 */
// O defaults to any so that an unannotated `(o) => new DefaultLogger(o)` type-checks.
export function instrumentMikroOrm<O = any, L extends MikroOrmLoggerLike = MikroOrmLoggerLike>(
  lens: SQLOrbit,
  options: MikroOrmInstrumentationOptions<O, L>,
): MikroOrmInstrumentation<O, L> {
  const { engine: rawEngine, loggerFactory: base } = options ?? ({} as Partial<MikroOrmInstrumentationOptions<O, L>>);
  if (typeof rawEngine !== 'string' || rawEngine === '') throw new SQLOrbitConfigError('engine must be a non-empty string, e.g. "postgresql" or "mariadb"');
  if (typeof base !== 'function') {
    throw new SQLOrbitConfigError('loggerFactory must be the logger factory MikroORM would otherwise use, e.g. (options) => new DefaultLogger(options)');
  }
  const stats: MikroOrmInstrumentationStats = { recorded: 0, failed: 0, untimed: 0, skipped: 0 };
  if (!lens.enabled) return { loggerFactory: base, stats: () => ({ ...stats }), dispose: () => undefined };
  if (factoryLenses.get(base)?.has(lens)) throw new SQLOrbitConfigError('this loggerFactory already records into this SQLOrbit');

  const engine = rawEngine.slice(0, 32);
  const releaseClaim = MYSQL_ENGINES.has(engine.toLowerCase()) ? lens.claims.claim(MYSQL_CLAIM, '@sqlorbit/mikro-orm') : () => undefined;
  let disposed = false;

  const observe = (context: unknown, at: number): void => {
    if (disposed || !lens.enabled || context === null || typeof context !== 'object') return;
    const { query, took, level, namespace, params } = context as Record<string, unknown>;
    // MikroORM 7 repeats slow queries to its slow-query logger, which defaults to this same logger.
    if (namespace !== undefined && namespace !== 'query') return;
    if (typeof query !== 'string' || query === '') {
      stats.skipped++;
      return;
    }
    if (typeof took !== 'number' || !Number.isFinite(took)) {
      stats.untimed++;
      return;
    }
    const durationMs = Math.max(0, took);
    const failed = level === 'error';
    lens.record({
      sql: query,
      // Only hashed and counted by SQLOrbit, never stored.
      parameters: Array.isArray(params) ? params : undefined,
      durationMs,
      startedAt: at - durationMs,
      error: failed ? QUERY_FAILED : undefined,
      engine,
      source: 'mikro-orm',
      // logQuery runs in the continuation of the code that awaited the query.
      context: lens.context.current() ?? null,
    });
    stats.recorded++;
    if (failed) stats.failed++;
  };

  const wrap = (logger: L): L => {
    if (logger === null || typeof logger !== 'object' || typeof logger.logQuery !== 'function') return logger;
    const inner = loggerLenses.get(logger);
    if (inner?.has(lens)) return logger;
    const target = logger;
    const bound = new WeakMap<object, unknown>();
    function logQuery(context: unknown): unknown {
      const at = Date.now();
      const result = target.logQuery(context);
      try {
        observe(context, at);
      } catch {
        // never affect the application
      }
      return result;
    }
    const proxy = new Proxy(target, {
      get(t, prop) {
        if (prop === 'logQuery') return logQuery;
        const value: unknown = Reflect.get(t, prop, t);
        if (typeof value !== 'function') return value;
        // The application logger's own methods run on the application logger (private fields, `this`).
        let fn = bound.get(value);
        if (!fn) bound.set(value, (fn = (value as (...a: unknown[]) => unknown).bind(t)));
        return fn;
      },
    });
    loggerLenses.set(proxy, new Set([...(inner ?? []), lens]));
    return proxy;
  };

  const loggerFactory = (factoryOptions: O): L => {
    const logger = base(factoryOptions);
    if (disposed) return logger;
    try {
      return wrap(logger);
    } catch {
      return logger;
    }
  };
  factoryLenses.set(loggerFactory, new Set([...(factoryLenses.get(base) ?? []), lens]));

  let unregister = (): void => undefined;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unregister();
    releaseClaim();
  };
  unregister = lens.onClose(dispose);
  return { loggerFactory, stats: () => ({ ...stats }), dispose };
}

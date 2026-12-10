import { performance } from 'node:perf_hooks';
import { SQLOrbitConfigError, type HandoffOffer, type SQLOrbit, type RequestContext } from '@sqlorbit/core';

/**
 * Sequelize 6 instrumentation.
 *
 * Every Sequelize query — model operations, `sequelize.query()`, query
 * interface and sync statements, and the transaction statements Sequelize
 * issues itself — goes through `sequelize.query()`, which runs the public,
 * typed `beforeQuery(options, query)` hook after a connection has been
 * acquired and immediately before `query.run(sql, parameters)`.
 *
 * SQLOrbit adds one `beforeQuery` hook to the Sequelize *instance* (not the
 * global `Sequelize` class) and, inside it, wraps `run` on the per-query
 * `Query` object it receives — an own property on that short-lived object; no
 * prototype or module is modified. The wrapper sees the final SQL and bind
 * parameters, the result or the error, and measures the duration of `run`:
 * the driver call plus Sequelize's processing of the result for that query.
 * The same `Query` object is discarded by Sequelize after the query.
 *
 * Logging and benchmark callbacks are not used: Sequelize calls them at the
 * start of a query, or after it only on success in the postgres dialect, and
 * a per-query `logging: false` turns them off. The `afterQuery` hook runs in a
 * `finally` block without the error. Configured logging is left untouched.
 *
 * Not recorded: statements Sequelize's connection managers send directly on a
 * new connection (session settings, type lookups), which do not go through
 * `sequelize.query()`.
 */

export interface SequelizeInstrumentationOptions {
  /**
   * Engine label: selects the SQL dialect and error classifier and is shown in
   * the dashboard. Default: from `sequelize.getDialect()` ("postgres", "mysql",
   * "mariadb", "sqlite", "mssql", …).
   */
  engine?: string;
}

export interface SequelizeInstrumentationStats {
  /** Queries recorded by this adapter. */
  recorded: number;
  /** Queries a driver adapter (pg, mysql2) took over and recorded instead. */
  handedOff: number;
  /** Queries whose Query object had no `run` method or no SQL text: passed through unrecorded. */
  skipped: number;
}

/** The parts of a Sequelize instance this adapter uses (a v6 `Sequelize` instance satisfies it). */
export interface SequelizeLike {
  getDialect(): string;
  addHook: unknown;
  removeHook: unknown;
}

/** Oldest Sequelize version this adapter is tested with. */
export const MIN_SEQUELIZE_VERSION = '6.29.0';

type AnyFn = (...args: unknown[]) => unknown;
type HookFn = (options: unknown, query: unknown) => void;

interface Started {
  sql: string;
  parameters: unknown[] | undefined;
  start: number;
  startedAt: number;
  context: RequestContext | undefined;
  offer: HandoffOffer | undefined;
}

interface Instrumentation {
  dispose: () => void;
  stats: SequelizeInstrumentationStats;
}

const instrumented = new WeakMap<object, Map<SQLOrbit, Instrumentation>>();

function isSequelize(target: unknown): target is SequelizeLike & { addHook: AnyFn; removeHook: AnyFn } {
  const t = target as Partial<Record<'getDialect' | 'addHook' | 'removeHook', unknown>> | null;
  return !!t && typeof t === 'object' && typeof t.getDialect === 'function' && typeof t.addHook === 'function' && typeof t.removeHook === 'function';
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

function engineOf(dialect: unknown): string {
  return typeof dialect === 'string' && dialect ? dialect : 'unknown';
}

/** Sequelize wraps driver errors; the driver's own error carries the code, errno and SQLSTATE to classify. */
function driverError(err: unknown): unknown {
  if (err === null || typeof err !== 'object') return err;
  const { original, parent } = err as { original?: unknown; parent?: unknown };
  const inner = original ?? parent;
  return inner !== null && typeof inner === 'object' ? inner : err;
}

/**
 * Starts recording the queries of a Sequelize 6 instance into `lens`. Returns
 * a function that removes the hook (also called by `sqlOrbit.close()`).
 * Idempotent per (Sequelize instance, SQLOrbit). Opens no connection. Does
 * nothing when SQLOrbit is disabled.
 *
 * Throws a SQLOrbitConfigError for objects that are not Sequelize instances
 * and for Sequelize versions other than 6.x >= 6.29.0 (Sequelize 7,
 * `@sequelize/core`, is not supported).
 */
export function instrumentSequelize(sequelize: SequelizeLike, lens: SQLOrbit, options: SequelizeInstrumentationOptions = {}): () => void {
  if (!isSequelize(sequelize)) throw new SQLOrbitConfigError('instrumentSequelize() expects a Sequelize instance');
  const version = (sequelize.constructor as { version?: unknown } | undefined)?.version;
  if (typeof version === 'string' && (!version.startsWith('6.') || compareVersions(version, MIN_SEQUELIZE_VERSION) < 0)) {
    throw new SQLOrbitConfigError(`Sequelize ${version} is not supported; @sqlorbit/sequelize supports Sequelize 6 from ${MIN_SEQUELIZE_VERSION}`);
  }
  if (options.engine !== undefined && (typeof options.engine !== 'string' || options.engine === '')) {
    throw new SQLOrbitConfigError('engine must be a non-empty string');
  }
  if (!lens.enabled) return () => undefined;
  let perLens = instrumented.get(sequelize);
  const existing = perLens?.get(lens);
  if (existing) return existing.dispose;

  const engine = (options.engine ?? engineOf(sequelize.getDialect())).slice(0, 32);
  const stats: SequelizeInstrumentationStats = { recorded: 0, handedOff: 0, skipped: 0 };
  let disposed = false;

  const finish = (s: Started, failed: boolean, error: unknown): void => {
    try {
      if (s.offer?.taken) {
        stats.handedOff++;
        return;
      }
      lens.record({
        sql: s.sql,
        parameters: s.parameters,
        durationMs: performance.now() - s.start,
        startedAt: s.startedAt,
        error: failed ? (driverError(error) ?? new Error('query failed')) : undefined,
        engine,
        source: 'sequelize',
        context: s.context ?? null,
      });
      stats.recorded++;
    } catch {
      // never affect the query
    }
  };

  const wrapRun = (original: AnyFn): AnyFn =>
    function runWithSQLOrbit(this: unknown, ...args: unknown[]): unknown {
      let started: Started | undefined;
      try {
        const [sql, parameters] = args;
        if (typeof sql !== 'string' || sql === '') stats.skipped++;
        else if (!disposed && lens.enabled) {
          // The dialects send bind parameters only when there are some; otherwise just the SQL text.
          const values = Array.isArray(parameters) && parameters.length > 0 ? (parameters as unknown[]) : undefined;
          started = { sql, parameters: values, start: performance.now(), startedAt: Date.now(), context: lens.context.current(), offer: lens.handoff.offer(values, sql) };
        }
      } catch {
        started = undefined;
      }
      let result: unknown;
      try {
        result = original.apply(this, args);
      } finally {
        // Sequelize sent the query to the driver synchronously: a driver adapter took the offer during
        // that call or never will. Withdraw it so no unrelated query with the same text can take it.
        if (started) lens.handoff.withdraw(started.offer);
      }
      if (!started || !result || typeof (result as PromiseLike<unknown>).then !== 'function') return result;
      const s = started;
      return (result as Promise<unknown>).then(
        (value) => {
          finish(s, false, undefined);
          return value;
        },
        (err: unknown) => {
          finish(s, true, err);
          throw err;
        },
      );
    };

  const beforeQuery: HookFn = (_options, query) => {
    if (disposed || !lens.enabled) return;
    try {
      const q = query as { run?: unknown } | null;
      if (!q || typeof q !== 'object' || typeof q.run !== 'function') {
        stats.skipped++;
        return;
      }
      // Own property on this query's short-lived Query object; the prototype is not touched.
      q.run = wrapRun(q.run as AnyFn);
    } catch {
      // never affect the query
    }
  };

  sequelize.addHook('beforeQuery', beforeQuery);

  let unregister = (): void => undefined;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unregister();
    sequelize.removeHook('beforeQuery', beforeQuery);
    instrumented.get(sequelize)?.delete(lens);
  };
  if (!perLens) {
    perLens = new Map();
    instrumented.set(sequelize, perLens);
  }
  perLens.set(lens, { dispose, stats });
  unregister = lens.onClose(dispose);
  return dispose;
}

/** Counters of an active instrumentation, or undefined when `sequelize` is not instrumented for `lens`. */
export function sequelizeInstrumentationStats(sequelize: SequelizeLike, lens: SQLOrbit): SequelizeInstrumentationStats | undefined {
  const entry = instrumented.get(sequelize)?.get(lens);
  return entry ? { ...entry.stats } : undefined;
}

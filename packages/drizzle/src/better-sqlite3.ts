import { performance } from 'node:perf_hooks';
import type { SQLOrbit, RequestContext } from '@sqlorbit/core';

/**
 * better-sqlite3 instrumentation, used for Drizzle's `drizzle-orm/better-sqlite3`.
 *
 * better-sqlite3 has no hooks. SQLOrbit replaces `prepare` on the one
 * `Database` *instance* it is given (never on the prototype) and hands out each
 * statement prepared through it inside a `Proxy` that times `run`, `get` and
 * `all`. better-sqlite3 is synchronous, so a statement's duration is the time
 * SQLite spends executing it plus better-sqlite3's row conversion, and the
 * request context is always the caller's. Compiling the statement (`prepare`)
 * is not part of the duration; a statement that fails to compile (syntax
 * error, missing table) is recorded as a failure with its compile time.
 *
 * A statement offered through `lens.handoff` (by `@sqlorbit/kysely`) is recorded here, once.
 *
 * Not recorded: statements prepared before instrumentation (until prepared
 * again), `iterate()` (passed through, counted), `exec()`, `pragma()`, and the
 * `BEGIN` / `COMMIT` / `ROLLBACK` of `Database.transaction()`, which
 * better-sqlite3 prepares internally. Savepoints Drizzle sends for nested
 * transactions are recorded.
 */

export interface BetterSqlite3Stats {
  /** Statements recorded (including failures). */
  recorded: number;
  /** Recorded statements that threw. */
  failed: number;
  /** `iterate()` calls passed through unrecorded. */
  iteratorsSkipped: number;
}

type AnyFn = (...args: unknown[]) => unknown;

interface Sink {
  lens: SQLOrbit;
  engine: string;
  stats: BetterSqlite3Stats;
}

interface DatabaseState {
  original: AnyFn;
  wrapper: AnyFn;
  hadOwn: boolean;
  /** True from installing `wrapper` until it is restored: it is then part of the prepare chain. */
  installed: boolean;
  sinks: Set<Sink>;
}

export interface BetterSqlite3Like {
  prepare: AnyFn;
  transaction: AnyFn;
  exec: AnyFn;
  pragma: AnyFn;
}

// Symbol.for: one state per Database even if two copies of this package are loaded. The state stays
// on the Database after the last detach, so statements prepared earlier record again on re-attach.
const DATABASE_STATE = Symbol.for('sqlorbit.better-sqlite3.database');

export function isBetterSqlite3(target: unknown): target is BetterSqlite3Like {
  const t = target as Partial<BetterSqlite3Like> | null;
  return !!t && typeof t.prepare === 'function' && typeof t.transaction === 'function' && typeof t.exec === 'function' && typeof t.pragma === 'function';
}

function record(contexts: Array<[Sink, RequestContext | undefined]>, sql: unknown, parameters: unknown, start: number, startedAt: number, error: unknown): void {
  const durationMs = performance.now() - start;
  if (typeof sql !== 'string') return;
  for (const [sink, context] of contexts) {
    try {
      sink.lens.record({ sql, parameters, durationMs, startedAt, error, engine: sink.engine, source: 'better-sqlite3', context: context ?? null });
      sink.stats.recorded++;
      if (error !== undefined) sink.stats.failed++;
    } catch {
      // record() never throws; this guards against a broken custom build.
    }
  }
}

function begin(state: DatabaseState): Array<[Sink, RequestContext | undefined]> | undefined {
  let contexts: Array<[Sink, RequestContext | undefined]> | undefined;
  for (const sink of state.sinks) {
    if (!sink.lens.enabled) continue;
    (contexts ??= []).push([sink, sink.lens.context.current()]);
  }
  return contexts;
}

/**
 * Takes over a statement another adapter on the same SQLOrbit offered (`@sqlorbit/kysely`, which
 * passes its parameter array as the one argument): this recorder records it, with that adapter's
 * request, and the other skips it.
 */
function adopt(contexts: Array<[Sink, RequestContext | undefined]>, values: unknown, sql: unknown): void {
  if (typeof sql !== 'string') return;
  for (const entry of contexts) {
    const offer = entry[0].lens.handoff.take(values, sql);
    if (offer && offer.context !== undefined) entry[1] = offer.context ?? undefined;
  }
}

/** Runs a statement method, timed. Errors are recorded and rethrown unchanged. */
function execute(state: DatabaseState, statement: object, method: AnyFn, args: unknown[]): unknown {
  let contexts: Array<[Sink, RequestContext | undefined]> | undefined;
  try {
    contexts = begin(state);
    if (contexts) adopt(contexts, args.length === 1 && args[0] !== null && typeof args[0] === 'object' ? args[0] : undefined, (statement as { source?: unknown }).source);
  } catch {
    contexts = undefined;
  }
  if (!contexts) return method.apply(statement, args);
  const startedAt = Date.now();
  const start = performance.now();
  let result: unknown;
  try {
    result = method.apply(statement, args);
  } catch (error) {
    try {
      record(contexts, (statement as { source?: unknown }).source, args, start, startedAt, error ?? new Error('statement failed'));
    } catch {
      // never affect the statement
    }
    throw error;
  }
  try {
    record(contexts, (statement as { source?: unknown }).source, args, start, startedAt, undefined);
  } catch {
    // never affect the statement
  }
  return result;
}

function wrapStatement(state: DatabaseState, statement: object): object {
  const cache = new Map<PropertyKey, { original: AnyFn; wrapped: AnyFn }>();
  const proxy: object = new Proxy(statement, {
    get(target, prop) {
      // better-sqlite3's methods and accessors are native: they need the statement itself as `this`.
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function' || prop === 'constructor') return value;
      const cached = cache.get(prop);
      if (cached && cached.original === value) return cached.wrapped;
      const method = value as AnyFn;
      let wrapped: AnyFn;
      if (prop === 'run' || prop === 'get' || prop === 'all') {
        wrapped = (...args: unknown[]) => execute(state, target, method, args);
      } else if (prop === 'iterate') {
        wrapped = (...args: unknown[]) => {
          for (const sink of state.sinks) sink.stats.iteratorsSkipped++;
          return method.apply(target, args);
        };
      } else {
        // raw(), pluck(), expand(), safeIntegers() and bind() return the statement: keep the proxy.
        wrapped = (...args: unknown[]) => {
          const result = method.apply(target, args);
          return result === target ? proxy : result;
        };
      }
      cache.set(prop, { original: method, wrapped });
      return wrapped;
    },
  });
  return proxy;
}

function createPrepareWrapper(state: DatabaseState): AnyFn {
  return function prepareWithSQLOrbit(this: unknown, ...args: unknown[]): unknown {
    let contexts: Array<[Sink, RequestContext | undefined]> | undefined;
    try {
      contexts = state.sinks.size > 0 ? begin(state) : undefined;
    } catch {
      contexts = undefined;
    }
    if (!contexts) return state.original.apply(this, args);
    const startedAt = Date.now();
    const start = performance.now();
    let statement: unknown;
    try {
      statement = state.original.apply(this, args);
    } catch (error) {
      // SQLite compiles here: syntax errors and missing objects surface before any execution. (An
      // offer is taken only here and at execution, not on a successful prepare: iterate() is not
      // recorded, so a streaming adapter must keep its statement.)
      try {
        adopt(contexts, undefined, args[0]);
        record(contexts, args[0], undefined, start, startedAt, error ?? new Error('prepare failed'));
      } catch {
        // never affect the caller
      }
      throw error;
    }
    if (statement === null || typeof statement !== 'object') return statement;
    try {
      return wrapStatement(state, statement);
    } catch {
      return statement;
    }
  };
}

/**
 * Records the statements of one better-sqlite3 `Database` into `lens`. Returns a function that
 * detaches this SQLOrbit; `prepare` is restored when no SQLOrbit is left and nothing replaced it
 * after SQLOrbit did.
 */
export function attachBetterSqlite3(database: BetterSqlite3Like, lens: SQLOrbit, engine: string): { release: () => void; stats: BetterSqlite3Stats } {
  const holder = database as unknown as Record<symbol, DatabaseState | undefined>;
  let state = holder[DATABASE_STATE];
  if (!state) {
    state = { original: database.prepare, wrapper: undefined as unknown as AnyFn, hadOwn: false, installed: false, sinks: new Set() };
    state.wrapper = createPrepareWrapper(state);
    Object.defineProperty(database, DATABASE_STATE, { value: state, configurable: true, enumerable: false, writable: false });
  }
  // Installed once until restored. When another library wrapped prepare after SQLOrbit, release()
  // left the chain alone, and SQLOrbit's wrapper is still called through it: wrapping again would
  // make it call itself (G1-09). A library that replaced prepare outright, dropping the wrapper,
  // cannot be told apart; SQLOrbit then records nothing on this database.
  if (!state.installed) {
    state.original = database.prepare;
    state.hadOwn = Object.prototype.hasOwnProperty.call(database, 'prepare');
    database.prepare = state.wrapper;
    state.installed = true;
  }
  const s = state;
  const sink: Sink = { lens, engine, stats: { recorded: 0, failed: 0, iteratorsSkipped: 0 } };
  s.sinks.add(sink);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    s.sinks.delete(sink);
    if (s.sinks.size > 0 || database.prepare !== s.wrapper) return;
    if (s.hadOwn) database.prepare = s.original;
    else delete (database as Partial<BetterSqlite3Like>).prepare;
    s.installed = false;
  };
  return { release, stats: sink.stats };
}

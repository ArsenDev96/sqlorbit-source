import diagnosticsChannel from 'node:diagnostics_channel';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { MYSQL_CLAIM, MYSQL_CLIENT_ENCODING_REMOVED, SQLOrbitConfigError, type SQLOrbit, type RequestContext } from '@sqlorbit/core';

/**
 * mysql2 instrumentation through mysql2's own `diagnostics_channel` tracing
 * (mysql2 >= 3.20.0). Nothing in mysql2 is patched.
 *
 * Channels: `mysql2:query` (connection.query, pool.query and their promise
 * wrappers, including `.stream()`), `mysql2:execute` (prepared statements:
 * connection.execute, pool.execute) and `mysql2:pool:connect` (pool checkouts).
 * The pool channel is used only to run checkout callbacks in the caller's async
 * context: mysql2 runs queued checkouts in the context of whichever request
 * released a connection, which would attribute queries to the wrong request.
 *
 * Scope: channels are process-wide, so every mysql2 connection in the process
 * (any copy of mysql2 >= 3.20.0) is recorded, unless `filter` excludes it.
 * For the same reason it cannot be combined, on one SQLOrbit, with
 * `@sqlorbit/mikro-orm` for MySQL/MariaDB (both would record MikroORM's
 * queries and no reliable hand-off exists between them): whichever is attached
 * second throws a SQLOrbitConfigError.
 * Not recorded: `connection.prepare()` + `statement.execute()` (no channel),
 * changeUser/ping and other non-query commands, and mysql2 versions before
 * 3.20.0 (they publish nothing).
 *
 * Note: for `query()`, mysql2 publishes the SQL after it has interpolated the
 * values client-side. SQLOrbit removes every literal before storing it; a
 * string value containing a quote or backslash makes the rest of that
 * statement "ambiguous" and it is stored only up to that point (fail closed).
 * So does a non-ASCII character, on every connection: SQLOrbit never assumes a
 * client character set (SRC-01, K-1).
 */

export interface Mysql2QueryInfo {
  database: string;
  serverAddress: string;
  serverPort: number | undefined;
}

export interface Mysql2InstrumentationOptions {
  /**
   * Engine label in the dashboard: "mysql" (default) or "mariadb". It is your statement about the server: mysql2's tracing events carry no
   * connection, and SQLOrbit sends no query to find out. Those two select the rules verified on MySQL and MariaDB. A server that speaks their
   * protocol with a grammar of its own (TiDB, Vitess, SingleStore and the like) must be labelled as itself, for example `engine: 'tidb'`: its
   * statements are then withheld whole. Left at the default, they are read with MySQL's rules, which were not verified on them (SRC-01, X-5).
   */
  engine?: string;
  /** Record only queries for which this returns true (e.g. one database). */
  filter?: (info: Mysql2QueryInfo) => boolean;
}

/**
 * @deprecated Removed (SRC-01, K-1): always rejects with {@link SQLOrbitConfigError}, and sends nothing to `target`. It used to check one connection and then
 * state UTF-8 for every MariaDB and MySQL connection of the process, for good. A connection's character set can change in ways SQLOrbit cannot see, so that
 * statement could become wrong unseen. Remove the call; nothing replaces it. Statements are read up to their first non-ASCII character.
 */
export async function verifyMysql2ClientEncoding(_lens?: unknown, _target?: unknown): Promise<never> {
  throw new SQLOrbitConfigError(MYSQL_CLIENT_ENCODING_REMOVED);
}

/** First mysql2 release that publishes the tracing channels. */
export const MIN_MYSQL2_VERSION = '3.20.0';

interface TraceContext {
  query?: unknown;
  values?: unknown;
  database?: unknown;
  serverAddress?: unknown;
  serverPort?: unknown;
  error?: unknown;
}

interface Pending {
  sql: string;
  values: unknown;
  start: number;
  startedAt: number;
  context: RequestContext | undefined;
}

type Handlers = {
  start?: (message: unknown) => void;
  end?: (message: unknown) => void;
  asyncStart?: (message: unknown) => void;
  asyncEnd?: (message: unknown) => void;
  error?: (message: unknown) => void;
};

interface TracingChannelLike {
  subscribe(handlers: Handlers): void;
  unsubscribe(handlers: Handlers): void;
  start: { bindStore(store: unknown, transform?: (message: unknown) => unknown): void; unbindStore(store: unknown): boolean };
  asyncStart: { bindStore(store: unknown, transform?: (message: unknown) => unknown): void; unbindStore(store: unknown): boolean };
}

function tracingChannel(name: string): TracingChannelLike {
  return (diagnosticsChannel as unknown as { tracingChannel(n: string): TracingChannelLike }).tracingChannel(name);
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10));
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10));
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Version of the mysql2 the application resolves from its working directory, if any. */
export function detectMysql2Version(fromDir = process.cwd()): string | undefined {
  for (const base of [join(fromDir, 'package.json'), __filename]) {
    try {
      const version = (createRequire(base)('mysql2/package.json') as { version?: unknown }).version;
      if (typeof version === 'string') return version;
    } catch {
      // not resolvable from here
    }
  }
  return undefined;
}

interface Instrumentation {
  /** Removes the instrumentation (on close, or when the last holder released it). */
  remove: () => void;
  /** Holders: the application's instrumentMysql2() handle (one) plus every retainMysql2() handle. */
  holders: number;
  /** The application's handle while it holds the instrumentation; repeated instrumentMysql2() calls return it. */
  app: (() => void) | undefined;
}

const active = new Map<SQLOrbit, Instrumentation>();

/** Recorded for a failure without an error value. Fixed: no text of anything the application or driver supplied. */
const QUERY_FAILED: Error = Object.freeze(new Error('query failed'));

function hold(lens: SQLOrbit, options: Mysql2InstrumentationOptions): { entry: Instrumentation; release: () => void } {
  const entry = active.get(lens) ?? install(lens, options);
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
 * Starts recording mysql2 queries into `lens`. Returns a function that stops
 * it (also called by `sqlOrbit.close()`). Idempotent per SQLOrbit: repeated
 * calls return the same function (and ignore their options). When another
 * SQLOrbit adapter (`@sqlorbit/drizzle`) also uses this instrumentation, it
 * stays installed until both have released it.
 *
 * Throws a SQLOrbitConfigError when the mysql2 found from the working
 * directory is older than 3.20.0 (it would publish nothing), or when
 * `@sqlorbit/mikro-orm` already records MySQL/MariaDB queries on `lens`. Does nothing when
 * SQLOrbit is disabled.
 */
export function instrumentMysql2(lens: SQLOrbit, options: Mysql2InstrumentationOptions = {}): () => void {
  if (!lens.enabled) return () => undefined;
  const existing = active.get(lens);
  if (existing?.app) return existing.app;
  const { entry, release } = hold(lens, options);
  const app = () => {
    if (entry.app === app) entry.app = undefined;
    release();
  };
  entry.app = app;
  return app;
}

/**
 * For other SQLOrbit adapters that record through this package (`@sqlorbit/drizzle`): takes a
 * hold of its own on the mysql2 instrumentation of `lens`, independent of the application's
 * {@link instrumentMysql2} handle, and returns its release function. The instrumentation is removed
 * when every holder released it, or on `sqlOrbit.close()`. Throws like {@link instrumentMysql2}.
 * Does nothing when SQLOrbit is disabled.
 */
export function retainMysql2(lens: SQLOrbit, options: Mysql2InstrumentationOptions = {}): () => void {
  if (!lens.enabled) return () => undefined;
  return hold(lens, options).release;
}

function install(lens: SQLOrbit, options: Mysql2InstrumentationOptions): Instrumentation {
  const version = detectMysql2Version();
  if (version !== undefined && compareVersions(version, MIN_MYSQL2_VERSION) < 0) {
    throw new SQLOrbitConfigError(`mysql2 ${version} does not publish tracing events; @sqlorbit/mysql2 requires mysql2 >= ${MIN_MYSQL2_VERSION}`);
  }
  if (options.filter !== undefined && typeof options.filter !== 'function') throw new SQLOrbitConfigError('filter must be a function');

  const releaseClaim = lens.claims.claim(MYSQL_CLAIM, '@sqlorbit/mysql2');

  const engine = (options.engine ?? 'mysql').slice(0, 32);
  const pending = new WeakMap<object, Pending>();

  const accept = (ctx: TraceContext): boolean => {
    if (!options.filter) return true;
    try {
      return options.filter({
        database: typeof ctx.database === 'string' ? ctx.database : '',
        serverAddress: typeof ctx.serverAddress === 'string' ? ctx.serverAddress : '',
        serverPort: typeof ctx.serverPort === 'number' ? ctx.serverPort : undefined,
      }) === true;
    } catch {
      return false;
    }
  };

  /** Trace contexts whose call failed (see the `error` handler below). */
  const failed = new WeakSet<object>();
  /** The error to record for a failed call: the driver's, or a fixed sentinel when it is null or undefined (F-2). */
  const failureOf = (ctx: TraceContext): unknown => ctx.error ?? QUERY_FAILED;

  const complete = (message: object, error: unknown) => {
    failed.delete(message);
    const p = pending.get(message);
    if (!p) return;
    pending.delete(message);
    lens.record({
      sql: p.sql,
      parameters: p.values,
      durationMs: performance.now() - p.start,
      startedAt: p.startedAt,
      error: error ?? undefined,
      engine,
      source: 'mysql2',
      context: p.context ?? null,
    });
  };

  // mysql2 runs query callbacks from the socket's data event, i.e. in the async context of whichever
  // request opened the connection. The caller's request is restored for the callback (asyncStart),
  // so that queries started inside it are attributed to the caller.
  const callerContext = new WeakMap<object, RequestContext | undefined>();
  const callerOf = (message: unknown) => (message && typeof message === 'object' ? callerContext.get(message) : undefined);

  const handlers: Handlers = {
    start(message) {
      try {
        if (lens.enabled && message && typeof message === 'object') callerContext.set(message, lens.context.current());
      } catch {
        // never affect the query
      }
      try {
        const ctx = message as TraceContext;
        if (!lens.enabled || typeof ctx?.query !== 'string' || !accept(ctx)) return;
        // A query builder or ORM adapter (Knex, Sequelize) offered this query: record it here, with
        // the offered SQL text (placeholders) instead of mysql2's interpolated `query()` text.
        const offer = lens.handoff.take(ctx.values, ctx.query);
        pending.set(message as object, {
          sql: offer ? offer.sql : ctx.query,
          values: ctx.values,
          start: performance.now(),
          startedAt: Date.now(),
          context: lens.context.current(),
        });
      } catch {
        // never affect the query
      }
    },
    // Node's TracingChannel publishes `error` exactly when the traced call failed: a synchronous throw of any value
    // (null and undefined included) or a callback error. The failure is taken from this event, not from the value of
    // `context.error`, which a nullish throw leaves nullish (F-2).
    error(message) {
      try {
        if (message && typeof message === 'object') failed.add(message);
      } catch {
        // never affect the query
      }
    },
    // Synchronous failure (the command could not be queued): no asyncStart follows. An asynchronous failure is
    // published after `end`, so a failure seen here is a synchronous one.
    end(message) {
      try {
        const ctx = message as TraceContext;
        if (ctx && (failed.has(ctx) || ctx.error !== undefined)) complete(message as object, failureOf(ctx));
      } catch {
        // never affect the query
      }
    },
    // Result or error delivered, before the application's callback runs.
    asyncStart(message) {
      try {
        const ctx = message as TraceContext;
        complete(message as object, ctx && (failed.has(ctx) || ctx.error !== undefined) ? failureOf(ctx) : undefined);
      } catch {
        // never affect the query
      }
    },
  };

  const queryChannel = tracingChannel('mysql2:query');
  const executeChannel = tracingChannel('mysql2:execute');
  const poolChannel = tracingChannel('mysql2:pool:connect');

  // Pool checkouts: remember the caller's request at the start, restore it when the callback runs.
  const checkoutContext = new WeakMap<object, RequestContext | undefined>();
  const poolHandlers: Handlers = {
    start(message) {
      try {
        checkoutContext.set(message as object, lens.context.current());
      } catch {
        // never affect the checkout
      }
    },
  };
  const restore = (message: unknown) => (message && typeof message === 'object' ? checkoutContext.get(message) : undefined);

  queryChannel.subscribe(handlers);
  executeChannel.subscribe(handlers);
  poolChannel.subscribe(poolHandlers);
  poolChannel.asyncStart.bindStore(lens.context.storage, restore);
  queryChannel.asyncStart.bindStore(lens.context.storage, callerOf);
  executeChannel.asyncStart.bindStore(lens.context.storage, callerOf);

  let disposed = false;
  let unregister = () => undefined as void;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unregister();
    if (active.get(lens) === entry) active.delete(lens);
    queryChannel.unsubscribe(handlers);
    executeChannel.unsubscribe(handlers);
    poolChannel.unsubscribe(poolHandlers);
    poolChannel.asyncStart.unbindStore(lens.context.storage);
    queryChannel.asyncStart.unbindStore(lens.context.storage);
    executeChannel.asyncStart.unbindStore(lens.context.storage);
    releaseClaim();
  };
  const entry: Instrumentation = { remove: dispose, holders: 0, app: undefined };
  active.set(lens, entry);
  unregister = lens.onClose(dispose);
  return entry;
}

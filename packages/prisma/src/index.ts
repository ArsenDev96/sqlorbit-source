import { AsyncLocalStorage } from 'node:async_hooks';
import { MYSQL_CLAIM, SQLOrbitConfigError, type HandoffOffer, type SQLOrbit, type RequestContext } from '@sqlorbit/core';

/**
 * Prisma 6 and 7 instrumentation at the SQL level, through two public Prisma
 * APIs and without patching Prisma:
 *
 *  - **Driver adapter** (`new PrismaClient({ adapter })`): {@link PrismaInstrumentation.adapter}
 *    wraps the adapter factory you would pass there (`new PrismaPg(…)`,
 *    `new PrismaMariaDb(…)`, …) in a Proxy. Every SQL statement Prisma sends
 *    goes through the adapter's `queryRaw` / `executeRaw`, one statement per
 *    call, with its SQL text (placeholders), its parameters and, on failure, a
 *    `DriverAdapterError` carrying the database's error code. SQLOrbit times
 *    each call with `performance.now()` and records it. This is a statement
 *    duration, not the duration of the Prisma operation (`findMany`, …) that
 *    caused it: one operation can run several statements, and the time Prisma
 *    spends compiling the query and building results is not included.
 *  - **Query extension** (`prisma.$extends(so.extension)`): Prisma batches
 *    `findUnique` / `findUniqueOrThrow` and every operation inside a
 *    transaction through a loader that is dispatched from a `process.nextTick`
 *    scheduled by the first such operation of an event-loop turn. Its
 *    statements therefore run in that operation's async context, also when
 *    they belong to (or were merged with) another request's operation. The
 *    extension records which requests started operations in each batching
 *    window; a statement is attributed to a request only when its window
 *    contains that request alone, otherwise it is recorded without a request.
 *
 * Statements on a transaction are attributed to the request that started the
 * transaction. Not recorded, because they run inside the adapter's own
 * methods: `BEGIN` and `SET TRANSACTION ISOLATION LEVEL` (inside
 * `startTransaction()`), savepoint statements, and `COMMIT` / `ROLLBACK` of
 * adapters that do not send them through `executeRaw`; for adapters that
 * declare `usePhantomQuery` (MariaDB), `commit()` / `rollback()` are recorded
 * as `COMMIT` / `ROLLBACK`. Prisma 6's default (Rust) engine calls the adapter
 * from native code, without the caller's async context: statements are then
 * recorded without a request (use `engineType = "client"`).
 */

/** The parts of a Prisma SQL driver-adapter factory this module uses. */
export interface PrismaAdapterFactoryLike {
  readonly provider: string;
  readonly adapterName: string;
  connect(): Promise<unknown>;
}

export interface PrismaInstrumentationOptions {
  /**
   * Engine label (selects the SQL dialect and error classifier, shown in the dashboard). Default:
   * from the adapter: "postgresql", "mariadb" (`@prisma/adapter-mariadb`), "mysql", "sqlite", "sqlserver".
   */
  engine?: string;
}

export interface PrismaInstrumentationStats {
  /** Statements recorded (including failed ones). */
  recorded: number;
  /** Of those, statements that failed. */
  failed: number;
  /** Of those, recorded without a request because operations of several requests shared a batching window. */
  unattributed: number;
  /** Of those, attributed to the current async context without the extension's batching information (extension not applied). */
  unguarded: number;
  /** Statements recorded by a driver adapter on the same SQLOrbit (`@sqlorbit/pg`) instead. */
  handedOff: number;
  /** Transactions started; their `BEGIN` runs inside the adapter and is not recorded. */
  transactions: number;
  /** `executeScript` calls (migrations, `db execute`) passed through unrecorded. */
  scripts: number;
  /** Prisma operations seen by the extension. */
  operations: number;
}

/** Pass to `prisma.$extends()` (structurally a Prisma query extension for `$allOperations`). */
export interface PrismaQueryExtension {
  readonly name: string;
  readonly query?: {
    readonly $allOperations: (params: { args: any; query: (args: any) => PromiseLike<unknown> }) => Promise<unknown>;
  };
}

export interface PrismaInstrumentation {
  /**
   * Wraps a Prisma driver-adapter factory; pass the result as `adapter` to `new PrismaClient()`.
   * Returns the factory unchanged when SQLOrbit is disabled.
   */
  adapter<F extends PrismaAdapterFactoryLike>(factory: F): F;
  /** Query extension for `prisma.$extends()`: needed for correct attribution of batched statements. */
  readonly extension: PrismaQueryExtension;
  /** Counters across every client using this instrumentation. */
  stats(): PrismaInstrumentationStats;
  /**
   * Stops recording (also called by `sqlOrbit.close()`). Clients, adapters and pools stay connected
   * and keep working unchanged; they are the application's to close.
   */
  dispose(): void;
}

interface Attribution {
  context: RequestContext | null;
}
interface BatchWindow {
  readonly contexts: Set<RequestContext | null>;
}
interface Operation {
  readonly window: BatchWindow;
}
type Fn = (...args: unknown[]) => unknown;

/** Adapters with provider "mysql" that do not send their queries through mysql2. */
const NOT_MYSQL2 = new Set(['@prisma/adapter-mariadb', '@prisma/adapter-planetscale']);
const STATEMENT_METHODS = new Set(['queryRaw', 'executeRaw']);
const QUERY_FAILED = Object.freeze(new Error('query failed'));

/** Every factory this module produced, with the SQLOrbit instances it records into. */
const factoryLenses = new WeakMap<object, ReadonlySet<SQLOrbit>>();

function engineOf(factory: PrismaAdapterFactoryLike): string {
  if (factory.provider === 'postgres') return 'postgresql';
  if (factory.provider === 'mysql') return /mariadb/i.test(String(factory.adapterName)) ? 'mariadb' : 'mysql';
  return String(factory.provider).slice(0, 32);
}

/**
 * The error SQLOrbit classifies. A `DriverAdapterError` carries the database's code as
 * `cause.originalCode` (PostgreSQL: SQLSTATE; MySQL/MariaDB, SQL Server: error number); only that
 * code is passed on, never the driver's message, which can contain values.
 */
function classifiable(error: unknown, provider: string): unknown {
  if (error === null || typeof error !== 'object') return error ?? QUERY_FAILED;
  const cause = (error as { name?: unknown; cause?: unknown }).name === 'DriverAdapterError' ? (error as { cause?: unknown }).cause : undefined;
  if (cause === null || typeof cause !== 'object') return error;
  const code = (cause as { originalCode?: unknown }).originalCode;
  if (typeof code !== 'string' || code === '') return { name: 'DriverAdapterError' };
  if (provider === 'mysql' || provider === 'sqlserver') {
    const errno = Number(code);
    return { name: 'DriverAdapterError', errno: Number.isInteger(errno) ? errno : undefined };
  }
  return { name: 'DriverAdapterError', code };
}

/**
 * Creates the Prisma instrumentation for `lens`:
 *
 *     const so = instrumentPrisma(sqlOrbit);
 *     const prisma = new PrismaClient({ adapter: so.adapter(new PrismaPg({ connectionString })) }).$extends(so.extension);
 *
 * Throws a SQLOrbitConfigError for an invalid engine option, for a factory that is not a Prisma
 * driver-adapter factory or already records into `lens`, and for a MySQL adapter that may use
 * mysql2 when `@sqlorbit/mysql2` is attached to `lens`.
 */
export function instrumentPrisma(lens: SQLOrbit, options: PrismaInstrumentationOptions = {}): PrismaInstrumentation {
  const engineOption = (options ?? {}).engine;
  if (engineOption !== undefined && (typeof engineOption !== 'string' || engineOption === '')) {
    throw new SQLOrbitConfigError('engine must be a non-empty string, e.g. "postgresql" or "mariadb"');
  }
  const stats: PrismaInstrumentationStats = { recorded: 0, failed: 0, unattributed: 0, unguarded: 0, handedOff: 0, transactions: 0, scripts: 0, operations: 0 };
  const validate = (factory: unknown): PrismaAdapterFactoryLike => {
    const f = factory as Partial<PrismaAdapterFactoryLike> | null;
    if (f === null || typeof f !== 'object' || typeof f.connect !== 'function' || typeof f.provider !== 'string' || typeof f.adapterName !== 'string') {
      throw new SQLOrbitConfigError('adapter() expects a Prisma driver-adapter factory, e.g. new PrismaPg({ connectionString })');
    }
    return f as PrismaAdapterFactoryLike;
  };
  if (!lens.enabled) {
    return {
      adapter: (factory) => (validate(factory), factory),
      extension: Object.freeze({ name: '@sqlorbit/prisma' }),
      stats: () => ({ ...stats }),
      dispose: () => undefined,
    };
  }

  let disposed = false;
  const releases = new Set<() => void>();
  const operations = new AsyncLocalStorage<Operation>();
  let openWindow: BatchWindow | undefined;

  // Prisma's loader collects requests until its process.nextTick callback runs. A window stays open
  // for two nextTick turns after its first operation, so it always outlasts the loader's turn.
  const joinWindow = (context: RequestContext | null): BatchWindow => {
    let window = openWindow;
    if (!window) {
      const w: BatchWindow = (openWindow = { contexts: new Set() });
      process.nextTick(() => process.nextTick(() => {
        if (openWindow === w) openWindow = undefined;
      }));
      window = w;
    }
    window.contexts.add(context);
    return window;
  };

  const current = (): RequestContext | null => lens.context.current() ?? null;
  /** Who a statement (or a transaction start) belongs to, decided in the async context it runs in. */
  const attribute = (): Attribution & { unattributed: boolean; unguarded: boolean } => {
    const op = operations.getStore();
    if (!op) {
      const context = current();
      return { context, unattributed: false, unguarded: context !== null };
    }
    if (op.window.contexts.size === 1) return { context: op.window.contexts.values().next().value ?? null, unattributed: false, unguarded: false };
    return { context: null, unattributed: true, unguarded: false };
  };

  const extension: PrismaQueryExtension = Object.freeze({
    name: '@sqlorbit/prisma',
    query: {
      $allOperations({ args, query }: { args: any; query: (args: any) => PromiseLike<unknown> }): Promise<unknown> {
        if (disposed || !lens.enabled) return (async () => await query(args))();
        let op: Operation;
        try {
          op = { window: joinWindow(current()) };
          stats.operations++;
        } catch {
          return (async () => await query(args))();
        }
        // query() returns a lazy promise: awaiting it here starts the request inside this scope, and the
        // request reaches Prisma's loader synchronously, so the loader's nextTick runs in this scope too.
        return operations.run(op, async () => await query(args));
      },
    },
  });

  const record = (sql: string, params: unknown, start: number, startedAt: number, context: RequestContext | null, error: unknown, engine: string, provider: string) => {
    const durationMs = performance.now() - start;
    lens.record({
      sql,
      // Only hashed and counted by SQLOrbit, never stored.
      parameters: Array.isArray(params) ? params : undefined,
      durationMs,
      startedAt,
      error: error === undefined ? undefined : classifiable(error, provider),
      engine,
      source: 'prisma',
      context,
    });
    stats.recorded++;
    if (error !== undefined) stats.failed++;
  };

  const wrapAdapterFactory = <F extends PrismaAdapterFactoryLike>(factory: F): F => {
    const engine = engineOption?.slice(0, 32) ?? engineOf(factory);
    const provider = factory.provider;
    const live = () => !disposed && lens.enabled;

    /** One statement through queryRaw / executeRaw; `owner` set for statements on a transaction. */
    const statement = (target: object, fn: Fn, query: unknown, owner: Attribution | undefined): unknown => {
      const sql = (query as { sql?: unknown } | null)?.sql;
      if (!live() || typeof sql !== 'string' || sql === '') return fn.call(target, query);
      let context: RequestContext | null;
      let start: number;
      let startedAt: number;
      try {
        if (owner) context = owner.context;
        else {
          const a = attribute();
          context = a.context;
          if (a.unattributed) stats.unattributed++;
          if (a.unguarded) stats.unguarded++;
        }
        start = performance.now();
        startedAt = Date.now();
      } catch {
        return fn.call(target, query);
      }
      const params = (query as { args?: unknown }).args;
      const settle = (offer: HandoffOffer, error: unknown) => {
        try {
          if (offer.taken) stats.handedOff++;
          else if (live()) record(sql, params, start, startedAt, context, error, engine, provider);
        } catch {
          // never affect the application
        }
      };
      return lens.handoff.scope(sql, context, (offer) => {
        let pending: unknown;
        try {
          pending = fn.call(target, query);
        } catch (e) {
          // A synchronous throw is a failure whatever its value, undefined included (F-2).
          settle(offer, e ?? QUERY_FAILED);
          throw e;
        }
        return Promise.resolve(pending).then(
          (result) => (settle(offer, undefined), result),
          (e: unknown) => {
            settle(offer, e ?? QUERY_FAILED);
            throw e;
          },
        );
      });
    };

    /** commit() / rollback() of an adapter that runs the statement itself (usePhantomQuery). */
    const phantom = (target: object, fn: Fn, sql: string, owner: Attribution): unknown => {
      if (!live()) return fn.call(target);
      const start = performance.now();
      const startedAt = Date.now();
      const settle = (error: unknown) => {
        try {
          if (live()) record(sql, undefined, start, startedAt, owner.context, error, engine, provider);
        } catch {
          // never affect the application
        }
      };
      let pending: unknown;
      try {
        pending = fn.call(target);
      } catch (e) {
        // A synchronous throw is a failed commit / rollback whatever its value, undefined included (R-2); recorded
        // once here, and the value is rethrown unchanged.
        settle(e ?? QUERY_FAILED);
        throw e;
      }
      return Promise.resolve(pending).then(
        (r) => (settle(undefined), r),
        (e: unknown) => {
          settle(e ?? QUERY_FAILED);
          throw e;
        },
      );
    };

    const proxy = <T extends object>(target: T, wrap: (t: T, prop: string | symbol, fn: Fn) => Fn | undefined): T => {
      const bound = new WeakMap<Fn, Fn>();
      return new Proxy(target, {
        get(t, prop) {
          const value: unknown = Reflect.get(t, prop, t);
          if (typeof value !== 'function') return value;
          const fn = value as Fn;
          const wrapped = wrap(t, prop, fn);
          if (wrapped) return wrapped;
          // The adapter's own methods run on the adapter itself (private fields, `this`).
          let b = bound.get(fn);
          if (!b) bound.set(fn, (b = fn.bind(t)));
          return b;
        },
      });
    };

    const wrapTransaction = (tx: object, owner: Attribution): object =>
      proxy(tx, (t, prop, fn) => {
        if (typeof prop === 'string' && STATEMENT_METHODS.has(prop)) return (query: unknown) => statement(t, fn, query, owner);
        if (prop === 'commit' || prop === 'rollback') {
          return () => ((t as { options?: { usePhantomQuery?: unknown } }).options?.usePhantomQuery === true ? phantom(t, fn, prop === 'commit' ? 'COMMIT' : 'ROLLBACK', owner) : fn.call(t));
        }
        return undefined;
      });

    const wrapAdapter = (adapter: object): object =>
      proxy(adapter, (t, prop, fn) => {
        if (typeof prop === 'string' && STATEMENT_METHODS.has(prop)) return (query: unknown) => statement(t, fn, query, undefined);
        if (prop === 'startTransaction') {
          return async (...args: unknown[]) => {
            if (!live()) return fn.apply(t, args);
            let owner: Attribution;
            try {
              const a = attribute();
              owner = { context: a.context };
              stats.transactions++;
            } catch {
              return fn.apply(t, args);
            }
            const tx = await fn.apply(t, args);
            return tx !== null && typeof tx === 'object' && !disposed ? wrapTransaction(tx, owner) : tx;
          };
        }
        if (prop === 'executeScript') {
          return (...args: unknown[]) => {
            if (live()) stats.scripts++;
            return fn.apply(t, args);
          };
        }
        return undefined;
      });

    const wrapped = proxy(factory, (t, prop, fn) => {
      if (prop !== 'connect' && prop !== 'connectToShadowDb') return undefined;
      return async (...args: unknown[]) => {
        const adapter = await fn.apply(t, args);
        if (disposed || adapter === null || typeof adapter !== 'object') return adapter;
        try {
          return wrapAdapter(adapter);
        } catch {
          return adapter;
        }
      };
    });
    factoryLenses.set(wrapped, new Set([...(factoryLenses.get(factory) ?? []), lens]));
    return wrapped;
  };

  const adapter = <F extends PrismaAdapterFactoryLike>(factory: F): F => {
    const f = validate(factory);
    if (disposed || !lens.enabled) return factory;
    if (factoryLenses.get(f)?.has(lens)) throw new SQLOrbitConfigError('this adapter factory already records into this SQLOrbit');
    // A MySQL adapter that may use mysql2: @sqlorbit/mysql2 would record the same queries process-wide.
    if (f.provider === 'mysql' && !NOT_MYSQL2.has(f.adapterName)) releases.add(lens.claims.claim(MYSQL_CLAIM, '@sqlorbit/prisma'));
    return wrapAdapterFactory(factory);
  };

  let unregister = (): void => undefined;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    openWindow = undefined;
    unregister();
    for (const release of releases) release();
    releases.clear();
  };
  unregister = lens.onClose(dispose);
  return { adapter, extension, stats: () => ({ ...stats }), dispose };
}

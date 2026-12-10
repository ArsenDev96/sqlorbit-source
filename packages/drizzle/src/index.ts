import { MYSQL_CLAIM, SQLOrbitConfigError, type SQLOrbit } from '@sqlorbit/core';
import { retainMysql2, type Mysql2QueryInfo } from '@sqlorbit/mysql2';
import { pgInstrumentationStats, retainPg } from '@sqlorbit/pg';
import { attachBetterSqlite3, isBetterSqlite3, type BetterSqlite3Stats } from './better-sqlite3';

export type { BetterSqlite3Stats } from './better-sqlite3';

/**
 * Drizzle ORM instrumentation.
 *
 * Drizzle's own hook, the `logger` option, is called before a statement runs
 * and reports neither its completion, its duration nor its failure. SQLOrbit
 * therefore records at the driver Drizzle sends each statement to, which it
 * finds through the database's public `$client`, and leaves Drizzle, its
 * logger and its configuration untouched:
 *
 *  - node-postgres (`drizzle-orm/node-postgres`): the `pg.Pool` or `pg.Client`
 *    is instrumented by `@sqlorbit/pg` (per-client `query` wrapping);
 *  - mysql2 (`drizzle-orm/mysql2`): recorded by `@sqlorbit/mysql2` through
 *    mysql2's `diagnostics_channel` tracing (process-wide, mysql2 >= 3.20.0);
 *  - better-sqlite3 (`drizzle-orm/better-sqlite3`): the `Database` instance's
 *    `prepare` is replaced and its statements are timed (see better-sqlite3.ts).
 *
 * Every statement Drizzle sends is recorded with the driver's timing and
 * errors: query builders, relational queries, `db.execute()` / raw `sql`,
 * prepared queries, batches and transaction statements (node-postgres and
 * mysql2 also BEGIN / COMMIT / ROLLBACK; better-sqlite3 not, see there).
 * A Drizzle cache hit sends nothing and records nothing.
 *
 * Other Drizzle drivers are refused with a SQLOrbitConfigError.
 */

/** Drizzle drivers SQLOrbit records. */
export type DrizzleDriver = 'node-postgres' | 'mysql2' | 'better-sqlite3';

export interface DrizzleInstrumentationOptions {
  /**
   * Engine label: selects the SQL dialect and error classifier and is shown in the dashboard.
   * Default: "postgres" (node-postgres), "mysql" (mysql2; pass "mariadb" for MariaDB), "sqlite" (better-sqlite3).
   */
  engine?: string;
  /** mysql2 only: record only queries for which this returns true (mysql2 instrumentation is process-wide). */
  filter?: (info: Mysql2QueryInfo) => boolean;
}

export interface DrizzleInstrumentationStats {
  driver: DrizzleDriver;
  engine: string;
  /** The package that records the statements. */
  recordedBy: '@sqlorbit/pg' | '@sqlorbit/mysql2' | '@sqlorbit/drizzle';
  /**
   * False when the application had already attached that driver instrumentation itself
   * (`instrumentPg`, `instrumentMysql2`): it is shared as it is (its options apply). Either way,
   * Drizzle holds it independently of the application: disposing either leaves the other recording.
   */
  attachedHere: boolean;
  /** better-sqlite3 only: this SQLOrbit's statement counters for the Database. */
  sqlite?: Readonly<BetterSqlite3Stats>;
}

/**
 * A Drizzle database (the value `drizzle(…)` returns). SQLOrbit reads its class's Drizzle kind and
 * its public `$client`.
 */
export type DrizzleDatabaseLike = object;

// Drizzle marks its classes with this registered symbol (`entityKind` in drizzle-orm/entity), 0.45 and 1.0.
const ENTITY_KIND = Symbol.for('drizzle:entityKind');

const DRIVERS: Readonly<Record<string, DrizzleDriver>> = {
  NodePgDatabase: 'node-postgres',
  MySql2Database: 'mysql2',
  BetterSQLite3Database: 'better-sqlite3',
};

const DEFAULT_ENGINE: Readonly<Record<DrizzleDriver, string>> = { 'node-postgres': 'postgres', mysql2: 'mysql', 'better-sqlite3': 'sqlite' };

/** One driver instrumentation shared by every Drizzle database on the same driver target and SQLOrbit. */
interface Attachment {
  users: number;
  release: () => void;
  stats: DrizzleInstrumentationStats;
}

// mysql2 tracing is process-wide: one attachment per SQLOrbit, keyed by this object.
const MYSQL2_PROCESS = {};
const attachments = new WeakMap<object, Map<SQLOrbit, Attachment>>();
const instrumented = new WeakMap<object, Map<SQLOrbit, { dispose: () => void; attachment: Attachment }>>();

/** The message of an error from another adapter, without SQLOrbitConfigError's own prefix. */
function reason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^SQLOrbit configuration error: /, '');
}

function kindOf(db: object): string | undefined {
  const kind = (db.constructor as unknown as Record<symbol, unknown> | undefined)?.[ENTITY_KIND];
  return typeof kind === 'string' ? kind : undefined;
}

function acquire(key: object, lens: SQLOrbit, create: () => Omit<Attachment, 'users'>): { attachment: Attachment; release: () => void } {
  let byLens = attachments.get(key);
  if (!byLens) attachments.set(key, (byLens = new Map()));
  let attachment = byLens.get(lens);
  if (!attachment) {
    attachment = { users: 0, ...create() };
    byLens.set(lens, attachment);
  }
  const a = attachment;
  const map = byLens;
  a.users++;
  let released = false;
  return {
    attachment: a,
    release: () => {
      if (released) return;
      released = true;
      if (--a.users > 0) return;
      if (map.get(lens) === a) map.delete(lens);
      a.release();
    },
  };
}

function attach(driver: DrizzleDriver, client: unknown, lens: SQLOrbit, engine: string, options: DrizzleInstrumentationOptions) {
  switch (driver) {
    case 'node-postgres': {
      const pool = client as object;
      return acquire(pool, lens, () => {
        // An instrumentation the application attached itself is shared; Drizzle takes its own hold on it.
        const attachedHere = !pgInstrumentationStats(pool, lens);
        let release: () => void;
        try {
          release = retainPg(pool, lens, { engine });
        } catch (error) {
          throw new SQLOrbitConfigError(`instrumentDrizzle(): the node-postgres database's $client is not a pg.Pool or pg.Client (${reason(error)})`);
        }
        return { release, stats: { driver, engine, recordedBy: '@sqlorbit/pg', attachedHere } };
      });
    }
    case 'mysql2':
      if (!client || typeof (client as { query?: unknown }).query !== 'function') {
        throw new SQLOrbitConfigError("instrumentDrizzle(): the mysql2 database's $client is not a mysql2 pool or connection");
      }
      return acquire(MYSQL2_PROCESS, lens, () => {
        // An instrumentation the application attached itself is shared; Drizzle takes its own hold on it.
        const attachedHere = lens.claims.holder(MYSQL_CLAIM) !== '@sqlorbit/mysql2';
        let release: () => void;
        try {
          release = retainMysql2(lens, { engine, ...(options.filter ? { filter: options.filter } : {}) });
        } catch (error) {
          if (error instanceof SQLOrbitConfigError) throw new SQLOrbitConfigError(`instrumentDrizzle() (mysql2 driver, recorded by @sqlorbit/mysql2): ${reason(error)}`);
          throw error;
        }
        return { release, stats: { driver, engine, recordedBy: '@sqlorbit/mysql2', attachedHere } };
      });
    case 'better-sqlite3': {
      if (!isBetterSqlite3(client)) {
        throw new SQLOrbitConfigError("instrumentDrizzle(): the better-sqlite3 database's $client is not a better-sqlite3 Database");
      }
      const database = client;
      return acquire(database, lens, () => {
        const attached = attachBetterSqlite3(database, lens, engine);
        return { release: attached.release, stats: { driver, engine, recordedBy: '@sqlorbit/drizzle', attachedHere: true, sqlite: attached.stats } };
      });
    }
  }
}

/**
 * Records the SQL statements of a Drizzle database (node-postgres, mysql2 or
 * better-sqlite3 driver) into `lens`, at the driver. Returns a function that
 * stops it (also called by `sqlOrbit.close()`). Idempotent per (database,
 * SQLOrbit); several Drizzle databases on the same pool, connection or
 * better-sqlite3 Database share one driver instrumentation and record each
 * statement once. Opens no connection, changes no Drizzle option and never
 * closes the client. Does nothing when SQLOrbit is disabled.
 *
 * Call it right after `drizzle(…)`, before queries run: pg clients already
 * checked out and better-sqlite3 statements already prepared are recorded only
 * once checked out or prepared again.
 *
 * Throws a SQLOrbitConfigError for other Drizzle drivers, for a database
 * created with `withReplicas()` (instrument `$primary` and each of
 * `$replicas`), and when the mysql2 driver would record the same queries as
 * another adapter on `lens` (`@sqlorbit/mikro-orm`, `@sqlorbit/prisma` with
 * a mysql2-based adapter).
 */
export function instrumentDrizzle(db: DrizzleDatabaseLike, lens: SQLOrbit, options: DrizzleInstrumentationOptions = {}): () => void {
  if (!db || typeof db !== 'object') throw new SQLOrbitConfigError('instrumentDrizzle() expects a Drizzle database');
  if (options.engine !== undefined && (typeof options.engine !== 'string' || options.engine === '')) {
    throw new SQLOrbitConfigError('engine must be a non-empty string');
  }
  if (options.filter !== undefined && typeof options.filter !== 'function') throw new SQLOrbitConfigError('filter must be a function');
  if (!lens.enabled) return () => undefined;

  const existing = instrumented.get(db)?.get(lens);
  if (existing) return existing.dispose;

  const replicas = db as { $primary?: unknown; $replicas?: unknown };
  if (replicas.$primary !== undefined && Array.isArray(replicas.$replicas)) {
    throw new SQLOrbitConfigError('instrumentDrizzle(): this database was created with withReplicas(); instrument db.$primary and each of db.$replicas instead');
  }
  const kind = kindOf(db);
  const driver = kind === undefined ? undefined : DRIVERS[kind];
  if (!driver) {
    throw new SQLOrbitConfigError(
      `instrumentDrizzle(): ${kind ? `the Drizzle driver behind ${kind}` : 'this object'} is not supported. Supported: drizzle-orm/node-postgres, drizzle-orm/mysql2 and drizzle-orm/better-sqlite3.`,
    );
  }
  const engine = (options.engine ?? DEFAULT_ENGINE[driver]).slice(0, 32);
  const { attachment, release } = attach(driver, (db as { $client?: unknown }).$client, lens, engine, options);

  let disposed = false;
  let unregister = (): void => undefined;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unregister();
    instrumented.get(db)?.delete(lens);
    release();
  };
  let byLens = instrumented.get(db);
  if (!byLens) instrumented.set(db, (byLens = new Map()));
  byLens.set(lens, { dispose, attachment });
  unregister = lens.onClose(dispose);
  return dispose;
}

/** How a Drizzle database is recorded into `lens`, or undefined when it is not instrumented for it. */
export function drizzleInstrumentationStats(db: DrizzleDatabaseLike, lens: SQLOrbit): DrizzleInstrumentationStats | undefined {
  const entry = db && typeof db === 'object' ? instrumented.get(db)?.get(lens) : undefined;
  if (!entry) return undefined;
  const { stats } = entry.attachment;
  return { ...stats, ...(stats.sqlite ? { sqlite: { ...stats.sqlite } } : {}) };
}

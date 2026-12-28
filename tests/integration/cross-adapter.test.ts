/**
 * Cross-adapter reliability: several SQLOrbit adapters on the same databases, connections and
 * SQLOrbit instances. Every combination runs the same workload in concurrent requests on small
 * pools, and every tagged statement must be recorded exactly once, by the expected adapter, for the
 * request that issued it. Unrelated queries with identical SQL text must stay visible. Failed
 * statements are recorded without their SQL (G1 / SRC-01): they are identified by request,
 * parameter count, adapter and failure group, never by SQL text.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import diagnosticsChannel from 'node:diagnostics_channel';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { sql as dsql } from 'drizzle-orm';
import { drizzle as drizzleBetterSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleMysql } from 'drizzle-orm/mysql2';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { knex } from 'knex';
import { CompiledQuery, Kysely, MysqlDialect, PostgresDialect, SqliteDialect, sql } from 'kysely';
import { createPool as createMysqlPool } from 'mysql2';
import { createConnection, createPool as createPromisePool } from 'mysql2/promise';
import pg from 'pg';
import { DataTypes, QueryTypes, Sequelize, type Options } from 'sequelize';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaPg } from '@prisma/adapter-pg';
import { DefaultLogger, EntitySchema, type LoggerOptions } from '@mikro-orm/core';
import { MikroORM as MariaDbMikroORM } from '@mikro-orm/mariadb';
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql';
import { MYSQL_CLAIM, SQLOrbit, SQLOrbitConfigError, type QueryEvent, type RequestContext } from '@sqlorbit/core';
import { drizzleInstrumentationStats, instrumentDrizzle } from '@sqlorbit/drizzle';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { instrumentKnex, knexInstrumentationStats } from '@sqlorbit/knex';
import { instrumentKysely } from '@sqlorbit/kysely';
import { instrumentMikroOrm } from '@sqlorbit/mikro-orm';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { instrumentPg, pgInstrumentationStats } from '@sqlorbit/pg';
import { instrumentPrisma } from '@sqlorbit/prisma';
import { instrumentSequelize, sequelizeInstrumentationStats } from '@sqlorbit/sequelize';
import { PG_SKIP_REASON, SKIP_REASON, randomToken, silentLogger, testDb, testPg } from '../support/db';
import { findLiterals } from '../support/literal-scan';

const GENERATED = process.env.SO_PRISMA_GENERATED ?? join(__dirname, '..', '..', '..', 'tests', '.prisma-generated');
type Client = any;
const prismaClient = (name: string): new (options: object) => Client => (require(join(GENERATED, name)) as { PrismaClient: new (options: object) => Client }).PrismaClient;

const pgConf = testPg();
const myConf = testDb();
const pgUrl = pgConf && `postgresql://${encodeURIComponent(pgConf.user)}:${encodeURIComponent(pgConf.password)}@${pgConf.host}:${pgConf.port}/${pgConf.database}`;
const pgPool = (max = 2) => new pg.Pool({ ...pgConf!, max });
const myOptions = () => ({ host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database });
const myPool = (max = 2) => createMysqlPool({ ...myOptions(), connectionLimit: max });
const endMyPool = (pool: ReturnType<typeof myPool>) => new Promise<void>((resolve) => pool.end(() => resolve()));

const newLens = (options = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();
const defaultLogger = (options: LoggerOptions) => new DefaultLogger(options);

/** Runs `work(i)` in `n` concurrent request scopes; returns the request contexts by index. */
async function concurrent(lens: SQLOrbit, n: number, work: (i: number) => Promise<unknown>): Promise<RequestContext[]> {
  const contexts = Array.from({ length: n }, (_, i) => lens.beginRequest('GET', `/r${i}`));
  await Promise.all(
    contexts.map((ctx, i) =>
      lens.context.run(ctx, async () => {
        try {
          await work(i);
        } finally {
          lens.endRequest(ctx, 200, '/r');
        }
      }),
    ),
  );
  return contexts;
}

/**
 * The alias a successful test statement carries (`AS b3`, `AS same`), or undefined. A failed statement's SQL is
 * withheld (G1 / SRC-01), so it carries none: failures are identified by their request and parameter count instead.
 */
const tagOf = (e: QueryEvent) => /\bAS ([a-z][a-z_]*\d*)\b/i.exec(e.info.sql)?.[1];

/** Stored in place of the SQL of every failed statement (WITHHELD_SQL in @sqlorbit/core). */
const WITHHELD = '/* failed statements: SQL withheld */';
const FAILURE_GROUP_FINGERPRINT = /^x[0-9a-f]{32}$/;
const FALLBACK_FINGERPRINT = `x${'0'.repeat(32)}`;

/** What SQLOrbit keeps of a failed statement: its failure group and allowlisted error metadata. */
interface ExpectedFailure {
  group: { dialect: string; statementType: string; category: string };
  error: { category: string; code: string; errno?: number };
}
/** The workload's failing statement (SELECT from a missing table), by the driver adapter that records it. */
const MISSING_TABLE: Record<string, ExpectedFailure> = {
  pg: { group: { dialect: 'postgres', statementType: 'SELECT', category: 'missing-object' }, error: { category: 'missing-object', code: '42P01' } },
  mysql2: { group: { dialect: 'mysql', statementType: 'SELECT', category: 'missing-object' }, error: { category: 'missing-object', code: 'ER_NO_SUCH_TABLE', errno: 1146 } },
  'better-sqlite3': { group: { dialect: 'sqlite', statementType: 'SELECT', category: 'unknown' }, error: { category: 'unknown', code: 'SQLITE_ERROR' } },
};

function assertWithheldFailure(e: QueryEvent, expected: ExpectedFailure, label: string): void {
  assert.deepEqual([e.success, e.info.sql, e.info.sqlWithheld], [false, WITHHELD, true], `${label}: recorded as failed, SQL withheld`);
  assert.match(e.info.fingerprint, FAILURE_GROUP_FINGERPRINT, `${label}: failure-group fingerprint`);
  assert.notEqual(e.info.fingerprint, FALLBACK_FINGERPRINT, `${label}: grouped`);
  assert.deepEqual(e.info.failureGroup, expected.group, `${label}: failure group`);
  assert.deepEqual({ category: e.error?.category, code: e.error?.code, ...(expected.error.errno === undefined ? {} : { errno: e.error?.errno }) }, expected.error, `${label}: error metadata`);
}

/** Every text SQLOrbit gives a reader: stored events (without the request object), the snapshot, row and request details. */
function everyChannel(lens: SQLOrbit): string {
  const recorded = events(lens);
  const fingerprints = [...new Set(recorded.map((e) => e.info.fingerprint))];
  const requests = [...new Set(recorded.flatMap((e) => (e.request ? [e.request.id] : [])))];
  return JSON.stringify([recorded.map(({ request: _r, ...e }) => e), lens.snapshot(), fingerprints.map((f) => lens.fingerprint(f)), requests.map((id) => lens.request(id))]);
}

/** Text of the failing statements (table, alias, parameter values) that must reach no reader. */
const FAILED_STATEMENT_TEXT = /xa_missing|xa-secret|\bAS f\d+\b/i;

/**
 * Request i's failing statement: a SELECT from a missing table with i parameters (request 0: none, as the statement
 * every request sent before failed SQL was withheld). Its SQL is withheld, so its parameter count, which SQLOrbit
 * keeps, is what ties a recorded failure to the request that sent it; the values themselves are never kept.
 */
const failingSql = (i: number, mark: (n: number) => string) =>
  `select 1 as f${i} from xa_missing${i === 0 ? '' : ` where name in (${Array.from({ length: i }, (_, k) => mark(k + 1)).join(', ')})`}`;
const failingValues = (i: number) => Array.from({ length: i }, (_, k) => `xa-secret-${i}-${k}`);
/** The same statement through Drizzle's sql template (its dialect writes the placeholders). */
const failingDrizzle = (i: number) =>
  i === 0 ? dsql.raw(failingSql(0, String)) : dsql`${dsql.raw(`select 1 as f${i} from xa_missing`)} where name in (${dsql.join(failingValues(i).map((v) => dsql`${v}`), dsql`, `)})`;

/**
 * One statement through a builder or ORM: `bound` (one parameter), `same` (no parameters; identical
 * text in every request), `fail` (rejects), `tx` (one statement in a committed transaction).
 */
interface Workload {
  bound(i: number): Promise<unknown>;
  same(): Promise<unknown>;
  fail(i: number): Promise<unknown>;
  tx(i: number): Promise<unknown>;
  /** An unrelated query with the text of `same`, straight through the driver. */
  raw(): Promise<unknown>;
}

const N = 12;

/**
 * Runs the workload in N concurrent requests (all started in the same tick) on 2-connection pools
 * and checks every tagged statement: recorded once, by `source`, as a success, for its own request;
 * `same` twice per request (the builder's and the unrelated one); nothing recorded by
 * `builderSource`; the application's results unchanged. Failed statements carry no SQL: exactly N
 * are recorded, each once, by `source`, withheld, in the failure group of a missing table, and the
 * one with i parameters for request i (which proves no two requests exchanged their failures);
 * each request's error and query counts match its recorded statements; no text of a failed
 * statement reaches any reader.
 *
 * `attribution: 'own-or-none'` (Prisma): a builder statement may instead be recorded without a
 * request when operations of several requests shared Prisma's batching window; it must never be
 * attributed to another request. Returns the number of such unattributed builder statements.
 */
async function verifyWorkload(lens: SQLOrbit, w: Workload, source: string, builderSource: string, attribution: 'exact' | 'own-or-none' = 'exact'): Promise<number> {
  let failures = 0;
  const contexts = await concurrent(lens, N, async (i) => {
    const [bound] = await Promise.all([
      w.bound(i),
      w.same(),
      w.raw(),
      w.fail(i).then(
        () => assert.fail('expected the failing statement to reject'),
        () => void failures++,
      ),
      w.tx(i),
    ]);
    assert.match(JSON.stringify(bound), new RegExp(`"b${i}":"?${i}"?`), 'the application receives its own result');
  });
  assert.equal(failures, N, 'every failing statement rejected for the application');
  const all = events(lens);
  assert.equal(all.filter((e) => e.source === builderSource).length, 0, `nothing recorded by ${builderSource}: the driver adapter records`);
  let unattributed = 0;
  const failed = all.filter((e) => !e.success);
  assert.equal(failed.length, N, `each failing statement recorded once, nothing else failed (got ${failed.length})`);
  for (let i = 0; i < N; i++) {
    for (const tag of [`b${i}`, `t${i}`]) {
      const tagged = all.filter((e) => tagOf(e) === tag);
      assert.equal(tagged.length, 1, `${tag} recorded once (got ${tagged.length})`);
      const owner = tagged[0]!.request;
      if (attribution === 'own-or-none' && owner === undefined) unattributed++;
      else assert.equal(owner, contexts[i], `${tag} attributed to its own request`);
      assert.equal(tagged[0]!.source, source);
      assert.equal(tagged[0]!.success, true, `${tag} success flag`);
    }
    // Request i's failing statement: the only failure with i parameters.
    const own = failed.filter((e) => e.paramCount === i);
    assert.equal(own.length, 1, `f${i} recorded once (got ${own.length})`);
    const f = own[0]!;
    assertWithheldFailure(f, MISSING_TABLE[source]!, `f${i}`);
    assert.equal(f.source, source, `f${i} recorded by ${source}`);
    if (attribution === 'own-or-none' && f.request === undefined) unattributed++;
    else assert.equal(f.request, contexts[i], `f${i} attributed to its own request`);
    const ctx = contexts[i]!;
    assert.equal(ctx.errorCount, failed.filter((e) => e.request === ctx).length, `request ${i}: error count`);
    assert.equal(ctx.errorCount, f.request === ctx ? 1 : 0, `request ${i}: its own failure only`);
    assert.equal(ctx.queryCount, all.filter((e) => e.request === ctx).length, `request ${i}: query count`);
    const same = all.filter((e) => tagOf(e) === 'same' && e.request === contexts[i]).length;
    if (attribution === 'exact') assert.equal(same, 2, `request ${i}: its builder query and its unrelated identical query`);
    else assert.ok(same === 1 || same === 2, `request ${i}: at least its unrelated identical query`);
  }
  const same = all.filter((e) => tagOf(e) === 'same');
  assert.equal(same.length, 2 * N);
  assert.ok(same.every((e) => e.request === undefined ? attribution === 'own-or-none' : contexts.includes(e.request)));
  if (attribution === 'exact') {
    assert.ok(all.filter((e) => tagOf(e) !== undefined).every((e) => e.request !== undefined), 'no tagged statement unattributed');
    assert.ok(failed.every((e) => e.request !== undefined), 'no failed statement unattributed');
  }
  assert.equal(lens.snapshot().summary.errorQueries, N);
  assert.doesNotMatch(everyChannel(lens), FAILED_STATEMENT_TEXT, 'no text of a failed statement reaches a reader');
  return unattributed;
}

// ---------------------------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------------------------

describe('cross-adapter: builders and ORMs with @sqlorbit/pg (PostgreSQL)', { skip: pgConf ? false : PG_SKIP_REASON }, () => {
  let raw: pg.Pool;
  before(async () => {
    const setup = pgPool();
    await setup.query('drop table if exists pl_tag; drop table if exists pl_item');
    await setup.query('create table pl_item (id int primary key, name varchar(50) not null unique, secret varchar(50))');
    await setup.query('create table pl_tag (id int primary key, item_id int not null references pl_item(id), label varchar(50) not null)');
    await setup.query("insert into pl_item select g, 'item-' || g, 'hunter2-' || g from generate_series(1, 30) g");
    await setup.end();
  });
  after(async () => {
    const setup = pgPool();
    await setup.query('drop table pl_tag; drop table pl_item');
    await setup.end();
  });

  const rawPool = (lens: SQLOrbit) => {
    raw = pgPool(1);
    instrumentPg(raw, lens);
    return raw;
  };

  it('Knex + pg: concurrent requests, identical SQL, failures, transactions', async () => {
    const lens = newLens();
    const db = knex({ client: 'pg', connection: { ...pgConf! }, pool: { min: 0, max: 2, afterCreate: (c: pg.Client, done: (e: null, c: pg.Client) => void) => (instrumentPg(c, lens), done(null, c)) } });
    instrumentKnex(db, lens);
    const other = rawPool(lens);
    try {
      await verifyWorkload(lens, {
        bound: (i) => db.raw(`select ?::int as b${i}`, [i]),
        same: () => db.raw('select 1 as same'),
        fail: (i) => db.raw(failingSql(i, () => '?'), failingValues(i)),
        tx: (i) => db.transaction((trx) => trx.raw(`select ?::int as t${i}`, [i])),
        raw: () => other.query('select 1 as same'),
      }, 'pg', 'knex');
      assert.equal(knexInstrumentationStats(db, lens)?.handedOff, 4 * N);
    } finally {
      lens.close();
      await other.end();
      await db.destroy();
    }
  });

  it('Sequelize + pg: concurrent requests, identical SQL (text hand-off), failures, transactions', async () => {
    const lens = newLens();
    const sequelize = new Sequelize({ dialect: 'postgres', ...{ host: pgConf!.host, port: pgConf!.port, username: pgConf!.user, password: pgConf!.password, database: pgConf!.database }, logging: false, pool: { min: 0, max: 2 } });
    sequelize.addHook('afterConnect', (connection) => void instrumentPg(connection as pg.Client, lens));
    instrumentSequelize(sequelize, lens);
    const other = rawPool(lens);
    try {
      await verifyWorkload(lens, {
        bound: (i) => sequelize.query(`select $1::int as b${i}`, { bind: [i], type: QueryTypes.SELECT }),
        same: () => sequelize.query('select 1 as same', { type: QueryTypes.SELECT }),
        fail: (i) => (i === 0 ? sequelize.query(failingSql(0, String)) : sequelize.query(failingSql(i, (n) => `$${n}`), { bind: failingValues(i) })),
        tx: (i) => sequelize.transaction((t) => sequelize.query(`select $1::int as t${i}`, { bind: [i], transaction: t, type: QueryTypes.SELECT })),
        raw: () => other.query('select 1 as same'),
      }, 'pg', 'sequelize');
      assert.equal(sequelizeInstrumentationStats(sequelize, lens)?.recorded, 0);
    } finally {
      lens.close();
      await other.end();
      await sequelize.close();
    }
  });

  it("an unrelated driver query with identical text never takes a builder's offer (Sequelize connections not instrumented)", async () => {
    const lens = newLens();
    const sequelize = new Sequelize({ dialect: 'postgres', host: pgConf!.host, port: pgConf!.port, username: pgConf!.user, password: pgConf!.password, database: pgConf!.database, logging: false });
    instrumentSequelize(sequelize, lens);
    const other = new pg.Client({ ...pgConf! });
    await other.connect();
    instrumentPg(other, lens);
    // The same SQL, sent by the application on its own instrumented client at every microtask depth
    // around Sequelize's dispatch: one of these runs after Sequelize's offer and before its expiry.
    const spray = (depths: number) =>
      Array.from({ length: depths + 1 }, (_, d) => {
        let p: Promise<unknown> = Promise.resolve();
        for (let i = 0; i < d; i++) p = p.then(() => undefined);
        return p.then(() => other.query('select 1 as same'));
      });
    try {
      await sequelize.query('select 0 as warmup');
      for (let trial = 0; trial < 3; trial++) {
        lens.reset();
        await Promise.all([sequelize.query('select 1 as same', { type: QueryTypes.SELECT }), ...spray(80)]);
        assert.equal(events(lens).filter((e) => e.source === 'sequelize').length, 1, "Sequelize's own statement is recorded (by Sequelize)");
        assert.equal(events(lens).filter((e) => e.source === 'pg').length, 81, 'every unrelated statement is recorded once');
      }
    } finally {
      lens.close();
      await other.end();
      await sequelize.close();
    }
  });

  it('Kysely + pg: concurrent requests, identical SQL, failures, transactions', async () => {
    const lens = newLens();
    const pool = pgPool(2);
    instrumentPg(pool, lens);
    const so = instrumentKysely(lens);
    const db = new Kysely<any>({ dialect: so.dialect(new PostgresDialect({ pool })) });
    const other = rawPool(lens);
    try {
      await verifyWorkload(lens, {
        bound: (i) => sql`select ${i}::int as ${sql.raw(`b${i}`)}`.execute(db),
        same: () => sql`select 1 as same`.execute(db),
        fail: (i) => db.executeQuery(CompiledQuery.raw(failingSql(i, (n) => `$${n}`), failingValues(i))),
        tx: (i) => db.transaction().execute((trx) => sql`select ${i}::int as ${sql.raw(`t${i}`)}`.execute(trx)),
        raw: () => other.query('select 1 as same'),
      }, 'pg', 'kysely');
      assert.equal(so.stats().recorded, 0);
    } finally {
      lens.close();
      await other.end();
      await db.destroy();
    }
  });

  it('Drizzle (node-postgres): concurrent requests, identical SQL, failures, transactions', async () => {
    const lens = newLens();
    const pool = pgPool(2);
    const db = drizzlePg({ client: pool });
    instrumentDrizzle(db, lens);
    try {
      // The application's own queries on Drizzle's pool are the unrelated ones.
      await verifyWorkload(lens, {
        bound: (i) => db.execute(dsql`select ${i}::int as ${dsql.raw(`b${i}`)}`),
        same: () => db.execute(dsql`select 1 as same`),
        fail: (i) => db.execute(failingDrizzle(i)),
        tx: (i) => db.transaction((tx) => tx.execute(dsql`select ${i}::int as ${dsql.raw(`t${i}`)}`)),
        raw: () => pool.query('select 1 as same'),
      }, 'pg', 'drizzle');
    } finally {
      lens.close();
      await pool.end();
    }
  });

  it('Prisma + pg: concurrent requests, identical SQL, failures, transactions (scoped hand-off)', async () => {
    const lens = newLens();
    const pool = pgPool(2);
    instrumentPg(pool, lens);
    const so = instrumentPrisma(lens);
    const PrismaClient = prismaClient('pg');
    const prisma = new PrismaClient({ adapter: so.adapter(new PrismaPg(pool)) }).$extends(so.extension);
    const other = rawPool(lens);
    try {
      await verifyWorkload(lens, {
        bound: (i) => prisma.$queryRawUnsafe(`select $1::int as b${i}`, i),
        same: () => prisma.$queryRawUnsafe('select 1 as same'),
        fail: (i) => prisma.$queryRawUnsafe(failingSql(i, (n) => `$${n}`), ...failingValues(i)),
        tx: (i) => prisma.$transaction((tx: Client) => tx.$queryRawUnsafe(`select $1::int as t${i}`, i)),
        raw: () => other.query('select 1 as same'),
      }, 'pg', 'prisma', 'own-or-none');
      assert.equal(so.stats().recorded, 0);
      assert.equal(so.stats().handedOff, 5 * N, "four statements and the transaction's COMMIT per request");
      // Requests that start in separate event-loop turns (as HTTP requests do) are attributed exactly.
      lens.reset();
      const contexts = Array.from({ length: N }, (_, i) => lens.beginRequest('GET', `/s${i}`));
      const running: Array<Promise<unknown>> = [];
      for (let i = 0; i < N; i++) {
        await new Promise((resolve) => setImmediate(resolve));
        running.push(lens.context.run(contexts[i]!, async () => await prisma.$queryRawUnsafe(`select $1::int as s${i}`, i)));
      }
      await Promise.all(running);
      for (let i = 0; i < N; i++) assert.equal(events(lens).find((e) => tagOf(e) === `s${i}`)?.request, contexts[i], `s${i} attributed exactly`);
    } finally {
      lens.close();
      await other.end();
      await prisma.$disconnect();
      await pool.end();
    }
  });

  it("Prisma batches findUnique across requests: never attributed to the wrong request; one request's batch keeps its owner", async () => {
    const lens = newLens();
    const pool = pgPool(2);
    instrumentPg(pool, lens);
    const so = instrumentPrisma(lens);
    const PrismaClient = prismaClient('pg');
    const prisma = new PrismaClient({ adapter: so.adapter(new PrismaPg(pool)) }).$extends(so.extension);
    try {
      await prisma.item.findUnique({ where: { id: 1 } }); // connect and warm up outside any request
      lens.reset();
      // All requests call findUnique in the same tick: Prisma merges them into one statement.
      const contexts = await concurrent(lens, 6, async (i) => {
        const item = await prisma.item.findUnique({ where: { id: i + 1 } });
        assert.equal(item.name, `item-${i + 1}`);
      });
      const merged = events(lens).filter((e) => /FROM "public"\."pl_item"/.test(e.info.sql));
      assert.ok(merged.length >= 1);
      for (const e of merged) assert.equal(e.request, undefined, 'a statement serving several requests is recorded without a request');
      for (const ctx of contexts) assert.equal(ctx.queryCount, 0);
      // One request alone: its own statement.
      lens.reset();
      const [alone] = await concurrent(lens, 1, () => prisma.item.findUnique({ where: { id: 3 } }));
      assert.ok(events(lens).length >= 1 && events(lens).every((e) => e.request === alone));
    } finally {
      lens.close();
      await prisma.$disconnect();
      await pool.end();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// MariaDB (mysql2)
// ---------------------------------------------------------------------------------------------

describe('cross-adapter: builders and ORMs with @sqlorbit/mysql2 (MariaDB)', { skip: myConf ? false : SKIP_REASON }, () => {
  it('Knex + mysql2: concurrent requests, identical SQL, failures, transactions', async () => {
    const lens = newLens();
    instrumentMysql2(lens, { engine: 'mariadb' });
    const db = knex({ client: 'mysql2', connection: myOptions(), pool: { min: 0, max: 2 } });
    instrumentKnex(db, lens);
    const other = myPool(1);
    try {
      await verifyWorkload(lens, {
        bound: (i) => db.raw(`select ? as b${i}`, [i]),
        same: () => db.raw('select 1 as same'),
        fail: (i) => db.raw(failingSql(i, () => '?'), failingValues(i)),
        tx: (i) => db.transaction((trx) => trx.raw(`select ? as t${i}`, [i])),
        raw: () => other.promise().query('select 1 as same'),
      }, 'mysql2', 'knex');
    } finally {
      lens.close();
      await endMyPool(other);
      await db.destroy();
    }
  });

  it('Sequelize + mysql2: concurrent requests, identical SQL (text hand-off), failures, transactions', async () => {
    const lens = newLens();
    instrumentMysql2(lens, { engine: 'mariadb' });
    const sequelize = new Sequelize({ dialect: 'mysql', host: myConf!.host, port: myConf!.port, username: myConf!.username, password: myConf!.password, database: myConf!.database, logging: false, pool: { min: 0, max: 2 } });
    instrumentSequelize(sequelize, lens);
    const other = myPool(1);
    try {
      await verifyWorkload(lens, {
        bound: (i) => sequelize.query(`select $1 as b${i}`, { bind: [i], type: QueryTypes.SELECT }),
        same: () => sequelize.query('select 1 as same', { type: QueryTypes.SELECT }),
        fail: (i) => (i === 0 ? sequelize.query(failingSql(0, String)) : sequelize.query(failingSql(i, (n) => `$${n}`), { bind: failingValues(i) })),
        tx: (i) => sequelize.transaction((t) => sequelize.query(`select $1 as t${i}`, { bind: [i], transaction: t, type: QueryTypes.SELECT })),
        raw: () => other.promise().query('select 1 as same'),
      }, 'mysql2', 'sequelize');
    } finally {
      lens.close();
      await endMyPool(other);
      await sequelize.close();
    }
  });

  it('Kysely + mysql2: concurrent requests, identical SQL, failures, transactions', async () => {
    const lens = newLens();
    instrumentMysql2(lens, { engine: 'mariadb' });
    const pool = myPool(2);
    const so = instrumentKysely(lens);
    const db = new Kysely<any>({ dialect: so.dialect(new MysqlDialect({ pool })) });
    const other = myPool(1);
    try {
      await verifyWorkload(lens, {
        bound: (i) => sql`select ${i} as ${sql.raw(`b${i}`)}`.execute(db),
        same: () => sql`select 1 as same`.execute(db),
        fail: (i) => db.executeQuery(CompiledQuery.raw(failingSql(i, () => '?'), failingValues(i))),
        tx: (i) => db.transaction().execute((trx) => sql`select ${i} as ${sql.raw(`t${i}`)}`.execute(trx)),
        raw: () => other.promise().query('select 1 as same'),
      }, 'mysql2', 'kysely');
    } finally {
      lens.close();
      await endMyPool(other);
      await db.destroy();
    }
  });

  it('Drizzle (mysql2): concurrent requests, identical SQL, failures, transactions', async () => {
    const lens = newLens();
    const pool = myPool(2);
    const db = drizzleMysql({ client: pool.promise() } as never) as any;
    instrumentDrizzle(db, lens, { engine: 'mariadb' });
    try {
      await verifyWorkload(lens, {
        bound: (i) => db.execute(dsql`select ${i} as ${dsql.raw(`b${i}`)}`),
        same: () => db.execute(dsql`select 1 as same`),
        fail: (i) => db.execute(failingDrizzle(i)),
        tx: (i) => db.transaction((tx: any) => tx.execute(dsql`select ${i} as ${dsql.raw(`t${i}`)}`)),
        raw: () => pool.promise().query('select 1 as same'),
      }, 'mysql2', 'drizzle');
    } finally {
      lens.close();
      await endMyPool(pool);
    }
  });

  it('Prisma (mariadb driver) next to @sqlorbit/mysql2: allowed (different drivers), each statement recorded once', async () => {
    const lens = newLens();
    instrumentMysql2(lens, { engine: 'mariadb' });
    const so = instrumentPrisma(lens);
    const PrismaClient = prismaClient('mysql');
    const prisma = new PrismaClient({ adapter: so.adapter(new PrismaMariaDb({ ...myOptions(), connectionLimit: 2 })) }).$extends(so.extension);
    const other = myPool(1);
    try {
      const contexts = await concurrent(lens, N, async (i) => {
        await Promise.all([prisma.$queryRawUnsafe(`select ? as b${i}`, i), prisma.$queryRawUnsafe('select 1 as same'), other.promise().query('select 1 as same')]);
      });
      // All requests start in the same tick: Prisma's statements are attributed to their own
      // request or, when operations shared a batching window, to none; mysql2's always exactly.
      for (let i = 0; i < N; i++) {
        const b = events(lens).filter((e) => tagOf(e) === `b${i}`);
        assert.equal(b.length, 1);
        assert.equal(b[0]!.source, 'prisma');
        assert.ok(b[0]!.request === contexts[i] || b[0]!.request === undefined);
        const same = events(lens).filter((e) => tagOf(e) === 'same' && e.request === contexts[i]);
        assert.ok(same.some((e) => e.source === 'mysql2'));
        assert.ok(same.every((e) => e.source === 'mysql2' || e.source === 'prisma'));
      }
      const same = events(lens).filter((e) => tagOf(e) === 'same');
      assert.equal(same.filter((e) => e.source === 'prisma').length, N, "each of Prisma's statements once");
      assert.equal(same.filter((e) => e.source === 'mysql2').length, N, 'each unrelated mysql2 query once');
    } finally {
      lens.close();
      await endMyPool(other);
      await prisma.$disconnect();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// SQLite (better-sqlite3)
// ---------------------------------------------------------------------------------------------

describe('cross-adapter: SQLite (better-sqlite3)', () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'so-xa-'));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('Kysely and two Drizzle databases on one better-sqlite3 Database: each statement once, per request; disposing one keeps the others', async () => {
    const lens = newLens();
    const database = new Database(join(dir, 'a.db'));
    database.exec('create table item (id integer primary key, name text)');
    const d1 = drizzleBetterSqlite({ client: database });
    const d2 = drizzleBetterSqlite({ client: database });
    const disposeD1 = instrumentDrizzle(d1, lens);
    instrumentDrizzle(d2, lens);
    const so = instrumentKysely(lens);
    // Kysely reaches the Database through this pass-through. A statement that fails to compile is recorded during
    // prepare(), synchronously: the pass-through notes which request (by the alias it sent) each failed event recorded
    // there belongs to. SQLOrbit withholds the SQL of failed statements, so this is the only way to tell them apart.
    const sentBy = new Map<QueryEvent, number>();
    const kyDatabase = {
      prepare(text: string) {
        const before = events(lens).length;
        try {
          return database.prepare(text);
        } catch (error) {
          const sender = Number(/\bas f(\d+)\b/.exec(text)?.[1]);
          for (const e of events(lens).slice(before)) if (!e.success) sentBy.set(e, sender);
          throw error;
        }
      },
      close: () => database.close(),
    };
    const ky = new Kysely<any>({ dialect: so.dialect(new SqliteDialect({ database: kyDatabase as never })) });
    try {
      const contexts = await concurrent(lens, N, async (i) => {
        await sql`insert into item (id, name) values (${i + 1}, ${`n${i}`})`.execute(ky);
        await sql`select ${i} as ${sql.raw(`k${i}`)}`.execute(ky);
        d1.all(dsql`select ${i} as ${dsql.raw(`d${i}`)}`);
        d2.all(dsql`select 1 as same`);
        database.prepare('select 1 as same').all(); // the application's own statement, same text
        await assert.rejects(sql`select 1 as ${sql.raw(`f${i}`)} from xa_missing`.execute(ky));
      });
      const failed = events(lens).filter((e) => !e.success);
      assert.equal(failed.length, N, `each failing statement recorded once, nothing else failed (got ${failed.length})`);
      for (let i = 0; i < N; i++) {
        for (const tag of [`k${i}`, `d${i}`]) {
          const tagged = events(lens).filter((e) => tagOf(e) === tag);
          assert.equal(tagged.length, 1, `${tag} once`);
          assert.equal(tagged[0]!.request, contexts[i]);
          assert.equal(tagged[0]!.success, true);
        }
        const own = failed.filter((e) => e.request === contexts[i]);
        assert.equal(own.length, 1, `f${i} once, for its own request (got ${own.length})`);
        assertWithheldFailure(own[0]!, MISSING_TABLE['better-sqlite3']!, `f${i}`);
        assert.equal(own[0]!.source, 'better-sqlite3', `f${i} recorded by the Database recorder`);
        assert.equal(sentBy.get(own[0]!), i, `f${i}: the failure recorded for request ${i} is the statement it sent`);
        assert.equal(contexts[i]!.errorCount, 1, `request ${i}: error count`);
        assert.equal(contexts[i]!.queryCount, events(lens).filter((e) => e.request === contexts[i]).length, `request ${i}: query count`);
        assert.equal(events(lens).filter((e) => tagOf(e) === 'same' && e.request === contexts[i]).length, 2);
      }
      assert.equal(sentBy.size, N, 'each failing prepare() recorded one failed event');
      assert.equal(lens.snapshot().summary.errorQueries, N);
      assert.doesNotMatch(everyChannel(lens), FAILED_STATEMENT_TEXT, 'no text of a failed statement reaches a reader');
      assert.equal(events(lens).filter((e) => e.source === 'kysely').length, 0, "Kysely's statements are taken over by the Database recorder");
      assert.equal(so.stats().handedOff, 3 * N);
      // Disposing one Drizzle database leaves the shared recorder for the other and for Kysely.
      disposeD1();
      lens.reset();
      d2.all(dsql`select 2 as after_dispose`);
      await sql`select 3 as after_dispose_k`.execute(ky);
      assert.deepEqual(events(lens).map((e) => e.source), ['better-sqlite3', 'better-sqlite3']);
      assert.equal(drizzleInstrumentationStats(d1, lens), undefined);
      assert.ok(drizzleInstrumentationStats(d2, lens));
    } finally {
      lens.close();
      await ky.destroy();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Unsupported and conflicting combinations
// ---------------------------------------------------------------------------------------------

describe('cross-adapter: conflicting combinations are refused deterministically', () => {
  it('MikroORM (MySQL/MariaDB) and @sqlorbit/mysql2, in either order, also through Drizzle and Prisma; released claims allow the other', () => {
    const configError = (fn: () => unknown, message: RegExp) => assert.throws(fn, (e: unknown) => e instanceof SQLOrbitConfigError && message.test((e as Error).message));
    const a = newLens();
    const so = instrumentMikroOrm(a, { engine: 'mariadb', loggerFactory: defaultLogger });
    configError(() => instrumentMysql2(a), /@sqlorbit\/mysql2 cannot be attached: @sqlorbit\/mikro-orm already records MySQL\/MariaDB queries on this SQLOrbit.*Use one of them/);
    const fakeMysqlAdapter = { provider: 'mysql', adapterName: '@prisma/adapter-mysql2-like', connect: async () => ({}) };
    configError(() => instrumentPrisma(a).adapter(fakeMysqlAdapter), /@sqlorbit\/prisma cannot be attached: @sqlorbit\/mikro-orm/);
    if (myConf) {
      const pool = myPool(1);
      const db = drizzleMysql({ client: pool.promise() } as never) as object;
      configError(() => instrumentDrizzle(db, a), /instrumentDrizzle\(\) \(mysql2 driver, recorded by @sqlorbit\/mysql2\): @sqlorbit\/mysql2 cannot be attached/);
      void endMyPool(pool);
    }
    assert.equal(a.claims.holder(MYSQL_CLAIM), '@sqlorbit/mikro-orm');
    so.dispose();
    assert.equal(a.claims.holder(MYSQL_CLAIM), undefined, 'disposing MikroORM releases the claim');
    const disposeMysql2 = instrumentMysql2(a);
    assert.equal(a.claims.holder(MYSQL_CLAIM), '@sqlorbit/mysql2');
    // Reverse order.
    assert.throws(() => instrumentMikroOrm(a, { engine: 'mysql', loggerFactory: defaultLogger }), /@sqlorbit\/mikro-orm cannot be attached: @sqlorbit\/mysql2 already records/);
    disposeMysql2();
    // PostgreSQL MikroORM claims nothing.
    const b = newLens();
    instrumentMysql2(b);
    assert.doesNotThrow(() => instrumentMikroOrm(b, { engine: 'postgresql', loggerFactory: defaultLogger }));
    a.close();
    b.close();
  });

  it('a failed attachment installs nothing: no listener, subscriber, wrapper or claim is left behind', () => {
    const lens = newLens();
    instrumentMikroOrm(lens, { engine: 'mysql', loggerFactory: defaultLogger });
    const queryChannel = diagnosticsChannel.tracingChannel('mysql2:query') as unknown as { hasSubscribers: boolean };
    assert.equal(queryChannel.hasSubscribers, false);
    assert.throws(() => instrumentMysql2(lens), SQLOrbitConfigError);
    assert.equal(queryChannel.hasSubscribers, false, 'refused mysql2 instrumentation subscribed nothing');
    assert.throws(() => instrumentPg({ query() {} }, lens), SQLOrbitConfigError);
    assert.throws(() => instrumentKysely(lens).dialect({} as never), SQLOrbitConfigError);
    lens.close();
    assert.equal(lens.claims.holder(MYSQL_CLAIM), undefined);
  });
});

// ---------------------------------------------------------------------------------------------
// Several adapters on one SQLOrbit, real HTTP requests, lifecycle
// ---------------------------------------------------------------------------------------------

describe('cross-adapter: six adapters on one SQLOrbit behind a real HTTP server', { skip: pgConf && myConf ? false : `${PG_SKIP_REASON}; ${SKIP_REASON}` }, () => {
  it('attributes every statement to its HTTP request; disposing adapters one by one leaves the others recording; close() removes the rest', async () => {
    const lens = newLens();
    const dir = mkdtempSync(join(tmpdir(), 'so-xa-http-'));
    const pgRaw = pgPool(2);
    const knexClients: pg.Client[] = [];
    const knexPg = knex({ client: 'pg', connection: { ...pgConf! }, pool: { min: 0, max: 2, afterCreate: (c: pg.Client, done: (e: null, c: pg.Client) => void) => (knexClients.push(c), instrumentPg(c, lens), done(null, c)) } });
    const kyPool = pgPool(2);
    const myRaw = myPool(2);
    const sqlite = new Database(join(dir, 'h.db'));
    const disposePgRaw = instrumentPg(pgRaw, lens);
    const disposeKyPg = instrumentPg(kyPool, lens);
    const disposeMysql2 = instrumentMysql2(lens, { engine: 'mariadb' });
    const disposeKnex = instrumentKnex(knexPg, lens);
    const kql = instrumentKysely(lens);
    const ky = new Kysely<any>({ dialect: kql.dialect(new PostgresDialect({ pool: kyPool })) });
    const seq = new Sequelize({ dialect: 'mysql', host: myConf!.host, port: myConf!.port, username: myConf!.username, password: myConf!.password, database: myConf!.database, logging: false, pool: { min: 0, max: 2 } });
    const disposeSeq = instrumentSequelize(seq, lens);
    const dz = drizzleBetterSqlite({ client: sqlite });
    const disposeDz = instrumentDrizzle(dz, lens);
    const http = createSQLOrbitHttp(lens, { auth: { token: randomToken() }, logger: { info() {}, warn() {}, error() {} } });
    const ids = new Map<number, string>();
    const server: Server = createServer((req, res) =>
      http.trackRequest(req, res, async () => {
        const i = Number(/\/(\d+)$/.exec(req.url ?? '')?.[1]);
        const id = lens.context.current()?.id; // none after close(): the scope is not opened
        if (id !== undefined) ids.set(i, id);
        await Promise.all([
          pgRaw.query(`select $1::int as p${i}`, [i]),
          knexPg.raw(`select ?::int as k${i}`, [i]),
          sql`select ${i}::int as ${sql.raw(`y${i}`)}`.execute(ky),
          seq.query(`select $1 as s${i}`, { bind: [i], type: QueryTypes.SELECT }),
          myRaw.promise().query(`select ? as m${i}`, [i]),
        ]);
        dz.all(dsql`select ${i} as ${dsql.raw(`z${i}`)}`);
        res.end('ok');
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const get = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path, agent: false }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
        req.on('error', reject);
        req.end();
      });
    const sources = { p: 'pg', k: 'pg', y: 'pg', s: 'mysql2', m: 'mysql2', z: 'better-sqlite3' } as Record<string, string>;
    const check = (from: number, to: number, expect: Record<string, string>) => {
      for (let i = from; i < to; i++) {
        for (const [prefix, source] of Object.entries(expect)) {
          const tagged = events(lens).filter((e) => tagOf(e) === `${prefix}${i}`);
          assert.equal(tagged.length, 1, `${prefix}${i} once`);
          assert.equal(tagged[0]!.source, source, `${prefix}${i} source`);
          assert.equal(tagged[0]!.request?.id, ids.get(i), `${prefix}${i} attributed to its HTTP request`);
        }
      }
    };
    try {
      assert.deepEqual(await Promise.all(Array.from({ length: 16 }, (_, i) => get(`/x/${i}`))), Array(16).fill(200));
      check(0, 16, sources);

      // Builder adapters disposed first: the driver adapters keep recording those queries, once.
      lens.reset();
      disposeKnex();
      disposeSeq();
      disposeDz();
      await Promise.all(Array.from({ length: 4 }, (_, i) => get(`/x/${100 + i}`)));
      check(100, 104, { p: 'pg', k: 'pg', y: 'pg', s: 'mysql2', m: 'mysql2' });
      assert.equal(knexInstrumentationStats(knexPg, lens), undefined);
      assert.equal(events(lens).filter((e) => /^z\d+$/.test(tagOf(e) ?? '')).length, 0, 'Drizzle disposed: SQLite statements no longer recorded');

      // Driver adapters disposed under a live builder adapter: Kysely records its own queries again
      // (not lost, not doubled); queries with no adapter left are not recorded.
      lens.reset();
      disposeMysql2();
      disposePgRaw();
      disposeKyPg();
      await Promise.all(Array.from({ length: 4 }, (_, i) => get(`/x/${200 + i}`)));
      check(200, 204, { k: 'pg', y: 'kysely' });
      assert.equal(events(lens).filter((e) => /^(p|s|m)\d+$/.test(tagOf(e) ?? '')).length, 0);
      assert.equal((diagnosticsChannel.tracingChannel('mysql2:query') as unknown as { hasSubscribers: boolean }).hasSubscribers, false);

      lens.close();
      assert.equal(pgInstrumentationStats(kyPool, lens), undefined);
      // Everything keeps working after close, and nothing is recorded.
      assert.deepEqual(await Promise.all(Array.from({ length: 4 }, (_, i) => get(`/x/${400 + i}`))), Array(4).fill(200));
      assert.equal(events(lens).filter((e) => Number(/\d+$/.exec(tagOf(e) ?? '')?.[0]) >= 400).length, 0);
      assert.equal(knexPg.listenerCount('query'), 0, 'no Knex listener left');
      for (const client of knexClients) assert.equal(Object.prototype.hasOwnProperty.call(client, 'query'), false, 'pg client.query restored');
    } finally {
      lens.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await ky.destroy();
      await knexPg.destroy();
      await pgRaw.end();
      await endMyPool(myRaw);
      await seq.close();
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Shared driver instrumentation: Drizzle and the application
// ---------------------------------------------------------------------------------------------

const hasMysql2Subscribers = () => (diagnosticsChannel.tracingChannel('mysql2:query') as unknown as { hasSubscribers: boolean }).hasSubscribers;

describe('cross-adapter: Drizzle and the application share driver instrumentation', () => {
  for (const order of ['Drizzle first', 'application first'] as const) {
    it(`node-postgres, ${order}: each side's dispose leaves the other side recording`, { skip: pgConf ? false : PG_SKIP_REASON }, async () => {
      for (const disposer of ['drizzle', 'application'] as const) {
        const lens = newLens();
        const pool = pgPool(1);
        const db = drizzlePg({ client: pool });
        let disposeDrizzle: () => void;
        let disposeApp: () => void;
        if (order === 'Drizzle first') {
          disposeDrizzle = instrumentDrizzle(db, lens);
          disposeApp = instrumentPg(pool, lens);
        } else {
          disposeApp = instrumentPg(pool, lens);
          disposeDrizzle = instrumentDrizzle(db, lens);
        }
        try {
          await db.execute(dsql`select 1 as both_on`);
          assert.equal(events(lens).length, 1, 'shared: recorded once');
          if (disposer === 'drizzle') {
            disposeDrizzle();
            await pool.query('select 1 as app_after');
            assert.deepEqual(events(lens).map(tagOf), ['both_on', 'app_after'], "the application's instrumentPg still records after Drizzle was disposed");
          } else {
            disposeApp();
            await db.execute(dsql`select 1 as drizzle_after`);
            assert.deepEqual(events(lens).map(tagOf), ['both_on', 'drizzle_after'], 'Drizzle still records after the application disposed its instrumentPg');
          }
          disposeApp();
          disposeDrizzle();
          await pool.query('select 1 as none_after');
          assert.equal(events(lens).filter((e) => tagOf(e) === 'none_after').length, 0, 'both released: nothing recorded');
          assert.equal(pgInstrumentationStats(pool, lens), undefined);
        } finally {
          lens.close();
          await pool.end();
        }
      }
    });

    it(`mysql2, ${order}: each side's dispose leaves the other side recording`, { skip: myConf ? false : SKIP_REASON }, async () => {
      for (const disposer of ['drizzle', 'application'] as const) {
        const lens = newLens();
        const pool = myPool(1);
        const db = drizzleMysql({ client: pool.promise() } as never) as any;
        let disposeDrizzle: () => void;
        let disposeApp: () => void;
        if (order === 'Drizzle first') {
          disposeDrizzle = instrumentDrizzle(db, lens);
          disposeApp = instrumentMysql2(lens);
        } else {
          disposeApp = instrumentMysql2(lens);
          disposeDrizzle = instrumentDrizzle(db, lens);
        }
        try {
          await db.execute(dsql`select 1 as both_on`);
          assert.equal(events(lens).length, 1, 'shared: recorded once');
          if (disposer === 'drizzle') {
            disposeDrizzle();
            await pool.promise().query('select 1 as app_after');
            assert.deepEqual(events(lens).map(tagOf), ['both_on', 'app_after'], "the application's instrumentMysql2 still records after Drizzle was disposed");
          } else {
            disposeApp();
            await db.execute(dsql`select 1 as drizzle_after`);
            assert.deepEqual(events(lens).map(tagOf), ['both_on', 'drizzle_after'], 'Drizzle still records after the application disposed its instrumentMysql2');
          }
          disposeApp();
          disposeDrizzle();
          assert.equal(lens.claims.holder(MYSQL_CLAIM), undefined, 'both released: claim released');
          assert.equal(hasMysql2Subscribers(), false);
        } finally {
          lens.close();
          await endMyPool(pool);
        }
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Request isolation, several SQLOrbit instances, failure isolation and lifecycle (PostgreSQL)
// ---------------------------------------------------------------------------------------------

describe('cross-adapter: isolation and lifecycle (PostgreSQL)', { skip: pgConf ? false : PG_SKIP_REASON }, () => {
  const knexOn = (lenses: SQLOrbit[], max = 2) =>
    knex({ client: 'pg', connection: { ...pgConf! }, pool: { min: 0, max, afterCreate: (c: pg.Client, done: (e: null, c: pg.Client) => void) => (lenses.forEach((l) => instrumentPg(c, l)), done(null, c)) } });

  it('several SQLOrbit instances: hand-off is per instance; each records every query once, for its own request', async () => {
    const a = newLens(); // Knex + pg: pg records
    const b = newLens(); // pg only
    const c = newLens(); // Knex only: Knex records
    const db = knexOn([a, b]);
    instrumentKnex(db, a);
    instrumentKnex(db, c);
    try {
      const own: Array<{ a: RequestContext; b: RequestContext; c: RequestContext }> = [];
      await Promise.all(
        Array.from({ length: 8 }, async (_, i) => {
          const ctx = { a: a.beginRequest('GET', '/a'), b: b.beginRequest('GET', '/b'), c: c.beginRequest('GET', '/c') };
          own[i] = ctx;
          await a.context.run(ctx.a, () => b.context.run(ctx.b, () => c.context.run(ctx.c, async () => await db.raw(`select ?::int as q${i}`, [i]))));
        }),
      );
      for (let i = 0; i < 8; i++) {
        for (const [name, lens, source] of [['a', a, 'pg'], ['b', b, 'pg'], ['c', c, 'knex']] as const) {
          const tagged = events(lens).filter((e) => tagOf(e) === `q${i}`);
          assert.equal(tagged.length, 1, `${name}: q${i} once`);
          assert.equal(tagged[0]!.source, source);
          assert.equal(tagged[0]!.request, own[i]![name]);
        }
      }
    } finally {
      a.close();
      b.close();
      c.close();
      await db.destroy();
    }
  });

  it('queries outside a request, from timers created outside it, and behind an exhausted pool are never given to the wrong request', async () => {
    const lens = newLens();
    const db = knexOn([lens], 1);
    instrumentKnex(db, lens);
    const pool = pgPool(1);
    instrumentPg(pool, lens);
    let fromTimer: Promise<unknown> | undefined;
    const fired = new Promise<void>((resolve) =>
      setTimeout(() => {
        fromTimer = pool.query('select 1 as timer_outside');
        resolve();
      }, 30),
    );
    try {
      await db.raw('select 1 as outside');
      const [req] = await concurrent(lens, 1, async () => {
        // A slow query holds the only connection: the next ones queue behind it.
        const slow = pool.query('select pg_sleep(0.1)::text as slow');
        await fired;
        await Promise.all([slow, pool.query('select 1 as inside')]);
      });
      await fromTimer;
      const by = (tag: string) => events(lens).filter((e) => tagOf(e) === tag);
      assert.equal(by('outside')[0]!.request, undefined);
      assert.equal(by('timer_outside')[0]!.request, undefined, 'a query from a timer created outside the request is unattributed');
      assert.equal(by('inside')[0]!.request, req);
      assert.equal(by('slow')[0]!.request, req);
    } finally {
      lens.close();
      await pool.end();
      await db.destroy();
    }
  });

  it('cancelled queries (Knex timeout with cancel) are recorded once, as failures, for their own requests', async () => {
    const lens = newLens();
    const db = knexOn([lens], 4);
    instrumentKnex(db, lens);
    // Knex rejects the application's promise once its cancel request has returned. The cancelled statement's own 57014 arrives on its
    // connection separately and can come later (LIMITATIONS.md, Knex), so the records are not all there when the promises settle.
    // Knex emits the instance's `query-error` when that driver error arrives: after the pg adapter has recorded it (its callback runs
    // first) and after the Knex adapter's listener (registered first). Once each statement has reported, every record these statements
    // can produce exists, a duplicate included.
    const driverErrors: string[] = []; // `<alias>:<SQLSTATE>`, one entry per instance query-error of these statements
    let bothReported!: () => void;
    const reported = new Promise<void>((resolve) => (bothReported = resolve));
    const onQueryError = (err: { code?: unknown } | undefined, data: { sql?: unknown } | undefined) => {
      const statement = typeof data?.sql === 'string' ? /pg_sleep\(2\)::text as (c[01])\b/.exec(data.sql)?.[1] : undefined;
      if (!statement) return;
      driverErrors.push(`${statement}:${String(err?.code)}`);
      if (new Set(driverErrors.map((e) => e.split(':')[0])).size === 2) bothReported();
    };
    db.on('query-error', onQueryError);
    let bound: NodeJS.Timeout | undefined;
    try {
      // Request i's statement has i parameters: its SQL is withheld once it fails, its parameter count is kept.
      const contexts = await concurrent(lens, 2, (i) => assert.rejects(db.raw(`select pg_sleep(2)::text as c${i}${', ?::int'.repeat(i)}`, Array(i).fill(i)).timeout(100, { cancel: true }), /Defined query timeout/));
      // Bounded: pg_sleep(2) ends by itself after 2 s, so a statement the driver has not reported within 5 s is lost, not late.
      await Promise.race([reported, new Promise<void>((resolve) => (bound = setTimeout(resolve, 5000)))]);
      assert.deepEqual([...driverErrors].sort(), ['c0:57014', 'c1:57014'], `the driver reported each statement once, as cancelled (got ${JSON.stringify(driverErrors)})`);
      const failed = events(lens).filter((e) => !e.success);
      assert.equal(failed.length, 2, `each cancelled statement recorded once (got ${failed.length})`);
      const cancelled: ExpectedFailure = { group: { dialect: 'postgres', statementType: 'SELECT', category: 'timeout' }, error: { category: 'timeout', code: '57014' } };
      for (let i = 0; i < 2; i++) {
        const own = failed.filter((e) => e.paramCount === i);
        assert.equal(own.length, 1, `c${i} once`);
        assertWithheldFailure(own[0]!, cancelled, `c${i}`);
        assert.equal(own[0]!.source, 'pg');
        assert.equal(own[0]!.request, contexts[i]);
        assert.equal(contexts[i]!.errorCount, 1);
      }
      assert.doesNotMatch(everyChannel(lens), /pg_sleep|\bAS c\d\b/i, 'no text of a cancelled statement reaches a reader');
    } finally {
      clearTimeout(bound);
      db.removeListener('query-error', onQueryError);
      lens.close();
      await db.destroy();
    }
  });

  it('diagnostic failures (collector, normalizer, logger) never change results or errors; close() still removes everything', async () => {
    const down = () => {
      throw new Error('logger down');
    };
    const lens = new SQLOrbit({ enabled: true }, { warn: down, error: down }, { NODE_ENV: 'test' });
    const pool = pgPool(2);
    instrumentPg(pool, lens);
    const db = knexOn([lens]);
    instrumentKnex(db, lens);
    const kql = instrumentKysely(lens);
    const kyPool = pgPool(2);
    instrumentPg(kyPool, lens);
    const ky = new Kysely<any>({ dialect: kql.dialect(new PostgresDialect({ pool: kyPool })) });
    const plain = pgPool(1);
    const failing = (what: string) => () => {
      throw new Error(`${what} down`);
    };
    const injections = [
      () => void (lens.store.addEvent = failing('collector')),
      () => void (lens.store.intern = failing('collector')),
      () => void Object.defineProperty(lens.options, 'maxInputLength', { get: failing('normalizer'), configurable: true }),
    ];
    try {
      const expected = (await plain.query('select $1::int + 1 as v', [41])).rows;
      const expectedCode = await plain.query('select 1 as x from xa_missing').then(() => undefined, (e: { code?: string }) => e.code);
      assert.equal(expectedCode, '42P01');
      for (const inject of injections) {
        inject();
        await concurrent(lens, 4, async () => {
          assert.deepEqual((await pool.query('select $1::int + 1 as v', [41])).rows, expected);
          assert.deepEqual((await db.raw('select ?::int + 1 as v', [41])).rows, expected);
          assert.deepEqual((await sql`select ${41}::int + 1 as v`.execute(ky)).rows, expected);
          await assert.rejects(pool.query('select 1 as x from xa_missing'), (e: { code?: string }) => e.code === expectedCode);
          await assert.rejects(db.raw('select 1 as x from xa_missing'), (e: { code?: string }) => e.code === expectedCode);
          await assert.rejects(sql`select 1 as x from xa_missing`.execute(ky), (e: { code?: string }) => e.code === expectedCode);
        });
      }
      assert.equal(events(lens).length, 0);
      assert.equal(lens.store.counters.internalErrors, 3 * 4 * 6, 'every failed recording was counted');
      assert.doesNotThrow(() => lens.close(), 'close() never throws, even with a throwing logger');
      assert.equal(pgInstrumentationStats(pool, lens), undefined, 'close() removed the pg instrumentation');
      assert.equal(db.listenerCount('query'), 0, 'close() removed the Knex listeners');
    } finally {
      lens.close();
      await ky.destroy();
      await pool.end();
      await plain.end();
      await db.destroy();
    }
  });

  it('close() during active queries: results unchanged, nothing recorded afterwards, everything restored; a failing teardown does not stop the others', async () => {
    const lens = newLens();
    const pool = pgPool(2);
    instrumentPg(pool, lens);
    const db = knexOn([lens]);
    instrumentKnex(db, lens);
    const kyPool = pgPool(2);
    instrumentPg(kyPool, lens);
    const kql = instrumentKysely(lens);
    const ky = new Kysely<any>({ dialect: kql.dialect(new PostgresDialect({ pool: kyPool })) });
    const ran: string[] = [];
    lens.onClose(() => void ran.push('registered first'));
    lens.onClose(() => {
      throw new Error('application teardown failed');
    });
    lens.onClose(() => void ran.push('registered last'));
    try {
      const work = concurrent(lens, 4, async (i) => {
        const [a, b, c] = await Promise.all([
          pool.query(`select pg_sleep(0.2)::text as s, $1::int as a${i}`, [i]),
          db.raw(`select pg_sleep(0.2)::text as s, ?::int as k${i}`, [i]),
          sql`select pg_sleep(0.2)::text as s, ${i}::int as ${sql.raw(`y${i}`)}`.execute(ky),
        ]);
        assert.equal((a.rows[0] as Record<string, number>)[`a${i}`], i);
        assert.equal((b.rows[0] as Record<string, number>)[`k${i}`], i);
        assert.equal((c.rows[0] as Record<string, number>)[`y${i}`], i);
      });
      await delay(50);
      assert.doesNotThrow(() => lens.close());
      await work;
      assert.deepEqual(ran, ['registered last', 'registered first']);
      assert.equal(events(lens).length, 0, 'statements still in flight at close() are not recorded');
      assert.equal(pgInstrumentationStats(pool, lens), undefined);
      assert.equal(db.listenerCount('query'), 0);
      await pool.query('select 1 as after_close');
      await sql`select 1 as after_close`.execute(ky);
      assert.equal(events(lens).length, 0);
    } finally {
      lens.close();
      await ky.destroy();
      await pool.end();
      await db.destroy();
    }
  });

  it('repeated attach/close cycles on the same pool: no stacked wrappers, no duplicates, no leaks', async () => {
    const pool = pgPool(1);
    const clients = new Set<pg.Client>();
    const track = (c: pg.Client) => void clients.add(c);
    pool.on('acquire', track);
    const baseListeners = pool.listenerCount('acquire');
    try {
      for (let cycle = 0; cycle < 5; cycle++) {
        const lens = newLens();
        instrumentPg(pool, lens);
        instrumentPg(pool, lens); // repeated attach: idempotent
        instrumentMysql2(lens);
        await concurrent(lens, 3, (i) => pool.query(`select $1::int as r${i}`, [i]));
        assert.equal(events(lens).length, 3, `cycle ${cycle}: each query once`);
        lens.close();
        lens.close();
        assert.equal(pool.listenerCount('acquire'), baseListeners, 'acquire listener removed');
        for (const c of clients) assert.equal(Object.prototype.hasOwnProperty.call(c, 'query'), false, 'client.query restored');
        assert.equal(Object.prototype.hasOwnProperty.call(pool, 'connect'), false, 'pool.connect restored');
        assert.equal(hasMysql2Subscribers(), false);
      }
    } finally {
      pool.removeListener('acquire', track);
      await pool.end();
    }
  });
});

/**
 * SC-1 on live servers: a Boolean or null parameter selects the right row, so the server read it as the value, and no output of SQLOrbit holds it. Row 1
 * has the flag, row 2 has not, and in row 3 it is null. mysql2's query(), Drizzle on it, Sequelize, and MikroORM when its query logging shows parameters
 * write the value into the text; the other routes keep a placeholder (controls).
 */
const BOOL_TABLE = 'so_bool';
const BARE_VALUE = /\b(?:true|false|null)\b/i;
const FLAGS = [true, false, null];
/** A comparison that is true for null and null. */
const MY_SELECT = `SELECT id FROM ${BOOL_TABLE} WHERE flag <=> `;
const PG_SELECT = `SELECT id FROM ${BOOL_TABLE} WHERE flag IS NOT DISTINCT FROM `;
type Ask = (flag: boolean | null) => Promise<Array<{ id: number }>>;
/** `nullDiffers`: the ORM itself writes another statement for null (IS), so only its text is checked. */
interface BoolRoute { name: string; nullDiffers?: true; open(lens: SQLOrbit): Promise<{ ask: Ask; close(): Promise<unknown> }> }

/** Runs the three values through the route, each with a SQLOrbit of its own. */
async function checkBoolean(route: BoolRoute): Promise<void> {
  const shown: string[][] = [];
  const kept: Record<string, string> = {}; // every value that leaked, with its statement
  for (const flag of FLAGS) {
    const lens = newLens();
    const { ask, close } = await route.open(lens);
    try {
      const ctx = lens.beginRequest('GET', '/flags');
      const rows = await lens.context.run(ctx, () => ask(flag));
      lens.endRequest(ctx, 200, '/flags');
      assert.deepEqual(rows.map((r) => Number(r.id)), [FLAGS.indexOf(flag) + 1], 'the application gets its row');
      const mine = lens.store.getEvents().filter((e) => e.info.sql.includes(BOOL_TABLE));
      assert.equal(mine.length, 1, 'recorded once');
      const { fingerprint } = mine[0]!.info;
      const hits = findLiterals({ events: lens.store.getEvents(), snapshot: lens.snapshot(), fingerprint: lens.fingerprint(fingerprint), request: lens.request(ctx.id) }, [BARE_VALUE]);
      if (hits.length > 0) {
        kept[String(flag)] = mine[0]!.info.sql;
        continue;
      }
      assert.match(mine[0]!.info.sql, /flag[`"]? (?:=|<=>|IS|IS NOT DISTINCT FROM) \?/, 'the structure stays');
      if (flag !== null || !route.nullDiffers) shown.push([mine[0]!.info.sql, fingerprint]);
    } finally {
      await close();
      lens.close();
    }
  }
  assert.deepEqual(kept, {}, 'no output holds a value');
  for (const s of shown) assert.deepEqual(s, shown[0], 'the values cannot be told apart');
}

const sequelizeRoutes = (select: string, options: () => Options): BoolRoute[] => {
  const open = (lens: SQLOrbit) => {
    const db = new Sequelize({ logging: false, pool: { min: 0, max: 1 }, ...options() });
    instrumentSequelize(db, lens);
    return db;
  };
  return [
    { name: 'Sequelize, replacements', async open(lens) {
      const db = open(lens);
      return { ask: (flag) => db.query<{ id: number }>(`${select}:flag`, { replacements: { flag }, type: QueryTypes.SELECT }), close: () => db.close() };
    } },
    { name: 'Sequelize, a replacement after IS', async open(lens) {
      const db = open(lens);
      return { ask: (flag) => db.query<{ id: number }>(`SELECT id FROM ${BOOL_TABLE} WHERE flag IS :flag`, { replacements: { flag }, type: QueryTypes.SELECT }), close: () => db.close() };
    } },
    { name: 'Sequelize, a model\'s where', nullDiffers: true, async open(lens) {
      const db = open(lens);
      const Flag = db.define('Flag', { id: { type: DataTypes.INTEGER, primaryKey: true }, flag: DataTypes.BOOLEAN }, { tableName: BOOL_TABLE, timestamps: false });
      return { ask: async (flag) => (await Flag.findAll({ attributes: ['id'], where: { flag }, raw: true })) as unknown as Array<{ id: number }>, close: () => db.close() };
    } },
  ];
};

/** MikroORM hands its logger the text with the values in it when parameters are logged (`debug: true`). */
const mikroRoute = (select: string, engine: string, init: (options: object) => Promise<unknown>): BoolRoute => ({ name: 'MikroORM, parameters logged', async open(lens) {
  const so = instrumentMikroOrm(lens, { engine, loggerFactory: (o: LoggerOptions) => new DefaultLogger({ ...o, writer: () => undefined }) });
  const Row = new EntitySchema<{ id: number }>({ name: 'BoolRow', tableName: BOOL_TABLE, properties: { id: { type: 'number', primary: true } } });
  const orm = (await init({ entities: [Row], debug: true, loggerFactory: so.loggerFactory })) as { em: { fork(): { execute(sql: string, params: unknown[]): Promise<Array<{ id: number }>> } }; close(): Promise<void> };
  return { ask: (flag) => orm.em.fork().execute(`${select}?`, [flag]), close: () => orm.close() };
} });

describe('SC-1: Boolean and null parameters on MariaDB and MySQL', { skip: myConf ? false : SKIP_REASON }, () => {
  before(async () => {
    const c = await createConnection(myOptions());
    await c.query(`DROP TABLE IF EXISTS ${BOOL_TABLE}`);
    await c.query(`CREATE TABLE ${BOOL_TABLE} (id INT PRIMARY KEY, flag BOOLEAN)`);
    await c.query(`INSERT INTO ${BOOL_TABLE} VALUES (1, 1), (2, 0), (3, NULL)`);
    await c.end();
  });
  after(async () => {
    const c = await createConnection(myOptions());
    await c.query(`DROP TABLE IF EXISTS ${BOOL_TABLE}`);
    await c.end();
  });

  const direct = (how: 'query' | 'execute'): BoolRoute => ({ name: `mysql2 ${how}()`, async open(lens) {
    instrumentMysql2(lens);
    const c = await createConnection(myOptions());
    return { ask: async (flag) => (how === 'query' ? await c.query(`${MY_SELECT}?`, [flag]) : await c.execute(`${MY_SELECT}?`, [flag]))[0] as Array<{ id: number }>, close: () => c.end() };
  } });
  const routes: BoolRoute[] = [
    direct('query'),
    direct('execute'),
    { name: 'mysql2 query(), a parameter after IS', async open(lens) {
      instrumentMysql2(lens);
      const c = await createConnection(myOptions());
      return { ask: async (flag) => (await c.query(`SELECT id FROM ${BOOL_TABLE} WHERE flag IS ?`, [flag]))[0] as Array<{ id: number }>, close: () => c.end() };
    } },
    { name: 'Drizzle', async open(lens) {
      const pool = createPromisePool({ ...myOptions(), connectionLimit: 1 });
      const db = drizzleMysql({ client: pool } as any);
      instrumentDrizzle(db as never, lens);
      return { ask: async (flag) => ((await db.execute(dsql`SELECT id FROM so_bool WHERE flag <=> ${flag}`)) as unknown as [Array<{ id: number }>])[0], close: () => pool.end() };
    } },
    { name: 'Knex with the mysql2 adapter', async open(lens) {
      instrumentMysql2(lens);
      const db = knex({ client: 'mysql2', connection: myOptions(), pool: { min: 0, max: 1 } });
      instrumentKnex(db, lens);
      return { ask: async (flag) => (await db.raw(`${MY_SELECT}?`, [flag as boolean]))[0] as Array<{ id: number }>, close: () => db.destroy() };
    } },
    { name: 'Kysely with the mysql2 adapter', async open(lens) {
      instrumentMysql2(lens);
      const pool = myPool(1);
      const db = new Kysely<unknown>({ dialect: instrumentKysely(lens).dialect(new MysqlDialect({ pool })) });
      return { ask: async (flag) => (await db.executeQuery<{ id: number }>(CompiledQuery.raw(`${MY_SELECT}?`, [flag]))).rows, close: () => db.destroy() };
    } },
    mikroRoute(MY_SELECT, 'mariadb', (o) => MariaDbMikroORM.init({ ...o, host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, dbName: myConf!.database } as never)),
    ...sequelizeRoutes(MY_SELECT, () => ({ dialect: 'mysql', host: myConf!.host, port: myConf!.port, username: myConf!.username, password: myConf!.password, database: myConf!.database })),
  ];
  for (const route of routes) it(route.name, () => checkBoolean(route));
});

describe('SC-1: Boolean and null parameters on PostgreSQL', { skip: pgConf ? false : PG_SKIP_REASON }, () => {
  const run = async (...statements: string[]) => {
    const c = new pg.Client({ ...pgConf! });
    await c.connect();
    for (const s of statements) await c.query(s);
    await c.end();
  };
  before(() => run(`DROP TABLE IF EXISTS ${BOOL_TABLE}`, `CREATE TABLE ${BOOL_TABLE} (id INT PRIMARY KEY, flag BOOLEAN)`, `INSERT INTO ${BOOL_TABLE} VALUES (1, true), (2, false), (3, NULL)`));
  after(() => run(`DROP TABLE IF EXISTS ${BOOL_TABLE}`));

  const routes: BoolRoute[] = [
    { name: 'pg', async open(lens) {
      const pool = new pg.Pool({ ...pgConf!, max: 1 });
      instrumentPg(pool, lens);
      return { ask: async (flag) => (await pool.query(`${PG_SELECT}$1`, [flag])).rows as Array<{ id: number }>, close: () => pool.end() };
    } },
    mikroRoute(PG_SELECT, 'postgresql', (o) => PostgreSqlMikroORM.init({ ...o, host: pgConf!.host, port: pgConf!.port, user: pgConf!.user, password: pgConf!.password, dbName: pgConf!.database } as never)),
    ...sequelizeRoutes(PG_SELECT, () => ({ dialect: 'postgres', host: pgConf!.host, port: pgConf!.port, username: pgConf!.user, password: pgConf!.password, database: pgConf!.database })),
  ];
  for (const route of routes) it(route.name, () => checkBoolean(route));
});

/**
 * SC-3 on live servers, finding of the alpha.2 values assessment: CREATE TABLE … AS VALUES (NOT NULL) runs, stores a null, and no output holds the word.
 * On MariaDB and MySQL the null is a parameter that mysql2's query() writes into the text (SC-1). Of the servers here only MariaDB reads `\N` as NULL.
 */
describe('SC-1, SC-3: a null in the rows of CREATE TABLE … AS VALUES', () => {
  const TABLE = 'so_values';
  /** Runs `create` as one request. It must be recorded once, as a success, with `expected` as its text and no value in any output. */
  const check = async (lens: SQLOrbit, expected: string, create: () => Promise<unknown>) => {
    const ctx = lens.beginRequest('GET', '/values');
    await lens.context.run(ctx, create);
    lens.endRequest(ctx, 200, '/values');
    const mine = events(lens).filter((e) => e.info.sql.includes(TABLE));
    assert.deepEqual(mine.map((e) => [e.success, e.info.sql]), [[true, expected]]);
    assert.deepEqual(findLiterals({ events: events(lens), snapshot: lens.snapshot(), fingerprint: lens.fingerprint(mine[0]!.info.fingerprint), request: lens.request(ctx.id) }, [BARE_VALUE]), []);
  };

  it('PostgreSQL, pg', { skip: pgConf ? false : PG_SKIP_REASON }, async () => {
    const lens = newLens();
    const admin = new pg.Client({ ...pgConf! });
    const pool = pgPool(1);
    await admin.connect();
    try {
      await admin.query(`DROP TABLE IF EXISTS ${TABLE}`);
      instrumentPg(pool, lens);
      await check(lens, `CREATE TABLE ${TABLE} AS VALUES (NOT ?)`, () => pool.query(`CREATE TABLE ${TABLE} AS VALUES (NOT NULL)`));
      assert.deepEqual((await admin.query(`SELECT column1 AS v FROM ${TABLE}`)).rows, [{ v: null }], 'the server read a value');
    } finally {
      await pool.end();
      await admin.query(`DROP TABLE IF EXISTS ${TABLE}`);
      await admin.end();
      lens.close();
    }
  });

  it('SQLite, better-sqlite3 through Kysely', async () => {
    const lens = newLens();
    const database = new Database(':memory:');
    const db = new Kysely<unknown>({ dialect: instrumentKysely(lens).dialect(new SqliteDialect({ database })) });
    try {
      await check(lens, `CREATE TABLE ${TABLE} AS VALUES (NOT ?)`, () => db.executeQuery(CompiledQuery.raw(`CREATE TABLE ${TABLE} AS VALUES (NOT NULL)`)));
      assert.deepEqual(database.prepare(`SELECT * FROM ${TABLE}`).raw().all(), [[null]], 'the engine read a value');
    } finally {
      await db.destroy();
      lens.close();
    }
  });

  it('MariaDB and MySQL, mysql2 query() with a null parameter', { skip: myConf ? false : SKIP_REASON }, async () => {
    const admin = await createConnection(myOptions());
    const c = await createConnection(myOptions());
    try {
      const [[{ v }]] = (await admin.query('SELECT VERSION() AS v')) as unknown as [[{ v: string }]];
      const maria = /mariadb/i.test(v);
      const row = maria ? '' : 'ROW';
      const statements: Array<[string, unknown[], string]> = [[`CREATE TABLE ${TABLE} AS VALUES ${row}(NOT ?)`, [null], `CREATE TABLE ${TABLE} AS VALUES ${row}(NOT ?)`]];
      if (maria) statements.push([`CREATE TABLE ${TABLE} AS SELECT \\N AS v`, [], `CREATE TABLE ${TABLE} AS SELECT ? AS v`]);
      for (const [text, params, expected] of statements) {
        await admin.query(`DROP TABLE IF EXISTS ${TABLE}`);
        const lens = newLens();
        const dispose = instrumentMysql2(lens);
        try {
          await check(lens, expected, () => c.query(text, params));
        } finally {
          dispose();
          lens.close();
        }
        const [rows] = await admin.query({ sql: `SELECT * FROM ${TABLE}`, rowsAsArray: true });
        assert.deepEqual(rows, [[null]], 'the server read a value');
      }
    } finally {
      await c.end();
      await admin.query(`DROP TABLE IF EXISTS ${TABLE}`);
      await admin.end();
    }
  });
});

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import * as orm from 'drizzle-orm';
import { eq, sql } from 'drizzle-orm';
import { drizzle as drizzleBetterSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleMysql } from 'drizzle-orm/mysql2';
import { int, mysqlTable, varchar as myVarchar } from 'drizzle-orm/mysql-core';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { integer, pgTable, varchar } from 'drizzle-orm/pg-core';
import { integer as sqliteInteger, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { SQLOrbit, type QueryEvent } from '@sqlorbit/core';
import { drizzleInstrumentationStats, instrumentDrizzle } from '@sqlorbit/drizzle';
import { instrumentPg } from '@sqlorbit/pg';
import { PG_SKIP_REASON, SKIP_REASON, silentLogger, testDb, testPg } from '../support/db';

/*
 * Runs against drizzle-orm 0.45 (the workspace) and, through tests/compat/driver-versions.mjs, 1.0
 * release candidates. 1.0 accepts only drizzle({ client, ... }) and configures relational queries
 * with defineRelations() instead of a schema: the only differences this file handles.
 */
const V1 = typeof (orm as Record<string, unknown>).defineRelations === 'function';

const newLens = (options = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();
/** Events without their request object, for checking that no value or driver text is stored. */
const stored = (lens: SQLOrbit): string => JSON.stringify(events(lens).map(({ request: _r, ...e }) => e));

async function inRequest<T>(lens: SQLOrbit, path: string, fn: () => Promise<T>) {
  const ctx = lens.beginRequest('GET', path);
  const result = await lens.context.run(ctx, fn);
  lens.endRequest(ctx, 200, path);
  return { ctx, result };
}

function relationalConfig(item: any, tag: any): Record<string, unknown> {
  if (V1) {
    const define = (orm as any).defineRelations;
    return {
      relations: define({ item, tag }, (r: any) => ({
        item: { tags: r.many.tag() },
        tag: { item: r.one.item({ from: r.tag.itemId, to: r.item.id }) },
      })),
    };
  }
  const relations = (orm as any).relations;
  return {
    schema: {
      item,
      tag,
      itemRelations: relations(item, ({ many }: any) => ({ tags: many(tag) })),
      tagRelations: relations(tag, ({ one }: any) => ({ item: one(item, { fields: [tag.itemId], references: [item.id] }) })),
    },
  };
}

const pgItem = pgTable('dz_item', { id: integer('id').primaryKey(), name: varchar('name', { length: 50 }).notNull().unique(), secret: varchar('secret', { length: 50 }) });
const pgTag = pgTable('dz_tag', { id: integer('id').primaryKey(), itemId: integer('item_id').notNull(), label: varchar('label', { length: 50 }).notNull() });
const myItem = mysqlTable('dz_item', { id: int('id').primaryKey(), name: myVarchar('name', { length: 50 }).notNull().unique(), secret: myVarchar('secret', { length: 50 }) });
const myTag = mysqlTable('dz_tag', { id: int('id').primaryKey(), itemId: int('item_id').notNull(), label: myVarchar('label', { length: 50 }).notNull() });

interface Client {
  pool: any;
  end(): Promise<void>;
}

interface ServerTarget {
  name: string;
  skip: string | false;
  engine: string;
  item: any;
  tag: any;
  open(max: number): Client;
  drizzle(pool: any, config?: Record<string, unknown>): any;
  /** Rows of `db.execute()`, which differ per driver. */
  rows(result: any): Array<Record<string, unknown>>;
  sleep(seconds: number): orm.SQL;
  duplicateCode: string;
  /** Text the driver puts in error messages; must never be stored. */
  driverText: RegExp;
  ddl: string[];
}

const pgConf = testPg();
const myConf = testDb();

const SERVER_TARGETS: ServerTarget[] = [
  {
    name: 'PostgreSQL (node-postgres)',
    skip: pgConf ? false : PG_SKIP_REASON,
    engine: 'postgres',
    item: pgItem,
    tag: pgTag,
    open: (max) => {
      const pool = new pg.Pool({ ...pgConf!, max });
      return { pool, end: () => pool.end() };
    },
    drizzle: (pool, config = {}) => drizzlePg({ client: pool, ...config } as any),
    rows: (r) => r.rows,
    sleep: (s) => sql.raw(`select pg_sleep(${s})::text as slept`),
    duplicateCode: '23505',
    driverText: /duplicate key value|at or near|violates/,
    ddl: [
      'drop table if exists dz_tag',
      'drop table if exists dz_item',
      'create table dz_item (id integer primary key, name varchar(50) not null unique, secret varchar(50))',
      'create table dz_tag (id integer primary key, item_id integer not null, label varchar(50) not null)',
    ],
  },
  {
    name: 'MariaDB (mysql2)',
    skip: myConf ? false : SKIP_REASON,
    engine: 'mariadb',
    item: myItem,
    tag: myTag,
    open: (max) => {
      const pool = mysql.createPool({ host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database, connectionLimit: max });
      return { pool, end: () => pool.end() };
    },
    // MariaDB has no LATERAL joins: Drizzle 0.45's relational queries need mode "planetscale" there. (0.45
    // recognizes { client, mode } as a config only together with a schema.)
    drizzle: (pool, config = {}) => drizzleMysql({ client: pool, ...config, ...(config.schema ? { mode: 'planetscale' } : {}) } as any),
    rows: (r) => r[0],
    sleep: (s) => sql.raw(`select sleep(${s}) as slept`),
    duplicateCode: 'ER_DUP_ENTRY',
    driverText: /Duplicate entry '|right syntax|secret-/,
    ddl: [
      'drop table if exists dz_tag',
      'drop table if exists dz_item',
      'create table dz_item (id int primary key, name varchar(50) not null unique, secret varchar(50))',
      'create table dz_tag (id int primary key, item_id int not null, label varchar(50) not null)',
    ],
  },
];

for (const t of SERVER_TARGETS) {
  describe(`@sqlorbit/drizzle against ${t.name}`, { skip: t.skip }, () => {
    let admin: Client;
    let plain: any;
    const rel = relationalConfig(t.item, t.tag);

    before(async () => {
      admin = t.open(2);
      plain = t.drizzle(admin.pool, rel);
      for (const statement of t.ddl) await plain.execute(sql.raw(statement));
      await plain.insert(t.item).values(Array.from({ length: 8 }, (_, i) => ({ id: i + 1, name: `item-${i + 1}`, secret: `secret-${i + 1}` })));
      await plain.insert(t.tag).values([
        { id: 1, itemId: 1, label: 'red' },
        { id: 2, itemId: 1, label: 'blue' },
        { id: 3, itemId: 2, label: 'green' },
      ]);
    });
    after(async () => {
      await plain.execute(sql.raw('drop table if exists dz_tag'));
      await plain.execute(sql.raw('drop table if exists dz_item'));
      await admin.end();
    });

    it('opens no connection when instrumenting, and records nothing when SQLOrbit is disabled', async () => {
      const c = t.open(2);
      const db = t.drizzle(c.pool);
      const off = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
      instrumentDrizzle(db, off);
      const lens = newLens();
      instrumentDrizzle(db, lens);
      if (t.engine === 'postgres') assert.equal(c.pool.totalCount, 0);
      lens.close();
      await db.select().from(t.item).where(eq(t.item.id, 1));
      assert.equal(events(off).length, 0);
      assert.equal(events(lens).length, 0);
      await c.end();
    });

    it('records query-builder, relational, raw and prepared statements with identical results, attributed and without values', async () => {
      const c = t.open(2);
      const lens = newLens();
      const db = t.drizzle(c.pool, rel);
      // Drizzle 1.0's relational queries on MariaDB (no LATERAL) are not covered here.
      const relational = !(V1 && t.engine === 'mariadb');
      const prepare = (d: any, name: string) => {
        const q = d.select().from(t.item).where(eq(t.item.id, sql.placeholder('id')));
        return t.engine === 'postgres' ? q.prepare(name) : q.prepare();
      };
      const sortTags = (rows: any[]) => rows.map((r) => ({ ...r, tags: [...r.tags].sort((a: any, b: any) => a.id - b.id) })).sort((a, b) => a.id - b.id);
      const reads = async (d: any, p: any) => [
        await d.select().from(t.item).where(eq(t.item.name, 'item-3')),
        relational ? sortTags(await d.query.item.findMany({ with: { tags: true } })) : [],
        t.rows(await d.execute(sql`select count(*) as n from dz_item where secret like ${'secret-%'}`)).map((r) => Number(r.n)),
        await p.execute({ id: 2 }),
        await p.execute({ id: 3 }),
      ];
      // Before instrumenting: @sqlorbit/mysql2 records every mysql2 connection in the process.
      const expected = await reads(plain, prepare(plain, 'dz_by_id_plain'));
      const preparedQ = prepare(db, 'dz_by_id');
      instrumentDrizzle(db, lens, { engine: t.engine });
      const { ctx, result } = await inRequest(lens, '/items', async () => {
        const r = await reads(db, preparedQ);
        await db.insert(t.item).values({ id: 100, name: 'item-100', secret: 'secret-100' });
        await db.update(t.item).set({ secret: 'secret-101' }).where(eq(t.item.id, 100));
        await db.delete(t.item).where(eq(t.item.id, 100));
        return r;
      });
      assert.deepEqual(result, expected);
      if (relational) assert.equal(expected[1].length, 8);
      const recorded = events(lens);
      assert.deepEqual(
        recorded.map((e) => e.info.statementType),
        ['SELECT', ...(relational ? ['SELECT'] : []), 'SELECT', 'SELECT', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'],
      );
      assert.ok(recorded.every((e) => e.request?.id === ctx.id && e.success && e.engine === t.engine));
      const [first, second] = recorded.slice(relational ? 3 : 2);
      assert.equal(first!.info.fingerprint, second!.info.fingerprint, 'a prepared query keeps one fingerprint');
      if (relational) assert.match(recorded[1]!.info.sql, /dz_tag/, 'a relational query is one statement here');
      assert.doesNotMatch(stored(lens), /secret-|item-3/);
      lens.close();
      await c.end();
    });

    it('records failures with the same Drizzle error, classified from the database code, without the driver message', async () => {
      const c = t.open(2);
      const lens = newLens();
      const db = t.drizzle(c.pool);
      const failures = async (d: any) => {
        const out: Array<[string, unknown]> = [];
        for (const run of [() => d.insert(t.item).values({ id: 99, name: 'item-1', secret: 'secret-x' }), () => d.execute(sql.raw("selec 'secret-y'"))]) {
          try {
            await run();
            out.push(['resolved', undefined]);
          } catch (e) {
            const err = e as Error & { cause?: { code?: unknown } };
            out.push([err.constructor.name, err.cause?.code ?? (err as { code?: unknown }).code]);
          }
        }
        return out;
      };
      const expected = await failures(plain);
      instrumentDrizzle(db, lens, { engine: t.engine });
      const { result } = await inRequest(lens, '/fail', () => failures(db));
      assert.deepEqual(result, expected);
      assert.equal(expected[0]![1], t.duplicateCode);
      const recorded = events(lens);
      assert.deepEqual(recorded.map((e) => [e.success, e.error?.category]), [
        [false, 'constraint'],
        [false, 'syntax'],
      ]);
      assert.equal(recorded[0]!.error?.code, t.duplicateCode);
      assert.ok(recorded.every((e) => e.request));
      assert.doesNotMatch(stored(lens), t.driverText);
      lens.close();
      await c.end();
    });

    it('records transaction statements, savepoints included, attributed to the request, and keeps the outcome', async () => {
      const c = t.open(2);
      const lens = newLens();
      const db = t.drizzle(c.pool);
      instrumentDrizzle(db, lens, { engine: t.engine });
      const { ctx } = await inRequest(lens, '/tx', async () => {
        await db.transaction(async (tx: any) => {
          await tx.insert(t.item).values({ id: 200, name: 'item-200', secret: 'secret-200' });
          await tx.transaction(async (nested: any) => {
            await nested.update(t.item).set({ secret: 'secret-201' }).where(eq(t.item.id, 200));
          });
        });
        await assert.rejects(
          db.transaction(async (tx: any) => {
            await tx.delete(t.item).where(eq(t.item.id, 200));
            throw new Error('abort');
          }),
          /abort/,
        );
      });
      const recorded = events(lens);
      lens.close();
      const rows = await plain.select().from(t.item).where(eq(t.item.id, 200));
      assert.deepEqual(rows, [{ id: 200, name: 'item-200', secret: 'secret-201' }], 'committed, and the rollback kept the row');
      await plain.delete(t.item).where(eq(t.item.id, 200));
      assert.deepEqual(
        recorded.map((e) => e.info.sql.split(' ')[0]!.toUpperCase()),
        ['BEGIN', 'INSERT', 'SAVEPOINT', 'UPDATE', 'RELEASE', 'COMMIT', 'BEGIN', 'DELETE', 'ROLLBACK'],
      );
      assert.ok(recorded.every((e) => e.request?.id === ctx.id));
      lens.close();
      await c.end();
    });

    it('keeps 20 concurrent requests apart on a 2-connection pool, transactions included', async () => {
      const c = t.open(2);
      const lens = newLens();
      const db = t.drizzle(c.pool);
      instrumentDrizzle(db, lens, { engine: t.engine });
      const requests = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          delay(i % 4).then(() =>
            inRequest(lens, `/r/${i}`, async () => {
              await db.execute(sql.raw(`select 1 as r${i}`));
              await db.select().from(t.item).where(eq(t.item.id, (i % 8) + 1));
              await db.transaction(async (tx: any) => {
                await tx.execute(sql.raw(`select 2 as r${i}`));
              });
            }),
          ),
        ),
      );
      const recorded = events(lens);
      assert.equal(recorded.length, 20 * 5);
      const ids = new Set(recorded.map((e) => e.request?.id));
      assert.equal(ids.size, 20);
      for (const id of ids) assert.equal(recorded.filter((e) => e.request?.id === id).length, 5, 'BEGIN, COMMIT and three statements per request');
      // The aliased statements carry their request's number.
      const index = new Map(requests.map(({ ctx }, i) => [ctx.id, i]));
      for (const e of recorded) {
        const alias = /\br(\d+)\b/.exec(e.info.sql)?.[1];
        if (alias !== undefined) assert.equal(index.get(e.request!.id), Number(alias));
      }
      assert.equal(recorded.filter((e) => /\br\d+\b/.test(e.info.sql)).length, 40);
      lens.close();
      await c.end();
    });

    it('measures the statement at the driver: a slow statement is slow, pool wait is not included', async () => {
      const c = t.open(2);
      const lens = newLens();
      const db = t.drizzle(c.pool);
      instrumentDrizzle(db, lens, { engine: t.engine });
      await inRequest(lens, '/slow', () => db.execute(t.sleep(0.15)));
      // Drizzle's queries are lazy: then() starts them.
      const busy = [db.execute(t.sleep(0.3)).then(() => undefined), db.execute(t.sleep(0.3)).then(() => undefined)];
      await delay(50);
      const started = performance.now();
      await db.select().from(t.item).where(eq(t.item.id, 1));
      const waited = performance.now() - started;
      await Promise.all(busy);
      const recorded = events(lens);
      assert.ok(recorded[0]!.durationMs >= 140, `slow statement ${recorded[0]!.durationMs} ms`);
      const quick = recorded.find((e) => e.info.statementType === 'SELECT' && !/sleep/i.test(e.info.sql))!;
      assert.ok(waited >= 150, `the query waited ${waited} ms for a connection`);
      assert.ok(quick.durationMs < waited - 100, `recorded ${quick.durationMs} ms of ${waited} ms`);
      lens.close();
      await c.end();
    });

    it("leaves the application's Drizzle logger untouched, and works on after dispose and close()", async () => {
      const c = t.open(2);
      const log = (into: unknown[][]) => ({ logQuery: (query: string, params: unknown[]) => into.push([query, params]) });
      const withLens: unknown[][] = [];
      const without: unknown[][] = [];
      const lens = newLens();
      const db = t.drizzle(c.pool, { logger: log(withLens) });
      const run = async (d: any) => {
        await d.select().from(t.item).where(eq(t.item.name, 'item-4'));
        await d.execute(sql`select ${5} as five`);
      };
      await run(t.drizzle(admin.pool, { logger: log(without) }));
      const dispose = instrumentDrizzle(db, lens, { engine: t.engine });
      await run(db);
      assert.deepEqual(withLens, without);
      assert.equal(events(lens).length, 2);
      dispose();
      assert.equal(drizzleInstrumentationStats(db, lens), undefined);
      await run(db);
      assert.equal(events(lens).length, 2, 'nothing recorded after dispose');
      instrumentDrizzle(db, lens, { engine: t.engine });
      lens.close();
      await run(db);
      assert.equal(events(lens).length, 2);
      if (t.engine === 'postgres') assert.equal(c.pool.ending, false, 'the pool is not closed');
      await c.end();
    });

    if (t.engine === 'postgres') {
      it('records each statement once with @sqlorbit/pg attached by the application; an independent observer sees the same statements', async () => {
        const c = t.open(2);
        const lens = newLens();
        const observer = newLens();
        const db = t.drizzle(c.pool, rel);
        instrumentPg(c.pool, lens);
        instrumentPg(c.pool, observer);
        instrumentDrizzle(db, lens);
        assert.equal(drizzleInstrumentationStats(db, lens)?.attachedHere, false);
        await inRequest(lens, '/both', async () => {
          await db.select().from(t.item).where(eq(t.item.id, 1));
          await db.query.item.findMany({ with: { tags: true } });
          await db.transaction(async (tx: any) => {
            await tx.execute(sql`select 1`);
          });
        });
        assert.equal(events(lens).length, 5);
        assert.deepEqual(events(observer).map((e) => e.info.fingerprint), events(lens).map((e) => e.info.fingerprint));
        lens.close();
        observer.close();
        await c.end();
      });
    }
  });
}

describe('@sqlorbit/drizzle against SQLite (better-sqlite3)', () => {
  const item = sqliteTable('dz_item', { id: sqliteInteger('id').primaryKey(), name: text('name').notNull().unique(), secret: text('secret') });
  const tag = sqliteTable('dz_tag', { id: sqliteInteger('id').primaryKey(), itemId: sqliteInteger('item_id').notNull(), label: text('label').notNull() });
  const rel = relationalConfig(item, tag);
  let dir: string;
  const opened: Database.Database[] = [];

  const open = (logger?: unknown) => {
    const client = new Database(join(dir, 'app.db'));
    opened.push(client);
    return { client, db: drizzleBetterSqlite({ client, ...rel, ...(logger ? { logger } : {}) } as any) as any };
  };

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'so-drizzle-'));
    const { client } = open();
    client.exec(`create table dz_item (id integer primary key, name text not null unique, secret text);
      create table dz_tag (id integer primary key, item_id integer not null, label text not null);
      insert into dz_item values (1, 'item-1', 'secret-1'), (2, 'item-2', 'secret-2'), (3, 'item-3', 'secret-3');
      insert into dz_tag values (1, 1, 'red'), (2, 1, 'blue'), (3, 2, 'green');`);
    client.close();
  });
  after(() => {
    for (const client of opened) if (client.open) client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('records query-builder, relational, raw, prepared and failed statements with identical results, attributed and without values', async () => {
    const plain = open();
    const inst = open();
    const lens = newLens();
    instrumentDrizzle(inst.db, lens);
    const reads = async (d: any) => {
      const p = d.select().from(item).where(eq(item.id, sql.placeholder('id'))).prepare();
      const out: unknown[] = [
        await d.select().from(item).where(eq(item.name, 'item-3')),
        (await d.query.item.findMany({ with: { tags: true } })).map((r: any) => ({ ...r, tags: [...r.tags].sort((a: any, b: any) => a.id - b.id) })),
        d.all(sql`select count(*) as n from dz_item where secret like ${'secret-%'}`),
        p.get({ id: 2 }),
        p.all({ id: 3 }),
      ];
      for (const fail of [() => d.insert(item).values({ id: 9, name: 'item-1', secret: 'secret-x' }).run(), () => d.all(sql.raw("selec 'secret-y'"))]) {
        try {
          fail();
        } catch (e) {
          const err = e as Error & { cause?: { code?: unknown } };
          out.push([err.constructor.name, err.cause?.code ?? (err as { code?: unknown }).code]);
        }
      }
      return out;
    };
    const expected = await reads(plain.db);
    const { ctx, result } = await inRequest(lens, '/items', () => reads(inst.db));
    assert.deepEqual(result, expected);
    assert.deepEqual(expected.slice(-2), [
      [(expected[5] as string[])[0], 'SQLITE_CONSTRAINT_UNIQUE'],
      [(expected[6] as string[])[0], 'SQLITE_ERROR'],
    ]);
    const recorded = events(lens);
    assert.deepEqual(
      recorded.map((e) => [e.info.statementType, e.success, e.error?.category ?? null]),
      [
        ['SELECT', true, null],
        ['SELECT', true, null],
        ['SELECT', true, null],
        ['SELECT', true, null],
        ['SELECT', true, null],
        ['INSERT', false, 'constraint'],
        ['OTHER', false, 'unknown'],
      ],
    );
    assert.ok(recorded.every((e) => e.request?.id === ctx.id && e.engine === 'sqlite' && e.source === 'better-sqlite3'));
    assert.match(recorded[0]!.info.sql, /"dz_item"\."name" = \?/, 'identifiers kept, values removed');
    assert.doesNotMatch(stored(lens), /secret-|item-3|UNIQUE constraint failed|syntax error/);
    lens.close();
    plain.client.close();
    inst.client.close();
  });

  it('records the statements and savepoints of a transaction (not BEGIN / COMMIT / ROLLBACK, which better-sqlite3 runs internally)', () => {
    const { client, db } = open();
    const lens = newLens();
    instrumentDrizzle(db, lens);
    const ctx = lens.beginRequest('POST', '/tx');
    lens.context.run(ctx, () => {
      db.transaction((tx: any) => {
        tx.insert(item).values({ id: 20, name: 'item-20', secret: 'secret-20' }).run();
        tx.transaction((nested: any) => {
          nested.update(item).set({ secret: 'secret-21' }).where(eq(item.id, 20)).run();
        });
      });
      assert.throws(() =>
        db.transaction((tx: any) => {
          tx.delete(item).where(eq(item.id, 20)).run();
          throw new Error('abort');
        }),
      );
    });
    assert.deepEqual(db.select().from(item).where(eq(item.id, 20)).all(), [{ id: 20, name: 'item-20', secret: 'secret-21' }]);
    db.delete(item).where(eq(item.id, 20)).run();
    const recorded = events(lens).slice(0, -2);
    assert.deepEqual(
      recorded.map((e) => e.info.sql.split(' ')[0]!.toUpperCase()),
      ['INSERT', 'SAVEPOINT', 'UPDATE', 'RELEASE', 'DELETE'],
    );
    assert.ok(recorded.every((e) => e.request?.id === ctx.id));
    lens.close();
    client.close();
  });

  it('keeps 20 concurrent requests apart, leaves the logger untouched, and restores prepare() on close()', async () => {
    const withLens: unknown[][] = [];
    const without: unknown[][] = [];
    const log = (into: unknown[][]) => ({ logQuery: (query: string, params: unknown[]) => into.push([query, params]) });
    const inst = open(log(withLens));
    const plain = open(log(without));
    const lens = newLens();
    instrumentDrizzle(inst.db, lens);
    const requests = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        inRequest(lens, `/r/${i}`, async () => {
          await delay(i % 3);
          inst.db.all(sql.raw(`select 1 as r${i}`));
          await delay(1);
          await inst.db.select().from(item).where(eq(item.id, (i % 3) + 1));
          await new Promise((resolve) => setImmediate(resolve));
          inst.db.get(sql.raw(`select 2 as r${i}`));
        }),
      ),
    );
    const recorded = events(lens);
    assert.equal(recorded.length, 60);
    const index = new Map(requests.map(({ ctx }, i) => [ctx.id, i]));
    for (const e of recorded) {
      const alias = /\br(\d+)\b/.exec(e.info.sql)?.[1];
      if (alias !== undefined) assert.equal(index.get(e.request!.id), Number(alias));
    }
    assert.equal(new Set(recorded.map((e) => e.request!.id)).size, 20);
    for (const id of new Set(recorded.map((e) => e.request!.id))) assert.equal(recorded.filter((e) => e.request!.id === id).length, 3);

    const runBoth = async (d: any) => {
      await d.select().from(item).where(eq(item.name, 'item-2'));
      d.all(sql`select ${7} as seven`);
    };
    withLens.length = 0;
    await runBoth(inst.db);
    await runBoth(plain.db);
    assert.deepEqual(withLens, without);

    lens.close();
    assert.equal(Object.prototype.hasOwnProperty.call(inst.client, 'prepare'), false);
    assert.equal(inst.client.open, true, 'the Database is not closed');
    await runBoth(inst.db);
    assert.equal(events(lens).length, 62);
    inst.client.close();
    plain.client.close();
  });
});

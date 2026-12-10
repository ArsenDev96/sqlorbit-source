import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { Kysely, MysqlDialect, PostgresDialect, SqliteDialect, sql } from 'kysely';
import { createPool as createMysqlPool } from 'mysql2';
import pg from 'pg';
import Cursor from 'pg-cursor';
import { SQLOrbit, type QueryEvent } from '@sqlorbit/core';
import { instrumentKysely } from '@sqlorbit/kysely';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { instrumentPg } from '@sqlorbit/pg';
import { PG_SKIP_REASON, SKIP_REASON, silentLogger, testDb, testPg } from '../support/db';

/* Runs against kysely 0.29 (the workspace) and, through tests/compat/driver-versions.mjs, 0.28.17, 0.29.0 and 0.29.7. */
const V028 = require.resolve('kysely').includes(`${sep}cjs${sep}`);
/** Installed Kysely version, read from the package that `kysely` resolves to. */
const KYSELY_VERSION = ((): number[] => {
  for (let dir = dirname(require.resolve('kysely')); dir !== dirname(dir); dir = dirname(dir)) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (manifest.name === 'kysely' && manifest.version) return manifest.version.split('.').map((part) => Number.parseInt(part, 10));
    } catch {
      // no package.json at this level
    }
  }
  throw new Error('kysely package.json not found');
})();
/**
 * Kysely 0.29.0–0.29.3 open the "cancel query" connection without the pool's password (fixed in 0.29.4), so
 * on a password-protected PostgreSQL the cancel fails and the server runs the statement to the end.
 */
const CANCEL_LOSES_PASSWORD = !V028 && KYSELY_VERSION[0] === 0 && KYSELY_VERSION[1] === 29 && (KYSELY_VERSION[2] ?? 0) < 4;

const newLens = () => new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();
const stored = (lens: SQLOrbit): string => JSON.stringify(events(lens).map(({ request: _r, ...e }) => e));
const first = (e: QueryEvent) => e.info.sql.split(' ')[0]!.toUpperCase();

async function inRequest<T>(lens: SQLOrbit, path: string, fn: () => Promise<T>) {
  const ctx = lens.beginRequest('GET', path);
  const result = await lens.context.run(ctx, fn);
  lens.endRequest(ctx, 200, path);
  return { ctx, result };
}

interface Target {
  name: string;
  skip: string | false;
  engine: string;
  /** A dialect over a new pool (or Database) of `max` connections, and how to close it when no Kysely owns it. */
  open(max: number): { dialect: any; pool: any; end(): Promise<void> };
  sleep(seconds: number): ReturnType<typeof sql>;
  duplicateCode: string;
  driverText: RegExp;
  ddl: string[];
  pool?: true;
}

const pgConf = testPg();
const myConf = testDb();
let sqliteDir: string;

const TARGETS: Target[] = [
  {
    name: 'PostgreSQL (pg)',
    skip: pgConf ? false : PG_SKIP_REASON,
    engine: 'postgres',
    open: (max) => {
      const pool = new pg.Pool({ ...pgConf!, max });
      return { dialect: new PostgresDialect({ pool, cursor: Cursor }), pool, end: () => pool.end() };
    },
    sleep: (s) => sql`select pg_sleep(${sql.lit(s)})::text as slept`,
    duplicateCode: '23505',
    driverText: /duplicate key value|at or near|violates/,
    ddl: ['drop table if exists ky_item', 'create table ky_item (id integer primary key, name varchar(50) not null unique, secret varchar(50))'],
    pool: true,
  },
  {
    name: 'MariaDB (mysql2)',
    skip: myConf ? false : SKIP_REASON,
    engine: 'mariadb',
    open: (max) => {
      const pool = createMysqlPool({ host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database, connectionLimit: max });
      return { dialect: new MysqlDialect({ pool }), pool, end: () => new Promise<void>((r) => pool.end(() => r())) };
    },
    sleep: (s) => sql`select sleep(${sql.lit(s)}) as slept`,
    duplicateCode: 'ER_DUP_ENTRY',
    driverText: /Duplicate entry '|right syntax|secret-/,
    ddl: ['drop table if exists ky_item', 'create table ky_item (id int primary key, name varchar(50) not null unique, secret varchar(50))'],
    pool: true,
  },
  {
    name: 'SQLite (better-sqlite3)',
    skip: false,
    engine: 'sqlite',
    open: () => {
      const database = new Database(join(sqliteDir, 'app.db'));
      return { dialect: new SqliteDialect({ database }), pool: database, end: async () => void (database.open && database.close()) };
    },
    sleep: () => sql`select 1 as slept`,
    duplicateCode: 'SQLITE_CONSTRAINT_UNIQUE',
    driverText: /UNIQUE constraint failed|syntax error|secret-/,
    ddl: ['drop table if exists ky_item', 'create table ky_item (id integer primary key, name text not null unique, secret text)'],
  },
];

before(() => {
  sqliteDir = mkdtempSync(join(tmpdir(), 'so-kysely-'));
});
after(() => rmSync(sqliteDir, { recursive: true, force: true }));

for (const t of TARGETS) {
  describe(`@sqlorbit/kysely against ${t.name}`, { skip: t.skip }, () => {
    let admin: Kysely<any>;
    const opened: Array<{ end(): Promise<void> }> = [];
    const open = (max = 2) => {
      const o = t.open(max);
      opened.push(o);
      return o;
    };
    /** A Kysely instance instrumented for `lens` (when given). */
    const kysely = (lens?: SQLOrbit, extra: Record<string, unknown> = {}) => {
      const o = open();
      const so = lens ? instrumentKysely(lens, { engine: t.engine }) : undefined;
      return { db: new Kysely<any>({ dialect: so ? so.dialect(o.dialect) : o.dialect, ...extra }), so, pool: o.pool };
    };

    before(async () => {
      admin = new Kysely<any>({ dialect: open().dialect });
      for (const statement of t.ddl) await sql.raw(statement).execute(admin);
      await admin.insertInto('ky_item').values(Array.from({ length: 8 }, (_, i) => ({ id: i + 1, name: `item-${i + 1}`, secret: `secret-${i + 1}` }))).execute();
    });
    after(async () => {
      await sql.raw('drop table if exists ky_item').execute(admin);
      await admin.destroy();
      for (const o of opened) await o.end().catch(() => undefined);
    });

    it('opens no connection when instrumenting, and records nothing when SQLOrbit is disabled', async () => {
      const off = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
      const o = open();
      const dialect = instrumentKysely(off).dialect(o.dialect);
      assert.equal(dialect, o.dialect);
      const lens = newLens();
      const db = new Kysely<any>({ dialect: instrumentKysely(lens).dialect(dialect) });
      if (t.pool && t.engine === 'postgres') assert.equal(o.pool.totalCount, 0);
      lens.close();
      await db.selectFrom('ky_item').select('id').where('id', '=', 1).execute();
      assert.equal(events(lens).length, 0);
      await db.destroy();
    });

    it('records selects, joins, writes and raw SQL with identical results, attributed and without values', async () => {
      const lens = newLens();
      const { db, so } = kysely(lens);
      const work = async (d: Kysely<any>) => {
        const out: unknown[] = [
          await d.selectFrom('ky_item').selectAll().where('name', '=', 'item-3').execute(),
          await d.selectFrom('ky_item as a').innerJoin('ky_item as b', 'b.id', 'a.id').select(['a.id', 'b.name']).where('a.secret', 'like', 'secret-%').orderBy('a.id').limit(3).execute(),
          (await sql<{ n: number | string }>`select count(*) as n from ky_item where secret like ${'secret-%'}`.execute(d)).rows.map((r) => Number(r.n)),
        ];
        await d.insertInto('ky_item').values({ id: 100, name: 'item-100', secret: 'secret-100' }).execute();
        out.push(Number((await d.updateTable('ky_item').set({ secret: 'secret-101' }).where('id', '=', 100).executeTakeFirst()).numUpdatedRows));
        out.push(Number((await d.deleteFrom('ky_item').where('id', '=', 100).executeTakeFirst()).numDeletedRows));
        return out;
      };
      const expected = await work(admin);
      const { ctx, result } = await inRequest(lens, '/items', () => work(db));
      assert.deepEqual(result, expected);
      const recorded = events(lens);
      assert.deepEqual(recorded.map((e) => e.info.statementType), ['SELECT', 'SELECT', 'SELECT', 'INSERT', 'UPDATE', 'DELETE']);
      assert.ok(recorded.every((e) => e.request?.id === ctx.id && e.success && e.engine === t.engine && e.source === 'kysely'));
      assert.match(recorded[1]!.info.sql, /JOIN/);
      assert.doesNotMatch(stored(lens), /secret-|item-3/);
      assert.equal(so!.stats().recorded, 6);
      await db.destroy();
    });

    it('records failures with the same error, classified from the database code, without the driver message', async () => {
      const lens = newLens();
      const { db } = kysely(lens);
      const failures = async (d: Kysely<any>) => {
        const out: unknown[] = [];
        for (const run of [() => d.insertInto('ky_item').values({ id: 99, name: 'item-1', secret: 'secret-x' }).execute(), () => sql`selec ${'secret-y'}`.execute(d)]) {
          try {
            await run();
            out.push('resolved');
          } catch (e) {
            out.push([(e as Error).constructor.name, (e as { code?: unknown }).code]);
          }
        }
        return out;
      };
      const expected = await failures(admin);
      const { result } = await inRequest(lens, '/fail', () => failures(db));
      assert.deepEqual(result, expected);
      assert.equal((expected[0] as unknown[])[1], t.duplicateCode);
      const recorded = events(lens);
      assert.deepEqual(recorded.map((e) => [e.success, e.error?.category]), [
        [false, 'constraint'],
        [false, t.engine === 'sqlite' ? 'unknown' : 'syntax'],
      ]);
      assert.equal(recorded[0]!.error?.code, t.duplicateCode);
      assert.doesNotMatch(stored(lens), t.driverText);
      await db.destroy();
    });

    it('records transaction control, savepoints included, attributed to the request, and keeps the outcome', async () => {
      const lens = newLens();
      const { db } = kysely(lens);
      const { ctx } = await inRequest(lens, '/tx', async () => {
        await db.transaction().execute(async (trx) => {
          await trx.insertInto('ky_item').values({ id: 200, name: 'item-200', secret: 'secret-200' }).execute();
        });
        await assert.rejects(
          db.transaction().execute(async (trx) => {
            await trx.deleteFrom('ky_item').where('id', '=', 200).execute();
            throw new Error('abort');
          }),
          /abort/,
        );
        const trx = await db.startTransaction().execute();
        const sp = await trx.savepoint('sp1').execute();
        await sp.updateTable('ky_item').set({ secret: 'secret-201' }).where('id', '=', 200).execute();
        await sp.rollbackToSavepoint('sp1').execute();
        await trx.commit().execute();
      });
      const recorded = events(lens);
      lens.close();
      assert.deepEqual(await admin.selectFrom('ky_item').select(['id', 'secret']).where('id', '=', 200).execute(), [{ id: 200, secret: 'secret-200' }]);
      await admin.deleteFrom('ky_item').where('id', '=', 200).execute();
      assert.deepEqual(recorded.map(first), ['BEGIN', 'INSERT', 'COMMIT', 'BEGIN', 'DELETE', 'ROLLBACK', 'BEGIN', 'SAVEPOINT', 'UPDATE', 'ROLLBACK', 'COMMIT']);
      assert.ok(recorded.every((e) => e.request?.id === ctx.id));
      await db.destroy();
    });

    it('records streams once, with identical rows, also when the consumer stops early', async () => {
      const lens = newLens();
      const { db, so } = kysely(lens);
      const read = async (d: Kysely<any>) => {
        const all: unknown[] = [];
        for await (const row of d.selectFrom('ky_item').select(['id', 'name']).orderBy('id').stream(3)) all.push(row);
        const some: unknown[] = [];
        for await (const row of d.selectFrom('ky_item').select('id').orderBy('id').stream(2)) {
          some.push(row);
          if (some.length === 2) break;
        }
        return [all, some];
      };
      const expected = await read(admin);
      const { ctx, result } = await inRequest(lens, '/stream', () => read(db));
      assert.deepEqual(result, expected);
      assert.equal((expected[0] as unknown[]).length, 8);
      const recorded = events(lens);
      assert.equal(recorded.length, 2);
      assert.ok(recorded.every((e) => e.success && e.request?.id === ctx.id && e.info.statementType === 'SELECT'));
      assert.equal(so!.stats().streams, 2);
      await db.destroy();
    });

    it('keeps 20 concurrent requests apart on a 2-connection pool, transactions included', async () => {
      const lens = newLens();
      const { db } = kysely(lens);
      const requests = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          delay(i % 4).then(() =>
            inRequest(lens, `/r/${i}`, async () => {
              await sql`select 1 as ${sql.ref(`r${i}`)}`.execute(db);
              await db.selectFrom('ky_item').select('name').where('id', '=', (i % 8) + 1).execute();
              await db.transaction().execute(async (trx) => {
                await sql`select 2 as ${sql.ref(`r${i}`)}`.execute(trx);
              });
            }),
          ),
        ),
      );
      const recorded = events(lens);
      assert.equal(recorded.length, 20 * 5);
      const index = new Map(requests.map(({ ctx }, i) => [ctx.id, i]));
      for (const { ctx } of requests) assert.equal(recorded.filter((e) => e.request?.id === ctx.id).length, 5);
      const aliased = recorded.filter((e) => /\br\d+\b/.test(e.info.sql));
      assert.equal(aliased.length, 40);
      for (const e of aliased) assert.equal(index.get(e.request!.id), Number(/\br(\d+)\b/.exec(e.info.sql)![1]));
      await db.destroy();
    });

    if (t.pool) {
      it('measures the statement on its connection: a slow statement is slow, pool wait is not included', async () => {
        const lens = newLens();
        const { db } = kysely(lens);
        await inRequest(lens, '/slow', () => t.sleep(0.15).execute(db));
        const busy = [t.sleep(0.3).execute(db), t.sleep(0.3).execute(db)];
        await delay(50);
        const started = performance.now();
        await db.selectFrom('ky_item').select('id').where('id', '=', 1).execute();
        const waited = performance.now() - started;
        await Promise.all(busy);
        const recorded = events(lens);
        assert.ok(recorded[0]!.durationMs >= 140, `slow statement ${recorded[0]!.durationMs} ms`);
        const quick = recorded.find((e) => !/sleep/i.test(e.info.sql))!;
        assert.ok(waited >= 150, `waited ${waited} ms`);
        assert.ok(quick.durationMs < waited - 100, `recorded ${quick.durationMs} ms of ${waited} ms`);
        await db.destroy();
      });
    }

    it("keeps the application's Kysely log option, and works on after dispose() and close()", async () => {
      const lens = newLens();
      const logged: string[] = [];
      const { db, so } = kysely(lens, { log: (e: { level: string; query: { sql: string } }) => logged.push(`${e.level}:${e.query.sql}`) });
      await db.selectFrom('ky_item').select('id').where('id', '=', 4).execute();
      await assert.rejects(sql`selec 1`.execute(db));
      assert.equal(logged.length, 2);
      assert.equal(events(lens).length, 2);
      so!.dispose();
      await db.selectFrom('ky_item').select('id').where('id', '=', 5).execute();
      assert.equal(events(lens).length, 2);
      assert.equal(logged.length, 3, 'the log still runs');
      lens.close();
      await db.destroy();
    });

    if (t.engine === 'postgres') {
      it('records each statement once with @sqlorbit/pg on the same pool; an independent observer sees the same statements', async () => {
        const lens = newLens();
        const observer = newLens();
        const { db, so, pool } = kysely(lens);
        instrumentPg(pool, lens);
        instrumentPg(pool, observer);
        const { ctx } = await inRequest(lens, '/both', async () => {
          await db.selectFrom('ky_item').selectAll().where('id', '=', 1).execute();
          await db.transaction().execute(async (trx) => {
            await trx.selectFrom('ky_item').select('id').execute();
          });
          for await (const _ of db.selectFrom('ky_item').select('id').stream()) void _;
        });
        const recorded = events(lens);
        assert.deepEqual(recorded.map((e) => [e.source, first(e)]), [
          ['pg', 'SELECT'],
          ['pg', 'BEGIN'],
          ['pg', 'SELECT'],
          ['pg', 'COMMIT'],
          ['kysely', 'SELECT'],
        ], 'a pg-cursor stream is not recorded by @sqlorbit/pg, so Kysely keeps it');
        assert.ok(recorded.every((e) => e.request?.id === ctx.id));
        assert.deepEqual(so!.stats(), { recorded: 1, failed: 0, handedOff: 4, streams: 1 });
        assert.equal(events(observer).length, 4);
        observer.close();
        lens.close();
        await db.destroy();
      });

      it('records a query cancelled through an abort signal as the database reports it', { skip: V028 && 'abort signals are Kysely 0.29+' }, async () => {
        const lens = newLens();
        const { db } = kysely(lens);
        const started = performance.now();
        await assert.rejects(inRequest(lens, '/abort', () => t.sleep(2).execute(db, { signal: AbortSignal.timeout(100), inflightQueryAbortStrategy: 'cancel query' } as never)));
        assert.ok(performance.now() - started < 1500);
        if (CANCEL_LOSES_PASSWORD) {
          // Kysely's cancel cannot authenticate: PostgreSQL finishes the statement, and it is recorded once, as completed.
          for (let i = 0; i < 200 && events(lens).length === 0; i++) await delay(20);
          const recorded = events(lens);
          assert.equal(recorded.length, 1);
          assert.equal(recorded[0]?.success, true);
          assert.ok(recorded[0]!.durationMs >= 1900 && recorded[0]!.request);
        } else {
          for (let i = 0; i < 50 && events(lens).length === 0; i++) await delay(20);
          const [e] = events(lens);
          assert.equal(e?.success, false);
          assert.deepEqual([e?.error?.code, e?.error?.category], ['57014', 'timeout']);
          assert.ok(e!.durationMs < 1500 && e!.request);
        }
        lens.close();
        await db.destroy();
      });
    }

    if (t.engine === 'mariadb') {
      it("records each statement once with @sqlorbit/mysql2 on the same SQLOrbit, with Kysely's placeholder SQL", async () => {
        const lens = newLens();
        const { db, so } = kysely(lens);
        instrumentMysql2(lens, { engine: 'mariadb' });
        const { ctx } = await inRequest(lens, '/both', async () => {
          await db.selectFrom('ky_item').selectAll().where('name', '=', "it's \\ secret-q").execute();
          await db.transaction().execute(async (trx) => {
            await trx.updateTable('ky_item').set({ secret: 'secret-z' }).where('id', '=', 1).execute();
          });
          await db.updateTable('ky_item').set({ secret: 'secret-1' }).where('id', '=', 1).execute();
        });
        const recorded = events(lens);
        assert.deepEqual(recorded.map((e) => [e.source, first(e)]), [
          ['mysql2', 'SELECT'],
          ['mysql2', 'BEGIN'],
          ['mysql2', 'UPDATE'],
          ['mysql2', 'COMMIT'],
          ['mysql2', 'UPDATE'],
        ]);
        assert.ok(recorded.every((e) => e.request?.id === ctx.id && !e.info.sql.includes('rest redacted')), 'the offered SQL has placeholders, so a quote in a value does not truncate it');
        assert.doesNotMatch(stored(lens), /secret-/);
        assert.equal(so!.stats().handedOff, 5);
        lens.close();
        await db.destroy();
      });
    }
  });
}

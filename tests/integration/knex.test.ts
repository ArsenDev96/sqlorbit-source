import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { knex, type Knex } from 'knex';
import mysqlPromise from 'mysql2/promise';
import pg from 'pg';
import { SQLOrbit, type QueryEvent } from '@sqlorbit/core';
import { instrumentKnex, knexInstrumentationStats } from '@sqlorbit/knex';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { instrumentPg } from '@sqlorbit/pg';
import { FAMILY_SKIP, PG_SKIP_REASON, SKIP_REASON, detectServer, silentLogger, testDb, testPg, type ServerInfo } from '../support/db';

const newLens = (options = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();

async function inRequest<T>(lens: SQLOrbit, path: string, fn: () => Promise<T>) {
  const ctx = lens.beginRequest('GET', path);
  const result = await lens.context.run(ctx, fn);
  lens.endRequest(ctx, 200, path);
  return { ctx, result };
}

const pgConf = testPg();
const myConf = testDb();

interface Target {
  name: string;
  skip: string | false;
  engine: string;
  config: () => Knex.Config;
  /** Rows of a raw SELECT, independent of the dialect's raw result shape. */
  rows: (raw: unknown) => Array<Record<string, unknown>>;
  sleep: (seconds: number) => string;
}

const TARGETS: Target[] = [
  {
    name: 'PostgreSQL (pg)',
    skip: pgConf ? false : PG_SKIP_REASON,
    engine: 'postgres',
    config: () => ({ client: 'pg', connection: { ...pgConf! }, pool: { min: 0, max: 2 } }),
    rows: (raw) => (raw as { rows: Array<Record<string, unknown>> }).rows,
    sleep: (s) => `select pg_sleep(${s})`,
  },
  {
    name: 'MariaDB (mysql2)',
    skip: myConf ? false : SKIP_REASON,
    engine: 'mysql',
    config: () => ({ client: 'mysql2', connection: { host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database }, pool: { min: 0, max: 2 } }),
    rows: (raw) => (raw as [Array<Record<string, unknown>>])[0],
    sleep: (s) => `select sleep(${s})`,
  },
];

for (const t of TARGETS) {
  describe(`@sqlorbit/knex against ${t.name}`, { skip: t.skip }, () => {
    let plain: Knex;
    /** MariaDB or MySQL behind the mysql2 target; undefined for PostgreSQL. */
    let server: ServerInfo | undefined;
    before(async () => {
      if (t.engine === 'mysql') server = await detectServer(myConf!);
      plain = knex(t.config());
      await plain.schema.dropTableIfExists('so_kx');
      await plain.schema.createTable('so_kx', (tb) => {
        tb.integer('id').primary();
        tb.string('name', 50).notNullable().unique();
        tb.string('secret', 50);
      });
      await plain('so_kx').insert(Array.from({ length: 8 }, (_, i) => ({ id: i + 1, name: `item-${i + 1}`, secret: `hunter2-${i + 1}` })));
    });
    after(async () => {
      await plain.schema.dropTableIfExists('so_kx');
      await plain.destroy();
    });

    it('opens no connection when instrumenting, and records nothing when SQLOrbit is disabled', async () => {
      const db = knex(t.config());
      const lens = newLens();
      instrumentKnex(db, lens);
      const pool = db.client.pool as { numUsed(): number; numFree(): number; numPendingCreates(): number };
      assert.equal(pool.numUsed() + pool.numFree() + pool.numPendingCreates(), 0);
      const off = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
      instrumentKnex(db, off);
      await db('so_kx').count({ n: '*' });
      assert.equal(events(off).length, 0);
      lens.close();
      await db.destroy();
    });

    it('records builder and raw queries, promise and callback, with results identical to uninstrumented Knex', async () => {
      const db = knex(t.config());
      const lens = newLens();
      instrumentKnex(db, lens);
      try {
        const sel = (k: Knex) => k('so_kx').where({ id: 3 }).select('id', 'name');
        assert.deepEqual(await sel(db), await sel(plain));
        assert.deepEqual(t.rows(await db.raw('select name from so_kx where id = ?', [4])), t.rows(await plain.raw('select name from so_kx where id = ?', [4])));
        assert.deepEqual(await db('so_kx').where('id', '>', 5).orderBy('id').pluck('name'), await plain('so_kx').where('id', '>', 5).orderBy('id').pluck('name'));
        const viaCallback = await new Promise((resolve, reject) => db('so_kx').where({ id: 2 }).first('name').asCallback((err: unknown, row: unknown) => (err ? reject(err) : resolve(row))));
        assert.deepEqual(viaCallback, { name: 'item-2' });
        await db('so_kx').insert({ id: 50, name: 'tmp-50', secret: 'hunter2-50' });
        assert.equal(await db('so_kx').where({ id: 50 }).update({ secret: 'hunter2-51' }), 1);
        assert.equal(await db('so_kx').where({ id: 50 }).del(), 1);
        const recorded = events(lens);
        assert.deepEqual(
          recorded.map((e) => e.info.statementType),
          ['SELECT', 'SELECT', 'SELECT', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'],
        );
        assert.ok(recorded.every((e) => e.source === 'knex' && e.engine === t.engine && e.success));
        const text = JSON.stringify(recorded.map((e) => e.info.sql)) + JSON.stringify(lens.snapshot());
        assert.ok(!text.includes('hunter2') && !text.includes('item-'), 'no bound values stored');
      } finally {
        lens.close();
        await db.destroy();
      }
    });

    it('records failed queries; the application gets the same error as without SQLOrbit', async () => {
      const db = knex(t.config());
      const lens = newLens();
      instrumentKnex(db, lens);
      try {
        const dup = (k: Knex) => k('so_kx').insert({ id: 99, name: 'item-1', secret: 'hunter2-99' }).then(() => undefined, (e: Error & { code?: string }) => e);
        const [mine, theirs] = [await dup(db), await dup(plain)];
        assert.ok(mine instanceof Error && theirs instanceof Error);
        assert.equal(mine.constructor, theirs.constructor);
        assert.equal(mine.code, theirs.code);
        assert.equal(mine.message, theirs.message);
        const syntax = await db.raw('selec 1').then(() => undefined, (e: Error) => e);
        assert.ok(syntax instanceof Error);
        const [e1, e2] = events(lens);
        assert.equal(e1?.success, false);
        assert.equal(e1?.error?.category, 'constraint');
        assert.equal(e2?.success, false);
        const text = JSON.stringify(lens.snapshot()) + JSON.stringify(events(lens));
        assert.ok(!text.includes('hunter2') && !text.includes(mine.message), 'neither values nor the driver message are stored');
      } finally {
        lens.close();
        await db.destroy();
      }
    });

    it('records queries in committed and rolled-back transactions without changing their outcome', async () => {
      const db = knex(t.config());
      const lens = newLens();
      instrumentKnex(db, lens);
      try {
        const { ctx } = await inRequest(lens, '/trx', async () => {
          await db.transaction(async (trx) => {
            await trx('so_kx').insert({ id: 60, name: 'trx-60' });
          });
          await db
            .transaction(async (trx) => {
              await trx('so_kx').insert({ id: 61, name: 'trx-61' });
              throw new Error('rollback please');
            })
            .catch(() => undefined);
          const trx = await db.transaction();
          await trx('so_kx').insert({ id: 62, name: 'trx-62' });
          await trx.rollback();
        });
        assert.deepEqual(await plain('so_kx').whereIn('id', [60, 61, 62]).pluck('id'), [60]);
        const mine = events(lens).filter((e) => e.request === ctx);
        assert.equal(mine.length, 3);
        assert.ok(mine.every((e) => e.info.statementType === 'INSERT'));
        assert.ok(knexInstrumentationStats(db, lens)!.untracked >= 6, 'BEGIN/COMMIT/ROLLBACK counted, not recorded');
      } finally {
        await plain('so_kx').where({ id: 60 }).del();
        lens.close();
        await db.destroy();
      }
    });

    it('attributes every query to its own request: 20 concurrent requests on a 2-connection pool', async () => {
      const db = knex(t.config());
      const lens = newLens();
      instrumentKnex(db, lens);
      try {
        const runs = await Promise.all(
          Array.from({ length: 20 }, (_, i) =>
            inRequest(lens, `/c/${i}`, async () => {
              await delay(Math.random() * 5);
              const raw = t.rows(await db.raw(`select ? as r${i}`, [i]));
              await db.transaction(async (trx) => trx('so_kx').where({ id: (i % 8) + 1 }).select(`name as t${i}`));
              return raw;
            }),
          ),
        );
        for (const [i, { ctx, result }] of runs.entries()) {
          assert.equal(String(result[0]?.[`r${i}`]), String(i));
          const mine = events(lens).filter((e) => e.request === ctx);
          assert.equal(mine.length, 2, `request ${i}`);
          assert.ok(mine.every((e) => e.info.sql.includes(`r${i}`) || e.info.sql.includes(`t${i}`)), `request ${i} got another request's query`);
        }
      } finally {
        lens.close();
        await db.destroy();
      }
    });

    it('identifies slow and repeated (N+1) queries per endpoint', async () => {
      const db = knex(t.config());
      const lens = newLens({ slowQueryThresholdMs: 100 });
      instrumentKnex(db, lens);
      try {
        await inRequest(lens, '/orders', async () => {
          const ids = await db('so_kx').orderBy('id').pluck('id');
          for (const id of ids) await db('so_kx').where({ id }).first('secret');
          await db.raw(t.sleep(0.15));
        });
        const snap = lens.snapshot();
        assert.ok(snap.warnings.some((w) => w.kind === 'possible-n-plus-one' && w.endpoint === 'GET /orders'));
        assert.equal(snap.summary.slowQueries, 1);
        assert.ok(!JSON.stringify(snap).includes('hunter2'));
      } finally {
        lens.close();
        await db.destroy();
      }
    });

    it('a query cancelled by a Knex timeout: same error for the application', async (ctx) => {
      // MySQL ends a killed SLEEP() normally (it returns 1): no error reaches Knex, so there is no event to record. The row-lock test below
      // is the deterministic cancellation on every server, and "SLEEP() and BENCHMARK() cancelled…" pins what MySQL does with this one.
      if (server?.family === 'mysql') return ctx.skip(FAMILY_SKIP.mysqlSleepNoError);
      const db = knex(t.config());
      const lens = newLens();
      instrumentKnex(db, lens);
      try {
        const run = (k: Knex) => k.raw(t.sleep(2)).timeout(200, { cancel: true }).then(() => undefined, (e: Error) => e);
        const [mine, theirs] = [await run(db), await run(plain)];
        assert.equal(mine?.name, 'KnexTimeoutError');
        assert.equal(mine?.name, theirs?.name);
        assert.equal(mine?.message, theirs?.message);
        // The database reports the cancelled statement as an error (pg 57014, MariaDB 1317), which Knex emits.
        await delay(50);
        const recorded = events(lens);
        assert.equal(recorded.length, 1);
        assert.equal(recorded[0]?.success, false);
        assert.equal(recorded[0]?.error?.category, 'timeout');
        assert.ok(recorded[0]!.durationMs >= 150 && recorded[0]!.durationMs < 1500, `${recorded[0]?.durationMs} ms`);
      } finally {
        lens.close();
        await db.destroy();
      }
    });

    it('a statement waiting on a row lock, cancelled by a Knex timeout: same error for the application, recorded once as a timeout', async () => {
      // Deterministic on every server: the UPDATE cannot finish while another transaction holds the row, so the only way it ends is the
      // cancel (pg_cancel_backend, KILL QUERY), and every server reports a cancelled lock wait as an error (57014, 1317).
      const db = knex(t.config());
      const lens = newLens();
      instrumentKnex(db, lens);
      const holder = await plain.transaction();
      try {
        await holder('so_kx').where({ id: 1 }).forUpdate().first('id');
        const run = (k: Knex) => k('so_kx').where({ id: 1 }).update({ secret: 'hunter2-cancelled' }).timeout(200, { cancel: true }).then(() => undefined, (e: Error) => e);
        const [mine, theirs] = [await run(db), await run(plain)];
        assert.equal(mine?.name, 'KnexTimeoutError');
        assert.equal(mine?.name, theirs?.name);
        assert.equal(mine?.message, theirs?.message);
        // Knex rejects the application's promise first; the server's error arrives once the cancel has reached it.
        for (let i = 0; i < 100 && events(lens).length === 0; i++) await delay(20);
        const recorded = events(lens);
        assert.equal(recorded.length, 1);
        assert.equal(recorded[0]?.success, false);
        assert.equal(recorded[0]?.error?.category, 'timeout');
        assert.equal(recorded[0]?.error?.code, t.engine === 'postgres' ? '57014' : 'ER_QUERY_INTERRUPTED');
        assert.ok(recorded[0]!.durationMs >= 150 && recorded[0]!.durationMs < 1500, `${recorded[0]?.durationMs} ms`);
        assert.ok(!JSON.stringify([recorded, lens.snapshot()]).includes('hunter2'), 'no bound value stored');
      } finally {
        await holder.rollback();
        lens.close();
        await db.destroy();
      }
      assert.equal(await plain('so_kx').where({ id: 1 }).first('secret').then((r: { secret: string }) => r.secret), 'hunter2-1', 'neither UPDATE ran');
    });

    it('not recorded (documented): a timeout without cancel, and streams; both behave as without SQLOrbit', async () => {
      const db = knex(t.config());
      const lens = newLens();
      instrumentKnex(db, lens);
      try {
        const timedOut = await db.raw(t.sleep(0.5)).timeout(100).then(() => undefined, (e: Error) => e.name);
        assert.equal(timedOut, 'KnexTimeoutError');
        await delay(700); // the statement has finished on the server; Knex emits nothing for it
        if (t.engine === 'mysql') {
          const streamed: unknown[] = [];
          await new Promise<void>((resolve, reject) => {
            const stream = db('so_kx').orderBy('id').select('id').stream();
            stream.on('data', (r: unknown) => streamed.push(r));
            stream.on('end', () => resolve());
            stream.on('error', reject);
          });
          assert.deepEqual(streamed, await plain('so_kx').orderBy('id').select('id'));
        }
        assert.equal(events(lens).length, 0);
        assert.equal(knexInstrumentationStats(db, lens)?.recorded, 0);
      } finally {
        lens.close();
        await db.destroy();
      }
    });

    it('preserves application listeners; close() removes only SQLOrbit and the application keeps working', async () => {
      const db = knex(t.config());
      const lens = newLens();
      const seen: string[] = [];
      db.on('query-response', () => seen.push('app'));
      instrumentKnex(db, lens);
      await db('so_kx').where({ id: 1 }).first('id');
      lens.close();
      assert.equal(db.listenerCount('query-response'), 1);
      assert.deepEqual(await db('so_kx').where({ id: 1 }).first('id'), { id: 1 });
      assert.deepEqual(seen, ['app', 'app']);
      assert.equal(events(lens).length, 1);
      await db.destroy();
    });

    it('leaves results and errors unchanged when SQLOrbit fails internally', async () => {
      const db = knex(t.config());
      const lens = newLens();
      instrumentKnex(db, lens);
      (lens as { record: unknown }).record = () => {
        throw new Error('injected');
      };
      try {
        assert.deepEqual(await db('so_kx').where({ id: 5 }).first('name'), { name: 'item-5' });
        const err = await db('so_kx').insert({ id: 98, name: 'item-2' }).then(() => undefined, (e: { code?: string }) => e.code);
        assert.ok(err);
      } finally {
        lens.close();
        await db.destroy();
      }
    });
  });
}

/**
 * What a cancelled SLEEP() or BENCHMARK() leaves to record depends on the server, not on SQLOrbit. KILL QUERY interrupts both at once, but
 * MySQL then ends SLEEP() normally (it returns 1) and both families end BENCHMARK() normally (it returns 0); only MariaDB's SLEEP() fails,
 * with 1317. Knex has rejected the application's promise already and reports a statement that ends normally to nobody, so there is nothing
 * for SQLOrbit to record: the execution is missing from the dashboard (under-recording only; no text reaches any output). The application
 * sees the same KnexTimeoutError, at the same time, with or without SQLOrbit. Measured on MySQL 8.0.44 and 8.4.8 and MariaDB 11.4.13; see
 * the internal MySQL 8 verification records. This pins the current behaviour: a change in it (for example SQLOrbit recording these) fails here.
 */
describe('@sqlorbit/knex: SLEEP() and BENCHMARK() cancelled on MariaDB and MySQL', { skip: myConf ? false : SKIP_REASON }, () => {
  it('same error for the application; recorded as a timeout only where the server ends the statement with an error (documented)', async () => {
    const server = await detectServer(myConf!);
    const config = (): Knex.Config => ({ client: 'mysql2', connection: { host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database }, pool: { min: 0, max: 2 } });
    const plain = knex(config());
    try {
      const cases: Array<[string, boolean]> = [
        ['select sleep(2)', server.family === 'mariadb'],
        ["select benchmark(2000000000, md5('x'))", false],
      ];
      for (const [sql, raisesError] of cases) {
        // What the server does, without Knex or SQLOrbit: the statement, killed from a second connection after 200 ms.
        const [a, b] = [await mysqlPromise.createConnection(config().connection as mysqlPromise.ConnectionOptions), await mysqlPromise.createConnection(config().connection as mysqlPromise.ConnectionOptions)];
        try {
          const ended = a.query(sql).then(() => 'normally', (e: { code?: string }) => e.code);
          await delay(200);
          await b.query('KILL QUERY ?', [a.threadId]);
          assert.equal(await ended, raisesError ? 'ER_QUERY_INTERRUPTED' : 'normally', `${sql} killed on ${server.version}`);
        } finally {
          await a.end();
          await b.end();
        }
        const db = knex(config());
        const lens = newLens();
        instrumentKnex(db, lens);
        try {
          const run = async (k: Knex) => {
            const t0 = performance.now();
            const err = await k.raw(sql).timeout(200, { cancel: true }).then(() => undefined, (e: Error) => e);
            return { err, ms: performance.now() - t0 };
          };
          const [mine, theirs] = [await run(db), await run(plain)];
          assert.equal(mine.err?.name, 'KnexTimeoutError', sql);
          assert.equal(mine.err?.message, theirs.err?.message, sql);
          assert.ok(mine.ms < 1500 && theirs.ms < 1500, `${sql}: rejected after ${Math.round(mine.ms)} ms (${Math.round(theirs.ms)} ms without SQLOrbit)`);
          // Long enough for the statement to have ended on the server, killed or not (SLEEP(2) would end by itself at 2 s).
          await delay(2500);
          const recorded = events(lens);
          if (raisesError) {
            assert.equal(recorded.length, 1, `${sql} on ${server.version}`);
            assert.deepEqual([recorded[0]?.success, recorded[0]?.error?.category, recorded[0]?.error?.code], [false, 'timeout', 'ER_QUERY_INTERRUPTED']);
          } else {
            assert.equal(recorded.length, 0, `${sql} on ${server.version}: the server ended it normally, Knex reported nothing`);
            assert.equal(knexInstrumentationStats(db, lens)?.recorded, 0);
          }
        } finally {
          lens.close();
          await db.destroy();
        }
      }
    } finally {
      await plain.destroy();
    }
  });
});

describe('@sqlorbit/knex with @sqlorbit/pg on the same connections (PostgreSQL)', { skip: pgConf ? false : PG_SKIP_REASON }, () => {
  it('records each Knex query once (by the pg adapter); other pg queries are unaffected', async () => {
    const lens = newLens();
    const db = knex({
      client: 'pg',
      connection: { ...pgConf! },
      pool: {
        min: 0,
        max: 2,
        afterCreate: (conn: pg.Client, done: (err: Error | null, conn: pg.Client) => void) => {
          instrumentPg(conn, lens);
          done(null, conn);
        },
      },
    });
    instrumentKnex(db, lens);
    const other = new pg.Client({ ...pgConf! });
    await other.connect();
    instrumentPg(other, lens);
    try {
      await inRequest(lens, '/both', async () => {
        await db.raw('select ? as a', [1]);
        await db.transaction(async (trx) => trx.raw('select ? as b', [2]));
        await other.query('select $1::int as unrelated', [3]);
      });
      const recorded = events(lens);
      const sqls = recorded.map((e) => e.info.sql);
      assert.equal(sqls.filter((s) => s.includes(' AS a')).length, 1);
      assert.equal(sqls.filter((s) => s.includes(' AS b')).length, 1);
      assert.equal(sqls.filter((s) => s.includes('unrelated')).length, 1);
      assert.ok(recorded.every((e) => e.source === 'pg'), 'the driver adapter records; Knex hands off');
      assert.ok(sqls.some((s) => s.startsWith('BEGIN')) && sqls.some((s) => s.startsWith('COMMIT')), 'transaction statements recorded by pg');
      assert.equal(knexInstrumentationStats(db, lens)?.recorded, 0);
      assert.equal(knexInstrumentationStats(db, lens)?.handedOff, 2);
    } finally {
      lens.close();
      await other.end();
      await db.destroy();
    }
  });
});

describe('@sqlorbit/knex with @sqlorbit/mysql2 (MariaDB)', { skip: myConf ? false : SKIP_REASON }, () => {
  const config = () => ({ host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database });

  it("records each Knex query once (by the mysql2 adapter, with Knex's placeholder SQL); other mysql2 queries are unaffected", async () => {
    const lens = newLens();
    instrumentMysql2(lens, { engine: 'mariadb' });
    const db = knex({ client: 'mysql2', connection: config(), pool: { min: 0, max: 2 } });
    instrumentKnex(db, lens);
    const other = await mysqlPromise.createConnection(config());
    try {
      await db.raw('select ? as a', ["O'Brien \\ said"]);
      await db.transaction(async (trx) => trx.raw('select ? as b', [2]));
      await other.query('select ? as unrelated', [3]);
      const rows: unknown[] = [];
      await new Promise<void>((resolve, reject) => {
        const stream = db.raw('select ? as streamed', [4]).stream();
        stream.on('data', (r: unknown) => rows.push(r));
        stream.on('end', () => resolve());
        stream.on('error', reject);
      });
      assert.equal(rows.length, 1);
      const recorded = events(lens);
      const sqls = recorded.map((e) => e.info.sql);
      assert.deepEqual(
        ['a', 'b', 'unrelated', 'streamed'].map((alias) => sqls.filter((s) => s.includes(` AS ${alias}`)).length),
        [1, 1, 1, 1],
        JSON.stringify(sqls),
      );
      const a = recorded.find((e) => e.info.sql.includes(' AS a'));
      assert.equal(a?.source, 'mysql2');
      assert.equal(a?.info.sql, 'SELECT ? AS a', "Knex's SQL, not mysql2's interpolated text (which would be cut at the quote)");
      assert.equal(knexInstrumentationStats(db, lens)?.recorded, 0);
      assert.equal(knexInstrumentationStats(db, lens)?.handedOff, 2);
    } finally {
      lens.close();
      await other.end();
      await db.destroy();
    }
  });
});

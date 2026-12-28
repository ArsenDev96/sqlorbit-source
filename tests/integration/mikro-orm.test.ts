import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { DefaultLogger, EntitySchema, type LoggerOptions } from '@mikro-orm/core';
import { MikroORM as MariaDbMikroORM } from '@mikro-orm/mariadb';
import { MikroORM as PostgreSqlMikroORM, type EntityManager, type Options } from '@mikro-orm/postgresql';
import { MYSQL_CLAIM, SQLOrbit, type QueryEvent } from '@sqlorbit/core';
import { instrumentMikroOrm } from '@sqlorbit/mikro-orm';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { instrumentPg } from '@sqlorbit/pg';
import { PG_SKIP_REASON, SKIP_REASON, silentLogger, testDb, testPg } from '../support/db';

// MikroORM 7 sends MariaDB queries through mysql2; MikroORM 6's mariadb driver uses the `mariadb` package.
const ORM_MAJOR = Number((require('@mikro-orm/core/package.json') as { version: string }).version.split('.')[0]);
// The mysql2 copy MikroORM 7 uses (through @mikro-orm/mysql). @sqlorbit/mysql2 sees mysql2 >= 3.20.0 only;
// MikroORM 7 before 7.0.14 (not supported, but the suite can run against it) pinned 3.19.1.
const versionFrom = (pkg: string, from: string) => (require(require.resolve(`${pkg}/package.json`, { paths: [from] })) as { version: string }).version;
const ORM_MYSQL2_TRACES =
  ORM_MAJOR >= 7 &&
  (() => {
    const mysqlDir = dirname(require.resolve('@mikro-orm/mysql/package.json', { paths: [dirname(require.resolve('@mikro-orm/mariadb/package.json'))] }));
    const [major = 0, minor = 0] = versionFrom('mysql2', mysqlDir).split('.').map(Number);
    return major > 3 || (major === 3 && minor >= 20);
  })();

const newLens = (options = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();
// Queries MikroORM runs through its connection on its own: the database-existence check of an ORM
// instance (`ensureDatabase`: MikroORM 7 before its first query, MikroORM 6 inside `MikroORM.init()`),
// and on MariaDB the auto_increment_increment lookup before the first insert. They are recorded like
// any query (attributed to the request that triggered them, if any); the tests set them aside.
const HOUSEKEEPING = /^(SHOW variables LIKE \?|SELECT \? FROM pg_database WHERE datname = \?|SELECT \? FROM information_schema\.schemata WHERE schema_name = \?)$/;
const ours = (lens: SQLOrbit): QueryEvent[] => events(lens).filter((e) => !HOUSEKEEPING.test(e.info.sql));
const defaultLogger = (options: LoggerOptions) => new DefaultLogger(options);

async function inRequest<T>(lens: SQLOrbit, path: string, fn: () => Promise<T>) {
  const ctx = lens.beginRequest('GET', path);
  const result = await lens.context.run(ctx, fn);
  lens.endRequest(ctx, 200, path);
  return { ctx, result };
}

// What the tests use of an ORM instance; the same for both drivers and for MikroORM 6 and 7.
interface Orm {
  em: EntityManager;
  close(): Promise<void>;
}

interface Item {
  id: number;
  name: string;
  secret?: string | null;
}
const ItemSchema = new EntitySchema<Item>({
  name: 'Item',
  tableName: 'so_mo',
  properties: { id: { type: 'number', primary: true }, name: { type: 'string', unique: true }, secret: { type: 'string', nullable: true } },
});

const pgConf = testPg();
const myConf = testDb();

interface Target {
  name: string;
  skip: string | false;
  engine: string;
  init: (options: Options) => Promise<Orm>;
  connection: Options;
  sleep: (seconds: number) => string;
}

const TARGETS: Target[] = [
  {
    name: 'PostgreSQL (@mikro-orm/postgresql)',
    skip: pgConf ? false : PG_SKIP_REASON,
    engine: 'postgresql',
    init: (o) => PostgreSqlMikroORM.init(o) as unknown as Promise<Orm>,
    connection: { host: pgConf?.host, port: pgConf?.port, user: pgConf?.user, password: pgConf?.password, dbName: pgConf?.database },
    sleep: (s) => `select pg_sleep(${s})`,
  },
  {
    name: 'MariaDB (@mikro-orm/mariadb)',
    skip: myConf ? false : SKIP_REASON,
    engine: 'mariadb',
    init: (o) => MariaDbMikroORM.init(o as never) as unknown as Promise<Orm>,
    connection: { host: myConf?.host, port: myConf?.port, user: myConf?.username, password: myConf?.password, dbName: myConf?.database },
    sleep: (s) => `select sleep(${s})`,
  },
];

for (const t of TARGETS) {
  describe(`@sqlorbit/mikro-orm (MikroORM ${ORM_MAJOR}) against ${t.name}`, { skip: t.skip }, () => {
    const open = (loggerFactory: Options['loggerFactory'] = defaultLogger, extra: Options = {}) =>
      t.init({ ...t.connection, entities: [ItemSchema], loggerFactory, pool: { min: 0, max: 2 }, allowGlobalContext: true, ...extra });
    let plain: Orm;
    before(async () => {
      plain = await open();
      const conn = plain.em.getConnection();
      await conn.execute('drop table if exists so_mo');
      await conn.execute('create table so_mo (id int primary key, name varchar(50) not null unique, secret varchar(50))');
      for (let i = 1; i <= 8; i++) await conn.execute('insert into so_mo (id, name, secret) values (?, ?, ?)', [i, `item-${i}`, `hunter2-${i}`]);
    });
    after(async () => {
      await plain.em.getConnection().execute('drop table so_mo');
      await plain.close();
    });

    it('records nothing when SQLOrbit is disabled (your factory is used unchanged)', async () => {
      const off = new SQLOrbit({ enabled: false }, silentLogger, { NODE_ENV: 'test' });
      const so = instrumentMikroOrm(off, { engine: t.engine, loggerFactory: defaultLogger });
      assert.equal(so.loggerFactory, defaultLogger);
      const orm = await open(so.loggerFactory);
      try {
        assert.equal((await orm.em.fork().find(ItemSchema, {})).length, 8);
        assert.equal(events(off).length, 0);
      } finally {
        await orm.close();
      }
    });

    it('records EntityManager operations, forks, query builders and raw SQL with results identical to uninstrumented MikroORM', async () => {
      const work = async (orm: Orm, id: number) => {
        const em = orm.em.fork();
        const out: unknown[] = [];
        out.push((await em.find(ItemSchema, { id: { $lte: 3 } }, { orderBy: { id: 'asc' } })).map((i) => [i.id, i.name, i.secret]));
        const one = await em.fork().findOne(ItemSchema, { name: 'item-4' });
        out.push([one?.id, one?.secret]);
        out.push(await em.count(ItemSchema, { secret: { $like: 'hunter2-%' } }));
        out.push(await em.execute('select name from so_mo where secret = ?', ['hunter2-5']));
        em.create(ItemSchema, { id, name: `new-${id}`, secret: 'hunter2-new' });
        await em.flush();
        out.push(await em.nativeUpdate(ItemSchema, { id }, { secret: 'hunter2-upd' }));
        out.push(await em.createQueryBuilder(ItemSchema).select('secret').where({ id }).execute());
        out.push(await em.nativeDelete(ItemSchema, { id }));
        return JSON.stringify(out);
      };
      const expected = await work(plain, 100);
      const lens = newLens();
      const so = instrumentMikroOrm(lens, { engine: t.engine, loggerFactory: defaultLogger });
      const orm = await open(so.loggerFactory);
      try {
        const { ctx, result } = await inRequest(lens, '/items', () => work(orm, 100));
        assert.equal(result, expected);
        const recorded = ours(lens);
        assert.deepEqual(
          recorded.map((e) => e.info.statementType),
          ['SELECT', 'SELECT', 'SELECT', 'SELECT', 'INSERT', 'UPDATE', 'SELECT', 'DELETE'],
        );
        assert.ok(events(lens).every((e) => e.success && e.source === 'mikro-orm' && e.engine === t.engine));
        assert.ok(recorded.every((e) => e.request === ctx));
        assert.ok(recorded.every((e) => e.durationMs >= 0 && Number.isInteger(e.durationMs)), 'MikroORM reports whole milliseconds');
        assert.equal(recorded[3]?.paramCount, 1);
        const text = JSON.stringify(events(lens).map((e) => e.info.sql)) + JSON.stringify(lens.snapshot());
        assert.ok(!text.includes('hunter2') && !text.includes('new-100') && !text.includes('item-4'), 'no values stored');
        assert.equal(so.stats().failed, 0);
      } finally {
        lens.close();
        await orm.close();
      }
    });

    it('records failures as failed (reason unknown); the application gets the same exception as without SQLOrbit', async () => {
      const fail = async (orm: Orm) => {
        const em = orm.em.fork();
        const errors: string[] = [];
        for (const op of [() => em.insert(ItemSchema, { id: 200, name: 'item-1', secret: 'hunter2-dup' }), () => em.execute('selec name from so_mo')]) {
          await op().then(
            () => errors.push('no error'),
            // The mariadb driver (MikroORM 6) puts the connection id into its messages ("conn=7" in 2.x, "conn:7" in 3.x).
            (e: Error) => errors.push(`${e.constructor.name}: ${e.message.replace(/hunter2-dup/g, 'V').replace(/\(conn[:=]\d+, /g, '(')}`),
          );
        }
        return errors;
      };
      const expected = await fail(plain);
      assert.match(expected[0] ?? '', /^UniqueConstraintViolationException/);
      assert.match(expected[1] ?? '', /^SyntaxErrorException/);
      const lens = newLens();
      const so = instrumentMikroOrm(lens, { engine: t.engine, loggerFactory: defaultLogger });
      const orm = await open(so.loggerFactory);
      try {
        assert.deepEqual(await fail(orm), expected);
        assert.deepEqual(
          ours(lens).map((e) => [e.info.statementType, e.success, e.error?.category]),
          [
            ['INSERT', false, 'unknown'],
            ['OTHER', false, 'unknown'], // "selec" is not a statement SQLOrbit recognises
          ],
        );
        assert.deepEqual(so.stats().failed, 2);
        const text = JSON.stringify(lens.snapshot()) + JSON.stringify(ours(lens));
        assert.ok(!text.includes('hunter2') && !/duplicate|syntax/i.test(text), 'neither values nor driver messages stored');
      } finally {
        lens.close();
        await orm.close();
      }
    });

    it('stores no values, also where MikroORM writes them into the logged SQL (MikroORM 6), with quotes and backslashes', async () => {
      // Each value ends in a marker, so a literal split at its quote or backslash would still show.
      const secrets = ["hunter2'xq1", 'hunter2\\xq2', "hunter2\\'xq3", 'hunter2"xq4'];
      const lens = newLens();
      const orm = await open(instrumentMikroOrm(lens, { engine: t.engine, loggerFactory: defaultLogger }).loggerFactory);
      try {
        const { ctx } = await inRequest(lens, '/values', async () => {
          const em = orm.em.fork();
          for (const [i, secret] of secrets.entries()) await em.insert(ItemSchema, { id: 400 + i, name: `value-${i}`, secret });
          const found = await em.find(ItemSchema, { secret: { $in: secrets } }, { orderBy: { id: 'asc' } });
          assert.deepEqual(found.map((i) => i.secret), secrets, 'values round-trip unchanged');
          await em.nativeDelete(ItemSchema, { id: { $gte: 400 } });
        });
        const mine = ours(lens).filter((e) => e.request === ctx);
        assert.deepEqual(mine.map((e) => e.info.statementType), ['INSERT', 'INSERT', 'INSERT', 'INSERT', 'SELECT', 'DELETE']);
        const text = JSON.stringify(events(lens).map((e) => e.info.sql)) + JSON.stringify(lens.snapshot());
        assert.ok(!text.includes('hunter2') && !/xq\d|value-/.test(text), 'no values stored');
      } finally {
        lens.close();
        await orm.close();
      }
    });

    it('records the queries of committed and rolled-back transactions without changing the outcome; control statements are untimed', async () => {
      const lens = newLens();
      const so = instrumentMikroOrm(lens, { engine: t.engine, loggerFactory: defaultLogger });
      const orm = await open(so.loggerFactory);
      try {
        const { ctx } = await inRequest(lens, '/tx', async () => {
          const em = orm.em.fork();
          await em.transactional(async (tx) => {
            tx.create(ItemSchema, { id: 300, name: 'tx-commit' });
          });
          await em
            .transactional(async (tx) => {
              tx.create(ItemSchema, { id: 301, name: 'tx-throw' });
              await tx.flush();
              throw new Error('abort');
            })
            .catch(() => undefined);
          const manual = em.fork();
          await manual.begin();
          manual.create(ItemSchema, { id: 302, name: 'tx-manual' });
          await manual.flush();
          await manual.rollback();
        });
        const ids = (await plain.em.fork().find(ItemSchema, { id: { $gte: 300 } })).map((i) => i.id);
        assert.deepEqual(ids, [300], 'commit kept, both rollbacks undone');
        const mine = ours(lens).filter((e) => e.request === ctx);
        assert.deepEqual(
          mine.map((e) => e.info.statementType),
          ['INSERT', 'INSERT', 'INSERT'],
        );
        assert.equal(so.stats().untimed, 6, 'begin + commit/rollback of three transactions');
        await plain.em.fork().nativeDelete(ItemSchema, { id: 300 });
      } finally {
        lens.close();
        await orm.close();
      }
    });

    it('attributes every query to its own request: 20 concurrent requests on a 2-connection pool', async () => {
      const lens = newLens();
      const orm = await open(instrumentMikroOrm(lens, { engine: t.engine, loggerFactory: defaultLogger }).loggerFactory);
      try {
        const contexts = await Promise.all(
          Array.from({ length: 20 }, async (_, i) => {
            const { ctx } = await inRequest(lens, `/r/${i}`, async () => {
              await delay(Math.random() * 10);
              const em = orm.em.fork();
              await em.findOne(ItemSchema, { id: (i % 8) + 1 });
              await em.execute(`select ? as r${i}`, [i]);
              await em.transactional((tx) => tx.execute(`select ? as t${i}`, [i]));
            });
            return ctx;
          }),
        );
        for (const [i, ctx] of contexts.entries()) {
          const mine = ours(lens).filter((e) => e.request === ctx);
          assert.equal(mine.length, 3, `request ${i}`);
          assert.ok(mine[1]?.info.sql.endsWith(`AS r${i}`) && mine[2]?.info.sql.endsWith(`AS t${i}`), `request ${i}: ${mine.map((e) => e.info.sql).join(' | ')}`);
        }
      } finally {
        lens.close();
        await orm.close();
      }
    });

    it('identifies slow and repeated (N+1) queries per endpoint', async () => {
      const lens = newLens({ slowQueryThresholdMs: 100 });
      const orm = await open(instrumentMikroOrm(lens, { engine: t.engine, loggerFactory: defaultLogger }).loggerFactory);
      try {
        const { ctx } = await inRequest(lens, '/orders', async () => {
          const em = orm.em.fork();
          const items = await em.find(ItemSchema, {}, { fields: ['id'], orderBy: { id: 'asc' } });
          for (const item of items) await em.fork().findOne(ItemSchema, { id: item.id }, { fields: ['secret'] });
          await em.execute(t.sleep(0.15));
        });
        const snap = lens.snapshot();
        assert.ok(snap.warnings.some((w) => w.kind === 'possible-n-plus-one' && w.endpoint === 'GET /orders'));
        // A duration is wall-clock time, so no query has an upper bound on a loaded machine: the slow queries
        // are checked one by one against their own measured durations, not counted against an assumed total.
        const recorded = events(lens);
        const sleeps = recorded.filter((e) => /sleep/i.test(e.info.sql));
        assert.equal(sleeps.length, 1, 'the one designated slow query');
        const slow = sleeps[0]!;
        assert.ok(slow.slow && slow.durationMs >= 145 && slow.durationMs < 1000, `slow query duration ${slow.durationMs}`);
        assert.equal(slow.request, ctx, 'attributed to its request');
        for (const e of recorded) assert.equal(e.slow, e.durationMs >= 100, `${e.info.sql}: ${e.durationMs} ms`);
        assert.equal(snap.summary.slowQueries, recorded.filter((e) => e.slow).length);
        assert.equal(snap.endpoints.find((x) => x.endpoint === 'GET /orders')?.slowQueries, recorded.filter((e) => e.slow && e.request === ctx).length);
        assert.ok(!JSON.stringify(snap).includes('hunter2'));
      } finally {
        lens.close();
        await orm.close();
      }
    });

    it('outside a transaction, the duration includes waiting for a pooled connection (MikroORM measures it so)', async () => {
      const lens = newLens();
      const orm = await open(instrumentMikroOrm(lens, { engine: t.engine, loggerFactory: defaultLogger }).loggerFactory);
      try {
        const em = orm.em.fork();
        // Open both pooled connections first (and run ensureDatabase), so that the busy queries hold them within 50 ms.
        await Promise.all([em.execute(t.sleep(0.05)), em.execute(t.sleep(0.05))]);
        const busy = [em.execute(t.sleep(0.3)), em.execute(t.sleep(0.3))]; // both pooled connections
        await delay(50);
        await em.execute('select ? as waited', [1]);
        await Promise.all(busy);
        const waited = events(lens).find((e) => e.info.sql.endsWith('AS waited'));
        assert.ok(waited && waited.durationMs >= 200, `recorded ${waited?.durationMs} ms for a query that itself takes ~1 ms`);
      } finally {
        lens.close();
        await orm.close();
      }
    });

    it('leaves the application logger output as without SQLOrbit; close() keeps the application working', async () => {
      const run = async (instrument: boolean) => {
        const lines: string[] = [];
        const lens = newLens();
        const factory = instrument ? instrumentMikroOrm(lens, { engine: t.engine, loggerFactory: defaultLogger }).loggerFactory : defaultLogger;
        const orm = await open(factory, { debug: ['query', 'query-params'], logger: (m: string) => lines.push(m), colors: false });
        try {
          await orm.em.fork().find(ItemSchema, { name: 'item-2' }, { logging: { label: 'mine' } });
          lens.close();
          const after = await orm.em.fork().count(ItemSchema, {});
          // MikroORM 6 colors its output despite `colors: false` when FORCE_COLOR is set (node --test sets it).
          const plainLines = lines.map((l) => l.replace(/\x1b\[\d+m/g, ''));
          return { lines: plainLines.filter((l) => l.startsWith('[query]')).map((l) => l.replace(/took \d+ ms/, 'took N ms')), after, recorded: ours(lens).length };
        } finally {
          await orm.close();
        }
      };
      const plainRun = await run(false);
      const instrumented = await run(true);
      assert.deepEqual(instrumented.lines, plainRun.lines);
      assert.ok(plainRun.lines.some((l) => l.includes('(mine)') && l.includes("'item-2'")));
      assert.equal(instrumented.after, 8);
      assert.equal(instrumented.recorded, 1, 'the query after close() is not recorded');
    });

    it('leaves results and errors unchanged when SQLOrbit fails internally', async () => {
      const lens = newLens();
      const orm = await open(instrumentMikroOrm(lens, { engine: t.engine, loggerFactory: defaultLogger }).loggerFactory);
      lens.record = () => {
        throw new Error('injected');
      };
      try {
        assert.equal((await orm.em.fork().find(ItemSchema, {})).length, 8);
        await assert.rejects(orm.em.fork().execute('selec 1'), (e: Error) => e.constructor.name === 'SyntaxErrorException');
      } finally {
        lens.close();
        await orm.close();
      }
    });
  });
}

describe('@sqlorbit/mikro-orm with driver adapters', () => {
  it('PostgreSQL: @sqlorbit/pg on an application pool records its queries; MikroORM queries are recorded once, by the MikroORM adapter', { skip: pgConf ? false : PG_SKIP_REASON }, async () => {
    const lens = newLens();
    const so = instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: defaultLogger });
    const orm = (await PostgreSqlMikroORM.init({ host: pgConf?.host, port: pgConf?.port, user: pgConf?.user, password: pgConf?.password, dbName: pgConf?.database, entities: [ItemSchema], loggerFactory: so.loggerFactory, pool: { min: 0, max: 2 } })) as unknown as Orm;
    const pool = new pg.Pool({ host: pgConf?.host, port: pgConf?.port, user: pgConf?.user, password: pgConf?.password, database: pgConf?.database, max: 1 });
    instrumentPg(pool, lens);
    try {
      await inRequest(lens, '/both', async () => {
        const em = orm.em.fork();
        await em.execute('select 1 as same');
        await pool.query('select 1 as same'); // identical text, unrelated: recorded by @sqlorbit/pg
        await em.execute('select ? as other', [2]);
        await pool.query('select $1::int as other', [2]);
      });
      const bySource = (s: string) => ours(lens).filter((e) => e.source === s).map((e) => e.info.sql);
      assert.deepEqual(bySource('mikro-orm'), ['SELECT ? AS same', 'SELECT ? AS other']);
      assert.equal(bySource('pg').length, 2);
      assert.equal(lens.claims.holder(MYSQL_CLAIM), undefined, 'PostgreSQL claims nothing');
    } finally {
      lens.close();
      await pool.end();
      await orm.close();
    }
  });

  it('MariaDB: @sqlorbit/mysql2 is refused on the same SQLOrbit; on another SQLOrbit it sees MikroORM 7 queries (why the rule exists)', { skip: myConf ? false : SKIP_REASON }, async () => {
    const lens = newLens();
    const so = instrumentMikroOrm(lens, { engine: 'mariadb', loggerFactory: defaultLogger });
    assert.throws(() => instrumentMysql2(lens), /@sqlorbit\/mysql2 cannot be attached: @sqlorbit\/mikro-orm already records MySQL\/MariaDB queries/);
    const separate = newLens();
    instrumentMysql2(separate, { engine: 'mariadb' });
    const orm = (await MariaDbMikroORM.init({ host: myConf?.host, port: myConf?.port, user: myConf?.username, password: myConf?.password, dbName: myConf?.database, entities: [ItemSchema], loggerFactory: so.loggerFactory } as never)) as unknown as Orm;
    try {
      await inRequest(lens, '/dup', async () => {
        const em = orm.em.fork();
        await em.execute('select 1 as one');
        await em.execute('select ? as two', [2]);
      });
      assert.deepEqual(ours(lens).map((e) => e.info.sql), ['SELECT ? AS one', 'SELECT ? AS two']);
      const driverSeen = events(separate).filter((e) => /AS (one|two)$/.test(e.info.sql)).length;
      assert.equal(driverSeen, ORM_MYSQL2_TRACES ? 2 : 0, 'MikroORM 7 sends through mysql2 (traced from 3.20.0); MikroORM 6 mariadb uses the mariadb driver');
    } finally {
      lens.close();
      separate.close();
      await orm.close();
    }
  });
});

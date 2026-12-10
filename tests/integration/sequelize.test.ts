import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import mysqlPromise from 'mysql2/promise';
import pg from 'pg';
import { DataTypes, QueryTypes, Sequelize, type ModelStatic, type Model, type Options } from 'sequelize';
import { SQLOrbit, type QueryEvent } from '@sqlorbit/core';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { instrumentPg } from '@sqlorbit/pg';
import { instrumentSequelize, sequelizeInstrumentationStats } from '@sqlorbit/sequelize';
import { PG_SKIP_REASON, SKIP_REASON, silentLogger, testDb, testPg } from '../support/db';

const newLens = (options = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();
// Sequelize's mysql dialect asks the server for its version through sequelize.query() on the first
// connection of an instance (logging off). It is recorded like any query; the tests set it aside.
const VERSION_QUERY = /^SELECT VERSION\(\) AS `version`$/;
const ours = (lens: SQLOrbit): QueryEvent[] => events(lens).filter((e) => !VERSION_QUERY.test(e.info.sql));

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
  options: (extra?: Options) => Options;
  sleep: (seconds: number) => string;
  bound: string;
}

const TARGETS: Target[] = [
  {
    name: 'PostgreSQL (pg)',
    skip: pgConf ? false : PG_SKIP_REASON,
    engine: 'postgres',
    options: (extra = {}) => ({ dialect: 'postgres', host: pgConf?.host, port: pgConf?.port, username: pgConf?.user, password: pgConf?.password, database: pgConf?.database, logging: false, pool: { min: 0, max: 2 }, ...extra }),
    sleep: (s) => `SELECT pg_sleep(${s})`,
    bound: 'SELECT name FROM so_sq WHERE id = $1',
  },
  {
    name: 'MariaDB (mysql2)',
    skip: myConf ? false : SKIP_REASON,
    engine: 'mysql',
    options: (extra = {}) => ({ dialect: 'mysql', host: myConf?.host, port: myConf?.port, username: myConf?.username, password: myConf?.password, database: myConf?.database, logging: false, pool: { min: 0, max: 2 }, ...extra }),
    sleep: (s) => `SELECT SLEEP(${s})`,
    bound: 'SELECT name FROM so_sq WHERE id = $1',
  },
];

function defineItem(sequelize: Sequelize): ModelStatic<Model> {
  return sequelize.define('Item', { id: { type: DataTypes.INTEGER, primaryKey: true }, name: { type: DataTypes.STRING(50), allowNull: false, unique: true }, secret: DataTypes.STRING(50) }, { tableName: 'so_sq', timestamps: false });
}

for (const t of TARGETS) {
  describe(`@sqlorbit/sequelize against ${t.name}`, { skip: t.skip }, () => {
    let plain: Sequelize;
    let PlainItem: ModelStatic<Model>;
    const open = (extra?: Options) => {
      const sequelize = new Sequelize(t.options(extra));
      return { sequelize, Item: defineItem(sequelize) };
    };
    before(async () => {
      ({ sequelize: plain, Item: PlainItem } = open());
      await PlainItem.sync({ force: true });
      await PlainItem.bulkCreate(Array.from({ length: 8 }, (_, i) => ({ id: i + 1, name: `item-${i + 1}`, secret: `hunter2-${i + 1}` })));
    });
    after(async () => {
      await PlainItem.drop();
      await plain.close();
    });

    it('opens no connection when instrumenting; records nothing when SQLOrbit is disabled', async () => {
      const { sequelize, Item } = open();
      let connects = 0;
      sequelize.addHook('afterConnect', () => void connects++);
      const lens = newLens();
      instrumentSequelize(sequelize, lens);
      await delay(20);
      assert.equal(connects, 0);
      const off = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
      instrumentSequelize(sequelize, off);
      await Item.count();
      assert.equal(ours(off).length, 0);
      lens.close();
      await sequelize.close();
    });

    it('records model, raw (replacements and bind) and write queries with results identical to uninstrumented Sequelize', async () => {
      const { sequelize, Item } = open();
      const lens = newLens();
      instrumentSequelize(sequelize, lens);
      try {
        const json = (v: unknown) => JSON.parse(JSON.stringify(v));
        assert.deepEqual(json(await Item.findAll({ where: { id: [2, 3] }, order: [['id', 'ASC']] })), json(await PlainItem.findAll({ where: { id: [2, 3] }, order: [['id', 'ASC']] })));
        assert.deepEqual(json(await Item.findOne({ where: { name: 'item-4' } })), json(await PlainItem.findOne({ where: { name: 'item-4' } })));
        assert.equal(await Item.count(), await PlainItem.count());
        assert.deepEqual(
          await sequelize.query('SELECT name FROM so_sq WHERE id = :id', { replacements: { id: 5 }, type: QueryTypes.SELECT }),
          await plain.query('SELECT name FROM so_sq WHERE id = :id', { replacements: { id: 5 }, type: QueryTypes.SELECT }),
        );
        assert.deepEqual(await sequelize.query(t.bound, { bind: [6], type: QueryTypes.SELECT }), await plain.query(t.bound, { bind: [6], type: QueryTypes.SELECT }));
        await Item.create({ id: 50, name: 'tmp-50', secret: 'hunter2-50' });
        assert.deepEqual(await Item.update({ secret: 'hunter2-51' }, { where: { id: 50 } }), [1]);
        assert.equal(await Item.destroy({ where: { id: 50 } }), 1);
        const recorded = ours(lens);
        assert.deepEqual(
          recorded.map((e) => e.info.statementType),
          ['SELECT', 'SELECT', 'SELECT', 'SELECT', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'],
        );
        assert.ok(recorded.every((e) => e.source === 'sequelize' && e.engine === t.engine && e.success));
        assert.equal(events(lens).filter((e) => VERSION_QUERY.test(e.info.sql)).length, t.engine === 'mysql' ? 1 : 0, 'the version query is recorded once (mysql dialect only)');
        const text = JSON.stringify(recorded.map((e) => e.info.sql)) + JSON.stringify(lens.snapshot());
        assert.ok(!text.includes('hunter2') && !text.includes('item-4'), 'neither bound values nor inline literals stored');
      } finally {
        lens.close();
        await sequelize.close();
      }
    });

    it('records failures with the driver error code; the application gets the same error as without SQLOrbit', async () => {
      const { sequelize, Item } = open();
      const lens = newLens();
      instrumentSequelize(sequelize, lens);
      try {
        const dup = (M: ModelStatic<Model>) => M.create({ id: 99, name: 'item-1', secret: 'hunter2-99' }).then(() => undefined, (e: Error) => e);
        const [mine, theirs] = [await dup(Item), await dup(PlainItem)];
        assert.equal(mine?.name, 'SequelizeUniqueConstraintError');
        assert.equal(mine?.name, theirs?.name);
        assert.equal(mine?.message, theirs?.message);
        const syntax = await sequelize.query('SELEC 1').then(() => undefined, (e: Error) => e.name);
        assert.equal(syntax, 'SequelizeDatabaseError');
        const [e1, e2] = ours(lens);
        assert.equal(e1?.success, false);
        assert.equal(e1?.error?.category, 'constraint');
        assert.ok(e1?.error?.code || e1?.error?.errno, 'driver code kept');
        assert.equal(e2?.error?.category, 'syntax');
        const text = JSON.stringify(lens.snapshot()) + JSON.stringify(ours(lens));
        assert.ok(!text.includes('hunter2') && !text.includes('item-1'), 'neither values nor the driver message stored');
      } finally {
        lens.close();
        await sequelize.close();
      }
    });

    it('records transaction statements and queries (commit, rollback, unmanaged) without changing the outcome', async () => {
      const { sequelize, Item } = open();
      const lens = newLens();
      instrumentSequelize(sequelize, lens);
      try {
        const { ctx } = await inRequest(lens, '/trx', async () => {
          await sequelize.transaction(async (tx) => Item.create({ id: 60, name: 'trx-60' }, { transaction: tx }));
          await sequelize
            .transaction(async (tx) => {
              await Item.create({ id: 61, name: 'trx-61' }, { transaction: tx });
              throw new Error('rollback please');
            })
            .catch(() => undefined);
          const tx = await sequelize.transaction();
          await Item.create({ id: 62, name: 'trx-62' }, { transaction: tx });
          await tx.rollback();
        });
        assert.deepEqual((await PlainItem.findAll({ where: { id: [60, 61, 62] } })).map((r) => r.get('id')), [60]);
        const kinds = ours(lens).filter((e) => e.request === ctx).map((e) => (e.info.statementType === 'INSERT' ? 'INSERT' : e.info.sql.split(' ')[0]));
        assert.deepEqual(kinds, ['START', 'INSERT', 'COMMIT', 'START', 'INSERT', 'ROLLBACK', 'START', 'INSERT', 'ROLLBACK']);
      } finally {
        await PlainItem.destroy({ where: { id: 60 } });
        lens.close();
        await sequelize.close();
      }
    });

    it('attributes every query to its own request: 20 concurrent requests on a 2-connection pool', async () => {
      const { sequelize, Item } = open();
      const lens = newLens();
      instrumentSequelize(sequelize, lens);
      try {
        const runs = await Promise.all(
          Array.from({ length: 20 }, (_, i) =>
            inRequest(lens, `/c/${i}`, async () => {
              await delay(Math.random() * 5);
              const [row] = await sequelize.query(`SELECT ${i} AS r${i}`, { type: QueryTypes.SELECT });
              await sequelize.transaction(async (tx) => Item.findOne({ where: { id: (i % 8) + 1 }, attributes: [['name', `t${i}`]], transaction: tx }));
              return row as Record<string, unknown>;
            }),
          ),
        );
        for (const [i, { ctx, result }] of runs.entries()) {
          assert.equal(String(result[`r${i}`]), String(i));
          const selects = ours(lens).filter((e) => e.request === ctx && e.info.statementType === 'SELECT');
          assert.equal(selects.length, 2, `request ${i}`);
          assert.ok(selects.every((e) => e.info.sql.includes(`r${i}`) || e.info.sql.includes(`t${i}`)), `request ${i} got another request's query`);
          assert.equal(ours(lens).filter((e) => e.request === ctx).length, 4, `request ${i}: 2 queries + START + COMMIT`);
        }
      } finally {
        lens.close();
        await sequelize.close();
      }
    });

    it('identifies slow and repeated (N+1) queries per endpoint', async () => {
      const { sequelize, Item } = open();
      const lens = newLens({ slowQueryThresholdMs: 100 });
      instrumentSequelize(sequelize, lens);
      try {
        await inRequest(lens, '/orders', async () => {
          const items = await Item.findAll({ attributes: ['id'], order: [['id', 'ASC']] });
          for (const it of items) await Item.findOne({ where: { id: it.get('id') as number }, attributes: ['secret'] });
          await sequelize.query(t.sleep(0.15));
        });
        const snap = lens.snapshot();
        assert.ok(snap.warnings.some((w) => w.kind === 'possible-n-plus-one' && w.endpoint === 'GET /orders'));
        assert.equal(snap.summary.slowQueries, 1);
        assert.ok(!JSON.stringify(snap).includes('hunter2'));
      } finally {
        lens.close();
        await sequelize.close();
      }
    });

    it('leaves configured logging and benchmark output as without SQLOrbit; close() keeps the application working', async () => {
      const run = async (instrument: boolean) => {
        const calls: string[] = [];
        const { sequelize, Item } = open({ logging: (msg: string, timing?: unknown) => void calls.push(`${msg.replace(/\(\S+\)/, '(conn)')} ${typeof timing}`) });
        const lens = newLens();
        if (instrument) instrumentSequelize(sequelize, lens);
        await Item.findOne({ where: { id: 1 } });
        await sequelize.query('SELECT 1', { logging: false });
        await sequelize.query('SELECT 2 AS two', { benchmark: true });
        await Item.create({ id: 1, name: 'item-1' }).catch(() => undefined);
        const recorded = ours(lens).length;
        lens.close();
        assert.ok(await Item.findOne({ where: { id: 1 } }), 'works after close()');
        await sequelize.close();
        return { calls, recorded };
      };
      const [withSo, without] = [await run(true), await run(false)];
      assert.deepEqual(withSo.calls, without.calls);
      assert.equal(withSo.recorded, 4);
    });

    it('leaves results and errors unchanged when SQLOrbit fails internally', async () => {
      const { sequelize, Item } = open();
      const lens = newLens();
      instrumentSequelize(sequelize, lens);
      (lens as { record: unknown }).record = () => {
        throw new Error('injected');
      };
      try {
        assert.equal((await Item.findOne({ where: { id: 5 } }))?.get('name'), 'item-5');
        const err = await Item.create({ id: 98, name: 'item-2' }).then(() => undefined, (e: Error) => e.name);
        assert.equal(err, 'SequelizeUniqueConstraintError');
      } finally {
        lens.close();
        await sequelize.close();
      }
    });
  });
}

describe('@sqlorbit/sequelize with @sqlorbit/pg on the same connections (PostgreSQL)', { skip: pgConf ? false : PG_SKIP_REASON }, () => {
  it('records each Sequelize query once (by the pg adapter); other pg queries are unaffected', async () => {
    const lens = newLens();
    const sequelize = new Sequelize({ ...TARGETS[0]!.options() });
    sequelize.addHook('afterConnect', (connection) => void instrumentPg(connection as pg.Client, lens));
    instrumentSequelize(sequelize, lens);
    const other = new pg.Client({ ...pgConf! });
    await other.connect();
    instrumentPg(other, lens);
    try {
      await inRequest(lens, '/both', async () => {
        await sequelize.query('SELECT 1 AS unbound');
        await sequelize.query('SELECT $1::int AS bound', { bind: [2] });
        await sequelize.transaction(async (tx) => sequelize.query('SELECT 3 AS in_tx', { transaction: tx }));
        await other.query('SELECT 1 AS unbound');
        await other.query('SELECT $1::int AS unrelated', [4]);
      });
      const sqls = events(lens).map((e) => e.info.sql);
      const count = (alias: string) => sqls.filter((s) => s.includes(` AS ${alias}`)).length;
      assert.equal(count('unbound'), 2, 'the Sequelize query and the identical unrelated one');
      assert.equal(count('bound'), 1);
      assert.equal(count('in_tx'), 1);
      assert.equal(count('unrelated'), 1);
      assert.equal(sqls.filter((s) => s.startsWith('START')).length, 1);
      assert.equal(sqls.filter((s) => s.startsWith('COMMIT')).length, 1);
      assert.ok(events(lens).every((e) => e.source === 'pg'));
      assert.deepEqual(sequelizeInstrumentationStats(sequelize, lens), { recorded: 0, handedOff: 5, skipped: 0 });
    } finally {
      lens.close();
      await other.end();
      await sequelize.close();
    }
  });
});

describe('@sqlorbit/sequelize with @sqlorbit/mysql2 (MariaDB)', { skip: myConf ? false : SKIP_REASON }, () => {
  it('records each Sequelize query once (by the mysql2 adapter); other mysql2 queries are unaffected', async () => {
    const lens = newLens();
    instrumentMysql2(lens, { engine: 'mariadb' });
    const sequelize = new Sequelize({ ...TARGETS[1]!.options() });
    instrumentSequelize(sequelize, lens);
    const other = await mysqlPromise.createConnection({ host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database });
    try {
      await sequelize.query('SELECT 1 AS unbound');
      await sequelize.query('SELECT $1 AS bound', { bind: [2] });
      await sequelize.transaction(async (tx) => sequelize.query('SELECT 3 AS in_tx', { transaction: tx }));
      await other.query('SELECT 1 AS unbound');
      await other.execute('SELECT ? AS unrelated', [4]);
      const sqls = events(lens).map((e) => e.info.sql);
      const count = (alias: string) => sqls.filter((s) => s.includes(` AS ${alias}`)).length;
      assert.equal(count('unbound'), 2, 'the Sequelize query and the identical unrelated one');
      assert.equal(count('bound'), 1);
      assert.equal(count('in_tx'), 1);
      assert.equal(count('unrelated'), 1);
      assert.equal(sqls.filter((s) => s.startsWith('START')).length, 1);
      assert.ok(events(lens).every((e) => e.source === 'mysql2'));
      assert.equal(sequelizeInstrumentationStats(sequelize, lens)?.recorded, 0);
      assert.equal(sequelizeInstrumentationStats(sequelize, lens)?.handedOff, 6, 'five queries and the version query');
    } finally {
      lens.close();
      await other.end();
      await sequelize.close();
    }
  });
});

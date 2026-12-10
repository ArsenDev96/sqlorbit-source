import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { DataTypes, QueryTypes, Sequelize } from 'sequelize';
import { SQLOrbit, SQLOrbitConfigError, type QueryEvent } from '@sqlorbit/core';
import { instrumentSequelize, MIN_SEQUELIZE_VERSION, sequelizeInstrumentationStats } from '@sqlorbit/sequelize';

const silent = { warn: () => undefined, error: () => undefined };
const lensFor = (env = 'test', options = {}) => new SQLOrbit({ ...options }, silent, { NODE_ENV: env });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();

type Callback = (err: Error | null, result?: unknown) => void;

/**
 * Sequelize's real query path (sequelize.query, hooks, the postgres dialect's Query.run and result
 * formatting) over a stand-in connection. SQL decides the outcome: "fail" → unique violation,
 * "sleep N" → N ms (default 3 ms).
 */
function makeSequelize(logging: ((...args: unknown[]) => void) | false = false, onDriverQuery?: (sql: string, params: unknown) => void) {
  const sequelize = new Sequelize({ dialect: 'postgres', logging });
  let next = 0;
  const connection = {
    uuid: 'stand-in',
    query(sql: string, params: unknown, cb?: Callback) {
      if (typeof params === 'function') {
        cb = params as Callback;
        params = undefined;
      }
      onDriverQuery?.(sql, params);
      const ms = Number(/sleep (\d+)/.exec(sql)?.[1] ?? 3);
      setTimeout(() => {
        if (/fail/.test(sql)) cb!(Object.assign(new Error('duplicate key value violates "hunter2"'), { code: '23505' }));
        else cb!(null, { rows: [{ id: ++next, name: 'n' }], rowCount: 1, command: 'SELECT', fields: [] });
      }, ms);
    },
  };
  const cm = sequelize.connectionManager as unknown as { getConnection: () => Promise<unknown>; releaseConnection: () => void };
  cm.getConnection = async () => connection;
  cm.releaseConnection = () => undefined;
  const Item = sequelize.define('Item', { name: DataTypes.STRING }, { tableName: 'items', timestamps: false });
  return { sequelize, Item };
}

describe('@sqlorbit/sequelize: setup', () => {
  it('rejects non-Sequelize objects, unsupported versions and invalid options', () => {
    const lens = lensFor();
    assert.throws(() => instrumentSequelize({} as never, lens), SQLOrbitConfigError);
    const { sequelize } = makeSequelize();
    assert.throws(() => instrumentSequelize(sequelize, lens, { engine: '' }), SQLOrbitConfigError);
    const fake = (version: string) => Object.assign(Object.create({ constructor: { version } }), { getDialect: () => 'postgres', addHook: () => undefined, removeHook: () => undefined });
    assert.throws(() => instrumentSequelize(fake('7.0.0-alpha.48'), lens), /not supported/);
    assert.throws(() => instrumentSequelize(fake('6.28.2'), lens), /not supported/);
    assert.doesNotThrow(() => instrumentSequelize(fake(MIN_SEQUELIZE_VERSION), lens));
    lens.close();
  });

  it('installs nothing when SQLOrbit is disabled', async () => {
    const { sequelize } = makeSequelize();
    const lens = lensFor('production');
    instrumentSequelize(sequelize, lens);
    assert.equal(Boolean(sequelize.hasHook('beforeQuery')), false);
    await sequelize.query('SELECT 1');
    assert.equal(events(lens).length, 0);
  });
});

describe('@sqlorbit/sequelize: recording', () => {
  it('records raw, model and transaction queries with unchanged results', async () => {
    const plain = makeSequelize();
    const { sequelize, Item } = makeSequelize();
    const lens = lensFor();
    instrumentSequelize(sequelize, lens);
    const strip = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (k === 'id' ? undefined : x)));
    assert.deepEqual(strip(await sequelize.query('SELECT 1 AS x', { type: QueryTypes.SELECT })), strip(await plain.sequelize.query('SELECT 1 AS x', { type: QueryTypes.SELECT })));
    assert.deepEqual(strip(await Item.findAll({ where: { name: 'secret-a' } })), strip(await plain.Item.findAll({ where: { name: 'secret-a' } })));
    await sequelize.query('SELECT $1::text AS y', { bind: ['hunter2'], type: QueryTypes.SELECT });
    await sequelize.transaction(async (t) => Item.findByPk(1, { transaction: t }));
    const recorded = events(lens);
    assert.deepEqual(
      recorded.map((e) => e.info.statementType),
      ['SELECT', 'SELECT', 'SELECT', 'TRANSACTION', 'SELECT', 'TRANSACTION'],
    );
    assert.ok(recorded.every((e) => e.source === 'sequelize' && e.engine === 'postgres' && e.success && e.durationMs >= 1));
    assert.equal(recorded[2]?.paramCount, 1);
    const stored = JSON.stringify(recorded.map((e) => e.info.sql)) + JSON.stringify(lens.snapshot());
    assert.ok(!stored.includes('hunter2') && !stored.includes('secret-a'), 'neither bind values nor inline literals stored');
    assert.deepEqual(sequelizeInstrumentationStats(sequelize, lens), { recorded: 6, handedOff: 0, skipped: 0 });
    lens.close();
  });

  it("records failures with the driver's code; the application receives the same Sequelize error", async () => {
    const { sequelize } = makeSequelize();
    const lens = lensFor();
    instrumentSequelize(sequelize, lens);
    const err = await sequelize.query("SELECT fail WHERE name = 'hunter2'").then(
      () => undefined,
      (e: Error & { original?: { code?: string } }) => e,
    );
    assert.equal(err?.name, 'SequelizeUniqueConstraintError');
    assert.equal(err?.original?.code, '23505');
    const [ev] = events(lens);
    assert.equal(ev?.success, false);
    assert.equal(ev?.error?.code, '23505');
    assert.equal(ev?.error?.category, 'constraint');
    const stored = JSON.stringify(lens.snapshot()) + JSON.stringify(events(lens));
    assert.ok(!stored.includes('hunter2') && !stored.includes('violates'), 'neither values nor the driver message stored');
    lens.close();
  });

  it('attributes queries to their requests with 30 concurrent requests', async () => {
    const { sequelize } = makeSequelize();
    const lens = lensFor();
    instrumentSequelize(sequelize, lens);
    const contexts = await Promise.all(
      Array.from({ length: 30 }, async (_, i) => {
        const ctx = lens.beginRequest('GET', `/r/${i}`);
        await lens.context.run(ctx, async () => {
          await delay(Math.random() * 5);
          await sequelize.query(`SELECT 1 AS r${i}`);
          await sequelize.transaction(async (t) => sequelize.query(`SELECT 1 AS t${i}`, { transaction: t }));
        });
        lens.endRequest(ctx, 200, '/r/:i');
        return ctx;
      }),
    );
    for (const [i, ctx] of contexts.entries()) {
      const mine = events(lens).filter((e) => e.request === ctx);
      assert.equal(mine.length, 4, `request ${i}: query, START TRANSACTION, query, COMMIT`);
      assert.ok(mine.filter((e) => e.info.statementType === 'SELECT').every((e) => e.info.sql.includes(`r${i}`) || e.info.sql.includes(`t${i}`)));
    }
    lens.close();
  });

  it('records queries even when the model hooks or logging are turned off for them', async () => {
    const { sequelize, Item } = makeSequelize();
    const lens = lensFor();
    instrumentSequelize(sequelize, lens);
    await Item.create({ name: 'x' }, { hooks: false, logging: false });
    await sequelize.query('SELECT 1', { logging: false });
    assert.equal(events(lens).length, 2);
    lens.close();
  });
});

describe('@sqlorbit/sequelize: logging, hooks, lifecycle and isolation', () => {
  it('leaves configured logging (and benchmark) exactly as without SQLOrbit', async () => {
    const run = async (instrument: boolean) => {
      const calls: unknown[][] = [];
      const { sequelize, Item } = makeSequelize((...args: unknown[]) => calls.push([args[0], typeof args[1]]));
      const lens = lensFor();
      if (instrument) instrumentSequelize(sequelize, lens);
      await Item.findAll({ where: { id: 1 } });
      await sequelize.query('SELECT 2', { logging: false });
      await sequelize.query('SELECT 3', { benchmark: true });
      lens.close();
      return calls;
    };
    assert.deepEqual(await run(true), await run(false));
  });

  it("keeps the application's own beforeQuery/afterQuery hooks; dispose removes only SQLOrbit's", async () => {
    const { sequelize } = makeSequelize();
    const lens = lensFor();
    const seen: string[] = [];
    sequelize.addHook('beforeQuery', () => void seen.push('app-before'));
    sequelize.addHook('afterQuery', () => void seen.push('app-after'));
    const dispose = instrumentSequelize(sequelize, lens);
    await sequelize.query('SELECT 1');
    dispose();
    await sequelize.query('SELECT 2');
    assert.deepEqual(seen, ['app-before', 'app-after', 'app-before', 'app-after']);
    assert.equal(events(lens).length, 1);
  });

  it('is idempotent per (Sequelize, SQLOrbit); separate instances each record; close() removes the hook', async () => {
    const { sequelize } = makeSequelize();
    const a = lensFor();
    const b = lensFor();
    const disposeA = instrumentSequelize(sequelize, a);
    assert.equal(instrumentSequelize(sequelize, a), disposeA);
    instrumentSequelize(sequelize, b);
    await sequelize.query('SELECT 1');
    assert.equal(events(a).length, 1);
    assert.equal(events(b).length, 1);
    a.close();
    b.close();
    assert.equal(Boolean(sequelize.hasHook('beforeQuery')), false);
    assert.equal(sequelizeInstrumentationStats(sequelize, a), undefined);
    await sequelize.query('SELECT 2');
    assert.equal(events(a).length, 1);
  });

  it('leaves results and errors unchanged when SQLOrbit itself fails', async () => {
    const { sequelize, Item } = makeSequelize();
    const lens = lensFor();
    instrumentSequelize(sequelize, lens);
    (lens as { record: unknown }).record = () => {
      throw new Error('injected');
    };
    (lens.context as { current: unknown }).current = () => {
      throw new Error('injected');
    };
    (lens.handoff as { offer: unknown }).offer = () => {
      throw new Error('injected');
    };
    const rows = await Item.findAll();
    assert.equal(rows.length, 1);
    const err = await sequelize.query('SELECT fail').catch((e: Error) => e.name);
    assert.equal(err, 'SequelizeUniqueConstraintError');
    assert.equal((await sequelize.transaction(async (t) => sequelize.query('SELECT 1', { transaction: t, plain: true }))) !== undefined, true);
    lens.close();
  });

  it('a query a driver adapter took over is skipped; others are recorded', async () => {
    const lens = lensFor();
    const takenSql: string[] = [];
    // Acts like @sqlorbit/pg on the same connection: takes queries whose SQL says so.
    const { sequelize } = makeSequelize(false, (sql, params) => {
      if (sql.includes('driver')) takenSql.push(lens.handoff.take(params, sql)?.sql ?? 'none');
    });
    instrumentSequelize(sequelize, lens);
    await sequelize.query('SELECT 1 AS driver');
    await sequelize.query('SELECT $1::int AS driver_bound', { bind: [5] });
    await sequelize.query('SELECT 1 AS mine');
    assert.deepEqual(takenSql, ['SELECT 1 AS driver', 'SELECT $1::int AS driver_bound']);
    assert.deepEqual(
      events(lens).map((e) => e.info.sql),
      ['SELECT ? AS mine'],
    );
    assert.deepEqual(sequelizeInstrumentationStats(sequelize, lens), { recorded: 1, handedOff: 2, skipped: 0 });
    lens.close();
  });
});

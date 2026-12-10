import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitSubscriber, instrumentDataSource } from '@sqlorbit/typeorm';
import { Column, DataSource, Entity, getMetadataArgsStorage, PrimaryGeneratedColumn, type EntitySubscriberInterface } from 'typeorm';
import { SKIP_REASON, silentLogger, testDb } from '../support/db';

@Entity('it_account')
class Account {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 190, unique: true })
  email!: string;
}

const db = testDb();
const lensFor = (opts = {}) => new SQLOrbit({ enabled: true, slowQueryThresholdMs: 200, ...opts }, silentLogger, { NODE_ENV: 'test' });

function makeDataSource(subscribers: Array<new () => EntitySubscriberInterface> = []) {
  return new DataSource({ type: 'mariadb', ...db!, entities: [Account], synchronize: true, dropSchema: true, subscribers, logging: false });
}

describe('TypeORM instrumentation against MariaDB', { skip: db ? false : SKIP_REASON }, () => {
  let ds: DataSource;
  let lens: SQLOrbit;
  let detach: () => void;

  before(async () => {
    lens = lensFor();
    ds = makeDataSource();
    assert.throws(() => instrumentDataSource(ds, lens), /before dataSource.initialize/);
    await ds.initialize();
    detach = instrumentDataSource(ds, lens);
    assert.equal(instrumentDataSource(ds, lens), detach, 'instrumentDataSource is idempotent');
    await ds.getRepository(Account).save([{ email: 'a@example.test' }, { email: 'b@example.test' }]);
    lens.reset();
  });
  after(async () => {
    detach?.();
    if (ds?.isInitialized) await ds.destroy();
  });

  it('captures successful queries with a sub-millisecond-resolution duration', async () => {
    lens.reset();
    await ds.getRepository(Account).findOneBy({ email: 'a@example.test' });
    const [ev] = lens.store.getEvents();
    assert.ok(ev);
    assert.equal(ev.success, true);
    assert.equal(ev.engine, 'mariadb');
    assert.equal(ev.source, 'typeorm');
    assert.equal(ev.info.statementType, 'SELECT');
    assert.match(ev.info.sql, /FROM `it_account` `Account` WHERE \(\(`Account`\.`email` = \?\)\) LIMIT \?/);
    assert.ok(ev.durationMs > 0 && ev.durationMs < 1000);
    assert.equal(ev.paramCount, 1);
  });

  it('measures server-side delays accurately', async () => {
    lens.reset();
    await ds.query('SELECT SLEEP(?)', [0.25]);
    const [ev] = lens.store.getEvents();
    assert.ok(ev && ev.durationMs >= 245 && ev.durationMs < 1500, `duration ${ev?.durationMs}`);
    assert.equal(ev.slow, true);
  });

  it('records failures with a measured duration although TypeORM passes executionTime=undefined on errors', async () => {
    // Probe: confirm the documented TypeORM behaviour that motivated our own timing.
    const seen: Array<number | undefined> = [];
    const probe: EntitySubscriberInterface = { afterQuery: (e) => void seen.push(e.executionTime) };
    (ds.subscribers as EntitySubscriberInterface[]).push(probe);
    lens.reset();
    await assert.rejects(ds.query('SELECT * FROM no_such_table_xyz WHERE id = ?', [5]));
    await assert.rejects(ds.query('SELEC broken syntax'));
    await assert.rejects(ds.getRepository(Account).insert({ email: 'a@example.test' }));
    (ds.subscribers as EntitySubscriberInterface[]).splice(ds.subscribers.indexOf(probe), 1);
    assert.deepEqual(seen.slice(0, 3), [undefined, undefined, undefined]);

    const errors = lens.store.getEvents().filter((e) => !e.success);
    assert.deepEqual(
      errors.map((e) => [e.error?.category, e.error?.code]),
      [
        ['missing-object', 'ER_NO_SUCH_TABLE'],
        ['syntax', 'ER_PARSE_ERROR'],
        ['constraint', 'ER_DUP_ENTRY'],
      ],
    );
    for (const e of errors) assert.ok(e.durationMs > 0, 'own duration measured');
    const json = JSON.stringify(lens.snapshot());
    assert.ok(!json.includes('a@example.test'), 'duplicate value redacted from error message');
  });

  it('attributes concurrent pooled queries to the request that started them', async () => {
    lens.reset();
    const contexts = await Promise.all(
      Array.from({ length: 25 }, async (_, i) => {
        const ctx = lens.beginRequest('GET', `/r/${i}`);
        await lens.context.run(ctx, async () => {
          await ds.query('SELECT ? AS n', [i]);
          await delay(Math.random() * 10);
          await ds.getRepository(Account).findOneBy({ id: (i % 2) + 1 });
        });
        lens.endRequest(ctx, 200, '/r/:id');
        return ctx;
      }),
    );
    const events = lens.store.getEvents();
    assert.equal(events.length, 50);
    for (const ctx of contexts) assert.equal(events.filter((e) => e.request === ctx).length, 2, ctx.id);
  });

  it('pairs concurrent queries issued on one transaction QueryRunner', async () => {
    lens.reset();
    const ctx = lens.beginRequest('POST', '/tx');
    await lens.context.run(ctx, () =>
      ds.transaction(async (m) => {
        await Promise.all([m.query('SELECT SLEEP(?) AS a', [0.05]), m.query('SELECT ? AS b', [2]), m.query('SELECT ? AS c', [3])]);
      }),
    );
    const events = lens.store.getEvents();
    const sleeps = events.filter((e) => e.info.sql.startsWith('SELECT SLEEP'));
    assert.equal(sleeps.length, 1);
    assert.ok((sleeps[0]?.durationMs ?? 0) >= 45);
    assert.ok(events.every((e) => e.request === ctx), 'all transaction queries belong to the request');
    assert.deepEqual(
      events.map((e) => e.info.statementType),
      ['TRANSACTION', 'SELECT', 'SELECT', 'SELECT', 'TRANSACTION'],
    );
    const ours = ds.subscribers.find((s) => 'instrumentation' in s.constructor);
    const instrumentation = (ours?.constructor as unknown as { instrumentation: { unpaired: number } }).instrumentation;
    assert.equal(instrumentation.unpaired, 0, 'every afterQuery was paired with its beforeQuery');
  });

  it('records queries outside any request without a request', async () => {
    lens.reset();
    await ds.getRepository(Account).count();
    assert.equal(lens.store.getEvents()[0]?.request, undefined);
  });

  it('never stores parameter values', async () => {
    lens.reset();
    const secret = 'Sup3r-Secret-Param-Value';
    await ds.query('SELECT ? AS x, ? AS y', [secret, 'sk_live_PARAM']);
    await ds.getRepository(Account).findOneBy({ email: `${secret}@example.test` });
    const stored = JSON.stringify(lens.store.getEvents(), (k, v) => (k === 'request' ? undefined : v));
    assert.ok(!stored.includes(secret));
    assert.ok(!stored.includes('sk_live_PARAM'));
  });

  it('does not capture QueryRunner.stream() (documented limitation)', async () => {
    lens.reset();
    const runner = ds.createQueryRunner();
    try {
      const stream = await runner.stream('SELECT id FROM it_account');
      for await (const _row of stream) {
        /* drain */
      }
    } finally {
      await runner.release();
    }
    assert.equal(lens.store.eventCount, 0);
  });

  it('detaches cleanly', async () => {
    const other = lensFor();
    const off = instrumentDataSource(ds, other);
    await ds.query('SELECT 1');
    off();
    await ds.query('SELECT 2');
    assert.equal(other.store.eventCount, 1);
  });
});

describe('TypeORM subscribers option and disabled mode', { skip: db ? false : SKIP_REASON }, () => {
  it('works through the DataSource "subscribers" option', async () => {
    const lens = lensFor();
    const ds = makeDataSource([createSQLOrbitSubscriber(lens)]);
    await ds.initialize();
    try {
      lens.reset();
      await ds.query('SELECT 1');
      assert.equal(lens.store.eventCount, 1);
    } finally {
      await ds.destroy();
    }
  });

  it('a disabled SQLOrbit installs a subscriber without hooks and records nothing', async () => {
    const lens = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
    const Sub = createSQLOrbitSubscriber(lens);
    assert.equal(typeof (Sub.prototype as EntitySubscriberInterface).beforeQuery, 'undefined');
    const ds = makeDataSource([Sub]);
    await ds.initialize();
    try {
      await ds.query('SELECT 1');
      assert.equal(lens.store.eventCount, 0);
      assert.equal(instrumentDataSource(ds, lens)(), undefined);
    } finally {
      await ds.destroy();
    }
  });

  it('creating subscribers repeatedly does not grow TypeORM global metadata (audit REL-07)', () => {
    const lens = lensFor();
    const before = getMetadataArgsStorage().entitySubscribers.length;
    const first = createSQLOrbitSubscriber(lens);
    for (let i = 0; i < 100; i++) assert.equal(createSQLOrbitSubscriber(lens), first);
    assert.equal(getMetadataArgsStorage().entitySubscribers.length, before + 1);
  });

  it('stays within maxEvents under sustained real traffic', async () => {
    const lens = lensFor({ maxEvents: 50, maxRequests: 10 });
    const ds = makeDataSource([createSQLOrbitSubscriber(lens)]);
    await ds.initialize();
    try {
      for (let r = 0; r < 20; r++) {
        const ctx = lens.beginRequest('GET', '/load');
        await lens.context.run(ctx, async () => {
          for (let i = 0; i < 10; i++) await ds.query('SELECT ? AS i', [i]);
        });
        lens.endRequest(ctx, 200, '/load');
      }
      assert.equal(lens.store.eventCount, 50);
      assert.equal(lens.store.requestCount, 10);
      assert.ok(lens.store.counters.evicted >= 150);
    } finally {
      await ds.destroy();
    }
  });
});

describe('Registration idempotency, multiple DataSources and instances (audit REL-01)', { skip: db ? false : SKIP_REASON }, () => {
  /** A second DataSource on the same database that leaves the schema alone. */
  const attachDataSource = (subscribers: Array<new () => EntitySubscriberInterface> = []) =>
    new DataSource({ type: 'mariadb', ...db!, entities: [Account], synchronize: false, subscribers, logging: false });
  const inRequest = async (lens: SQLOrbit, fn: () => Promise<unknown>) => {
    const ctx = lens.beginRequest('GET', '/dup');
    await lens.context.run(ctx, fn);
    lens.endRequest(ctx, 200, '/dup');
    return ctx;
  };

  let ds: DataSource;
  before(async () => {
    ds = makeDataSource();
    await ds.initialize();
  });
  after(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  it('subscribers option plus instrumentDataSource() records each query once', async () => {
    const lens = lensFor();
    const both = attachDataSource([createSQLOrbitSubscriber(lens)]);
    await both.initialize();
    try {
      const off = instrumentDataSource(both, lens);
      assert.equal(both.subscribers.filter((s) => 'instrumentation' in s.constructor).length, 1, 'nothing added');
      lens.reset();
      const ctx = await inRequest(lens, async () => {
        for (let i = 0; i < 3; i++) await both.query('SELECT id FROM it_account WHERE id = ?', [1]);
      });
      const snap = lens.snapshot();
      assert.equal(snap.summary.totalQueries, 3);
      assert.equal(snap.summary.repeatedIdentical, 0, 'no false repeated-identical warning');
      assert.equal(lens.store.getEvents().filter((e) => e.request === ctx).length, 3);
      off();
      await both.query('SELECT 1');
      assert.equal(lens.store.eventCount, 4, 'the option subscriber keeps working after the no-op detach');
    } finally {
      await both.destroy();
    }
  });

  it('instrumentDataSource() after a subscriber was pushed manually, or the class listed twice, still records once', async () => {
    const lens = lensFor();
    const Sub = createSQLOrbitSubscriber(lens);
    const twice = attachDataSource([Sub, Sub]);
    await twice.initialize();
    try {
      (twice.subscribers as EntitySubscriberInterface[]).push(new Sub());
      lens.reset();
      await twice.query('SELECT ? AS x', [1]);
      assert.equal(lens.store.eventCount, 1);
    } finally {
      await twice.destroy();
    }
  });

  it('one SQLOrbit on two DataSources records each DataSource once', async () => {
    const lens = lensFor();
    const second = attachDataSource([createSQLOrbitSubscriber(lens)]);
    await second.initialize();
    const off = instrumentDataSource(ds, lens);
    try {
      instrumentDataSource(second, lens); // second registration path on the second DataSource
      lens.reset();
      await inRequest(lens, async () => {
        await ds.query('SELECT ? AS first', [1]);
        await second.query('SELECT ? AS second', [2]);
      });
      assert.deepEqual(
        lens.store.getEvents().map((e) => e.info.sql),
        ['SELECT ? AS first', 'SELECT ? AS second'],
      );
    } finally {
      off();
      await second.destroy();
    }
  });

  it('two SQLOrbit instances on one DataSource each record every query once, even when both register twice', async () => {
    const a = lensFor();
    const b = lensFor();
    const shared = attachDataSource([createSQLOrbitSubscriber(a), createSQLOrbitSubscriber(b)]);
    await shared.initialize();
    try {
      instrumentDataSource(shared, a);
      instrumentDataSource(shared, b);
      a.reset();
      b.reset();
      await inRequest(a, () => shared.query('SELECT ? AS y', [1]));
      assert.equal(a.store.eventCount, 1);
      assert.equal(b.store.eventCount, 1);
      assert.ok(a.store.getEvents()[0]?.request, 'lens a sees its own request context');
    } finally {
      await shared.destroy();
    }
  });

  it('does not change transaction behaviour: commit and rollback work and are recorded once', async () => {
    const lens = lensFor();
    const tx = attachDataSource([createSQLOrbitSubscriber(lens)]);
    await tx.initialize();
    try {
      instrumentDataSource(tx, lens);
      lens.reset();
      await inRequest(lens, () => tx.transaction((m) => m.getRepository(Account).save({ email: 'committed@example.test' })));
      await assert.rejects(
        inRequest(lens, () =>
          tx.transaction(async (m) => {
            await m.getRepository(Account).save({ email: 'rolled-back@example.test' });
            throw new Error('abort');
          }),
        ),
        /abort/,
      );
      assert.equal(await tx.getRepository(Account).countBy({ email: 'committed@example.test' }), 1);
      assert.equal(await tx.getRepository(Account).countBy({ email: 'rolled-back@example.test' }), 0);
      const types = lens.store
        .getEvents()
        .filter((e) => e.request)
        .map((e) => e.info.statementType);
      assert.deepEqual(types, ['TRANSACTION', 'INSERT', 'TRANSACTION', 'TRANSACTION', 'INSERT', 'TRANSACTION']);
      const Sub = createSQLOrbitSubscriber(lens) as unknown as { instrumentation: { unpaired: number } };
      assert.equal(Sub.instrumentation.unpaired, 0);
    } finally {
      await tx.destroy();
    }
  });
});

describe('Sensitive data with real MariaDB behaviour (audit SEC-03, SEC-04, SEC-05)', { skip: db ? false : SKIP_REASON }, () => {
  let ds: DataSource;
  let lens: SQLOrbit;
  const served = () => {
    const parts = [JSON.stringify(lens.snapshot())];
    for (const fp of lens.snapshot().fingerprints) parts.push(JSON.stringify(lens.fingerprint(fp.fingerprint)));
    return parts.join('\n');
  };

  before(async () => {
    lens = lensFor();
    ds = makeDataSource([createSQLOrbitSubscriber(lens)]);
    await ds.initialize();
  });
  after(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  it('NO_BACKSLASH_ESCAPES: a literal after an ambiguous one is not stored', async () => {
    const runner = ds.createQueryRunner();
    await runner.connect();
    try {
      await runner.query("SET SESSION sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES')");
      lens.reset();
      const rows = await runner.query(String.raw`SELECT 'C:\' AS path, 'hunter2secret' AS pw`);
      assert.deepEqual(rows[0], { path: 'C:\\', pw: 'hunter2secret' }, 'the server accepts the statement');
    } finally {
      await runner.release();
    }
    assert.ok(!served().includes('hunter2secret'));
    assert.equal(lens.snapshot().fingerprints[0]?.sqlTruncated, true);
  });

  it('a comment started by "--" and a control character is not stored', async () => {
    // How this driver returns the literal 1 on this server: MariaDB types it as INT, which mysql2 returns as a number; MySQL 8 types it as
    // BIGINT, which TypeORM's MySQL driver has mysql2 return as a string (TypeORM defaults supportBigNumbers and bigNumberStrings to true).
    const integer = await ds.query('SELECT 1 AS one');
    assert.ok(integer[0].one === 1 || integer[0].one === '1', `the driver returns the literal 1 as ${JSON.stringify(integer)}`);
    lens.reset();
    const rows = await ds.query('SELECT 1 AS one --\x01 api_key_ABCDEF');
    // The server treats it as a comment: exactly what the statement without it returns, one row, one column, the value 1.
    assert.deepEqual(rows, [{ one: integer[0].one }], 'the server treats it as a comment');
    assert.equal(Number(rows[0].one), 1);
    assert.ok(!served().includes('api_key_ABCDEF'));
    // The same after a tab, DEL, and a plain space with the comment ending at a newline (part (a) of the MySQL 8 probe), on either family.
    for (const sql of ['SELECT 1 AS one --\t api_key_ABCDEF', 'SELECT 1 AS one --\x7f api_key_ABCDEF', 'SELECT 1 AS one -- api_key_ABCDEF\n']) {
      lens.reset();
      assert.deepEqual(await ds.query(sql), [{ one: integer[0].one }], `the server treats it as a comment: ${JSON.stringify(sql)}`);
      assert.ok(!served().includes('api_key_ABCDEF'), JSON.stringify(sql));
    }
  });

  it('a SIGNAL message built from data is not stored, even when it imitates a known error', async () => {
    await ds.query('DROP PROCEDURE IF EXISTS it_refuse');
    await ds.query('DROP PROCEDURE IF EXISTS it_fake_dup');
    await ds.query("CREATE PROCEDURE it_refuse() SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Withdrawal refused for alice@example.com, PIN 123'");
    await ds.query("CREATE PROCEDURE it_fake_dup() SIGNAL SQLSTATE '23000' SET MYSQL_ERRNO = 1062, MESSAGE_TEXT = 'Refund for bob@example.com blocked'");
    lens.reset();
    await assert.rejects(ds.query('CALL it_refuse()'));
    await assert.rejects(ds.query('CALL it_fake_dup()'));
    const json = served();
    for (const secret of ['alice@example.com', 'bob@example.com', 'PIN 123']) assert.ok(!json.includes(secret), secret);
    assert.ok(json.includes('Unhandled user-defined exception (SIGNAL)'));
    assert.ok(json.includes('Duplicate entry for a unique key'));
  });
});

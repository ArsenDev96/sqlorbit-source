import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { DefaultLogger, EntitySchema, type LoggerOptions, type LogContext } from '@mikro-orm/core';
import { MikroORM, type Options } from '@mikro-orm/postgresql';
import { CompiledQuery, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type DatabaseConnection, type Dialect, type Driver, type Kysely, type QueryResult } from 'kysely';
import { MYSQL_CLAIM, SQLOrbit, SQLOrbitConfigError, type QueryEvent } from '@sqlorbit/core';
import { instrumentMikroOrm } from '@sqlorbit/mikro-orm';
import { instrumentMysql2 } from '@sqlorbit/mysql2';

const silent = { warn: () => undefined, error: () => undefined };
const lensFor = (env = 'test', options = {}) => new SQLOrbit({ ...options }, silent, { NODE_ENV: env });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();
const defaultLogger = (options: LoggerOptions) => new DefaultLogger(options);

/**
 * MikroORM 7's real query path (EntityManager, unit of work, PostgreSqlDriver, connection, logger)
 * over a stand-in Kysely dialect. SQL decides the outcome: "fail" → unique violation (23505),
 * "sleep N" → N ms (default 3 ms).
 */
function standInDialect(driverSql: string[] = []): Dialect {
  let next = 100;
  const connection: DatabaseConnection = {
    async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
      driverSql.push(q.sql);
      await delay(Number(/sleep (\d+)/.exec(q.sql)?.[1] ?? 3));
      if (/fail/.test(q.sql)) throw Object.assign(new Error('duplicate key value violates unique constraint "hunter2"'), { code: '23505' });
      if (/^insert/i.test(q.sql)) return { rows: [{ id: ++next }] as R[], numAffectedRows: 1n };
      if (/^(update|delete)/i.test(q.sql)) return { rows: [], numAffectedRows: 1n };
      return { rows: [{ id: 1, name: 'n', count: '1' }] as R[] };
    },
    async *streamQuery() {
      return;
    },
  };
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async (c) => void (await c.executeQuery(CompiledQuery.raw('begin'))),
    commitTransaction: async (c) => void (await c.executeQuery(CompiledQuery.raw('commit'))),
    rollbackTransaction: async (c) => void (await c.executeQuery(CompiledQuery.raw('rollback'))),
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };
  return {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createIntrospector: (db: Kysely<unknown>) => new PostgresIntrospector(db),
  };
}

interface Item {
  id: number;
  name: string;
}
const ItemSchema = new EntitySchema<Item>({ name: 'Item', tableName: 'items', properties: { id: { type: 'number', primary: true }, name: { type: 'string' } } });

async function open(loggerFactory: Options['loggerFactory'], extra: Options = {}, driverSql?: string[]) {
  // ensureDatabase off: against the stand-in, MikroORM would also check that the database exists at init.
  return MikroORM.init({ dbName: 'stand_in', entities: [ItemSchema], driverOptions: standInDialect(driverSql), loggerFactory, allowGlobalContext: true, ensureDatabase: false, ...extra });
}

async function inRequest<T>(lens: SQLOrbit, path: string, fn: () => Promise<T>) {
  const ctx = lens.beginRequest('GET', path);
  const result = await lens.context.run(ctx, fn);
  lens.endRequest(ctx, 200, path);
  return { ctx, result };
}

describe('@sqlorbit/mikro-orm (MikroORM 7, stand-in Kysely dialect)', () => {
  it('validates its options; installs nothing when SQLOrbit is disabled', async () => {
    const lens = lensFor();
    assert.throws(() => instrumentMikroOrm(lens, { engine: '', loggerFactory: defaultLogger }), SQLOrbitConfigError);
    assert.throws(() => instrumentMikroOrm(lens, { loggerFactory: defaultLogger } as never), SQLOrbitConfigError);
    assert.throws(() => instrumentMikroOrm(lens, { engine: 'postgresql' } as never), /new DefaultLogger/);
    assert.throws(() => instrumentMikroOrm(lens, undefined as never), SQLOrbitConfigError);

    const off = lensFor('production');
    const so = instrumentMikroOrm(off, { engine: 'postgresql', loggerFactory: defaultLogger });
    assert.equal(so.loggerFactory, defaultLogger, 'your own factory, unchanged');
    const orm = await open(so.loggerFactory);
    assert.ok(orm.config.getLogger() instanceof DefaultLogger);
    await orm.em.fork().find(ItemSchema, {});
    assert.equal(events(off).length, 0);
    assert.deepEqual(so.stats(), { recorded: 0, failed: 0, untimed: 0, skipped: 0 });
    await orm.close();
    lens.close();
  });

  it('records EntityManager operations, raw SQL and the queries of transactions, attributed to the request', async () => {
    const lens = lensFor();
    const so = instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: defaultLogger });
    const orm = await open(so.loggerFactory);
    const { ctx } = await inRequest(lens, '/items', async () => {
      const em = orm.em.fork();
      await em.find(ItemSchema, { name: 'secret-a' });
      await em.count(ItemSchema, {});
      await em.execute('select ? as "y"', ['hunter2']);
      em.create(ItemSchema, { id: 7, name: 'secret-b' });
      await em.flush(); // begin, insert, commit
      await em.transactional(async (t) => {
        await t.nativeUpdate(ItemSchema, { id: 7 }, { name: 'secret-c' });
        await t.fork().find(ItemSchema, { id: 7 }); // a fork inside the transaction
      });
      await em.createQueryBuilder(ItemSchema).select('*').where({ id: 1 }).execute();
    });
    const evs = events(lens);
    assert.deepEqual(
      evs.map((e) => e.info.statementType),
      ['SELECT', 'SELECT', 'SELECT', 'INSERT', 'UPDATE', 'SELECT', 'SELECT'],
    );
    assert.ok(evs.every((e) => e.request === ctx && e.source === 'mikro-orm' && e.engine === 'postgresql' && e.success));
    assert.ok(evs.every((e) => e.durationMs >= 1), 'durations from MikroORM (each stand-in query takes 3 ms)');
    assert.equal(evs[2]?.paramCount, 1, 'parameters counted and hashed');
    const stored = JSON.stringify(lens.snapshot()) + JSON.stringify(evs);
    assert.ok(!stored.includes('hunter2') && !stored.includes('secret-'), 'no parameter values stored');
    assert.deepEqual(so.stats(), { recorded: 7, failed: 0, untimed: 4, skipped: 0 }, 'begin/commit of the two transactions are untimed');
    await orm.close();
    lens.close();
  });

  it('records a failed query as failed, while the application gets the same MikroORM exception', async () => {
    const run = async (loggerFactory: Options['loggerFactory']) => {
      const orm = await open(loggerFactory);
      const err = await orm.em
        .fork()
        .execute("select fail where name = 'hunter2'")
        .then(
          () => undefined,
          (e: unknown) => e as Error & { code?: string },
        );
      await orm.close();
      return err;
    };
    const plain = await run(defaultLogger);
    const lens = lensFor();
    const so = instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: defaultLogger });
    const err = await run(so.loggerFactory);
    assert.ok(err && plain);
    assert.equal(err.constructor.name, 'UniqueConstraintViolationException');
    assert.equal(err.constructor, plain.constructor);
    assert.equal(err.message, plain.message);
    assert.equal(err.code, '23505');
    const [ev] = events(lens);
    assert.equal(ev?.success, false);
    assert.equal(ev?.error?.category, 'unknown', 'MikroORM does not pass the error to its logger');
    const stored = JSON.stringify(lens.snapshot()) + JSON.stringify(events(lens));
    assert.ok(!stored.includes('hunter2') && !stored.includes('violates'), 'neither values nor the driver message stored');
    assert.deepEqual(so.stats(), { recorded: 1, failed: 1, untimed: 0, skipped: 0 });
    lens.close();
  });

  it('attributes queries to their requests with 30 concurrent requests', async () => {
    const lens = lensFor();
    const so = instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: defaultLogger });
    const orm = await open(so.loggerFactory);
    const contexts = await Promise.all(
      Array.from({ length: 30 }, async (_, i) => {
        const { ctx } = await inRequest(lens, `/r/${i}`, async () => {
          const em = orm.em.fork();
          await delay(Math.random() * 5);
          await em.execute(`select 1 as r${i}`);
          await em.transactional((t) => t.execute(`select 1 as t${i}`));
        });
        return ctx;
      }),
    );
    for (const [i, ctx] of contexts.entries()) {
      const mine = events(lens).filter((e) => e.request === ctx);
      assert.deepEqual(
        mine.map((e) => e.info.sql),
        [`SELECT ? AS r${i}`, `SELECT ? AS t${i}`],
        `request ${i}`,
      );
    }
    await orm.close();
    lens.close();
  });

  it('keeps the application logger: same output, its own class, methods and private state', async () => {
    class AppLogger extends DefaultLogger {
      #lines = 0;
      override log(namespace: Parameters<DefaultLogger['log']>[0], message: string, context?: LogContext): void {
        this.#lines++;
        super.log(namespace, message, context);
      }
      lines(): number {
        return this.#lines;
      }
    }
    const scrub = (lines: string[]) => lines.map((l) => l.replace(/took \d+ ms/, 'took N ms'));
    const run = async (wrap: (f: (o: LoggerOptions) => AppLogger) => Options['loggerFactory']) => {
      const out: string[] = [];
      const orm = await open(wrap((o) => new AppLogger(o)), { debug: ['query', 'query-params'], logger: (m) => out.push(m), colors: false });
      const em = orm.em.fork();
      await em.find(ItemSchema, { name: 'x' }, { logging: { label: 'mine' } });
      await em.find(ItemSchema, { name: 'y' }, { logging: { enabled: false } });
      const logger = orm.config.getLogger() as AppLogger;
      const state = { isAppLogger: logger instanceof AppLogger, lines: logger.lines(), queryEnabled: logger.isEnabled('query') };
      logger.setDebugMode(false);
      await em.find(ItemSchema, { name: 'z' });
      await orm.close();
      return { out: scrub(out), state };
    };
    const plain = await run((f) => f);
    const lens = lensFor();
    const withLens = await run((f) => instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: f }).loggerFactory);
    assert.deepEqual(withLens, plain);
    assert.equal(plain.state.isAppLogger, true);
    assert.ok(plain.out.some((l) => l.includes('(mine)') && l.includes("'x'")), 'label and inlined parameters as configured');
    assert.equal(events(lens).length, 3, 'recorded also with logging disabled for a query and after setDebugMode(false)');
    lens.close();
  });

  it('records a slow query once, although MikroORM repeats it to the slow-query logger', async () => {
    const lens = lensFor();
    const so = instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: defaultLogger });
    const out: string[] = [];
    const orm = await open(so.loggerFactory, { slowQueryThreshold: 15, logger: (m) => out.push(m), colors: false });
    await orm.em.fork().execute('select 1 as "sleep 30"');
    assert.ok(out.some((l) => l.startsWith('[slow-query]')), 'the slow-query log is still written');
    const evs = events(lens);
    assert.equal(evs.length, 1);
    assert.ok((evs[0]?.durationMs ?? 0) >= 25);
    await orm.close();
    lens.close();
  });

  it('records every ORM initialized with the factory; refuses to wrap the same SQLOrbit twice; stops on dispose and close()', async () => {
    const lens = lensFor();
    const so = instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: defaultLogger });
    assert.throws(() => instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: so.loggerFactory }), /already records into this SQLOrbit/);
    const a = await open(so.loggerFactory);
    const b = await open(so.loggerFactory);
    await a.em.fork().execute('select 1 as a');
    await b.em.fork().execute('select 1 as b');
    await a.close();
    const again = await open(so.loggerFactory); // re-initialized after close
    await again.em.fork().execute('select 1 as again');
    assert.deepEqual(events(lens).map((e) => e.info.sql), ['SELECT ? AS a', 'SELECT ? AS b', 'SELECT ? AS again']);

    // A second SQLOrbit may wrap the first one's factory: each records its own copy, once.
    const other = lensFor();
    const nested = instrumentMikroOrm(other, { engine: 'postgresql', loggerFactory: so.loggerFactory });
    const c = await open(nested.loggerFactory);
    await c.em.fork().execute('select 1 as c');
    assert.equal(events(lens).length, 4);
    assert.equal(events(other).length, 1);

    so.dispose();
    so.dispose();
    await b.em.fork().execute('select 1 as after_dispose');
    assert.equal(events(lens).length, 4, 'nothing recorded after dispose; the ORM keeps working');
    other.close();
    await c.em.fork().execute('select 1 as after_close');
    assert.equal(events(other).length, 1);
    assert.ok(b.config.getLogger().isEnabled('query') === false);
    await Promise.all([b.close(), again.close(), c.close()]);
    lens.close();
  });

  it('a failure inside SQLOrbit never affects MikroORM; a failing application logger behaves as without SQLOrbit', async () => {
    const lens = lensFor();
    const so = instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: defaultLogger });
    const orm = await open(so.loggerFactory);
    lens.record = () => {
      throw new Error('injected');
    };
    const ctxDescriptor = Object.getOwnPropertyDescriptor(lens.context, 'current');
    lens.context.current = () => {
      throw new Error('injected');
    };
    assert.deepEqual(await orm.em.fork().execute('select 1 as "x"'), [{ id: 1, name: 'n', count: '1' }]);
    if (ctxDescriptor) Object.defineProperty(lens.context, 'current', ctxDescriptor);
    else delete (lens.context as { current?: unknown }).current;
    await orm.close();

    // An application logger that throws: MikroORM turns it into a failed operation, with or without SQLOrbit.
    class Throwing extends DefaultLogger {
      override logQuery(context: LogContext): void {
        if (context.level !== 'error') throw new Error('logger broke');
      }
    }
    const outcome = async (factory: Options['loggerFactory']) => {
      const o = await open(factory);
      const r = await o.em
        .fork()
        .execute('select 1')
        .then(
          () => 'ok',
          (e: Error) => e.message,
        );
      await o.close();
      return r;
    };
    const other = lensFor();
    const wrapped = instrumentMikroOrm(other, { engine: 'postgresql', loggerFactory: (o: LoggerOptions) => new Throwing(o) });
    assert.equal(await outcome((o) => new Throwing(o)), 'logger broke');
    assert.equal(await outcome(wrapped.loggerFactory), 'logger broke');
    assert.equal(events(other).length, 1, 'recorded as the failed operation MikroORM reports');
    assert.equal(events(other)[0]?.success, false);
    lens.close();
    other.close();
  });

  it('mysql/mariadb: refuses to run together with @sqlorbit/mysql2 on one SQLOrbit, in either order', () => {
    const lens = lensFor();
    const so = instrumentMikroOrm(lens, { engine: 'mariadb', loggerFactory: defaultLogger });
    assert.equal(lens.claims.holder(MYSQL_CLAIM), '@sqlorbit/mikro-orm');
    assert.throws(() => instrumentMysql2(lens), /@sqlorbit\/mysql2 cannot be attached: @sqlorbit\/mikro-orm already records MySQL\/MariaDB queries/);
    instrumentMikroOrm(lens, { engine: 'mysql', loggerFactory: defaultLogger }); // a second MikroORM instrumentation is fine
    so.dispose();
    lens.close();

    const lens2 = lensFor();
    const stop = instrumentMysql2(lens2);
    assert.throws(() => instrumentMikroOrm(lens2, { engine: 'MariaDB', loggerFactory: defaultLogger }), /@sqlorbit\/mikro-orm cannot be attached: @sqlorbit\/mysql2/);
    assert.doesNotThrow(() => instrumentMikroOrm(lens2, { engine: 'postgresql', loggerFactory: defaultLogger }), 'PostgreSQL does not go through mysql2');
    stop();
    assert.equal(lens2.claims.holder(MYSQL_CLAIM), undefined, 'released on dispose');
    assert.doesNotThrow(() => instrumentMikroOrm(lens2, { engine: 'mariadb', loggerFactory: defaultLogger }));
    lens2.close();
    assert.equal(lens2.claims.holder(MYSQL_CLAIM), undefined, 'released by close()');
  });
});

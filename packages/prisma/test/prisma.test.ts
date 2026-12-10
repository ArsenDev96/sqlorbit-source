import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { MYSQL_CLAIM, SQLOrbit, SQLOrbitConfigError, type QueryEvent, type RequestContext } from '@sqlorbit/core';
import { instrumentPrisma, type PrismaQueryExtension } from '@sqlorbit/prisma';
import { instrumentMysql2 } from '@sqlorbit/mysql2';

const silent = { warn: () => undefined, error: () => undefined };
const lensFor = (env = 'test', options = {}) => new SQLOrbit({ ...options }, silent, { NODE_ENV: env });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();

class DriverAdapterError extends Error {
  override name = 'DriverAdapterError';
  constructor(override cause: Record<string, unknown>) {
    super(String(cause.kind));
  }
}
interface SqlQuery {
  sql: string;
  args: unknown[];
  argTypes: unknown[];
}
const q = (sql: string, args: unknown[] = []): SqlQuery => ({ sql, args, argTypes: [] });

/**
 * A stand-in Prisma SQL driver adapter with the interface of @prisma/driver-adapter-utils. SQL decides
 * the outcome: "fail" → unique violation, "sleep N" → N ms (default 2 ms). `sent` lists what reached
 * the "database", including what the adapter sends itself (BEGIN, phantom COMMIT).
 */
function standIn(provider = 'postgres', adapterName = '@prisma/adapter-pg', usePhantomQuery = false) {
  const sent: string[] = [];
  const run = async (sql: string) => {
    sent.push(sql);
    await delay(Number(/sleep (\d+)/.exec(sql)?.[1] ?? 2));
    if (/fail/.test(sql)) {
      throw new DriverAdapterError({ kind: 'UniqueConstraintViolation', originalCode: provider === 'postgres' ? '23505' : '1062', originalMessage: "duplicate key 'hunter2'" });
    }
  };
  const queryable = () => ({
    provider,
    adapterName,
    async queryRaw(query: SqlQuery) {
      await run(query.sql);
      return { columnNames: ['n'], columnTypes: [0], rows: [[1]] };
    },
    async executeRaw(query: SqlQuery) {
      await run(query.sql);
      return 1;
    },
  });
  const adapter = {
    ...queryable(),
    secret: 'adapter-own-property',
    async startTransaction() {
      sent.push('BEGIN');
      return {
        ...queryable(),
        options: { usePhantomQuery },
        async commit() {
          if (usePhantomQuery) await run('COMMIT');
        },
        async rollback() {
          if (usePhantomQuery) await run('ROLLBACK');
        },
      };
    },
    async executeScript(script: string) {
      sent.push(script);
    },
    async dispose() {},
  };
  const factory = { provider, adapterName, connects: 0, async connect() {
    this.connects++;
    return adapter;
  } };
  return { factory, sent };
}

/**
 * Prisma's request path as far as attribution is concerned: each operation passes through the query
 * extension; findUnique goes to a loader that collects requests by query shape until one
 * process.nextTick callback, scheduled by the first of them, dispatches every shape (several requests
 * of one shape → one merged statement); other operations run their statement directly.
 */
function client(adapter: { queryRaw(q: SqlQuery): Promise<unknown> }, extension?: PrismaQueryExtension) {
  type Waiting = { sql: string; resolve: (v: unknown) => void; reject: (e: unknown) => void };
  let batches: Map<string, Waiting[]> | undefined;
  const loader = (sql: string) =>
    new Promise((resolve, reject) => {
      const shape = /^SELECT (\w+?)(_[a-z])?$/.exec(sql)?.[1] ?? sql;
      if (!batches) {
        batches = new Map();
        process.nextTick(() => {
          const all = batches!;
          batches = undefined;
          for (const [key, b] of all) {
            const statement = b.length === 1 ? b[0]!.sql : `SELECT merged_${key} WHERE id IN (${b.map(() => '?').join(',')})`;
            adapter.queryRaw(q(statement, b.map((_, i) => i))).then((r) => b.forEach((x) => x.resolve(r)), (e) => b.forEach((x) => x.reject(e)));
          }
        });
      }
      const list = batches.get(shape) ?? [];
      batches.set(shape, list);
      list.push({ sql, resolve, reject });
    });
  const op = (operation: string, sql: string) => {
    const start = () => (operation === 'findUnique' ? loader(sql) : adapter.queryRaw(q(sql, [1])));
    // Like Prisma's, the promise query() returns is lazy: the request starts when it is awaited.
    const query = (): PromiseLike<unknown> => {
      let started: Promise<unknown> | undefined;
      return { then: (ok, fail) => (started ??= start()).then(ok, fail) };
    };
    return Promise.resolve(extension?.query ? extension.query.$allOperations({ args: {}, query }) : query());
  };
  return { findUnique: (sql: string) => op('findUnique', sql), findMany: (sql: string) => op('findMany', sql) };
}

async function inRequest<T>(lens: SQLOrbit, path: string, fn: () => Promise<T>): Promise<RequestContext> {
  const ctx = lens.beginRequest('GET', path);
  await lens.context.run(ctx, fn);
  lens.endRequest(ctx, 200, path);
  return ctx;
}

describe('@sqlorbit/prisma (stand-in driver adapter and request path)', () => {
  it('validates its input; installs nothing when SQLOrbit is disabled', () => {
    const lens = lensFor();
    assert.throws(() => instrumentPrisma(lens, { engine: '' }), SQLOrbitConfigError);
    const so = instrumentPrisma(lens);
    assert.throws(() => so.adapter({} as never), /driver-adapter factory/);
    assert.throws(() => so.adapter({ provider: 'postgres', adapterName: 'x' } as never), /driver-adapter factory/);
    const off = instrumentPrisma(lensFor('production'));
    const { factory } = standIn();
    assert.equal(off.adapter(factory), factory);
    assert.equal(off.extension.query, undefined, 'the extension is empty');
    assert.throws(() => off.adapter(null as never), /driver-adapter factory/);
  });

  it('records each statement with its own duration, engine and source; results unchanged; no values stored', async () => {
    const lens = lensFor();
    const so = instrumentPrisma(lens);
    const { factory, sent } = standIn();
    const wrapped = so.adapter(factory);
    assert.equal(wrapped.provider, 'postgres');
    assert.equal(wrapped.adapterName, '@prisma/adapter-pg');
    const adapter = (await wrapped.connect()) as Awaited<ReturnType<typeof factory.connect>>;
    assert.equal(adapter.secret, 'adapter-own-property', 'other properties are the adapter\'s own');
    const ctx = await inRequest(lens, '/x', async () => {
      assert.deepEqual(await adapter.queryRaw(q('SELECT "a" FROM t WHERE s = $1 sleep 20', ['hunter2'])), { columnNames: ['n'], columnTypes: [0], rows: [[1]] });
      assert.equal(await adapter.executeRaw(q('UPDATE t SET s = $1 WHERE id = $2', ['hunter2-x', 1])), 1);
    });
    await adapter.executeScript('CREATE TABLE x (id int); DROP TABLE x');
    assert.deepEqual(sent, ['SELECT "a" FROM t WHERE s = $1 sleep 20', 'UPDATE t SET s = $1 WHERE id = $2', 'CREATE TABLE x (id int); DROP TABLE x']);
    const [select, update] = events(lens);
    assert.ok(select && update && events(lens).length === 2, 'scripts are not recorded');
    assert.deepEqual([select.source, select.engine, select.request, select.info.statementType, select.paramCount], ['prisma', 'postgresql', ctx, 'SELECT', 1]);
    assert.ok(select.durationMs >= 19 && select.durationMs < 200 && !Number.isInteger(select.durationMs), `statement duration ${select.durationMs}`);
    assert.equal(update.info.statementType, 'UPDATE');
    assert.ok(!JSON.stringify([events(lens).map((e) => e.info.sql), lens.snapshot()]).includes('hunter2'));
    assert.deepEqual([so.stats().recorded, so.stats().scripts, so.stats().unguarded], [2, 1, 2]);
    lens.close();
  });

  it('engine labels from the adapter; option overrides', async () => {
    const cases: Array<[string, string, string]> = [
      ['postgres', '@prisma/adapter-neon', 'postgresql'],
      ['mysql', '@prisma/adapter-mariadb', 'mariadb'],
      ['mysql', '@prisma/adapter-planetscale', 'mysql'],
      ['sqlite', '@prisma/adapter-better-sqlite3', 'sqlite'],
      ['sqlserver', '@prisma/adapter-mssql', 'sqlserver'],
    ];
    for (const [provider, name, engine] of cases) {
      const lens = lensFor();
      const adapter = (await instrumentPrisma(lens).adapter(standIn(provider, name).factory).connect()) as { queryRaw(q: SqlQuery): Promise<unknown> };
      await adapter.queryRaw(q('SELECT 1'));
      assert.equal(events(lens)[0]?.engine, engine, name);
      lens.close();
    }
    const lens = lensFor();
    const adapter = (await instrumentPrisma(lens, { engine: 'cockroachdb' }).adapter(standIn().factory).connect()) as { queryRaw(q: SqlQuery): Promise<unknown> };
    await adapter.queryRaw(q('SELECT 1'));
    assert.equal(events(lens)[0]?.engine, 'cockroachdb');
    lens.close();
  });

  it('a failed statement is classified from the database code; the application gets the same error object; no driver text stored', async () => {
    for (const [provider, name, expected] of [
      ['postgres', '@prisma/adapter-pg', { code: '23505', category: 'constraint' }],
      ['mysql', '@prisma/adapter-mariadb', { errno: 1062, category: 'constraint' }],
    ] as const) {
      const lens = lensFor();
      const so = instrumentPrisma(lens);
      const adapter = (await so.adapter(standIn(provider, name).factory).connect()) as { queryRaw(q: SqlQuery): Promise<unknown> };
      let thrown: unknown;
      await adapter.queryRaw(q('INSERT INTO t VALUES ($1) fail', ['hunter2'])).catch((e: unknown) => (thrown = e));
      assert.ok(thrown instanceof DriverAdapterError);
      const error = events(lens)[0]?.error;
      assert.equal(error?.category, expected.category);
      if ('code' in expected) assert.equal(error?.code, expected.code);
      else assert.equal(error?.errno, expected.errno);
      assert.ok(!JSON.stringify([events(lens), lens.snapshot()]).includes('hunter2'));
      assert.equal(so.stats().failed, 1);
      lens.close();
    }
  });

  it('transactions: statements belong to the request that started the transaction; BEGIN is not recorded; phantom COMMIT/ROLLBACK are', async () => {
    for (const phantom of [false, true]) {
      const lens = lensFor();
      const so = instrumentPrisma(lens);
      const { factory, sent } = standIn('mysql', '@prisma/adapter-mariadb', phantom);
      const adapter = (await so.adapter(factory).connect()) as { startTransaction(): Promise<{ queryRaw(q: SqlQuery): Promise<unknown>; executeRaw(q: SqlQuery): Promise<number>; commit(): Promise<void>; rollback(): Promise<void>; options: unknown }> };
      let tx!: Awaited<ReturnType<typeof adapter.startTransaction>>;
      const owner = await inRequest(lens, '/owner', async () => {
        tx = await adapter.startTransaction();
      });
      assert.deepEqual(tx.options, { usePhantomQuery: phantom });
      // Prisma's loader may run a transaction's statements in another request's async context.
      await inRequest(lens, '/other', async () => {
        await tx.queryRaw(q('SELECT 1'));
        if (!phantom) await tx.executeRaw(q('COMMIT'));
        await tx.commit();
      });
      assert.deepEqual(sent, phantom ? ['BEGIN', 'SELECT 1', 'COMMIT'] : ['BEGIN', 'SELECT 1', 'COMMIT']);
      assert.deepEqual(events(lens).map((e) => [e.info.sql, e.request === owner]), [['SELECT ?', true], ['COMMIT', true]], `usePhantomQuery ${phantom}`);
      assert.equal(so.stats().transactions, 1);
      lens.close();
    }
  });

  it('batching guard: operations of several requests in one batching window are recorded without a request', async () => {
    const lens = lensFor();
    const so = instrumentPrisma(lens);
    const { factory } = standIn();
    const prisma = client((await so.adapter(factory).connect()) as never, so.extension);
    const window = (n: number) => Array.from({ length: n }, (_, i) => i);

    // Four requests, one findUnique each, same turn: Prisma merges them into one statement.
    const merged = await Promise.all(window(4).map((i) => inRequest(lens, `/m/${i}`, () => prisma.findUnique(`SELECT one_${'abcd'[i]}`))));
    // One request, four findUnique at once: merged as well, but all its own.
    const own = await inRequest(lens, '/own', () => Promise.all(window(4).map((i) => prisma.findUnique(`SELECT one_${'abcd'[i]}`))));
    // Two requests, different statements, same turn: both dispatched from the first one's turn.
    const cross = await Promise.all(['x', 'y'].map((k) => inRequest(lens, `/c/${k}`, () => prisma.findUnique(k === 'x' ? 'SELECT x_by_id' : 'SELECT y_by_name'))));
    // The same in separate turns: each attributed to its request.
    const apart = await Promise.all(window(3).map((i) => inRequest(lens, `/a/${i}`, async () => {
      await delay(5 * (i + 1));
      await prisma.findUnique(`SELECT one_${'abcd'[i]}`);
      await prisma.findMany('SELECT many');
    })));

    const by = (ctx: RequestContext | null) => events(lens).filter((e) => (e.request ?? null) === ctx).map((e) => e.info.sql);
    assert.deepEqual(by(null), ['SELECT merged_one WHERE id IN (...)', 'SELECT x_by_id', 'SELECT y_by_name'], 'no guess for shared windows');
    assert.ok(merged.every((ctx) => by(ctx).length === 0));
    assert.deepEqual(by(own), ['SELECT merged_one WHERE id IN (...)']);
    assert.ok(cross.every((ctx) => by(ctx).length === 0));
    assert.deepEqual(apart.map((ctx) => by(ctx)), apart.map((_, i) => [`SELECT one_${'abcd'[i]}`, 'SELECT many']));
    assert.deepEqual([so.stats().unattributed, so.stats().unguarded, so.stats().operations], [3, 0, 4 + 4 + 2 + 6]);
    lens.close();
  });

  it('without the extension, statements take the async context they run in (counted as unguarded)', async () => {
    const lens = lensFor();
    const so = instrumentPrisma(lens);
    const prisma = client((await so.adapter(standIn().factory).connect()) as never);
    const ctx = await inRequest(lens, '/plain', () => prisma.findMany('SELECT many'));
    assert.equal(events(lens)[0]?.request, ctx);
    assert.equal(so.stats().unguarded, 1);
    lens.close();
  });

  it('a driver adapter on the same SQLOrbit that takes the statement records it instead, with Prisma\'s attribution', async () => {
    const lens = lensFor();
    const so = instrumentPrisma(lens);
    const { factory } = standIn();
    const driverSaw: Array<[string, unknown]> = [];
    const inner = await factory.connect();
    // What @sqlorbit/pg does inside the pool's client.query: take(values, text) in the same async context.
    const original = inner.queryRaw.bind(inner);
    inner.queryRaw = async (query: SqlQuery) => {
      await delay(1);
      const offer = lens.handoff.take(query.args.slice(), query.sql);
      driverSaw.push([query.sql, offer?.context]);
      return original(query);
    };
    const prisma = client((await so.adapter(factory).connect()) as never, so.extension);
    const ctx = await inRequest(lens, '/h', () => prisma.findMany('SELECT many'));
    await Promise.all(['a', 'b'].map((k) => inRequest(lens, `/h/${k}`, () => prisma.findUnique(`SELECT ${k}`))));
    // Two findUnique of different requests in one turn: both dispatched from the first one's turn, attributed to neither.
    assert.deepEqual(driverSaw, [['SELECT many', ctx], ['SELECT a', null], ['SELECT b', null]]);
    assert.equal(events(lens).length, 0, 'recorded by the driver adapter only');
    assert.equal(so.stats().handedOff, 3);
    lens.close();
  });

  it('several clients and SQLOrbit instances; refuses to wrap a factory twice for one SQLOrbit', async () => {
    const a = lensFor();
    const b = lensFor();
    const one = standIn();
    const two = standIn();
    const qa = instrumentPrisma(a);
    const wrappedOne = qa.adapter(one.factory);
    const adapterTwo = (await qa.adapter(two.factory).connect()) as { queryRaw(q: SqlQuery): Promise<unknown> };
    assert.throws(() => qa.adapter(wrappedOne), /already records into this SQLOrbit/);
    assert.throws(() => instrumentPrisma(a).adapter(wrappedOne), /already records into this SQLOrbit/);
    const both = (await instrumentPrisma(b).adapter(wrappedOne).connect()) as { queryRaw(q: SqlQuery): Promise<unknown> };
    await both.queryRaw(q('SELECT one'));
    await adapterTwo.queryRaw(q('SELECT two'));
    assert.deepEqual(events(a).map((e) => e.info.sql), ['SELECT one', 'SELECT two']);
    assert.deepEqual(events(b).map((e) => e.info.sql), ['SELECT one']);
    assert.equal(one.factory.connects, 1);
    a.close();
    b.close();
  });

  it('MySQL adapters that may use mysql2 claim MySQL/MariaDB; the mariadb and planetscale adapters do not', () => {
    const lens = lensFor();
    const so = instrumentPrisma(lens);
    so.adapter(standIn('mysql', '@prisma/adapter-mariadb').factory);
    so.adapter(standIn('postgres').factory);
    assert.equal(lens.claims.holder(MYSQL_CLAIM), undefined);
    so.adapter(standIn('mysql', 'community-mysql2-adapter').factory);
    assert.equal(lens.claims.holder(MYSQL_CLAIM), '@sqlorbit/prisma');
    assert.throws(() => instrumentMysql2(lens), /@sqlorbit\/prisma already records MySQL\/MariaDB queries/);
    so.dispose();
    assert.equal(lens.claims.holder(MYSQL_CLAIM), undefined, 'released on dispose');
    lens.close();
  });

  it('dispose() and close() stop recording; adapters keep working and nothing is disconnected', async () => {
    const lens = lensFor();
    const so = instrumentPrisma(lens);
    const { factory, sent } = standIn();
    const adapter = (await so.adapter(factory).connect()) as { queryRaw(q: SqlQuery): Promise<unknown> };
    await adapter.queryRaw(q('SELECT t_before'));
    lens.close();
    assert.deepEqual(await adapter.queryRaw(q('SELECT t_after')), { columnNames: ['n'], columnTypes: [0], rows: [[1]] });
    const later = (await so.adapter(factory).connect()) as { queryRaw(q: SqlQuery): Promise<unknown> };
    await later.queryRaw(q('SELECT t_later'));
    assert.deepEqual(events(lens).map((e) => e.info.sql), ['SELECT t_before']);
    assert.deepEqual(sent, ['SELECT t_before', 'SELECT t_after', 'SELECT t_later']);
    so.dispose();
  });

  it('a failure inside SQLOrbit never changes results or errors', async () => {
    const lens = lensFor();
    const so = instrumentPrisma(lens);
    const prisma = client((await so.adapter(standIn().factory).connect()) as never, so.extension);
    lens.record = () => {
      throw new Error('injected');
    };
    lens.context.current = () => {
      throw new Error('injected');
    };
    assert.deepEqual(await prisma.findMany('SELECT many'), { columnNames: ['n'], columnTypes: [0], rows: [[1]] });
    await assert.rejects(prisma.findUnique('INSERT fail'), (e: Error) => e instanceof DriverAdapterError);
    lens.close();
  });
});

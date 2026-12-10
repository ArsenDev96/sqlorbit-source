import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { Kysely, PostgresDialect, SqliteDialect, sql, type KyselyPlugin } from 'kysely';
import { SQLOrbit, SQLOrbitConfigError, type QueryEvent } from '@sqlorbit/core';
import { instrumentDrizzle } from '@sqlorbit/drizzle';
import { instrumentKysely } from '@sqlorbit/kysely';
import { instrumentPg } from '@sqlorbit/pg';

const silent = { warn: () => undefined, error: () => undefined };
const lensFor = (env = 'test') => new SQLOrbit({}, silent, { NODE_ENV: env });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();
const stored = (lens: SQLOrbit): string => JSON.stringify(events(lens).map(({ request: _r, ...e }) => e));

/**
 * Failed-query confidentiality contract (G1 / SRC-01, F-1): the SQL of a failed statement is withheld, replaced by a
 * fixed text; the event belongs to a failure group of validated labels with an "x" + 32-hex-digit fingerprint, apart
 * from the 16-hex-digit fingerprints of successful statements and from the fallback used when no group can be computed.
 */
const WITHHELD = '/* failed statements: SQL withheld */';
const FAILURE_GROUP_FINGERPRINT = /^x[0-9a-f]{32}$/;
const FALLBACK_FINGERPRINT = `x${'0'.repeat(32)}`;
const SUCCESS_FINGERPRINT = /^[0-9a-f]{16}$/;
type Group = { dialect: string; statementType: string; category: string };
function assertWithheldFailure(e: QueryEvent | undefined, group: Group, requestId: string | undefined): void {
  assert.ok(e);
  assert.deepEqual([e.success, e.info.sql, e.info.sqlWithheld], [false, WITHHELD, true]);
  assert.match(e.info.fingerprint, FAILURE_GROUP_FINGERPRINT);
  assert.notEqual(e.info.fingerprint, FALLBACK_FINGERPRINT);
  assert.deepEqual(e.info.failureGroup, group);
  assert.equal(e.request?.id, requestId);
}
function assertNormalizedSuccess(e: QueryEvent): void {
  assert.deepEqual([e.success, e.info.sqlWithheld, e.info.failureGroup], [true, false, undefined]);
  assert.match(e.info.fingerprint, SUCCESS_FINGERPRINT);
}
/** Every text SQLOrbit gives a reader: stored events (without the request object), the snapshot, row and request details. */
function everyChannel(lens: SQLOrbit): string {
  const recorded = events(lens);
  const fingerprints = [...new Set(recorded.map((e) => e.info.fingerprint))];
  const requests = [...new Set(recorded.flatMap((e) => (e.request ? [e.request.id] : [])))];
  return JSON.stringify([recorded.map(({ request: _r, ...e }) => e), lens.snapshot(), fingerprints.map((f) => lens.fingerprint(f)), requests.map((id) => lens.request(id))]);
}

interface Item {
  id: number;
  name: string;
}
interface DB {
  item: Item;
}

function sqliteDb(lens: SQLOrbit, options: { log?: (e: unknown) => void; plugins?: KyselyPlugin[] } = {}) {
  const database = new Database(':memory:');
  database.exec("create table item (id integer primary key, name text not null unique); insert into item values (1, 'secret-a'), (2, 'b')");
  const so = instrumentKysely(lens);
  const db = new Kysely<DB>({ dialect: so.dialect(new SqliteDialect({ database })), ...(options.log ? { log: options.log as never } : {}), ...(options.plugins ? { plugins: options.plugins } : {}) });
  return { database, so, db };
}

/** A stand-in pg client and pool with the parts Kysely's PostgresDriver and @sqlorbit/pg use. */
class FakePgClient {
  query(text: unknown, values?: unknown) {
    const sqlText = typeof text === 'string' ? text : (text as { text: string }).text;
    return new Promise((resolve, reject) =>
      setTimeout(() => (/fail/.test(sqlText) ? reject(Object.assign(new Error('duplicate key value (secret-x)'), { code: '23505' })) : resolve({ command: 'SELECT', rowCount: 0, rows: [{ n: Array.isArray(values) ? values.length : 0 }] })), 2),
    );
  }
  connect() {
    return Promise.resolve();
  }
  release() {}
}
class FakePgPool extends EventEmitter {
  totalCount = 0;
  connect() {
    const client = new FakePgClient();
    this.totalCount++;
    this.emit('acquire', client);
    return Promise.resolve(client);
  }
  query() {
    throw new Error('not used by Kysely');
  }
  end() {
    return Promise.resolve();
  }
}

describe('instrumentKysely: setup', () => {
  it('validates the dialect, refuses unsupported adapters and double instrumentation, and changes nothing when disabled', () => {
    const lens = lensFor();
    const so = instrumentKysely(lens);
    assert.throws(() => instrumentKysely(lens, { engine: '' }), SQLOrbitConfigError);
    assert.throws(() => so.dialect({} as never), /expects a Kysely dialect/);
    const fake = (adapterName: string) => {
      const Adapter = { [adapterName]: class {} }[adapterName]!;
      return { createAdapter: () => new Adapter(), createDriver: () => ({}), createQueryCompiler: () => ({}), createIntrospector: () => ({}) };
    };
    assert.throws(() => so.dialect(fake('MssqlAdapter')), /adapter is not supported .*not MSSQL/);
    assert.throws(() => so.dialect(fake('SomethingAdapter')), SQLOrbitConfigError);
    class MyAdapter extends (Object.getPrototypeOf(new SqliteDialect({ database: {} as never }).createAdapter()).constructor as new () => object) {}
    const custom = { ...fake('x'), createAdapter: () => new MyAdapter() };
    assert.ok(so.dialect(custom), 'a subclass of a supported adapter is accepted');
    const dialect = new SqliteDialect({ database: new Database(':memory:') });
    const wrapped = so.dialect(dialect);
    assert.notEqual(wrapped, dialect);
    assert.throws(() => so.dialect(wrapped), /already records into this SQLOrbit/);
    assert.throws(() => instrumentKysely(lens).dialect(wrapped), /already records into this SQLOrbit/);
    assert.ok(instrumentKysely(lensFor()).dialect(wrapped), 'another SQLOrbit may wrap it again');
    const off = lensFor('production');
    assert.equal(instrumentKysely(off).dialect(dialect), dialect, 'disabled: the dialect itself');
  });
});

describe('instrumentKysely: SQLite (better-sqlite3)', () => {
  it('records queries, transactions with savepoints and failures with the request, and changes no result or error', async () => {
    const lens = lensFor();
    const { db, so, database } = sqliteDb(lens);
    const plainDatabase = new Database(':memory:');
    plainDatabase.exec("create table item (id integer primary key, name text not null unique); insert into item values (1, 'secret-a'), (2, 'b')");
    const plain = new Kysely<DB>({ dialect: new SqliteDialect({ database: plainDatabase }) });
    const run = async (d: Kysely<DB>) => {
      const out: unknown[] = [await d.selectFrom('item').selectAll().where('name', '=', 'secret-a').execute()];
      await d.transaction().execute(async (trx) => {
        await trx.updateTable('item').set({ name: 'c' }).where('id', '=', 2).execute();
      });
      const trx = await d.startTransaction().execute();
      await trx.insertInto('item').values({ id: 3, name: 'd' }).execute();
      const sp = await trx.savepoint('sp1').execute();
      await sp.deleteFrom('item').where('id', '=', 3).execute();
      await sp.rollbackToSavepoint('sp1').execute();
      await trx.rollback().execute();
      for (const fail of [() => d.insertInto('item').values({ id: 9, name: 'secret-a' }).execute(), () => sql`selec ${'secret-b'}`.execute(d)]) {
        try {
          await fail();
        } catch (e) {
          out.push([(e as Error).constructor.name, (e as { code?: unknown }).code]);
        }
      }
      out.push(await d.selectFrom('item').select(['id', 'name']).orderBy('id').execute());
      return out;
    };
    const expected = await run(plain);
    const ctx = lens.beginRequest('GET', '/items');
    const result = await lens.context.run(ctx, () => run(db));
    assert.deepEqual(result, expected);
    const recorded = events(lens);
    // Successful statements keep their normalized SQL (first keyword shown); the rejected INSERT and the invalid
    // statement are recorded as failed with their SQL withheld.
    assert.deepEqual(
      recorded.map((e) => [e.success, e.success ? e.info.sql.split(' ')[0] : e.info.sql]),
      [
        ...['SELECT', 'BEGIN', 'UPDATE', 'COMMIT', 'BEGIN', 'INSERT', 'SAVEPOINT', 'DELETE', 'ROLLBACK', 'ROLLBACK'].map((k) => [true, k]),
        [false, WITHHELD],
        [false, WITHHELD],
        [true, 'SELECT'],
      ],
    );
    for (const e of recorded.filter((x) => x.success)) assertNormalizedSuccess(e);
    assert.ok(recorded.every((e) => e.request?.id === ctx.id && e.source === 'kysely' && e.engine === 'sqlite'));
    assertWithheldFailure(recorded[10], { dialect: 'sqlite', statementType: 'INSERT', category: 'constraint' }, ctx.id);
    assertWithheldFailure(recorded[11], { dialect: 'sqlite', statementType: 'OTHER', category: 'unknown' }, ctx.id);
    assert.deepEqual(recorded.filter((e) => !e.success).map((e) => e.error?.code), ['SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_ERROR']);
    assert.deepEqual([ctx.queryCount, ctx.errorCount, lens.snapshot().summary.errorQueries], [13, 2, 2]);
    assert.doesNotMatch(stored(lens), /secret-/);
    assert.doesNotMatch(everyChannel(lens), /secret-/);
    assert.deepEqual(so.stats(), { recorded: 13, failed: 2, handedOff: 0, streams: 0 });
    await db.destroy();
    await plain.destroy();
    assert.equal(database.open, false, 'destroy() is still the application’s and still works');
  });

  it("records streams once (completed, closed early or failed), and keeps the application's log option and plugins", async () => {
    const lens = lensFor();
    const logged: string[] = [];
    let transformed = 0;
    const plugin: KyselyPlugin = {
      transformQuery: (args) => {
        transformed++;
        return args.node;
      },
      transformResult: async (args) => ({ ...args.result, rows: args.result.rows.map((r) => ({ ...(r as object), seen: true })) }),
    };
    const { db, so } = sqliteDb(lens, { log: (e) => logged.push((e as { level: string }).level), plugins: [plugin] });
    const rows: unknown[] = [];
    for await (const row of db.selectFrom('item').select('id').orderBy('id').stream()) rows.push(row);
    for await (const row of db.selectFrom('item').select('name').stream()) {
      rows.push(row);
      break;
    }
    await assert.rejects(async () => {
      for await (const _ of db.selectFrom('nope' as never).selectAll().stream()) void _;
    });
    assert.deepEqual(rows, [{ id: 1, seen: true }, { id: 2, seen: true }, { name: 'secret-a', seen: true }]);
    assert.equal(transformed, 3, 'the plugin still runs');
    const recorded = events(lens);
    // The failed stream (no such table) is recorded once, as failed, with its SQL withheld.
    assert.deepEqual(recorded.map((e) => [e.success, e.success ? e.info.sql.split(' ')[0] : e.info.sql]), [
      [true, 'SELECT'],
      [true, 'SELECT'],
      [false, WITHHELD],
    ]);
    for (const e of recorded.slice(0, 2)) assertNormalizedSuccess(e);
    assertWithheldFailure(recorded[2], { dialect: 'sqlite', statementType: 'SELECT', category: 'unknown' }, undefined);
    assert.equal(recorded[2]!.error?.code, 'SQLITE_ERROR');
    assert.equal(lens.snapshot().summary.errorQueries, 1);
    assert.doesNotMatch(everyChannel(lens), /nope/, 'the missing table name of the failed statement is withheld');
    assert.deepEqual(so.stats(), { recorded: 3, failed: 1, handedOff: 0, streams: 3 });
    assert.deepEqual(logged, ['query', 'query', 'error'], "Kysely's own log sees each statement once");
    await db.destroy();
  });

  it('keeps concurrent requests apart, stops on dispose and close(), and a failing record() changes nothing', async () => {
    const lens = lensFor();
    const { db, so } = sqliteDb(lens);
    const requests = await Promise.all(
      Array.from({ length: 10 }, (_, i) => {
        const ctx = lens.beginRequest('GET', `/r/${i}`);
        return lens.context.run(ctx, async () => {
          await sql`select ${sql.raw(String(i))} as ${sql.ref(`r${i}`)}`.execute(db);
          await db.selectFrom('item').select('id').where('id', '=', 1).execute();
          return ctx;
        });
      }),
    );
    const recorded = events(lens);
    assert.equal(recorded.length, 20);
    for (const [i, ctx] of requests.entries()) {
      const mine = recorded.filter((e) => e.request?.id === ctx.id);
      assert.equal(mine.length, 2);
      assert.match(mine[0]!.info.sql, new RegExp(`"r${i}"`));
    }
    (lens as { record: unknown }).record = () => {
      throw new Error('broken build');
    };
    assert.deepEqual(await db.selectFrom('item').select('id').orderBy('id').execute(), [{ id: 1 }, { id: 2 }]);
    so.dispose();
    const other = lensFor();
    const second = sqliteDb(other);
    other.close();
    assert.deepEqual(await second.db.selectFrom('item').select('id').where('id', '=', 2).execute(), [{ id: 2 }]);
    assert.equal(events(other).length, 0);
    await db.destroy();
    await second.db.destroy();
  });

  it("hands statements to @sqlorbit/drizzle's recorder on the same better-sqlite3 Database: each recorded once", async () => {
    const lens = lensFor();
    const database = new Database(':memory:');
    database.exec("create table item (id integer primary key, name text not null unique); insert into item values (1, 'a')");
    instrumentDrizzle(drizzle(database), lens);
    const so = instrumentKysely(lens);
    const db = new Kysely<DB>({ dialect: so.dialect(new SqliteDialect({ database })) });
    const ctx = lens.beginRequest('GET', '/shared');
    await lens.context.run(ctx, async () => {
      await db.selectFrom('item').selectAll().execute();
      await assert.rejects(sql`selec 1`.execute(db));
      for await (const _ of db.selectFrom('item').select('id').stream()) void _;
    });
    const recorded = events(lens);
    assert.deepEqual(recorded.map((e) => [e.source, e.success, e.request?.id === ctx.id]), [
      ['better-sqlite3', true, true],
      ['better-sqlite3', false, true],
      ['kysely', true, true],
    ], 'iterate() is not recorded by the better-sqlite3 recorder, so Kysely keeps the stream');
    assert.deepEqual(so.stats(), { recorded: 1, failed: 0, handedOff: 2, streams: 1 });
    lens.close();
    await db.destroy();
  });
});

describe('instrumentKysely: a driver that throws synchronously (Kysely 0.28 SQLite compiles before returning a promise)', () => {
  it('records the failure and throws it synchronously, as the driver did', async () => {
    const lens = lensFor();
    let sent = 0;
    const connection = {
      executeQuery(q: { sql: string }) {
        sent++;
        if (/fail/.test(q.sql)) throw Object.assign(new Error('near "fail": syntax error (secret-c)'), { code: 'SQLITE_ERROR' });
        return Promise.resolve({ rows: [{ ok: 1 }] });
      },
      async *streamQuery() {
        yield { rows: [] };
      },
    };
    const driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const base = new SqliteDialect({ database: {} as never });
    const dialect = { createAdapter: () => base.createAdapter(), createDriver: () => driver, createQueryCompiler: () => base.createQueryCompiler(), createIntrospector: (db: Kysely<any>) => base.createIntrospector(db) };
    const db = new Kysely<any>({ dialect: instrumentKysely(lens).dialect(dialect as never) });
    assert.deepEqual((await sql`select 1`.execute(db)).rows, [{ ok: 1 }]);
    await assert.rejects(sql`fail ${'secret-d'}`.execute(db), { code: 'SQLITE_ERROR' });
    const wrapped = await (db as unknown as { getExecutor(): { provideConnection<T>(fn: (c: { executeQuery(q: unknown): unknown }) => Promise<T>): Promise<T> } })
      .getExecutor()
      .provideConnection(async (c) => {
        assert.throws(() => c.executeQuery({ sql: 'fail', parameters: [] }), /syntax error/, 'still synchronous');
        return true;
      });
    assert.ok(wrapped);
    assert.equal(sent, 3, 'the driver was called once per statement');
    assert.deepEqual(events(lens).map((e) => [e.success, e.error?.code ?? null]), [
      [true, null],
      [false, 'SQLITE_ERROR'],
      [false, 'SQLITE_ERROR'],
    ]);
    assert.doesNotMatch(stored(lens), /secret-/);
    await db.destroy();
  });
});

describe('instrumentKysely: failures from later iterator operations', () => {
  for (const operation of ['next', 'return', 'throw'] as const) {
    for (const synchronous of [true, false]) {
      it(`records ${operation} ${synchronous ? 'throw' : 'rejection'} exactly once`, async () => {
        const lens = lensFor();
        const so = instrumentKysely(lens);
        const original = new Error('synthetic iterator failure');
        let firstRead = true;
        let shouldFail = true;
        const step = (called: typeof operation): Promise<IteratorResult<number>> => {
          if (called === 'next' && firstRead) {
            firstRead = false;
            return Promise.resolve({ done: false, value: 1 });
          }
          if (called === operation && shouldFail) {
            shouldFail = false;
            if (synchronous) throw original;
            return Promise.reject(original);
          }
          return Promise.resolve({ done: true, value: undefined });
        };
        const inner = { next: () => step('next'), return: () => step('return'), throw: () => step('throw') };
        const base = new SqliteDialect({ database: {} as never });
        const dialect = so.dialect({
          createAdapter: () => base.createAdapter(),
          createDriver: () => ({ acquireConnection: async () => ({ streamQuery: (_query: { sql: string; parameters: unknown[] }) => inner }) }),
          createQueryCompiler: () => base.createQueryCompiler(),
          createIntrospector: (db: Kysely<any>) => base.createIntrospector(db),
        });
        const connection = await dialect.createDriver().acquireConnection();
        const stream = connection.streamQuery({ sql: 'SELECT 1', parameters: [] });
        assert.deepEqual(await stream.next(), { done: false, value: 1 });
        await assert.rejects(stream[operation](), (error) => error === original);
        assert.equal(lens.store.eventCount, 1);
        assert.equal(lens.store.getEvents()[0]?.success, false);
        assert.equal(lens.store.getEvents()[0]?.info.sqlWithheld, true);
        await stream.return();
        assert.deepEqual(so.stats(), { recorded: 1, failed: 1, handedOff: 0, streams: 1 });
        lens.close();
      });
    }
  }
});

/** A connection whose streamQuery returns `inner`, behind an instrumented dialect. */
async function streamingConnection(so: ReturnType<typeof instrumentKysely>, inner: object) {
  const base = new SqliteDialect({ database: {} as never });
  const dialect = so.dialect({
    createAdapter: () => base.createAdapter(),
    createDriver: () => ({ acquireConnection: async () => ({ streamQuery: (_query: { sql: string; parameters: unknown[] }) => inner }) }),
    createQueryCompiler: () => base.createQueryCompiler(),
    createIntrospector: (db: Kysely<any>) => base.createIntrospector(db),
  });
  const connection = await dialect.createDriver().acquireConnection();
  return connection.streamQuery({ sql: 'SELECT 1', parameters: [] }) as AsyncIterableIterator<unknown>;
}

describe('instrumentKysely: stream lifecycle', () => {
  it('a throw() the iterator recovers from (done: false) does not end the stream; a later failure is recorded once', async () => {
    const lens = lensFor();
    const so = instrumentKysely(lens);
    const injected = new Error('synthetic injected error');
    const later = new Error('synthetic later read failure');
    let reads = 0;
    const inner = {
      next: () => (++reads === 1 ? Promise.resolve({ done: false, value: 1 }) : Promise.reject(later)),
      throw: (error: unknown) => (error === injected ? Promise.resolve({ done: false, value: 'recovered' }) : Promise.reject(error)),
      return: () => Promise.resolve({ done: true, value: undefined }),
    };
    const stream = await streamingConnection(so, inner);
    assert.deepEqual(await stream.next(), { done: false, value: 1 });
    assert.deepEqual(await stream.throw!(injected), { done: false, value: 'recovered' }, 'the iterator result is unchanged');
    assert.equal(lens.store.eventCount, 0, 'the stream is still open: nothing is finalized yet');
    await assert.rejects(stream.next(), (error) => error === later, 'the original error reaches the caller');
    await stream.return!();
    assert.equal(lens.store.eventCount, 1);
    assert.equal(lens.store.getEvents()[0]?.success, false, 'the actual failure is recorded');
    assert.deepEqual(so.stats(), { recorded: 1, failed: 1, handedOff: 0, streams: 1 });
    lens.close();
  });

  it('a throw() that ends the iterator (done: true) is still recorded once, as completed', async () => {
    const lens = lensFor();
    const so = instrumentKysely(lens);
    const inner = {
      next: () => Promise.resolve({ done: false, value: 1 }),
      throw: () => Promise.resolve({ done: true, value: undefined }),
    };
    const stream = await streamingConnection(so, inner);
    await stream.next();
    assert.deepEqual(await stream.throw!(new Error('synthetic')), { done: true, value: undefined });
    assert.equal(lens.store.eventCount, 1, 'recorded when throw() ends the iterator, before any return()');
    assert.equal(lens.store.getEvents()[0]?.success, true);
    await stream.return!();
    assert.deepEqual(so.stats(), { recorded: 1, failed: 0, handedOff: 0, streams: 1 });
    lens.close();
  });

  it('return() ends the stream as documented, also when the iterator answers done: false; the result and a later error are unchanged', async () => {
    const lens = lensFor();
    const so = instrumentKysely(lens);
    const later = new Error('synthetic read after return');
    let reads = 0;
    const inner = {
      next: () => (++reads === 1 ? Promise.resolve({ done: false, value: 1 }) : Promise.reject(later)),
      // An async generator that yields in its finally block answers return() like this.
      return: () => Promise.resolve({ done: false, value: 'from finally' }),
    };
    const stream = await streamingConnection(so, inner);
    await stream.next();
    assert.deepEqual(await stream.return!(), { done: false, value: 'from finally' }, 'the iterator result is unchanged');
    assert.equal(lens.store.eventCount, 1, 'the consumer stopped the stream: it is recorded once, as completed');
    assert.equal(lens.store.getEvents()[0]?.success, true);
    await assert.rejects(stream.next(), (error) => error === later, 'a read after return() still gets the original error');
    assert.deepEqual(so.stats(), { recorded: 1, failed: 0, handedOff: 0, streams: 1 }, 'and adds no second event');
    lens.close();
  });

  for (const outcome of ['completion', 'failure'] as const) {
    it(`a stream started before dispose() records nothing on its later ${outcome}, and its result is unchanged`, async () => {
      const lens = lensFor();
      const so = instrumentKysely(lens);
      const failure = new Error('synthetic stream failure');
      let reads = 0;
      const inner = {
        next: (): Promise<IteratorResult<number>> => {
          if (++reads === 1) return Promise.resolve({ done: false, value: 1 });
          return outcome === 'failure' ? Promise.reject(failure) : Promise.resolve({ done: true, value: undefined });
        },
      };
      const stream = await streamingConnection(so, inner);
      assert.deepEqual(await stream.next(), { done: false, value: 1 });
      so.dispose();
      assert.equal(lens.enabled, true, 'the collector stays open');
      if (outcome === 'failure') await assert.rejects(stream.next(), (error) => error === failure);
      else assert.deepEqual(await stream.next(), { done: true, value: undefined });
      assert.equal(lens.store.eventCount, 0, 'nothing is recorded after dispose()');
      assert.deepEqual(so.stats(), { recorded: 0, failed: 0, handedOff: 0, streams: 0 });
      lens.close();
    });
  }

  it('a statement in flight when dispose() runs records nothing, and its result is unchanged', async () => {
    const lens = lensFor();
    const so = instrumentKysely(lens);
    let resolve!: (value: { rows: unknown[] }) => void;
    const base = new SqliteDialect({ database: {} as never });
    const dialect = so.dialect({
      createAdapter: () => base.createAdapter(),
      createDriver: () => ({ acquireConnection: async () => ({ executeQuery: (_query: { sql: string; parameters: unknown[] }) => new Promise((r) => (resolve = r)) }) }),
      createQueryCompiler: () => base.createQueryCompiler(),
      createIntrospector: (db: Kysely<any>) => base.createIntrospector(db),
    });
    const connection = await dialect.createDriver().acquireConnection();
    const pending = connection.executeQuery({ sql: 'SELECT 1', parameters: [] } as never);
    so.dispose();
    const rows = [{ fixture: 1 }];
    resolve({ rows });
    assert.deepEqual(await pending, { rows });
    assert.equal(lens.store.eventCount, 0);
    lens.close();
  });
});

describe('instrumentKysely: PostgreSQL (pg)', () => {
  it('records with the postgres engine, and hands statements to @sqlorbit/pg on the same pool and SQLOrbit', async () => {
    const lens = lensFor();
    const pool = new FakePgPool();
    const so = instrumentKysely(lens);
    const db = new Kysely<DB>({ dialect: so.dialect(new PostgresDialect({ pool: pool as never })) });
    const ctx = lens.beginRequest('GET', '/pg');
    await lens.context.run(ctx, async () => {
      await db.selectFrom('item').selectAll().where('name', '=', 'secret-a').execute();
      await assert.rejects(sql`insert into item values (${'secret-b'}) -- fail`.execute(db), { code: '23505' });
    });
    assert.deepEqual(events(lens).map((e) => [e.source, e.engine, e.error?.category ?? null, e.request?.id === ctx.id]), [
      ['kysely', 'postgres', null, true],
      ['kysely', 'postgres', 'constraint', true],
    ]);

    const shared = lensFor();
    instrumentPg(pool, shared);
    const sharedSo = instrumentKysely(shared, { engine: 'postgresql' });
    const sharedDb = new Kysely<DB>({ dialect: sharedSo.dialect(new PostgresDialect({ pool: pool as never })) });
    const sharedCtx = shared.beginRequest('GET', '/both');
    await shared.context.run(sharedCtx, async () => {
      await sharedDb.selectFrom('item').selectAll().execute();
      await sharedDb.transaction().execute(async (trx) => {
        await trx.selectFrom('item').select('id').execute();
      });
    });
    assert.deepEqual(events(shared).map((e) => [e.source, e.info.sql.split(' ')[0], e.request?.id === sharedCtx.id]), [
      ['pg', 'SELECT', true],
      ['pg', 'BEGIN', true],
      ['pg', 'SELECT', true],
      ['pg', 'COMMIT', true],
    ]);
    assert.deepEqual(sharedSo.stats(), { recorded: 0, failed: 0, handedOff: 4, streams: 0 });
    assert.equal(events(lens).length, 2, 'the first SQLOrbit records only its own Kysely instance');
    lens.close();
    shared.close();
    await db.destroy();
    await sharedDb.destroy();
  });
});

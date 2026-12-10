import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzleMysql } from 'drizzle-orm/mysql2';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleSqliteProxy } from 'drizzle-orm/sqlite-proxy';
import { withReplicas } from 'drizzle-orm/pg-core';
import { MYSQL_CLAIM, SQLOrbit, SQLOrbitConfigError, type QueryEvent } from '@sqlorbit/core';
import { drizzleInstrumentationStats, instrumentDrizzle } from '@sqlorbit/drizzle';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { instrumentPg, pgInstrumentationStats } from '@sqlorbit/pg';

const silent = { warn: () => undefined, error: () => undefined };
const lensFor = (env = 'test', options = {}) => new SQLOrbit({ ...options }, silent, { NODE_ENV: env });
const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();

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

/** A stand-in pg client: resolves every query after `ms` milliseconds; SQL containing "fail" rejects with SQLSTATE 23505. */
class FakePgClient {
  queries: unknown[][] = [];
  connect() {
    return Promise.resolve();
  }
  release() {}
  query(config: unknown, values?: unknown) {
    this.queries.push([config, values]);
    const text = typeof config === 'string' ? config : (config as { text: string }).text;
    return new Promise((resolve, reject) =>
      setTimeout(() => (/fail/.test(text) ? reject(Object.assign(new Error('duplicate key value violates unique constraint (secret-x)'), { code: '23505' })) : resolve({ rows: [], rowCount: 0, fields: [] })), 2),
    );
  }
}

/** A stand-in pg.Pool with the parts @sqlorbit/pg and Drizzle use: checkouts emit "acquire". */
class FakePgPool extends EventEmitter {
  totalCount = 0;
  connect(cb?: (err: unknown, client?: FakePgClient, done?: () => void) => void) {
    const client = new FakePgClient();
    this.totalCount++;
    this.emit('acquire', client);
    if (cb) {
      setImmediate(() => cb(undefined, client, () => undefined));
      return undefined;
    }
    return Promise.resolve(client);
  }
  async query(config: unknown, values?: unknown) {
    const client = (await this.connect()) as FakePgClient;
    return client.query(config, values);
  }
}

const ENTITY_KIND = Symbol.for('drizzle:entityKind');

describe('instrumentDrizzle: validation and unsupported drivers', () => {
  it('validates its arguments, and installs nothing when SQLOrbit is disabled', () => {
    const lens = lensFor();
    assert.throws(() => instrumentDrizzle(null as never, lens), SQLOrbitConfigError);
    const client = new Database(':memory:');
    const db = drizzleSqlite(client);
    assert.throws(() => instrumentDrizzle(db, lens, { engine: '' }), SQLOrbitConfigError);
    assert.throws(() => instrumentDrizzle(db, lens, { filter: 'x' as never }), SQLOrbitConfigError);

    const off = lensFor('production');
    const prepare = client.prepare;
    const pool = new FakePgPool();
    instrumentDrizzle(db, off)();
    instrumentDrizzle(drizzlePg(pool as never), off);
    instrumentDrizzle(drizzleMysql({ query: () => undefined } as never), off);
    assert.equal(client.prepare, prepare);
    assert.equal(Object.prototype.hasOwnProperty.call(client, 'prepare'), false);
    assert.equal(pool.listenerCount('acquire'), 0);
    assert.equal(off.claims.holder(MYSQL_CLAIM), undefined);
    assert.equal(drizzleInstrumentationStats(db, off), undefined);
    client.close();
  });

  it('refuses other Drizzle drivers, non-Drizzle objects and withReplicas() with an actionable error', () => {
    const lens = lensFor();
    const proxy = drizzleSqliteProxy(async () => ({ rows: [] }));
    assert.throws(() => instrumentDrizzle(proxy, lens), (e: Error) => e instanceof SQLOrbitConfigError && /SqliteRemoteDatabase/.test(e.message) && /node-postgres, drizzle-orm\/mysql2 and drizzle-orm\/better-sqlite3/.test(e.message));
    class PgliteDatabase {
      static [ENTITY_KIND] = 'PgliteDatabase';
      $client = {};
    }
    assert.throws(() => instrumentDrizzle(new PgliteDatabase(), lens), /PgliteDatabase/);
    assert.throws(() => instrumentDrizzle({ $client: new FakePgPool() }, lens), /this object is not supported/);
    const replicated = withReplicas(drizzlePg(new FakePgPool() as never), [drizzlePg(new FakePgPool() as never)]);
    assert.throws(() => instrumentDrizzle(replicated, lens), /withReplicas\(\); instrument db\.\$primary and each of db\.\$replicas/);
    // A Drizzle database whose client is not what its driver expects.
    assert.throws(() => instrumentDrizzle(drizzlePg.mock(), lens), /not a pg\.Pool or pg\.Client/);
    assert.throws(() => instrumentDrizzle(drizzleMysql.mock(), lens), /not a mysql2 pool or connection/);
    assert.throws(() => instrumentDrizzle(drizzleSqlite.mock(), lens), /not a better-sqlite3 Database/);
    assert.equal(lens.claims.holder(MYSQL_CLAIM), undefined);
  });
});

describe('instrumentDrizzle: node-postgres', () => {
  it("records Drizzle's statements through @sqlorbit/pg on the database's pool, with the caller's request and no values", async () => {
    const lens = lensFor();
    const pool = new FakePgPool();
    const db = drizzlePg(pool as never);
    const dispose = instrumentDrizzle(db, lens);
    assert.deepEqual(drizzleInstrumentationStats(db, lens), { driver: 'node-postgres', engine: 'postgres', recordedBy: '@sqlorbit/pg', attachedHere: true });
    assert.ok(pgInstrumentationStats(pool, lens));

    const ctx = lens.beginRequest('GET', '/items');
    // Drizzle's queries are lazy: they run where they are awaited.
    await lens.context.run(ctx, async () => await db.execute(sql`select * from items where name = ${'secret-a'}`));
    await assert.rejects(lens.context.run(ctx, async () => await db.execute(sql`insert into items values (${'secret-b'}) -- fail`)), (e: Error) => /Failed query|duplicate key/.test(e.message));
    await db.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
    });
    const recorded = events(lens);
    // Successful statements keep their normalized SQL; the rejected INSERT is recorded as failed with its SQL withheld.
    assert.deepEqual(
      recorded.map((e) => [e.source, e.engine, e.success, e.info.sql]),
      [
        ['pg', 'postgres', true, 'SELECT * FROM items WHERE name = ?'],
        ['pg', 'postgres', false, WITHHELD],
        ['pg', 'postgres', true, 'BEGIN'],
        ['pg', 'postgres', true, 'SELECT ?'],
        ['pg', 'postgres', true, 'COMMIT'],
      ],
    );
    for (const i of [0, 2, 3, 4]) assertNormalizedSuccess(recorded[i]!);
    assert.equal(recorded[0]!.request?.id, ctx.id);
    assertWithheldFailure(recorded[1], { dialect: 'postgres', statementType: 'INSERT', category: 'constraint' }, ctx.id);
    assert.equal(recorded[1]!.error?.category, 'constraint');
    assert.equal(recorded[1]!.error?.code, '23505');
    assert.deepEqual([ctx.queryCount, ctx.errorCount, lens.snapshot().summary.errorQueries], [2, 1, 1]);
    // Neither the values ('secret-a', 'secret-b') nor the driver's message ('secret-x') reach any channel.
    assert.doesNotMatch(everyChannel(lens), /secret/);
    assert.equal(recorded[2]!.request, undefined);

    dispose();
    assert.equal(pgInstrumentationStats(pool, lens), undefined);
    assert.equal(pool.listenerCount('acquire'), 0);
    assert.equal(drizzleInstrumentationStats(db, lens), undefined);
    await db.execute(sql`select 2`);
    assert.equal(events(lens).length, 5);
  });

  it('shares one pg instrumentation between Drizzle databases on the same pool, and leaves one the application attached', async () => {
    const lens = lensFor();
    const pool = new FakePgPool();
    const a = drizzlePg(pool as never);
    const b = drizzlePg(pool as never);
    const disposeA = instrumentDrizzle(a, lens);
    assert.equal(instrumentDrizzle(a, lens), disposeA, 'idempotent per (database, SQLOrbit)');
    const disposeB = instrumentDrizzle(b, lens);
    await a.execute(sql`select 1`);
    await b.execute(sql`select 2`);
    assert.equal(events(lens).length, 2, 'each statement once');
    disposeA();
    assert.ok(pgInstrumentationStats(pool, lens), 'still used by b');
    await b.execute(sql`select 3`);
    assert.equal(events(lens).length, 3);
    disposeB();
    assert.equal(pgInstrumentationStats(pool, lens), undefined);

    // Attached by the application first: Drizzle uses it and leaves it in place.
    const appDispose = instrumentPg(pool, lens);
    const dispose = instrumentDrizzle(a, lens);
    assert.equal(drizzleInstrumentationStats(a, lens)?.attachedHere, false);
    await a.execute(sql`select 4`);
    assert.equal(events(lens).length, 4);
    dispose();
    assert.ok(pgInstrumentationStats(pool, lens));
    appDispose();

    // Another SQLOrbit records independently.
    const other = lensFor();
    instrumentDrizzle(a, lens);
    instrumentDrizzle(a, other);
    await a.execute(sql`select 5`);
    assert.equal(events(lens).length, 5);
    assert.equal(events(other).length, 1);
    lens.close();
    other.close();
    assert.equal(pool.listenerCount('acquire'), 0);
  });
});

describe('instrumentDrizzle: mysql2', () => {
  it('attaches @sqlorbit/mysql2 once per SQLOrbit and releases it with the last Drizzle database', () => {
    const lens = lensFor();
    const a = drizzleMysql({ query: () => undefined } as never);
    const b = drizzleMysql({ query: () => undefined, promise: () => ({ query: () => undefined }) } as never);
    const disposeA = instrumentDrizzle(a, lens, { engine: 'mariadb' });
    instrumentDrizzle(b, lens);
    assert.deepEqual(drizzleInstrumentationStats(a, lens), { driver: 'mysql2', engine: 'mariadb', recordedBy: '@sqlorbit/mysql2', attachedHere: true });
    assert.equal(lens.claims.holder(MYSQL_CLAIM), '@sqlorbit/mysql2');
    disposeA();
    assert.equal(lens.claims.holder(MYSQL_CLAIM), '@sqlorbit/mysql2');
    lens.close();
    assert.equal(lens.claims.holder(MYSQL_CLAIM), undefined);
  });

  it("uses the application's own @sqlorbit/mysql2 and refuses to run next to an adapter that records the same queries", () => {
    const lens = lensFor();
    const db = drizzleMysql({ query: () => undefined } as never);
    const appDispose = instrumentMysql2(lens);
    instrumentDrizzle(db, lens)();
    assert.equal(lens.claims.holder(MYSQL_CLAIM), '@sqlorbit/mysql2', 'left to the application');
    appDispose();

    const other = lensFor();
    other.claims.claim(MYSQL_CLAIM, '@sqlorbit/mikro-orm');
    assert.throws(
      () => instrumentDrizzle(db, other),
      (e: Error) => e instanceof SQLOrbitConfigError && /instrumentDrizzle\(\) \(mysql2 driver/.test(e.message) && /@sqlorbit\/mikro-orm already records/.test(e.message),
    );
    assert.equal(drizzleInstrumentationStats(db, other), undefined);
    // Nothing is left half-attached: a later attempt fails the same way instead of claiming success.
    assert.throws(() => instrumentDrizzle(db, other), SQLOrbitConfigError);
    lens.close();
    other.close();
  });
});

describe('instrumentDrizzle: better-sqlite3', () => {
  const setup = (lens = lensFor()) => {
    const client = new Database(':memory:');
    client.exec("create table items (id integer primary key, name text not null unique); insert into items values (1, 'secret-a'), (2, 'b')");
    return { client, lens, db: drizzleSqlite(client) };
  };

  it('times run/get/all on statements prepared through the Database, keeping results, errors and the statement API', async () => {
    const { client, lens, db } = setup();
    const dispose = instrumentDrizzle(db, lens);
    assert.equal(Object.prototype.hasOwnProperty.call(client, 'prepare'), true);
    const ctx = lens.beginRequest('GET', '/items');

    const rows = await lens.context.run(ctx, async () => db.all(sql`select id, name from items where name = ${'secret-a'}`));
    assert.deepEqual(rows, [{ id: 1, name: 'secret-a' }]);
    const stmt = client.prepare('select name from items where id = ?');
    assert.ok(stmt instanceof Object.getPrototypeOf(client.prepare.call(client, 'select 1')).constructor);
    assert.equal(stmt.source, 'select name from items where id = ?');
    assert.equal(stmt.reader, true);
    assert.equal(stmt.pluck().get(2), 'b', 'pluck() keeps the proxy');
    assert.deepEqual(stmt.raw().all(1), [['secret-a']]);
    assert.equal(stmt.raw, stmt.raw, 'stable method identity');
    assert.deepEqual([...stmt.raw(false).iterate(1)], [{ name: 'secret-a' }]);
    const insert = client.prepare('insert into items (id, name) values (?, ?)');
    const failure = (() => {
      try {
        insert.run(3, 'secret-a');
      } catch (e) {
        return e as Error & { code?: string };
      }
      return undefined;
    })();
    assert.equal(failure?.code, 'SQLITE_CONSTRAINT_UNIQUE');
    assert.throws(() => client.prepare("selec 'secret-c'"), { code: 'SQLITE_ERROR' });

    const recorded = events(lens);
    // Successful statements keep their normalized SQL; the rejected INSERT and the statement SQLite could not prepare
    // are recorded as failed with their SQL withheld.
    assert.deepEqual(
      recorded.map((e) => [e.source, e.engine, e.success, e.info.sql]),
      [
        ['better-sqlite3', 'sqlite', true, 'SELECT id, name FROM items WHERE name = ?'],
        ['better-sqlite3', 'sqlite', true, 'SELECT name FROM items WHERE id = ?'],
        ['better-sqlite3', 'sqlite', true, 'SELECT name FROM items WHERE id = ?'],
        ['better-sqlite3', 'sqlite', false, WITHHELD],
        ['better-sqlite3', 'sqlite', false, WITHHELD],
      ],
    );
    for (const i of [0, 1, 2]) assertNormalizedSuccess(recorded[i]!);
    assert.equal(recorded[0]!.request?.id, ctx.id);
    assert.ok(recorded.every((e) => e.durationMs >= 0 && e.durationMs < 1000));
    // Statements prepared and run outside lens.context.run() belong to no request.
    assertWithheldFailure(recorded[3], { dialect: 'sqlite', statementType: 'INSERT', category: 'constraint' }, undefined);
    assertWithheldFailure(recorded[4], { dialect: 'sqlite', statementType: 'OTHER', category: 'unknown' }, undefined);
    assert.notEqual(recorded[3]!.info.fingerprint, recorded[4]!.info.fingerprint, 'different failure groups');
    assert.deepEqual([recorded[3]!.error?.category, recorded[3]!.error?.code], ['constraint', 'SQLITE_CONSTRAINT_UNIQUE']);
    assert.deepEqual([recorded[4]!.error?.category, recorded[4]!.error?.code], ['unknown', 'SQLITE_ERROR']);
    assert.equal(recorded[3]!.paramCount, 2);
    assert.deepEqual([ctx.queryCount, ctx.errorCount, lens.snapshot().summary.errorQueries], [1, 0, 2]);
    // Neither the bound value ('secret-a') nor the literal of the unpreparable statement ('secret-c') reaches any channel.
    assert.doesNotMatch(everyChannel(lens), /secret/);
    assert.deepEqual(drizzleInstrumentationStats(db, lens)?.sqlite, { recorded: 5, failed: 2, iteratorsSkipped: 1 });

    dispose();
    assert.equal(Object.prototype.hasOwnProperty.call(client, 'prepare'), false, 'prepare restored');
    stmt.get(1);
    client.prepare('select 1').get();
    assert.equal(events(lens).length, 5, 'nothing recorded after dispose');
    // Re-attached: statements prepared during the earlier attachment record again.
    instrumentDrizzle(db, lens);
    stmt.get(1);
    assert.equal(events(lens).length, 6);
    lens.close();
    client.close();
  });

  it('does not record statements prepared before instrumentation, shares the Database between databases and SQLOrbit instances', () => {
    const { client, lens, db } = setup();
    const early = client.prepare('select count(*) from items');
    const second = drizzleSqlite(client);
    const other = lensFor();
    instrumentDrizzle(db, lens);
    instrumentDrizzle(second, lens);
    instrumentDrizzle(db, other);
    early.get();
    db.get(sql`select 1`);
    second.get(sql`select 2`);
    assert.equal(events(lens).length, 2, 'once per SQLOrbit, not per Drizzle database');
    assert.equal(events(other).length, 2);
    lens.close();
    db.get(sql`select 3`);
    assert.equal(events(other).length, 3);
    assert.equal(Object.prototype.hasOwnProperty.call(client, 'prepare'), true, 'still in use by the other SQLOrbit');
    other.close();
    assert.equal(Object.prototype.hasOwnProperty.call(client, 'prepare'), false);
    client.close();
  });

  it('leaves a prepare() replaced after SQLOrbit in place, and a failing record() changes nothing', () => {
    const { client, lens, db } = setup();
    const dispose = instrumentDrizzle(db, lens);
    (lens as { record: unknown }).record = () => {
      throw new Error('broken build');
    };
    assert.deepEqual(db.all(sql`select id from items order by id`), [{ id: 1 }, { id: 2 }]);
    assert.throws(() => client.prepare('selec 1'), { code: 'SQLITE_ERROR' });
    const ours = client.prepare;
    const theirs = function (this: unknown, ...args: unknown[]) {
      return (ours as (...a: unknown[]) => unknown).apply(this, args);
    };
    (client as { prepare: unknown }).prepare = theirs;
    dispose();
    assert.equal(client.prepare, theirs);
    assert.deepEqual(db.all(sql`select id from items where id = 2`), [{ id: 2 }]);
    client.close();
  });
});

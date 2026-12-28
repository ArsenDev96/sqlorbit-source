import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { getHeapSnapshot } from 'node:v8';
import { knex, type Knex } from 'knex';
import { SQLOrbit, SQLOrbitConfigError, type QueryEvent } from '@sqlorbit/core';
import { instrumentKnex, knexInstrumentationStats, MAX_IN_FLIGHT } from '@sqlorbit/knex';

const silent = { warn: () => undefined, error: () => undefined };
const lensFor = (env = 'test', options = {}) => new SQLOrbit({ ...options }, silent, { NODE_ENV: env });

/**
 * A stand-in driver behind Knex's real query path (runner, tarn pool, transactions, events).
 * SQL decides the outcome: "fail" rejects, "sleep N" takes N ms (default 5 ms).
 */
const BaseClient = (knex as any).Client as new (config: Knex.Config) => any;
let connections = 0;
class FakeClient extends BaseClient {
  /** Lets a test act as a driver adapter that takes the hand-off offer. */
  onDriverQuery: ((obj: { sql: string; bindings: unknown }) => void) | undefined;
  constructor(config: Knex.Config) {
    super({ ...config, connection: {} });
  }
  _driver() {
    return {};
  }
  acquireRawConnection() {
    return Promise.resolve({ id: ++connections });
  }
  destroyRawConnection() {
    return Promise.resolve();
  }
  validateConnection() {
    return true;
  }
  _query(connection: { id: number }, obj: { sql: string; bindings: unknown; response?: unknown }) {
    this.onDriverQuery?.(obj);
    const ms = Number(/sleep (\d+)/.exec(obj.sql)?.[1] ?? 5);
    return new Promise((resolve, reject) =>
      setTimeout(() => {
        if (/fail/.test(obj.sql)) reject(Object.assign(new Error('driver says no'), { code: 'EFAKE' }));
        else {
          obj.response = [{ sql: obj.sql, bindings: obj.bindings, conn: connection.id }];
          resolve(obj);
        }
      }, ms),
    );
  }
  processResponse(obj: { response: unknown }) {
    return obj.response;
  }
}
Object.assign(FakeClient.prototype, { dialect: 'postgresql', driverName: 'pg' });

function makeKnex(max = 2): Knex & { client: FakeClient } {
  return knex({ client: FakeClient as unknown as typeof Knex.Client, pool: { min: 0, max } }) as Knex & { client: FakeClient };
}

const events = (lens: SQLOrbit): QueryEvent[] => lens.store.getEvents();

describe('@sqlorbit/knex: setup', () => {
  it('rejects objects that are not Knex instances, and invalid options', () => {
    const lens = lensFor();
    assert.throws(() => instrumentKnex({} as never, lens), SQLOrbitConfigError);
    assert.throws(() => instrumentKnex((() => undefined) as never, lens), SQLOrbitConfigError);
    const db = makeKnex();
    assert.throws(() => instrumentKnex(db, lens, { engine: '' }), SQLOrbitConfigError);
    void db.destroy();
  });

  it('installs nothing when SQLOrbit is disabled', async () => {
    const db = makeKnex();
    const before = db.listenerCount('query');
    const lens = lensFor('production');
    instrumentKnex(db, lens);
    assert.equal(db.listenerCount('query'), before);
    await db.raw('select 1');
    assert.equal(lens.store.getEvents().length, 0);
    await db.destroy();
  });

  it('opens no connection when instrumenting', async () => {
    const db = makeKnex();
    const lens = lensFor();
    const created = connections;
    instrumentKnex(db, lens);
    await delay(10);
    assert.equal(connections, created);
    lens.close();
    await db.destroy();
  });
});

describe('@sqlorbit/knex: recording', () => {
  it('records builder and raw queries with unchanged results, in promise and callback form', async () => {
    const plain = makeKnex();
    const db = makeKnex();
    const lens = lensFor();
    instrumentKnex(db, lens);
    const strip = (rows: Array<{ conn: number }>) => rows.map(({ conn: _c, ...rest }) => rest);
    assert.deepEqual(strip(await db('items').where({ id: 7 }).select('name')), strip(await plain('items').where({ id: 7 }).select('name')));
    assert.deepEqual(strip(await db.raw('select ? as x', [1])), strip(await plain.raw('select ? as x', [1])));
    const viaCallback = await new Promise((resolve, reject) => db('items').insert({ name: 'n' }).asCallback((err: unknown, rows: unknown) => (err ? reject(err) : resolve(rows))));
    assert.ok(Array.isArray(viaCallback));
    const recorded = events(lens);
    assert.equal(recorded.length, 3);
    assert.deepEqual(
      recorded.map((e) => [e.source, e.engine, e.info.statementType, e.success, e.paramCount]),
      [
        ['knex', 'postgres', 'SELECT', true, 1],
        ['knex', 'postgres', 'SELECT', true, 1],
        ['knex', 'postgres', 'INSERT', true, 1],
      ],
    );
    assert.ok(recorded.every((e) => e.durationMs >= 3), 'duration covers the driver call');
    assert.deepEqual(knexInstrumentationStats(db, lens), { recorded: 3, handedOff: 0, untracked: 0, abandoned: 0 });
    lens.close();
    await Promise.all([db.destroy(), plain.destroy()]);
  });

  it('records failures; the application receives the same error; no driver text or values are stored', async () => {
    const db = makeKnex();
    const lens = lensFor();
    instrumentKnex(db, lens);
    const err = await db.raw('select fail where secret = ?', ['hunter2']).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(err instanceof Error);
    assert.equal((err as Error & { code?: string }).code, 'EFAKE');
    assert.match(err.message, /'hunter2' - driver says no$/, 'Knex adds the bound SQL to the message; SQLOrbit leaves it alone');
    const callbackErr = await new Promise((resolve) => db.raw('fail ?', [1]).asCallback((e: unknown) => resolve(e)));
    assert.equal((callbackErr as { code?: string }).code, 'EFAKE');
    const [ev] = events(lens);
    assert.equal(ev?.success, false);
    // EFAKE is no known error code: it is classified, then left out (only reviewed codes are kept).
    assert.equal(ev?.error?.code, undefined);
    assert.equal(ev?.info.sql, '/* failed statements: SQL withheld */');
    const stored = JSON.stringify(lens.snapshot()) + JSON.stringify(events(lens));
    assert.ok(!stored.includes('hunter2'));
    assert.ok(!stored.includes('driver says no'));
    lens.close();
    await db.destroy();
  });

  it('records queries inside transactions (commit and rollback); Knex transaction statements are counted, not recorded', async () => {
    const db = makeKnex();
    const lens = lensFor();
    instrumentKnex(db, lens);
    const committed = await db.transaction(async (trx) => {
      await trx('a').insert({ x: 1 });
      return trx('a').select('*');
    });
    assert.equal(Array.isArray(committed), true);
    const rolledBack = await db
      .transaction(async (trx) => {
        await trx('a').insert({ x: 2 });
        throw new Error('application rollback');
      })
      .catch((e: Error) => e.message);
    assert.equal(rolledBack, 'application rollback');
    const trx = await db.transaction();
    await trx('a').update({ x: 3 });
    await trx.rollback();
    const nested = await db.transaction(async (outer) => outer.transaction(async (inner) => inner('a').select('x')));
    assert.ok(Array.isArray(nested));
    assert.deepEqual(
      events(lens).map((e) => e.info.statementType),
      ['INSERT', 'SELECT', 'INSERT', 'UPDATE', 'SELECT'],
    );
    const stats = knexInstrumentationStats(db, lens)!;
    assert.equal(stats.recorded, 5);
    assert.ok(stats.untracked >= 8, `BEGIN/COMMIT/ROLLBACK/SAVEPOINT counted (${stats.untracked})`);
    lens.close();
    await db.destroy();
  });

  it('attributes each query to its request with 30 concurrent requests on a 2-connection pool', async () => {
    const db = makeKnex(2);
    const lens = lensFor();
    instrumentKnex(db, lens);
    const run = async (i: number) => {
      const ctx = lens.beginRequest('GET', `/r/${i}`);
      await lens.context.run(ctx, async () => {
        await delay(Math.random() * 5);
        await db.raw(`select ${i} as r${i}`);
        await db.transaction(async (trx) => trx.raw(`select ${i} as t${i}`));
      });
      lens.endRequest(ctx, 200, '/r/:i');
      return ctx;
    };
    const contexts = await Promise.all(Array.from({ length: 30 }, (_, i) => run(i)));
    for (const [i, ctx] of contexts.entries()) {
      const mine = events(lens).filter((e) => e.request === ctx);
      assert.equal(mine.length, 2, `request ${i}`);
      assert.ok(mine.every((e) => e.info.sql.includes(`r${i}`) || e.info.sql.includes(`t${i}`)), `request ${i} got another request's query`);
    }
    lens.close();
    await db.destroy();
  });

  it('measures from Knex query dispatch: time waiting for a pooled connection is excluded', async () => {
    const db = makeKnex(1);
    const lens = lensFor();
    instrumentKnex(db, lens);
    await Promise.all([db.raw('select sleep 120'), db.raw('select 1 as waited')]);
    const quick = events(lens).find((e) => e.info.sql.includes('waited'));
    assert.ok(quick && quick.durationMs < 60, `waited ~120 ms for the connection, recorded ${quick?.durationMs} ms`);
    lens.close();
    await db.destroy();
  });

  it('detects repeated queries and slow queries per request', async () => {
    const db = makeKnex();
    const lens = lensFor('test', { slowQueryThresholdMs: 50 });
    instrumentKnex(db, lens);
    const ctx = lens.beginRequest('GET', '/orders');
    await lens.context.run(ctx, async () => {
      for (let i = 1; i <= 8; i++) await db('order_line').where({ order_id: i }).select('*');
      await db.raw('select sleep 70');
    });
    lens.endRequest(ctx, 200, '/orders');
    const snap = lens.snapshot();
    assert.ok(snap.warnings.some((w) => w.kind === 'possible-n-plus-one' && w.endpoint === 'GET /orders'));
    assert.equal(snap.summary.slowQueries, 1);
    lens.close();
    await db.destroy();
  });
});

describe('@sqlorbit/knex: listeners, lifecycle and isolation', () => {
  it("keeps the application's own listeners, before and after dispose", async () => {
    const db = makeKnex();
    const lens = lensFor();
    const seen: string[] = [];
    db.on('query', () => seen.push('app-before'));
    const dispose = instrumentKnex(db, lens);
    db.on('query', () => seen.push('app-after'));
    await db.raw('select 1');
    assert.deepEqual(seen, ['app-before', 'app-after']);
    dispose();
    await db.raw('select 2');
    assert.deepEqual(seen, ['app-before', 'app-after', 'app-before', 'app-after']);
    assert.equal(db.listenerCount('query'), 2);
    assert.equal(db.listenerCount('query-response'), 0);
    assert.equal(db.listenerCount('query-error'), 0);
    assert.equal(events(lens).length, 1);
    await db.destroy();
  });

  it('is idempotent per (Knex, SQLOrbit); separate instances each record; close() removes the listeners', async () => {
    const db = makeKnex();
    const a = lensFor();
    const b = lensFor();
    const disposeA = instrumentKnex(db, a);
    assert.equal(instrumentKnex(db, a), disposeA);
    instrumentKnex(db, b);
    assert.equal(db.listenerCount('query'), 2);
    await db.raw('select 1');
    assert.equal(events(a).length, 1);
    assert.equal(events(b).length, 1);
    a.close();
    b.close();
    assert.equal(db.listenerCount('query'), 0);
    assert.equal(knexInstrumentationStats(db, a), undefined);
    await db.raw('select 2');
    assert.equal(events(a).length, 1);
    await db.destroy();
  });

  it('records each query once on an instance cloned with withUserParams()', async () => {
    const db = makeKnex();
    const lens = lensFor();
    instrumentKnex(db, lens);
    const clone = db.withUserParams({ tenant: 1 });
    await clone.raw('select 1');
    await db.raw('select 2');
    assert.equal(events(lens).length, 2);
    lens.close();
    await db.destroy();
  });

  it('leaves results and errors unchanged when SQLOrbit itself fails', async () => {
    const db = makeKnex();
    const lens = lensFor();
    instrumentKnex(db, lens);
    const failures = {
      record: () => {
        throw new Error('injected');
      },
      current: () => {
        throw new Error('injected');
      },
      offer: () => {
        throw new Error('injected');
      },
    };
    (lens as { record: unknown }).record = failures.record;
    (lens.context as { current: unknown }).current = failures.current;
    (lens.handoff as { offer: unknown }).offer = failures.offer;
    const rows = await db.raw('select ? as x', [5]);
    assert.deepEqual((rows as Array<{ bindings: unknown }>)[0]?.bindings, [5]);
    const err = await db.raw('fail').catch((e: { code?: string }) => e.code);
    assert.equal(err, 'EFAKE');
    const inTrx = await db.transaction(async (trx) => trx.raw('select 1'));
    assert.ok(Array.isArray(inTrx));
    lens.close();
    await db.destroy();
  });

  it(`keeps at most ${MAX_IN_FLIGHT} queries waiting for completion`, async () => {
    const db = makeKnex();
    const lens = lensFor();
    instrumentKnex(db, lens);
    // `query` events whose completion never arrives (as for streams), emitted the way Knex does.
    for (let i = 0; i < MAX_IN_FLIGHT + 500; i++) db.emit('query', { __knexQueryUid: `orphan-${i}`, sql: 'select 1', bindings: [] });
    assert.equal(knexInstrumentationStats(db, lens)?.abandoned, 500);
    await db.raw('select 2');
    assert.equal(events(lens).length, 1, 'still records');
    lens.close();
    await db.destroy();
  });
});

describe('@sqlorbit/knex: hand-off to a driver adapter', () => {
  it('skips a query a driver adapter took over, and records the ones it did not', async () => {
    const db = makeKnex();
    const lens = lensFor();
    instrumentKnex(db, lens);
    const takenSql: string[] = [];
    // Acts like @sqlorbit/pg or @sqlorbit/mysql2 on the same connection: takes queries whose SQL says so.
    db.client.onDriverQuery = (obj: { sql: string; bindings: unknown }) => {
      if (obj.sql.includes('driver')) takenSql.push(lens.handoff.take(obj.bindings)?.sql ?? 'none');
    };
    await db.raw('select ? as driver', [1]);
    await db.raw('select ? as knex', [2]);
    assert.deepEqual(takenSql, ['select ? as driver']);
    assert.deepEqual(
      events(lens).map((e) => e.info.sql),
      ['SELECT ? AS knex'],
    );
    assert.deepEqual(knexInstrumentationStats(db, lens), { recorded: 1, handedOff: 1, untracked: 0, abandoned: 0 });
    lens.close();
    await db.destroy();
  });
});

/**
 * Production readiness milestone M2 (PRD-02, PRD-09): Knex's entries for queries in flight count toward the SQLOrbit-wide
 * maxPendingQueries, and an entry keeps the hand-off offer (with the SQL text) only until it has expired. Synthetic SQL only.
 */
describe('@sqlorbit/knex: M2 pending bound and minimal entries', () => {
  it('entries count toward maxPendingQueries; a released one is counted and not recorded, the others keep their requests', async () => {
    const db = makeKnex();
    const lens = lensFor('test', { maxPendingQueries: 2 });
    instrumentKnex(db, lens);
    for (let i = 0; i < 5; i++) db.emit('query', { __knexQueryUid: `stuck-${i}`, sql: 'select 1', bindings: [] });
    assert.deepEqual([lens.pending.size, lens.store.counters.pendingEvicted], [2, 3]);
    db.emit('query-response', [], { __knexQueryUid: 'stuck-0', sql: 'select 1', bindings: [] });
    assert.equal(events(lens).length, 0, 'a released entry is not recorded, as beyond MAX_IN_FLIGHT');
    db.emit('query-response', [], { __knexQueryUid: 'stuck-4', sql: 'select 1', bindings: [] });
    assert.equal(events(lens).length, 1);
    assert.equal(lens.pending.size, 1, 'a completion releases its entry');
    const request = lens.beginRequest('GET', '/k');
    await lens.context.run(request, async () => {
      await db.raw('select 2');
    });
    assert.equal(events(lens).at(-1)?.request?.id, request.id);
    lens.close();
    assert.equal(lens.pending.size, 0, 'close releases every entry');
    await db.destroy();
  });

  it('dispose releases its entries from the bound; another instrumentation keeps its own', async () => {
    const a = makeKnex();
    const b = makeKnex();
    const lens = lensFor();
    const disposeA = instrumentKnex(a, lens);
    instrumentKnex(b, lens);
    for (let i = 0; i < 3; i++) a.emit('query', { __knexQueryUid: `a-${i}`, sql: 'select 1', bindings: [] });
    b.emit('query', { __knexQueryUid: 'b-0', sql: 'select 1', bindings: [] });
    assert.equal(lens.pending.size, 4);
    disposeA();
    assert.equal(lens.pending.size, 1);
    lens.close();
    await Promise.all([a.destroy(), b.destroy()]);
  });

  it('a query whose completion never arrives keeps no SQL text once its offer expired (before M2 the entry held it)', async () => {
    const db = makeKnex();
    const lens = lensFor();
    instrumentKnex(db, lens);
    const flat = (s: string): string => Buffer.from(s, 'utf8').toString('utf8');
    const reverse = (s: string): string => [...s].reverse().join('');
    const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const reversed = { sql: flat(reverse(`ZQm2knex${tag}`)), control: flat(reverse(`ZQm2kctl${tag}`)) };
    const control: string[] = [];
    ((): void => {
      db.emit('query', { __knexQueryUid: `stuck-${tag}`, sql: flat(`select * from t where note = '${reverse(reversed.sql)}'`), bindings: [] });
      control.push(flat(reverse(reversed.control)));
    })();
    await new Promise((resolve) => setImmediate(resolve));
    const chunks: Buffer[] = [];
    for await (const chunk of getHeapSnapshot()) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    assert.ok(text.includes(reverse(reversed.control)), 'control: a marker that is still referenced is found');
    assert.equal(text.includes(reverse(reversed.sql)), false);
    assert.equal(control.length, 1);
    lens.close();
    await db.destroy();
  });

  it('a driver adapter that takes the offer still makes Knex skip the query (the offer is read before it is dropped)', async () => {
    const db = makeKnex();
    const lens = lensFor();
    instrumentKnex(db, lens);
    db.client.onDriverQuery = (obj: { sql: string; bindings: unknown }) => {
      if (obj.sql.includes('taken')) lens.handoff.take(obj.bindings, obj.sql);
    };
    await db.raw('select ? as taken', [1]);
    await db.raw('select ? as kept', [1]);
    assert.deepEqual(events(lens).map((e) => e.info.sql.includes('kept')), [true]);
    assert.equal(knexInstrumentationStats(db, lens)?.handedOff, 1);
    assert.equal(lens.pending.size, 0);
    lens.close();
    await db.destroy();
  });
});

/**
 * Production readiness milestone M3 (PRD-03, PRD-04): early sampling keeps no entry for a query of a sampled-out request
 * (alwaysCaptureSlowAndFailed off), an entry older than maxPendingAgeMs is released and its late completion is not
 * recorded, and results and errors are unchanged while collection is suspended. Synthetic SQL only.
 */
describe('@sqlorbit/knex: M3 early sampling, pending age and suspension', () => {
  it('a sampled-out request keeps no entry while its queries run; results unchanged; each counted once', async () => {
    const db = makeKnex();
    const lens = lensFor('test', { sampleRate: 0, alwaysCaptureSlowAndFailed: false, overload: { enabled: false } });
    instrumentKnex(db, lens);
    const request = lens.beginRequest('GET', '/out');
    const rows = await lens.context.run(request, async () => {
      const running = db.raw('select ? as v, sleep 30', [1]);
      await delay(10);
      assert.equal(lens.pending.size, 0, 'no entry while the query runs');
      return running;
    });
    assert.deepEqual((rows as Array<{ bindings: unknown }>)[0]?.bindings, [1]);
    assert.deepEqual([events(lens).length, lens.store.counters.sampledOut, lens.pending.size], [0, 1, 0]);
    lens.close();
    await db.destroy();
  });

  it('an entry older than maxPendingAgeMs is released and counted; its late completion is not recorded; other requests are unaffected', async () => {
    const db = makeKnex();
    const lens = lensFor('test', { maxPendingAgeMs: 1000, overload: { enabled: false } });
    instrumentKnex(db, lens);
    const x = lens.beginRequest('GET', '/x');
    lens.context.run(x, () => db.emit('query', { __knexQueryUid: 'old-m3', sql: 'select 1', bindings: [] }));
    lens.pending.expire(Date.now() + 1001);
    assert.deepEqual([lens.pending.size, lens.store.counters.pendingExpired], [0, 1]);
    db.emit('query-response', [], { __knexQueryUid: 'old-m3', sql: 'select 1', bindings: [] });
    assert.equal(events(lens).length, 0);
    const y = lens.beginRequest('GET', '/y');
    await lens.context.run(y, async () => {
      await db.raw('select 2');
    });
    assert.deepEqual(events(lens).map((e) => e.request?.id), [y.id]);
    lens.close();
    await db.destroy();
  });

  it('while collection is suspended, results and errors reach the application unchanged and nothing is kept', async () => {
    const db = makeKnex();
    const lens = lensFor('test', { overload: { enabled: false } });
    instrumentKnex(db, lens);
    for (let i = 0; i < 3; i++) lens.overload.check({ eventLoopDelayMs: 1e6, heapUsedRatio: 0, queriesPerSecond: 0 }, Date.now() + i);
    const rows = (await db.raw('select ? as v', [7])) as Array<{ bindings: unknown }>;
    assert.deepEqual(rows[0]?.bindings, [7]);
    await assert.rejects(db.raw('select fail'), (err: Error & { code?: string }) => err.message.includes('driver says no') && err.code === 'EFAKE');
    assert.deepEqual([events(lens).length, lens.store.counters.droppedWhileSuspended, lens.pending.size], [0, 2, 0]);
    lens.close();
    await db.destroy();
  });
});

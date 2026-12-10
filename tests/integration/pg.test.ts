import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentPg, pgInstrumentationStats } from '@sqlorbit/pg';
import { PG_SKIP_REASON, silentLogger, testPg } from '../support/db';

const db = testPg();
const config = db ? { host: db.host, port: db.port, user: db.user, password: db.password, database: db.database } : {};
const newLens = (options = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });

/** Runs `fn` in a request scope of `lens` and finishes the request afterwards. */
async function inRequest<T>(lens: SQLOrbit, path: string, fn: () => Promise<T>): Promise<T> {
  const ctx = lens.beginRequest('GET', path);
  try {
    return await lens.context.run(ctx, fn);
  } finally {
    lens.endRequest(ctx, 200, '/x/:id');
  }
}

describe('@sqlorbit/pg against PostgreSQL', { skip: db ? false : PG_SKIP_REASON }, () => {
  let admin: pg.Client;
  before(async () => {
    admin = new pg.Client(config);
    await admin.connect();
    await admin.query('DROP TABLE IF EXISTS so_item');
    await admin.query('CREATE TABLE so_item (id integer PRIMARY KEY, name text NOT NULL UNIQUE, secret text)');
    await admin.query("INSERT INTO so_item SELECT g, 'item-' || g, 'hunter2-' || g FROM generate_series(1, 50) g");
  });
  after(async () => {
    await admin.query('DROP TABLE IF EXISTS so_item');
    await admin.end();
  });

  it('records promise, callback and config-object queries on a client without changing results', async () => {
    const lens = newLens();
    const client = new pg.Client(config);
    await client.connect();
    try {
      const plain = await client.query('SELECT id, name FROM so_item WHERE id = $1', [3]);
      instrumentPg(client, lens);
      const viaPromise = await client.query('SELECT id, name FROM so_item WHERE id = $1', [3]);
      assert.deepEqual(viaPromise.rows, plain.rows);
      assert.equal(viaPromise.rowCount, plain.rowCount);
      const viaCallback = await new Promise<pg.QueryResult>((resolve, reject) => client.query('SELECT id FROM so_item WHERE id = $1', [4], (err, res) => (err ? reject(err) : resolve(res))));
      assert.deepEqual(viaCallback.rows, [{ id: 4 }]);
      const noValuesCallback = await new Promise<pg.QueryResult>((resolve, reject) => client.query('SELECT 1 AS one', (err: Error | null, res: pg.QueryResult) => (err ? reject(err) : resolve(res))));
      assert.deepEqual(noValuesCallback.rows, [{ one: 1 }]);
      const named = await client.query({ name: 'so-by-id', text: 'SELECT name FROM so_item WHERE id = $1', values: [5] });
      assert.deepEqual(named.rows, [{ name: 'item-5' }]);
      const arrays = await client.query({ text: 'SELECT id, name FROM so_item WHERE id = $1', values: [6], rowMode: 'array' });
      assert.deepEqual(arrays.rows, [[6, 'item-6']]);
      const configCallback = await new Promise<pg.QueryResult>((resolve, reject) =>
        client.query({ text: 'SELECT $1::int AS v', values: [9], callback: (err: Error | undefined, res: pg.QueryResult) => (err ? reject(err) : resolve(res)) } as unknown as pg.QueryConfig),
      );
      assert.deepEqual(configCallback.rows, [{ v: 9 }]);

      const events = lens.store.getEvents();
      assert.equal(events.length, 6);
      assert.ok(events.every((e) => e.success && e.engine === 'postgres' && e.source === 'pg' && e.request === undefined));
      assert.deepEqual(events.map((e) => e.info.sql), [
        'SELECT id, name FROM so_item WHERE id = ?',
        'SELECT id FROM so_item WHERE id = ?',
        'SELECT ? AS one',
        'SELECT name FROM so_item WHERE id = ?',
        'SELECT id, name FROM so_item WHERE id = ?',
        'SELECT ?::int AS v',
      ]);
      assert.ok(events.every((e) => e.durationMs > 0));
    } finally {
      await client.end();
    }
  });

  it('propagates driver errors unchanged and records only classified metadata', async () => {
    const lens = newLens();
    const client = new pg.Client(config);
    await client.connect();
    instrumentPg(client, lens);
    try {
      const dup = await client.query("INSERT INTO so_item (id, name, secret) VALUES (1000, 'item-1', 'secret-value-123')").catch((e: unknown) => e);
      assert.ok(dup instanceof pg.DatabaseError);
      assert.equal((dup as pg.DatabaseError).code, '23505');
      assert.match((dup as Error).message, /duplicate key/);
      const syntax = await new Promise<unknown>((resolve) => client.query('SELEC 1', (err) => resolve(err)));
      assert.equal((syntax as pg.DatabaseError).code, '42601');
      const [a, b] = lens.store.getEvents();
      assert.equal(a?.success, false);
      // pg reports the SQLSTATE as `code`.
      assert.deepEqual([a?.error?.code, a?.error?.category], ['23505', 'constraint']);
      assert.deepEqual([b?.error?.code, b?.error?.category], ['42601', 'syntax']);
      const json = JSON.stringify(lens.snapshot()) + JSON.stringify(lens.store.getEvents().map((e) => lens.fingerprint(e.info.fingerprint)));
      for (const secret of ['secret-value-123', "'item-1'", (dup as Error).message, (syntax as Error).message]) assert.ok(!json.includes(secret), secret);
    } finally {
      await client.end();
    }
  });

  it('passes submittable queries (streams, cursors, pg.Query objects) through untouched and unrecorded', async () => {
    const lens = newLens();
    const client = new pg.Client(config);
    await client.connect();
    instrumentPg(client, lens);
    try {
      const q = new pg.Query('SELECT id FROM so_item WHERE id <= $1 ORDER BY id', [3]);
      const returned = client.query(q);
      assert.equal(returned, q, 'the same object is returned');
      const rows: unknown[] = [];
      await new Promise<void>((resolve, reject) => {
        q.on('row', (row: unknown) => rows.push(row));
        q.on('end', () => resolve());
        q.on('error', reject);
      });
      assert.deepEqual(rows, [{ id: 1 }, { id: 2 }, { id: 3 }]);
      assert.equal(lens.store.getEvents().length, 0);
      assert.equal(pgInstrumentationStats(client, lens)?.submittablesSkipped, 1);
    } finally {
      await client.end();
    }
  });

  it('demonstrates that pg-pool runs queued callbacks in the releasing request’s async context', async () => {
    // Evidence for the pool.connect binding: without it, queries queued behind an exhausted pool
    // would be attributed to whichever request released a client.
    const als = new AsyncLocalStorage<number>();
    const pool = new pg.Pool({ ...config, max: 1 });
    let mismatches = 0;
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        als.run(i, () => new Promise<void>((resolve, reject) => {
          pool.connect((err, client, release) => {
            if (err || !client) return reject(err);
            if (als.getStore() !== i) mismatches++;
            void client.query('SELECT pg_sleep(0.005)').then(() => (release(), resolve()), reject);
          });
        })),
      ),
    );
    await pool.end();
    assert.ok(mismatches > 0, 'pg-pool without SQLOrbit loses the caller context for queued checkouts');
  });

  it('attributes pool queries to the right request even when the pool is exhausted', async () => {
    const lens = newLens();
    const pool = new pg.Pool({ ...config, max: 2 });
    instrumentPg(pool, lens);
    assert.equal(pool.totalCount, 0, 'instrumentation opens no connection');
    try {
      // Each request tags its queries with a column alias r<i>; identifiers survive normalization,
      // so every tagged query must belong to the request that issued it.
      const contexts = new Map<string, string>();
      await Promise.all(
        Array.from({ length: 24 }, (_, i) =>
          inRequest(lens, `/x/${i}`, async () => {
            contexts.set(`r${i}`, lens.context.current()!.id);
            await pool.query(`SELECT pg_sleep(0.003) AS r${i}`);
            await new Promise<void>((resolve, reject) =>
              pool.query(`SELECT name AS r${i} FROM so_item WHERE id = $1`, [(i % 50) + 1], (err) => (err ? reject(err) : resolve())),
            );
            const client = await pool.connect();
            try {
              await client.query('BEGIN');
              await client.query(`SELECT id AS r${i} FROM so_item WHERE id = $1 FOR UPDATE`, [(i % 50) + 1]);
              await client.query('COMMIT');
            } finally {
              client.release();
            }
          }),
        ),
      );
      const requests = lens.store.getRequests();
      assert.equal(requests.length, 24);
      for (const r of requests) assert.equal(r.queryCount, 5, `${r.path}: ${r.queryCount}`);
      const events = lens.store.getEvents();
      assert.equal(events.length, 24 * 5);
      let tagged = 0;
      for (const e of events) {
        assert.ok(e.request, 'every query has a request');
        const tag = /\bAS (r\d+)\b/.exec(e.info.sql)?.[1];
        if (!tag) continue;
        tagged++;
        assert.equal(e.request.id, contexts.get(tag), `${e.info.sql} attributed to the wrong request`);
      }
      assert.equal(tagged, 24 * 3);
      assert.ok(events.some((e) => e.info.statementType === 'TRANSACTION'));
    } finally {
      await pool.end();
    }
  });

  it('attributes queries issued inside a query callback to the request that issued them (SEC4-05)', async () => {
    // pg runs query callbacks from the socket's data event, i.e. in the async context of the request
    // that opened the connection. A query started inside such a callback must still belong to its own request.
    const lens = newLens();
    const pool = new pg.Pool({ ...config, max: 1 });
    instrumentPg(pool, lens);
    const client = new pg.Client(config);
    instrumentPg(client, lens);
    const ids = new Map<string, string>();
    const tagged = (path: string, fn: (done: () => void) => void) =>
      inRequest(lens, path, () => {
        ids.set(path, lens.context.current()!.id);
        return new Promise<void>((resolve) => fn(resolve));
      });
    try {
      await inRequest(lens, '/opener', async () => {
        ids.set('/opener', lens.context.current()!.id);
        await pool.query('SELECT 1 AS opener');
        await client.connect();
      });
      await tagged('/pool', (done) =>
        pool.query('SELECT 2 AS pool_outer', () =>
          pool.query('SELECT 3 AS pool_nested', () =>
            pool.connect((err, c, release) => {
              if (err || !c) return done();
              c.query('SELECT 4 AS pool_client', [], () => (release(), done()));
            }),
          ),
        ),
      );
      await tagged('/client', (done) => client.query('SELECT 5 AS client_outer', () => client.query({ text: 'SELECT 6 AS client_nested', callback: () => done() } as unknown as pg.QueryConfig)));
      const owner = (tag: string) => lens.store.getEvents().find((e) => e.info.sql.includes(`AS ${tag}`))?.request?.id;
      for (const tag of ['pool_outer', 'pool_nested', 'pool_client']) assert.equal(owner(tag), ids.get('/pool'), tag);
      for (const tag of ['client_outer', 'client_nested']) assert.equal(owner(tag), ids.get('/client'), tag);
    } finally {
      await pool.end();
      await client.end();
    }
  });

  it('flags N+1 per request and keeps parameter values out of the API', async () => {
    const lens = newLens();
    const pool = new pg.Pool({ ...config, max: 4 });
    instrumentPg(pool, lens);
    try {
      await inRequest(lens, '/orders/1', async () => {
        const { rows } = await pool.query('SELECT id FROM so_item ORDER BY id LIMIT 8');
        for (const row of rows) await pool.query('SELECT secret FROM so_item WHERE id = $1', [row.id]);
      });
      const snap = lens.snapshot();
      assert.equal(snap.summary.possibleNPlusOne, 1);
      const json = JSON.stringify(snap);
      assert.ok(!json.includes('hunter2'));
    } finally {
      await pool.end();
    }
  });

  it('is idempotent, supports several SQLOrbit instances, and restores clients on dispose', async () => {
    const a = newLens();
    const b = newLens();
    const pool = new pg.Pool({ ...config, max: 1 });
    try {
      const disposeA = instrumentPg(pool, a);
      assert.equal(instrumentPg(pool, a), disposeA, 'same function for the same pool and SQLOrbit');
      const disposeB = instrumentPg(pool, b);
      await pool.query('SELECT 1');
      assert.equal(a.store.getEvents().length, 1, 'recorded once per instance despite two instrument calls');
      assert.equal(b.store.getEvents().length, 1);
      const client = await pool.connect();
      assert.ok(Object.prototype.hasOwnProperty.call(client, 'query'), 'checked-out client is wrapped');
      client.release();
      disposeA();
      await pool.query('SELECT 2');
      assert.equal(a.store.getEvents().length, 1, 'a no longer records');
      assert.equal(b.store.getEvents().length, 2);
      disposeB();
      const after = await pool.connect();
      assert.equal(Object.prototype.hasOwnProperty.call(after, 'query'), false, 'client.query restored to the prototype method');
      assert.equal(Object.prototype.hasOwnProperty.call(pool, 'connect'), false, 'pool.connect restored');
      after.release();
      assert.equal(pool.listenerCount('acquire'), 0);
      await pool.query('SELECT 3');
      assert.equal(b.store.getEvents().length, 2);
    } finally {
      await pool.end();
    }
  });

  it('sqlOrbit.close() removes the instrumentation', async () => {
    const lens = newLens();
    const client = new pg.Client(config);
    await client.connect();
    try {
      instrumentPg(client, lens);
      assert.ok(Object.prototype.hasOwnProperty.call(client, 'query'));
      lens.close();
      assert.equal(Object.prototype.hasOwnProperty.call(client, 'query'), false);
      await client.query('SELECT 1');
      assert.equal(lens.store.getEvents().length, 0);
      assert.doesNotThrow(() => instrumentPg(client, lens), 'instrumenting a closed SQLOrbit is a no-op');
      assert.equal(Object.prototype.hasOwnProperty.call(client, 'query'), false);
    } finally {
      await client.end();
    }
  });

  it('installs nothing when SQLOrbit is disabled, and rejects objects that are not pg clients or pools', async () => {
    const disabled = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
    const client = new pg.Client(config);
    instrumentPg(client, disabled)();
    assert.equal(Object.prototype.hasOwnProperty.call(client, 'query'), false);
    assert.throws(() => instrumentPg({ query() {} }, newLens()), /expects a pg.Pool or pg.Client/);
    assert.throws(() => instrumentPg(null, newLens()), /expects a pg.Pool or pg.Client/);
  });

  it('never fails a query because SQLOrbit fails (failure injection)', async () => {
    const lens = newLens();
    const client = new pg.Client(config);
    await client.connect();
    instrumentPg(client, lens);
    try {
      // 1. Recording throws.
      lens.record = () => {
        throw new Error('injected record failure');
      };
      assert.deepEqual((await client.query('SELECT $1::int AS v', [1])).rows, [{ v: 1 }]);
      assert.deepEqual(
        (await new Promise<pg.QueryResult>((resolve, reject) => client.query('SELECT $1::int AS v', [2], (err, res) => (err ? reject(err) : resolve(res))))).rows,
        [{ v: 2 }],
      );
      const err = await client.query('SELEC 1').catch((e: unknown) => e);
      assert.equal((err as pg.DatabaseError).code, '42601', 'the original error, not the injected one');
      // 2. Reading the request context throws before the query is sent.
      lens.context.current = () => {
        throw new Error('injected context failure');
      };
      assert.deepEqual((await client.query('SELECT 3 AS v')).rows, [{ v: 3 }]);
    } finally {
      await client.end().catch(() => undefined);
    }
  });

  it('keeps memory bounded under a high query volume', async () => {
    const lens = newLens({ maxEvents: 500 });
    const pool = new pg.Pool({ ...config, max: 8 });
    instrumentPg(pool, lens);
    try {
      for (let batch = 0; batch < 20; batch++) {
        await Promise.all(Array.from({ length: 100 }, (_, i) => pool.query('SELECT $1::int AS n', [batch * 100 + i])));
      }
      assert.equal(lens.store.getEvents().length, 500);
      assert.equal(lens.store.counters.captured, 2000);
      assert.equal(lens.store.counters.evicted, 1500);
      await delay(1);
    } finally {
      await pool.end();
    }
  });
});

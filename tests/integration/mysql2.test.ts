import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import diagnosticsChannel from 'node:diagnostics_channel';
import mysql from 'mysql2';
import mysqlPromise from 'mysql2/promise';
import { SQLOrbit } from '@sqlorbit/core';
import { detectMysql2Version, instrumentMysql2, MIN_MYSQL2_VERSION } from '@sqlorbit/mysql2';
import { SKIP_REASON, silentLogger, testDb } from '../support/db';

const db = testDb();
const config = db ? { host: db.host, port: db.port, user: db.username, password: db.password, database: db.database } : {};
const newLens = (options = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });

async function inRequest<T>(lens: SQLOrbit, fn: () => Promise<T>): Promise<T> {
  const ctx = lens.beginRequest('GET', '/x');
  try {
    return await lens.context.run(ctx, fn);
  } finally {
    lens.endRequest(ctx, 200, '/x/:id');
  }
}

const hasQuerySubscribers = () => (diagnosticsChannel as unknown as { tracingChannel(n: string): { hasSubscribers: boolean } }).tracingChannel('mysql2:query').hasSubscribers;

describe('@sqlorbit/mysql2 against MariaDB', { skip: db ? false : SKIP_REASON }, () => {
  let admin: mysqlPromise.Connection;
  before(async () => {
    admin = await mysqlPromise.createConnection(config);
    await admin.query('DROP TABLE IF EXISTS so_m2');
    await admin.query('CREATE TABLE so_m2 (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL UNIQUE, secret VARCHAR(50))');
    await admin.query("INSERT INTO so_m2 VALUES (1,'item-1','hunter2-1'),(2,'item-2','hunter2-2'),(3,'item-3','hunter2-3'),(4,'item-4','hunter2-4'),(5,'item-5','hunter2-5'),(6,'item-6','hunter2-6'),(7,'item-7','hunter2-7'),(8,'item-8','hunter2-8')");
    await admin.query('DROP PROCEDURE IF EXISTS so_m2_refuse');
    await admin.query("CREATE PROCEDURE so_m2_refuse() SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Refused for alice@example.com'");
  });
  after(async () => {
    await admin.query('DROP TABLE IF EXISTS so_m2');
    await admin.query('DROP PROCEDURE IF EXISTS so_m2_refuse');
    await admin.end();
  });

  it('detects the installed mysql2 version', () => {
    const v = detectMysql2Version();
    assert.ok(v, 'mysql2 resolvable');
    assert.ok(v.localeCompare(MIN_MYSQL2_VERSION, undefined, { numeric: true }) >= 0, v);
  });

  it('records query, execute, promise API, pools and streams without changing results', async () => {
    const lens = newLens();
    const dispose = instrumentMysql2(lens, { engine: 'mariadb' });
    const conn = await mysqlPromise.createConnection(config);
    const cbConn = mysql.createConnection(config);
    const pool = mysql.createPool({ ...config, connectionLimit: 2 });
    try {
      const [rows] = await conn.query('SELECT id, name FROM so_m2 WHERE id = ?', [3]);
      assert.deepEqual(rows, [{ id: 3, name: 'item-3' }]);
      const [exec] = await conn.execute('SELECT name FROM so_m2 WHERE id = ?', [4]);
      assert.deepEqual(exec, [{ name: 'item-4' }]);
      await new Promise<void>((resolve, reject) => cbConn.query('SELECT 1 AS one', (err, res) => (err ? reject(err) : (assert.deepEqual(res, [{ one: 1 }]), resolve()))));
      await new Promise<void>((resolve, reject) => pool.query('SELECT name FROM so_m2 WHERE id = ?', [5], (err) => (err ? reject(err) : resolve())));
      await new Promise<void>((resolve, reject) => pool.execute('SELECT name FROM so_m2 WHERE id = ?', [6], (err) => (err ? reject(err) : resolve())));
      await pool.promise().query('SELECT name FROM so_m2 WHERE id = ?', [7]);
      const streamed: unknown[] = [];
      await new Promise<void>((resolve, reject) => {
        cbConn.query('SELECT id FROM so_m2 WHERE id <= ? ORDER BY id', [3]).stream().on('data', (r: unknown) => streamed.push(r)).on('end', resolve).on('error', reject);
      });
      assert.deepEqual(streamed, [{ id: 1 }, { id: 2 }, { id: 3 }]);

      const events = lens.store.getEvents();
      assert.equal(events.length, 7);
      assert.ok(events.every((e) => e.success && e.engine === 'mariadb' && e.source === 'mysql2'));
      assert.deepEqual(events.map((e) => e.info.sql), [
        'SELECT id, name FROM so_m2 WHERE id = ?',
        'SELECT name FROM so_m2 WHERE id = ?',
        'SELECT ? AS one',
        'SELECT name FROM so_m2 WHERE id = ?',
        'SELECT name FROM so_m2 WHERE id = ?',
        'SELECT name FROM so_m2 WHERE id = ?',
        'SELECT id FROM so_m2 WHERE id <= ? ORDER BY id',
      ]);
    } finally {
      dispose();
      await conn.end();
      await new Promise((r) => cbConn.end(r));
      await new Promise((r) => pool.end(r));
    }
  });

  it('propagates errors unchanged; stores no driver message, values or SIGNAL text', async () => {
    const lens = newLens();
    const dispose = instrumentMysql2(lens);
    const conn = await mysqlPromise.createConnection(config);
    try {
      const dup = await conn.query("INSERT INTO so_m2 VALUES (100, 'item-1', 'new-secret-xyz')").catch((e: unknown) => e);
      assert.equal((dup as { errno?: number }).errno, 1062);
      assert.match((dup as Error).message, /Duplicate entry/);
      const signal = await conn.query('CALL so_m2_refuse()').catch((e: unknown) => e);
      assert.match((signal as Error).message, /alice@example\.com/, 'the application still sees the original message');
      const syntax = await conn.execute('SELEC ?', [1]).catch((e: unknown) => e);
      assert.equal((syntax as { errno?: number }).errno, 1064);
      const events = lens.store.getEvents();
      assert.deepEqual(events.map((e) => e.error?.errno), [1062, 1644, 1064]);
      const json = JSON.stringify(lens.snapshot()) + JSON.stringify(events.map((e) => lens.fingerprint(e.info.fingerprint)));
      // "Duplicate entry for a unique key" is SQLOrbit's own fixed description; the driver's message names the value.
      for (const secret of ['new-secret-xyz', 'alice@example.com', "'item-1'", (dup as Error).message, (signal as Error).message]) assert.ok(!json.includes(secret), secret);
    } finally {
      dispose();
      await conn.end();
    }
  });

  it('demonstrates that mysql2 runs queued pool checkouts in the releasing request’s async context', async () => {
    const als = new AsyncLocalStorage<number>();
    const pool = mysql.createPool({ ...config, connectionLimit: 1 });
    let mismatches = 0;
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        als.run(i, () => new Promise<void>((resolve, reject) => {
          pool.getConnection((err, conn) => {
            if (err) return reject(err);
            if (als.getStore() !== i) mismatches++;
            conn.query('SELECT SLEEP(0.005)', (e) => (conn.release(), e ? reject(e) : resolve()));
          });
        })),
      ),
    );
    await new Promise((r) => pool.end(r));
    assert.ok(mismatches > 0, 'mysql2 without SQLOrbit loses the caller context for queued checkouts');
  });

  it('attributes pool queries to the right request even when the pool is exhausted', async () => {
    const lens = newLens();
    const dispose = instrumentMysql2(lens);
    const pool = mysqlPromise.createPool({ ...config, connectionLimit: 2 });
    try {
      const contexts = new Map<string, string>();
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          inRequest(lens, async () => {
            contexts.set(`r${i}`, lens.context.current()!.id);
            await pool.query(`SELECT SLEEP(0.003) AS r${i}`);
            await pool.execute(`SELECT name AS r${i} FROM so_m2 WHERE id = ?`, [(i % 8) + 1]);
            const conn = await pool.getConnection();
            try {
              await conn.query(`SELECT id AS r${i} FROM so_m2 WHERE id = ?`, [(i % 8) + 1]);
            } finally {
              conn.release();
            }
          }),
        ),
      );
      const events = lens.store.getEvents();
      assert.equal(events.length, 60);
      for (const e of events) {
        const tag = /\bAS (r\d+)\b/.exec(e.info.sql)?.[1];
        assert.ok(tag, e.info.sql);
        assert.equal(e.request?.id, contexts.get(tag), `${e.info.sql} attributed to the wrong request`);
      }
      for (const r of lens.store.getRequests()) assert.equal(r.queryCount, 3);
    } finally {
      dispose();
      await pool.end();
    }
  });

  it('attributes queries issued inside a query callback to the request that issued them (SEC4-05)', async () => {
    // mysql2 runs query callbacks from the socket's data event, i.e. in the async context of the
    // request that opened the connection.
    const lens = newLens();
    const dispose = instrumentMysql2(lens);
    const pool = mysql.createPool({ ...config, connectionLimit: 1 });
    const conn = mysql.createConnection(config);
    const ids = new Map<string, string>();
    const tagged = (name: string, fn: (done: () => void) => void) =>
      inRequest(lens, () => {
        ids.set(name, lens.context.current()!.id);
        return new Promise<void>((resolve) => fn(resolve));
      });
    try {
      await tagged('opener', (done) => pool.query('SELECT 1 AS opener', () => conn.query('SELECT 1 AS opener_conn', () => done())));
      await tagged('pool', (done) =>
        pool.query('SELECT 2 AS pool_outer', () => pool.query('SELECT 3 AS pool_nested', () => pool.execute('SELECT 4 AS pool_exec', [], () => done()))),
      );
      await tagged('conn', (done) => conn.query('SELECT 5 AS conn_outer', () => conn.execute('SELECT 6 AS conn_nested', [], () => done())));
      const owner = (tag: string) => lens.store.getEvents().find((e) => e.info.sql.includes(`AS ${tag}`))?.request?.id;
      for (const tag of ['pool_outer', 'pool_nested', 'pool_exec']) assert.equal(owner(tag), ids.get('pool'), tag);
      for (const tag of ['conn_outer', 'conn_nested']) assert.equal(owner(tag), ids.get('conn'), tag);
    } finally {
      dispose();
      await new Promise<void>((resolve) => pool.end(() => resolve()));
      await new Promise<void>((resolve) => conn.end(() => resolve()));
    }
  });

  it('flags N+1 per request', async () => {
    const lens = newLens();
    const dispose = instrumentMysql2(lens);
    const pool = mysqlPromise.createPool({ ...config, connectionLimit: 4 });
    try {
      await inRequest(lens, async () => {
        const [rows] = await pool.query('SELECT id FROM so_m2 ORDER BY id');
        for (const row of rows as Array<{ id: number }>) await pool.query('SELECT secret FROM so_m2 WHERE id = ?', [row.id]);
      });
      assert.equal(lens.snapshot().summary.possibleNPlusOne, 1);
      assert.ok(!JSON.stringify(lens.snapshot()).includes('hunter2'));
    } finally {
      dispose();
      await pool.end();
    }
  });

  it('applies the filter, is idempotent, supports several instances and stops on dispose/close', async () => {
    const a = newLens();
    const b = newLens();
    const conn = await mysqlPromise.createConnection(config);
    try {
      const disposeA = instrumentMysql2(a, { filter: (info) => info.database === 'other_db' });
      assert.equal(instrumentMysql2(a), disposeA, 'same function for the same SQLOrbit');
      instrumentMysql2(b);
      await conn.query('SELECT 1');
      assert.equal(a.store.getEvents().length, 0, 'filtered out');
      assert.equal(b.store.getEvents().length, 1);
      disposeA();
      b.close();
      assert.equal(hasQuerySubscribers(), false, 'no subscriber left');
      await conn.query('SELECT 2');
      assert.equal(b.store.getEvents().length, 1);
    } finally {
      await conn.end();
    }
  });

  it('subscribes to nothing when SQLOrbit is disabled', () => {
    const disabled = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
    instrumentMysql2(disabled);
    assert.equal(hasQuerySubscribers(), false);
  });

  it('never fails a query because SQLOrbit fails (failure injection)', async () => {
    const lens = newLens();
    const dispose = instrumentMysql2(lens);
    const conn = await mysqlPromise.createConnection(config);
    try {
      lens.record = () => {
        throw new Error('injected record failure');
      };
      assert.deepEqual((await conn.query('SELECT 1 AS v'))[0], [{ v: 1 }]);
      const err = await conn.query('SELEC 1').catch((e: unknown) => e);
      assert.equal((err as { errno?: number }).errno, 1064, 'the original error');
      lens.context.current = () => {
        throw new Error('injected context failure');
      };
      assert.deepEqual((await conn.execute('SELECT ? AS v', [2]))[0], [{ v: 2 }]);
      const pool = mysqlPromise.createPool({ ...config, connectionLimit: 1 });
      assert.deepEqual((await pool.query('SELECT 3 AS v'))[0], [{ v: 3 }]);
      await pool.end();
    } finally {
      dispose();
      await conn.end();
    }
  });
});

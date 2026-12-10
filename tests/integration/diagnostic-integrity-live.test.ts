import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import mysqlPromise from 'mysql2/promise';
import { SQLOrbit, type Warning } from '@sqlorbit/core';
import { instrumentPg } from '@sqlorbit/pg';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { PG_SKIP_REASON, SKIP_REASON, silentLogger, testDb, testPg } from '../support/db';

/**
 * DI-2, DI-3, DI-4 and DI-6 through the real adapters, on real servers: what the drivers actually report, not what a test assumes they
 * report. DI-1 has no case here: neither mysql2 nor the SQLite drivers' adapters pass a named placeholder to SQLOrbit (mysql2 rewrites
 * `:name` to `?` or inlines the value before its tracing event); it is reachable through SQLOrbit.record() and is covered by the unit tests.
 */
const kinds = (w: Warning[]) => w.map((x) => x.kind);
const myConf = testDb();
const pgConf = testPg();

describe('diagnostic integrity: live MariaDB through @sqlorbit/mysql2', { skip: myConf ? false : SKIP_REASON }, () => {
  let conn: mysqlPromise.Connection;
  before(async () => {
    conn = await mysqlPromise.createConnection({ host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database });
    await conn.query('CREATE TEMPORARY TABLE di_items (id INT PRIMARY KEY, owner INT)');
    await conn.query('INSERT INTO di_items VALUES (1, 1), (2, 1), (3, 2), (4, 2), (5, 3), (6, 3), (7, 4), (8, 5), (9, 6)');
  });
  after(async () => {
    await conn?.end();
  });

  async function inRequest(run: () => Promise<void>) {
    const lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
    const dispose = instrumentMysql2(lens);
    const ctx = lens.beginRequest('GET', '/di');
    try {
      await lens.context.run(ctx, run);
      await new Promise((r) => setImmediate(r));
    } finally {
      dispose();
    }
    lens.endRequest(ctx, 200, '/di');
    const out = { warnings: lens.snapshot().warnings, events: lens.store.getEvents() };
    lens.close();
    return out;
  }

  it('DI-6: a pagination loop through query(), whose values mysql2 inlines and still reports, is no N+1', async () => {
    const r = await inRequest(async () => {
      for (let page = 0; page < 6; page++) await conn.query('SELECT id FROM di_items WHERE owner >= ? ORDER BY id LIMIT ? OFFSET ?', [1, 1, page]);
    });
    assert.equal(r.events.length, 6);
    assert.deepEqual(r.events[0]!.info.sql, 'SELECT id FROM di_items WHERE owner >= ? ORDER BY id LIMIT ? OFFSET ?');
    assert.deepEqual(kinds(r.warnings), []);
  });

  it('DI-6 control: a real N+1 through query(), one execution per parent, is reported', async () => {
    const r = await inRequest(async () => {
      for (let owner = 1; owner <= 6; owner++) await conn.query('SELECT id FROM di_items WHERE owner = ? ORDER BY id LIMIT ? OFFSET ?', [owner, 3, 0]);
    });
    assert.deepEqual(kinds(r.warnings), ['possible-n-plus-one']);
  });

  it('DI-2: after an execution with an executable comment the server skips, a pagination loop through execute() is no N+1', async () => {
    const r = await inRequest(async () => {
      await conn.query('SELECT id FROM di_items ORDER BY id LIMIT 1 OFFSET 0 /*!999999 x */');
      for (let page = 0; page < 6; page++) await conn.execute('SELECT id FROM di_items ORDER BY id LIMIT 1 OFFSET ' + String(page));
    });
    assert.equal(r.events[0]!.patternsUnreadable, true);
    assert.equal(r.events.length, 7);
    assert.deepEqual(kinds(r.warnings), []);
  });
});

describe('diagnostic integrity: live PostgreSQL through @sqlorbit/pg', { skip: pgConf ? false : PG_SKIP_REASON }, () => {
  let client: pg.Client;
  before(async () => {
    client = new pg.Client(pgConf!);
    await client.connect();
    await client.query('CREATE TEMP TABLE di_docs (id int PRIMARY KEY, doc jsonb)');
    await client.query("INSERT INTO di_docs SELECT g, '{}'::jsonb FROM generate_series(1, 12) g");
  });
  after(async () => {
    await client?.end();
  });

  async function inRequest(run: () => Promise<void>) {
    const lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
    const dispose = instrumentPg(client, lens);
    const ctx = lens.beginRequest('GET', '/di');
    try {
      await lens.context.run(ctx, run);
    } finally {
      dispose();
    }
    lens.endRequest(ctx, 200, '/di');
    const out = { warnings: lens.snapshot().warnings, events: lens.store.getEvents(), rows: lens.snapshot().fingerprints };
    lens.close();
    return out;
  }

  it('DI-4: a data-modifying WITH, run once per row, is typed OTHER and is not called "this SELECT"', async () => {
    const r = await inRequest(async () => {
      for (let id = 1; id <= 6; id++) await client.query('WITH d AS (DELETE FROM di_docs WHERE id = $1 RETURNING id) SELECT id FROM d', [id]);
    });
    assert.equal((await client.query('SELECT count(*)::int AS n FROM di_docs WHERE id <= 6')).rows[0].n, 0, 'the server ran the deletes');
    assert.equal(r.rows[0]!.statementType, 'OTHER');
    assert.deepEqual(kinds(r.warnings), []);
  });

  it('DI-4 control: the same loop as a plain SELECT is reported as an N+1', async () => {
    const r = await inRequest(async () => {
      for (let id = 7; id <= 12; id++) await client.query('SELECT id FROM di_docs WHERE id = $1', [id]);
    });
    assert.deepEqual(kinds(r.warnings), ['possible-n-plus-one']);
    assert.match(r.warnings[0]!.explanation, /this SELECT ran/);
  });

  it('DI-3: jsonb parameters that differ deep inside are not called identical', async () => {
    const r = await inRequest(async () => {
      for (let i = 0; i < 6; i++) await client.query('SELECT id FROM di_docs WHERE doc @> $1', [{ a: { b: { c: { d: { e: i } } } } }]);
    });
    assert.ok(r.events.every((e) => e.paramsIncomplete === true));
    assert.deepEqual(kinds(r.warnings), []);
  });

  it('DI-3 control: an identical scalar parameter is still reported as a repeated identical query', async () => {
    const r = await inRequest(async () => {
      for (let i = 0; i < 6; i++) await client.query('SELECT id FROM di_docs WHERE id = $1', [7]);
    });
    assert.deepEqual(kinds(r.warnings), ['repeated-identical-query']);
  });
});

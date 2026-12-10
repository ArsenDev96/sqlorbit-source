import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import mysql from 'mysql2/promise';
import Database from 'better-sqlite3';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentPg } from '@sqlorbit/pg';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { PG_SKIP_REASON, SKIP_REASON, silentLogger, testDb, testPg } from '../support/db';

/**
 * SRC-01, X-4 and X-3, from the same-model review of an earlier development commit, on real servers through the real adapters. What the server accepts without checking is
 * pinned here, so a server that starts or stops checking shows up. Marker words only: nothing here is a value of any kind.
 */
const M = 'zqmarkx4live';
const FAILED = '/* failed statements: SQL withheld */';
const lensFor = () => new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });

const pgConf = testPg();
describe('X-4 and X-3 on a real PostgreSQL', { skip: pgConf ? false : PG_SKIP_REASON }, () => {
  let client: pg.Client;
  before(async () => {
    client = new pg.Client(pgConf!);
    await client.connect();
  });
  after(async () => {
    await client?.end();
  });

  async function run(sql: string): Promise<{ accepted: boolean; code?: string; stored: string | undefined; text: string }> {
    const lens = lensFor();
    const off = instrumentPg(client, lens);
    try {
      let accepted = true;
      let code: string | undefined;
      try {
        await client.query(sql);
      } catch (e) {
        accepted = false;
        code = (e as { code?: string }).code;
      }
      return { accepted, ...(code ? { code } : {}), stored: lens.store.getEvents().at(-1)?.info.sql, text: JSON.stringify([lens.store.getEvents(), lens.snapshot()]) };
    } finally {
      off();
      lens.close();
    }
  }

  it('RESET of a setting no one defined succeeds, and its name is not kept (X-4)', async () => {
    for (const [sql, expected] of [
      [`RESET app.${M}`, 'RESET ?.?'],
      [`RESET app."${M}"`, 'RESET ?.?'],
    ] as Array<[string, string]>) {
      const r = await run(sql);
      assert.equal(r.accepted, true, `the server now checks: ${sql}`);
      assert.equal(r.stored, expected);
      assert.doesNotMatch(r.text, new RegExp(M));
    }
    const u = await run(`RESET app.U&"${M}"`);
    assert.equal(u.accepted, true);
    assert.doesNotMatch(u.text, new RegExp(M));
  });

  it('negative controls: RESET ALL, RESET TIME ZONE and an unknown plain name', async () => {
    assert.deepEqual(await run('RESET ALL').then((r) => [r.accepted, r.stored]), [true, 'RESET ALL']);
    assert.deepEqual(await run('RESET TIME ZONE').then((r) => [r.accepted, r.stored]), [true, 'RESET TIME ZONE']);
    const plain = await run(`RESET ${M}`);
    assert.deepEqual([plain.accepted, plain.code, plain.stored], [false, '42704', FAILED]);
  });

  it('RESET of storage parameters no relation holds succeeds on every form, and no name is kept; SET of an unknown one is rejected (F-1)', async () => {
    await client.query('DROP TABLE IF EXISTS x4_f1 CASCADE');
    await client.query('CREATE TABLE x4_f1 (a INT)');
    await client.query('CREATE INDEX x4_f1_i ON x4_f1 (a)');
    await client.query('CREATE VIEW x4_f1_v AS SELECT a FROM x4_f1');
    await client.query('CREATE MATERIALIZED VIEW x4_f1_mv AS SELECT a FROM x4_f1');
    try {
      for (const [sql, expected] of [
        [`ALTER TABLE x4_f1 RESET (${M})`, 'ALTER TABLE x4_f1 RESET (?)'],
        [`ALTER TABLE x4_f1 RESET (fillfactor, toast.${M})`, 'ALTER TABLE x4_f1 RESET (?, ?)'],
        [`ALTER TABLE x4_f1 RESET ("${M}")`, 'ALTER TABLE x4_f1 RESET (?)'],
        [`ALTER TABLE x4_f1 ALTER COLUMN a RESET (${M})`, 'ALTER TABLE x4_f1 ALTER COLUMN a RESET (?)'],
        [`ALTER INDEX x4_f1_i RESET (${M})`, 'ALTER INDEX x4_f1_i RESET (?)'],
        [`ALTER VIEW x4_f1_v RESET (${M})`, 'ALTER VIEW x4_f1_v RESET (?)'],
        [`ALTER MATERIALIZED VIEW x4_f1_mv RESET (${M})`, 'ALTER MATERIALIZED VIEW x4_f1_mv RESET (?)'],
      ] as Array<[string, string]>) {
        const r = await run(sql);
        assert.equal(r.accepted, true, `the server now checks: ${sql}`);
        assert.equal(r.stored, expected, sql);
        assert.doesNotMatch(r.text, new RegExp(M));
      }
      // Controls: SET of an unknown parameter is rejected, so its name is checked and kept; a known one is accepted and kept with its value `?`.
      const unknown = await run(`ALTER TABLE x4_f1 SET (${M} = 1)`);
      assert.deepEqual([unknown.accepted, unknown.code, unknown.stored], [false, '22023', FAILED]);
      assert.doesNotMatch(unknown.text, new RegExp(M));
      const known = await run('ALTER TABLE x4_f1 SET (fillfactor = 70)');
      assert.deepEqual([known.accepted, known.stored], [true, 'ALTER TABLE x4_f1 SET (fillfactor = ?)']);
    } finally {
      await client.query('DROP TABLE IF EXISTS x4_f1 CASCADE').catch(() => undefined);
    }
  });

  it('a literal with a backslash after a non-ASCII character is not read past, under the server defaults (X-3)', async () => {
    const settings = (await client.query("SELECT current_setting('backslash_quote') AS bq, current_setting('standard_conforming_strings') AS scs, current_setting('client_encoding') AS ce")).rows[0];
    assert.deepEqual(settings, { bq: 'safe_encoding', scs: 'on', ce: 'UTF8' }, 'this test reads the server defaults only');
    const r = await run(`SELECT E'Ł\\\\' AS a, '${M}' AS b`);
    assert.equal(r.accepted, true);
    assert.equal(r.stored, 'SELECT ? /* rest redacted: ambiguous quoting */');
    assert.doesNotMatch(r.text, new RegExp(M));
    // Control: the same literal without the non-ASCII character is read as before.
    const c = await run(`SELECT E'L\\\\' AS a, '${M}' AS b`);
    assert.deepEqual([c.accepted, c.stored], [true, 'SELECT ? AS a, ? AS b']);
    assert.doesNotMatch(c.text, new RegExp(M));
  });
});

const myConf = testDb();
describe('X-4 on a real MariaDB: ALTER TABLE … ORDER BY', { skip: myConf ? false : SKIP_REASON }, () => {
  it('an unknown column is rejected, so the name there is checked and kept like other column names', async () => {
    const c = await mysql.createConnection({ host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database });
    const lens = lensFor();
    const off = instrumentMysql2(lens, { engine: 'mariadb' });
    try {
      await c.query('DROP TABLE IF EXISTS x4_order');
      await c.query('CREATE TABLE x4_order (a INT) ENGINE=InnoDB');
      let code: string | undefined;
      try {
        await c.query(`ALTER TABLE x4_order ORDER BY ${M}`);
      } catch (e) {
        code = (e as { code?: string }).code;
      }
      assert.equal(code, 'ER_BAD_FIELD_ERROR', 'the server no longer checks the column: X-4 needs this position withheld');
      await new Promise((r) => setImmediate(r));
      assert.equal(lens.store.getEvents().at(-1)?.info.sql, FAILED);
      await c.query('ALTER TABLE x4_order ORDER BY a');
      await new Promise((r) => setImmediate(r));
      assert.equal(lens.store.getEvents().at(-1)?.info.sql, 'ALTER TABLE x4_order ORDER BY a');
      assert.doesNotMatch(JSON.stringify(lens.snapshot()), new RegExp(M));
    } finally {
      off();
      lens.close();
      await c.query('DROP TABLE IF EXISTS x4_order').catch(() => undefined);
      await c.end();
    }
  });
});

describe('X-4 on SQLite (better-sqlite3)', () => {
  it('an unknown pragma and an unused unknown collation succeed, and neither name is kept', () => {
    const db = new Database(':memory:');
    const lens = lensFor();
    try {
      for (const [sql, expected] of [
        [`PRAGMA ${M}`, 'PRAGMA ?'],
        [`PRAGMA ${M} = 1`, 'PRAGMA ? = ?'],
        [`SELECT 'a' COLLATE ${M}`, 'SELECT ? COLLATE ?'],
      ] as Array<[string, string]>) {
        const st = db.prepare(sql);
        if (st.reader) st.all();
        else st.run();
        lens.record({ sql, engine: 'sqlite', source: 'test', durationMs: 1, startedAt: Date.now() });
        assert.equal(lens.store.getEvents().at(-1)?.info.sql, expected, sql);
      }
      assert.throws(() => db.prepare(`SELECT 'a' FROM (SELECT 1) ORDER BY 1 COLLATE ${M}`).all(), /no such collation sequence/);
      assert.doesNotMatch(JSON.stringify(lens.snapshot()), new RegExp(M));
    } finally {
      lens.close();
      db.close();
    }
  });
});

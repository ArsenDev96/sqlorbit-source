import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { DashboardHandler, SQLOrbit, type DashboardRequest, type DashboardRoute, type RequestContext } from '@sqlorbit/core';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import mysql from 'mysql2/promise';

/**
 * X-1, against real servers, through the real mysql2 adapter, collector and dashboard handler. `sql_mode` changes how a server reads quotes and SQLOrbit cannot see it: a
 * server-wide default or `init_connect` shows in no statement. So this code's reading has to hold in every mode. Runs on whichever server SO_TEST_DB_* names, MariaDB or MySQL
 * (`npm run test:encoding` runs it on MariaDB 10.11 and 11.4 and MySQL 8.0 and 8.4). A row counts only if the server ran the statement, since a rejected one is withheld whole.
 */
const { SO_TEST_DB_HOST, SO_TEST_DB_PORT, SO_TEST_DB_USER, SO_TEST_DB_PASSWORD, SO_TEST_DB_NAME } = process.env;
const skip = SO_TEST_DB_HOST ? false : 'SO_TEST_DB_HOST is not set (use tests/support/run-with-databases.mjs)';
const config = { host: SO_TEST_DB_HOST, port: Number(SO_TEST_DB_PORT), user: SO_TEST_DB_USER, password: SO_TEST_DB_PASSWORD, database: SO_TEST_DB_NAME };

const C = 'zq1modecanary';
const TOKEN = randomBytes(32).toString('base64url');
const api = (route: DashboardRoute, param?: string): DashboardRequest => ({ route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, ...(param === undefined ? {} : { param }) });
const json = (v: unknown): string => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : k === 'request' ? undefined : x));

function setup() {
  const logs: string[] = [];
  const lens = new SQLOrbit({ enabled: true }, { warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) }, { NODE_ENV: 'test' });
  const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined } as never, apiRateLimit: { burst: 1e6, perSecond: 1e6 } });
  return { lens, handler, logs, stop: instrumentMysql2(lens, { engine: 'mariadb' }) };
}
type Setup = ReturnType<typeof setup>;

/** Everything an operator or the application can read after `ctx`. */
async function allOutputs(s: Setup, ctx: RequestContext): Promise<string> {
  const snap = s.lens.snapshot();
  const bodies = [await s.handler.handle(api('api-snapshot')), await s.handler.handle(api('api-request', ctx.id)), ...(await Promise.all(snap.fingerprints.map((f) => s.handler.handle(api('api-fingerprint', f.fingerprint)))))];
  for (const b of bodies) assert.equal(b.status, 200);
  return [json(s.lens.store.getEvents()), json(snap), json(s.lens.request(ctx.id)), json(snap.fingerprints.map((f) => s.lens.fingerprint(f.fingerprint))), s.logs.join('\n'), ...bodies.map((b) => b.body.toString())].join('\n');
}

async function run(s: Setup, connection: mysql.Connection, sql: string): Promise<{ ctx: RequestContext; accepted: boolean; returned: string }> {
  const ctx = s.lens.beginRequest('GET', '/x');
  let accepted = true;
  let returned = '';
  await s.lens.context.run(ctx, async () => {
    try {
      returned = json((await connection.query(sql))[0]);
    } catch {
      accepted = false;
    }
  });
  s.lens.endRequest(ctx, 200, '/x');
  return { ctx, accepted, returned };
}

// The flags each server's lexer was read for, and what they do to it: see the internal remediation record. A flag not listed here fails the test, so that a
// new server version cannot add a way of reading quotes without someone reading what it does.
const MARIADB_FLAGS = 'REAL_AS_FLOAT PIPES_AS_CONCAT ANSI_QUOTES IGNORE_SPACE IGNORE_BAD_TABLE_OPTIONS ONLY_FULL_GROUP_BY NO_UNSIGNED_SUBTRACTION NO_DIR_IN_CREATE POSTGRESQL ORACLE MSSQL DB2 MAXDB NO_KEY_OPTIONS NO_TABLE_OPTIONS NO_FIELD_OPTIONS MYSQL323 MYSQL40 ANSI NO_AUTO_VALUE_ON_ZERO NO_BACKSLASH_ESCAPES STRICT_TRANS_TABLES STRICT_ALL_TABLES NO_ZERO_IN_DATE NO_ZERO_DATE ALLOW_INVALID_DATES ERROR_FOR_DIVISION_BY_ZERO TRADITIONAL NO_AUTO_CREATE_USER HIGH_NOT_PRECEDENCE NO_ENGINE_SUBSTITUTION PAD_CHAR_TO_FULL_LENGTH EMPTY_STRING_IS_NULL SIMULTANEOUS_ASSIGNMENT TIME_ROUND_FRACTIONAL'.split(' ');
const MYSQL_FLAGS = 'REAL_AS_FLOAT PIPES_AS_CONCAT ANSI_QUOTES IGNORE_SPACE ONLY_FULL_GROUP_BY NO_UNSIGNED_SUBTRACTION NO_DIR_IN_CREATE ANSI NO_AUTO_VALUE_ON_ZERO NO_BACKSLASH_ESCAPES STRICT_TRANS_TABLES STRICT_ALL_TABLES NO_ZERO_IN_DATE NO_ZERO_DATE ALLOW_INVALID_DATES ERROR_FOR_DIVISION_BY_ZERO TRADITIONAL HIGH_NOT_PRECEDENCE NO_ENGINE_SUBSTITUTION PAD_CHAR_TO_FULL_LENGTH TIME_TRUNCATE_FRACTIONAL'.split(' ');

/** Each one a real literal to the server in the modes that read brackets, spelled so that this code's reading of the quotes can differ from the server's. */
const HAZARDS = [
  `SELECT 1 AS [a'b], '${C} word' AS [b'x]`,
  `SELECT 1 AS [a''b], '${C}' AS v`,
  `SELECT 1 AS [plain], '${C}' AS v`,
  `SELECT 1 AS [a"b], '${C}' AS [c"d]`,
  `SELECT 1 AS [a\`b], '${C}' AS [c\`d]`,
  `SELECT 1 AS [a\\b], '${C}' AS v`,
  `SELECT 1 AS [a\\], '${C}' AS v`,
  `SELECT 1 AS [a]]'b], '${C}' AS [c]]'d]`,
  `SELECT 1 AS [a/*b], '${C}' AS [c*/d]`,
  `SELECT 1 AS [a-- b], '${C}' AS v`,
  `SELECT 1 AS [a#b], '${C}' AS v`,
  `SELECT 1 AS [a\nb'c], '${C}' AS [d'e]`,
  `SELECT t.[x'y], '${C}' AS v FROM (SELECT 1 AS [x'y]) AS t`,
  `SELECT [x'y].a, '${C}' AS v FROM (SELECT 1 AS a) AS [x'y]`,
  `SELECT /*! 1 AS [a'b], */ '${C}' AS v`,
  `SELECT 1 /*! AS [a*/ , '${C}' AS v -- ] */`,
  `SELECT /*M! 1 AS [a'b], */ '${C}' AS v`,
  `SELECT 1 AS [a'b], '${C}' AS [x'y] UNION SELECT 2, '${C}'`,
  `(SELECT 1 AS [a'b], '${C}' AS [x'y])`,
];

describe('X-1: sql_mode on a real server, through the real mysql2 adapter', { skip }, () => {
  let mariadb = false;
  let flags: string[] = [];
  let admin: mysql.Connection;

  before(async () => {
    admin = await mysql.createConnection(config);
    const [rows] = await admin.query('SELECT VERSION() AS v');
    mariadb = String((rows as Array<{ v: string }>)[0]?.v).toLowerCase().includes('mariadb');
    flags = mariadb ? MARIADB_FLAGS : MYSQL_FLAGS;
  });
  after(async () => {
    await admin?.end();
  });

  it('MariaDB lists no sql_mode flag whose reading was not checked', async (t) => {
    if (!mariadb) return t.skip('MySQL has no list of its flags to read');
    const [rows] = await admin.query(`SELECT ENUM_VALUE_LIST AS l FROM information_schema.SYSTEM_VARIABLES WHERE VARIABLE_NAME = 'SQL_MODE'`);
    const listed = String((rows as Array<{ l: string }>)[0]?.l).split(',');
    assert.deepEqual(listed.filter((f) => !MARIADB_FLAGS.includes(f)), []);
    assert.deepEqual(MARIADB_FLAGS.filter((f) => !listed.includes(f)), []);
  });

  it('holds in every flag, alone and with the two that change quotes: a literal the server ran reaches no output', async () => {
    let accepted = 0;
    let bracketModes = 0;
    const modes = flags.flatMap((f) => [f, `${f},NO_BACKSLASH_ESCAPES`, `${f},ANSI_QUOTES`]);
    for (const mode of modes) {
      // The mode is set before the adapter is attached: nothing it sees says which mode this is.
      const c = await mysql.createConnection(config);
      await c.query('SET sql_mode = ?', [mode]);
      const s = setup();
      let acceptedHere = 0;
      // In finally: a connection left open by a failed assertion keeps the test runner from ever exiting.
      try {
        for (const sql of HAZARDS) {
          const { ctx, accepted: ran, returned } = await run(s, c, sql);
          if (!ran) continue;
          // MySQL skips /*M! … */ as a comment, so that statement holds no bracket for it.
          if (!sql.includes('/*M!')) acceptedHere++;
          assert.ok(returned.includes(C), `${mode}: the server ran ${JSON.stringify(sql)} and did not return the literal, so this row proves nothing: ${returned}`);
          const out = await allOutputs(s, ctx);
          assert.ok(!out.includes(C), `${mode}: the server read a literal in ${JSON.stringify(sql)} and it reached an output`);
        }
      } finally {
        s.stop();
        s.lens.close();
        await c.end();
      }
      accepted += acceptedHere;
      if (acceptedHere > 0) bracketModes++;
    }
    // A test that never ran a statement proves nothing: MariaDB must take these forms in the modes that hold MSSQL, MySQL in none.
    if (mariadb) {
      assert.ok(accepted >= 15, `only ${accepted} statements ran`);
      assert.ok(bracketModes >= 2, `only ${bracketModes} modes read brackets`);
    } else {
      assert.equal(accepted, 0, 'MySQL now takes a bracket outside a literal: its reading has to be checked');
    }
  });

  it('a table written and read in MSSQL mode: the review\'s reproduction', async (t) => {
    if (!mariadb) return t.skip('MSSQL mode is MariaDB only');
    const c = await mysql.createConnection(config);
    await c.query(`SET sql_mode = 'MSSQL'`);
    await c.query('DROP TABLE IF EXISTS x1_people');
    await c.query(`CREATE TABLE x1_people ([Owner's Name] VARCHAR(50), api_key VARCHAR(64))`);
    const s = setup();
    try {
      for (const sql of [
        `INSERT INTO x1_people ([Owner's Name], api_key) VALUES ('alice', '${C}-live-key')`,
        `UPDATE x1_people SET [Owner's Name] = 'bob', api_key = '${C}-2' WHERE api_key = '${C}-live-key'`,
        `SELECT api_key FROM x1_people WHERE [Owner's Name] = 'bob' AND api_key = '${C}-2'`,
      ]) {
        const { ctx, accepted } = await run(s, c, sql);
        assert.equal(accepted, true, sql);
        assert.ok(!(await allOutputs(s, ctx)).includes(C), sql);
        const event = s.lens.store.getEvents().at(-1);
        // What stays: when the text cannot be read, the statement is still counted, timed and attributed, and marked.
        assert.equal(event?.info.structureWithheld, true);
        assert.equal(event?.patternsUnreadable, true);
        assert.equal(event?.source, 'mysql2');
        assert.equal(typeof event?.durationMs, 'number');
        assert.equal(event?.info.statementType, sql.split(' ')[0]);
      }
      const [rows] = await c.query('SELECT * FROM x1_people');
      assert.ok(json(rows).includes(`${C}-2`), 'the server holds the value, so it was a value');
    } finally {
      s.stop();
      s.lens.close();
      await c.query('DROP TABLE IF EXISTS x1_people');
      await c.end();
    }
  });

  it('statements with brackets that differ only in values share a fingerprint, and no N+1 or repeat finding reads them', async (t) => {
    if (!mariadb) return t.skip('MSSQL mode is MariaDB only');
    const c = await mysql.createConnection(config);
    await c.query(`SET sql_mode = 'MSSQL'`);
    const s = setup();
    try {
      const ctx = s.lens.beginRequest('GET', '/x');
      await s.lens.context.run(ctx, async () => {
        for (let i = 0; i < 8; i++) await c.query(`SELECT [a'b] FROM (SELECT ${i} AS [a'b]) AS t WHERE '${C}${i}' = '${C}${i}'`);
      });
      s.lens.endRequest(ctx, 200, '/x');
      const events = s.lens.store.getEvents();
      assert.equal(new Set(events.map((e) => e.info.fingerprint)).size, 1);
      assert.ok(events.every((e) => e.patternsUnreadable === true));
      const snap = s.lens.snapshot();
      assert.ok(!json(snap).includes(C));
      assert.deepEqual(snap.warnings.filter((w) => w.kind === 'possible-n-plus-one' || w.kind === 'repeated-identical-query'), []);
    } finally {
      s.stop();
      s.lens.close();
      await c.end();
    }
  });

  it('negative control: with no bracket outside a literal, every mode keeps the statement\'s shape and no value', async () => {
    for (const mode of flags) {
      const c = await mysql.createConnection(config);
      await c.query('SET sql_mode = ?', [mode]);
      const s = setup();
      try {
        const { ctx, accepted, returned } = await run(s, c, `SELECT '[${C}]' AS a, JSON_VALUE('[1]', '$[0]') AS b`);
        assert.equal(accepted, true, mode);
        assert.ok(returned.includes(C), mode);
        assert.equal(s.lens.store.getEvents().at(-1)?.info.sql, 'SELECT ? AS a, JSON_VALUE(?, ?) AS b', mode);
        assert.ok(!s.lens.store.getEvents().at(-1)?.info.structureWithheld, mode);
        assert.ok(!(await allOutputs(s, ctx)).includes(C), mode);
      } finally {
        s.stop();
        s.lens.close();
        await c.end();
      }
    }
  });
});

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import mysql from 'mysql2/promise';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { DashboardHandler, SQLOrbit, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { instrumentDrizzle } from '@sqlorbit/drizzle';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { instrumentPg } from '@sqlorbit/pg';
import { FAMILY_SKIP, PG_SKIP_REASON, SKIP_REASON, detectServer, randomToken, silentLogger, testDb, testPg, type ServerInfo } from '../support/db';

/**
 * SRC-01, fail-closed normalization, on real engines. Each statement goes through a real driver and adapter. The server proves the word is a value
 * (it reads it back, or a real module receives it), and then no diagnostic output may hold it. These forms all leaked before the fix: every one is a
 * statement the rules there did not recognize.
 */
const M = 'zqfailclosedmark';
const TOKEN = randomToken();
const api = (route: DashboardRoute, param?: string): DashboardRequest => ({ route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, ...(param === undefined ? {} : { param }) });

function setup() {
  const lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
  const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined }, apiRateLimit: { burst: 100000, perSecond: 100000 } });
  const outputs = async (requestId: string) => {
    const snapshot = lens.snapshot();
    const responses = [await handler.handle(api('api-snapshot')), await handler.handle(api('api-request', requestId))];
    for (const f of snapshot.fingerprints) responses.push(await handler.handle(api('api-fingerprint', f.fingerprint)));
    for (const r of responses) assert.equal(r.status, 200);
    return {
      events: JSON.stringify(lens.store.getEvents().map((e) => ({ info: e.info, engine: e.engine }))),
      snapshot: JSON.stringify(snapshot),
      request: JSON.stringify(lens.request(requestId)),
      fingerprints: JSON.stringify(snapshot.fingerprints.map((f) => lens.fingerprint(f.fingerprint))),
      api: responses.map((r) => r.body.toString()).join('\n'),
    };
  };
  const holding = (o: Record<string, string>, word: string) => Object.entries(o).filter(([, v]) => v.includes(word)).map(([k]) => k);
  return { lens, outputs, holding };
}

const pgConf = testPg();
describe('fail closed: live PostgreSQL through @sqlorbit/pg', { skip: pgConf ? false : PG_SKIP_REASON }, () => {
  let admin: pg.Client;
  let client: pg.Client;
  let role: string;
  let db: string;
  const stored = async () => JSON.stringify([(await admin.query('SELECT setconfig FROM pg_db_role_setting')).rows, (await admin.query('SELECT proconfig FROM pg_proc WHERE proconfig IS NOT NULL')).rows]).includes(M);
  const clear = async () => {
    await admin.query(`ALTER ROLE "${role}" RESET ALL`);
    await admin.query(`ALTER ROLE "${role}" IN DATABASE "${db}" RESET ALL`);
    await admin.query(`ALTER DATABASE "${db}" RESET ALL`);
    await admin.query('ALTER FUNCTION fc_s.atomic() RESET ALL');
    await admin.query('DROP FUNCTION IF EXISTS fc_s.f2()');
    await admin.query('DROP FUNCTION IF EXISTS fc_f3()');
  };

  before(async () => {
    admin = new pg.Client(pgConf!);
    client = new pg.Client(pgConf!);
    await admin.connect();
    await client.connect();
    role = pgConf!.user;
    db = pgConf!.database;
    await admin.query('CREATE SCHEMA IF NOT EXISTS fc_s');
    await admin.query(`CREATE OR REPLACE FUNCTION fc_s.atomic() RETURNS int LANGUAGE sql AS 'select 1'`);
    await admin.query('DROP TYPE IF EXISTS fc_s.atomic CASCADE');
  });
  after(async () => {
    await clear();
    await admin.query('DROP SCHEMA fc_s CASCADE');
    await client.end();
    await admin.end();
  });

  const leaked = () => [
    `ALTER ROLE U&"${role}" SET app.fc = ${M}`, `ALTER USER U&"${role}" SET app.fc TO "${M}"`, `ALTER ROLE U&"${role}" UESCAPE '!' SET app.fc = ${M}`, `ALTER ROLE U&"${role}" IN DATABASE "${db}" SET app.fc = ${M}`, `ALTER ROLE "${role}" IN DATABASE U&"${db}" SET app.fc = ${M}`, `ALTER DATABASE U&"${db}" SET app.fc = ${M}`,
    `ALTER/**/ROLE/**/U&"${role}"/**/SET/**/"app.fc"/**/=/**/U&"${M}"`, `ALTER ROLE U&"${role}" SET schema.x = ${M}`, `ALTER DATABASE U&"${db}" SET tablespace.x = ${M}`, `ALTER DATABASE U&"${db}" SET constraints.x TO ${M}`,
    `ALTER FUNCTION fc_s.atomic() SET app.fc = ${M}`, `ALTER FUNCTION fc_s.atomic SET app.fc TO "${M}"`, `ALTER ROUTINE fc_s.atomic() SET app.fc = ${M}`, `ALTER FUNCTION "fc_s".atomic() SET schema.x = ${M}`, `CREATE OR REPLACE FUNCTION fc_s.atomic() RETURNS int LANGUAGE sql SET app.fc = ${M} AS 'select 1'`, `CREATE FUNCTION fc_s.f2() RETURNS int LANGUAGE sql SET app.fc = ${M} AS 'select 1'`,
    `CREATE FUNCTION fc_f3() RETURNS int LANGUAGE sql SET app.fc = ${M} BEGIN ATOMIC SELECT 1; SELECT 2; END`,
  ];

  it('the server stores the word, and no output holds it', async () => {
    let storedCount = 0;
    for (const sql of leaked()) {
      await clear();
      const { lens, outputs, holding } = setup();
      const off = instrumentPg(client, lens);
      const ctx = lens.beginRequest('GET', '/t');
      await lens.context.run(ctx, () => client.query(sql));
      lens.endRequest(ctx, 200, '/t');
      off();
      if (await stored()) storedCount++;
      else assert.fail(`the server did not store the word: ${sql}`);
      assert.equal(lens.store.getEvents().length, 1, sql);
      assert.equal(lens.store.getEvents()[0]!.success, true, sql);
      assert.deepEqual(holding(await outputs(ctx.id), M), [], sql);
      lens.close();
    }
    assert.equal(storedCount, leaked().length);
  });

  it('negative control: the search sees a word that is kept, in every output', async () => {
    const { lens, outputs, holding } = setup();
    const off = instrumentPg(client, lens);
    const ctx = lens.beginRequest('GET', '/t');
    await lens.context.run(ctx, () => client.query(`SELECT 1 AS ${M}`));
    lens.endRequest(ctx, 200, '/t');
    off();
    assert.deepEqual(holding(await outputs(ctx.id), M).sort(), ['api', 'events', 'fingerprints', 'request', 'snapshot']);
    lens.close();
  });

  it('a withheld statement is still counted, timed and attributed to its request', async () => {
    await clear();
    const { lens } = setup();
    const off = instrumentPg(client, lens);
    const ctx = lens.beginRequest('GET', '/t');
    await lens.context.run(ctx, async () => {
      await client.query(`ALTER FUNCTION fc_s.atomic() SET app.fc = ${M}`);
      await client.query(`ALTER FUNCTION fc_s.atomic() SET app.fc = ${M}x`);
      await client.query('SELECT 1 AS a');
    });
    lens.endRequest(ctx, 200, '/t');
    off();
    const details = lens.request(ctx.id)!;
    assert.equal(details.request.queryCount, 3);
    const rows = lens.snapshot().fingerprints;
    const withheld = rows.find((r) => r.structureWithheld)!;
    assert.equal(withheld.count, 2);
    assert.equal(withheld.statementType, 'DDL');
    assert.ok(withheld.totalMs >= 0);
    assert.equal(rows.find((r) => !r.structureWithheld)!.sql, 'SELECT ? AS a');
    lens.close();
  });
});

const myConf = testDb();
const connect = () => mysql.createConnection({ host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database, multipleStatements: true });

/**
 * Runs `sql` on `c` inside a request with a fresh SQLOrbit and @sqlorbit/mysql2, then hands the outputs to `check`. The instrumentation and the
 * SQLOrbit are released whether the statement or an assertion fails, so a failure leaves no subscriber behind for the next statement.
 */
async function throughMysql2(c: mysql.Connection, sql: string, check: (o: { holding: (word: string) => Promise<string[]> }) => Promise<void>) {
  const { lens, outputs, holding } = setup();
  const off = instrumentMysql2(lens);
  try {
    const ctx = lens.beginRequest('GET', '/t');
    try {
      await lens.context.run(ctx, () => c.query(sql));
    } finally {
      lens.endRequest(ctx, 200, '/t');
      off();
    }
    await check({ holding: async (word) => holding(await outputs(ctx.id), word) });
  } finally {
    off();
    lens.close();
  }
}

describe('fail closed: live MariaDB through @sqlorbit/mysql2', { skip: myConf ? false : SKIP_REASON }, () => {
  let server: ServerInfo;
  before(async () => {
    server = await detectServer(myConf!);
  });

  it('executable comments and options around DDL, and routines, keep nothing the server took as a value', async (t) => {
    if (server.family !== 'mariadb') return t.skip(FAMILY_SKIP.mariadbTableOptions);
    const c = await connect();
    try {
      const showCreate = async (table: string) => JSON.stringify((await c.query(`SHOW CREATE TABLE ${table}`))[0]);
      const forms: Array<[string, string]> = [
        [`CREATE TABLE fc1 (a INT) myopt = ${M}`, 'fc1'], [`CREATE TABLE fc1 (a INT) myopt /*!=*/ ${M}`, 'fc1'], [`CREATE TABLE fc1 (a INT) /*!myopt =*/ ${M}`, 'fc1'], [`CREATE TABLE fc1 (a INT myopt = ${M})`, 'fc1'], [`CREATE TABLE fc1 (a INT myopt /*M!=*/ ${M})`, 'fc1'], [`CREATE TABLE fc1 (a INT, KEY (a) myopt := ${M})`, 'fc1'], [`SET STATEMENT sql_notes = 1 FOR CREATE TABLE fc1 (a INT) myopt = ${M}`, 'fc1'],
      ];
      for (const [sql, table] of forms) {
        await c.query(`DROP TABLE IF EXISTS fc1; SET SESSION sql_mode = 'IGNORE_BAD_TABLE_OPTIONS'`);
        await throughMysql2(c, sql, async ({ holding }) => {
          assert.ok((await showCreate(table)).includes(M), `the server did not store the word: ${sql}`);
          assert.deepEqual(await holding(M), [], sql);
        });
      }
    } finally {
      try {
        await c.query(`DROP TABLE IF EXISTS fc1; SET SESSION sql_mode = DEFAULT`);
      } finally {
        await c.end();
      }
    }
  });
});

describe('N-1, N-2: live MariaDB through @sqlorbit/mysql2, the review of an earlier development commit', { skip: myConf ? false : SKIP_REASON }, () => {
  let server: ServerInfo;
  before(async () => {
    server = await detectServer(myConf!);
  });

  it('a head in an executable comment, or a word that used to end the option scan: the server stores the word, and no output holds it', async (t) => {
    if (server.family !== 'mariadb') return t.skip(FAMILY_SKIP.mariadbTableOptions);
    const c = await connect();
    const reset = 'DROP TABLE IF EXISTS fn1, fn0, fn2, `select`, `as`; CREATE TABLE fn0 (a INT); SET SESSION sql_mode = \'IGNORE_BAD_TABLE_OPTIONS\'';
    const forms: Array<[string, string]> = [
      [`/*!CREATE*/ TABLE fn1 (a INT) myopt = ${M}`, 'fn1'], [`/*!CREATE OR REPLACE*/ TABLE fn1 (a INT) myopt = ${M}`, 'fn1'], [`/*!50000 CREATE*/ TABLE fn1 (a INT) myopt = ${M}`, 'fn1'], [`/*M!CREATE*/ TABLE fn1 (a INT) myopt = ${M}`, 'fn1'], [`/*!CREATE OR*/ REPLACE TABLE fn1 (a INT) myopt = ${M}`, 'fn1'], [`/*!ALTER*/ TABLE fn0 myopt = ${M}`, 'fn0'],
      [`CREATE TABLE ${myConf?.database}.select (a INT) myopt = ${M}`, '`select`'], [`CREATE TABLE ${myConf?.database}.as (a INT) myopt = ${M}`, '`as`'], [`ALTER TABLE fn0 ADD COLUMN b INT AS (a + 1) VIRTUAL, myopt = ${M}`, 'fn0'], [`ALTER TABLE fn0 RENAME AS fn2, myopt = ${M}`, 'fn2'],
    ];
    try {
      for (const [sql, table] of forms) {
        await c.query(reset);
        await throughMysql2(c, sql, async ({ holding }) => {
          assert.ok(JSON.stringify((await c.query(`SHOW CREATE TABLE ${table}`))[0]).includes(M), `the server did not store the word: ${sql}`);
          assert.deepEqual(await holding(M), [], sql);
        });
      }
    } finally {
      try {
        await c.query('DROP TABLE IF EXISTS fn1, fn0, fn2, `select`, `as`; SET SESSION sql_mode = DEFAULT');
      } finally {
        await c.end();
      }
    }
  });
});

/**
 * The MySQL counterpart of the two MariaDB tests above. MySQL has no IGNORE_BAD_TABLE_OPTIONS, but it stores the bare word given as
 * SECONDARY_ENGINE without checking that such an engine exists (MySQL 8.0 and 8.4, verified in the internal MySQL 8 verification records):
 * the same proof that the server took the word as a value, through the same heads, executable comments and reserved-word table names.
 */
describe('fail closed: live MySQL through @sqlorbit/mysql2', { skip: myConf ? false : SKIP_REASON }, () => {
  let server: ServerInfo;
  before(async () => {
    server = await detectServer(myConf!);
  });

  it('a table option the server stores as a bare word, behind executable comments and option heads: no output holds it', async (t) => {
    if (server.family !== 'mysql') return t.skip(FAMILY_SKIP.mysqlTableOption);
    const c = await connect();
    const reset = 'DROP TABLE IF EXISTS fm1, fm0, fm2, `select`, `as`; CREATE TABLE fm0 (a INT)';
    const forms: Array<[string, string]> = [
      [`CREATE TABLE fm1 (a INT) SECONDARY_ENGINE = ${M}`, 'fm1'], [`CREATE TABLE fm1 (a INT) SECONDARY_ENGINE ${M}`, 'fm1'], [`CREATE TABLE fm1 (a INT) SECONDARY_ENGINE = \`${M}\``, 'fm1'], [`CREATE TABLE fm1 (a INT) SECONDARY_ENGINE = "${M}"`, 'fm1'],
      [`CREATE TABLE fm1 (a INT) ENGINE = InnoDB, SECONDARY_ENGINE ${M}`, 'fm1'], [`CREATE TABLE fm1 (a INT) SECONDARY_ENGINE /*!=*/ ${M}`, 'fm1'], [`CREATE TABLE fm1 (a INT) /*!SECONDARY_ENGINE =*/ ${M}`, 'fm1'], [`CREATE TABLE fm1 (a INT) /*!80000 SECONDARY_ENGINE = ${M} */`, 'fm1'],
      [`/*!CREATE*/ TABLE fm1 (a INT) SECONDARY_ENGINE = ${M}`, 'fm1'], [`/*!50000 CREATE*/ TABLE fm1 (a INT) SECONDARY_ENGINE = ${M}`, 'fm1'], [`/*!ALTER*/ TABLE fm0 SECONDARY_ENGINE = ${M}`, 'fm0'],
      [`CREATE TABLE ${myConf?.database}.select (a INT) SECONDARY_ENGINE = ${M}`, '`select`'], [`CREATE TABLE ${myConf?.database}.as (a INT) SECONDARY_ENGINE = ${M}`, '`as`'], [`ALTER TABLE fm0 ADD COLUMN b INT AS (a + 1) VIRTUAL, SECONDARY_ENGINE = ${M}`, 'fm0'], [`ALTER TABLE fm0 RENAME AS fm2, SECONDARY_ENGINE = ${M}`, 'fm2'],
    ];
    try {
      for (const [sql, table] of forms) {
        await c.query(reset);
        await throughMysql2(c, sql, async ({ holding }) => {
          assert.ok(JSON.stringify((await c.query(`SHOW CREATE TABLE ${table}`))[0]).includes(M), `the server did not store the word: ${sql}`);
          assert.deepEqual(await holding(M), [], sql);
        });
      }
    } finally {
      try {
        await c.query('DROP TABLE IF EXISTS fm1, fm0, fm2, `select`, `as`');
      } finally {
        await c.end();
      }
    }
  });
});

/**
 * Part (e) of the internal MySQL 8 probe, made permanent, on MariaDB and MySQL alike: statements the server
 * rejects with a sentinel in their text, a sentinel bound as a parameter, a sentinel the server returns from an executable comment, and a
 * session variable the server stores as a bare word. The server proves what it did with each; no output may hold either word.
 */
describe('fail closed: failed statements, bound parameters and executable comments through @sqlorbit/mysql2', { skip: myConf ? false : SKIP_REASON }, () => {
  const SENTINEL = 'zqsentinel31337';
  let server: ServerInfo;
  before(async () => {
    server = await detectServer(myConf!);
  });

  it('nothing the server rejected, bound, returned or stored is in any output', async () => {
    // A variable this family stores as a bare word (the D3 tests in redaction-differential.test.ts use the same two).
    const variable = server.family === 'mariadb' ? 'default_master_connection' : 'session_track_system_variables';
    const c = await connect();
    const { lens, outputs, holding } = setup();
    const off = instrumentMysql2(lens);
    try {
      const ctx = lens.beginRequest('GET', '/t');
      const seen: Record<string, unknown> = {};
      try {
        await lens.context.run(ctx, async () => {
          await c.query(`SET SESSION ${variable} = ${M}`);
          seen.stored = (await c.query(`SELECT @@session.${variable} AS v`))[0];
          seen.select = await c.query(`SELECT * FROM no_such_table_zq WHERE secret = '${SENTINEL}'`).then(() => 'accepted', (e: { code?: string }) => e.code);
          seen.insert = await c.query(`INSERT INTO no_such_table_zq VALUES ('${SENTINEL}')`).then(() => 'accepted', (e: { code?: string }) => e.code);
          seen.syntax = await c.query(`SELEC '${SENTINEL}'`).then(() => 'accepted', (e: { code?: string }) => e.code);
          seen.comment = (await c.query({ sql: `SELECT 1 /*!50000 , '${SENTINEL}' */ AS a`, rowsAsArray: true }))[0];
          seen.bound = (await c.execute('SELECT ? AS a', [SENTINEL]))[0];
          seen.boundFailed = await c.execute('SELECT * FROM no_such_table_zq WHERE secret = ?', [SENTINEL]).then(() => 'accepted', (e: { code?: string }) => e.code);
        });
      } finally {
        lens.endRequest(ctx, 200, '/t');
        off();
        await c.query(`SET SESSION ${variable} = DEFAULT`);
      }
      // What the server did with each word.
      assert.ok(JSON.stringify(seen.stored).includes(M), 'the server stores the bare word');
      assert.deepEqual([seen.select, seen.insert, seen.syntax, seen.boundFailed], ['ER_NO_SUCH_TABLE', 'ER_NO_SUCH_TABLE', 'ER_PARSE_ERROR', 'ER_NO_SUCH_TABLE']);
      assert.deepEqual(seen.comment, [[1, SENTINEL]], 'the server ran the executable comment');
      assert.deepEqual(seen.bound, [{ a: SENTINEL }], 'the server received the bound value');
      const events = lens.store.getEvents();
      assert.equal(events.length, 8, 'every statement is recorded');
      assert.equal(events.filter((e) => !e.success).length, 4, 'the four failures are recorded as failures');
      assert.deepEqual(await holding(await outputs(ctx.id), SENTINEL), []);
      assert.deepEqual(await holding(await outputs(ctx.id), M), []);
    } finally {
      off();
      lens.close();
      await c.end();
    }
  });
});

describe('fail closed: live SQLite with a real virtual table module, through @sqlorbit/drizzle', () => {
  it('the module receives the word, and no output holds it', async () => {
    for (const sql of [`CREATE VIRTUAL TABLE v USING fcmod(Server=h;Password=${M})`, `CREATE VIRTUAL TABLE v USING fcmod(a; ${M})`, `CREATE VIRTUAL TABLE v USING fcmod(;${M})`, `CREATE VIRTUAL TABLE v USING fcmod(a, b; c, ${M})`, `CREATE VIRTUAL TABLE v USING fcmod(a (b; ${M}) c)`, `CREATE VIRTUAL TABLE IF NOT EXISTS main.v USING fcmod(k; [${M}])`, 'CREATE VIRTUAL TABLE v USING fcmod(k; `' + M + '`)', `create virtual table v using fcmod(a /*c*/ ; /*c*/ p = "${M}")`]) {
      const { lens, outputs, holding } = setup();
      const db = new Database(':memory:');
      const received: unknown[] = [];
      (db as unknown as { table: (n: string, f: (...a: string[]) => object) => void }).table('fcmod', (...args: string[]) => {
        received.push(args);
        return { columns: ['x'], *rows() { yield { x: 1 }; } };
      });
      instrumentDrizzle(drizzle(db), lens);
      const ctx = lens.beginRequest('GET', '/t');
      lens.context.run(ctx, () => db.prepare(sql).run());
      lens.endRequest(ctx, 200, '/t');
      assert.ok(JSON.stringify(received).includes(M), `the module did not receive the word: ${sql}`);
      assert.equal(lens.store.getEvents().length, 1, sql);
      assert.deepEqual(holding(await outputs(ctx.id), M), [], sql);
      lens.close();
      db.close();
    }
  });

  it('a built-in tokenizer past a ";" reads the word as its delimiters, and no output holds it', async () => {
    const { lens, outputs, holding } = setup();
    const db = new Database(':memory:');
    instrumentDrizzle(drizzle(db), lens);
    const sql = `CREATE VIRTUAL TABLE v USING fts4(a, tokenize=simple x; ${M})`;
    const ctx = lens.beginRequest('GET', '/t');
    lens.context.run(ctx, () => db.prepare(sql).run());
    lens.endRequest(ctx, 200, '/t');
    db.exec(`INSERT INTO v VALUES ('hello${M[0]}world')`);
    assert.equal((db.prepare(`SELECT count(*) c FROM v WHERE a MATCH 'world'`).get() as { c: number }).c, 1, 'the delimiter took effect');
    assert.deepEqual(holding(await outputs(ctx.id), M), []);
    lens.close();
    db.close();
  });
});

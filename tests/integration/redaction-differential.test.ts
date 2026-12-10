import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import mysql from 'mysql2/promise';
import Database from 'better-sqlite3';
import { dialectForEngine, normalizeSql } from '@sqlorbit/core';
import { FAMILY_SKIP, PG_SKIP_REASON, SKIP_REASON, detectServer, testDb, testPg, type ServerInfo } from '../support/db';

/**
 * Differential redaction test (security assessment SA-01): each statement runs on the real server,
 * which proves it is valid and shows how the server lexes it; then normalizeSql must keep none of
 * the marker text. `inResult` markers are literals the server returns as data; the others are
 * comment text the server ignores.
 */
interface Case {
  id: string;
  sql: string;
  marker: string;
  /** The server returns the marker (or its number) as a value: it was lexed as a literal. */
  inResult: boolean;
  setup?: string[];
  /** Grammar only MariaDB has: on MySQL the case is skipped, and the MySQL lexing cases below cover the same construct as MySQL reads it. */
  mariadbOnly?: Parameters<typeof FAMILY_SKIP.mariadbGrammar>[0];
}

const PG_CASES: Case[] = [
  { id: 'cr-comment', sql: "SELECT 1 AS a -- note\r, 'abc\n LEAKMARK' AS b", marker: 'LEAKMARK', inResult: true },
  { id: 'dollar-in-ident', sql: "SELECT a$b$, '$b$ LEAKMARK' AS v FROM (SELECT 1 AS a$b$) s", marker: 'LEAKMARK', inResult: true },
  { id: 'dollar-in-ident-empty', sql: "SELECT x$$, '$$ LEAKMARK' AS v FROM (SELECT 1 AS x$$) s", marker: 'LEAKMARK', inResult: true },
  { id: 'abs-int', sql: 'SELECT @31337 AS v', marker: '31337', inResult: true },
  { id: 'abs-dec', sql: 'SELECT @.31337 AS v', marker: '31337', inResult: true },
  { id: 'abs-where', sql: 'SELECT x FROM (SELECT -31337 AS x) t WHERE @x = @31337', marker: '31337', inResult: true },
  { id: 'e-after-dollar-ident', sql: "SELECT a$e'\\', 'LEAKMARK' AS v", marker: 'LEAKMARK', inResult: true, setup: ['CREATE DOMAIN a$e AS text'] },
  { id: 'nbsp-e', sql: "SELECT  E'\\', 'LEAKMARK' AS v", marker: 'LEAKMARK', inResult: true, setup: ['CREATE DOMAIN " e" AS text'] },
  {
    id: 'backtick-operator',
    sql: "SELECT 1 ` 2 AS a, 'LEAKMARK' AS b, 3 ` 4 AS c",
    marker: 'LEAKMARK',
    inResult: true,
    setup: ['CREATE OPERATOR ` (LEFTARG = int4, RIGHTARG = int4, FUNCTION = int4pl)'],
  },
];

const MARIADB_CASES: Case[] = [
  { id: 'decimal-and', sql: 'SELECT * FROM (SELECT 1 AS id, 40000 AS price) t WHERE price > 31337.5AND id = 1', marker: '31337', inResult: false },
  { id: 'decimal-word', sql: 'SELECT 31337.5x', marker: '31337', inResult: true },
  { id: 'exp-word', sql: 'SELECT 31337e2x', marker: '31337', inResult: true },
  { id: 'exp-sign-word', sql: 'SELECT 31337e+2x', marker: '31337', inResult: true },
  { id: 'dot-dec-word', sql: 'SELECT .31337x', marker: '31337', inResult: true },
  { id: 'del-comment', sql: 'SELECT 1 --\x7f LEAKMARK\n AS a', marker: 'LEAKMARK', inResult: false },
  { id: 'M-exec', sql: "SELECT 1 /*M!, '*/ LEAKMARK' */ AS a", marker: 'LEAKMARK', inResult: true, mariadbOnly: 'executable comment M!' },
  { id: 'M-exec-ver', sql: "SELECT 1 /*M!100000 , '*/ LEAKMARK' */ AS a", marker: 'LEAKMARK', inResult: true, mariadbOnly: 'executable comment M!' },
  { id: 'bang-exec', sql: "SELECT 1 /*!, '*/ LEAKMARK' */ AS a", marker: 'LEAKMARK', inResult: true },
  { id: 'exec-hash', sql: 'SELECT 1 /*!, 2 # */ LEAKMARK\n */ AS a', marker: 'LEAKMARK', inResult: false },
  { id: 'exec-dash', sql: 'SELECT 1 /*!, 2 -- */ LEAKMARK\n */ AS a', marker: 'LEAKMARK', inResult: false },
  { id: 'M-exec-hash', sql: 'SELECT 1 /*M!, 2 # */ LEAKMARK\n */ AS a', marker: 'LEAKMARK', inResult: false, mariadbOnly: 'executable comment M!' },
  { id: 'hash-cr', sql: "SELECT 1 AS a # note\r, 'x\n , 'LEAKMARK' AS b", marker: 'LEAKMARK', inResult: true },
];

const SQLITE_CASES: Case[] = [
  { id: 'bracket-apos', sql: "SELECT [a'b], 'LEAKMARK' AS v FROM t", marker: 'LEAKMARK', inResult: true },
  { id: 'bracket-dq-from', sql: `SELECT * FROM [a"b], t WHERE x = 'LEAKMARK' AND "c" = 1`, marker: 'LEAKMARK', inResult: true },
  { id: 'dollar-param', sql: "SELECT $a$, '$a$ LEAKMARK' AS v", marker: 'LEAKMARK', inResult: true },
  { id: 'cr-comment', sql: "SELECT 1 AS a -- note\r, 'x\n , 'LEAKMARK' AS b", marker: 'LEAKMARK', inResult: true },
];

function assertRedacted(engine: string, c: Case, serverResult: string): void {
  if (c.inResult) assert.ok(serverResult.includes(c.marker), `${c.id}: the server did not return the marker as data: ${serverResult}`);
  const out = normalizeSql(c.sql, { dialect: dialectForEngine(engine) });
  assert.ok(!JSON.stringify(out).includes(c.marker), `${c.id}: ${JSON.stringify(c.sql)} -> ${out.sql}`);
}

const pgDb = testPg();
describe('redaction differential: PostgreSQL', { skip: pgDb ? false : PG_SKIP_REASON }, () => {
  let client: pg.Client;
  before(async () => {
    client = new pg.Client(pgDb!);
    await client.connect();
  });
  after(async () => client.end());

  for (const c of PG_CASES) {
    it(c.id, async () => {
      await client.query('BEGIN');
      try {
        for (const s of c.setup ?? []) await client.query(s);
        const r = await client.query({ text: c.sql, rowMode: 'array' });
        assertRedacted('postgres', c, JSON.stringify(r.rows));
      } finally {
        await client.query('ROLLBACK');
      }
    });
  }
});

const myDb = testDb();
/**
 * Independent report of 2026-11-03, finding V-2. A setting's value written as a bare word or a double-quoted token: the
 * server reads the value back, which proves it is a value; normalizeSql must not keep it.
 */
describe('redaction differential: PostgreSQL setting values (V-2)', { skip: pgDb ? false : PG_SKIP_REASON }, () => {
  const MARK = 'leakmark';
  let client: pg.Client;
  const setting = async () => (await client.query("SELECT current_setting('app.v2', true) AS v")).rows[0].v as string;
  const roleConfig = async () => JSON.stringify((await client.query('SELECT setconfig FROM pg_db_role_setting')).rows);
  before(async () => {
    client = new pg.Client(pgDb!);
    await client.connect();
  });
  after(async () => client.end());

  const inTransaction: Array<[string, () => Promise<string>]> = [
    [`SET app.v2 = ${MARK}`, setting],
    [`SET app.v2 TO ${MARK}`, setting],
    [`SET app.v2 = "${MARK}"`, setting],
    [`SET app.v2 = U&"${MARK}"`, setting],
    [`SET SESSION app.v2 TO ${MARK}`, setting],
    [`SET LOCAL app.v2 = ${MARK}`, setting],
    [`SET LOCAL app.v2 TO "${MARK}"`, setting],
    [`/* c */ set /* c */ app.v2 /* c */ = /* c */ ${MARK} -- c`, setting],
    [`ALTER ROLE CURRENT_USER SET app.v2 = ${MARK}`, roleConfig],
    [`ALTER ROLE CURRENT_USER SET app.v2 TO "${MARK}"`, roleConfig],
    [`ALTER USER CURRENT_USER SET app.v2 = ${MARK}`, roleConfig],
    [`ALTER ROLE ALL SET app.v2 = ${MARK}`, roleConfig],
  ];
  for (const [sql, read] of inTransaction) {
    it(sql, async () => {
      await client.query('BEGIN');
      try {
        await client.query(sql);
        assert.ok((await read()).includes(MARK), 'the server stores the value');
        assert.ok(!normalizeSql(sql, { dialect: dialectForEngine('postgres') }).sql.toLowerCase().includes(MARK), 'the value is not kept');
      } finally {
        await client.query('ROLLBACK');
      }
    });
  }

  it('ALTER DATABASE … SET', async () => {
    const name = (await client.query('SELECT current_database() AS d')).rows[0].d as string;
    const sql = `ALTER DATABASE "${name}" SET app.v2 = ${MARK}`;
    await client.query('BEGIN');
    try {
      await client.query(sql);
      assert.ok((await roleConfig()).includes(MARK));
      assert.ok(!normalizeSql(sql, { dialect: 'postgres' }).sql.toLowerCase().includes(MARK));
    } finally {
      await client.query('ROLLBACK');
    }
  });

  it('ALTER SYSTEM … SET (cannot run in a transaction; reset afterwards)', async () => {
    const sql = `ALTER SYSTEM SET app.v2 = ${MARK}`;
    try {
      await client.query(sql);
      const stored = await client.query("SELECT setting FROM pg_file_settings WHERE name = 'app.v2'");
      assert.ok(JSON.stringify(stored.rows).includes(MARK));
      assert.ok(!normalizeSql(sql, { dialect: 'postgres' }).sql.toLowerCase().includes(MARK));
    } finally {
      await client.query('ALTER SYSTEM RESET app.v2');
    }
  });

  it('CREATE FUNCTION … SET', async () => {
    const sql = `CREATE FUNCTION so_v2() RETURNS int LANGUAGE sql SET app.v2 = ${MARK} AS 'select 1'`;
    await client.query('BEGIN');
    try {
      await client.query(sql);
      const stored = await client.query("SELECT proconfig FROM pg_proc WHERE proname = 'so_v2'");
      assert.ok(JSON.stringify(stored.rows).includes(MARK));
      assert.ok(!normalizeSql(sql, { dialect: 'postgres' }).sql.toLowerCase().includes(MARK));
    } finally {
      await client.query('ROLLBACK');
    }
  });
});

const myConnect = (multipleStatements = false) => mysql.createConnection({ host: myDb!.host, port: myDb!.port, user: myDb!.username, password: myDb!.password, database: myDb!.database, multipleStatements });

/** The forms of D3: each assigns `mark` to the session variable `v`, the way an application could write it. */
const d3Statements = (v: string, mark: string) => [
  `SET ${v} = ${mark}`,
  `SET ${v} := ${mark}`,
  `SET SESSION ${v} = ${mark}`,
  `SET LOCAL ${v} = ${mark}`,
  `SET @@${v} = ${mark}`,
  `SET @@session.${v} = ${mark}`,
  `SET @@local.${v} := ${mark}`,
  `SET \`${v}\` = ${mark}`,
  `SET ${v} = \`${mark}\``,
  `SET ${v} = (${mark})`,
  `SET ${v} = ((${mark}))`,
  `SET ${v} = +${mark}`,
  `set ${v}=${mark}`,
  `/* c */ SET /* c */ ${v} /* c */ = /* c */ ${mark} /* c */`,
  `SET ${v} = -- c\n${mark}`,
  `SET ${v} = # c\n${mark}`,
  `SET @a = 1, ${v} = ${mark}`,
  `SET ${v} = ${mark}, @a = 1`,
  `SET autocommit = ON, SESSION ${v} = ${mark}`,
];

describe('redaction differential: MariaDB', { skip: myDb ? false : SKIP_REASON }, () => {
  let conn: mysql.Connection;
  let server: ServerInfo;
  before(async () => {
    server = await detectServer(myDb!);
    conn = await myConnect();
  });
  after(async () => conn.end());

  for (const c of MARIADB_CASES) {
    it(c.id, async (t) => {
      if (c.mariadbOnly && server.family !== 'mariadb') return t.skip(FAMILY_SKIP.mariadbGrammar(c.mariadbOnly));
      const [rows] = await conn.query({ sql: c.sql, rowsAsArray: true });
      assertRedacted('mariadb', c, JSON.stringify(rows));
    });
  }
});

/**
 * Lexing differential on MySQL and MariaDB alike (part (c) of the internal MySQL 8 probe, made permanent).
 * The two families read some of these differently, so each case states, per family, what the server does with the marker: returns it as
 * data (`value`), accepts the statement without returning it (`ignored`: a comment, a skipped executable comment, an optimizer hint, an
 * operator), or rejects the statement (`rejected`, which a failed-statement event can still carry). Whatever the server did, normalizeSql
 * must keep no marker. The expected readings were measured on MySQL 8.0.44 and 8.4.8 and MariaDB 11.4.13; a different reading fails the
 * test, since the confidentiality check is only as strong as the proof that the server took the text as a value.
 */
type Reading = 'value' | 'ignored' | 'rejected';
interface LexCase {
  id: string;
  sql: string;
  /** Text in the statement that normalizeSql must not keep. */
  marker: string;
  /** What the server returns when it reads the marker as a value, if not the marker itself (hex literals come back as bytes). */
  returned?: string;
  mysql: Reading | ((version: string) => Reading);
  mariadb: Reading;
}
const LM = 'LEAKMARK';
const LEX_CASES: LexCase[] = [
  // MySQL reads "/*M!" as a plain comment; MariaDB runs its content, which these two leave unbalanced.
  { id: 'M-bang-is-comment-on-mysql', sql: `SELECT 1 /*M! ${LM} */ AS a`, marker: LM, mysql: 'ignored', mariadb: 'rejected' },
  { id: 'M-bang-quote-is-comment-on-mysql', sql: `SELECT 1 /*M!, '*/, '${LM}' AS b`, marker: LM, mysql: 'value', mariadb: 'rejected' },
  { id: 'bang-exec', sql: `SELECT 1 /*!, '${LM}' */ AS a`, marker: LM, mysql: 'value', mariadb: 'value' },
  // MariaDB compares a versioned executable comment with 5.5.5, the version it reports to clients, so it skips 8.0's.
  { id: 'bang-ver-exec', sql: `SELECT 1 /*!80000 , '${LM}' */ AS a`, marker: LM, mysql: 'value', mariadb: 'ignored' },
  { id: 'bang-ver-skipped', sql: `SELECT 1 /*!99999 , '${LM}' */ AS a`, marker: LM, mysql: 'ignored', mariadb: 'ignored' },
  // MySQL 8.0 reads five digits (version 80000, then "0 , ..." is a syntax error); 8.4 reads six and skips version 800000.
  { id: 'bang-6digit', sql: `SELECT 1 /*!800000 , '${LM}' */ AS a`, marker: LM, mysql: (v) => (v.startsWith('8.0.') ? 'rejected' : 'ignored'), mariadb: 'ignored' },
  { id: 'hint-set-var', sql: 'SELECT /*+ SET_VAR(sort_buffer_size = 31337) */ 1 AS a', marker: '31337', mysql: 'ignored', mariadb: 'ignored' },
  { id: 'hint-comment-text', sql: `SELECT /*+ ${LM} */ 1 AS a`, marker: LM, mysql: 'ignored', mariadb: 'ignored' },
  { id: 'ctl-comment', sql: `SELECT 1 AS a --\x01 ${LM}`, marker: LM, mysql: 'ignored', mariadb: 'ignored' },
  { id: 'del-comment', sql: `SELECT 1 --\x7f ${LM}\n AS a`, marker: LM, mysql: 'ignored', mariadb: 'ignored' },
  { id: 'hash-comment', sql: `SELECT 1 AS a # ${LM}`, marker: LM, mysql: 'ignored', mariadb: 'ignored' },
  // "--" without a space is two minus signs: the server returns 31338. (The probe's informational expectation said otherwise.)
  { id: 'dash-no-space-is-minus', sql: 'SELECT 31337--1 AS a', marker: '31337', mysql: 'ignored', mariadb: 'ignored' },
  { id: 'backslash-quote', sql: String.raw`SELECT 'x\' ${LM}' AS a`, marker: LM, mysql: 'value', mariadb: 'value' },
  { id: 'doubled-quote', sql: `SELECT 'x'' ${LM}' AS a`, marker: LM, mysql: 'value', mariadb: 'value' },
  { id: 'dq-string', sql: `SELECT "${LM}" AS a`, marker: LM, mysql: 'value', mariadb: 'value' },
  { id: 'adjacent-strings', sql: `SELECT 'a' '${LM}' AS a`, marker: LM, mysql: 'value', mariadb: 'value' },
  { id: 'introducer', sql: `SELECT _utf8mb4'${LM}' AS a`, marker: LM, mysql: 'value', mariadb: 'value' },
  { id: 'n-string', sql: `SELECT N'${LM}' AS a`, marker: LM, mysql: 'value', mariadb: 'value' },
  { id: 'hex', sql: "SELECT X'4C45414B4D41524B' AS a", marker: '4C45414B4D41524B', mysql: 'value', mariadb: 'value' },
  { id: 'hex-0x', sql: 'SELECT 0x4C45414B4D41524B AS a', marker: '4C45414B4D41524B', mysql: 'value', mariadb: 'value' },
  { id: 'bit', sql: "SELECT b'0100110001000101' AS a", marker: '0100110001000101', returned: '4C45', mysql: 'value', mariadb: 'value' },
  { id: 'decimal-word', sql: 'SELECT 31337.5x', marker: '31337', mysql: 'value', mariadb: 'value' },
  { id: 'exp-word', sql: 'SELECT 31337e2x', marker: '31337', mysql: 'value', mariadb: 'value' },
  { id: 'backtick-ident-with-quote', sql: "SELECT 1 AS `a'b`, '" + LM + "' AS c", marker: LM, mysql: 'value', mariadb: 'value' },
  { id: 'multibyte', sql: `SELECT 'ä€😀 ${LM}' AS a`, marker: LM, mysql: 'value', mariadb: 'value' },
  { id: 'json-path', sql: `SELECT JSON_EXTRACT('{"k":"${LM}"}', '$.k') AS a`, marker: LM, mysql: 'value', mariadb: 'value' },
  // The server compares the literal and returns 1: the literal is a value it does not return.
  { id: 'regexp', sql: `SELECT '${LM}' REGEXP '^L' AS a`, marker: LM, mysql: 'ignored', mariadb: 'ignored' },
];

describe('redaction differential: MySQL and MariaDB lexing (MySQL 8 probe)', { skip: myDb ? false : SKIP_REASON }, () => {
  let conn: mysql.Connection;
  let server: ServerInfo;
  before(async () => {
    server = await detectServer(myDb!);
    conn = await myConnect();
  });
  after(async () => conn.end());

  // Buffers (hex and bit literals) as upper-case hex, so the returned bytes can be compared with the literal.
  const serialize = (rows: unknown) => JSON.stringify(rows, (_k, x: unknown) => (x && typeof x === 'object' && (x as { type?: unknown }).type === 'Buffer' ? Buffer.from((x as { data: number[] }).data).toString('hex').toUpperCase() : x));
  for (const c of LEX_CASES) {
    it(c.id, async () => {
      const expected = server.family === 'mariadb' ? c.mariadb : typeof c.mysql === 'function' ? c.mysql(server.version) : c.mysql;
      if (expected === 'rejected') {
        await assert.rejects(conn.query({ sql: c.sql, rowsAsArray: true }), { code: 'ER_PARSE_ERROR' }, `${c.id}: ${server.version} accepted it`);
      } else {
        const [rows] = await conn.query({ sql: c.sql, rowsAsArray: true });
        const returned = serialize(rows).toUpperCase().includes((c.returned ?? c.marker).toUpperCase());
        assert.equal(returned, expected === 'value', `${c.id}: ${server.version} returned ${serialize(rows)}`);
      }
      const out = JSON.stringify(normalizeSql(c.sql, { dialect: dialectForEngine(server.family) }));
      assert.ok(!out.toUpperCase().includes(c.marker.toUpperCase()), `${c.id}: ${JSON.stringify(c.sql)} -> ${out}`);
    });
  }
});

/**
 * Development finding D3. A system variable's value written as a bare word: the server reads the value back, which proves
 * it is a value; normalizeSql must not keep it. These run as the unprivileged test user, on a session variable. The GLOBAL
 * forms need root and are measured by an internal verification script, not published.
 */
describe('redaction differential: MariaDB system variable values (D3)', { skip: myDb ? false : SKIP_REASON }, () => {
  const MARK = 'leakmark';
  const V = 'default_master_connection';
  let conn: mysql.Connection;
  let server: ServerInfo;
  before(async () => {
    server = await detectServer(myDb!);
    conn = await myConnect();
  });
  after(async () => conn.end());

  for (const sql of d3Statements(V, MARK)) {
    it(sql, async (t) => {
      if (server.family !== 'mariadb') return t.skip(FAMILY_SKIP.mariadbVariable);
      await conn.query(`SET ${V} = DEFAULT`);
      await conn.query(sql);
      const [rows] = await conn.query(`SELECT @@session.${V} AS v`);
      assert.ok(JSON.stringify(rows).includes(MARK), 'the server stores the value');
      assert.ok(!normalizeSql(sql, { dialect: dialectForEngine('mariadb') }).sql.toLowerCase().includes(MARK), 'the value is not kept');
    });
  }
});

/**
 * D3 on MySQL. MySQL has no default_master_connection, and the variables MariaDB shares with it reject a bare word; session_track_system_variables
 * takes one (a list of variable names it does not check) and reads it back, on MySQL 8.0 and 8.4, as the unprivileged test user. The same forms
 * as the MariaDB tests above.
 */
describe('redaction differential: MySQL system variable values (D3)', { skip: myDb ? false : SKIP_REASON }, () => {
  const MARK = 'leakmark';
  const V = 'session_track_system_variables';
  let conn: mysql.Connection;
  let server: ServerInfo;
  before(async () => {
    server = await detectServer(myDb!);
    conn = await myConnect();
  });
  after(async () => {
    if (server.family === 'mysql') await conn.query(`SET ${V} = DEFAULT`);
    await conn.end();
  });

  for (const sql of d3Statements(V, MARK)) {
    it(sql, async (t) => {
      if (server.family !== 'mysql') return t.skip(FAMILY_SKIP.mysqlVariable);
      await conn.query(`SET ${V} = DEFAULT`);
      await conn.query(sql);
      const [rows] = await conn.query(`SELECT @@session.${V} AS v`);
      assert.ok(JSON.stringify(rows).includes(MARK), 'the server stores the value');
      assert.ok(!normalizeSql(sql, { dialect: dialectForEngine('mysql') }).sql.toLowerCase().includes(MARK), 'the value is not kept');
    });
  }
});

/**
 * Retest of an earlier development commit. Each statement is accepted by the server, which keeps the value; normalizeSql must not. On the code before the fix
 * every test here fails (internal verification records, not published).
 */
describe('redaction differential: PostgreSQL reserved words and kept words (retest)', { skip: pgDb ? false : PG_SKIP_REASON }, () => {
  const MARK = 'leakmark';
  let client: pg.Client;
  before(async () => {
    client = new pg.Client(pgDb!);
    await client.connect();
    await client.query("CREATE OR REPLACE FUNCTION so_retest() RETURNS int LANGUAGE sql AS 'select 1'");
  });
  after(async () => {
    await client.query('DROP FUNCTION IF EXISTS so_retest()');
    await client.query('ALTER ROLE CURRENT_USER RESET ALL');
    await client.end();
  });
  const norm = (sql: string) => normalizeSql(sql, { dialect: dialectForEngine('postgres') }).sql.toLowerCase();
  const session = async (name: string) => String((await client.query('SELECT current_setting($1, true) AS v', [name])).rows[0].v);
  const proconfig = async () => JSON.stringify((await client.query("SELECT proconfig FROM pg_proc WHERE proname = 'so_retest'")).rows);
  const roleConfig = async () => JSON.stringify((await client.query('SELECT setconfig FROM pg_db_role_setting')).rows);

  const statements: Array<[string, () => Promise<string>]> = [
    [`SET constraints.x = ${MARK}`, () => session('constraints.x')],
    [`SET constraints.x TO "${MARK}"`, () => session('constraints.x')],
    [`ALTER FUNCTION so_retest() SET schema.x = ${MARK}`, proconfig],
    [`ALTER FUNCTION so_retest() SET schema.x TO "${MARK}"`, proconfig],
    [`ALTER ROUTINE so_retest() SET schema.x = ${MARK}`, proconfig],
    [`ALTER FUNCTION so_retest() SET role.x = ${MARK}`, proconfig],
    [`ALTER FUNCTION so_retest() SET names.x = ${MARK}`, proconfig],
    [`ALTER FUNCTION so_retest() SET catalog.x = ${MARK}`, proconfig],
    [`ALTER FUNCTION so_retest() SET transaction.x = ${MARK}`, proconfig],
    [`ALTER FUNCTION so_retest() SET constraints.x = ${MARK}`, proconfig],
    [`ALTER ROLE CURRENT_USER SET constraints.x = ${MARK}`, roleConfig],
  ];
  for (const [sql, read] of statements) {
    it(sql, async () => {
      await client.query(sql);
      assert.ok((await read()).toLowerCase().includes(MARK), 'the server stores the value');
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    });
  }
  it('ALTER DATABASE … SET tablespace.x', async () => {
    const name = (await client.query('SELECT current_database() AS d')).rows[0].d as string;
    const sql = `ALTER DATABASE "${name}" SET tablespace.x = ${MARK}`;
    await client.query(sql);
    try {
      assert.ok((await roleConfig()).includes(MARK), 'the server stores the value');
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    } finally {
      await client.query(`ALTER DATABASE "${name}" RESET tablespace.x`);
    }
  });
  it('a value equal to a kept word is not kept, on a setting it does not belong to', async () => {
    for (const word of ['postgres', 'public', 'on', 'utc', 'hex', 'warning']) {
      const sql = `SET app.db_password = ${word}`;
      await client.query(sql);
      assert.equal(await session('app.db_password'), word, 'the server stores the value');
      assert.equal(norm(sql), 'set app.db_password = ?');
    }
  });
  it('a word kept for its own setting is a word the server enforces', async () => {
    await assert.rejects(client.query(`SET bytea_output = ${MARK}`));
    await assert.rejects(client.query(`SET enable_seqscan = ${MARK}`));
    await assert.rejects(client.query(`SET client_min_messages = ${MARK}`));
    assert.equal(norm('SET bytea_output = hex'), 'set bytea_output = hex');
  });
  it('the arguments of a trigger function', async () => {
    await client.query('CREATE TABLE IF NOT EXISTS so_retest_t (a int)');
    await client.query('CREATE OR REPLACE FUNCTION so_retest_tf() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$');
    try {
      for (const sql of [
        `CREATE OR REPLACE TRIGGER so_retest_tr AFTER INSERT ON so_retest_t FOR EACH ROW EXECUTE FUNCTION so_retest_tf(${MARK})`,
        `CREATE OR REPLACE TRIGGER so_retest_tr AFTER INSERT ON so_retest_t FOR EACH ROW EXECUTE PROCEDURE so_retest_tf("${MARK}", 1)`,
      ]) {
        await client.query(sql);
        const rows = (await client.query("SELECT encode(tgargs, 'escape') v FROM pg_trigger WHERE tgname = 'so_retest_tr'")).rows;
        assert.ok(JSON.stringify(rows).includes(MARK), 'the server stores the value');
        assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
      }
    } finally {
      await client.query('DROP TABLE IF EXISTS so_retest_t');
      await client.query('DROP FUNCTION IF EXISTS so_retest_tf()');
    }
  });
  it('a trigger inside CREATE SCHEMA', async () => {
    const sql = `CREATE SCHEMA so_retest_s CREATE TABLE so_retest_u (a int) CREATE TRIGGER so_retest_tr AFTER INSERT ON so_retest_u FOR EACH ROW EXECUTE FUNCTION public.so_retest_tf2(${MARK})`;
    await client.query('CREATE OR REPLACE FUNCTION so_retest_tf2() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$');
    try {
      await client.query(sql);
      const rows = (await client.query("SELECT encode(tgargs, 'escape') v FROM pg_trigger WHERE tgname = 'so_retest_tr'")).rows;
      assert.ok(JSON.stringify(rows).includes(MARK), 'the server stores the value');
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    } finally {
      await client.query('DROP SCHEMA IF EXISTS so_retest_s CASCADE');
      await client.query('DROP FUNCTION IF EXISTS so_retest_tf2()');
    }
  });
  it('an option name in double quotes', async () => {
    for (const name of ['"initcond"', 'U&"initcond"', 'U&"init\\0063ond"']) {
      const sql = `CREATE AGGREGATE so_retest_a (text) (sfunc = textcat, stype = text, ${name} = ${MARK})`;
      await client.query(sql);
      try {
        const rows = (await client.query("SELECT agginitval FROM pg_aggregate WHERE aggfnoid::text LIKE 'so_retest_a%'")).rows;
        assert.ok(JSON.stringify(rows).includes(MARK), 'the server stores the value');
        assert.ok(!norm(sql).includes(MARK), `the value is not kept: ${norm(sql)}`);
      } finally {
        await client.query('DROP AGGREGATE IF EXISTS so_retest_a(text)');
      }
    }
  });
  it("COPY's option values, in any spelling the server accepts", async () => {
    await client.query('CREATE TABLE IF NOT EXISTS so_retest_c (a int)');
    try {
      for (const sql of [`COPY so_retest_c TO STDOUT (NULL ${MARK})`, `COPY so_retest_c TO STDOUT ("null" ${MARK})`, `COPY so_retest_c TO STDOUT (NULL (${MARK}))`, `COPY so_retest_c TO STDOUT (NULL (s, ${MARK}))`]) {
        await client.query(sql);
        assert.ok(!norm(sql).includes(MARK), `the value is not kept: ${norm(sql)}`);
      }
    } finally {
      await client.query('DROP TABLE IF EXISTS so_retest_c');
    }
  });
  it('a definition option holding a type name', async () => {
    for (const value of [`s.${MARK}`, `${MARK}.third`, `SETOF ${MARK}`, `${MARK}[]`, `${MARK}(1)`]) {
      const sql = `CREATE AGGREGATE so_retest_a (text) (sfunc = textcat, stype = text, initcond = ${value})`;
      await client.query(sql);
      try {
        const rows = (await client.query("SELECT agginitval FROM pg_aggregate WHERE aggfnoid::text LIKE 'so_retest_a%'")).rows;
        assert.ok(JSON.stringify(rows).includes(MARK), 'the server stores the value');
        assert.ok(!norm(sql).includes(MARK), `the value is not kept: ${norm(sql)}`);
      } finally {
        await client.query('DROP AGGREGATE IF EXISTS so_retest_a(text)');
      }
    }
  });
  it('definition options holding text', async () => {
    const sql = `CREATE AGGREGATE so_retest_a (text) (sfunc = textcat, stype = text, msfunc = textcat, minvfunc = textcat, mstype = text, minitcond = ${MARK})`;
    await client.query(sql);
    try {
      const rows = (await client.query("SELECT aggminitval FROM pg_aggregate WHERE aggfnoid::text LIKE 'so_retest_a%'")).rows;
      assert.ok(JSON.stringify(rows).includes(MARK), 'the server stores the value');
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    } finally {
      await client.query('DROP AGGREGATE IF EXISTS so_retest_a(text)');
    }
  });
});

describe('redaction differential: MariaDB SET statements in any position (retest)', { skip: myDb ? false : SKIP_REASON }, () => {
  const MARK = 'leakmark';
  const V = 'default_master_connection';
  let conn: mysql.Connection;
  let server: ServerInfo;
  before(async () => {
    server = await detectServer(myDb!);
    conn = await myConnect(true);
  });
  // On MySQL, each group below that needs MariaDB's variable or grammar is skipped with its reason; the MySQL block after this one runs the
  // same positions with session_track_system_variables and MySQL's grammar.
  const onlyMariadb = (t: { skip: (reason: string) => void }, reason: string) => {
    if (server.family === 'mariadb') return false;
    t.skip(reason);
    return true;
  };
  after(async () => {
    await conn.query('DROP PROCEDURE IF EXISTS so_retest');
    await conn.query(`DROP PROCEDURE IF EXISTS ${myDb!.database}.\`load\``);
    await conn.end();
  });
  const norm = (sql: string) => normalizeSql(sql, { dialect: dialectForEngine('mariadb') }).sql.toLowerCase();
  const routine = async () => JSON.stringify((await conn.query('SELECT ROUTINE_DEFINITION d FROM INFORMATION_SCHEMA.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()'))[0]);
  const session = async () => JSON.stringify((await conn.query(`SELECT @@session.${V} AS v`))[0]);

  // In the routine's body, so it runs on no other session; the server keeps the text of the routine.
  const stored: string[] = [
    `CREATE OR REPLACE PROCEDURE so_retest() SET ${V} = ${MARK}`,
    `create or replace procedure so_retest() set ${V} = ${MARK}`,
    `CREATE OR REPLACE PROCEDURE so_retest() BEGIN DECLARE CONTINUE HANDLER FOR 1062 SET ${V} = ${MARK}; END`,
    `CREATE /*!OR REPLACE*/ PROCEDURE so_retest() SET ${V} = ${MARK}`,
    `CREATE OR REPLACE PROCEDURE so_retest() /*!SET*/ ${V} = ${MARK}`,
    `SET STATEMENT sql_notes = 1 FOR CREATE OR REPLACE PROCEDURE so_retest() SET ${V} = ${MARK}`,
    `CREATE OR /*!999999 x */ REPLACE PROCEDURE so_retest() SET ${V} = ${MARK}`,
    `CREATE OR REPLACE /*!999999 x */ PROCEDURE so_retest() SET ${V} = ${MARK}`,
  ];
  for (const sql of stored) {
    it(sql, async (t) => {
      if (onlyMariadb(t, FAMILY_SKIP.mariadbGrammar(/^SET STATEMENT /.test(sql) ? 'SET STATEMENT FOR' : 'CREATE OR REPLACE PROCEDURE'))) return;
      await conn.query('DROP PROCEDURE IF EXISTS so_retest');
      await conn.query(sql);
      assert.ok((await routine()).includes(MARK), 'the server stores the value');
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    });
  }
  it('a routine named like a statement with a SET clause', async (t) => {
    if (onlyMariadb(t, FAMILY_SKIP.mariadbVariable)) return;
    const sql = `CREATE PROCEDURE ${myDb!.database}.load() SET ${V} = ${MARK}`;
    await conn.query(sql);
    assert.ok((await routine()).includes(MARK), 'the server stores the value');
    assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    await conn.query(`DROP PROCEDURE ${myDb!.database}.\`load\``);
  });
  const executed: string[] = [
    `SET ${V} = /*!999999 , */ ${MARK} /*!999999 = */`,
    `SET ${V} = /*M!999999 , */ ${MARK} /*M!999999 = */`,
    `SET @@session.${V} = /*!999999 , */ ${MARK} /*!999999 := */`,
    `SET SESSION ${V} = /*!999999 , */ ${MARK} /*!999999 = 1 */`,
    `/*!SET*/ ${V} = ${MARK}`,
    `/*M!SET*/ ${V} = ${MARK}`,
    `/*!100000 SET */ ${V} = ${MARK}`,
    `/*!SET ${V}*/ = ${MARK}`,
    `/*!SET ${V} =*/ ${MARK}`,
    `SET ${V} /*!=*/ ${MARK}`,
    `SET /*!${V} =*/ ${MARK}`,
    `/*!999999 UPDATE t */ SET ${V} = ${MARK}`,
    `/*!999999 ( */ SET ${V} = ${MARK}`,
    // Skipped by the server, so what they hold must not make the value look like anything else.
    `SET ${V} = /*!999999 ; */ ${MARK}`,
    `SET ${V} /*!999999 ; */ = ${MARK}`,
    `SET ${V} = /*!999999 SELECT */ ${MARK}`,
    `SET /*!999999 ROLE */ ${V} = ${MARK}`,
    `SET /*!999999 RESOURCE GROUP */ ${V} = ${MARK}`,
    `SET sql_notes = 1 /*!999999 FOR UPDATE t */, ${V} = ${MARK}`,
    // Read by the server: a second statement.
  ];
  for (const sql of executed) {
    it(sql, async (t) => {
      if (onlyMariadb(t, FAMILY_SKIP.mariadbVariable)) return;
      await conn.query(`SET ${V} = DEFAULT`);
      await conn.query(sql);
      assert.ok((await session()).includes(MARK), 'the server stores the value');
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    });
  }
  // In force only for the one statement, so nothing is left to read afterwards; that the server accepts it is what is shown.
  for (const sql of [`SET STATEMENT /*!999999 = */ ${V} = ${MARK} FOR SELECT 1`, `SET STATEMENT ${V} = /*!999999 , */ ${MARK} /*!999999 = */ FOR SELECT 1`]) {
    it(sql, async (t) => {
      if (onlyMariadb(t, FAMILY_SKIP.mariadbGrammar('SET STATEMENT FOR'))) return;
      await conn.query(sql);
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    });
  }
  // A handler runs only when its condition arises; that the server accepts it with this value is what is shown.
  // MariaDB rejects these, as a syntax error; the value stays out all the same, since a rejected statement can be reported. They also run
  // on MySQL, which rejects them as well (it has no default_master_connection); the MySQL block below has the variable MySQL accepts.
  for (const sql of [`SELECT 1 /*!; SET ${V} =*/ ${MARK}`, `SET NAMES utf8mb4 /*!; SET ${V} =*/ ${MARK}`]) {
    it(sql, async () => {
      await assert.rejects(conn.query(sql));
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    });
  }
  const accepted: string[] = [
    `BEGIN NOT ATOMIC DECLARE CONTINUE HANDLER FOR 1062 SET ${V} = ${MARK}; SELECT 1; END`,
    `BEGIN NOT ATOMIC DECLARE EXIT HANDLER FOR SQLSTATE '23000' SET ${V} = ${MARK}; SELECT 1; END`,
    `BEGIN NOT ATOMIC DECLARE EXIT HANDLER FOR 1062, 1063 SET ${V} = ${MARK}; SELECT 1; END`,
  ];
  for (const sql of accepted) {
    it(sql, async (t) => {
      if (onlyMariadb(t, FAMILY_SKIP.mariadbGrammar('BEGIN NOT ATOMIC'))) return;
      await conn.query(sql);
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    });
  }
});

/**
 * The retest of an earlier development commit on MySQL: the same positions (a routine body, an executable or skipped comment around SET, a second statement,
 * a statement MySQL rejects) with session_track_system_variables, which MySQL stores as a bare word, and with MySQL's grammar where
 * MariaDB's has no MySQL form. MySQL has no CREATE OR REPLACE PROCEDURE: a routine is dropped first. MySQL 8.0 reads five digits after
 * "/*!", so the skipped comments use version 99999 (one 6-digit form shows that 8.0 skips it too). It has no SET STATEMENT … FOR (the
 * per-statement SET_VAR hint is the nearest, and is a lexing case above) and no anonymous BEGIN NOT ATOMIC block (the handlers are in a
 * routine body here). An event body is stored text as well.
 */
describe('redaction differential: MySQL SET statements in any position (retest)', { skip: myDb ? false : SKIP_REASON }, () => {
  const MARK = 'leakmark';
  const V = 'session_track_system_variables';
  let conn: mysql.Connection;
  let server: ServerInfo;
  before(async () => {
    server = await detectServer(myDb!);
    conn = await myConnect(true);
  });
  after(async () => {
    if (server.family === 'mysql') {
      await conn.query(`SET ${V} = DEFAULT`);
      await conn.query('DROP PROCEDURE IF EXISTS so_retest; DROP EVENT IF EXISTS so_retest');
      await conn.query(`DROP PROCEDURE IF EXISTS ${myDb!.database}.\`load\``);
    }
    await conn.end();
  });
  const onlyMysql = (t: { skip: (reason: string) => void }) => {
    if (server.family === 'mysql') return false;
    t.skip(FAMILY_SKIP.mysqlVariable);
    return true;
  };
  const norm = (sql: string) => normalizeSql(sql, { dialect: dialectForEngine('mysql') }).sql.toLowerCase();
  const stored = async () =>
    JSON.stringify([
      (await conn.query('SELECT ROUTINE_DEFINITION d FROM INFORMATION_SCHEMA.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()'))[0],
      (await conn.query('SELECT EVENT_DEFINITION d FROM INFORMATION_SCHEMA.EVENTS WHERE EVENT_SCHEMA = DATABASE()'))[0],
    ]);
  const session = async () => JSON.stringify((await conn.query(`SELECT @@session.${V} AS v`))[0]);

  // In the routine's (or event's) body, so it runs on no other session; the server keeps the text.
  const bodies: string[] = [
    `CREATE PROCEDURE so_retest() SET ${V} = ${MARK}`,
    `create procedure so_retest() set ${V} = ${MARK}`,
    `CREATE PROCEDURE so_retest() BEGIN DECLARE CONTINUE HANDLER FOR 1062 SET ${V} = ${MARK}; END`,
    `CREATE PROCEDURE so_retest() BEGIN DECLARE EXIT HANDLER FOR SQLSTATE '23000' SET ${V} = ${MARK}; SELECT 1; END`,
    `CREATE PROCEDURE so_retest() BEGIN DECLARE EXIT HANDLER FOR 1062, 1063 SET ${V} = ${MARK}; SELECT 1; END`,
    `CREATE /*!PROCEDURE*/ so_retest() SET ${V} = ${MARK}`,
    `CREATE PROCEDURE so_retest() /*!SET*/ ${V} = ${MARK}`,
    `CREATE /*!99999 x */ PROCEDURE so_retest() SET ${V} = ${MARK}`,
    `CREATE PROCEDURE /*!99999 x */ so_retest() SET ${V} = ${MARK}`,
    `CREATE DEFINER = CURRENT_USER PROCEDURE so_retest() SET ${V} = ${MARK}`,
    `CREATE EVENT so_retest ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO SET ${V} = ${MARK}`,
  ];
  for (const sql of bodies) {
    it(sql, async (t) => {
      if (onlyMysql(t)) return;
      await conn.query('DROP PROCEDURE IF EXISTS so_retest; DROP EVENT IF EXISTS so_retest');
      await conn.query(sql);
      assert.ok((await stored()).includes(MARK), 'the server stores the value');
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    });
  }
  it('a routine named like a statement with a SET clause', async (t) => {
    if (onlyMysql(t)) return;
    const sql = `CREATE PROCEDURE ${myDb!.database}.load() SET ${V} = ${MARK}`;
    await conn.query(`DROP PROCEDURE IF EXISTS ${myDb!.database}.\`load\``);
    await conn.query(sql);
    try {
      assert.ok((await stored()).includes(MARK), 'the server stores the value');
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    } finally {
      await conn.query(`DROP PROCEDURE ${myDb!.database}.\`load\``);
    }
  });
  const executed: string[] = [
    `SET ${V} = /*!99999 , */ ${MARK} /*!99999 = */`,
    // MySQL reads "/*M!" as a plain comment.
    `SET ${V} = /*M!99999 , */ ${MARK} /*M!99999 = */`,
    `SET @@session.${V} = /*!99999 , */ ${MARK} /*!99999 := */`,
    `SET SESSION ${V} = /*!99999 , */ ${MARK} /*!99999 = 1 */`,
    `SET ${V} = /*!999999 , */ ${MARK}`,
    `/*!SET*/ ${V} = ${MARK}`,
    `/*!80000 SET */ ${V} = ${MARK}`,
    `/*!SET ${V}*/ = ${MARK}`,
    `/*!SET ${V} =*/ ${MARK}`,
    `SET ${V} /*!=*/ ${MARK}`,
    `SET /*!${V} =*/ ${MARK}`,
    `/*!99999 UPDATE t */ SET ${V} = ${MARK}`,
    `/*!99999 ( */ SET ${V} = ${MARK}`,
    // Skipped by the server, so what they hold must not make the value look like anything else.
    `SET ${V} = /*!99999 ; */ ${MARK}`,
    `SET ${V} /*!99999 ; */ = ${MARK}`,
    `SET ${V} = /*!99999 SELECT */ ${MARK}`,
    `SET /*!99999 ROLE */ ${V} = ${MARK}`,
    `SET /*!99999 RESOURCE GROUP */ ${V} = ${MARK}`,
    `SET sql_notes = 1 /*!99999 FOR UPDATE t */, ${V} = ${MARK}`,
    `SET /*+ SET_VAR(sort_buffer_size = 1) */ ${V} = ${MARK}`,
  ];
  for (const sql of executed) {
    it(sql, async (t) => {
      if (onlyMysql(t)) return;
      await conn.query(`SET ${V} = DEFAULT`);
      await conn.query(sql);
      assert.ok((await session()).includes(MARK), 'the server stores the value');
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    });
  }
  // MySQL rejects these: "/*M!" is a comment, so no SET is left, and like MariaDB it does not end a statement at a ";" inside an executable
  // comment, even with multipleStatements on. The value stays out all the same, since a rejected statement can be reported.
  for (const sql of [`/*M!SET*/ ${V} = ${MARK}`, `/*M!100000 SET */ ${V} = ${MARK}`, `SELECT 1 /*!; SET ${V} =*/ ${MARK}`, `SET NAMES utf8mb4 /*!; SET ${V} =*/ ${MARK}`]) {
    it(sql, async (t) => {
      if (onlyMysql(t)) return;
      await assert.rejects(conn.query(sql), { code: 'ER_PARSE_ERROR' });
      assert.ok(!norm(sql).includes(MARK), 'the value is not kept');
    });
  }
});

describe('redaction differential: SQLite (better-sqlite3)', () => {
  let db: Database.Database;
  before(() => {
    db = new Database(':memory:');
    db.exec(`CREATE TABLE t ([a'b], c); INSERT INTO t VALUES (1, 1); CREATE TABLE [a"b] (x); INSERT INTO [a"b] VALUES ('LEAKMARK');`);
  });
  after(() => db.close());

  for (const c of SQLITE_CASES) {
    it(c.id, () => {
      const st = db.prepare(c.sql).raw(true);
      const rows = c.id === 'dollar-param' ? st.all({ 'a$': 7 }) : st.all();
      assertRedacted('sqlite', c, JSON.stringify(rows));
    });
  }
});

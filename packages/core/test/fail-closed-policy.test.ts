import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DashboardHandler, SQLOrbit, fingerprintOf, normalizeSql } from '../src';
import { UNSUPPORTED_ENGINE_WITHHELD } from '../src/sql/normalize';
import type { SqlDialect } from '../src/types';
import { STATEMENT_WITHHELD_NOTE } from '../src/sql/statement-policy';
import { silentLogger } from './helpers';
import { fixtureDashboardToken } from '../../../tests/support/fixture-token';

/**
 * SRC-01, fail-closed normalization. A statement keeps its structure only if its form is on the list in statement-policy.ts. These tests pin
 * the three findings the review of an earlier development commit reproduced on real engines (F-1, F-2, F-3), and the property those findings broke: what is not
 * recognized contributes no text of its own to any output.
 */
const C = 'zqcanary';
const DIALECTS: SqlDialect[] = ['postgres', 'mysql', 'sqlite'];
const pg = (s: string) => normalizeSql(s, { dialect: 'postgres' });
const my = (s: string) => normalizeSql(s, { dialect: 'mysql' });
const lite = (s: string) => normalizeSql(s, { dialect: 'sqlite' });
const generic = (s: string) => normalizeSql(s, { dialect: 'generic' });
const hasCanary = (s: string) => s.toLowerCase().includes(C);
const TOKEN = fixtureDashboardToken();
const api = (route: 'api-snapshot' | 'api-fingerprint' | 'api-request', param?: string) => ({ route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, ...(param === undefined ? {} : { param }) });

/** Every diagnostic output for one recorded statement. */
async function outputs(sql: string, engine: string): Promise<Record<string, string>> {
  const lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
  const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined }, apiRateLimit: { burst: 1000, perSecond: 1000 } });
  const ctx = lens.beginRequest('GET', '/t');
  lens.record({ sql, parameters: [], durationMs: 1, startedAt: Date.now(), engine, source: 't', context: ctx });
  lens.endRequest(ctx, 200, '/t');
  const snapshot = lens.snapshot();
  const fingerprints = snapshot.fingerprints.map((f) => f.fingerprint);
  const responses = [await handler.handle(api('api-snapshot') as never), await handler.handle(api('api-request', ctx.id) as never), ...(await Promise.all(fingerprints.map((f) => handler.handle(api('api-fingerprint', f) as never))))];
  for (const r of responses) assert.equal(r.status, 200);
  const parts = {
    events: JSON.stringify(lens.store.getEvents().map((e) => ({ info: e.info, engine: e.engine, source: e.source }))),
    snapshot: JSON.stringify(snapshot),
    request: JSON.stringify(lens.request(ctx.id)),
    fingerprints: JSON.stringify(fingerprints.map((f) => lens.fingerprint(f))),
    api: responses.map((r) => r.body.toString()).join('\n'),
  };
  lens.close();
  return parts;
}

const F1 = [`ALTER ROLE U&"bob" SET app.k = ${C}`, `ALTER USER U&"bob" SET app.k TO ${C}`, `ALTER ROLE U&"bob" UESCAPE '!' SET app.k = ${C}`, `ALTER ROLE U&"bob" IN DATABASE d1 SET app.k = ${C}`, `ALTER ROLE bob IN DATABASE U&"d1" SET app.k = ${C}`, `ALTER ROLE U&"bob" SET schema.x = "${C}"`, `ALTER DATABASE U&"d1" SET app.k = ${C}`, `ALTER DATABASE U&"d1" SET app.k TO "${C}"`, `ALTER DATABASE U&"d\\0031" SET app.k = ${C}`, `ALTER ROLE U&"b\\006fb" SET app.k = ${C}`, `alter/**/role/**/u&"bob"/**/set/**/app.k/**/=/**/${C}`, `ALTER ROLE U&"bob" SET "app.k" = U&"${C}"`, `ALTER ROLE U&"bob" SET app.k = a, ${C}`];
const F2 = [`ALTER FUNCTION public.atomic() SET app.k = ${C}`, `ALTER FUNCTION public.atomic SET app.k TO ${C}`, `ALTER ROUTINE public.atomic() SET app.k = "${C}"`, `ALTER PROCEDURE s1.atomic() SET app.k = ${C}`, `ALTER FUNCTION "public".atomic() SET schema.x = ${C}`, `CREATE FUNCTION s1.atomic() RETURNS int LANGUAGE sql SET app.k = ${C} AS 'select 1'`, `CREATE OR REPLACE FUNCTION public.atomic() RETURNS int LANGUAGE sql SET app.k = ${C} AS 'select 1'`, `CREATE FUNCTION f2() RETURNS atomic LANGUAGE sql SET app.k = ${C} AS 'select row(1)::atomic'`, `CREATE FUNCTION f2() RETURNS SETOF atomic LANGUAGE sql SET app.k = ${C} AS 'select row(1)::atomic'`, `CREATE FUNCTION f() RETURNS int BEGIN ATOMIC SELECT 1; END; SET app.k = ${C}`, `ALTER FUNCTION public.begin() SET app.k = ${C}`, `ALTER FUNCTION public.set() SET app.k = ${C}`];
const F3 = [`CREATE VIRTUAL TABLE v USING secretmod(a; password = ${C})`, `CREATE VIRTUAL TABLE v USING secretmod(Server=h;Password=${C})`, `CREATE VIRTUAL TABLE v USING secretmod(;${C})`, `CREATE VIRTUAL TABLE v USING secretmod(a, b; c, ${C})`, `CREATE VIRTUAL TABLE v USING secretmod(a;b;${C};d)`, `CREATE VIRTUAL TABLE v USING secretmod(a (b; ${C}) c)`, `create virtual table v using secretmod(a /*c*/ ; /*c*/ password = "${C}")`, `CREATE VIRTUAL TABLE IF NOT EXISTS main.v USING secretmod(k; [${C}])`, 'CREATE VIRTUAL TABLE v USING secretmod(k; `' + C + '`)', `CREATE VIRTUAL TABLE v USING fts4(a, tokenize=simple x; ${C})`, `CREATE VIRTUAL TABLE v USING fts3(tokenize=simple x; ${C}, a)`, `CREATE VIRTUAL TABLE v USING fts4(a; ${C})`, `CREATE VIRTUAL TABLE v USING rtree(a; ${C}, b, c)`, `EXPLAIN CREATE VIRTUAL TABLE v USING secretmod(a; ${C})`, `EXPLAIN QUERY PLAN CREATE VIRTUAL TABLE v USING secretmod(a; ${C})`, `CREATE VIRTUAL TABLE v USING secretmod(a; ${C}`, `CREATE VIRTUAL TABLE v USING secretmod(a; ${C}); SELECT 1`, `﻿CREATE VIRTUAL TABLE v USING secretmod(a;﻿${C}é)`];

describe('F-1, F-2 and F-3 (reproduced on real engines)', () => {
  it('F-1: a U&"…" role or database name no longer turns off value redaction', () => {
    for (const sql of F1) assert.ok(!hasCanary(pg(sql).sql), `${sql} -> ${pg(sql).sql}`);
    assert.equal(pg(`ALTER ROLE U&"bob" SET app.k = ${C}`).sql, 'ALTER ROLE U & "bob" SET app.k = ?');
    assert.equal(pg(`ALTER DATABASE U&"d1" SET app.k TO "${C}"`).sql, 'ALTER DATABASE U & "d1" SET app.k TO ?');
    assert.equal(pg(`ALTER ROLE U&"bob" UESCAPE '!' IN DATABASE U&"d" SET app.k = ${C}`).sql, 'ALTER ROLE U & "bob" UESCAPE ? IN DATABASE U & "d" SET app.k = ?');
  });

  it('F-2: routine definitions are withheld, so no routine or type name can end a scan', () => {
    for (const sql of F2) {
      const r = pg(sql);
      assert.ok(!hasCanary(r.sql), `${sql} -> ${r.sql}`);
      assert.equal(r.classification, 'withheld', sql);
    }
    assert.equal(pg(`ALTER FUNCTION public.atomic() SET app.k = ${C}`).sql, `ALTER FUNCTION ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(pg(`CREATE FUNCTION f2() RETURNS atomic SET app.k = ${C}`).sql, `CREATE FUNCTION ${STATEMENT_WITHHELD_NOTE}`);
  });

  it('F-3: all arguments of any virtual table module are one ?, up to the ")" that closes them, whatever they hold', () => {
    for (const sql of F3) assert.ok(!hasCanary(lite(sql).sql), `${sql} -> ${lite(sql).sql}`);
    assert.equal(lite(`CREATE VIRTUAL TABLE v USING secretmod(Server=h;Password=${C})`).sql, 'CREATE VIRTUAL TABLE v USING secretmod(?)');
    assert.equal(lite(`CREATE VIRTUAL TABLE v USING fts4(a, tokenize=simple x; ${C})`).sql, 'CREATE VIRTUAL TABLE v USING fts4(?)');
    assert.equal(lite(`CREATE VIRTUAL TABLE v USING secretmod(a; ${C}); SELECT 1`).sql, 'CREATE VIRTUAL TABLE v USING secretmod(?); SELECT ?');
    assert.equal(lite('CREATE VIRTUAL TABLE v USING m').sql, 'CREATE VIRTUAL TABLE v USING m');
    assert.equal(lite('CREATE VIRTUAL TABLE v USING m()').sql, 'CREATE VIRTUAL TABLE v USING m()');
  });

  it('holds in every diagnostic output, for every SQLite engine label', async () => {
    for (const [sql, engine] of [...F1.map((s) => [s, 'postgres']), ...F2.map((s) => [s, 'postgresql']), ...F2.slice(0, 2).map((s) => [s, 'cockroachdb']), ...F1.slice(0, 2).map((s) => [s, 'aurora-postgres'])] as Array<[string, string]>) {
      const parts = await outputs(sql, engine);
      for (const [k, v] of Object.entries(parts)) assert.ok(!hasCanary(v), `${k}: ${sql}`);
    }
    for (const engine of ['sqlite', 'better-sqlite3', 'sqljs', 'capacitor', 'cordova', 'expo', 'nativescript', 'react-native', 'node:sqlite', 'sqlite3']) {
      for (const sql of F3) {
        const parts = await outputs(sql, engine);
        for (const [k, v] of Object.entries(parts)) assert.ok(!hasCanary(v), `${k}: ${engine}: ${sql}`);
      }
    }
  });
});

describe('default deny', () => {
  const UNRECOGNIZED: Array<[string, string]> = [
    [`CREATE ROLE ${C}`, 'CREATE ROLE'], [`CREATE USER ${C} PASSWORD 'x'`, 'CREATE USER'], [`CREATE TRIGGER ${C} BEFORE INSERT ON t EXECUTE FUNCTION f()`, 'CREATE TRIGGER'], [`CREATE SERVER ${C} FOREIGN DATA WRAPPER w`, 'CREATE SERVER'],
    [`CREATE AGGREGATE a(int) (initcond = ${C})`, 'CREATE AGGREGATE'], [`CREATE COLLATION c (locale = ${C})`, 'CREATE COLLATION'], [`CREATE TEXT SEARCH DICTIONARY d (template = t, opt = ${C})`, 'CREATE TEXT SEARCH OBJECT'],
    [`GRANT SELECT ON t TO ${C}`, 'GRANT'], [`REVOKE SELECT ON t FROM ${C}`, 'REVOKE'], [`DROP ROLE ${C}`, 'DROP ROLE'], [`DROP USER ${C}`, 'DROP USER'], [`KILL ${C}`, 'KILL'], [`HELP ${C}`, 'HELP'],
    [`SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = ${C}`, 'SIGNAL'], [`XA START ${C}`, 'XA'], [`CHANGE MASTER TO MASTER_PASSWORD = ${C}`, 'CHANGE'], [`INSTALL PLUGIN ${C} SONAME 'x'`, 'INSTALL'],
  ];

  it('an unrecognized form keeps nothing but its fixed label, in every dialect', () => {
    for (const dialect of DIALECTS) {
      for (const [sql, label] of UNRECOGNIZED) {
        const r = normalizeSql(sql, { dialect });
        assert.equal(r.sql, `${label} ${STATEMENT_WITHHELD_NOTE}`, `${dialect}: ${sql}`);
        assert.equal(r.classification, 'withheld');
        assert.equal(r.fingerprint, fingerprintOf(r.sql));
      }
    }
  });

  it('a head no list knows, whatever it looks like, keeps nothing at all', () => {
    for (const dialect of DIALECTS) {
      for (const head of [C, `${C}.x`, `"${C}"`, `[${C}]`, '`' + C + '`', `(${C})`, `(${C} SELECT)`, `U&"${C}"`, `${C}é`, `${C} x`]) {
        const r = normalizeSql(`${head} y = z`, { dialect });
        assert.equal(r.classification, 'withheld', `${dialect}: ${head} -> ${r.sql}`);
        assert.ok(!hasCanary(r.sql), `${dialect}: ${head} -> ${r.sql}`);
      }
    }
  });

  it('a label is a constant, never the spelling in the input, and the kind word comes from a fixed table', () => {
    assert.equal(pg(`cReAtE rOlE ${C}`).sql, `CREATE ROLE ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(pg(`CREATE ${C} x`).sql, `CREATE ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(pg(`ALTER ${C} x`).sql, `ALTER ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(pg(`${C} x`).sql, STATEMENT_WITHHELD_NOTE);
  });

  it('a withheld statement takes the rest of the input with it: its end is not known', () => {
    assert.equal(pg(`SELECT 1; CREATE ROLE a; SELECT ${C}; SET app.k = ${C}`).sql, `SELECT ?; CREATE ROLE ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(my(`CREATE PROCEDURE p() BEGIN SELECT ${C}; SET x = ${C}; END`).sql, `CREATE PROCEDURE ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(lite(`CREATE TRIGGER t AFTER INSERT ON x BEGIN SELECT ${C}; END; SELECT ${C}`).sql, `CREATE TRIGGER ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(pg(`CREATE FUNCTION f() RETURNS int BEGIN ATOMIC SELECT ${C}; END`).sql, `CREATE FUNCTION ${STATEMENT_WITHHELD_NOTE}`);
  });

  it('recognized statements before a withheld one keep their redacted structure', () => {
    const r = my(`UPDATE t SET a = 1; GRANT ALL ON ${C} TO ${C}`);
    assert.equal(r.sql, `UPDATE t SET a = ?; GRANT ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(r.statementType, 'UPDATE');
    assert.equal(r.classification, 'withheld');
  });

  it('the generic dialect keeps nothing of any statement: it knows no engine', () => {
    for (const label of ['pg', 'mysql2', 'better-sqlite', 'libsql', 'mssql', 'oracle', 'unknown', '']) {
      for (const sql of [`SET app.k = ${C}`, `SET GLOBAL init_connect = ${C}`, `PRAGMA key = ${C}`, `ALTER ROLE r SET app.k = ${C}`, `CREATE TABLE d (a DEFAULT ${C})`, `ALTER TABLE d ADD b DEFAULT ${C}`, `ATTACH 'f' AS s KEY ${C}`, `EXEC sp_x @a = ${C}`, `CREATE TABLE t (a INT) myopt = ${C}`, `VACUUM INTO ${C}`]) {
        const r = normalizeSql(sql, { dialect: 'generic' });
        assert.ok(!hasCanary(r.sql), `${label}: ${sql} -> ${r.sql}`);
        assert.equal(r.classification, 'withheld');
      }
    }
    assert.equal(generic('SELECT a FROM t WHERE b = 1').sql, UNSUPPORTED_ENGINE_WITHHELD);
    assert.equal(generic('BEGIN').classification, 'withheld');
    assert.equal(generic('COMMIT').classification, 'withheld');
  });

  it('BEGIN is transaction control only with transaction words: a compound statement is withheld', () => {
    for (const dialect of DIALECTS) {
      assert.equal(normalizeSql('BEGIN', { dialect }).sql, 'BEGIN');
      assert.equal(normalizeSql(`BEGIN ${C}`, { dialect }).classification, 'withheld');
    }
    assert.equal(my(`BEGIN NOT ATOMIC SET GLOBAL v = ${C}; END`).sql, `BEGIN ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(lite('BEGIN IMMEDIATE').sql, 'BEGIN IMMEDIATE');
    assert.equal(pg('BEGIN ISOLATION LEVEL SERIALIZABLE, READ ONLY').sql, 'BEGIN ISOLATION LEVEL SERIALIZABLE, READ ONLY');
    assert.equal(pg('ROLLBACK TO SAVEPOINT typeorm_1').sql, 'ROLLBACK TO SAVEPOINT typeorm_1');
    assert.equal(pg(`COMMIT ${C}`).classification, 'withheld');
    assert.equal(pg(`SAVEPOINT a ${C}`).classification, 'withheld');
  });

  it('survives token soup: from a fixed seed, an unlisted head never lets a word through', () => {
    let seed = 20261104;
    const next = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    const pieces = [C, `"${C}"`, `[${C}]`, '`' + C + '`', `'${C}'`, '=', ':=', ',', '(', ')', ';', '.', ' ', '\n', '/*c*/', `/*! ${C} */`, `/*!50000 SET x = */`, '--c\n', 'SET', 'SELECT', 'TO', 'AS', 'U&', 'UESCAPE', 'BEGIN', 'END', 'ATOMIC', 'USING', 'VIRTUAL', 'TABLE', 'é', '﻿', ' '];
    const heads = ['ALTER ROLE', 'ALTER FUNCTION', 'CREATE FUNCTION', 'CREATE TRIGGER', 'CREATE PROCEDURE', 'CREATE EVENT', 'CREATE ROLE', 'CREATE USER', 'DROP ROLE', 'GRANT', 'SIGNAL', 'HELP', 'LOAD INDEX', 'FLUSH', C];
    let checked = 0;
    for (let i = 0; i < 4000; i++) {
      const dialect = DIALECTS[next(4)] as SqlDialect;
      const head = heads[next(heads.length)] as string;
      // ALTER ROLE has a recognized SET form; it is checked below instead.
      if (head === 'ALTER ROLE') continue;
      let sql = `${head} `;
      for (let k = next(14); k >= 0; k--) sql += `${pieces[next(pieces.length)]} `;
      const r = normalizeSql(sql, { dialect });
      assert.ok(!hasCanary(r.sql), `${dialect}: ${JSON.stringify(sql)} -> ${r.sql}`);
      checked++;
    }
    assert.ok(checked > 3000);
    for (let i = 0; i < 2000; i++) {
      let sql = `ALTER ROLE ${next(2) ? 'bob' : 'U&"bob"'} ${next(2) ? 'SET app.k = ' : ''}`;
      for (let k = next(8); k >= 0; k--) sql += `${pieces[next(pieces.length)]} `;
      if (sql.includes(`'`) || sql.includes('--')) continue;
      assert.ok(!hasCanary(pg(sql).sql), `${JSON.stringify(sql)} -> ${pg(sql).sql}`);
    }
  });
});

describe('option values in kept DDL', () => {
  it('a word after = is ? in PostgreSQL storage parameters; an option no grammar lists withholds the statement', () => {
    assert.equal(pg(`CREATE TABLE t (a text) WITH (toast.autovacuum_enabled = ${C})`).sql, 'CREATE TABLE t (a text) WITH (toast.autovacuum_enabled = ?)');
    assert.equal(pg(`ALTER TABLE t SET (toast.x = ${C}, y = "${C}")`).sql, 'ALTER TABLE t SET (toast.x = ?, y = ?)');
    for (const sql of [`CREATE TABLE t (a INT) myopt = ${C}`, `CREATE TABLE t (a INT myopt = ${C})`, `CREATE TABLE t (a INT, KEY (a) myopt = ${C})`, `CREATE TABLE t (a INT) x := ${C}.y`]) assert.equal(my(sql).sql, `CREATE TABLE ${STATEMENT_WITHHELD_NOTE}`, sql);
  });

  it('closed-set options of MariaDB and MySQL stay readable, each only for its own option', () => {
    const kept = 'CREATE TABLE t (a INT) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci ROW_FORMAT = DYNAMIC';
    assert.equal(my(kept).sql, kept);
    assert.equal(my(`CREATE TABLE t (a INT) ENGINE = ${C}`).sql, `CREATE TABLE ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(my('CREATE TABLE t (a INT) myopt = InnoDB').sql, `CREATE TABLE ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(my('ALTER TABLE t ADD c INT, ALGORITHM = INPLACE, LOCK = NONE').sql, 'ALTER TABLE t ADD c INT, ALGORITHM = INPLACE, LOCK = NONE');
  });

  it('expressions keep their names: a CHECK, a view\'s query, a partial index', () => {
    assert.equal(pg('CREATE TABLE t (a int CHECK (a = b))').sql, 'CREATE TABLE t (a int CHECK (a = b))');
    assert.equal(pg('CREATE VIEW v AS SELECT a FROM t WHERE a = b').sql, 'CREATE VIEW v AS SELECT a FROM t WHERE a = b');
    assert.equal(pg('CREATE INDEX i ON t (a) WHERE b = c').sql, 'CREATE INDEX i ON t (a) WHERE b = c');
    assert.equal(lite('CREATE TABLE t AS SELECT a FROM u WHERE a = b').sql, 'CREATE TABLE t AS SELECT a FROM u WHERE a = b');
  });

  it('what follows the name of a schema, a database or an extension, and a COPY\'s options, are one ?', () => {
    assert.equal(pg(`CREATE SCHEMA s CREATE TRIGGER t BEFORE INSERT ON x EXECUTE FUNCTION f(${C})`).sql, 'CREATE SCHEMA s ?');
    assert.equal(pg('CREATE SCHEMA IF NOT EXISTS s').sql, 'CREATE SCHEMA IF NOT EXISTS s');
    assert.equal(pg(`CREATE DATABASE d WITH LOCALE ${C} OWNER r`).sql, 'CREATE DATABASE d ?');
    assert.equal(my(`CREATE DATABASE d CHARACTER SET ${C}`).sql, 'CREATE DATABASE d ?');
    assert.equal(pg(`CREATE EXTENSION e VERSION ${C}`).sql, 'CREATE EXTENSION e ?');
    assert.equal(pg(`COPY t (a) FROM STDIN (FORMAT csv, NULL ${C})`).sql, 'COPY t (a) FROM STDIN ?');
    assert.equal(pg(`COPY (SELECT a FROM t) TO '/x' (NULL ${C})`).sql, 'COPY (SELECT a FROM t) TO ?');
    assert.equal(pg(`COPY t ${C}`).classification, 'withheld');
    assert.equal(pg(`CREATE TYPE t AS ENUM ('a', 'b')`).sql, 'CREATE TYPE t AS ENUM (?, ?)');
    assert.equal(pg(`CREATE TYPE t (input = a, output = b, default = ${C})`).sql, `CREATE TYPE ${STATEMENT_WITHHELD_NOTE}`);
  });
});

describe('PostgreSQL settings target', () => {
  it('recognizes SET and RESET only, after names of any spelling', () => {
    assert.equal(pg(`ALTER ROLE "a b" IN DATABASE "c" SET x.y TO ${C}`).sql, 'ALTER ROLE "a b" IN DATABASE "c" SET x.y TO ?');
    assert.equal(pg('ALTER ROLE r RESET ALL').sql, 'ALTER ROLE r RESET ALL');
    assert.equal(pg('ALTER ROLE ALL SET a.b = c').sql, 'ALTER ROLE ALL SET a.b = ?');
    assert.equal(pg('ALTER SYSTEM RESET a.b').sql, 'ALTER SYSTEM RESET ?.?');
    assert.equal(pg(`ALTER ROLE r PASSWORD '${C}'`).sql, `ALTER ROLE ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(pg(`ALTER ROLE r RENAME TO ${C}`).sql, `ALTER ROLE ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(pg(`ALTER DATABASE d RENAME TO ${C}`).sql, `ALTER DATABASE ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(pg(`ALTER DATABASE d SET tablespace.x = ${C}`).sql, 'ALTER DATABASE d SET tablespace.x = ?');
    assert.equal(pg('ALTER DATABASE d SET TABLESPACE t').sql, 'ALTER DATABASE d SET TABLESPACE t');
  });
});

describe('executable comments in MariaDB and MySQL', () => {
  it('a ";" in one ends what can be known of the statement', () => {
    for (const sql of [`SELECT 1 /*!; CHANGE MASTER TO x =*/ ${C}`, `SELECT 1 /*!; SET GLOBAL init_connect=*/ ${C}`, `UPDATE t SET a = 1 /*!; SET x=*/ ${C}`, `SELECT (1 /*!); SET x=*/ ${C}`, `/*!; */ ${C} x`]) {
      const r = my(sql);
      assert.ok(!hasCanary(r.sql), `${sql} -> ${r.sql}`);
      assert.equal(r.classification, 'withheld', sql);
    }
  });

  it('a statement hidden whole, or with its head hidden, keeps nothing', () => {
    for (const sql of [`/*!SET GLOBAL init_connect=*/ ${C}`, `/*M!SET GLOBAL init_connect=*/ ${C}`, `/*!SET*/ GLOBAL init_connect = ${C}`, `/*!50000 SET GLOBAL*/ init_connect = ${C}`, `/*!CREATE*/ ROLE ${C}`]) {
      assert.ok(!hasCanary(my(sql).sql), `${sql} -> ${my(sql).sql}`);
    }
  });

  it('an "=" in one makes the next word a DDL option value the rule cannot see, so the statement is withheld', () => {
    // Each of these was accepted and stored by MariaDB 11.4 and 10.11 under IGNORE_BAD_TABLE_OPTIONS (found by attacking this policy).
    for (const sql of [`CREATE TABLE t (a INT) o /*!=*/ ${C}`, `CREATE TABLE t (a INT) /*!o =*/ ${C}`, `CREATE TABLE t (a INT o /*!=*/ ${C})`, `CREATE TABLE t (a INT, KEY (a) o /*!:=*/ ${C})`, `CREATE TABLE t (a INT) o /*M!=*/ ${C}`, `CREATE TABLE t (a INT) o /*!50000 =*/ ${C}`, `CREATE INDEX i ON t (a) o /*!=*/ ${C}`, `ALTER TABLE t o /*!=*/ ${C}`, `SET STATEMENT a = 1 FOR CREATE TABLE t (a INT) o /*!=*/ ${C}`]) {
      assert.ok(!hasCanary(my(sql).sql), `${sql} -> ${my(sql).sql}`);
    }
    assert.equal(my(`CREATE TABLE t (a INT) /*!o =*/ ${C}`).sql, `CREATE TABLE ${STATEMENT_WITHHELD_NOTE}`);
    // mysqldump's own comments hold no "=", and the statement stays readable.
    assert.equal(my('CREATE TABLE t (a INT) ENGINE=InnoDB /*!50100 PARTITION BY HASH (a) */').sql, 'CREATE TABLE t (a INT) ENGINE = InnoDB');
    assert.equal(my(`CREATE TABLE t (a INT) ENGINE ${C}`).sql, `CREATE TABLE ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(my('CREATE TABLE t (a INT) ENGINE InnoDB').sql, 'CREATE TABLE t (a INT) ENGINE InnoDB');
  });

  it('ordinary hints and version comments still leave the statement recognized', () => {
    assert.equal(my('UPDATE /*!LOW_PRIORITY*/ t SET a = b').sql, 'UPDATE t SET a = b');
    assert.equal(my('SELECT /*+ MAX_EXECUTION_TIME(10) */ a FROM t').sql, 'SELECT a FROM t');
    assert.equal(my('SELECT /*!40001 SQL_NO_CACHE */ a FROM t').sql, 'SELECT a FROM t');
  });

  it('the statement after SET STATEMENT … FOR answers to the policy too', () => {
    assert.equal(my(`SET STATEMENT sql_mode='IGNORE_BAD_TABLE_OPTIONS' FOR CREATE TABLE t (a INT) myopt = ${C}`).sql, `SET ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(my(`SET STATEMENT a = 1 FOR GRANT ALL ON ${C} TO ${C}`).sql, `SET ${STATEMENT_WITHHELD_NOTE}`);
    assert.equal(my(`SET STATEMENT a = 1 FOR CREATE PROCEDURE p() SET GLOBAL v = ${C}`).classification, 'withheld');
    assert.equal(my('SET STATEMENT max_statement_time = 1 FOR SELECT a FROM t').sql, 'SET STATEMENT max_statement_time = ? FOR SELECT a FROM t');
    assert.equal(my(`SET STATEMENT a = 1 FOR SET GLOBAL v = ${C}`).sql, 'SET STATEMENT a = ? FOR SET GLOBAL v = ?');
    const nested = 'SET STATEMENT a = 1 FOR '.repeat(2000);
    const t0 = performance.now();
    assert.ok(!hasCanary(my(`${nested}GRANT ALL ON ${C}`).sql));
    assert.ok(performance.now() - t0 < 1000);
  });

  it('SET role.x reads as a variable, not the SET ROLE form that keeps what follows', () => {
    assert.equal(my(`SET role.x = ${C}`).sql, 'SET role.x = ?');
    assert.equal(my('SET ROLE r').sql, 'SET ROLE r');
  });
});

describe('diagnostic compatibility', () => {
  const realistic: Array<[SqlDialect, string, string]> = [
    ['postgres', 'SELECT "u"."id" FROM "users" "u" WHERE "u"."id" = $1', 'SELECT "u"."id" FROM "users" "u" WHERE "u"."id" = ?'],
    ['postgres', 'INSERT INTO "t"("a") VALUES ($1) RETURNING "id"', 'INSERT INTO "t"("a") VALUES (?) RETURNING "id"'],
    ['postgres', 'WITH c AS (SELECT 1) SELECT * FROM c', 'WITH c AS (SELECT ?) SELECT * FROM c'],
    ['postgres', 'START TRANSACTION', 'START TRANSACTION'],
    ['postgres', 'SET search_path = public', 'SET search_path = public'],
    ['postgres', 'SET client_encoding TO UTF8', 'SET client_encoding TO UTF8'],
    ['postgres', 'SHOW server_version', 'SHOW server_version'],
    ['postgres', 'CREATE TABLE "t" ("id" SERIAL NOT NULL, CONSTRAINT "PK" PRIMARY KEY ("id"))', 'CREATE TABLE "t" ("id" SERIAL NOT NULL, CONSTRAINT "PK" PRIMARY KEY ("id"))'],
    ['postgres', 'CREATE UNIQUE INDEX "i" ON "t" ("a")', 'CREATE UNIQUE INDEX "i" ON "t" ("a")'],
    ['postgres', 'ALTER TABLE "t" ADD CONSTRAINT "c" FOREIGN KEY ("a") REFERENCES "p"("id") ON DELETE CASCADE', 'ALTER TABLE "t" ADD CONSTRAINT "c" FOREIGN KEY ("a") REFERENCES "p"("id") ON DELETE CASCADE'],
    ['postgres', 'DROP TABLE IF EXISTS "t" CASCADE', 'DROP TABLE IF EXISTS "t" CASCADE'],
    ['postgres', 'TRUNCATE TABLE "t"', 'TRUNCATE TABLE "t"'],
    ['postgres', 'EXPLAIN (ANALYZE, FORMAT JSON) SELECT 1', 'EXPLAIN (ANALYZE, FORMAT JSON) SELECT ?'],
    ['postgres', 'LISTEN channel', 'LISTEN channel'],
    ['postgres', `COMMENT ON COLUMN "t"."a" IS 'x'`, 'COMMENT ON COLUMN "t"."a" IS ?'],
    ['postgres', 'SELECT pg_advisory_lock(1)', 'SELECT pg_advisory_lock(?)'],
    ['mysql', 'SELECT `a` FROM `t` WHERE `b` = ? LIMIT 10', 'SELECT `a` FROM `t` WHERE `b` = ? LIMIT ?'],
    ['mysql', 'INSERT INTO `t` (`a`) VALUES (?), (?) ON DUPLICATE KEY UPDATE `a` = VALUES(`a`)', 'INSERT INTO `t` (`a`) VALUES (?), ... ON DUPLICATE KEY UPDATE `a` = VALUES(`a`)'],
    ['mysql', 'SET autocommit = 1', 'SET autocommit = ?'],
    ['mysql', 'SET NAMES utf8mb4', 'SET NAMES utf8mb4'],
    ['mysql', 'SHOW FULL COLUMNS FROM `t`', 'SHOW FULL COLUMNS FROM `t`'],
    ['mysql', 'DESCRIBE t', 'DESCRIBE t'],
    ['mysql', 'USE app', 'USE app'],
    ['mysql', 'LOCK TABLES t WRITE', 'LOCK TABLES t WRITE'],
    ['mysql', 'EXPLAIN FORMAT=JSON SELECT 1', 'EXPLAIN FORMAT = JSON SELECT ?'],
    ['mysql', 'EXPLAIN t', 'EXPLAIN t'],
    ['mysql', 'CALL p(1)', 'CALL p(?)'],
    ['mysql', 'CREATE TABLE `t` (`id` int NOT NULL AUTO_INCREMENT, PRIMARY KEY (`id`)) ENGINE=InnoDB', 'CREATE TABLE `t` (`id` int NOT NULL AUTO_INCREMENT, PRIMARY KEY (`id`)) ENGINE = InnoDB'],
    ['sqlite', 'PRAGMA foreign_keys = OFF', 'PRAGMA foreign_keys = OFF'],
    ['sqlite', 'PRAGMA table_info("t")', 'PRAGMA table_info(?)'],
    ['sqlite', 'CREATE TABLE "t" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL)', 'CREATE TABLE "t" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL)'],
    ['sqlite', 'BEGIN TRANSACTION', 'BEGIN TRANSACTION'],
    ['sqlite', `SELECT * FROM sqlite_master WHERE type = 'table'`, 'SELECT * FROM sqlite_master WHERE type = ?'],
  ];

  it('the statements applications and ORMs issue keep their structure and their fingerprint', () => {
    for (const [dialect, sql, expected] of realistic) {
      const r = normalizeSql(sql, { dialect });
      assert.equal(r.sql, expected, `${dialect}: ${sql}`);
      assert.equal(r.classification, 'recognized', `${dialect}: ${sql}`);
      assert.equal(r.fingerprint, fingerprintOf(expected));
    }
  });

  it('statement types stay what they were, also for withheld statements', () => {
    assert.equal(pg(`CREATE ROLE ${C}`).statementType, 'DDL');
    assert.equal(pg(`GRANT ALL ON t TO ${C}`).statementType, 'OTHER');
    assert.equal(my('BEGIN NOT ATOMIC SELECT 1; END').statementType, 'TRANSACTION');
    assert.equal(my(`/*!SET*/ GLOBAL x = ${C}`).statementType, 'OTHER');
  });

  it('a withheld fingerprint depends on the kind only, so it can confirm no guessed value', () => {
    assert.equal(pg('CREATE ROLE a').fingerprint, pg('CREATE ROLE b').fingerprint);
    assert.equal(pg('ALTER FUNCTION f() SET a.b = c').fingerprint, pg('ALTER FUNCTION g() SET x.y = z').fingerprint);
    assert.notEqual(pg('CREATE ROLE a').fingerprint, pg('CREATE TRIGGER a').fingerprint);
  });

  it('marks withheld rows, counts and times them, and keeps them out of the N+1 and repeated-query heuristics', () => {
    const lens = new SQLOrbit({ enabled: true, slowQueryThresholdMs: 10 }, silentLogger, { NODE_ENV: 'test' });
    const ctx = lens.beginRequest('GET', '/t');
    for (let i = 0; i < 12; i++) lens.record({ sql: `SELECT 1; CREATE ROLE r${i}`, parameters: [i], durationMs: 50, startedAt: Date.now(), engine: 'postgres', source: 't', context: ctx });
    for (let i = 0; i < 12; i++) lens.record({ sql: `CREATE ROLE r${i}`, parameters: [], durationMs: 2, startedAt: Date.now(), engine: 'postgres', source: 't', context: ctx });
    for (let i = 0; i < 12; i++) lens.record({ sql: 'SELECT * FROM a WHERE id = ?', parameters: [i], durationMs: 2, startedAt: Date.now(), engine: 'postgres', source: 't', context: ctx });
    lens.endRequest(ctx, 200, '/t');
    const snap = lens.snapshot();
    const rows = snap.fingerprints;
    const mixed = rows.find((r) => r.sql.startsWith('SELECT ?;'))!;
    const role = rows.find((r) => r.sql.startsWith('CREATE ROLE'))!;
    const plain = rows.find((r) => r.sql.startsWith('SELECT * FROM a'))!;
    assert.equal(mixed.count, 12);
    assert.equal(mixed.structureWithheld, true);
    assert.equal(role.count, 12);
    assert.equal(role.structureWithheld, true);
    assert.equal(role.statementType, 'DDL');
    assert.equal(plain.structureWithheld, undefined);
    assert.equal(lens.request(ctx.id)!.request.queryCount, 36);
    const kinds = snap.warnings.map((w) => [w.kind, w.fingerprint]);
    assert.ok(kinds.some(([k, f]) => k === 'possible-n-plus-one' && f === plain.fingerprint), 'the real N+1 is still found');
    assert.ok(!kinds.some(([k, f]) => (k === 'possible-n-plus-one' || k === 'repeated-identical-query') && (f === mixed.fingerprint || f === role.fingerprint)), 'no heuristic reads a withheld row');
    const slow = snap.warnings.find((w) => w.kind === 'slow-query' && w.fingerprint === mixed.fingerprint)!;
    assert.ok(slow.caveats.some((c) => c.includes('can hold different statements')));
    lens.close();
  });

  it('classification stays linear on adversarial input', () => {
    const size = 50_000;
    const shapes = ['CREATE VIRTUAL TABLE v USING m(' + ';'.repeat(size), 'CREATE VIRTUAL TABLE v USING m(' + '('.repeat(size), '; CREATE VIRTUAL TABLE v USING m(a);'.repeat(size / 36), 'SELECT 1;'.repeat(size / 9), 'CREATE TABLE t (a = b, '.repeat(size / 23), 'ALTER TABLE t SET ('.repeat(size / 19), 'EXPLAIN '.repeat(size / 8), 'ALTER ROLE U&"a"."b". '.repeat(size / 21), '(('.repeat(size / 2), 'U&"a".'.repeat(size / 6)];
    for (const dialect of DIALECTS) {
      for (const s of shapes) {
        const t0 = performance.now();
        normalizeSql(s, { dialect, maxInputLength: size });
        assert.ok(performance.now() - t0 < 1500, `${dialect}: ${s.slice(0, 30)} took ${performance.now() - t0} ms`);
      }
    }
  });
});

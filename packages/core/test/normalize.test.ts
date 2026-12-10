import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dialectForEngine, normalizeSql } from '@sqlorbit/core';

const mysql = (sql: string) => normalizeSql(sql, { dialect: 'mysql' });

describe('normalizeSql: literal removal', () => {
  it('replaces string, numeric, hex, bit and prefixed literals with ?', () => {
    const r = mysql(
      `SELECT * FROM users WHERE email = 'alice@example.com' AND pw = "hunter2" AND n = 42 AND f = 1.5e-3 ` +
        `AND h = 0xDEADBEEF AND x = X'0A0B' AND b = b'0101' AND t = _utf8mb4'sk_live_abc' AND nn = N'nat'`,
    );
    assert.equal(r.sql, 'SELECT * FROM users WHERE email = ? AND pw = ? AND n = ? AND f = ? AND h = ? AND x = ? AND b = ? AND t = ? AND nn = ?');
    for (const secret of ['alice', 'hunter2', '42', 'DEADBEEF', '0A0B', '0101', 'sk_live', 'nat']) assert.ok(!r.sql.includes(secret), secret);
  });

  it('handles doubled quotes and backslashes that do not affect where a literal ends (MySQL)', () => {
    const r = mysql(String.raw`SELECT a FROM t WHERE b = 'it''s secret' AND c = '${'C'}:\\temp secret' AND d = "q\nw secret"`);
    assert.equal(r.sql, 'SELECT a FROM t WHERE b = ? AND c = ? AND d = ?');
    assert.equal(r.remainderRedacted, false);
  });

  it('redacts the rest of the statement when backslash quoting is ambiguous (audit SEC-03)', () => {
    // Valid under NO_BACKSLASH_ESCAPES, where 'C:\' is a complete literal.
    const leak = mysql(String.raw`SELECT * FROM users WHERE note = 'C:\' AND password = 'hunter2secret'`);
    assert.equal(leak.sql, 'SELECT * FROM users WHERE note = ? /* rest redacted: ambiguous quoting */');
    assert.equal(leak.remainderRedacted, true);
    // The default-mode reading of an escaped quote is ambiguous too, so it is also cut.
    const escaped = mysql(String.raw`SELECT a FROM t WHERE c = 'x\'y secret' AND d = "q\"w secret"`);
    assert.equal(escaped.sql, 'SELECT a FROM t WHERE c = ? /* rest redacted: ambiguous quoting */');
    for (const [sql, dialect] of [
      [String.raw`SELECT * FROM t WHERE a = "x\" OR b = "hunter2secret"`, 'mysql'],
      [String.raw`SELECT * FROM t WHERE a = _utf8mb4'x\' OR b = 'hunter2secret'`, 'mysql'],
      [String.raw`SELECT * FROM t WHERE a = 'x\' OR b = 'hunter2secret'`, 'postgres'], // standard_conforming_strings = off
      [String.raw`SELECT * FROM t WHERE a = 'it\'s hunter2secret'`, 'postgres'],
    ] as const) {
      const r = normalizeSql(sql, { dialect });
      assert.ok(!r.sql.includes('hunter2secret'), `${dialect}: ${sql} -> ${r.sql}`);
      assert.equal(r.remainderRedacted, true, `${dialect}: ${sql}`);
    }
    // PostgreSQL E'' strings always use backslash escapes: not ambiguous.
    assert.equal(normalizeSql(String.raw`SELECT E'x\'y' AS a, b FROM t`, { dialect: 'postgres' }).sql, 'SELECT ? AS a, b FROM t');
  });

  it('treats "--" followed by any control character as a MySQL comment (audit SEC-04)', () => {
    for (let code = 0; code <= 0x20; code++) {
      if (code === 0x0a) continue; // a newline ends the comment at once; what follows is SQL
      const ch = String.fromCharCode(code);
      const r = mysql(`SELECT id FROM t --${ch} api_key_${code}\nWHERE id = 1`);
      assert.equal(r.sql, 'SELECT id FROM t WHERE id = ?', `control 0x${code.toString(16)}`);
    }
    // Without whitespace or a control character, "--" is two minus signs in MySQL.
    assert.equal(mysql('SELECT 1--1').sql, 'SELECT ? - ?');
  });

  it('drops all comment styles, including ones carrying secrets', () => {
    const r = mysql("SELECT 1 /* api_key=abc */ FROM t -- password=hunter2\nWHERE a = ? # token=xyz\n AND b = ?");
    assert.equal(r.sql, 'SELECT ? FROM t WHERE a = ? AND b = ?');
  });

  it('swallows everything after an unterminated literal or comment', () => {
    assert.equal(mysql("SELECT * FROM t WHERE a = 'unterminated secret AND b = 1").sql, 'SELECT * FROM t WHERE a = ?');
    assert.equal(mysql('SELECT * FROM t /* unterminated secret').sql, 'SELECT * FROM t');
  });

  it('keeps identifiers, quoted identifiers and placeholders', () => {
    const r = mysql('SELECT `User`.`id` AS `User_id` FROM `user` `User` WHERE (`User`.`id` = ?) LIMIT 1');
    assert.equal(r.sql, 'SELECT `User`.`id` AS `User_id` FROM `user` `User` WHERE (`User`.`id` = ?) LIMIT ?');
  });

  it('folds unary signs into placeholders but keeps binary minus', () => {
    assert.equal(mysql('SELECT a - 1 FROM t WHERE b = -5 AND c IN (-1, +2)').sql, 'SELECT a - ? FROM t WHERE b = ? AND c IN (...)');
  });

  it('treats double quotes as identifiers for PostgreSQL and removes $n and dollar-quoted literals', () => {
    const r = normalizeSql(`SELECT "Col" FROM t WHERE a = $1 AND b = $tag$secret$tag$ AND c = E'x\\'y' AND d = 'z'::text`, { dialect: 'postgres' });
    assert.equal(r.sql, 'SELECT "Col" FROM t WHERE a = ? AND b = ? AND c = ? AND d = ?::text');
  });

  it('keeps SQLite double-quoted names only where SQLite accepts a name, and removes its literals', () => {
    assert.equal(dialectForEngine('sqlite'), 'sqlite');
    const r = normalizeSql(`select "t"."id", "name" from "t" where "t"."name" = 'secret' and x = X'ff' and y = 1.5 and z in (?, ?, ?) -- 'c'`, { dialect: 'sqlite' });
    assert.equal(r.sql, 'SELECT "t"."id", ? FROM "t" WHERE "t"."name" = ? AND x = ? AND y = ? AND z IN (...)');
    // A backslash is not an escape in SQLite, but the quoting stays ambiguous across engines: fail closed.
    assert.equal(normalizeSql(String.raw`select 'a\' , "b" from t where c = 'secret'`, { dialect: 'sqlite' }).remainderRedacted, true);
  });
});

describe('normalizeSql: SQLite double-quoted string literals (SQLITE_DQS)', () => {
  const sqlite = (s: string) => normalizeSql(s, { dialect: 'sqlite' }).sql;
  // SQLite builds with DQS enabled (the npm sqlite3 package, SQLite's own default) run these with the
  // double-quoted token as a string value.
  const SECRETS = ['alice@example.com', 'hunter2', `it""s`, String.raw`back\slash\"`, 'ü ✓ 密码', 'line\nbreak', `'; drop table t; --`, '$1 :name @p ?', '   ', 'x'.repeat(300)];

  it('never keeps a double-quoted token in an expression position, whatever it contains', () => {
    for (const secret of SECRETS) {
      const q = `"${secret}"`;
      for (const statement of [
        `select ${q} as v`,
        `select * from t where name = ${q}`,
        `select * from t where ${q} = name or a in (${q}, ${q})`,
        `select * from t order by ${q} limit 1`,
        `select * from t group by ${q} having count(*) > ${q}`,
        `insert into t (a) values (${q})`,
        `update t set a = ${q} where b = ${q}`,
        `delete from t where a = ${q}`,
        `select * from t join u on t.a = ${q}`,
        `select * from t where id in (select ${q})`,
        `with c as (select ${q}) select * from c`,
        `select coalesce(a, ${q}) || ${q} from t`,
        `select * from t returning ${q}`,
        `create table t (a text default ${q})`,
      ]) {
        const out = sqlite(statement);
        const inner = secret.replace(/""/g, '"');
        assert.ok(!out.includes(secret) && (inner.trim() === '' || !out.includes(inner.slice(0, 12))), `${JSON.stringify(statement)} -> ${JSON.stringify(out)}`);
      }
    }
  });

  it('keeps names where the grammar allows no expression (no DQS fallback there), so fingerprints keep tables and columns', () => {
    assert.equal(sqlite(`select "t"."a", t."b", "t".* from "main"."t" "x" where "x"."c" = ?`), 'SELECT "t"."a", t."b", "t".* FROM "main"."t" "x" WHERE "x"."c" = ?');
    assert.equal(sqlite(`insert into "t" ("a", "b") values (?, ?)`), 'INSERT INTO "t" ("a", "b") VALUES (?, ?)');
    assert.equal(sqlite(`update "t" set "a" = ?, "b" = "c" where "t"."id" = ?`), 'UPDATE "t" SET "a" = ?, "b" = ? WHERE "t"."id" = ?');
    assert.equal(sqlite(`select 1 as "alias" from "t" left join "u" "v" on "v"."id" = "t"."id" join "w" using ("id")`), 'SELECT ? AS "alias" FROM "t" LEFT JOIN "u" "v" ON "v"."id" = "t"."id" JOIN "w" USING ("id")');
    assert.equal(sqlite(`with "c" as (select 1), "d" as (select 2) select * from "c", "d"`), 'WITH "c" AS (SELECT ?), "d" AS (SELECT ?) SELECT * FROM "c", "d"');
    assert.equal(
      sqlite(`create table "t" ("id" integer primary key, "p" integer references "u" ("id"), constraint "ck" check ("id" > 0))`),
      'CREATE TABLE "t" ("id" integer primary KEY, "p" integer references "u" ("id"), constraint "ck" check (? > ?))',
    );
    assert.equal(sqlite('select * from `t` where `a` = ?'), 'SELECT * FROM `t` WHERE `a` = ?', 'backticks are always names in SQLite');
    // Same shape, same fingerprint; another table, another fingerprint.
    const fp = (s: string) => normalizeSql(s, { dialect: 'sqlite' }).fingerprint;
    assert.equal(fp(`select "a" from "t" where "b" = "x"`), fp(`select "c" from "t" where "d" = ?`));
    assert.notEqual(fp(`select "a" from "t"`), fp(`select "a" from "u"`));
  });

  it('leaves PostgreSQL and MySQL quoting as it was', () => {
    assert.equal(normalizeSql(`select "a" from "t" where "b" = $1`, { dialect: 'postgres' }).sql, 'SELECT "a" FROM "t" WHERE "b" = ?');
    assert.equal(normalizeSql('select `a` from t where b = "x"', { dialect: 'mysql' }).sql, 'SELECT `a` FROM t WHERE b = ?');
  });
});

describe('normalizeSql: unterminated quoted identifiers', () => {
  it('swallow the rest of the statement in every dialect instead of keeping it as a name', () => {
    for (const dialect of ['postgres', 'mysql', 'sqlite', 'generic'] as const) {
      for (const statement of [`select "x from t where pw = 'secret'`, "select `x from t where pw = 'secret'", `select "a""b from t where pw = 'secret'`]) {
        // PostgreSQL reads "`" as an operator character, not a quote (security assessment SA-01 j).
        if (dialect === 'postgres' && statement.includes('`')) continue;
        const out = normalizeSql(statement, { dialect }).sql;
        assert.doesNotMatch(out, /secret|pw/, `${dialect}: ${statement} -> ${out}`);
      }
    }
    assert.equal(normalizeSql(`select "a""b" from t`, { dialect: 'postgres' }).sql, 'SELECT "a""b" FROM t');
  });
});

describe('normalizeSql: fingerprint stability', () => {
  it('gives the same fingerprint to queries that differ only in literals, whitespace and keyword case', () => {
    const a = mysql("select * from users where id = 1 and name = 'a'");
    const b = mysql("SELECT  *\n FROM users WHERE id = 99999 AND name = 'bob'");
    assert.equal(a.fingerprint, b.fingerprint);
  });

  it('collapses IN lists of any length', () => {
    assert.equal(mysql('SELECT * FROM t WHERE id IN (?)').fingerprint, mysql('SELECT * FROM t WHERE id IN (?, ?, ?, ?)').fingerprint);
    assert.equal(mysql('SELECT * FROM t WHERE id IN (1, 2, 3)').sql, 'SELECT * FROM t WHERE id IN (...)');
  });

  it('keeps IN (subquery) intact', () => {
    assert.equal(mysql('SELECT * FROM t WHERE id IN (SELECT x FROM u WHERE y = 3)').sql, 'SELECT * FROM t WHERE id IN (SELECT x FROM u WHERE y = ?)');
  });

  it('collapses multi-row VALUES to the first row', () => {
    const two = mysql('INSERT INTO t (a, b) VALUES (?, DEFAULT), (?, ?)');
    const five = mysql("INSERT INTO t (a, b) VALUES (1, 'x'), (2, 'y'), (3, 'z'), (4, NULL), (5, 'w')");
    assert.equal(two.sql, 'INSERT INTO t (a, b) VALUES (?, DEFAULT), ...');
    assert.equal(five.sql, 'INSERT INTO t (a, b) VALUES (?, ?), ...');
  });

  it('distinguishes structurally different queries', () => {
    assert.notEqual(mysql('SELECT a FROM t WHERE id = ?').fingerprint, mysql('SELECT b FROM t WHERE id = ?').fingerprint);
  });

  it('ignores trailing semicolons', () => {
    assert.equal(mysql('SELECT 1;').fingerprint, mysql('SELECT 1').fingerprint);
  });
});

describe('normalizeSql: statement classification', () => {
  const cases: Array<[string, string]> = [
    ['SELECT 1', 'SELECT'],
    ['(SELECT 1) UNION (SELECT 2)', 'SELECT'],
    ['insert into t values (1)', 'INSERT'],
    ['UPDATE t SET a = 1', 'UPDATE'],
    ['DELETE FROM t', 'DELETE'],
    ['START TRANSACTION', 'TRANSACTION'],
    ['COMMIT', 'TRANSACTION'],
    ['CREATE TABLE t (a int)', 'DDL'],
    ['WITH x AS (SELECT 1) UPDATE t SET a = 1', 'UPDATE'],
    ['WITH x AS (SELECT 1) SELECT * FROM x', 'SELECT'],
    ['SHOW TABLES', 'META'],
  ];
  for (const [sql, type] of cases) {
    it(`${sql} -> ${type}`, () => assert.equal(mysql(sql).statementType, type));
  }
});

describe('normalizeSql: bounded cost', () => {
  it('stops reading input beyond maxInputLength and marks it', () => {
    const huge = `INSERT INTO t (a) VALUES ${Array.from({ length: 20000 }, (_, i) => `('secret-${i}')`).join(', ')}`;
    const r = normalizeSql(huge, { dialect: 'mysql', maxInputLength: 10_000 });
    assert.ok(r.inputTruncated);
    assert.ok(!r.sql.includes('secret'));
    assert.ok(r.sql.length < 200, r.sql);
  });

  it('normalizes pathological inputs in linear time', () => {
    const inputs = [
      '('.repeat(50_000),
      "'".repeat(50_001),
      '?,'.repeat(25_000),
      'IN ('.repeat(10_000),
      '/*'.repeat(25_000),
      'a'.repeat(50_000),
    ];
    for (const input of inputs) {
      const t0 = performance.now();
      normalizeSql(input, { dialect: 'mysql', maxInputLength: 50_000 });
      const ms = performance.now() - t0;
      assert.ok(ms < 500, `took ${ms.toFixed(1)} ms for input starting ${JSON.stringify(input.slice(0, 6))}`);
    }
  });

  it('stays linear for many literals followed by a backslash (large maxInputLength)', () => {
    // Searching for a backslash beyond each literal made this quadratic: about 0.9 s at 400 000
    // characters and 6 s at 1 000 000, against under 0.2 s for 1 000 000 now.
    for (const input of ["'a',".repeat(100_000), `${"'a',".repeat(99_999)}'\\x'`]) {
      const t0 = performance.now();
      normalizeSql(input, { dialect: 'mysql', maxInputLength: 400_000 });
      const ms = performance.now() - t0;
      assert.ok(ms < 500, `took ${ms.toFixed(1)} ms`);
    }
  });

  it('never leaks randomly placed secret literals (fuzz)', () => {
    const templates = [
      (s: string) => `SELECT * FROM t WHERE a = '${s}'`,
      (s: string) => `SELECT * FROM t WHERE a = "${s}"`,
      (s: string) => `UPDATE t SET a = '${s}', b = ? WHERE id = 3`,
      (s: string) => `SELECT * FROM t WHERE a IN ('${s}', 'x')`,
      (s: string) => `SELECT * FROM t -- ${s}\n WHERE b = 1`,
      (s: string) => `SELECT * FROM t /* ${s} */`,
      (s: string) => `SELECT * FROM t WHERE a = _latin1'${s}'`,
      (s: string) => `INSERT INTO t VALUES ('${s}', 2), ('${s}', 3)`,
      // Audit SEC-03 / SEC-04: backslash before a closing quote, control characters after "--".
      (s: string) => String.raw`SELECT * FROM t WHERE a = 'C:\' AND b = '` + `${s}'`,
      (s: string) => String.raw`SELECT * FROM t WHERE a = "x\\\" OR b = "` + `${s}"`,
      (s: string) => `SELECT * FROM t --${String.fromCharCode(1 + (s.length % 31))}${s}\n WHERE b = 1`,
    ];
    for (let i = 0; i < 500; i++) {
      const secret = `S3cr3t${Math.random().toString(36).slice(2)}`;
      const sql = (templates[i % templates.length] as (s: string) => string)(secret);
      const r = mysql(sql);
      assert.ok(!r.sql.includes(secret.slice(0, 8)), `${sql} -> ${r.sql}`);
    }
  });
});

describe('normalizeSql: phase 4 security audit', () => {
  const norm = (sql: string, dialect: 'mysql' | 'postgres' | 'sqlite' | 'generic') => normalizeSql(sql, { dialect });

  it('redacts a double-quoted SQLite value after IS [NOT] DISTINCT FROM (SEC4-01)', () => {
    for (const sql of [
      'SELECT * FROM users WHERE email IS DISTINCT FROM "alice@example.com"',
      'SELECT * FROM users WHERE email IS NOT DISTINCT FROM "alice@example.com" AND id = 1',
      'SELECT * FROM users u JOIN t ON t.a IS DISTINCT FROM "alice@example.com"',
    ]) {
      const r = norm(sql, 'sqlite');
      assert.ok(!r.sql.includes('alice'), `${sql} -> ${r.sql}`);
    }
    // FROM clauses still keep their names.
    assert.equal(norm('SELECT "t"."a" FROM "t" WHERE "a" IS DISTINCT FROM ?', 'sqlite').sql, 'SELECT "t"."a" FROM "t" WHERE ? IS DISTINCT FROM ?');
  });

  it('never keeps the digits of a numeric literal followed by letters outside MySQL (SEC4-02)', () => {
    // PostgreSQL 16+: 1_000_000 and 0o17 are numeric literals; PostgreSQL < 15 reads 123and as 123 AND;
    // SQLite and PostgreSQL 15+ reject the rest but the statement is still recorded.
    for (const dialect of ['postgres', 'sqlite'] as const) {
      for (const sql of ['SELECT 4111111111111111and active', 'SELECT 1_000_123', 'SELECT 0o4111', 'SELECT 4111abc', 'SELECT 4111.5e3x']) {
        const r = norm(sql, dialect);
        assert.ok(!r.sql.includes('4111') && !r.sql.includes('123'), `[${dialect}] ${sql} -> ${r.sql}`);
      }
    }
    // MySQL identifiers may start with a digit.
    assert.equal(norm('SELECT * FROM 1st_table', 'mysql').sql, 'SELECT * FROM 1st_table');
  });

  it('fails closed when a comment boundary depends on the engine and the comment holds a quote (SEC4-03)', () => {
    const cases: Array<[string, 'mysql' | 'postgres' | 'sqlite' | 'generic']> = [
      // SQLite: "#name" is a parameter, not a comment.
      ["SELECT #p || 'line1\nSECRETVALUE' FROM t", 'sqlite'],
      // Unknown engine: "--x" is a comment except on MySQL; "#" is a comment only on MySQL.
      // Unknown engine: block comments nest on PostgreSQL and SQL Server only.
      // MySQL executable comments and optimizer hints are lexed as SQL: a quoted "*/" does not end them.
      ["SELECT 1 /*!99999 , 'a */ SECRETVALUE' */", 'mysql'],
      ["SELECT /*+ QB_NAME('a */ SECRETVALUE') */ 1", 'mysql'],
    ];
    for (const [sql, dialect] of cases) {
      const r = norm(sql, dialect);
      assert.ok(!r.sql.includes('SECRETVALUE'), `[${dialect}] ${JSON.stringify(sql)} -> ${r.sql}`);
    }
    // Unambiguous comments are still dropped without redacting the rest.
    assert.equal(norm('SELECT /*+ MAX_EXECUTION_TIME(1000) */ a FROM t', 'mysql').sql, 'SELECT a FROM t');
    // A parameter like $p, @p and :p (independent review finding C1; it was "# p", punctuation and a word).
    assert.equal(norm('SELECT a FROM t WHERE b = #p', 'sqlite').sql, 'SELECT a FROM t WHERE b = ?');
  });
});

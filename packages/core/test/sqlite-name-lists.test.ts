import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSql } from '@sqlorbit/core';

/**
 * SRC-01 (independent review of an earlier development commit): a double-quoted token right after `key(` or `using(` was
 * kept as a name because `PRIMARY KEY (…)` and `USING (…)` open column-name lists. SQLite accepts
 * `key` as a function name (KEY is a fallback keyword), so on a build with double-quoted string
 * literals enabled `SELECT key("secret")` runs with "secret" as a string value, which SQLOrbit kept.
 * A name list now needs the constraint or join context; a bare `key(…)` / `using(…)` is a call.
 */
const sqlite = (s: string) => normalizeSql(s, { dialect: 'sqlite' }).sql;
const MARK = 'LEAKMARK';

describe('normalizeSql: SQLite KEY / USING name lists need their context (SRC-01)', () => {
  it('redacts the arguments of a function named key or using', () => {
    const cases: Array<[string, string]> = [
      [`SELECT key("${MARK}") AS v FROM t`, 'SELECT KEY(?) AS v FROM t'],
      [`SELECT using("${MARK}") AS v FROM t`, 'SELECT USING(?) AS v FROM t'],
      [`SELECT KEY ("${MARK}") AS v FROM t`, 'SELECT KEY (?) AS v FROM t'],
      [`SELECT key("${MARK}", "${MARK}2") FROM t`, 'SELECT KEY(?, ?) FROM t'],
      [`SELECT a FROM t WHERE key("${MARK}") = 1`, 'SELECT a FROM t WHERE KEY(?) = ?'],
      [`SELECT upper(key("${MARK}")) FROM t`, 'SELECT upper(KEY(?)) FROM t'],
      [`INSERT INTO t (a) SELECT key("${MARK}")`, 'INSERT INTO t (a) SELECT KEY(?)'],
      [`UPDATE t SET a = key("${MARK}") WHERE id = 1`, 'UPDATE t SET a = KEY(?) WHERE id = ?'],
      [`SELECT * FROM t WHERE id IN (SELECT key("${MARK}"))`, 'SELECT * FROM t WHERE id IN (SELECT KEY(?))'],
      // MySQL-style index syntax is not SQLite's; the token is not in a name list here either.
      [`CREATE TABLE t (a, KEY idx ("${MARK}"))`, 'CREATE TABLE /* statement withheld: not a recognized form */'],
    ];
    for (const [sql, expected] of cases) {
      const out = sqlite(sql);
      assert.equal(out, expected, sql);
      assert.ok(!out.includes(MARK), `${sql} -> ${out}`);
    }
  });

  it('keeps no secret-shaped argument, whatever it contains', () => {
    for (const secret of ['alice@example.com', 'hunter2', `it""s`, String.raw`back\slash`, 'ü ✓ 密码', `'; drop table t; --`, 'x'.repeat(300)]) {
      for (const sql of [`select key("${secret}")`, `select using("${secret}", 1)`, `select 1 where key("${secret}") = ?`]) {
        const out = sqlite(sql);
        const inner = secret.replace(/""/g, '"');
        assert.ok(!out.includes(inner.slice(0, 12)), `${JSON.stringify(sql)} -> ${JSON.stringify(out)}`);
      }
    }
  });

  it('still keeps the names of PRIMARY KEY, FOREIGN KEY and join USING lists', () => {
    const cases: Array<[string, string]> = [
      [`CREATE TABLE "t" ("id" INTEGER, "a" TEXT, PRIMARY KEY ("id", "a"))`, `CREATE TABLE "t" ("id" INTEGER, "a" TEXT, PRIMARY KEY ("id", "a"))`],
      [`CREATE TABLE t ("a", CONSTRAINT "pk" PRIMARY KEY ("a" DESC))`, `CREATE TABLE t ("a", CONSTRAINT "pk" PRIMARY KEY ("a" DESC))`],
      [`create table t ("a", constraint "pk" primary key ("a" desc))`, `CREATE TABLE t ("a", constraint "pk" primary KEY ("a" DESC))`],
      [`CREATE TABLE t ("a", FOREIGN KEY ("a") REFERENCES "u" ("id"))`, `CREATE TABLE t ("a", FOREIGN KEY ("a") REFERENCES "u" ("id"))`],
      [`SELECT * FROM "t" JOIN "u" USING ("id")`, `SELECT * FROM "t" JOIN "u" USING ("id")`],
      [`SELECT * FROM t JOIN "u" "v" USING ("id", "k")`, `SELECT * FROM t JOIN "u" "v" USING ("id", "k")`],
      [`SELECT * FROM t LEFT JOIN u AS x USING ("id")`, `SELECT * FROM t LEFT JOIN u AS x USING ("id")`],
      [`SELECT * FROM t JOIN (SELECT 1 AS id) USING ("id")`, `SELECT * FROM t JOIN (SELECT ? AS id) USING ("id")`],
      [`SELECT * FROM t JOIN u INDEXED BY "i" USING ("id")`, `SELECT * FROM t JOIN u INDEXED BY "i" USING ("id")`],
    ];
    for (const [sql, expected] of cases) assert.equal(sqlite(sql), expected, sql);
  });

  it('a call shares one fingerprint whatever its argument; a constraint list still separates column names', () => {
    const fp = (s: string) => normalizeSql(s, { dialect: 'sqlite' }).fingerprint;
    assert.equal(fp(`SELECT key("one") FROM t`), fp(`SELECT key("two") FROM t`));
    assert.equal(fp(`SELECT key("one") FROM t`), fp(`SELECT key('one') FROM t`));
    assert.notEqual(fp(`CREATE TABLE t ("a", PRIMARY KEY ("a"))`), fp(`CREATE TABLE t ("b", PRIMARY KEY ("b"))`));
  });
});

describe('normalizeSql: SQLite reads key("…") as a string value on DQS builds (differential, node:sqlite)', () => {
  type Sqlite = typeof import('node:sqlite');
  let sqliteModule: Sqlite | undefined;
  before(async () => {
    try {
      sqliteModule = await import('node:sqlite');
    } catch {
      sqliteModule = undefined;
    }
  });

  it('the value SQLite returns never appears in the normalized SQL', (t) => {
    if (!sqliteModule) return t.skip('node:sqlite not available in this runtime');
    const { DatabaseSync } = sqliteModule;
    const db = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: true });
    try {
      db.exec('CREATE TABLE t (id INTEGER)');
      db.function('key', (x) => x);
      const sql = `SELECT key("${MARK}") AS v`;
      const row = db.prepare(sql).get() as { v: unknown };
      assert.equal(row.v, MARK, 'SQLite with DQS enabled runs the token as a string value');
      assert.equal(sqlite(sql), 'SELECT KEY(?) AS v');
      // Without DQS the same statement is rejected before execution; SQLOrbit records the failure with the same shape.
      const strict = new DatabaseSync(':memory:');
      try {
        strict.function('key', (x) => x);
        assert.throws(() => strict.prepare(sql), /no such column/);
      } finally {
        strict.close();
      }
    } finally {
      db.close();
    }
  });
});

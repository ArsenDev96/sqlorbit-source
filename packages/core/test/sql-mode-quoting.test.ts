import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSql, type NormalizedSql } from '@sqlorbit/core';
import { allOutputsOf } from './helpers';

/**
 * X-1, from the same-model review of an earlier development commit. The live proof, where a real server runs each form and holds the value, is in tests/integration/sql-mode-live.test.ts. These pin
 * the reading itself, so they need no server.
 */
const M = 'zqmarkx12';
const my = (sql: string): NormalizedSql => normalizeSql(sql, { dialect: 'mysql' });
const pg = (sql: string): NormalizedSql => normalizeSql(sql, { dialect: 'postgres' });
const AMBIGUOUS = '/* rest redacted: ambiguous quoting */';

describe('X-1: MariaDB and MySQL, a "[" outside a literal', () => {
  it('the forms the review reproduced keep no value', async () => {
    for (const sql of [
      `INSERT INTO people ([Owner's Name], api_key) VALUES ('alice', '${M}-live-key')`,
      `UPDATE people SET [Owner's Name] = 'bob', api_key = '${M}-2' WHERE api_key = 'x'`,
      `SELECT api_key FROM people WHERE [Owner's Name] = 'alice' AND api_key = '${M}-live-key'`,
      `SELECT 1 AS [a'b], '${M} word' AS [b'x]`,
    ]) {
      const out = my(sql);
      assert.ok(!out.sql.includes(M), `${sql} -> ${out.sql}`);
      assert.equal(out.classification, 'withheld', sql);
      assert.equal(out.remainderRedacted, true, sql);
      assert.equal(out.patternsReadable, false, sql);
      assert.ok(!(await allOutputsOf('mariadb', [sql])).includes(M), `reached an output: ${sql}`);
    }
  });

  it('shows what comes before it, and nothing of what comes after', () => {
    assert.equal(my(`INSERT INTO people ([Owner's Name], api_key) VALUES ('${M}')`).sql, `INSERT INTO people ( ${AMBIGUOUS}`);
    assert.equal(my(`SELECT 1 AS [a'b], '${M}' AS v`).sql, `SELECT ? AS ${AMBIGUOUS}`);
    assert.equal(my(`[a'b] '${M}'`).sql.trim(), AMBIGUOUS);
  });

  it('holds whatever the brackets hold, wherever they stand, however the value is spelled', () => {
    // Every character that opens or changes a quote or a comment for this code, in every place the server's lexer can reach a "[".
    const bodies = ["a'b", "a''b", 'a"b', 'a""b', 'a`b', 'a``b', 'a\\b', 'a\\', "a\\'b", 'a]]b', "a]]'b", 'plain', 'a b', '', "'", '"', '`', 'a/*b', 'a*/b', 'a--b', 'a-- b', 'a#b', 'a\nb', '?', "'']"];
    const values = [`'${M}'`, `"${M}"`, `N'${M}'`, `x'${M}'`, `_utf8mb4'${M}'`, `'a${M}b'`, `'a''${M}'`, `"${M} word"`, M, `\`${M}\``];
    const places = (b: string, v: string): string[] => [
      `SELECT [${b}], ${v} AS v`,
      `SELECT 1 AS [${b}], ${v} AS [${b}]`,
      `SELECT t.[${b}], ${v} FROM t`,
      `SELECT [${b}].a, ${v} FROM [${b}]`,
      `SELECT ${v.startsWith("'") ? '1' : '2'} FROM t WHERE [${b}] = ${v}`,
      `INSERT INTO t ([${b}]) VALUES (${v})`,
      `REPLACE INTO [${b}] VALUES (${v})`,
      `UPDATE [${b}] SET a = ${v}`,
      `UPDATE t SET [${b}] = ${v}`,
      `DELETE FROM [${b}] WHERE a = ${v}`,
      `WITH [${b}] AS (SELECT ${v}) SELECT 1`,
      `SET @a = [${b}], @b = ${v}`,
      `SET STATEMENT sql_mode = 'MSSQL' FOR SELECT [${b}], ${v}`,
      `SELECT 1; SELECT [${b}], ${v}`,
      `SELECT (SELECT [${b}]), ${v}`,
      `SELECT @[${b}], ${v}`,
      `SELECT @@[${b}], ${v}`,
      `SELECT a[${b}], ${v}`,
      `SELECT ${'`a`'}[${b}], ${v}`,
      `SELECT 1[${b}], ${v}`,
    ];
    let checked = 0;
    for (const b of bodies) {
      for (const v of values) {
        for (const sql of places(b, v)) {
          const out = my(sql);
          assert.ok(!out.sql.includes(M), `${JSON.stringify(sql)} -> ${out.sql}`);
          assert.equal(out.classification, 'withheld', JSON.stringify(sql));
          assert.equal(out.patternsReadable, false, JSON.stringify(sql));
          checked++;
        }
      }
    }
    assert.equal(checked, bodies.length * values.length * 20);
  });

  it('an executable comment holding one may hide where the comment ends: withheld, whichever way the server reads it', () => {
    for (const sql of [
      `SELECT /*! [a*/ ,'x' ] */ , '${M}' AS v`,
      `SELECT /*!100000 [a*/ , ${M} */ 1`,
      `SELECT /*M! [a*/ , ${M} */ 1`,
      `SELECT /*M!100000 [a*/ , ${M} */ 1`,
      `SELECT /*+ [a*/ , ${M} */ 1`,
      `/*! [a */ SELECT '${M}'`,
      `SELECT 1 /*! [a] */ , ${M} AS v`,
    ]) {
      const out = my(sql);
      assert.ok(!out.sql.includes(M), `${sql} -> ${out.sql}`);
      assert.equal(out.classification, 'withheld', sql);
    }
  });

  it('statements that differ only in their values share a fingerprint', () => {
    const a = my(`INSERT INTO people ([Owner's Name], api_key) VALUES ('alice', 'one')`);
    const b = my(`INSERT INTO people ([Owner's Name], api_key) VALUES ('bob', 'two')`);
    assert.equal(a.fingerprint, b.fingerprint);
    assert.equal(a.sql, b.sql);
  });

  it('keeps the statement type: the metadata that stays when the text does not', () => {
    assert.equal(my(`INSERT INTO [a'b] VALUES ('${M}')`).statementType, 'INSERT');
    assert.equal(my(`UPDATE [a'b] SET x = '${M}'`).statementType, 'UPDATE');
    assert.equal(my(`DELETE FROM [a'b] WHERE x = '${M}'`).statementType, 'DELETE');
    assert.equal(my(`SELECT [a'b], '${M}'`).statementType, 'SELECT');
  });

  describe('negative controls: nothing changes where no "[" is outside a literal', () => {
    for (const [sql, expected] of [
      [`SELECT '[x]' FROM t WHERE a = '['`, 'SELECT ? FROM t WHERE a = ?'],
      [`SELECT "[x" FROM t`, 'SELECT ? FROM t'],
      ['SELECT `a[b` FROM t', 'SELECT `a[b` FROM t'],
      ['SELECT `a[b]` FROM t', 'SELECT `a[b]` FROM t'],
      [`SELECT JSON_VALUE(a, '$[0]') FROM t`, 'SELECT JSON_VALUE(a, ?) FROM t'],
      [`SELECT a->'$[0].b' FROM t`, 'SELECT a -> ? FROM t'],
      ['SELECT 1 /* [ */, 2', 'SELECT ?, ?'],
      ['SELECT 1 -- [\n, 2', 'SELECT ?, ?'],
      ['SELECT 1 # [\n, 2', 'SELECT ?, ?'],
    ] as Array<[string, string]>) {
      it(sql, () => {
        const out = my(sql);
        assert.equal(out.sql, expected);
        assert.equal(out.classification, 'recognized');
        assert.equal(out.patternsReadable, true);
      });
    }
  });

  it('engines where "[" means something else keep their reading', () => {
    assert.equal(normalizeSql('SELECT [a] FROM [t] WHERE x = 1', { dialect: 'sqlite' }).sql, 'SELECT [a] FROM [t] WHERE x = ?');
    assert.equal(pg('SELECT a[1], b[2:3] FROM t').classification, 'recognized');
    assert.equal(pg(`SELECT a[1], '${M}' FROM t`).sql, 'SELECT a [ ? ], ? FROM t');
  });
});

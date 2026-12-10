import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSql, type NormalizedSql } from '@sqlorbit/core';
import { allOutputsOf } from './helpers';

/**
 * F-1 of a fresh assessment of an earlier development commit (an internal report): name positions no server checks, measured live on
 * PostgreSQL 17.11, MariaDB 11.4.13, MySQL 8.4.13 and SQLite 3.51.3. Dispositions are in an internal record.
 *
 * One position was outside the documented contract and is corrected here: the storage-parameter list of `ALTER TABLE | INDEX | VIEW | MATERIALIZED VIEW … RESET (…)`
 * and `ALTER TABLE … ALTER COLUMN … RESET (…)`. PostgreSQL removes a parameter the relation holds and ignores any other name (accepted live for a marker word on
 * every form), while `SET (word = 1)` is rejected (22023). LIMITATIONS.md already said a setting's name under `ALTER … RESET` is not kept; the grammar kept it.
 *
 * The other positions the assessment listed are kept by the documented contract (LIMITATIONS.md, "Text in name positions"), and the second block pins that:
 * a change there is a documentation change first.
 */
const M = 'zqmarkf1';
const n = (dialect: 'postgres' | 'sqlite' | 'mysql', sql: string): NormalizedSql => normalizeSql(sql, { dialect });

describe('F-1: PostgreSQL storage-parameter names under RESET', () => {
  it('every name in ALTER … RESET (…) is one ?, on tables, columns, indexes and views, in every spelling', async () => {
    for (const [sql, expected] of [
      [`ALTER TABLE t RESET (${M})`, 'ALTER TABLE t RESET (?)'],
      [`alter table t reset (${M}, toast.${M})`, 'ALTER TABLE t reset (?, ?)'],
      [`ALTER TABLE t RESET (fillfactor, ${M})`, 'ALTER TABLE t RESET (?, ?)'],
      [`ALTER TABLE t RESET (toast.${M})`, 'ALTER TABLE t RESET (?)'],
      [`ALTER TABLE t RESET ("${M}")`, 'ALTER TABLE t RESET (?)'],
      [`ALTER TABLE t RESET (U&"${M}")`, 'ALTER TABLE t RESET (?)'],
      [`ALTER TABLE t RESET (U&"${M}" UESCAPE '!')`, 'ALTER TABLE t RESET (?)'],
      [`ALTER TABLE t RESET (/**/ ${M} /**/)`, 'ALTER TABLE t RESET (?)'],
      [`ALTER TABLE t ALTER COLUMN a RESET (${M})`, 'ALTER TABLE t ALTER COLUMN a RESET (?)'],
      [`ALTER TABLE t ALTER a RESET (n_distinct, ${M})`, 'ALTER TABLE t ALTER a RESET (?, ?)'],
      [`ALTER INDEX i RESET (${M})`, 'ALTER INDEX i RESET (?)'],
      [`ALTER VIEW v RESET (${M})`, 'ALTER VIEW v RESET (?)'],
      [`ALTER MATERIALIZED VIEW mv RESET (${M})`, 'ALTER MATERIALIZED VIEW mv RESET (?)'],
      [`ALTER TABLE t SET (fillfactor = 70), RESET (${M})`, 'ALTER TABLE t SET (fillfactor = ?), RESET (?)'],
    ] as Array<[string, string]>) {
      assert.equal(n('postgres', sql).sql, expected, sql);
      assert.ok(!(await allOutputsOf('postgres', [sql])).includes(M), `reached an output: ${sql}`);
    }
  });

  it('IF EXISTS forms keep nothing after the name, as before (R-3)', async () => {
    for (const sql of [`ALTER INDEX IF EXISTS i RESET (${M})`, `ALTER VIEW IF EXISTS v RESET (${M})`, `ALTER MATERIALIZED VIEW IF EXISTS mv RESET (${M})`]) {
      assert.doesNotMatch(n('postgres', sql).sql, new RegExp(M), sql);
      assert.ok(!(await allOutputsOf('postgres', [sql])).includes(M), `reached an output: ${sql}`);
    }
  });

  it('SET keeps the parameter name the server checks and redacts its value; the other RESET forms are unchanged', () => {
    for (const [sql, expected] of [
      ['ALTER TABLE t SET (fillfactor = 70)', 'ALTER TABLE t SET (fillfactor = ?)'],
      [`ALTER TABLE t SET (toast.${M} = 1)`, `ALTER TABLE t SET (toast.${M} = ?)`],
      ['ALTER INDEX i SET (fastupdate = off)', 'ALTER INDEX i SET (fastupdate = ?)'],
      ['ALTER TABLE t ALTER COLUMN a SET STATISTICS 100', 'ALTER TABLE t ALTER COLUMN a SET STATISTICS ?'],
      ['ALTER TABLE t RESET (fillfactor)', 'ALTER TABLE t RESET (?)'],
      [`ALTER ROLE r RESET app.${M}`, 'ALTER ROLE r RESET ?.?'],
      [`RESET app.${M}`, 'RESET ?.?'],
      ['RESET ALL', 'RESET ALL'],
      ['RESET search_path', 'RESET search_path'],
      ['SELECT reset FROM t WHERE a = 1', 'SELECT reset FROM t WHERE a = ?'],
    ] as Array<[string, string]>) {
      assert.equal(n('postgres', sql).sql, expected, sql);
    }
  });

  it('a malformed list is not a listed form', () => {
    for (const sql of [`ALTER TABLE t RESET (${M},)`, `ALTER TABLE t RESET (${M} = 1)`, `ALTER TABLE t RESET ()`, `ALTER TABLE t RESET (${M}`]) {
      const out = n('postgres', sql).sql;
      assert.doesNotMatch(out, new RegExp(M), sql);
      assert.equal(n('postgres', sql).classification, 'withheld', sql);
    }
  });

  it('the rule is PostgreSQL grammar: the same text on another dialect keeps no marker either', async () => {
    for (const dialect of ['mysql', 'sqlite'] as const) {
      const sql = `ALTER TABLE t RESET (${M})`;
      assert.doesNotMatch(n(dialect, sql).sql, new RegExp(M), dialect);
      assert.ok(!(await allOutputsOf(dialect, [sql])).includes(M), `reached an output on ${dialect}`);
    }
  });

  it('every RESET list on one relation shares one row, whatever it names', () => {
    const f = new Set([`ALTER TABLE t RESET (${M})`, 'ALTER TABLE t RESET (fillfactor)', 'ALTER TABLE t RESET ("x")', 'ALTER TABLE t RESET (toast.y)'].map((s) => n('postgres', s).fingerprint));
    assert.equal(f.size, 1);
  });
});

describe('F-1: name positions kept by the documented contract (LIMITATIONS.md, "Text in name positions")', () => {
  it('PostgreSQL channel, savepoint, prepared-statement, cursor and custom-setting names are kept, their values are not', () => {
    for (const [sql, expected] of [
      [`LISTEN ${M}`, `LISTEN ${M}`],
      [`UNLISTEN ${M}`, `UNLISTEN ${M}`],
      [`NOTIFY ${M}, 'p'`, `NOTIFY ${M}, ?`],
      [`SAVEPOINT ${M}`, `SAVEPOINT ${M}`],
      [`PREPARE ${M} AS SELECT 1`, `PREPARE ${M} AS SELECT ?`],
      [`DECLARE ${M} CURSOR FOR SELECT 1`, `DECLARE ${M} CURSOR FOR SELECT ?`],
      [`SET app.${M} = 'v'`, `SET app.${M} = ?`],
      [`SET LOCAL app.${M} TO 'v'`, `SET LOCAL app.${M} TO ?`],
      [`ALTER ROLE r SET app.${M} = 'v'`, `ALTER ROLE r SET app.${M} = ?`],
    ] as Array<[string, string]>) {
      assert.equal(n('postgres', sql).sql, expected, sql);
    }
  });

  it('MariaDB and MySQL savepoint, prepared-statement and maintenance-statement table names are kept', () => {
    for (const [sql, expected] of [
      [`SAVEPOINT ${M}`, `SAVEPOINT ${M}`],
      [`PREPARE ${M} FROM 'SELECT 1'`, `PREPARE ${M} FROM ?`],
      [`CHECK TABLE ${M}`, `CHECK TABLE ${M}`],
      [`OPTIMIZE TABLE ${M}`, `OPTIMIZE TABLE ${M}`],
      [`ANALYZE TABLE ${M}`, `ANALYZE TABLE ${M}`],
    ] as Array<[string, string]>) {
      assert.equal(n('mysql', sql).sql, expected, sql);
    }
  });

  it("SQLite view bodies, foreign-key targets, a parenthesized DEFAULT's function and a schema pragma's object are kept", () => {
    for (const [sql, expected] of [
      [`CREATE VIEW v AS SELECT ${M} FROM t`, `CREATE VIEW v AS SELECT ${M} FROM t`],
      [`CREATE TABLE t2 (a INT REFERENCES ${M})`, `CREATE TABLE t2 (a INT REFERENCES ${M})`],
      [`CREATE TABLE t2 (a TEXT DEFAULT (${M}()))`, `CREATE TABLE t2 (a TEXT DEFAULT (${M}()))`],
      [`CREATE TABLE t2 (a TEXT DEFAULT ${M})`, 'CREATE TABLE t2 (a TEXT DEFAULT ?)'],
      [`PRAGMA table_info(${M})`, `PRAGMA table_info(${M})`],
      [`PRAGMA ${M}`, 'PRAGMA ?'],
    ] as Array<[string, string]>) {
      assert.equal(n('sqlite', sql).sql, expected, sql);
    }
  });
});

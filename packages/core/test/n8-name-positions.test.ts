import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSql, type NormalizedSql } from '@sqlorbit/core';
import { allOutputsOf } from './helpers';

/**
 * SRC-01 N-8, from the same-model review of an earlier development commit (internal remediation record, sections 1 and 8;
 * the review's own report is outside the repository). N-8 named two positions where text the engine stores was kept: SQLite column types outside a
 * closed list, and MariaDB / MySQL `TABLESPACE`. Both are withheld since that fix. The wider N-8 risk, that a name position can hold anything, is a
 * documented residual (LIMITATIONS.md, "Text in name positions (SRC-01, N-8)").
 *
 * This file pins both sides of that contract. The first two blocks are the confidentiality requirement: the marker reaches no output (store,
 * snapshot, request details, fingerprint details and the dashboard API). The third block pins the positions the contract keeps, other than those
 * the F-1 follow-up already pins (unchecked-names-f1.test.ts): a change there is a documentation change first.
 */
const M = 'zqmarkn8';
const n = (dialect: 'postgres' | 'sqlite' | 'mysql', sql: string): NormalizedSql => normalizeSql(sql, { dialect });

async function reachesNoOutput(engine: string, statements: string[]): Promise<void> {
  const out = await allOutputsOf(engine, statements);
  assert.ok(!out.toLowerCase().includes(M), `${engine}: the marker reached an output`);
}

describe('N-8 (review): the two positions the review named keep nothing', () => {
  it('a SQLite column type outside the closed list withholds the statement, in every placement', async () => {
    const statements = [
      `CREATE TABLE t (a ${M})`,
      `CREATE TABLE t (a word ${M} word)`,
      `CREATE TABLE t (a VARCHAR(255), b ${M})`,
      `CREATE TABLE t (a INTEGER NOT NULL, b ${M} DEFAULT 1)`,
      `CREATE TEMP TABLE t (a ${M})`,
      `CREATE TABLE IF NOT EXISTS t (a ${M})`,
      `ALTER TABLE t ADD COLUMN b ${M}`,
      `ALTER TABLE t ADD b ${M}`,
      `CREATE TABLE t (a "${M}")`,
      `CREATE TABLE t (a [${M}])`,
      `CREATE TABLE t (a \`${M}\`)`,
    ];
    for (const sql of statements) {
      const r = n('sqlite', sql);
      assert.ok(!r.sql.toLowerCase().includes(M), `${sql} -> ${r.sql}`);
      assert.equal(r.classification, 'withheld', sql);
    }
    await reachesNoOutput('sqlite', statements);
  });

  it('the closed list itself is kept, so real schemas stay readable', () => {
    for (const [sql, expected] of [
      ['CREATE TABLE t (a VARCHAR(255), b INTEGER, c TEXT NOT NULL)', 'CREATE TABLE t (a VARCHAR(?), b INTEGER, c TEXT NOT NULL)'],
      ['CREATE TABLE t (a UNSIGNED BIG INT, b DOUBLE PRECISION, c DECIMAL(10, 5))', 'CREATE TABLE t (a UNSIGNED BIG INT, b DOUBLE PRECISION, c DECIMAL(?, ?))'],
      ['CREATE TABLE t (a BLOB, b REAL, c BOOLEAN, d DATETIME, e JSON)', 'CREATE TABLE t (a BLOB, b REAL, c BOOLEAN, d DATETIME, e JSON)'],
      ['ALTER TABLE t ADD COLUMN b NUMERIC', 'ALTER TABLE t ADD COLUMN b NUMERIC'],
    ] as Array<[string, string]>) {
      const r = n('sqlite', sql);
      assert.equal(r.sql, expected, sql);
      assert.equal(r.classification, 'recognized', sql);
    }
  });

  it('MariaDB and MySQL TABLESPACE withholds the statement, as a table option, on ALTER and in partitions', async () => {
    const statements = [
      `CREATE TABLE t (a INT) TABLESPACE ${M}`,
      `CREATE TABLE t (a INT) TABLESPACE = ${M}`,
      `CREATE TABLE t (a INT) ENGINE = InnoDB TABLESPACE ${M}`,
      `ALTER TABLE t TABLESPACE ${M}`,
      `ALTER TABLE t TABLESPACE = ${M}`,
      `CREATE TABLE t (a INT) PARTITION BY HASH (a) (PARTITION p0 TABLESPACE ${M})`,
      `CREATE TABLE t (a INT) TABLESPACE \`${M}\``,
    ];
    for (const sql of statements) {
      const r = n('mysql', sql);
      assert.ok(!r.sql.toLowerCase().includes(M), `${sql} -> ${r.sql}`);
      assert.equal(r.classification, 'withheld', sql);
    }
    await reachesNoOutput('mysql', statements);
    await reachesNoOutput('mariadb', statements);
  });
});

describe('N-8: the other positions LIMITATIONS.md lists as not kept show ? and reach no output', () => {
  it('SQLite CAST types and collations, ODBC escape words and SQL/XML names outside the lists', async () => {
    const cases: Array<[string, string, string]> = [
      ['sqlite', `SELECT CAST(a AS ${M}) FROM t`, 'SELECT CAST(a AS ?) FROM t'],
      ['sqlite', `CREATE TABLE t (a INT COLLATE ${M})`, 'CREATE TABLE t (a INT COLLATE ?)'],
      ['mysql', `SELECT {${M} 1}`, 'SELECT { ? ? }'],
      ['postgres', `SELECT xmlelement(name ${M})`, 'SELECT xmlelement(name ?)'],
    ];
    for (const [dialect, sql, expected] of cases) assert.equal(n(dialect as 'sqlite' | 'mysql' | 'postgres', sql).sql, expected, sql);
    await reachesNoOutput('sqlite', cases.filter(([d]) => d === 'sqlite').map(([, s]) => s));
    await reachesNoOutput('mysql', cases.filter(([d]) => d === 'mysql').map(([, s]) => s));
    await reachesNoOutput('postgres', cases.filter(([d]) => d === 'postgres').map(([, s]) => s));
  });

  it('the listed words of those positions stay', () => {
    assert.equal(n('sqlite', 'SELECT CAST(a AS INTEGER) FROM t').sql, 'SELECT CAST(a AS INTEGER) FROM t');
    assert.equal(n('sqlite', 'CREATE TABLE t (a TEXT COLLATE NOCASE)').sql, 'CREATE TABLE t (a TEXT COLLATE NOCASE)');
    assert.equal(n('mysql', 'CREATE TABLE t (a INT) ENGINE = InnoDB').sql, 'CREATE TABLE t (a INT) ENGINE = InnoDB');
  });
});

describe('N-8 residual: name positions the documented contract keeps (LIMITATIONS.md, "Text in name positions")', () => {
  it('table, column, constraint, index and alias names are kept as written; values beside them are not', () => {
    for (const [dialect, sql, expected] of [
      ['postgres', `CREATE TABLE ${M} (${M}_c int CONSTRAINT ${M}_k CHECK (${M}_c > 0))`, `CREATE TABLE ${M} (${M}_c int CONSTRAINT ${M}_k CHECK (${M}_c > ?))`],
      ['postgres', `CREATE INDEX ${M}_i ON t (a)`, `CREATE INDEX ${M}_i ON t (a)`],
      ['postgres', `SELECT a AS ${M} FROM t WHERE b = 'v'`, `SELECT a AS ${M} FROM t WHERE b = ?`],
      ['sqlite', `CREATE TABLE ${M} (${M}_c TEXT)`, `CREATE TABLE ${M} (${M}_c TEXT)`],
      ['mysql', `SELECT ${M}.a FROM t AS ${M}`, `SELECT ${M}.a FROM t AS ${M}`],
    ] as Array<['postgres' | 'sqlite' | 'mysql', string, string]>) {
      assert.equal(n(dialect, sql).sql, expected, sql);
    }
  });

  it('names after IF [NOT] EXISTS, user variables, JSON_TABLE columns and SQLite module names are kept', () => {
    for (const [dialect, sql, expected] of [
      ['postgres', `DROP TABLE IF EXISTS ${M}`, `DROP TABLE IF EXISTS ${M}`],
      ['mysql', `SELECT @${M}`, `SELECT @${M}`],
      ['mysql', `SET @${M} = 1`, `SET @${M} = ?`],
      ['mysql', `SELECT * FROM JSON_TABLE('[]', '$[*]' COLUMNS (${M} INT PATH '$')) AS jt`, `SELECT * FROM JSON_TABLE(?, ? COLUMNS (${M} INT PATH ?)) AS jt`],
      ['sqlite', `CREATE VIRTUAL TABLE v USING ${M}(a)`, `CREATE VIRTUAL TABLE v USING ${M}(?)`],
    ] as Array<['postgres' | 'sqlite' | 'mysql', string, string]>) {
      assert.equal(n(dialect, sql).sql, expected, sql);
    }
  });
});

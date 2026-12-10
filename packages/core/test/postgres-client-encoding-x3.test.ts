import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSql, type NormalizedSql } from '@sqlorbit/core';
import { allOutputsOf, assertTimeInProportion } from './helpers';

/**
 * X-3, from the same-model review of an earlier development commit: on PostgreSQL with `backslash_quote = on` and a client-only encoding, the server and this code read a literal
 * differently when a backslash follows a non-ASCII character. The statement below is the review's own (REPORT.md, X-3), with a marker word. It was not run
 * again on a server for this work. These pin the reading: such a literal ends what is read, whatever the server's settings.
 */
const M = 'zqmarkx3';
const pg = (sql: string): NormalizedSql => normalizeSql(sql, { dialect: 'postgres' });
const AMBIGUOUS = '/* rest redacted: ambiguous quoting */';

describe('X-3: PostgreSQL, a backslash after a non-ASCII character in a literal', () => {
  it("the review's statement keeps nothing after the literal", async () => {
    const sql = `SELECT E'Ł\\\\' ${M} ' AS v`;
    const n = pg(sql);
    assert.equal(n.sql, `SELECT ? ${AMBIGUOUS}`);
    assert.equal(n.classification, 'withheld');
    assert.equal(n.patternsReadable, false);
    assert.ok(!(await allOutputsOf('postgres', [sql])).includes(M), 'reached an output');
  });

  it('in E-strings, plain strings and other prefixed strings, with any non-ASCII character before the backslash', async () => {
    const chars = ['Ł', 'é', '€', 'あ', '\u{1f600}', ' '];
    const shapes = (c: string): string[] => [
      `SELECT E'${c}\\' ${M} ' AS v`,
      `SELECT e'a${c}b\\' ${M} '`,
      `SELECT E'${c}' || E'${c}\\' ${M} '`,
      `SELECT '${c}\\' ${M} ' AS v`,
      `SELECT N'${c}\\' ${M} '`,
      `INSERT INTO t VALUES (E'${c}\\\\', '${M}')`,
      `SELECT a FROM t WHERE b = E'${c}\\'' AND c = '${M}'`,
    ];
    for (const c of chars) {
      for (const sql of shapes(c)) {
        const n = pg(sql);
        assert.doesNotMatch(n.sql, new RegExp(M), sql);
        assert.ok(n.sql.endsWith(AMBIGUOUS), sql);
        assert.ok(!(await allOutputsOf('postgres', [sql])).includes(M), `reached an output: ${sql}`);
      }
    }
  });

  it('negative controls: what has one reading in every encoding is read as before', () => {
    for (const [sql, expected] of [
      [`SELECT E'a\\' b' AS v, 1`, 'SELECT ? AS v, ?'],
      [`SELECT E'\\\\Ł' AS v, 1`, 'SELECT ? AS v, ?'],
      [`SELECT 'Ł' AS v, 1`, 'SELECT ? AS v, ?'],
      [`SELECT E'Ł' AS v, 1`, 'SELECT ? AS v, ?'],
      [`SELECT 'Ł', E'\\n' AS v, 1`, 'SELECT ?, ? AS v, ?'],
      [`SELECT "Ł\\" FROM t`, `SELECT "Ł\\" FROM t`],
      [`SELECT $$Ł\\$$ AS v, 1`, 'SELECT ? AS v, ?'],
    ] as Array<[string, string]>) {
      assert.equal(pg(sql).sql, expected, sql);
    }
  });

  it('MariaDB, MySQL and SQLite readings are not changed by this rule', () => {
    assert.equal(normalizeSql(`SELECT 'Ł\\\\' AS v, 1`, { dialect: 'sqlite' }).sql, 'SELECT ? AS v, ?');
    // MySQL reads up to the first non-ASCII character, always (R-1, K-1), and that is unchanged.
    assert.equal(normalizeSql(`SELECT 1, 'Ł\\\\' AS v`, { dialect: 'mysql' }).sql, 'SELECT ?, ? /* rest redacted: encoding not verified */');
  });

  it('stays linear in the length of a literal', () => {
    const make = (k: number) => `SELECT E'${'Ł'.repeat(k)}${'a'.repeat(k)}'`;
    assertTimeInProportion((s: string) => normalizeSql(s, { dialect: 'postgres', maxInputLength: 1_000_000 }), make(20_000), make(200_000), 'X-3 scan');
  });
});

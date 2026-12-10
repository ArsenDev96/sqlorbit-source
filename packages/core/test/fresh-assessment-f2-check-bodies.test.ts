import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { normalizeSql } from '@sqlorbit/core';
import { allOutputsOf } from './helpers';

/**
 * F-2 (Info) of a fresh AI assessment of an earlier development commit. Its report and the summaries of its dispositions are internal
 * records, not published.
 *
 * The finding: MySQL 5.7 parses and discards `CHECK (…)`, so a bare word kept in a CHECK body is not checked by that server. Disposition:
 * documented, no code change. MySQL 5.7 is not a supported server; MySQL 8.0.16 and later and MariaDB 10.2.1 and later enforce CHECK, and reject a
 * word that names no column. These tests pin the behaviour the disposition rests on, so that a change to it, or to its documentation, is noticed:
 * every literal in a CHECK body is `?` on every supported server's rules, and a bare word stays as a name. The MySQL 5.7 behaviour itself cannot be
 * tested here: no MySQL 5.7 image runs in CI.
 */
const M = 'zqmarkf2';
const repo = resolve(__dirname, '..', '..', '..', '..');

describe('F-2 (fresh assessment): CHECK bodies on MariaDB and MySQL', () => {
  it('every literal in a CHECK body is ?, in column and table constraints, on CREATE and ALTER', async () => {
    const statements: Array<[string, string]> = [
      ['CREATE TABLE t (a INT, CHECK (a > 5))', 'CREATE TABLE t (a INT, CHECK (a > ?))'],
      [`CREATE TABLE t (a INT, CHECK (a = '${M}'))`, 'CREATE TABLE t (a INT, CHECK (a = ?))'],
      [`CREATE TABLE t (a INT, CONSTRAINT c CHECK (a = "${M}"))`, 'CREATE TABLE t (a INT, CONSTRAINT c CHECK (a = ?))'],
      [`CREATE TABLE t (a VARCHAR(9) CHECK (a <> '${M}'))`, 'CREATE TABLE t (a VARCHAR(?) CHECK (a <> ?))'],
      [`ALTER TABLE t ADD CONSTRAINT c CHECK (a IN ('${M}', 'x'))`, 'ALTER TABLE t ADD CONSTRAINT c CHECK (a IN (...))'], // an IN list collapses, as everywhere
    ];
    for (const [sql, expected] of statements) assert.equal(normalizeSql(sql, { dialect: 'mysql' }).sql, expected, sql);
    for (const engine of ['mysql', 'mariadb']) {
      const out = await allOutputsOf(engine, statements.map(([s]) => s));
      assert.ok(!out.includes(M), `${engine}: a literal from a CHECK body reached an output`);
    }
  });

  it('a bare word in a CHECK body stays as a name: the supported servers reject one that names no column', () => {
    for (const [sql, expected] of [
      [`CREATE TABLE t (a INT, CHECK (a = ${M}))`, `CREATE TABLE t (a INT, CHECK (a = ${M}))`],
      [`CREATE TABLE t (a INT CHECK (a <> ${M}))`, `CREATE TABLE t (a INT CHECK (a <> ${M}))`],
      [`ALTER TABLE t ADD CONSTRAINT c CHECK (a = ${M})`, `ALTER TABLE t ADD CONSTRAINT c CHECK (a = ${M})`],
    ] as Array<[string, string]>) {
      assert.equal(normalizeSql(sql, { dialect: 'mysql' }).sql, expected, sql);
    }
  });

  it('SECURITY.md states the version floor the disposition relies on', () => {
    const security = readFileSync(join(repo, 'SECURITY.md'), 'utf8');
    assert.match(security, /MySQL 5\.7 parses and discards `CHECK \(…\)`/);
    assert.match(security, /MySQL 8\.0\.16 and later and MariaDB 10\.2\.1 and later, which enforce `CHECK`/);
    assert.match(security, /MySQL 5\.7 \(end of life October 2023\) is not a supported server/);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSql, type NormalizedSql } from '@sqlorbit/core';
import { allOutputsOf } from './helpers';

/**
 * X-4, from the same-model review of an earlier development commit: name positions the server accepts without checking, outside the N-8 list. Three are made `?` here,
 * each by a rule the code already applies elsewhere (R-5's RESET rule, the closed lists of SQLite CAST types and pragma settings). The fourth,
 * MariaDB and MySQL `ALTER TABLE t ORDER BY word`, did not reproduce: on InnoDB all four servers rejected an unknown column (ER_BAD_FIELD_ERROR),
 * so the name is checked and is kept like other column names. Server behaviour: internal verification records, not published. These pin the reading.
 */
const M = 'zqmarkx4';
const n = (dialect: 'postgres' | 'sqlite' | 'mysql', sql: string): NormalizedSql => normalizeSql(sql, { dialect });

describe('X-4: PostgreSQL RESET', () => {
  it('a qualified setting name under RESET is ?, in every spelling, as under ALTER … RESET (R-5)', async () => {
    for (const [sql, expected] of [
      [`RESET app.${M}`, 'RESET ?.?'],
      [`reset APP.${M};`, 'reset ?.?'],
      [`RESET "app".${M}`, 'RESET ?.?'],
      [`RESET app."${M}"`, 'RESET ?.?'],
      [`RESET a.b.${M}`, 'RESET ?.?.?'],
      [`RESET /**/ app . ${M}`, 'RESET ?.?'],
      [`SET app.a = 1; RESET app.${M}`, 'SET app.a = ?; RESET ?.?'],
      [`ALTER ROLE r RESET app.${M}`, 'ALTER ROLE r RESET ?.?'],
    ] as Array<[string, string]>) {
      assert.equal(n('postgres', sql).sql, expected, sql);
      assert.ok(!(await allOutputsOf('postgres', [sql])).includes(M), `reached an output: ${sql}`);
    }
  });

  it('U&"…" spellings keep no value', async () => {
    for (const sql of [`RESET app.U&"${M}"`, `RESET U&"app".${M}`, `RESET app.U&"${M}" UESCAPE '!'`]) {
      assert.doesNotMatch(n('postgres', sql).sql, new RegExp(M), sql);
      assert.ok(!(await allOutputsOf('postgres', [sql])).includes(M), `reached an output: ${sql}`);
    }
  });

  it('a one-part name, which the server checks, is kept, as are the fixed forms; other statements are untouched', () => {
    for (const sql of ['RESET ALL', 'RESET TIME ZONE', 'reset session authorization', 'RESET search_path', 'RESET ROLE', 'RESET x', 'RESET "x"']) assert.equal(n('postgres', sql).sql, sql);
    assert.equal(n('postgres', 'SELECT reset FROM t WHERE a = 1').sql, 'SELECT reset FROM t WHERE a = ?');
    assert.equal(n('postgres', `SET app.${M} = 1`).sql, `SET app.${M} = ?`);
    assert.equal(n('postgres', `SHOW app.${M}`).sql, `SHOW app.${M}`);
  });

  it('every RESET of a qualified setting shares one row', () => {
    const f = new Set([`RESET app.${M}`, 'RESET app.other', 'RESET a.b', `RESET app."${M}"`].map((s) => n('postgres', s).fingerprint));
    assert.equal(f.size, 1);
  });
});

describe('X-4: SQLite PRAGMA names', () => {
  it('a pragma name SQLite does not know is ?', async () => {
    for (const [sql, expected] of [
      [`PRAGMA ${M}`, 'PRAGMA ?'],
      [`pragma ${M};`, 'pragma ?'],
      [`PRAGMA main.${M}`, 'PRAGMA main.?'],
      [`PRAGMA ${M} = 1`, 'PRAGMA ? = ?'],
      [`PRAGMA ${M} = word`, 'PRAGMA ? = ?'],
      [`PRAGMA ${M}(t)`, 'PRAGMA ? (?)'],
      [`PRAGMA "${M}"`, 'PRAGMA ?'],
      [`PRAGMA [${M}]`, 'PRAGMA ?'],
      [`PRAGMA \`${M}\``, 'PRAGMA ?'],
    ] as Array<[string, string]>) {
      assert.equal(n('sqlite', sql).sql, expected, sql);
      assert.ok(!(await allOutputsOf('sqlite', [sql])).includes(M), `reached an output: ${sql}`);
    }
  });

  it("SQLite's own pragmas keep their names and their own settings", () => {
    for (const [sql, expected] of [
      ['PRAGMA foreign_keys = ON', 'PRAGMA foreign_keys = ON'],
      ['PRAGMA main.journal_mode', 'PRAGMA main.journal_mode'],
      ['PRAGMA journal_mode = WAL', 'PRAGMA journal_mode = WAL'],
      ['PRAGMA table_info(t)', 'PRAGMA table_info(t)'],
      ['PRAGMA user_version = 3', 'PRAGMA user_version = ?'],
      ['PRAGMA legacy_file_format = ON', 'PRAGMA legacy_file_format = ON'],
      ['PRAGMA default_cache_size', 'PRAGMA default_cache_size'],
      ['PRAGMA optimize', 'PRAGMA optimize'],
    ] as Array<[string, string]>) {
      assert.equal(n('sqlite', sql).sql, expected, sql);
    }
  });

  it("SQLCipher's documented pragmas keep their names, not their values; a known name may be quoted", () => {
    assert.equal(n('sqlite', `PRAGMA key = ${M}`).sql, 'PRAGMA KEY = ?');
    assert.equal(n('sqlite', 'PRAGMA cipher_compatibility = 4').sql, 'PRAGMA cipher_compatibility = ?');
    assert.equal(n('sqlite', `PRAGMA [foreign_keys] = ${M}`).sql, 'PRAGMA [foreign_keys] = ?');
    assert.equal(n('sqlite', `PRAGMA cipher_${M} = 1`).sql, 'PRAGMA ? = ?');
    assert.equal(n('sqlite', `PRAGMA "foreign_keys${M}"`).sql, 'PRAGMA ?');
  });
});

describe('X-4: SQLite COLLATE', () => {
  it('a collation other than BINARY, NOCASE and RTRIM is ?, wherever it stands', async () => {
    for (const [sql, expected] of [
      [`SELECT 'a' COLLATE ${M}`, 'SELECT ? COLLATE ?'],
      [`SELECT a COLLATE "${M}" FROM t`, 'SELECT a COLLATE ? FROM t'],
      [`SELECT a FROM t ORDER BY a COLLATE ${M}`, 'SELECT a FROM t ORDER BY a COLLATE ?'],
      [`CREATE TABLE t (a TEXT COLLATE ${M})`, 'CREATE TABLE t (a TEXT COLLATE ?)'],
      [`CREATE INDEX i ON t (a COLLATE ${M})`, 'CREATE INDEX i ON t (a COLLATE ?)'],
    ] as Array<[string, string]>) {
      assert.equal(n('sqlite', sql).sql, expected, sql);
      assert.ok(!(await allOutputsOf('sqlite', [sql])).includes(M), `reached an output: ${sql}`);
    }
  });

  it('the built-in collations stay, in any case', () => {
    for (const c of ['BINARY', 'nocase', 'RTrim']) assert.equal(n('sqlite', `SELECT a FROM t ORDER BY a COLLATE ${c}`).sql, `SELECT a FROM t ORDER BY a COLLATE ${c}`);
  });

  it('PostgreSQL and MySQL collations are not touched by this rule', () => {
    assert.equal(n('postgres', 'SELECT a COLLATE "C" FROM t').sql, 'SELECT a COLLATE "C" FROM t');
    assert.equal(n('mysql', 'SELECT a COLLATE utf8mb4_bin FROM t').sql, 'SELECT a COLLATE utf8mb4_bin FROM t');
  });
});

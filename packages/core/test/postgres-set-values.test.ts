import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertKeptOrWithheld, STATEMENT_WITHHELD } from './helpers';
import { normalizeSql, type SqlDialect } from '@sqlorbit/core';
import { allOutputsOf, assertTimeInProportion } from './helpers';

/**
 * Independent report of 2026-11-03, finding V-2. PostgreSQL's grammar takes a bare word or a double-quoted token as a
 * string in a setting's value (`var_value`: opt_boolean_or_string, NonReservedWord): `SET app.x = secret` and `SET app.x =
 * "secret"` set the value to that text. These statements succeed, so failed-statement withholding does not apply.
 */
const M = 'ZQSETMARKZQ';
const pg = (sql: string) => normalizeSql(sql, { dialect: 'postgres' }).sql;

describe('V-2: PostgreSQL setting values', () => {
  it('replaces the value in every form the report names', () => {
    const cases = [
      [`SET x = ${M}`, 'SET x = ?'],
      [`SET x TO ${M}`, 'SET x TO ?'],
      [`SET LOCAL x = ${M}`, 'SET LOCAL x = ?'],
      [`SET LOCAL x TO ${M}`, 'SET LOCAL x TO ?'],
      [`ALTER ROLE r SET x = ${M}`, 'ALTER ROLE r SET x = ?'],
      [`ALTER DATABASE d SET x = ${M}`, 'ALTER DATABASE d SET x = ?'],
      [`ALTER SYSTEM SET x = ${M}`, 'ALTER SYSTEM SET x = ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(pg(sql as string), expected as string, sql as string);
  });

  it('replaces it in the alternative syntax: SESSION, TO, quoted values, lists, qualified and quoted names', () => {
    const cases = [
      [`SET SESSION x = ${M}`, 'SET SESSION x = ?'],
      [`SET SESSION x TO ${M}`, 'SET SESSION x TO ?'],
      [`SET x = "${M}"`, 'SET x = ?'],
      [`SET LOCAL x TO "${M}"`, 'SET LOCAL x TO ?'],
      [`SET x = '${M}'`, 'SET x = ?'],
      [`SET x = E'${M}'`, 'SET x = ?'],
      [`SET x = $$${M}$$`, 'SET x = ?'],
      [`SET x = U&"${M}"`, 'SET x = ? & ?'],
      [`SET app.tenant.id = ${M}`, 'SET app.tenant.id = ?'],
      [`SET "app.key" = ${M}`, 'SET "app.key" = ?'],
      [`SET search_path = ${M}, public`, 'SET search_path = ?, public'],
      [`SET search_path TO public, "${M}", ${M}`, 'SET search_path TO public, ?, ?'],
      [`ALTER ROLE r SET x TO ${M}`, 'ALTER ROLE r SET x TO ?'],
      [`ALTER ROLE r IN DATABASE d SET x = ${M}`, 'ALTER ROLE r IN DATABASE d SET x = ?'],
      [`ALTER ROLE ALL SET x = "${M}"`, 'ALTER ROLE ALL SET x = ?'],
      [`ALTER ROLE ALL IN DATABASE d SET x TO ${M}`, 'ALTER ROLE ALL IN DATABASE d SET x TO ?'],
      [`ALTER ROLE "r one" SET x = ${M}`, 'ALTER ROLE "r one" SET x = ?'],
      [`ALTER USER r SET x = ${M}`, 'ALTER USER r SET x = ?'],
      [`ALTER USER r IN DATABASE d SET x = ${M}`, 'ALTER USER r IN DATABASE d SET x = ?'],
      [`ALTER DATABASE "d one" SET x TO ${M}`, 'ALTER DATABASE "d one" SET x TO ?'],
      [`ALTER SYSTEM SET x TO "${M}"`, 'ALTER SYSTEM SET x TO ?'],
      [`SET TIME ZONE ${M}`, 'SET TIME ZONE ?'],
      [`SET LOCAL TIME ZONE "${M}"`, 'SET LOCAL TIME ZONE ?'],
      // A role or a table that is itself named like a keyword.
      [`ALTER ROLE set SET x = ${M}`, 'ALTER ROLE SET SET x = ?'],
      [`ALTER DATABASE set SET x = ${M}`, 'ALTER DATABASE SET SET x = ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(pg(sql as string), expected as string, sql as string);
  });

  it('replaces it in function and procedure SET clauses, stopping where the clause ends', () => {
    const cases = [
      [`ALTER FUNCTION f() SET x = ${M}`, 'ALTER FUNCTION f() SET x = ?'],
      [`ALTER FUNCTION f SET x TO "${M}"`, 'ALTER FUNCTION f SET x TO ?'],
      [`ALTER FUNCTION s.f(int, text) SECURITY DEFINER SET x = ${M} RESTRICT`, 'ALTER FUNCTION s.f(int, text) SECURITY DEFINER SET x = ? RESTRICT'],
      [`ALTER PROCEDURE p() SET x = ${M}`, 'ALTER PROCEDURE p() SET x = ?'],
      [`ALTER ROUTINE f() SET x = ${M}`, 'ALTER ROUTINE f() SET x = ?'],
      [`CREATE FUNCTION f() RETURNS int LANGUAGE sql SET x = ${M} AS 'select 1'`, 'CREATE FUNCTION f() RETURNS int LANGUAGE sql SET x = ? AS ?'],
      [`CREATE OR REPLACE FUNCTION f(a int DEFAULT 1) RETURNS int SET x TO ${M} SET y = "${M}" LANGUAGE sql AS 'select 1'`, 'CREATE OR REPLACE FUNCTION f(a int DEFAULT ?) RETURNS int SET x TO ? SET y = ? LANGUAGE sql AS ?'],
      [`CREATE PROCEDURE p() SET x = ${M}, ${M} LANGUAGE sql AS 'select 1'`, 'CREATE PROCEDURE p() SET x = ?, ? LANGUAGE sql AS ?'],
      [`CREATE FUNCTION set() RETURNS int SET x = ${M} LANGUAGE sql AS 'select 1'`, 'CREATE FUNCTION SET() RETURNS int SET x = ? LANGUAGE sql AS ?'],
      [`ALTER FUNCTION s.set SET x = ${M}`, 'ALTER FUNCTION s.SET SET x = ?'],
      // Values of several tokens must not end the clause early.
      [`CREATE FUNCTION f() RETURNS int SET x = U&"${M}" LANGUAGE sql AS 'a'`, 'CREATE FUNCTION f() RETURNS int SET x = ? & ? LANGUAGE sql AS ?'],
      [`CREATE FUNCTION f() RETURNS int SET x = U&"${M}" UESCAPE '!', ${M} LANGUAGE sql AS 'a'`, "CREATE FUNCTION f() RETURNS int SET x = ? & ? UESCAPE ?, ? LANGUAGE sql AS ?"],
      [`CREATE FUNCTION f() RETURNS int SET x TO -1, ${M} LANGUAGE sql AS 'a'`, 'CREATE FUNCTION f() RETURNS int SET x TO - ?, ? LANGUAGE sql AS ?'],
      [`ALTER FUNCTION f() SET x TO +1, "${M}", ${M}`, 'ALTER FUNCTION f() SET x TO + ?, ?, ?'],
      // What follows a role name in a routine is the next option.
      ['CREATE FUNCTION f() RETURNS int SET ROLE r LANGUAGE sql AS ?', 'CREATE FUNCTION f() RETURNS int SET ROLE r LANGUAGE sql AS ?'],
      ['CREATE FUNCTION f() RETURNS int SET SESSION AUTHORIZATION r LANGUAGE sql AS ?', 'CREATE FUNCTION f() RETURNS int SET SESSION AUTHORIZATION r LANGUAGE sql AS ?'],
      ['CREATE FUNCTION f() RETURNS int SET x FROM CURRENT LANGUAGE sql AS ?', 'CREATE FUNCTION f() RETURNS int SET x FROM CURRENT LANGUAGE sql AS ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(pg(sql as string), expected as string, sql as string);
  });

  it('holds across comments, whitespace, case and several statements', () => {
    const cases = [
      [`set x=${M}`, 'SET x = ?'],
      [`SeT   LoCaL\n\tx\n=\n${M}`, 'SET LoCaL x = ?'],
      [`sEt x tO ${M};`, 'SET x tO ?'],
      [`/* c */ SET /* c */ x /* c */ = /* c */ ${M} -- c`, 'SET x = ?'],
      [`SET x = /* a /* nested */ b */ ${M}`, 'SET x = ?'],
      [`SET x = -- c\n${M}`, 'SET x = ?'],
      [`alter role r set x=${M}`, 'ALTER role r SET x = ?'],
      [`ALTER/**/SYSTEM/**/SET/**/x/**/TO/**/${M}`, 'ALTER SYSTEM SET x TO ?'],
      [`SELECT 1; SET x = ${M}`, 'SELECT ?; SET x = ?'],
      [`SET x = ${M}; SET y = ${M}; SELECT a FROM t`, 'SET x = ?; SET y = ?; SELECT a FROM t'],
      [`;;SET x = ${M}`, ';; SET x = ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(pg(sql as string), expected as string, sql as string);
  });

  it('fails closed where the statement is not understood (statements PostgreSQL rejects)', () => {
    const cases = [
      [`SET ${M}`, 'SET ?'],
      [`SET LOCAL ${M}`, 'SET LOCAL ?'],
      [`SET x ${M}`, 'SET ? ?'],
      [`SET x ${M} ${M} = ${M}`, 'SET ? ? ? = ?'],
      [`SET x = ${M} ${M}`, 'SET x = ? ?'],
      [`SET x = ${M}.${M}`, 'SET x = ?.?'],
      [`SET x = on ${M}`, 'SET x = ? ?'],
      [`SET 'x' ${M}`, 'SET ? ?'],
      [`SET x FROM ${M}`, 'SET ? ? ?'],
      [`SET x FROM CURRENT ${M}`, 'SET ? ? ? ?'],
      [`SET NAMES ${M}`, 'SET NAMES ?'],
      [`SET SCHEMA ${M}`, 'SET SCHEMA ?'],
      [`SET CATALOG ${M}`, 'SET CATALOG ?'],
      [`SET XML OPTION ${M}`, 'SET XML OPTION ?'],
      [`SET ROLE r ${M}`, 'SET ROLE r ?'],
      [`SET SESSION AUTHORIZATION r ${M}`, 'SET SESSION AUTHORIZATION r ?'],
      [`SET TRANSACTION ${M}`, 'SET TRANSACTION ?'],
      [`SET TRANSACTION ISOLATION LEVEL ${M}`, 'SET TRANSACTION ISOLATION LEVEL ?'],
      [`SET SESSION CHARACTERISTICS AS TRANSACTION ${M}`, 'SET SESSION CHARACTERISTICS AS TRANSACTION ?'],
      [`SET SESSION CHARACTERISTICS AS ${M}`, 'SET SESSION CHARACTERISTICS ? ?'],
      [`SET SESSION CHARACTERISTICS ${M}`, 'SET SESSION CHARACTERISTICS ?'],
      [`ALTER SYSTEM SET x ${M}`, 'ALTER SYSTEM SET ? ?'],
      [`ALTER ROLE r SET x ${M}`, 'ALTER ROLE r SET ? ?'],
      [`ALTER FUNCTION f() SET x ${M}`, 'ALTER FUNCTION f() SET ? ?'],
      [`ALTER FUNCTION f() SET ${M}`, 'ALTER FUNCTION f() SET ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(pg(sql as string), expected as string, sql as string);
  });

  it('keeps setting names and known settings readable, so their fingerprints do not change', () => {
    const unchanged = [
      'SET search_path = public',
      'SET search_path TO public, pg_catalog',
      'SET search_path = "$user", public',
      'SET client_encoding TO UTF8',
      'SET client_min_messages = warning',
      'SET standard_conforming_strings = ON',
      'SET enable_seqscan = off',
      'SET x = DEFAULT',
      'SET x TO DEFAULT',
      'SET LOCAL x = DEFAULT',
      'SET statement_timeout = ?',
      'SET lock_timeout = ?',
      'SET TIME ZONE UTC',
      'SET TIME ZONE LOCAL',
      'SET TIME ZONE DEFAULT',
      'SET TIME ZONE ?',
      'SET timezone TO UTC',
      'SET datestyle = ISO, DMY',
      'SET bytea_output = hex',
      'SET session_replication_role = replica',
      'SET x FROM CURRENT',
      'ALTER ROLE r SET search_path = public',
      'ALTER ROLE r SET x FROM CURRENT',
      'ALTER DATABASE d SET search_path TO public',
      'ALTER SYSTEM SET log_min_messages = warning',
      'ALTER FUNCTION f() SET search_path = public',
    ];
    for (const sql of unchanged) assertKeptOrWithheld(pg(sql), sql, sql);
    for (const word of ['TRUE', 'FALSE']) assert.equal(pg(`SET enable_seqscan = ${word}`), 'SET enable_seqscan = ?'); // SC-1: a Boolean is a value
  });

  it('keeps the statements that are no setting value: transactions, constraints, roles, schema moves, other SETs', () => {
    const unchanged = [
      'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY',
      'SET TRANSACTION READ WRITE, NOT DEFERRABLE',
      'SET LOCAL TRANSACTION ISOLATION LEVEL REPEATABLE READ',
      'SET TRANSACTION SNAPSHOT ?',
      'SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL READ UNCOMMITTED',
      'SET CONSTRAINTS ALL DEFERRED',
      'SET CONSTRAINTS ALL IMMEDIATE',
      'SET CONSTRAINTS a, s.b DEFERRED',
      'SET NAMES ?',
      'SET NAMES',
      'SET SCHEMA ?',
      'SET CATALOG ?',
      'SET XML OPTION DOCUMENT',
      'SET XML OPTION CONTENT',
      'SET ROLE r',
      'SET ROLE "r one"',
      'SET ROLE NONE',
      'SET LOCAL ROLE r',
      'SET SESSION ROLE r',
      'SET SESSION AUTHORIZATION DEFAULT',
      'SET SESSION AUTHORIZATION r',
      'SET LOCAL SESSION AUTHORIZATION r',
      'RESET x',
      'RESET ALL',
      'ALTER ROLE r WITH LOGIN',
      'ALTER ROLE r RENAME TO s',
      'ALTER DATABASE d SET TABLESPACE fast',
      'ALTER DATABASE d RESET ALL',
      'ALTER DATABASE d OWNER TO r',
      'ALTER FUNCTION f() SET SCHEMA s',
      'ALTER PROCEDURE p() SET SCHEMA s',
      'ALTER ROUTINE f() SET SCHEMA s',
      'ALTER FUNCTION f() RESET ALL',
      'ALTER USER MAPPING FOR r SERVER s OPTIONS (SET a ?)',
      'UPDATE t SET a = b, c = d WHERE e = f',
      'WITH x AS (SELECT ?) UPDATE t SET c = a',
      'INSERT INTO t (a) VALUES (?) ON CONFLICT (a) DO UPDATE SET c = t.c',
      'ALTER TABLE t ALTER COLUMN c SET DEFAULT now()',
      'ALTER TABLE t SET SCHEMA s',
      'ALTER TABLE t SET (fillfactor = ?)',
      'ALTER TABLE t SET TABLESPACE fast',
      'ALTER TABLE t SET LOGGED',
      'CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC UPDATE t SET c = a; SELECT ?; END',
      'SELECT SET FROM t WHERE SET = word',
    ];
    for (const sql of unchanged) assertKeptOrWithheld(pg(sql), sql, sql);
    // SC-1: an unquoted NULL is always a value.
    assertKeptOrWithheld(pg('ALTER TABLE t ALTER COLUMN c SET NOT NULL'), 'ALTER TABLE t ALTER COLUMN c SET NOT ?', 'SET NOT NULL');
  });

  it('a setting named like a modifier or a command word is still a setting', () => {
    const cases = [
      [`SET local = ${M}`, 'SET local = ?'],
      [`SET session TO ${M}`, 'SET session TO ?'],
      [`SET role = ${M}`, 'SET role = ?'],
      [`SET transaction = ${M}`, 'SET TRANSACTION = ?'],
      [`SET constraints = ${M}`, 'SET constraints = ?'],
      [`SET names = ${M}`, 'SET names = ?'],
      [`SET schema TO ${M}`, 'SET schema TO ?'],
      [`SET time = ${M}`, 'SET time = ?'],
      [`SET xml = ${M}`, 'SET xml = ?'],
      [`SET LOCAL role = ${M}`, 'SET LOCAL role = ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(pg(sql as string), expected as string, sql as string);
  });

  it('differing values share a fingerprint; differing settings do not', () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'postgres' }).fingerprint;
    assert.equal(fp('SET x = one'), fp('SET x = two'));
    assert.equal(fp('SET x = one'), fp("SET x = 'three'"));
    assert.equal(fp('SET x = one'), fp('SET x = "four"'));
    assert.notEqual(fp('SET x = one'), fp('SET y = one'));
    assert.notEqual(fp('SET enable_seqscan = on'), fp('SET enable_seqscan = off'));
  });
});

describe('V-2: against PostgreSQL 17 code (PGlite: the PostgreSQL source compiled to WASM, in-process, not a server)', () => {
  it('every value PostgreSQL reads back as the setting is absent from the normalized SQL', async (t) => {
    let PGlite: (new () => { exec(s: string): Promise<unknown>; query(s: string): Promise<{ rows: Array<Record<string, unknown>> }>; close(): Promise<void> }) | undefined;
    try {
      const specifier = '@electric-sql/pglite';
      ({ PGlite } = await import(specifier));
    } catch {
      return t.skip('PGlite is not installed');
    }
    const db = new PGlite!();
    try {
      const version = (await db.query('SELECT version() v')).rows[0]?.v as string;
      t.diagnostic(version.split(' on ')[0] as string);
      const mark = M.toLowerCase();
      const current = async () => (await db.query(`SELECT current_setting('app.x', true) v`)).rows[0]?.v;
      for (const value of [mark, `"${mark}"`, `U&"${mark}"`]) {
        for (const form of [`SET app.x = ${value}`, `SET app.x TO ${value}`, `SET SESSION app.x = ${value}`, `set\napp.x=${value}`, `/* c */ SET app.x /* c */ = /* c */ ${value}`]) {
          await db.exec('SET app.x = reset_me');
          await db.exec(form);
          assert.equal(await current(), mark, `PostgreSQL stores the value: ${form}`);
          assert.ok(!pg(form).toLowerCase().includes(mark), `${form} -> ${pg(form)}`);
        }
        const local = `SET LOCAL app.x = ${value}`;
        await db.exec('BEGIN');
        await db.exec(local);
        assert.equal(await current(), mark);
        await db.exec('COMMIT');
        assert.ok(!pg(local).toLowerCase().includes(mark), local);
      }
      await db.exec('CREATE ROLE r1');
      for (const sql of [`ALTER ROLE r1 SET app.x = ${mark}`, `ALTER USER r1 SET app.x TO "${mark}"`, `ALTER ROLE ALL SET app.x = ${mark}`, `ALTER DATABASE postgres SET app.x = ${mark}`]) {
        await db.exec('ALTER ROLE r1 RESET ALL; ALTER ROLE ALL RESET ALL; ALTER DATABASE postgres RESET ALL');
        await db.exec(sql);
        const stored = JSON.stringify((await db.query('SELECT setconfig FROM pg_db_role_setting')).rows);
        assert.ok(stored.includes(mark), `PostgreSQL stores the value: ${sql}`);
        assert.ok(!pg(sql).toLowerCase().includes(mark), sql);
      }
      await db.exec(`ALTER SYSTEM SET app.x = ${mark}`);
      assert.ok(JSON.stringify((await db.query(`SELECT setting FROM pg_file_settings WHERE name = 'app.x'`)).rows).includes(mark));
      assert.ok(!pg(`ALTER SYSTEM SET app.x = ${mark}`).toLowerCase().includes(mark));
      const routines = [
        `CREATE OR REPLACE FUNCTION f1() RETURNS int LANGUAGE sql SET app.x = ${mark} AS 'select 1'`,
        `CREATE OR REPLACE FUNCTION f1() RETURNS int SET app.x = U&"${mark}" LANGUAGE sql AS 'select 1'`,
        `CREATE OR REPLACE FUNCTION f1() RETURNS int SET search_path TO -1, ${mark} LANGUAGE sql AS 'select 1'`,
        `CREATE OR REPLACE FUNCTION f1() RETURNS int SET search_path TO U&"a" UESCAPE '!', ${mark} LANGUAGE sql AS 'select 1'`,
      ];
      for (const sql of routines) {
        await db.exec(sql);
        assert.ok(JSON.stringify((await db.query(`SELECT proconfig FROM pg_proc WHERE proname = 'f1'`)).rows).includes(mark), `PostgreSQL stores the value: ${sql}`);
        assert.ok(!pg(sql).toLowerCase().includes(mark), `${sql} -> ${pg(sql)}`);
      }
    } finally {
      await db.close();
    }
  });
});

describe('V-2: boundaries', () => {
  for (const engine of ['postgres', 'postgresql']) {
    it(`${engine}: a successful statement keeps the value out of events, snapshot, details and the authenticated API`, async () => {
      const text = await allOutputsOf(engine, [
        `SET app.a = ${M}`,
        `SET LOCAL app.b TO "${M}"`,
        `ALTER ROLE r SET app.c = ${M}`,
        `ALTER DATABASE d SET app.d = ${M}`,
        `ALTER SYSTEM SET app.e = ${M}`,
        `CREATE FUNCTION f() RETURNS int SET app.f = ${M} LANGUAGE sql AS 'select 1'`,
      ]);
      assert.ok(!text.includes(M), 'the value reached an output');
      assert.ok(text.includes('app.a') && text.includes('ALTER SYSTEM SET app.e = ?'), 'the statements themselves are recorded');
    });
  }

  it("mysql: PostgreSQL's forms are not this dialect's; its own SET rule is D3 (mysql-set-values.test.ts)", () => {
    const norm = (sql: string) => normalizeSql(sql, { dialect: 'mysql' }).sql;
    assert.equal(norm('SET x = word'), 'SET x = ?');
    assert.equal(norm('SET LOCAL x = word'), 'SET LOCAL x = ?');
    // TO is no MariaDB or MySQL syntax: not understood, so nothing in it is kept.
    assert.equal(norm('SET x TO word'), 'SET ? ? ?');
    // PostgreSQL's forms are not recognized here, so nothing of them is kept.
    assert.equal(norm('ALTER SYSTEM SET x = word'), `ALTER ${STATEMENT_WITHHELD}`);
    assert.equal(norm('ALTER ROLE r SET x = word'), `ALTER ROLE ${STATEMENT_WITHHELD}`);
    assert.equal(norm('ALTER DATABASE d SET x TO word'), `ALTER DATABASE ${STATEMENT_WITHHELD}`);
    assert.equal(norm('UPDATE t SET a = b'), 'UPDATE t SET a = b');
  });

  for (const dialect of ['sqlite'] as SqlDialect[]) {
    it(`${dialect}: this rule is PostgreSQL's, the statements are normalized as before`, () => {
      const norm = (sql: string) => normalizeSql(sql, { dialect }).sql;
      // Not this dialect's statements: nothing of them is kept.
      assert.equal(norm('SET x = word'), `SET ${STATEMENT_WITHHELD}`);
      assert.equal(norm('SET x TO word'), `SET ${STATEMENT_WITHHELD}`);
      assert.equal(norm('SET LOCAL x = word'), `SET ${STATEMENT_WITHHELD}`);
      assert.equal(norm('ALTER SYSTEM SET x = word'), `ALTER ${STATEMENT_WITHHELD}`);
      assert.equal(norm('ALTER ROLE r SET x = word'), `ALTER ROLE ${STATEMENT_WITHHELD}`);
      assert.equal(norm('ALTER DATABASE d SET x TO word'), `ALTER DATABASE ${STATEMENT_WITHHELD}`);
      assert.equal(norm('UPDATE t SET a = b'), 'UPDATE t SET a = b');
    });
  }

  it('work is linear in the input', () => {
    for (const f of ['SET a = b;', 'SET ', 'SET a = b, ', 'SET a.', 'ALTER ROLE r SET a = b;', 'ALTER SYSTEM SET a = b c ', 'ALTER FUNCTION f() SET a = b ', 'CREATE FUNCTION f() SET a = b ', 'ALTER FUNCTION f(', 'CREATE FUNCTION set ']) {
      assertTimeInProportion((sql) => normalizeSql(sql, { dialect: 'postgres' }), f.repeat(Math.ceil(12_500 / f.length)), f.repeat(Math.ceil(50_000 / f.length)), JSON.stringify(f));
    }
  });
});

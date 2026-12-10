import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertKeptOrWithheld, STATEMENT_WITHHELD } from './helpers';
import { normalizeSql } from '@sqlorbit/core';
import { allOutputsOf } from './helpers';

/**
 * Retest of an earlier development commit (V-2): a keyword of the SET clause was recognized without looking at what follows it, so `schema.x`,
 * `tablespace.x` and `constraints.x` read as SET SCHEMA, SET TABLESPACE and SET CONSTRAINTS, and their values stayed. PostgreSQL
 * takes them as ordinary placeholder settings and stores the value. In routine options the same happened to role, names, catalog
 * and transaction. Live probes: internal verification records, not published.
 */
const M = 'ZQRESERVEDMARKZQ';
const pg = (sql: string) => normalizeSql(sql, { dialect: 'postgres' }).sql;

const FUNCTION_DEF = (option: string) => `CREATE FUNCTION f() RETURNS int LANGUAGE sql ${option} AS 'select 1'`;
const PREFIXES = ['schema', 'tablespace', 'constraints', 'role', 'names', 'catalog', 'transaction', 'time', 'xml', 'local', 'session'];

describe('V-2 retest: a reserved word of SET as the first part of a setting name', () => {
  it('redacts the reported forms and their variants', () => {
    const forms: Array<[string, string]> = [
      [`ALTER DATABASE d SET tablespace.x = ${M}`, 'ALTER DATABASE d SET tablespace.x = ?'],
      [`ALTER DATABASE d SET tablespace.x TO ${M}`, 'ALTER DATABASE d SET tablespace.x TO ?'],
      [`ALTER DATABASE d SET tablespace.x = "${M}"`, 'ALTER DATABASE d SET tablespace.x = ?'],
      [`ALTER DATABASE d SET tablespace.y.z = ${M}`, 'ALTER DATABASE d SET tablespace.y.z = ?'],
      [`ALTER DATABASE d SET tablespace . x = ${M}`, 'ALTER DATABASE d SET tablespace.x = ?'],
      [`ALTER FUNCTION f() SET schema.x = ${M}`, 'ALTER FUNCTION f() SET schema.x = ?'],
      [`ALTER FUNCTION f() SET schema.x TO ${M}`, 'ALTER FUNCTION f() SET schema.x TO ?'],
      [`ALTER FUNCTION f() SET schema.x = "${M}"`, 'ALTER FUNCTION f() SET schema.x = ?'],
      [`ALTER FUNCTION f SET schema.x = ${M}`, 'ALTER FUNCTION f SET schema.x = ?'],
      [`ALTER FUNCTION f() COST 5 SET schema.x = ${M}`, 'ALTER FUNCTION f() COST ? SET schema.x = ?'],
      [`ALTER FUNCTION f() SET schema.x = ${M} COST 5`, 'ALTER FUNCTION f() SET schema.x = ? COST ?'],
      [`ALTER PROCEDURE p() SET schema.x = ${M}`, 'ALTER PROCEDURE p() SET schema.x = ?'],
      [`ALTER ROUTINE r() SET schema.x = ${M}`, 'ALTER ROUTINE r() SET schema.x = ?'],
      [FUNCTION_DEF(`SET schema.x = ${M}`), 'CREATE FUNCTION f() RETURNS int LANGUAGE sql SET schema.x = ? AS ?'],
      [`CREATE PROCEDURE p() LANGUAGE sql SET schema.x TO ${M} AS 'select 1'`, 'CREATE PROCEDURE p() LANGUAGE sql SET schema.x TO ? AS ?'],
      [`SET constraints.x = ${M}`, 'SET constraints.x = ?'],
      [`SET constraints.x TO ${M}`, 'SET constraints.x TO ?'],
      [`SET constraints.x = "${M}"`, 'SET constraints.x = ?'],
      [`SET LOCAL constraints.x = ${M}`, 'SET LOCAL constraints.x = ?'],
      [`SET SESSION constraints.x = ${M}`, 'SET SESSION constraints.x = ?'],
      [`ALTER ROLE r SET constraints.x = ${M}`, 'ALTER ROLE r SET constraints.x = ?'],
      [`ALTER SYSTEM SET constraints.x = ${M}`, 'ALTER SYSTEM SET constraints.x = ?'],
    ];
    for (const [sql, expected] of forms) assertKeptOrWithheld(pg(sql), expected, sql);
  });

  it('holds for every reserved word, in every kind of SET clause', () => {
    for (const p of PREFIXES) {
      for (const sql of [
        `SET ${p}.x = ${M}`,
        `SET LOCAL ${p}.x TO ${M}`,
        `ALTER ROLE r SET ${p}.x = ${M}`,
        `ALTER ROLE r IN DATABASE d SET ${p}.x = ${M}`,
        `ALTER DATABASE d SET ${p}.x = ${M}`,
        `ALTER SYSTEM SET ${p}.x = ${M}`,
        `ALTER FUNCTION f() SET ${p}.x = ${M}`,
        `ALTER PROCEDURE p() SET ${p}.x TO ${M}`,
        `ALTER ROUTINE r() SET ${p}.x = "${M}"`,
        FUNCTION_DEF(`SET ${p}.x = ${M}`),
        FUNCTION_DEF(`SET ${p}.x = "${M}"`),
        `ALTER FUNCTION f() SET ${p}.x = ${M} COST 5`,
      ]) {
        const out = pg(sql);
        assert.ok(!out.includes(M), `${sql} -> ${out}`);
        // Routine definitions are withheld whole; everywhere else the setting's name stays.
        if (!/^(ALTER (FUNCTION|PROCEDURE|ROUTINE)|CREATE FUNCTION)/.test(sql)) assert.ok(out.toLowerCase().includes(`${p}.x`), `the setting's name stays: ${sql} -> ${out}`);
      }
    }
  });

  it('still leaves the forms these words really are', () => {
    for (const sql of [
      'ALTER DATABASE d SET TABLESPACE t',
      'ALTER FUNCTION f() SET SCHEMA s',
      'ALTER PROCEDURE p() SET SCHEMA s',
      'ALTER ROUTINE r() SET SCHEMA s',
      'SET CONSTRAINTS a DEFERRED',
      'SET CONSTRAINTS ALL IMMEDIATE',
      'SET LOCAL CONSTRAINTS a, b DEFERRED',
      'SET ROLE r',
      'SET LOCAL ROLE r',
      'SET SESSION AUTHORIZATION r',
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
      'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY',
    ]) assertKeptOrWithheld(pg(sql), sql, sql);
  });

  it('gives statements that differ only in the value one fingerprint', () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'postgres' }).fingerprint;
    assert.equal(fp('ALTER FUNCTION f() SET schema.x = one'), fp('ALTER FUNCTION f() SET schema.x = two'));
    assert.equal(fp('SET constraints.x = one'), fp('SET constraints.x = "two"'));
    assert.equal(fp('ALTER DATABASE d SET tablespace.x = one'), fp("ALTER DATABASE d SET tablespace.x = 'two'"));
  });

  it('keeps the value out of events, snapshot, details, fingerprints and the authenticated API', async () => {
    const out = await allOutputsOf('postgres', [`ALTER DATABASE d SET tablespace.x = ${M}`, `ALTER FUNCTION f() SET schema.x = ${M}`, `SET constraints.x = ${M}`, FUNCTION_DEF(`SET role.x = ${M}`)]);
    assert.ok(!out.includes(M));
    assert.ok(out.includes('tablespace.x'), 'the check looks at real output');
  });
});

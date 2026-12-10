import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertKeptOrWithheld, STATEMENT_WITHHELD } from './helpers';
import { normalizeSql } from '@sqlorbit/core';
import { allOutputsOf } from './helpers';

/**
 * Retest of an earlier development commit. PostgreSQL accepts a bare word or a double-quoted token as the text of some definition options and stores it:
 * an aggregate's initial state, a collation's version, a subscription's slot name, the ICU rules of a database, COPY's NULL string.
 * Those values are now `?`. Option names, and options whose value is a name or a fixed word, stay.
 * Live probe: an internal verification script, not published.
 */
const M = 'ZQOPTIONSMARKZQ';
const pg = (sql: string) => normalizeSql(sql, { dialect: 'postgres' }).sql;

describe('PostgreSQL definition options that hold text', () => {
  it('redacts the value, bare or double-quoted', () => {
    const forms: Array<(v: string) => [string, string]> = [
      (v) => [`COPY t TO STDOUT (NULL ${v})`, 'COPY t TO STDOUT ?'],
      (v) => [`COPY t TO STDOUT (FORMAT csv, NULL ${v})`, 'COPY t TO STDOUT ?'],
      (v) => [`COPY t TO STDOUT WITH (NULL ${v}, HEADER)`, 'COPY t TO STDOUT ?'],
      (v) => [`COPY t FROM STDIN (DEFAULT ${v})`, 'COPY t FROM STDIN ?'],
      (v) => [`COPY t FROM STDIN (DELIMITER ${v})`, 'COPY t FROM STDIN ?'],
      (v) => [`COPY t FROM STDIN (FORMAT csv, QUOTE ${v}, ESCAPE ${v})`, 'COPY t FROM STDIN ?'],
      (v) => [`COPY (SELECT a FROM t) TO STDOUT (NULL ${v})`, 'COPY (SELECT a FROM t) TO STDOUT ?'],
      (v) => [`copy t to stdout (null ${v})`, 'copy t to stdout ?'],
      (v) => [`CREATE AGGREGATE a (sfunc = f, stype = text, initcond = ${v})`, 'CREATE AGGREGATE a (sfunc = f, stype = text, initcond = ?)'],
      (v) => [`CREATE AGGREGATE a (text) (sfunc = f, stype = text, msfunc = f, minvfunc = f, mstype = text, minitcond = ${v})`, 'CREATE AGGREGATE a (text) (sfunc = f, stype = text, msfunc = f, minvfunc = f, mstype = text, minitcond = ?)'],
      (v) => [`CREATE OR REPLACE AGGREGATE a (sfunc = f, stype = text, initcond = ${v})`, 'CREATE OR REPLACE AGGREGATE a (sfunc = f, stype = text, initcond = ?)'],
      (v) => [`CREATE COLLATION c (provider = icu, locale = ${v})`, 'CREATE COLLATION c (provider = icu, locale = ?)'],
      (v) => [`CREATE COLLATION c (provider = icu, locale = und, rules = ${v}, version = ${v})`, 'CREATE COLLATION c (provider = icu, locale = ?, rules = ?, version = ?)'],
      (v) => [`CREATE COLLATION c (lc_collate = ${v}, lc_ctype = ${v})`, 'CREATE COLLATION c (lc_collate = ?, lc_ctype = ?)'],
      (v) => [`CREATE DATABASE d ICU_RULES = ${v}`, 'CREATE DATABASE d ?'],
      (v) => [`CREATE DATABASE d TEMPLATE = template0 LOCALE_PROVIDER = icu ICU_LOCALE ${v}`, 'CREATE DATABASE d ?'],
      (v) => [`CREATE DATABASE d LOCALE = ${v} LC_COLLATE ${v} LC_CTYPE = ${v} COLLATION_VERSION = ${v}`, 'CREATE DATABASE d ?'],
      (v) => [`CREATE SUBSCRIPTION s CONNECTION 'x' PUBLICATION p WITH (connect = false, slot_name = ${v})`, 'CREATE SUBSCRIPTION s CONNECTION ? PUBLICATION p WITH (connect = FALSE, slot_name = ?)'],
      (v) => [`ALTER SUBSCRIPTION s SET (slot_name = ${v})`, 'ALTER SUBSCRIPTION s SET (slot_name = ?)'],
      (v) => [`CREATE TYPE t (INPUT = f, OUTPUT = g, DEFAULT = ${v})`, 'CREATE TYPE t (INPUT = f, OUTPUT = g, DEFAULT = ?)'],
      (v) => [`CREATE TEXT SEARCH DICTIONARY d (template = simple, stopwords = ${v})`, 'CREATE TEXT SEARCH DICTIONARY d (template = simple, stopwords = ?)'],
      (v) => [`CREATE TEXT SEARCH DICTIONARY d (template = my_template, secret_option = ${v}, b = ${v})`, 'CREATE TEXT SEARCH DICTIONARY d (template = my_template, secret_option = ?, b = ?)'],
      (v) => [`ALTER TEXT SEARCH DICTIONARY d (stopwords = ${v})`, 'ALTER TEXT SEARCH DICTIONARY d (stopwords = ?)'],
    ];
    for (const form of forms) for (const v of [M, `"${M}"`]) {
      const [sql, expected] = form(v);
      assertKeptOrWithheld(pg(sql), expected, sql);
    }
  });

  it('leaves names, fixed words and the option names', () => {
    for (const sql of [
      'COPY t TO STDOUT',
      'COPY t (a, b) FROM STDIN',
      'CREATE AGGREGATE a (sfunc = f, stype = text)',
      'CREATE COLLATION c FROM other',
      'CREATE TYPE t AS ENUM (?, ?)',
      'CREATE TYPE t AS (a int, b text)',
      'CREATE TYPE t (INPUT = f, OUTPUT = g)',
      'CREATE TEXT SEARCH DICTIONARY d (template = simple)',
      'CREATE COLLATION c (provider = icu, locale = ?)',
      'CREATE SUBSCRIPTION s CONNECTION ? PUBLICATION p WITH (connect = FALSE)',
      'ALTER SUBSCRIPTION s SET (disable_on_error = TRUE)',
      'SELECT locale, version, initcond FROM t',
      'CREATE TABLE copy (null_a int, delimiter int)',
      'UPDATE t SET version = a',
      'INSERT INTO t (version) VALUES (a)',
      'SELECT version = a FROM t',
    ]) assertKeptOrWithheld(pg(sql), sql, sql);
  });

  it('gives values one fingerprint, and keeps them out of every output', async () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'postgres' }).fingerprint;
    assert.equal(fp('COPY t TO STDOUT (NULL one)'), fp('COPY t TO STDOUT (NULL two)'));
    assert.equal(fp('COPY t TO STDOUT (NULL one)'), fp("COPY t TO STDOUT (NULL 'three')"));
    const out = await allOutputsOf('postgres', [`COPY t TO STDOUT (NULL ${M})`, `CREATE AGGREGATE a (sfunc = f, stype = text, initcond = ${M})`, `CREATE DATABASE d ICU_RULES = ${M}`]);
    assert.ok(!out.includes(M));
    assert.ok(out.includes('COPY t TO'), 'the check looks at real output');
  });

  it('applies to the postgres dialect only', () => {
    for (const dialect of ['mysql', 'sqlite'] as const) {
      assert.equal(normalizeSql('CREATE AGGREGATE a (initcond = word)', { dialect }).sql, `CREATE AGGREGATE ${STATEMENT_WITHHELD}`, dialect);
    }
  });
});

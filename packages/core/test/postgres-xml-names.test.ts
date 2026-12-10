import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSql, type NormalizedSql } from '@sqlorbit/core';
import { allOutputsOf, assertTimeInProportion } from './helpers';

/**
 * X-2, from the same-model review of an earlier development commit. The live proof, where a real server writes each name into its result, is in tests/integration/postgres-xml-names-live.test.ts. These
 * pin the reading itself, so they need no server.
 */
const M = 'zqmarkx12';
const pg = (sql: string): NormalizedSql => normalizeSql(sql, { dialect: 'postgres' });

describe('X-2: PostgreSQL, U&"…" as an SQL/XML name', () => {
  it('the forms the review reproduced keep no value', async () => {
    for (const [sql, expected] of [
      [`SELECT xmlelement(name U&"${M}")`, 'SELECT xmlelement(name ?)'],
      [`SELECT xmlforest(1 AS U&"${M}")`, 'SELECT xmlforest(? AS ?)'],
      [`SELECT xmlelement(name a, xmlattributes(1 AS U&"${M}"))`, 'SELECT xmlelement(name ?, xmlattributes(? AS ?))'],
      [`SELECT xmlpi(name U&"${M}")`, 'SELECT xmlpi(name ?)'],
      [`CREATE TEMP TABLE t1 (a xml DEFAULT xmlelement(name U&"${M}"))`, 'CREATE TEMP TABLE t1 (a xml DEFAULT xmlelement(name ?))'],
    ] as Array<[string, string]>) {
      assert.equal(pg(sql).sql, expected);
      assert.ok(!(await allOutputsOf('postgres', [sql])).includes(M), `reached an output: ${sql}`);
    }
  });

  it('every spelling of the one name the server reads, in every function and place that writes it', () => {
    const spellings = [M, `"${M}"`, `U&"${M}"`, `u&"${M}"`, `U&"${M}" UESCAPE '!'`, `u&"${M}" uescape '!'`, `U&"a${M}"`, `U&"${M}\\0041"`, `U&"${M}!0041" UESCAPE '!'`, `U&"${M}"\nUESCAPE\n'!'`, `U&"${M}"/**/UESCAPE/**/'!'`];
    const places = (n: string): Array<[string, string]> => [
      [`SELECT xmlelement(name ${n})`, 'SELECT xmlelement(name ?)'],
      [`SELECT XMLELEMENT(NAME ${n})`, 'SELECT XMLELEMENT(NAME ?)'],
      [`SELECT xmlelement (name ${n}, 'c')`, 'SELECT xmlelement (name ?, ?)'],
      [`SELECT xmlelement(/**/name/**/${n})`, 'SELECT xmlelement(name ?)'],
      [`SELECT xmlpi(name ${n}, 'c')`, 'SELECT xmlpi(name ?, ?)'],
      [`SELECT xmlforest(1 AS ${n})`, 'SELECT xmlforest(? AS ?)'],
      [`SELECT xmlforest(1 AS a, 2 AS ${n})`, 'SELECT xmlforest(? AS ?, ? AS ?)'],
      [`SELECT xmlforest(1 AS ${n}, 2 AS ${n})`, 'SELECT xmlforest(? AS ?, ? AS ?)'],
      [`SELECT xmlforest(CAST(a AS text) AS ${n}) FROM t`, 'SELECT xmlforest(CAST(a AS text) AS ?) FROM t'],
      [`SELECT xmlelement(name a, xmlattributes(1 AS ${n}))`, 'SELECT xmlelement(name ?, xmlattributes(? AS ?))'],
      [`SELECT xmlelement(name a, xmlattributes(1 AS b, 2 AS ${n}), 'c')`, 'SELECT xmlelement(name ?, xmlattributes(? AS ?, ? AS ?), ?)'],
      [`SELECT xmlelement(name a, xmlforest(1 AS ${n}))`, 'SELECT xmlelement(name ?, xmlforest(? AS ?))'],
      [`SELECT xmlagg(xmlelement(name ${n})) FROM t`, 'SELECT xmlagg(xmlelement(name ?)) FROM t'],
      [`INSERT INTO t VALUES (xmlelement(name ${n}))`, 'INSERT INTO t VALUES (xmlelement(name ?))'],
      [`UPDATE t SET a = xmlforest(1 AS ${n})`, 'UPDATE t SET a = xmlforest(? AS ?)'],
      [`WITH c AS (SELECT xmlpi(name ${n})) SELECT 1`, 'WITH c AS (SELECT xmlpi(name ?)) SELECT ?'],
      [`SELECT 1; SELECT xmlpi(name ${n})`, 'SELECT ?; SELECT xmlpi(name ?)'],
      [`EXPLAIN SELECT xmlpi(name ${n})`, 'EXPLAIN SELECT xmlpi(name ?)'],
    ];
    for (const n of spellings) {
      for (const [sql, expected] of places(n)) {
        const out = pg(sql);
        assert.ok(!out.sql.includes(M), `${JSON.stringify(sql)} -> ${out.sql}`);
        assert.equal(out.sql, expected, JSON.stringify(sql));
      }
    }
  });

  it('a name the server would reject ends the scan, and does not restart it', () => {
    // Trailing ".": nameEnd finds no name there. A loop that moved to its result would never end, and this test would hang.
    for (const sql of [`SELECT xmlforest(1 AS a.)`, `SELECT xmlforest(1 AS a., 2 AS b.)`, `SELECT xmlelement(name a.`, `SELECT xmlelement(name U&"${M}".)`, `SELECT xmlforest(1 AS U&"${M}".a.)`, `SELECT xmlelement(name`, `SELECT xmlforest(1 AS`, `SELECT xmlforest(1 AS U&`, `SELECT xmlelement(name U&"${M}" UESCAPE`]) {
      assert.equal(typeof pg(sql).sql, 'string', sql);
    }
  });

  it('stays linear on long names and many of them', () => {
    const chain = (n: number): string => `SELECT xmlforest(1 AS ${'a.'.repeat(n)}a)`;
    const failing = (n: number): string => `SELECT xmlforest(${Array.from({ length: n }, () => '1 AS a.').join(',')})`;
    const many = (n: number): string => `SELECT xmlforest(${Array.from({ length: n }, () => `1 AS U&"${M}" UESCAPE '!'`).join(',')})`;
    const options = { dialect: 'postgres' as const, maxInputLength: 10_000_000 };
    for (const [label, make] of [['a dotted chain', chain], ['names ending in "."', failing], ['many U& names', many]] as Array<[string, (n: number) => string]>) {
      assertTimeInProportion((sql: string) => normalizeSql(sql, options), make(2_500), make(10_000), label);
    }
  });

  it('all spellings of a name share one fingerprint', () => {
    const prints = new Set([M, `"${M}"`, `U&"${M}"`, `U&"${M}" UESCAPE '!'`, 'other', '"other"', 'U&"other"'].map((n) => pg(`SELECT xmlelement(name ${n})`).fingerprint));
    assert.equal(prints.size, 1);
  });

  it('the same three tokens in the other value positions of this dialect', () => {
    for (const sql of [
      `SET app.k = U&"${M}"`,
      `SET app.k TO U&"${M}" UESCAPE '!'`,
      `SET LOCAL app.k = U&"${M}"`,
      `ALTER ROLE r SET app.k = U&"${M}"`,
      `ALTER ROLE U&"r" SET app.k = U&"${M}"`,
      `ALTER ROLE r IN DATABASE U&"d" SET app.k = U&"${M}"`,
      `ALTER DATABASE U&"d" SET app.k = U&"${M}"`,
      `ALTER ROLE r RESET U&"app.${M}"`,
      `ALTER DATABASE d RESET U&"app.${M}"`,
      `SET U&"app.k" = ${M}`,
      `SET TIME ZONE U&"${M}"`,
      `SET NAMES U&"${M}"`,
      `SET search_path = U&"${M}"`,
      `SET SESSION AUTHORIZATION DEFAULT; SET app.k = U&"${M}"`,
    ]) {
      const out = pg(sql);
      assert.ok(!out.sql.includes(M), `${sql} -> ${out.sql}`);
    }
  });

  describe('negative controls: a U&"…" that is not an XML name is a name, and stays', () => {
    for (const [sql, expected] of [
      ['SELECT a AS U&"b" FROM t', 'SELECT a AS U & "b" FROM t'],
      ['SELECT U&"b" FROM t', 'SELECT U & "b" FROM t'],
      ['SELECT U & "b" FROM t', 'SELECT U & "b" FROM t'],
      ['SELECT xmlelement(name a, U&"col") FROM t', 'SELECT xmlelement(name ?, U & "col") FROM t'],
      ['SELECT xmlforest(U&"col" AS a) FROM t', 'SELECT xmlforest(U & "col" AS ?) FROM t'],
      ['SELECT xmlforest(col) FROM t', 'SELECT xmlforest(col) FROM t'],
      ['SELECT xmlelement(name a, (SELECT 1 AS U&"lbl"))', 'SELECT xmlelement(name ?, (SELECT ? AS U & "lbl"))'],
      ['SELECT xmlelement(name a) AS U&"lbl"', 'SELECT xmlelement(name ?) AS U & "lbl"'],
      ['SELECT a.name, U&"b" FROM t AS a', 'SELECT a.name, U & "b" FROM t AS a'],
      [`SELECT U&'lit' FROM t`, 'SELECT U & ? FROM t'],
      // NAME holds the XML name only as the first argument: later, "name" is a column, and what follows it is not a name to redact.
      ['SELECT xmlelement(name a, name IS NULL) FROM t', 'SELECT xmlelement(name ?, name IS NULL) FROM t'],
      ['SELECT xmlpi(name a, name || b) FROM t', 'SELECT xmlpi(name ?, name || b) FROM t'],
    ] as Array<[string, string]>) {
      it(sql, () => {
        const out = pg(sql);
        assert.equal(out.sql, expected);
        assert.equal(out.classification, 'recognized');
      });
    }
  });
});

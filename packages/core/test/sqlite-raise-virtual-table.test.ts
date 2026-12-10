import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSql } from '@sqlorbit/core';
import { allOutputsOf, assertTimeInProportion } from './helpers';

/**
 * Retest of an earlier development commit.
 * RAISE: on SQLite 3.33.0 and 3.39.3 `RAISE(ABORT, word)` makes the word the error message, also written [word] or `word`; on 3.51.3
 * and 3.53.2 it is a column reference. The argument is `?` either way.
 * Virtual tables: a module receives its arguments as written, so `USING rtmod(password = word)` hands it the word as its value. A
 * built-in module's arguments are column and option names, and stay. Any other module's are not known to be anything but data.
 * Live probes: internal verification records, not published.
 */
const M = 'ZQRAISEVTABMARKZQ';
const sqlite = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' }).sql;
const trigger = (body: string) => `CREATE TRIGGER tr BEFORE INSERT ON t BEGIN SELECT ${body}; END`;

describe('RAISE message', () => {
  it('redacts a bare or quoted message, for every action', () => {
    for (const action of ['ABORT', 'FAIL', 'ROLLBACK']) {
      for (const message of [M, `[${M}]`, `\`${M}\``, `"${M}"`, `'${M}'`, `${M} || ${M}`, `lower(${M})`, `(${M})`]) {
        assert.equal(sqlite(trigger(`RAISE(${action}, ${message})`)), 'CREATE TRIGGER /* statement withheld: not a recognized form */', message);
        // Outside a trigger's body SQLite rejects it, and the rule still applies.
        assert.ok(!sqlite(`SELECT RAISE(${action}, ${message})`).includes(M), message);
      }
    }
    assert.equal(sqlite(trigger(`raise(abort, ${M})`)), 'CREATE TRIGGER /* statement withheld: not a recognized form */');
    assert.equal(sqlite(`SELECT CASE WHEN a THEN RAISE(ABORT, ${M}) ELSE RAISE(FAIL, ${M}) END FROM t`), 'SELECT CASE WHEN a THEN RAISE(ABORT, ?) ELSE RAISE(FAIL, ?) END FROM t');
    assert.equal(sqlite(trigger(`RAISE(ABORT, ${M}), b`)), 'CREATE TRIGGER /* statement withheld: not a recognized form */');
    assert.equal(sqlite(`SELECT RAISE(ABORT, ${M}), b`), 'SELECT RAISE(ABORT, ?), b');
  });

  it('leaves RAISE(IGNORE), and what is not RAISE', () => {
    assert.equal(sqlite('SELECT RAISE(IGNORE)'), 'SELECT RAISE(IGNORE)');
    assert.equal(sqlite('SELECT RAISE(ABORT, ?)'), 'SELECT RAISE(ABORT, ?)');
    assert.equal(sqlite('SELECT raise FROM t'), 'SELECT raise FROM t');
    assert.equal(sqlite('SELECT t.raise, b FROM t'), 'SELECT t.raise, b FROM t');
    assert.equal(sqlite('SELECT raise(a, b) FROM t'), 'SELECT raise(a, b) FROM t');
  });

  it('applies to the sqlite dialect only', () => {
    for (const dialect of ['postgres', 'mysql'] as const) {
      assert.equal(normalizeSql('SELECT raise(abort, b) FROM t', { dialect }).sql.toLowerCase(), 'select raise(abort, b) from t');
    }
  });

  it('the statement stays valid on this build, so the case is real SQL', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (a)');
    db.exec(trigger(`RAISE(ABORT, ${M})`));
    db.close();
  });

  it('gives messages one fingerprint, and keeps them out of every output', async () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' }).fingerprint;
    assert.equal(fp(trigger('RAISE(ABORT, one)')), fp(trigger('RAISE(ABORT, two)')));
    assert.equal(fp(trigger('RAISE(ABORT, one)')), fp(trigger("RAISE(ABORT, 'three')")));
    const out = await allOutputsOf('sqlite', [trigger(`RAISE(ABORT, ${M})`), trigger(`RAISE(FAIL, [${M}])`)]);
    assert.ok(!out.includes(M));
    assert.ok(out.includes('CREATE TRIGGER /*'), 'the check looks at real output');
  });
});

describe('virtual table arguments', () => {
  it('redacts the arguments of a module, built in or not', () => {
    const forms: Array<[string, string]> = [
      [`CREATE VIRTUAL TABLE v USING rtmod(${M})`, 'CREATE VIRTUAL TABLE v USING rtmod(?)'],
      [`CREATE VIRTUAL TABLE v USING rtmod(password = ${M})`, 'CREATE VIRTUAL TABLE v USING rtmod(?)'],
      [`CREATE VIRTUAL TABLE v USING rtmod(user ${M})`, 'CREATE VIRTUAL TABLE v USING rtmod(?)'],
      [`CREATE VIRTUAL TABLE v USING rtmod(a, token = ${M})`, 'CREATE VIRTUAL TABLE v USING rtmod(?)'],
      [`CREATE VIRTUAL TABLE v USING rtmod([${M}])`, 'CREATE VIRTUAL TABLE v USING rtmod(?)'],
      [`CREATE VIRTUAL TABLE v USING rtmod(\`${M}\`)`, 'CREATE VIRTUAL TABLE v USING rtmod(?)'],
      [`CREATE VIRTUAL TABLE v USING rtmod("${M}")`, 'CREATE VIRTUAL TABLE v USING rtmod(?)'],
      [`CREATE VIRTUAL TABLE v USING rtmod('${M}')`, 'CREATE VIRTUAL TABLE v USING rtmod(?)'],
      [`CREATE VIRTUAL TABLE v USING rtmod(f(${M}), (${M}))`, 'CREATE VIRTUAL TABLE v USING rtmod(?)'],
      [`CREATE VIRTUAL TABLE main.v USING rtmod(${M})`, 'CREATE VIRTUAL TABLE main.v USING rtmod(?)'],
      [`create virtual table v using rtmod(${M})`, 'CREATE virtual TABLE v USING rtmod(?)'],
      [`CREATE VIRTUAL TABLE v USING "rtmod"(${M})`, 'CREATE VIRTUAL TABLE v USING ? (?)'],
      [`CREATE VIRTUAL TABLE v USING [fts5](${M})`, 'CREATE VIRTUAL TABLE v USING [fts5](?)'],
      [`CREATE VIRTUAL TABLE v USING vec0(embedding float[4])`, 'CREATE VIRTUAL TABLE v USING vec0(?)'],
      [`SELECT 1; CREATE VIRTUAL TABLE v USING rtmod(${M}); SELECT 2`, 'SELECT ?; CREATE VIRTUAL TABLE v USING rtmod(?); SELECT ?'],
      [`CREATE VIRTUAL TABLE v USING rtmod(${M}`, 'CREATE VIRTUAL TABLE v USING rtmod(?)'],
    ];
    for (const [sql, expected] of forms) assert.equal(sqlite(sql), expected, sql);
  });

  it("a built-in module's arguments are one ? too; the module's name stays", () => {
    for (const [sql, expected] of [
      ['CREATE VIRTUAL TABLE v USING fts5(a, b)', 'CREATE VIRTUAL TABLE v USING fts5(?)'],
      ['CREATE VIRTUAL TABLE v USING fts5(a, content = c, content_rowid = id)', 'CREATE VIRTUAL TABLE v USING fts5(?)'],
      ['CREATE VIRTUAL TABLE v USING rtree(id, minx, maxx)', 'CREATE VIRTUAL TABLE v USING rtree(?)'],
      ['CREATE VIRTUAL TABLE main.v USING FTS5(a)', 'CREATE VIRTUAL TABLE main.v USING FTS5(?)'],
    ]) assert.equal(sqlite(sql as string), expected);
    for (const sql of [
      'CREATE VIRTUAL TABLE v USING rtmod',
      'CREATE VIRTUAL TABLE v USING rtmod()',
      'CREATE TABLE virtual (a)',
      'SELECT virtual FROM t',
    ]) assert.equal(sqlite(sql), sql);
  });

  it('gives arguments one fingerprint, and keeps them out of every output', async () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' }).fingerprint;
    assert.equal(fp('CREATE VIRTUAL TABLE v USING rtmod(password = one)'), fp('CREATE VIRTUAL TABLE v USING rtmod(password = two)'));
    const out = await allOutputsOf('better-sqlite3', [`CREATE VIRTUAL TABLE v USING rtmod(password = ${M})`, `CREATE VIRTUAL TABLE w USING rtmod(${M}, a)`]);
    assert.ok(!out.includes(M));
    assert.ok(out.includes('USING rtmod(?)'), 'the check looks at real output');
  });

  it("redacts a built-in module's tokenizer and its arguments, which reach the tokenizer as text", () => {
    const forms: Array<[string, string]> = [
      [`CREATE VIRTUAL TABLE v USING fts4(a, tokenize=simple ${M})`, 'CREATE VIRTUAL TABLE v USING fts4(?)'],
      [`CREATE VIRTUAL TABLE v USING fts4(a, tokenize=porter ${M}, b)`, 'CREATE VIRTUAL TABLE v USING fts4(?)'],
      [`CREATE VIRTUAL TABLE v USING fts3(tokenize=simple ${M}, a)`, 'CREATE VIRTUAL TABLE v USING fts3(?)'],
      [`CREATE VIRTUAL TABLE v USING fts3(a, tokenize simple ${M})`, 'CREATE VIRTUAL TABLE v USING fts3(?)'],
      [`CREATE VIRTUAL TABLE v USING fts5(a, tokenize = ${M})`, 'CREATE VIRTUAL TABLE v USING fts5(?)'],
    ];
    for (const [sql, expected] of forms) assert.equal(sqlite(sql), expected, sql);
  });

  // Over the default input limit a nested RAISE took half a second, each one scanning to the end (found in review of this fix).
  // A fragment is run at two sizes within the limit; eight times the input must not cost anywhere near sixty-four times the time.
  for (const [name, fragment] of [['nested RAISE', 'RAISE(ABORT, ('], ['RAISE', 'SELECT RAISE(ABORT, a); '], ['open module', 'CREATE VIRTUAL TABLE t USING m(a '], ['open built-in module', 'CREATE VIRTUAL TABLE t USING fts5(tokenize = a '], ['module', 'CREATE VIRTUAL TABLE v USING m(a, b); ']] as Array<[string, string]>) {
    it(`stays linear: ${name}`, () => {
      const run = (sql: string) => normalizeSql(sql, { dialect: 'sqlite', maxInputLength: 1_000_000 });
      assertTimeInProportion(run, fragment.repeat(2000), fragment.repeat(16000), name, 24, 150);
    });
  }
});

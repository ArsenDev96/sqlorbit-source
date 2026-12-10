import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { dialectForEngine, normalizeSql } from '@sqlorbit/core';

const normalize = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' });

describe('C4 residual: SQLite ATTACH / DETACH operand boundaries', () => {
  it('replaces each operand whole, keyword operands included, keeping only DATABASE, AS and KEY', () => {
    const cases = [
      ['DETACH count', 'DETACH ?'],
      ['ATTACH high_priority AS x', 'ATTACH ? AS ?'],
      ["ATTACH 'f' AS count KEY high_priority", 'ATTACH ? AS ? KEY ?'],
      ['ATTACH key AS key KEY key', 'ATTACH ? AS ? KEY ?'],
      ['DETACH DATABASE (((end)))', 'DETACH DATABASE ?'],
      ['ATTACH DATABASE (count) AS ((high_priority)) KEY (end)', 'ATTACH DATABASE ? AS ? KEY ?'],
      ["ATTACH CASE WHEN 1 THEN 'a' ELSE 'b' END AS count KEY high_priority", 'ATTACH ? AS ? KEY ?'],
      ["ATTACH 'f' AS 'a' || 'b' KEY count", 'ATTACH ? AS ? KEY ?'],
      ["ATTACH 'f' AS lower('x') KEY count", 'ATTACH ? AS ? KEY ?'],
      ["ATTACH 'f' AS (SELECT 'x' AS key) KEY count", 'ATTACH ? AS ? KEY ?'],
      ["ATTACH 'f' AS CASE WHEN 1 THEN 'a' ELSE 'b' END KEY count", 'ATTACH ? AS ? KEY ?'],
      // Statements SQLite rejects (a syntax error near KEY): the KEY belongs to the schema operand, which is replaced whole.
      ["EXPLAIN ATTACH 'f' AS 'a' LIKE KEY count", 'EXPLAIN ATTACH ? AS ?'],
      ["ATTACH 'f' AS not KEY count", 'ATTACH ? AS ?'],
      ["ATTACH 'f' AS 'a' LIKE KEY high_priority KEY sum", 'ATTACH ? AS ? KEY ?'],
      ['DETACH ordinary_secret', 'DETACH ?'],
      ['EXPLAIN QUERY PLAN DETACH count', 'EXPLAIN QUERY PLAN DETACH ?'],
      ['DETACH count; SELECT count(a) FROM t', 'DETACH ?; SELECT COUNT(a) FROM t'],
    ];
    for (const [sql, expected] of cases) assert.equal(normalize(sql).sql, expected, sql);
  });

  it('checks root keyword values against SQLite with DQS both off and on, including parentheses', (t) => {
    const words = ('count sum avg min max coalesce cast convert if high_priority key end ignore replace ' +
      'begin rollback savepoint release explain like regexp match with recursive window over ' +
      'true false current_date database attach detach vacuum ordinary_secret').split(' ');
    for (const dqs of [false, true]) {
      const db = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: dqs });
      try {
        if (dqs) assert.equal(db.prepare('SELECT "dqs_control" AS v').get()?.v, 'dqs_control');
        else assert.throws(() => db.prepare('SELECT "dqs_control" AS v'));
        let accepted = 0;
        for (const word of words) {
          for (const wrapped of [word, `(((${word})))`]) {
            const cases = [
              [`DETACH ${wrapped}`, 'DETACH ?'],
              [`ATTACH ${wrapped} AS x`, 'ATTACH ? AS ?'],
              [`ATTACH 'f' AS ${wrapped} KEY ${wrapped}`, 'ATTACH ? AS ? KEY ?'],
            ];
            for (const [sql, expected] of cases) {
              let rows: Array<{ opcode: string; p4: unknown }>;
              try {
                db.prepare(sql); // Prepare only. Never step ATTACH or DETACH.
                rows = db.prepare(`EXPLAIN ${sql}`).all() as typeof rows;
              } catch { continue; } // Some words are syntax, not accepted bare string values.
              if (!rows.some(r => r.opcode === 'String8' && r.p4 === word)) continue;
              accepted++;
              assert.equal(normalize(sql).sql, expected, `${dqs}: ${sql}`);
            }
          }
        }
        assert.ok(accepted >= 100, `only ${accepted} root string operands checked (DQS ${dqs})`);
        t.diagnostic(`DQS ${dqs}: ${accepted} accepted root-string cases (prepare / EXPLAIN only)`);
      } finally { db.close(); }
    }
  });

  it('keeps C1-C3 confidential in both DQS modes and preserves BOM / NBSP identifier boundaries', () => {
    const marker = 'VALUE_C1_C3_MARK';
    for (const dqs of [false, true]) {
      const db = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: dqs });
      try {
        const c1 = `SELECT #a(') AS x, '${marker}' AS y -- ')`;
        assert.deepEqual({ ...db.prepare(c1).get() }, { x: null, y: marker });
        assert.doesNotMatch(normalize(c1).sql, /VALUE_C1_C3_MARK/);
        const c2 = 'SELECT \uFEFF918273645 AS v';
        assert.equal(db.prepare(c2).get()?.v, 918273645);
        assert.equal(normalize(c2).sql, 'SELECT ? AS v');
        db.exec('CREATE TABLE ids("a\uFEFFb", "\u00A0x")');
        const identifiers = 'SELECT a\uFEFFb, \u00A0x FROM ids';
        db.prepare(identifiers).all();
        assert.equal(normalize(identifiers).sql, identifiers);
        assert.throws(() => db.prepare('SELECT \u00A0918273645'), /no such column/);
        const c3 = `VACUUM INTO "${marker}"`;
        if (dqs) assert.ok(db.prepare(`EXPLAIN ${c3}`).all().some(row => row.opcode === 'String8' && row.p4 === marker));
        else assert.throws(() => db.prepare(c3), /no such column/);
        assert.equal(normalize(c3).sql, 'VACUUM INTO ?');
      } finally { db.close(); }
    }
  });

  it('N1: a COLLATE name that is also an operator still ends the schema expression before KEY', () => {
    // Each statement keys with the string 'count' (or SQLite rejects it); every operand is replaced whole.
    const cases = [
      "ATTACH 'f' AS 'a' COLLATE like KEY count",
      "ATTACH 'f' AS 'a' COLLATE glob KEY count",
      "ATTACH 'f' AS 'a' COLLATE regexp KEY count",
      "ATTACH 'f' AS 'a' COLLATE match KEY count",
      "ATTACH 'f' AS 'a' COLLATE key KEY count",
      "ATTACH 'f' AS 'a' COLLATE like COLLATE glob KEY high_priority",
      "ATTACH 'f' AS 'a' COLLATE \"like\" KEY (count)",
      "ATTACH 'f' AS 'a' NOT NULL KEY count",
      "ATTACH 'f' AS 'a' NOT LIKE 'b' KEY count",
      "ATTACH 'f' AS 'a' IS NOT DISTINCT FROM 'b' KEY count",
      // Operands, not operators: a KEY right after LIKE or = is the identifier key, and the clause follows it.
      "ATTACH 'f' AS 'a' LIKE key KEY count",
      "ATTACH 'f' AS 'a' = like KEY count",
      "ATTACH 'f' AS like KEY like",
    ].map((sql) => [sql, 'ATTACH ? AS ? KEY ?']);
    for (const [sql, expected] of cases) assert.equal(normalize(sql).sql, expected, sql);
  });

  it('N1: checks COLLATE names x quoting x KEY operands against SQLite with DQS off and on', (t) => {
    const collations = 'like glob regexp match nocase binary rtrim custom_coll key end count replace if ignore high_priority'.split(' ');
    const quote = [(n: string) => n, (n: string) => `"${n}"`, (n: string) => `'${n}'`, (n: string) => `[${n}]`, (n: string) => `\`${n}\``];
    const schemas = ["'a'", "'a' || 'b'", "lower('a')", "CASE WHEN 1 THEN 'a' END"];
    const keys: Array<[string, string, string]> = [ // operand, value SQLite keys with, normalized operand
      ...'count high_priority key end like match ordinary_secret'.split(' ').map(w => [w, w, '?'] as [string, string, string]),
      ['(((count)))', 'count', '?'], ["'N1_KEY'", 'N1_KEY', '?'], ['"N1_KEY"', 'N1_KEY', '?'],
      ['[N1_KEY]', 'N1_KEY', '?'], ['`N1_KEY`', 'N1_KEY', '?'],
    ];
    for (const dqs of [false, true]) {
      const db = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: dqs });
      try {
        let accepted = 0, operatorNamed = 0;
        for (const collation of collations) for (const q of quote) for (const schema of schemas) for (const [key, value, operand] of keys) {
          const sql = `ATTACH 'f' AS ${schema} COLLATE ${q(collation)} KEY ${key}`;
          const out = normalize(sql).sql;
          // Every shape, accepted or not: the KEY clause is recognized and every operand replaced whole.
          assert.equal(out, `ATTACH ? AS ? KEY ${operand}`, `${dqs}: ${sql}`);
          assert.doesNotMatch(out, /N1_KEY|ORDINARY_SECRET/i, sql); // A collation name is a name, not a value.
          let rows: Array<{ opcode: string; p4: unknown }>;
          try {
            db.prepare(sql); // Prepare only. Never step ATTACH.
            rows = db.prepare(`EXPLAIN ${sql}`).all() as typeof rows;
          } catch { continue; }
          assert.ok(rows.some(r => r.opcode === 'String8' && r.p4 === value), `${dqs}: SQLite keys ${sql} with '${value}'`);
          accepted++;
          if (['like', 'glob', 'regexp', 'match'].includes(collation)) operatorNamed++;
        }
        assert.ok(accepted >= 3000 && operatorNamed >= 800, `only ${accepted} / ${operatorNamed} accepted (DQS ${dqs})`);
        t.diagnostic(`DQS ${dqs}: ${accepted} accepted COLLATE/KEY cases, ${operatorNamed} with operator-named collations`);
      } finally { db.close(); }
    }
  });

  it('keeps no DETACH in other dialects and distinguishes expression syntax from root values', () => {
    for (const dialect of ['postgres', 'mysql'] as const) {
      // Not this dialect's statement: nothing of it is kept.
      assert.equal(normalizeSql('DETACH count', { dialect }).sql, 'DETACH /* statement withheld: not a recognized form */');
    }
    assert.equal(normalize('ATTACH ? AS count').fingerprint, normalize('ATTACH ? AS archive').fingerprint);
    assert.equal(normalize('SELECT count(a) FROM t').sql, 'SELECT COUNT(a) FROM t');
    assert.notEqual(normalize('INSERT INTO t("a") VALUES(1)').fingerprint, normalize('INSERT INTO t("b") VALUES(1)').fingerprint);
  });
});

describe('SRC-06: verified TypeORM SQLite-family engine labels', () => {
  it('maps the SQLite drivers in TypeORM 0.3.31 / 1.1.2 and leaves unrelated engines alone', () => {
    for (const engine of ['sqlite', 'better-sqlite3', 'sqljs', 'capacitor', 'cordova', 'expo', 'nativescript', 'react-native']) {
      assert.equal(dialectForEngine(engine), 'sqlite', engine);
      assert.equal(dialectForEngine(engine.toUpperCase()), 'sqlite', engine);
    }
    for (const engine of ['mssql', 'oracle', 'mongodb', 'sap', 'spanner', 'unknown', 'generic', '', 'sqlite-custom']) {
      assert.equal(dialectForEngine(engine), 'generic', engine);
    }
    assert.equal(dialectForEngine('postgres'), 'postgres');
    assert.equal(dialectForEngine('mysql'), 'mysql');
  });
});

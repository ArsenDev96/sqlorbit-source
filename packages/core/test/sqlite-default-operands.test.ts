import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSql, type SqlDialect } from '@sqlorbit/core';
import { allOutputsOf, assertTimeInProportion } from './helpers';

/**
 * SRC-01-D1 (found by the development team on 2026-11-04, not by the independent reviewer). SQLite's grammar reads an
 * `id` as a value after DEFAULT (`ccons ::= DEFAULT id`), as it does for ATTACH / DETACH operands (C4): `CREATE TABLE
 * t (a DEFAULT secret)` stores the string 'secret', whatever the DQS setting and also when written [secret] or
 * `secret`. The statement is accepted, so failed-statement withholding does not apply: the word reached the
 * authenticated API.
 */
const MARK = 'ZQBAREVALUEMARKZQ';
const sqlite = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' }).sql;
const FORMS = [MARK, `[${MARK}]`, `\`${MARK}\``, `"${MARK}"`, `'${MARK}'`];

function withDb<T>(dqs: boolean, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: dqs });
  try {
    if (dqs) assert.equal(db.prepare('SELECT "dqs_control" AS v').get()?.v, 'dqs_control');
    else assert.throws(() => db.prepare('SELECT "dqs_control" AS v'));
    return fn(db);
  } finally {
    db.close();
  }
}

describe('SRC-01-D1: SQLite DEFAULT <id> is a value', () => {
  it('replaces the operand, in CREATE TABLE and ALTER TABLE, every quoting and position', () => {
    const cases = [
      [`CREATE TABLE d (a DEFAULT ${MARK})`, 'CREATE TABLE d (a DEFAULT ?)'],
      [`CREATE TABLE d (a DEFAULT [${MARK}])`, 'CREATE TABLE d (a DEFAULT ?)'],
      [`CREATE TABLE d (a DEFAULT \`${MARK}\`)`, 'CREATE TABLE d (a DEFAULT ?)'],
      [`CREATE TABLE d (a TEXT NOT NULL DEFAULT ${MARK} UNIQUE, "b")`, 'CREATE TABLE d (a TEXT NOT ? DEFAULT ? UNIQUE, "b")'],
      [`CREATE TEMP TABLE d (a DEFAULT ${MARK}, b DEFAULT ${MARK})`, 'CREATE TEMP TABLE d (a DEFAULT ?, b DEFAULT ?)'],
      [`ALTER TABLE d ADD COLUMN a DEFAULT ${MARK}`, 'ALTER TABLE d ADD COLUMN a DEFAULT ?'],
      [`ALTER TABLE d ADD a TEXT DEFAULT [${MARK}]`, 'ALTER TABLE d ADD a TEXT DEFAULT ?'],
      [`EXPLAIN CREATE TABLE d (a DEFAULT ${MARK})`, 'EXPLAIN CREATE TABLE d (a DEFAULT ?)'],
      // Words the tokenizer knows as keywords are values here too.
      ['CREATE TABLE d (a DEFAULT count, b DEFAULT key, c DEFAULT replace)', 'CREATE TABLE d (a DEFAULT ?, b DEFAULT ?, c DEFAULT ?)'],
      // Rejected by SQLite (a sign takes a literal only), kept out for adapters that do not report the failure (L-5).
      [`CREATE TABLE d (a DEFAULT -${MARK})`, 'CREATE TABLE d (a DEFAULT - ?)'],
      [`CREATE TABLE d (a DEFAULT +${MARK})`, 'CREATE TABLE d (a DEFAULT + ?)'],
    ];
    for (const [sql, expected] of cases) assert.equal(sqlite(sql as string), expected, sql);
  });

  it('keeps what is not data: constants, DEFAULT VALUES, SET DEFAULT, names around it', () => {
    const unchanged = [
      'CREATE TABLE d (a DEFAULT CURRENT_TIME, b DEFAULT CURRENT_DATE, c DEFAULT CURRENT_TIMESTAMP)',
      'INSERT INTO d DEFAULT VALUES',
      'REPLACE INTO d DEFAULT VALUES',
      'CREATE TABLE d (a REFERENCES p ON DELETE SET DEFAULT)',
      'CREATE TABLE d (a REFERENCES p ON DELETE SET DEFAULT ON UPDATE CASCADE)',
      'CREATE TABLE d (a REFERENCES p ON UPDATE SET DEFAULT DEFERRABLE)',
      'CREATE TABLE d ("a" TEXT, "b" INTEGER, PRIMARY KEY ("a"))',
    ];
    for (const sql of unchanged) assert.equal(sqlite(sql), sql);
    // SC-1: the values a driver writes unquoted.
    assert.equal(sqlite('CREATE TABLE d (a DEFAULT NULL, b DEFAULT TRUE, c DEFAULT FALSE)'), 'CREATE TABLE d (a DEFAULT ?, b DEFAULT ?, c DEFAULT ?)');
    assert.equal(sqlite('CREATE TABLE d (a DEFAULT - NULL)'), 'CREATE TABLE d (a DEFAULT - ?)');
    // A literal or an expression keeps its existing treatment.
    assert.equal(sqlite("CREATE TABLE d (a DEFAULT 'x', b DEFAULT 5, c DEFAULT (1 + 2))"), 'CREATE TABLE d (a DEFAULT ?, b DEFAULT ?, c DEFAULT (? + ?))');
  });

  it('every form SQLite stores as the value is absent from the normalized SQL, with DQS off and on', () => {
    for (const dqs of [false, true]) {
      withDb(dqs, (db) => {
        let stored = 0;
        for (const form of FORMS) {
          for (const statement of [`CREATE TABLE d (id, a DEFAULT ${form})`, `ALTER TABLE d ADD COLUMN a DEFAULT ${form}`]) {
            db.exec('DROP TABLE IF EXISTS d');
            if (statement.startsWith('ALTER')) db.exec('CREATE TABLE d (id)');
            db.exec(statement);
            db.exec('INSERT INTO d (id) VALUES (1)');
            assert.equal(db.prepare('SELECT a FROM d').get()?.a, MARK, `SQLite stores the value: ${statement}`);
            stored++;
            assert.ok(!sqlite(statement).includes(MARK), `DQS ${dqs}: ${statement} -> ${sqlite(statement)}`);
          }
        }
        assert.equal(stored, FORMS.length * 2);
      });
    }
  });

  it('checks keyword-spelled defaults against SQLite: an accepted word stored as a value is never kept', (t) => {
    const words = ('count sum avg min max coalesce cast convert if high_priority key end ignore replace begin rollback ' +
      'savepoint release explain like regexp match with recursive window over abort action after before desc first ' +
      'generated rowid temp view without database attach detach vacuum ordinary_secret').split(' ');
    withDb(false, (db) => {
      let accepted = 0;
      for (const word of words) {
        const statement = `CREATE TABLE d (id, a DEFAULT ${word})`;
        db.exec('DROP TABLE IF EXISTS d');
        try {
          db.exec(statement);
        } catch {
          continue; // A reserved word: a syntax error, not a value.
        }
        db.exec('INSERT INTO d (id) VALUES (1)');
        assert.equal(String(db.prepare('SELECT a FROM d').get()?.a).toLowerCase(), word, statement);
        accepted++;
        assert.equal(sqlite(statement), 'CREATE TABLE d (id, a DEFAULT ?)', statement);
      }
      assert.ok(accepted >= 30, `only ${accepted} accepted words checked`);
      t.diagnostic(`${accepted} of ${words.length} words accepted and stored as values`);
    });
  });

  it('differing defaults share a fingerprint, as differing literals do', () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' }).fingerprint;
    assert.equal(fp('CREATE TABLE d (a DEFAULT one)'), fp('CREATE TABLE d (a DEFAULT two)'));
    assert.equal(fp('CREATE TABLE d (a DEFAULT one)'), fp("CREATE TABLE d (a DEFAULT 'three')"));
    assert.equal(fp('CREATE TABLE d (a DEFAULT one)'), fp('CREATE TABLE d (a DEFAULT NULL)')); // SC-1: NULL is a value too
    assert.notEqual(fp('CREATE TABLE d (a DEFAULT one)'), fp('CREATE TABLE d (a DEFAULT CURRENT_DATE)'));
  });
});

describe('SRC-01-D1: boundaries', () => {
  for (const engine of ['sqlite', 'better-sqlite3', 'node:sqlite', 'sqlite3']) {
    it(`${engine}: a successful statement keeps the word out of events, snapshot, details and the authenticated API`, async () => {
      const text = await allOutputsOf(engine, [
        `CREATE TABLE d (a DEFAULT ${MARK})`,
        `ALTER TABLE d ADD COLUMN b DEFAULT [${MARK}]`,
      ]);
      assert.ok(!text.includes(MARK), 'the word reached an output');
      assert.ok(text.includes('DEFAULT ?'), 'the statement itself is recorded');
    });
  }

  for (const dialect of ['postgres', 'mysql'] as SqlDialect[]) {
    it(`${dialect}: this rule is SQLite's, the statements are normalized as before`, () => {
      const norm = (sql: string) => normalizeSql(sql, { dialect }).sql;
      // The generic dialect knows no engine's DDL, so it keeps none.
      const kept = (sql: string, label: string) => (dialect === 'generic' ? `${label} /* statement withheld: not a recognized form */` : sql);
      assert.equal(norm('CREATE TABLE d (a INT DEFAULT word)'), 'CREATE TABLE /* statement withheld: not a recognized form */');
      assert.equal(norm('ALTER TABLE d ADD COLUMN a INT DEFAULT word'), 'ALTER TABLE /* statement withheld: not a recognized form */');
      assert.equal(norm('CREATE TABLE d (a TIMESTAMP DEFAULT now())'), kept('CREATE TABLE d (a TIMESTAMP DEFAULT now())', 'CREATE TABLE'));
    });
  }

  it('work is linear in the input', () => {
    for (const f of ['a DEFAULT b, ', 'DEFAULT ', 'DEFAULT DEFAULT ', 'DEFAULT - ']) {
      assertTimeInProportion((sql) => normalizeSql(sql, { dialect: 'sqlite' }), f.repeat(Math.ceil(12_500 / f.length)), f.repeat(Math.ceil(50_000 / f.length)), JSON.stringify(f));
    }
  });
});

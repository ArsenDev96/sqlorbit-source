import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSql, type SqlDialect } from '@sqlorbit/core';
import { allOutputsOf, assertTimeInProportion } from './helpers';

/**
 * SRC-01-D2 (found by the development team on 2026-11-04, not by the independent reviewer). SQLite's grammar reads a
 * word as the value in `PRAGMA name = nmnum` and `PRAGMA name(nmnum)`, so `PRAGMA key = secret` hands the word to the
 * pragma. The statement is accepted, so failed-statement withholding does not apply: the word reached the
 * authenticated API. Stock SQLite ignores key pragmas; no encrypting build was available to test.
 */
const MARK = 'ZQBAREVALUEMARKZQ';
const sqlite = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' }).sql;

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

describe('SRC-01-D2: SQLite PRAGMA <value> is a value', () => {
  it('replaces the operand, both syntaxes, every quoting and schema-qualified', () => {
    const cases = [
      [`PRAGMA key = ${MARK}`, 'PRAGMA KEY = ?'],
      [`PRAGMA key(${MARK})`, 'PRAGMA KEY(?)'],
      [`PRAGMA rekey = [${MARK}]`, 'PRAGMA rekey = ?'],
      [`PRAGMA hexkey = \`${MARK}\``, 'PRAGMA hexkey = ?'],
      [`PRAGMA main.key = ${MARK}`, 'PRAGMA main.KEY = ?'],
      [`PRAGMA main.key(${MARK})`, 'PRAGMA main.KEY(?)'],
      [`PRAGMA temp_store_directory = ${MARK}`, 'PRAGMA temp_store_directory = ?'],
      // X-4: a pragma SQLite does not know is ignored, so its name is `?` as well.
      [`PRAGMA unknown_to_this_build = ${MARK}`, 'PRAGMA ? = ?'],
      [`EXPLAIN PRAGMA key = ${MARK}`, 'EXPLAIN PRAGMA KEY = ?'],
      [`EXPLAIN QUERY PLAN PRAGMA key = ${MARK}`, 'EXPLAIN QUERY PLAN PRAGMA KEY = ?'],
      [`pragma key=${MARK};`, 'pragma KEY = ?'],
      // Keyword-spelled values.
      ['PRAGMA key = count', 'PRAGMA KEY = ?'],
      // Literals and quoted forms keep working.
      [`PRAGMA key = '${MARK}'`, 'PRAGMA KEY = ?'],
      [`PRAGMA key = "${MARK}"`, 'PRAGMA KEY = ?'],
      [`PRAGMA key("${MARK}")`, 'PRAGMA KEY(?)'],
      ['PRAGMA cache_size = -2000', 'PRAGMA cache_size = ?'],
      ['PRAGMA busy_timeout(5000)', 'PRAGMA busy_timeout(?)'],
    ];
    for (const [sql, expected] of cases) assert.equal(sqlite(sql as string), expected, sql);
  });

  it('fails closed: anything but one operand is one `?` up to the end of the statement (statements SQLite rejects)', () => {
    const cases = [
      [`PRAGMA key = ${MARK} ${MARK} ${MARK}`, 'PRAGMA KEY = ?'],
      [`PRAGMA key = WAL ${MARK}`, 'PRAGMA KEY = ?'],
      [`PRAGMA key(${MARK} ${MARK})`, 'PRAGMA KEY(?)'],
      [`PRAGMA key(${MARK}`, 'PRAGMA KEY(?'],
      [`PRAGMA key(lower(${MARK}))`, 'PRAGMA KEY(?)'],
      [`PRAGMA key = "${MARK}"."${MARK}"`, 'PRAGMA KEY = ?'],
      [`PRAGMA key = ${MARK}.${MARK}`, 'PRAGMA KEY = ?'],
      [`PRAGMA table_info(${MARK} ${MARK})`, 'PRAGMA table_info(?)'],
      [`PRAGMA table_info(${MARK}, [${MARK}])`, 'PRAGMA table_info(?)'],
      [`PRAGMA a ${MARK}`, 'PRAGMA ? ?'],
      [`PRAGMA a ${MARK} = ${MARK}`, 'PRAGMA ? ?'],
      [`PRAGMA a.b.${MARK}`, 'PRAGMA a.? ?'],
      [`PRAGMA = ${MARK}`, 'PRAGMA = ?'],
    ];
    for (const [sql, expected] of cases) assert.equal(sqlite(sql as string), expected, sql);
  });

  it('keeps pragma settings readable, so their fingerprints do not change', () => {
    const unchanged = [
      'PRAGMA foreign_keys = ON',
      'PRAGMA foreign_keys = OFF',
      'PRAGMA foreign_keys',
      'PRAGMA journal_mode = WAL',
      'PRAGMA journal_mode = wal',
      'PRAGMA journal_mode = TRUNCATE',
      'PRAGMA journal_mode = PERSIST',
      'PRAGMA journal_mode = MEMORY',
      'PRAGMA journal_mode = DELETE',
      'PRAGMA main.journal_mode(WAL)',
      'PRAGMA synchronous = NORMAL',
      'PRAGMA synchronous = FULL',
      'PRAGMA synchronous = EXTRA',
      'PRAGMA temp_store = FILE',
      'PRAGMA temp_store = DEFAULT',
      'PRAGMA locking_mode = EXCLUSIVE',
      'PRAGMA auto_vacuum = INCREMENTAL',
      'PRAGMA auto_vacuum = NONE',
      'PRAGMA secure_delete = FAST',
      'PRAGMA wal_checkpoint(PASSIVE)',
      'PRAGMA wal_checkpoint(RESTART)',
      'PRAGMA encoding = UTF8',
      'PRAGMA defer_foreign_keys = NO',
      'PRAGMA legacy_alter_table = YES',
    ];
    for (const sql of unchanged) assert.equal(sqlite(sql), sql);
    assert.equal(sqlite('PRAGMA recursive_triggers = TRUE'), 'PRAGMA recursive_triggers = ?'); // SC-1: a Boolean is a value
  });

  it('keeps the object name of schema pragmas (a name, as elsewhere), except double-quoted as before', () => {
    const unchanged = [
      'PRAGMA table_info(users)',
      'PRAGMA table_info([users])',
      'PRAGMA table_info(`users`)',
      'PRAGMA main.table_xinfo(users)',
      'PRAGMA table_list(users)',
      'PRAGMA index_list(users)',
      'PRAGMA index_info(users_email)',
      'PRAGMA index_xinfo(users_email)',
      'PRAGMA foreign_key_list(users)',
      'PRAGMA foreign_key_check(users)',
      'PRAGMA integrity_check(users)',
      'PRAGMA quick_check(users)',
    ];
    for (const sql of unchanged) assert.equal(sqlite(sql), sql);
    assert.equal(sqlite('PRAGMA table_info("users")'), 'PRAGMA table_info(?)');
    assert.equal(sqlite('PRAGMA table_info(?)'), 'PRAGMA table_info(?)');
  });

  it('applies to the PRAGMA statement only, and to each one of several', () => {
    assert.equal(sqlite(`PRAGMA key = ${MARK}; SELECT a FROM t`), 'PRAGMA KEY = ?; SELECT a FROM t');
    assert.equal(sqlite(`SELECT a FROM t; PRAGMA key = ${MARK}; PRAGMA rekey = ${MARK}`), 'SELECT a FROM t; PRAGMA KEY = ?; PRAGMA rekey = ?');
    assert.equal(sqlite(`PRAGMA key = ${MARK}; PRAGMA journal_mode = WAL; SELECT b = c`), 'PRAGMA KEY = ?; PRAGMA journal_mode = WAL; SELECT b = c');
    // "pragma" as a name is no command.
    assert.equal(sqlite('SELECT pragma FROM t WHERE pragma = word'), 'SELECT pragma FROM t WHERE pragma = word');
    assert.equal(sqlite('SELECT pragma(word)'), 'SELECT pragma(word)');
  });

  it('SQLite reads a bare word there as the value: it answers with it, or acts on it', () => {
    withDb(false, (db) => {
      for (const form of [MARK, `[${MARK}]`, `\`${MARK}\``]) {
        assert.throws(() => db.exec(`PRAGMA encoding = ${form}`), new RegExp(`unsupported encoding: ${MARK}`));
      }
      assert.equal(db.prepare('PRAGMA secure_delete = FAST').get()?.secure_delete, 2);
      // A pragma this build does not know is accepted and ignored; the application's word is on the statement all the same.
      db.exec(`PRAGMA key = ${MARK}`);
      assert.equal(sqlite(`PRAGMA key = ${MARK}`), 'PRAGMA KEY = ?');
    });
  });

  it('differing values share a fingerprint', () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' }).fingerprint;
    assert.equal(fp('PRAGMA key = one'), fp('PRAGMA key = two'));
    assert.equal(fp('PRAGMA key = one'), fp("PRAGMA key = 'three'"));
    assert.notEqual(fp('PRAGMA journal_mode = WAL'), fp('PRAGMA journal_mode = DELETE'));
  });
});

describe('SRC-01-D2: boundaries', () => {
  for (const engine of ['sqlite', 'better-sqlite3', 'node:sqlite', 'sqlite3']) {
    it(`${engine}: a successful statement keeps the word out of events, snapshot, details and the authenticated API`, async () => {
      const text = await allOutputsOf(engine, [
        `PRAGMA key = ${MARK}`,
        `PRAGMA rekey(\`${MARK}\`)`,
      ]);
      assert.ok(!text.includes(MARK), 'the word reached an output');
      assert.ok(text.includes('KEY = ?'), 'the statement itself is recorded');
      assert.ok(text.includes('rekey(?)'), 'the statement itself is recorded');
    });
  }

  for (const dialect of ['postgres', 'mysql'] as SqlDialect[]) {
    it(`${dialect}: this rule is SQLite's, the statements are normalized as before`, () => {
      const norm = (sql: string) => normalizeSql(sql, { dialect }).sql;
      // Not this dialect's statement: nothing of it is kept.
      assert.equal(norm('PRAGMA key = word'), 'PRAGMA /* statement withheld: not a recognized form */');
      assert.equal(norm('PRAGMA table_info(users)'), 'PRAGMA /* statement withheld: not a recognized form */');
    });
  }

  it('work is linear in the input', () => {
    for (const f of ['PRAGMA a = b;', 'PRAGMA a(', 'PRAGMA ', 'PRAGMA a = b c ', 'EXPLAIN PRAGMA a(b ']) {
      assertTimeInProportion((sql) => normalizeSql(sql, { dialect: 'sqlite' }), f.repeat(Math.ceil(12_500 / f.length)), f.repeat(Math.ceil(50_000 / f.length)), JSON.stringify(f));
    }
  });
});

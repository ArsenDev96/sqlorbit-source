import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertKeptOrWithheld, STATEMENT_WITHHELD } from './helpers';
import { normalizeSql, type SqlDialect } from '@sqlorbit/core';
import { allOutputsOf, assertTimeInProportion } from './helpers';

/**
 * Retest of an earlier development commit (D3). A SET statement was recognized by what stood before it, so a position not on the list kept its value:
 * `CREATE OR REPLACE PROCEDURE` read REPLACE as DML, `rt.load` read a routine's name as DML, a handler in an anonymous block or an
 * event had no recognized start, and an executable comment hid SET or "=" from the tokens altogether. Now every SET is a statement
 * unless it is one of the few clauses that exist, and the body of an executable comment takes part in the decision without being
 * shown. Live probes: internal verification records, not published.
 */
const M = 'ZQDETECTIONMARKZQ';
const IC = 'init_connect';
const my = (sql: string) => normalizeSql(sql, { dialect: 'mysql' }).sql;

const assertRedacted = (forms: string[]) => {
  for (const sql of forms) {
    const out = my(sql);
    assert.ok(!out.includes(M), `${sql} -> ${out}`);
  }
};

describe('D3 retest: finding a SET statement', () => {
  it('CREATE OR REPLACE', () => {
    const forms: Array<[string, string]> = [
      [`CREATE OR REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`, `CREATE OR REPLACE PROCEDURE p() SET GLOBAL ${IC} = ?`],
      [`CREATE OR REPLACE PROCEDURE p() SET @@global.${IC} = ${M}`, `CREATE OR REPLACE PROCEDURE p() SET @@global.${IC} = ?`],
      [`CREATE OR REPLACE PROCEDURE p() SET a = 1, GLOBAL ${IC} = ${M}`, `CREATE OR REPLACE PROCEDURE p() SET a = ?, GLOBAL ${IC} = ?`],
      [`CREATE OR REPLACE PROCEDURE p() COMMENT 'x' SET GLOBAL ${IC} = ${M}`, `CREATE OR REPLACE PROCEDURE p() COMMENT ? SET GLOBAL ${IC} = ?`],
      [`CREATE OR REPLACE PROCEDURE p() BEGIN DECLARE CONTINUE HANDLER FOR 1062 SET GLOBAL ${IC} = ${M}; END`, `CREATE OR REPLACE PROCEDURE p() BEGIN DECLARE CONTINUE HANDLER FOR ? SET GLOBAL ${IC} = ?; END`],
    ];
    for (const [sql, expected] of forms) assertKeptOrWithheld(my(sql), expected, sql);
    assertRedacted([`CREATE OR REPLACE DEFINER = root@localhost PROCEDURE p() SET GLOBAL ${IC} = ${M}`, `create or replace procedure p() set global ${IC} = ${M}`, `CREATE /*c*/ OR /*c*/ REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`, `CREATE OR REPLACE TRIGGER t BEFORE INSERT ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`, `CREATE OR REPLACE EVENT e ON SCHEDULE EVERY 1 DAY DO SET GLOBAL ${IC} = ${M}`, `CREATE OR REPLACE FUNCTION f() RETURNS INT BEGIN SET GLOBAL ${IC} = ${M}; RETURN 1; END`]);
  });

  it('a clause word used as a name', () => {
    for (const name of ['load', 'signal', 'update', 'insert', 'replace', 'select', 'delete', 'resignal', 'alter']) {
      assertRedacted([`CREATE PROCEDURE rt.${name}() SET GLOBAL ${IC} = ${M}`, `CREATE PROCEDURE rt . ${name} () SET GLOBAL ${IC} = ${M}`]);
    }
    assertRedacted([`CREATE PROCEDURE p(load INT) SET GLOBAL ${IC} = ${M}`, `CREATE PROCEDURE p(IN signal INT) SET GLOBAL ${IC} = ${M}`, `CREATE DEFINER = load@localhost PROCEDURE p() SET GLOBAL ${IC} = ${M}`, `CREATE TRIGGER signal BEFORE INSERT ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`, `CREATE EVENT signal ON SCHEDULE EVERY 1 DAY DO SET GLOBAL ${IC} = ${M}`]);
  });

  it('handlers, whatever comes before them', () => {
    const blocks = [(b: string) => `BEGIN NOT ATOMIC ${b}; SELECT 1; END`, (b: string) => `CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO BEGIN ${b}; SELECT 1; END`, (b: string) => `ALTER EVENT e DO BEGIN ${b}; SELECT 1; END`, (b: string) => `CREATE OR REPLACE EVENT e ON SCHEDULE EVERY 1 DAY DO BEGIN ${b}; END`, (b: string) => `CREATE PROCEDURE p() BEGIN ${b}; END`, (b: string) => `IF 1 THEN BEGIN NOT ATOMIC ${b}; END; END IF`];
    const conditions = ['1062', "SQLSTATE '23000'", "SQLSTATE VALUE '23000'", '1062, 1063', 'my_condition', 'SQLEXCEPTION', 'SQLWARNING', 'NOT FOUND'];
    for (const block of blocks) for (const condition of conditions) for (const kind of ['CONTINUE', 'EXIT']) {
      assertRedacted([block(`DECLARE ${kind} HANDLER FOR ${condition} SET GLOBAL ${IC} = ${M}`)]);
    }
  });

  it('SET STATEMENT … FOR, whatever statement follows', () => {
    const forms: Array<[string, string]> = [
      [`SET STATEMENT a = 1 FOR CREATE PROCEDURE p() SET GLOBAL ${IC} = ${M}`, `SET ${STATEMENT_WITHHELD}`],
      [`SET STATEMENT a = 1 FOR CREATE OR REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`, `SET ${STATEMENT_WITHHELD}`],
      [`SET STATEMENT a = 1 FOR BEGIN NOT ATOMIC SET GLOBAL ${IC} = ${M}; END`, `SET ${STATEMENT_WITHHELD}`],
      [`SET STATEMENT a = 1 FOR SET b = ${M}`, 'SET STATEMENT a = ? FOR SET b = ?'],
      [`SET STATEMENT a = ${M} FOR SELECT 1`, 'SET STATEMENT a = ? FOR SELECT ?'],
      // The statement after FOR is left alone when it is not a SET statement: a clause is a clause.
      ['SET STATEMENT a = 1 FOR UPDATE t SET b = c', 'SET STATEMENT a = ? FOR UPDATE t SET b = c'],
      ['SET STATEMENT a = 1 FOR INSERT INTO t SET b = c', 'SET STATEMENT a = ? FOR INSERT INTO t SET b = c'],
    ];
    for (const [sql, expected] of forms) assertKeptOrWithheld(my(sql), expected, sql);
  });

  it('executable comments cannot hide SET or "=", and what they hide is still not shown', () => {
    const forms: Array<[string, string]> = [
      [`/*!SET*/ GLOBAL ${IC} = ${M}`, `GLOBAL ${IC} = ?`],
      [`/*! SET */ GLOBAL ${IC} = ${M}`, `GLOBAL ${IC} = ?`],
      [`/*M!SET*/ GLOBAL ${IC} = ${M}`, `GLOBAL ${IC} = ?`],
      [`/*!100000 SET */ GLOBAL ${IC} = ${M}`, `GLOBAL ${IC} = ?`],
      [`/*!100000SET*/ GLOBAL ${IC} = ${M}`, `GLOBAL ${IC} = ?`],
      [`/*!50000 SET */ GLOBAL ${IC} = ${M}`, `GLOBAL ${IC} = ?`],
      [`/*M!100000 SET */ @@global.${IC} = ${M}`, `@@global.${IC} = ?`],
      [`/*!SET GLOBAL*/ ${IC} = ${M}`, '? = ?'],
      [`/*!SET GLOBAL ${IC}*/ = ${M}`, '= ?'],
      [`/*!SET GLOBAL ${IC} =*/ ${M}`, '?'],
      [`/*M!SET GLOBAL ${IC} =*/ ${M}`, '?'],
      [`SET /*!GLOBAL ${IC} =*/ ${M}`, 'SET ?'],
      [`SET GLOBAL /*!${IC} =*/ ${M}`, 'SET ? ?'],
      [`SET GLOBAL ${IC} /*!=*/ ${M}`, 'SET ? ? ?'],
      [`SET GLOBAL ${IC} /*!:=*/ ${M}`, 'SET ? ? ?'],
      [`CREATE PROCEDURE p() /*!SET*/ GLOBAL ${IC} = ${M}`, `CREATE PROCEDURE p() GLOBAL ${IC} = ?`],
      [`BEGIN NOT ATOMIC /*!SET*/ GLOBAL ${IC} = ${M}; END`, `BEGIN NOT ATOMIC GLOBAL ${IC} = ?; END`],
      [`/*!CREATE PROCEDURE p() SET*/ GLOBAL ${IC} = ${M}`, `GLOBAL ${IC} = ?`],
      [`/*!CREATE PROCEDURE p()*/ SET GLOBAL ${IC} = ${M}`, `SET GLOBAL ${IC} = ?`],
      [`CREATE /*!OR REPLACE*/ PROCEDURE p() SET GLOBAL ${IC} = ${M}`, `CREATE PROCEDURE p() SET GLOBAL ${IC} = ?`],
      [`/*!BEGIN NOT ATOMIC*/ SET GLOBAL ${IC} = ${M}; END`, `SET GLOBAL ${IC} = ?; END`],
    ];
    for (const [sql, expected] of forms) assertKeptOrWithheld(my(sql), expected, sql);
  });

  it('a comment the server may skip cannot make the rest look harmless', () => {
    assertRedacted([
      `/*!999999 UPDATE t */ SET GLOBAL ${IC} = ${M}`,
      `/*M!999999 UPDATE t */ SET GLOBAL ${IC} = ${M}`,
      `/*!999999 INSERT INTO t */ SET GLOBAL ${IC} = ${M}`,
      `/*!999999 ALTER TABLE t */ SET GLOBAL ${IC} = ${M}`,
      `/*!999999 LOAD DATA */ SET GLOBAL ${IC} = ${M}`,
      `/*!999999 SIGNAL c */ SET GLOBAL ${IC} = ${M}`,
      `/*!999999 CHARACTER */ SET GLOBAL ${IC} = ${M}`,
      `/*!999999 ( */ SET GLOBAL ${IC} = ${M}`,
      `/*!999999 ( */ /*!999999 ( */ SET GLOBAL ${IC} = ${M}`,
      `SET /*!999999 ( */ GLOBAL ${IC} = ${M}`,
      `/*!999999 ON DELETE */ SET GLOBAL ${IC} = ${M}`,
      `/*!999999 t. */ SET GLOBAL ${IC} = ${M}`,
    ]);
  });

  it('whatever a comment the server may skip holds, it can only add redaction', () => {
    for (const open of ['/*!999999', '/*M!999999']) {
      for (const hidden of [';', 'SELECT', '(', ')', 'ROLE', 'DEFAULT ROLE', 'RESOURCE GROUP', 'TRANSACTION', 'NAMES', 'PASSWORD', 'STATEMENT a = 1 FOR', 'FOR', 'FOR UPDATE t', 'UPDATE t', 'NOT', 'a', 'SET', 'CHARACTER', 'ON DELETE', 't.', '.autocommit', ',', '=']) {
        const c = `${open} ${hidden} */`;
        assertRedacted([
          `SET GLOBAL ${IC} = ${c} ${M}`,
          `SET GLOBAL ${IC} ${c} = ${M}`,
          `SET ${c} GLOBAL ${IC} = ${M}`,
          `${c} SET GLOBAL ${IC} = ${M}`,
          `SET GLOBAL ${IC} = ${M} ${c}`,
          `SET a = 1 ${c}, GLOBAL ${IC} = ${M}`,
          `SET STATEMENT a = 1 ${c}, b = ${M} FOR SELECT 1`,
        ]);
      }
    }
    // A word kept for its own variable is not kept when a comment may change which variable this is, or what the value is.
    assert.equal(my(`SET ${IC} /*!999999 .autocommit */ = on`), `SET ${STATEMENT_WITHHELD}`);
    assert.equal(my(`SET GLOBAL ${IC} /*!999999 .autocommit */ = on`), `SET ${STATEMENT_WITHHELD}`);
    assert.equal(my('SET autocommit = /*!999999 a */ ON'), `SET ${STATEMENT_WITHHELD}`);
    assert.equal(my(`SET GLOBAL ${IC} = /*!999999 a */ end`), `SET ${STATEMENT_WITHHELD}`);
  });

  it('if the server does read the comment, a statement starting inside it is found too', () => {
    for (const first of ['UPDATE t SET a = 1', 'SELECT 1', 'SET ROLE NONE', 'SET ROLE r', 'SET NAMES utf8mb4', 'INSERT INTO t SET a = 1', 'SET PASSWORD FOR u', 'SET DEFAULT ROLE r', 'SET RESOURCE GROUP g']) {
      for (const open of ['/*!', '/*M!', '/*!100000 ']) assertRedacted([`${first} ${open}; SET GLOBAL ${IC} =*/ ${M}`]);
    }
  });

  it('a word the clause rule looks for, in a place no statement can start, proves nothing', () => {
    assertRedacted([
      `ALTER EVENT e RENAME TO signal DO SET GLOBAL ${IC} = ${M}`,
      `CREATE PROCEDURE p() BEGIN DECLARE EXIT HANDLER FOR signal SET GLOBAL ${IC} = ${M}; END`,
      `CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW FOLLOWS signal SET GLOBAL ${IC} = ${M}`,
      `CREATE PROCEDURE p() BEGIN IF a > signal THEN SET GLOBAL ${IC} = ${M}; END IF; END`,
      `CREATE PROCEDURE p() BEGIN WHILE a < signal DO SET GLOBAL ${IC} = ${M}; END WHILE; END`,
      `CREATE PROCEDURE p() BEGIN CASE signal WHEN 1 THEN SET GLOBAL ${IC} = ${M}; END CASE; END`,
      `CREATE PROCEDURE p() BEGIN IF resignal THEN SET GLOBAL ${IC} = ${M}; END IF; END`,
    ]);
    assert.equal(my('CREATE PROCEDURE p() BEGIN DECLARE EXIT HANDLER FOR ? SIGNAL SQLSTATE ? SET MESSAGE_TEXT = ?; END'), `CREATE PROCEDURE ${STATEMENT_WITHHELD}`);
  });

  it('a comment body that hides where it ends still redacts everything after it', () => {
    for (const sql of [`/*!SET GLOBAL ${IC} = 'a*/ ${M}`, `/*!SET -- */ GLOBAL ${IC} = ${M}`, `/*!SET # */ GLOBAL ${IC} = ${M}`]) {
      const n = normalizeSql(sql, { dialect: 'mysql' });
      assert.ok(n.remainderRedacted, sql);
      assert.ok(!n.sql.includes(M), sql);
    }
  });

  it('leaves executable comments without a SET exactly as before: dropped, and nothing else changes', () => {
    const forms: Array<[string, string]> = [
      ['/*!40101 SET NAMES utf8 */', ''],
      ['/*!40101 SET character_set_client = utf8 */;', ''],
      ['/*!40103 SET TIME_ZONE=\'+00:00\' */'.replace(/'[^']*'/, '0'), ''],
      ['/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;', ''],
      ['SELECT /*!40001 SQL_NO_CACHE */ * FROM t', 'SELECT * FROM t'],
      ['SELECT /*! STRAIGHT_JOIN */ a, b FROM t JOIN u ON t.id = u.id', 'SELECT a, b FROM t JOIN u ON t.id = u.id'],
      ['SELECT /*+ MAX_EXECUTION_TIME(1000) */ a FROM t', 'SELECT a FROM t'],
      ['CREATE TABLE t (a INT) ENGINE=InnoDB /*!50100 PARTITION BY HASH (a) */', 'CREATE TABLE t (a INT) ENGINE = InnoDB'],
      ['CREATE /*!50017 DEFINER=root@localhost */ TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.a = 1', 'CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.a = ?'],
      ['UPDATE /*!LOW_PRIORITY*/ t SET a = b', 'UPDATE t SET a = b'],
      ['INSERT /*! IGNORE */ INTO t SET a = b', 'INSERT INTO t SET a = b'],
    ];
    for (const [sql, expected] of forms) assertKeptOrWithheld(my(sql), expected, sql);
  });

  it('leaves the SET clauses and types that exist', () => {
    for (const sql of [
      'UPDATE t SET a = b',
      'UPDATE t, u SET t.a = u.b WHERE t.id = u.id',
      'UPDATE LOW_PRIORITY IGNORE t SET a = b',
      'INSERT INTO t SET a = b',
      'INSERT t SET a = b',
      'REPLACE INTO t SET a = b',
      'REPLACE t SET a = b',
      'SIGNAL SQLSTATE ? SET MESSAGE_TEXT = ?',
      'SIGNAL c SET MESSAGE_TEXT = ?',
      'RESIGNAL SET MESSAGE_TEXT = ?',
      'ALTER TABLE t ALTER COLUMN a SET DEFAULT ?',
      'ALTER TABLE t ALTER a SET DEFAULT b',
      'ALTER ONLINE TABLE t ALTER a SET DEFAULT ?',
      'ALTER IGNORE TABLE t ALTER a SET DEFAULT ?',
      'ALTER TABLE t ALTER COLUMN a SET VISIBLE',
      'ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4',
      'ALTER DATABASE d CHARACTER SET utf8mb4',
      'CREATE TABLE t (a SET(?, ?), b VARCHAR(?) CHARACTER SET utf8mb4)',
      'ALTER TABLE t ADD COLUMN a SET(?, ?)',
      'SELECT CAST(a AS CHAR CHARACTER SET utf8mb4) FROM t',
      'SELECT CONVERT(a, CHAR CHARACTER SET utf8mb4) FROM t',
      'SHOW CHARACTER SET',
      'SELECT t.SET FROM t',
      'WITH c AS (SELECT ?) UPDATE t SET a = b',
      'EXPLAIN UPDATE t SET a = b',
      'CREATE PROCEDURE p() UPDATE t SET a = b',
      'CREATE OR REPLACE PROCEDURE p() UPDATE t SET a = b',
      'CREATE OR REPLACE PROCEDURE p() INSERT INTO t SET a = b',
      'CREATE PROCEDURE rt.load() UPDATE t SET a = b',
      'CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW UPDATE l SET a = b',
      'CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW FOLLOWS t2 INSERT INTO l SET a = b',
      'CREATE EVENT e ON SCHEDULE EVERY ? DAY DO UPDATE t SET a = b',
      'ALTER EVENT e DO UPDATE t SET a = b',
      'BEGIN NOT ATOMIC UPDATE t SET a = b; END',
      'IF ? THEN UPDATE t SET a = b; ELSE INSERT INTO t SET a = b; END IF',
      'CREATE PROCEDURE p() BEGIN DECLARE EXIT HANDLER FOR ? UPDATE t SET a = b; END',
      'CREATE PROCEDURE p() BEGIN DECLARE EXIT HANDLER FOR SQLEXCEPTION SIGNAL SQLSTATE ? SET MESSAGE_TEXT = ?; END',
    ]) assertKeptOrWithheld(my(sql), sql, sql);
    // SC-1: an unquoted NULL is always a value.
    const action = 'CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p (id) ON DELETE SET NULL ON UPDATE SET DEFAULT)';
    assertKeptOrWithheld(my(action), action.replace('NULL', '?'), action);
  });

  it('gives statements that differ only in the value one fingerprint', () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'mysql' }).fingerprint;
    assert.equal(fp(`CREATE OR REPLACE PROCEDURE p() SET GLOBAL ${IC} = one`), fp(`CREATE OR REPLACE PROCEDURE p() SET GLOBAL ${IC} = two`));
    assert.equal(fp(`/*!SET*/ GLOBAL ${IC} = one`), fp(`/*!SET*/ GLOBAL ${IC} = two`));
    assert.equal(fp(`/*!SET GLOBAL ${IC} =*/ one`), fp(`/*!SET GLOBAL ${IC} =*/ two`));
  });

  for (const engine of ['mariadb', 'mysql']) {
    it(`${engine}: keeps the value out of events, snapshot, details, fingerprints and the authenticated API`, async () => {
      const out = await allOutputsOf(engine, [
        `CREATE OR REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`,
        `CREATE PROCEDURE rt.load() SET GLOBAL ${IC} = ${M}`,
        `ALTER EVENT e DO BEGIN DECLARE CONTINUE HANDLER FOR 1062 SET GLOBAL ${IC} = ${M}; END`,
        `/*!SET*/ GLOBAL ${IC} = ${M}`,
        `/*!SET GLOBAL ${IC} =*/ ${M}`,
        `SET STATEMENT a = 1 FOR CREATE PROCEDURE p() SET GLOBAL ${IC} = ${M}`,
      ]);
      assert.ok(!out.includes(M));
      assert.ok(out.includes('CREATE PROCEDURE /*'), 'the check looks at real output');
    });
  }

  for (const dialect of ['postgres', 'sqlite'] as SqlDialect[]) {
    it(`${dialect}: an executable comment is no code there, and this rule does not run`, () => {
      assert.equal(normalizeSql('CREATE VIEW v AS SELECT a FROM t', { dialect }).sql, 'CREATE VIEW v AS SELECT a FROM t');
      assert.ok(!normalizeSql('/*!SET*/ SELECT a FROM t', { dialect }).sql.includes('SET'));
    });
  }

  // One form at a time, with both sizes read in full. Timed together under a 200 ms floor, about 85 times their clean time, these forms passed every planted fault, and the longest was cut at the input limit.
  for (const [form, rest] of [
    ['/*!SET*/ ', 'x = y'],
    ['SET STATEMENT a = 1 FOR ', 'SELECT 1'],
    ['/*!(*/ ', 'SET x = y'],
  ] as const) {
    it(`stays linear on repeated ${JSON.stringify(form)}`, () => {
      const small = form.repeat(Math.ceil(12_500 / form.length)) + rest;
      const large = form.repeat(Math.floor((50_000 - rest.length) / form.length)) + rest;
      for (const sql of [small, large]) assert.equal(normalizeSql(sql, { dialect: 'mysql' }).inputTruncated, false, `${form}: ${sql.length} characters must be read in full`);
      assertTimeInProportion(my, small, large, JSON.stringify(form));
    });
  }
});

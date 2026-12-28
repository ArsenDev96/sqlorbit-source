import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertKeptOrWithheld, STATEMENT_WITHHELD } from './helpers';
import { normalizeSql, type SqlDialect } from '@sqlorbit/core';
import { allOutputsOf, assertTimeInProportion } from './helpers';

/**
 * Development finding D3 (2026-11-04), not part of the independent report's V-1 / V-2. MariaDB and MySQL turn a bare word
 * at the root of a system variable's value into a string: `SET GLOBAL init_connect = secret` stores 'secret', also written
 * `secret`, (secret) or +secret. The statements succeed, so failed-statement withholding does not apply. Measured on live
 * MariaDB 11.4 and 10.11 and MySQL 8.4 and 8.0 (internal verification records, not published).
 */
const M = 'ZQDTHREEMARKZQ';
const my = (sql: string) => normalizeSql(sql, { dialect: 'mysql' }).sql;

describe('D3: MariaDB and MySQL system variable values', () => {
  it('replaces the value of every variable the servers store a bare word for', () => {
    const variables = [
      // MariaDB 11.4 and 10.11.
      'init_connect', 'init_slave', 'general_log_file', 'slow_query_log_file', 'log_slow_query_file', 'replicate_do_db', 'replicate_ignore_db', 'default_master_connection',
      'wsrep_cluster_address', 'wsrep_cluster_name', 'wsrep_dbug_option', 'wsrep_node_address', 'wsrep_node_incoming_address', 'wsrep_node_name', 'wsrep_sst_donor', 'wsrep_sst_method', 'wsrep_sst_receive_address',
      // MySQL 8.4 and 8.0.
      'admin_ssl_ca', 'admin_ssl_capath', 'admin_ssl_cert', 'admin_ssl_cipher', 'admin_ssl_crl', 'admin_ssl_crlpath', 'admin_ssl_key', 'admin_tls_ciphersuites', 'init_replica', 'innodb_buffer_pool_filename', 'mandatory_roles', 'session_track_system_variables', 'ssl_ca', 'ssl_capath', 'ssl_cert', 'ssl_cipher', 'ssl_crl', 'ssl_crlpath', 'ssl_key',
      // Not on any list: a variable this code has never heard of.
      'some_future_variable',
    ];
    for (const v of variables) assert.equal(my(`SET GLOBAL ${v} = ${M}`), `SET GLOBAL ${v} = ?`, v);
  });

  it('replaces it in every target form', () => {
    const cases = [
      [`SET GLOBAL v = ${M}`, 'SET GLOBAL v = ?'],
      [`SET GLOBAL v := ${M}`, 'SET GLOBAL v := ?'],
      [`SET @@global.v = ${M}`, 'SET @@global.v = ?'],
      [`SET @@GLOBAL.v := ${M}`, 'SET @@GLOBAL.v := ?'],
      [`SET @@global . v = ${M}`, 'SET @@global.v = ?'],
      [`SET GLOBAL \`v\` = ${M}`, 'SET GLOBAL `v` = ?'],
      [`SET @@global.\`v\` = ${M}`, 'SET @@global. `v` = ?'],
      [`SET SESSION v = ${M}`, 'SET SESSION v = ?'],
      [`SET LOCAL v = ${M}`, 'SET LOCAL v = ?'],
      [`SET v = ${M}`, 'SET v = ?'],
      [`SET v := ${M}`, 'SET v := ?'],
      [`SET @@v = ${M}`, 'SET @@v = ?'],
      [`SET @@session.v = ${M}`, 'SET @@session.v = ?'],
      [`SET @@local.v = ${M}`, 'SET @@local.v = ?'],
      [`SET \`v\` = ${M}`, 'SET `v` = ?'],
      // MySQL 8.
      [`SET PERSIST v = ${M}`, 'SET PERSIST v = ?'],
      [`SET PERSIST_ONLY v = ${M}`, 'SET PERSIST_ONLY v = ?'],
      [`SET @@persist.v = ${M}`, 'SET @@persist.v = ?'],
      [`SET @@persist_only.v = ${M}`, 'SET @@persist_only.v = ?'],
      // Multi-source replication's connection name.
      [`SET GLOBAL m1.v = ${M}`, 'SET GLOBAL m1.v = ?'],
      [`SET @@m1.v = ${M}`, 'SET @@m1.v = ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(my(sql as string), expected as string, sql as string);
  });

  it('replaces every form the servers store: backticks, parentheses, unary plus, keyword-spelled words', () => {
    const cases = [
      [`SET GLOBAL v = \`${M}\``, 'SET GLOBAL v = ?'],
      [`SET GLOBAL v = (${M})`, 'SET GLOBAL v = (?)'],
      [`SET GLOBAL v = ((${M}))`, 'SET GLOBAL v = ((?))'],
      [`SET GLOBAL v = (\`${M}\`)`, 'SET GLOBAL v = (?)'],
      [`SET GLOBAL v = +${M}`, 'SET GLOBAL v = + ?'],
      [`SET GLOBAL v = -${M}`, 'SET GLOBAL v = - ?'],
      [`SET GLOBAL v = 1st${M}`, 'SET GLOBAL v = ?'],
      // Strings keep their treatment.
      [`SET GLOBAL v = "${M}"`, 'SET GLOBAL v = ?'],
      [`SET GLOBAL v = '${M}'`, 'SET GLOBAL v = ?'],
      // Words the servers store verbatim here, which a list of common settings would have kept.
      ['SET GLOBAL init_connect = on', 'SET GLOBAL init_connect = ?'],
      ['SET GLOBAL init_connect = off', 'SET GLOBAL init_connect = ?'],
      ['SET GLOBAL init_connect = all', 'SET GLOBAL init_connect = ?'],
      ['SET GLOBAL init_connect = binary', 'SET GLOBAL init_connect = ?'],
      ['SET GLOBAL init_connect = row', 'SET GLOBAL init_connect = ?'],
      ['SET GLOBAL init_connect = system', 'SET GLOBAL init_connect = ?'],
      ['SET GLOBAL init_connect = wal', 'SET GLOBAL init_connect = ?'],
      ['SET GLOBAL init_connect = count', 'SET GLOBAL init_connect = ?'],
      ['SET GLOBAL init_connect = value', 'SET GLOBAL init_connect = ?'],
      ['SET GLOBAL init_connect = `on`', 'SET GLOBAL init_connect = ?'],
      // A closed variable's word is kept for that variable only, and only bare.
      ['SET GLOBAL ssl_key = ON', 'SET GLOBAL ssl_key = ?'],
      ['SET autocommit = `on`', 'SET autocommit = ?'],
      ['SET autocommit = row', 'SET autocommit = ?'],
      [`SET autocommit = ${M}`, 'SET autocommit = ?'],
      [`SET binlog_format = ${M}`, 'SET binlog_format = ?'],
      [`SET time_zone = ${M}`, 'SET time_zone = ?'],
      [`SET character_set_client = ${M}`, 'SET character_set_client = ?'],
      [`SET collation_connection = ${M}`, 'SET collation_connection = ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(my(sql as string), expected as string, sql as string);
  });

  it('holds across comments, whitespace, case and multi-assignment lists', () => {
    const cases = [
      [`set global v=${M}`, 'SET global v = ?'],
      [`SeT gLoBaL V = ${M}`, 'SET gLoBaL V = ?'],
      [`SET\nGLOBAL\n\tv\n=\n${M}\n`, 'SET GLOBAL v = ?'],
      [`/* c */ SET /* c */ GLOBAL /* c */ v /* c */ = /* c */ ${M} /* c */`, 'SET GLOBAL v = ?'],
      [`SET/**/GLOBAL/**/v/**/=/**/${M}`, 'SET GLOBAL v = ?'],
      [`SET GLOBAL v = -- c\n${M}`, 'SET GLOBAL v = ?'],
      [`SET GLOBAL v = # c\n${M}`, 'SET GLOBAL v = ?'],
      [`SET GLOBAL v = ${M};`, 'SET GLOBAL v = ?'],
      // Lists.
      [`SET GLOBAL v = 'x', GLOBAL w = ${M}`, 'SET GLOBAL v = ?, GLOBAL w = ?'],
      [`SET GLOBAL v = 'x', w = ${M}`, 'SET GLOBAL v = ?, w = ?'],
      [`SET @a = 1, GLOBAL v = ${M}`, 'SET @a = ?, GLOBAL v = ?'],
      [`SET @@global.v = ${M}, @@global.w = ${M}`, 'SET @@global.v = ?, @@global.w = ?'],
      [`SET GLOBAL v = ${M}, @a = 1`, 'SET GLOBAL v = ?, @a = ?'],
      [`SET @a = concat('a', 'b'), GLOBAL v = ${M}`, 'SET @a = concat(?, ?), GLOBAL v = ?'],
      [`SET v = ${M}, SESSION w = ${M}, GLOBAL x = \`${M}\`, @@y = (${M})`, 'SET v = ?, SESSION w = ?, GLOBAL x = ?, @@y = (?)'],
      [`SET autocommit = ON, GLOBAL init_connect = ${M}, sql_log_bin = OFF`, 'SET autocommit = ON, GLOBAL init_connect = ?, sql_log_bin = OFF'],
      // Several statements.
      [`SELECT 1; SET GLOBAL v = ${M}`, 'SELECT ?; SET GLOBAL v = ?'],
      [`SET GLOBAL v = ${M}; SET GLOBAL w = ${M}; SELECT a FROM t`, 'SET GLOBAL v = ?; SET GLOBAL w = ?; SELECT a FROM t'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(my(sql as string), expected as string, sql as string);
  });

  it('SET STATEMENT: its assignments are values, the statement after FOR is left alone', () => {
    const cases = [
      [`SET STATEMENT v = ${M} FOR SELECT a FROM t`, 'SET STATEMENT v = ? FOR SELECT a FROM t'],
      [`SET STATEMENT v = ${M}, w = \`${M}\` FOR UPDATE t SET a = b`, 'SET STATEMENT v = ?, w = ? FOR UPDATE t SET a = b'],
      ['SET STATEMENT max_statement_time = 1 FOR SELECT a FROM t', 'SET STATEMENT max_statement_time = ? FOR SELECT a FROM t'],
      [`SET STATEMENT v = 1 FOR SET GLOBAL w = ${M}`, 'SET STATEMENT v = ? FOR SET GLOBAL w = ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(my(sql as string), expected as string, sql as string);
  });

  it('inside routines, events and triggers: a SET statement is treated alike, other SET clauses are not', () => {
    const cases = [
      [`CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO SET GLOBAL v = ${M}`, 'CREATE EVENT e ON SCHEDULE EVERY ? DAY DO SET GLOBAL v = ?'],
      [`ALTER EVENT e DO SET GLOBAL v = ${M}`, 'ALTER EVENT e DO SET GLOBAL v = ?'],
      [`CREATE PROCEDURE p() SET GLOBAL v = ${M}`, 'CREATE PROCEDURE p() SET GLOBAL v = ?'],
      [`CREATE FUNCTION f() RETURNS INT DETERMINISTIC SET GLOBAL v = ${M}`, 'CREATE FUNCTION f() RETURNS INT DETERMINISTIC SET GLOBAL v = ?'],
      [`CREATE DEFINER = u PROCEDURE p() COMMENT 'c' SET GLOBAL v = ${M}`, 'CREATE DEFINER = u PROCEDURE p() COMMENT ? SET GLOBAL v = ?'],
      [`CREATE PROCEDURE p() BEGIN SET GLOBAL v = ${M}; SET GLOBAL w = ${M}; END`, 'CREATE PROCEDURE p() BEGIN SET GLOBAL v = ?; SET GLOBAL w = ?; END'],
      [`CREATE PROCEDURE p() BEGIN IF a THEN SET GLOBAL v = ${M}; ELSE SET GLOBAL w = ${M}; END IF; END`, 'CREATE PROCEDURE p() BEGIN IF a THEN SET GLOBAL v = ?; ELSE SET GLOBAL w = ?; END IF; END'],
      [`BEGIN NOT ATOMIC SET GLOBAL v = ${M}; END`, 'BEGIN NOT ATOMIC SET GLOBAL v = ?; END'],
      [`CREATE PROCEDURE p() BEGIN REPEAT SET GLOBAL v = ${M}; UNTIL 1 END REPEAT; END`, 'CREATE PROCEDURE p() BEGIN REPEAT SET GLOBAL v = ?; UNTIL ? END REPEAT; END'],
      [`CREATE PROCEDURE p() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET GLOBAL v = ${M}; END`, 'CREATE PROCEDURE p() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET GLOBAL v = ?; END'],
      [`CREATE PROCEDURE p() BEGIN DECLARE CONTINUE HANDLER FOR NOT FOUND SET GLOBAL v = ${M}; END`, 'CREATE PROCEDURE p() BEGIN DECLARE CONTINUE HANDLER FOR NOT FOUND SET GLOBAL v = ?; END'],
      // A handler after an earlier DECLARE, in any of its condition forms, and triggers ordered with FOLLOWS or PRECEDES.
      [`CREATE PROCEDURE p() BEGIN DECLARE a INT; DECLARE CONTINUE HANDLER FOR 1062 SET GLOBAL v = ${M}; END`, 'CREATE PROCEDURE p() BEGIN DECLARE a INT; DECLARE CONTINUE HANDLER FOR ? SET GLOBAL v = ?; END'],
      [`CREATE PROCEDURE p() BEGIN DECLARE a INT; DECLARE CONTINUE HANDLER FOR SQLSTATE '23000' SET GLOBAL v = ${M}; END`, 'CREATE PROCEDURE p() BEGIN DECLARE a INT; DECLARE CONTINUE HANDLER FOR SQLSTATE ? SET GLOBAL v = ?; END'],
      [`CREATE PROCEDURE p() BEGIN DECLARE a INT; DECLARE EXIT HANDLER FOR SQLSTATE VALUE '23000' SET GLOBAL v = ${M}; END`, 'CREATE PROCEDURE p() BEGIN DECLARE a INT; DECLARE EXIT HANDLER FOR SQLSTATE VALUE ? SET GLOBAL v = ?; END'],
      [`CREATE PROCEDURE p() BEGIN DECLARE a INT; DECLARE CONTINUE HANDLER FOR my_condition SET GLOBAL v = ${M}; END`, 'CREATE PROCEDURE p() BEGIN DECLARE a INT; DECLARE CONTINUE HANDLER FOR my_condition SET GLOBAL v = ?; END'],
      [`CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW FOLLOWS t2 SET GLOBAL v = ${M}`, 'CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW FOLLOWS t2 SET GLOBAL v = ?'],
      [`CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW PRECEDES t2 SET GLOBAL v = ${M}`, 'CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW PRECEDES t2 SET GLOBAL v = ?'],
      // A local variable or a column cannot be told from a value. Fail closed: the detail is lost, as documented.
      ['CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.a = b', 'CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.a = ?'],
      ['CREATE PROCEDURE p() BEGIN DECLARE v INT; SET v = w; END', 'CREATE PROCEDURE p() BEGIN DECLARE v INT; SET v = ?; END'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(my(sql as string), expected as string, sql as string);
  });

  it('expressions: function names and operators stay, operands are not told from data, subqueries are kept', () => {
    const cases = [
      [`SET GLOBAL v = lower(${M})`, 'SET GLOBAL v = lower(?)'],
      [`SET GLOBAL v = concat(${M}, 'x')`, 'SET GLOBAL v = concat(?, ?)'],
      [`SET GLOBAL v = ${M} + 1`, 'SET GLOBAL v = ? + ?'],
      [`SET GLOBAL v = NOT ${M}`, 'SET GLOBAL v = NOT ?'],
      [`SET GLOBAL v = BINARY ${M}`, 'SET GLOBAL v = BINARY ?'],
      [`SET GLOBAL v = ${M} COLLATE utf8mb4_bin`, 'SET GLOBAL v = ? COLLATE ?'],
      [`SET GLOBAL v = t.${M}`, 'SET GLOBAL v = ?.?'],
      [`SET GLOBAL v = \`t\`.\`${M}\``, 'SET GLOBAL v = ?.?'],
      [`SET GLOBAL v = ${M} ${M}`, 'SET GLOBAL v = ? ?'],
      [`SET GLOBAL v = CASE WHEN 1 THEN ${M} END`, 'SET GLOBAL v = CASE WHEN ? THEN ? END'],
      [`SET @a = ${M}`, 'SET @a = ?'],
      [`SET @a := ${M}`, 'SET @a := ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(my(sql as string), expected as string, sql as string);
    const unchanged = [
      'SET @a = (SELECT MAX(id) FROM t WHERE b = c)',
      'SET sql_mode = (SELECT CONCAT(@@sql_mode, ?))',
      'SET @a = @b',
      'SET GLOBAL v = @a',
      'SET @a = @@sql_mode',
      'SET @saved_cs_client = @@character_set_client',
      'SET character_set_client = @saved_cs_client',
      'SET SESSION sql_mode = CONCAT(@@sql_mode, ?)',
      'SET @a = NOW()',
      'SET @a = CURRENT_TIMESTAMP',
      'SET @a = COALESCE(@b, ?) + ?',
      'SET @a = ?',
    ];
    for (const sql of unchanged) assertKeptOrWithheld(my(sql), sql, sql);
  });

  it('special forms: only their fixed words, known character sets and names stay', () => {
    const cases = [
      [`SET NAMES ${M}`, 'SET NAMES ?'],
      [`SET NAMES \`${M}\``, 'SET NAMES ?'],
      [`SET NAMES utf8mb4 COLLATE ${M}`, 'SET NAMES utf8mb4 COLLATE ?'],
      [`SET NAMES ${M} ${M}`, 'SET NAMES ? ?'],
      [`SET CHARACTER SET ${M}`, 'SET CHARACTER SET ?'],
      [`SET CHARSET ${M}`, 'SET CHARSET ?'],
      [`SET PASSWORD = ${M}`, 'SET PASSWORD = ?'],
      [`SET PASSWORD FOR root = ${M}`, 'SET PASSWORD FOR root = ?'],
      [`SET PASSWORD ${M}`, 'SET PASSWORD ?'],
      [`SET TRANSACTION ${M}`, 'SET TRANSACTION ?'],
      [`SET SESSION TRANSACTION ISOLATION LEVEL ${M}`, 'SET SESSION TRANSACTION ISOLATION LEVEL ?'],
      // Not understood: nothing is known to be anything but data.
      [`SET ${M}`, 'SET ?'],
      [`SET GLOBAL ${M}`, 'SET GLOBAL ?'],
      [`SET GLOBAL v ${M}`, 'SET GLOBAL ? ?'],
      [`SET v ${M} = ${M}`, 'SET ? ? = ?'],
      [`SET 'x' ${M}`, 'SET ? ?'],
      [`SET a = 1, b ${M}`, 'SET a = ?, ? ?'],
    ];
    for (const [sql, expected] of cases) assertKeptOrWithheld(my(sql as string), expected as string, sql as string);
    const unchanged = [
      'SET NAMES utf8mb4',
      'SET NAMES utf8',
      'SET NAMES latin1',
      'SET NAMES ?',
      'SET NAMES DEFAULT',
      'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
      'SET NAMES utf8mb4 COLLATE utf8mb4_bin',
      'SET CHARACTER SET utf8mb4',
      'SET CHARACTER SET DEFAULT',
      'SET CHARSET utf8',
      'SET PASSWORD = PASSWORD(?)',
      'SET PASSWORD FOR bob = OLD_PASSWORD(?)',
      'SET PASSWORD FOR ? @ ? = ?',
      'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
      'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED',
      'SET GLOBAL TRANSACTION READ ONLY',
      'SET SESSION TRANSACTION READ WRITE, ISOLATION LEVEL REPEATABLE READ',
      'SET ROLE r',
      'SET ROLE NONE',
      'SET ROLE ALL EXCEPT r',
      'SET DEFAULT ROLE r FOR u',
      'SET RESOURCE GROUP g',
    ];
    for (const sql of unchanged) assertKeptOrWithheld(my(sql), sql, sql);
  });

  it('keeps a word only for a variable whose domain the server enforces, and constants everywhere', () => {
    const unchanged = [
      'SET autocommit = ON',
      'SET autocommit = OFF',
      'SET foreign_key_checks = OFF',
      'SET FOREIGN_KEY_CHECKS = ON',
      'SET unique_checks = ON',
      'SET sql_log_bin = OFF',
      'SET @@SESSION.SQL_LOG_BIN = OFF',
      'SET sql_safe_updates = ON',
      'SET sql_notes = OFF',
      'SET GLOBAL general_log = ON',
      'SET GLOBAL slow_query_log = OFF',
      'SET GLOBAL event_scheduler = DISABLED',
      'SET GLOBAL binlog_format = ROW',
      'SET binlog_format = STATEMENT',
      'SET @@global.binlog_format = MIXED',
      'SET default_storage_engine = InnoDB',
      'SET default_tmp_storage_engine = Aria',
      'SET time_zone = SYSTEM',
      'SET character_set_client = utf8mb4',
      'SET character_set_results = utf8',
      'SET collation_connection = utf8mb4_general_ci',
      'SET collation_server = latin1_swedish_ci',
      'SET x = DEFAULT',
      'SET GLOBAL init_connect = DEFAULT',
      'SET @@global.v = DEFAULT',
      'SET x = ?',
      'SET max_execution_time = ?',
      'SET SESSION wait_timeout = ?',
      'SET sql_mode = ?',
    ];
    for (const sql of unchanged) assertKeptOrWithheld(my(sql), sql, sql);
    for (const word of ['TRUE', 'FALSE', 'NULL']) assert.equal(my(`SET x = ${word}`), 'SET x = ?'); // SC-1: the values a driver writes unquoted
  });

  it('keeps every other use of SET', () => {
    const unchanged = [
      'UPDATE t SET a = b, c = d WHERE e = f',
      'UPDATE t SET a = ?',
      'UPDATE BEGIN SET a = b',
      'UPDATE DO SET a = b',
      'UPDATE row SET a = b',
      'INSERT INTO t SET a = b',
      'INSERT t SET a = b',
      'REPLACE INTO t SET a = b',
      'INSERT INTO t (a) VALUES (?) ON DUPLICATE KEY UPDATE a = VALUES(a)',
      'SIGNAL SQLSTATE ? SET MESSAGE_TEXT = ?',
      'CREATE TABLE t (a SET(?, ?), b TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin)',
      'ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4',
      'ALTER TABLE t DEFAULT CHARACTER SET utf8mb4',
      'ALTER TABLE t ALTER COLUMN c SET DEFAULT ?',
      'ALTER TABLE t ALTER c SET DEFAULT word',
      'CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW INSERT INTO l SET a = b',
      'CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW FOLLOWS t2 UPDATE l SET a = b',
      // CHARACTER SET and SET(…) inside a routine are types.
      'CREATE FUNCTION f() RETURNS VARCHAR(?) CHARACTER SET utf8mb4 RETURN ?',
      'CREATE PROCEDURE p() BEGIN DECLARE a VARCHAR(?) CHARACTER SET utf8mb4; DECLARE b SET(?, ?); END',
      'CREATE PROCEDURE p() UPDATE t SET a = b',
      'CREATE PROCEDURE p() INSERT INTO l SET a = b',
      'CREATE PROCEDURE p() SIGNAL SQLSTATE ? SET MESSAGE_TEXT = ?',
      'CREATE FUNCTION f(a SET(?, ?)) RETURNS INT RETURN ?',
      'CREATE PROCEDURE p() BEGIN UPDATE t SET a = b; INSERT INTO l SET c = d; END',
      'SELECT SET FROM t WHERE SET = word',
    ];
    for (const sql of unchanged) assertKeptOrWithheld(my(sql), sql, sql);
  });

  it('differing values share a fingerprint; differing variables and known settings do not', () => {
    const fp = (sql: string) => normalizeSql(sql, { dialect: 'mysql' }).fingerprint;
    assert.equal(fp('SET GLOBAL v = one'), fp('SET GLOBAL v = two'));
    assert.equal(fp('SET GLOBAL v = one'), fp("SET GLOBAL v = 'three'"));
    assert.equal(fp('SET GLOBAL v = one'), fp('SET GLOBAL v = `four`'));
    assert.notEqual(fp('SET GLOBAL v = one'), fp('SET GLOBAL w = one'));
    assert.notEqual(fp('SET autocommit = ON'), fp('SET autocommit = OFF'));
  });
});

describe('D3: boundaries', () => {
  for (const engine of ['mariadb', 'mysql']) {
    it(`${engine}: a successful statement keeps the value out of events, snapshot, details and the authenticated API`, async () => {
      const text = await allOutputsOf(engine, [
        `SET GLOBAL init_connect = ${M}`,
        `SET @@global.general_log_file = \`${M}\``,
        `SET SESSION default_master_connection = (${M})`,
        `SET autocommit = ON, GLOBAL ssl_key = ${M}`,
        `SET STATEMENT default_master_connection = ${M} FOR SELECT 1`,
      ]);
      assert.ok(!text.includes(M), 'the value reached an output');
      assert.ok(text.includes('SET GLOBAL init_connect = ?') && text.includes('SET autocommit = ON'), 'the statements themselves are recorded');
    });
  }

  for (const dialect of ['postgres', 'sqlite'] as SqlDialect[]) {
    it(`${dialect}: this rule is MariaDB's and MySQL's, these statements are normalized as before`, () => {
      const norm = (sql: string) => normalizeSql(sql, { dialect }).sql;
      assert.equal(norm('INSERT INTO t SET a = b'), 'INSERT INTO t SET a = b');
      // PostgreSQL's own rule (V-2) applies to these there.
      if (dialect === 'postgres') return;
      // Not this dialect's statements: nothing of them is kept.
      assert.equal(norm('CREATE PROCEDURE p() SET a = b'), `CREATE PROCEDURE ${STATEMENT_WITHHELD}`);
      assert.equal(norm('SET GLOBAL init_connect = word'), `SET ${STATEMENT_WITHHELD}`);
    });
  }

  it('work is linear in the input', () => {
    for (const f of ['SET a = b;', 'SET ', 'SET a = b, ', 'a = b, ', 'SET a = (', 'SET a = (b, ', 'SET GLOBAL ', 'SET STATEMENT a = b FOR ', 'SET NAMES a ', 'SET PASSWORD ', 'BEGIN SET a = b ', 'THEN SET a = b; ']) {
      assertTimeInProportion((sql) => normalizeSql(sql, { dialect: 'mysql' }), f.repeat(Math.ceil(12_500 / f.length)), f.repeat(Math.ceil(50_000 / f.length)), JSON.stringify(f));
    }
  });
});

// R-1 (2026-12-09). In a block of its own, so that its names do not meet the ones above.
{
  /**
   * R-1, found by a development-side probe on 2026-12-09, not by an assessor. On a swe7 connection MariaDB and MySQL read "[ ] ^ { } ~" (MySQL also "\") as
   * letters, by their ctype tables and lexer state maps. So `not~null` is one bare word, and at the root of a SET value a bare word is text: the server
   * stores `SET GLOBAL init_connect = not~null` as the text "not~null". Before this rule the value was shown as `NOT ~ NULL`. The same holds for the word
   * before a point where reading stops: `true` of `trueé` (any client character set) or of `true[x` (swe7) is part of a longer word.
   * Synthetic inputs only. The server reading comes from the servers' published source; it was not run on a live server for this test.
   */
  const MARK = 'zqmark';
  const BACKSLASH = String.fromCharCode(92);
  // Letters on swe7 that this code reads as operators. "[" ends reading, and is tested with the other cuts.
  const SWE7 = [BACKSLASH, ']', '^', '{', '}', '~'];
  // Words a SET value could keep before this rule: MYSQL_EXPRESSION_WORDS, MYSQL_VALUE_CONSTANTS and closed-set words, with ODBC words and the marker.
  const VOCABULARY = [
    ...'and or not xor is null true false like between in case when then else end div mod collate binary interval regexp rlike distinct'.split(' '),
    ...'default current_timestamp current_date current_time on off disabled row statement mixed system innodb utf8mb4 latin1 swe7 utf8mb4_bin d t ts fn oj'.split(' '),
    MARK,
  ];
  // One SET statement each; V is the value. Every form the SET rules have a branch for.
  const TEMPLATES = [
    'SET GLOBAL init_connect = V',
    'SET @@global.init_connect = V',
    'SET SESSION sql_mode = V',
    'SET GLOBAL ft_boolean_syntax = V',
    'SET STATEMENT max_statement_time = V FOR SELECT a FROM t',
    'SET GLOBAL init_connect = (V)',
    'SET GLOBAL init_connect = -V',
    'SET autocommit = V',
    'SET time_zone = V',
    'SET collation_connection = V',
    'SET PASSWORD = V',
    'SET PASSWORD FOR u = V',
    'SET a = b, GLOBAL init_connect = V',
    'SET @x = V',
    'SET NAMES V',
    'SET NAMES utf8mb4 COLLATE V',
    'SET CHARACTER SET V',
    'SET TRANSACTION ISOLATION LEVEL V',
    'SET ROLE V',
    'SET V = 1',
  ];

  const my = (sql: string) => normalizeSql(sql, { dialect: 'mysql' });

  function* swe7Values(): Generator<string> {
    for (const c of SWE7) {
      for (const a of VOCABULARY) {
        yield `${a}${c}`;
        yield `${c}${a}`;
        for (const b of VOCABULARY) yield `${a}${c}${b}`;
      }
    }
  }

  describe('R-1: a SET statement holding a letter of swe7 keeps only its SET', () => {
    it('the cases of the 2026-12-09 probe', () => {
      const cases = [
        'SET GLOBAL init_connect = not~null',
        'SET GLOBAL init_connect = true^false',
        'SET GLOBAL general_log_file = binary~case',
        'SET SESSION sql_mode = when]end',
        `SET GLOBAL init_connect = ${MARK}~and~${MARK}`,
        `SET GLOBAL init_connect = ${MARK}^${MARK}`,
        'SET GLOBAL init_connect = {fn}',
        `SET GLOBAL init_connect = true${BACKSLASH}false`,
      ];
      for (const sql of cases) assert.equal(my(sql).sql, 'SET ?', sql);
    });

    it('every template, every swe7 letter, every word a value kept: nothing after SET', () => {
      let n = 0;
      for (const template of TEMPLATES) {
        for (const value of swe7Values()) {
          const sql = template.replace('V', value);
          const r = my(sql);
          // A form the policy does not keep may be withheld instead; then nothing of it is shown either.
          assert.ok(r.sql === 'SET ?' || r.sql === 'SET /* statement withheld: not a recognized form */', `${sql} -> ${r.sql}`);
          n++;
        }
      }
      assert.ok(n > 100_000, `${n} inputs`);
    });

    it('a first word, a name or a FOR that is part of a longer word on swe7', () => {
      const cases = [
        `SET role~x = ${MARK}`,
        `SET global~x = ${MARK}`,
        `SET names~x = ${MARK}`,
        `SET password~x = ${MARK}`,
        `SET transaction~x = ${MARK}`,
        `SET ROLE r~${MARK}`,
        `SET STATEMENT max_statement_time = 1~for~select~${MARK} FOR SELECT 1`,
        `SET STATEMENT sql_mode = x FOR~${MARK} FOR SELECT 1`,
      ];
      for (const sql of cases) {
        const r = my(sql).sql;
        assert.ok(r === 'SET ?' || r === 'SET /* statement withheld: not a recognized form */', `${sql} -> ${r}`);
      }
    });

    it('other statements of a batch keep their reading', () => {
      assert.equal(my('SET GLOBAL init_connect = \'a\'; SET GLOBAL init_connect = true^false').sql, 'SET GLOBAL init_connect = ?; SET ?');
      assert.equal(my('SELECT a FROM t WHERE b = c ^ 2; SET @x = 1').sql, 'SELECT a FROM t WHERE b = c ^ ?; SET @x = ?');
    });
  });

  describe('R-1: a SET statement in which reading stopped keeps only its SET', () => {
    it('the word before the first non-ASCII character, "[", a control character or the length limit', () => {
      const cases: Array<[string, string]> = [
        ['SET GLOBAL init_connect = trueé', 'SET ? /* rest redacted: encoding not verified */'],
        ['SET GLOBAL init_connect = true x', 'SET ? /* rest redacted: encoding not verified */'],
        ['SET GLOBAL init_connect = not nullé', 'SET ? /* rest redacted: encoding not verified */'],
        ['SET GLOBAL init_connect = true[x', 'SET ? /* rest redacted: ambiguous quoting */'],
        ['SET GLOBAL init_connect = (true)[x', 'SET ? /* rest redacted: ambiguous quoting */'],
        ['SET autocommit = on[x', 'SET ? /* rest redacted: ambiguous quoting */'],
        ['SET NAMES utf8mb4[x', 'SET ? /* rest redacted: ambiguous quoting */'],
        ['SET GLOBAL init_connect = true\u0001x', 'SET ? /* rest redacted: ambiguous quoting */'],
        ['SET GLOBAL init_connect = true\u007fx', 'SET ? /* rest redacted: ambiguous quoting */'],
      ];
      for (const [sql, expected] of cases) assert.equal(my(sql).sql, expected, sql);
      for (const word of VOCABULARY) {
        for (const tail of ['é', '[x', ' x']) {
          const sql = `SET GLOBAL init_connect = ${word}${tail}`;
          assert.match(my(sql).sql, /^SET \? \/\* rest redacted: (encoding not verified|ambiguous quoting) \*\/$/, sql);
        }
      }
      const long = `SET GLOBAL init_connect = true${'x'.repeat(100)}`;
      assert.equal(normalizeSql(long, { dialect: 'mysql', maxInputLength: 30 }).sql, 'SET ? /* truncated */');
    });

    it('only the statement reading stopped in', () => {
      assert.equal(my('SET GLOBAL init_connect = true; SELECT a FROM t WHERE b = cé').sql, 'SET GLOBAL init_connect = ?; SELECT a FROM t WHERE b = c /* rest redacted: encoding not verified */');
      assert.equal(my('SET GLOBAL init_connect = true;é').sql, 'SET GLOBAL init_connect = ? /* rest redacted: encoding not verified */');
    });
  });

  describe('R-1: what does not change', () => {
    it('SET statements with none of these characters, read to their end', () => {
      const cases: Array<[string, string]> = [
        [`SET GLOBAL init_connect = ${MARK}`, 'SET GLOBAL init_connect = ?'],
        ['SET autocommit = on', 'SET autocommit = ON'],
        ['SET NAMES utf8mb4 COLLATE utf8mb4_bin', 'SET NAMES utf8mb4 COLLATE utf8mb4_bin'],
        ['SET @x = @y + 1', 'SET @x = @y + ?'],
        ['SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED', 'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED'],
        ['SET STATEMENT max_statement_time = 1 FOR SELECT a FROM t WHERE b = 2', 'SET STATEMENT max_statement_time = ? FOR SELECT a FROM t WHERE b = ?'],
      ];
      for (const [sql, expected] of cases) assert.equal(my(sql).sql, expected, sql);
    });

    it('these characters outside SET statements: operators, or parts of names on swe7', () => {
      const cases: Array<[string, string]> = [
        ['SELECT a ^ b FROM t', 'SELECT a ^ b FROM t'],
        ['SELECT ~a FROM t', 'SELECT ~ a FROM t'],
        ['UPDATE t SET a = b ^ 1 WHERE c = 2', 'UPDATE t SET a = b ^ ? WHERE c = ?'],
        ['INSERT INTO t SET a = b ~ 1', 'INSERT INTO t SET a = b ~ ?'],
        ['SELECT {fn now()}', 'SELECT { fn now() }'],
        ['SELECT a FROM t WHERE b = c[x', 'SELECT a FROM t WHERE b = c /* rest redacted: ambiguous quoting */'],
      ];
      for (const [sql, expected] of cases) assert.equal(my(sql).sql, expected, sql);
    });

    it('stays linear in a chain of SET STATEMENT with a letter at the end', () => {
      const chain = (n: number) => `${'SET STATEMENT a = 1 FOR '.repeat(n)}SET @x = 1 ~ 2`;
      assertTimeInProportion((sql) => normalizeSql(sql, { dialect: 'mysql', maxInputLength: 1_000_000 }), chain(2_000), chain(8_000), 'SET STATEMENT chain');
    });
  });
}

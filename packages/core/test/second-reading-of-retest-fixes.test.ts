import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertKeptOrWithheld, STATEMENT_WITHHELD } from './helpers';
import { normalizeSql } from '@sqlorbit/core';
import { allOutputsOf } from './helpers';

/**
 * A second reader of the fixes for the retest of an earlier development commit found these in a later one. Each was accepted by a live server, and each value but
 * the rejected forms marked below was stored. Live probe: an internal verification script, not published.
 */
const M = 'ZQSECONDMARKZQ';
const pg = (sql: string) => normalizeSql(sql, { dialect: 'postgres' }).sql;
const my = (sql: string) => normalizeSql(sql, { dialect: 'mysql' }).sql;
const IC = 'init_connect';

describe('MariaDB and MySQL: a comment the server may skip, next to the word that opens a clause', () => {
  const H = '/*!999999 x */';

  it('does not make a statement look like one with a SET clause', () => {
    for (const sql of [
      `CREATE OR ${H} REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`,
      `ALTER ${H} EVENT e DO SET GLOBAL ${IC} = ${M}`,
      `ALTER /*M!999999 x */ EVENT e DO SET GLOBAL ${IC} = ${M}`,
      `ALTER ${H} DEFINER = CURRENT_USER EVENT e DO SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t BEFORE ${H} UPDATE ${H} ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t BEFORE ${H} UPDATE ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t BEFORE ${H} INSERT ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t BEFORE UPDATE ${H} ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
    ]) {
      const out = my(sql);
      assert.ok(!out.includes(M), `${sql} -> ${out}`);
    }
  });

  it('holds wherever such a comment stands, whatever it holds', () => {
    // Fixes the invariant, not the examples: read or skipped, the comment cannot bring a value back.
    const statements = [
      `CREATE OR REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`,
      `CREATE PROCEDURE p() BEGIN DECLARE EXIT HANDLER FOR 1062 SET GLOBAL ${IC} = ${M}; END`,
      `CREATE PROCEDURE rt.load() SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t BEFORE UPDATE ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t AFTER DELETE ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW FOLLOWS y SET GLOBAL ${IC} = ${M}`,
      `CREATE EVENT e ON SCHEDULE EVERY 1 DAY ON COMPLETION PRESERVE DO SET GLOBAL ${IC} = ${M}`,
      `ALTER EVENT e DO SET GLOBAL ${IC} = ${M}`,
      `ALTER DEFINER = CURRENT_USER EVENT e DO SET GLOBAL ${IC} = ${M}`,
      `BEGIN NOT ATOMIC DECLARE EXIT HANDLER FOR SQLSTATE '23000' SET GLOBAL ${IC} = ${M}; SELECT 1; END`,
      `SET STATEMENT sql_notes = 1 FOR CREATE OR REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`,
      `SET GLOBAL ${IC} = ${M}`,
    ];
    const bodies = ['x', ';', '(', ')', '.', ',', '=', 'SET', 'FOR', 'ROLE', 'SELECT', 'UPDATE t', 'REPLACE', 'EVENT', 'ON', 'OR', 'HANDLER', 'CHARACTER', 'INSERT INTO t'];
    let tried = 0;
    for (const statement of statements) {
      const words = statement.split(' ');
      for (let gap = 0; gap <= words.length; gap++) for (const body of bodies) for (const open of ['/*!999999', '/*M!999999']) {
        const sql = [...words.slice(0, gap), `${open} ${body} */`, ...words.slice(gap)].join(' ');
        const out = my(sql);
        tried++;
        assert.ok(!out.includes(M), `${sql} -> ${out}`);
      }
    }
    assert.ok(tried > 5000, `tried ${tried}`);
  });

  it('holds with two comments the server may treat differently', () => {
    // One read and the other skipped gives a reading that neither "all read" nor "all skipped" shows: CREATE /*!OR*/ /*!999999 x*/ REPLACE.
    const X = '/*!999999 x */';
    for (const sql of [
      `CREATE /*!OR*/ ${X} REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`,
      `CREATE ${X} /*!OR*/ REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`,
      `/*!CREATE OR*/ ${X} REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`,
      `CREATE OR ${X} ${X} REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t /*!BEFORE*/ ${X} UPDATE ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t ${X} /*!BEFORE*/ UPDATE ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t BEFORE UPDATE ${X} /*!ON x*/ FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `ALTER /*!EVENT*/ ${X} e DO SET GLOBAL ${IC} = ${M}`,
      `ALTER ${X} /*!EVENT*/ e DO SET GLOBAL ${IC} = ${M}`,
      `ALTER ${X} /*!DEFINER = CURRENT_USER*/ ${X} EVENT e DO SET GLOBAL ${IC} = ${M}`,
    ]) {
      const out = my(sql);
      assert.ok(!out.includes(M), `${sql} -> ${out}`);
    }
    const statements = [
      `CREATE OR REPLACE PROCEDURE p() SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t BEFORE UPDATE ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `ALTER EVENT e DO SET GLOBAL ${IC} = ${M}`,
      `ALTER DEFINER = CURRENT_USER EVENT e DO SET GLOBAL ${IC} = ${M}`,
      `CREATE PROCEDURE rt.load() SET GLOBAL ${IC} = ${M}`,
    ];
    const bodies = ['x', 'OR', 'BEFORE', 'EVENT', 'DEFINER', 'ON', 'REPLACE', 'UPDATE', 'ALTER', '.', ';'];
    let tried = 0;
    for (const statement of statements) {
      const words = statement.split(' ');
      for (let gap = 0; gap <= words.length; gap++) for (const distance of [0, 1]) for (const one of bodies) for (const two of bodies) {
        const parts = [...words];
        parts.splice(Math.min(gap + distance, parts.length), 0, `/*!999999 ${two} */`);
        parts.splice(gap, 0, `/*!${one} */`);
        const sql = parts.join(' ');
        const out = my(sql);
        tried++;
        assert.ok(!out.includes(M), `${sql} -> ${out}`);
      }
    }
    assert.ok(tried > 10000, `tried ${tried}`);
  });

  it('costs a name at most: without such a comment a clause is still a clause', () => {
    for (const [sql, expected] of [
      ['UPDATE t SET a = b', 'UPDATE t SET a = b'],
      ['INSERT INTO t SET a = b', 'INSERT INTO t SET a = b'],
      ['ALTER TABLE t ALTER c SET DEFAULT 1', 'ALTER TABLE t ALTER c SET DEFAULT ?'],
      ['SELECT 1; UPDATE t SET a = b', 'SELECT ?; UPDATE t SET a = b'],
    ] as const) assert.equal(my(sql), expected);
    // Ordinary words in such a comment change nothing about the clause. Words that could mean something else do, with a column's name the cost.
    assert.equal(my(`UPDATE ${H} t SET a = b`), STATEMENT_WITHHELD);
    assert.equal(my('UPDATE /*!LOW_PRIORITY*/ t SET a = b'), 'UPDATE t SET a = b');
    assert.equal(my('INSERT /*!IGNORE*/ INTO t SET a = b'), 'INSERT INTO t SET a = b');
    assert.equal(my('UPDATE /*!999999 ON */ t SET a = b'), STATEMENT_WITHHELD);
  });
});

describe('PostgreSQL: arguments of a trigger function', () => {
  it('are text to the server, so a word or quoted token is a value', () => {
    for (const v of [M, `"${M}"`]) for (const [sql, expected] of [
      [`CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f(${v})`, 'CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f(?)'],
      [`CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE PROCEDURE f(${v})`, 'CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE PROCEDURE f(?)'],
      [`CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION s.f(1, 'a', ${v}, b)`, 'CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION s.f(?, ?, ?, ?)'],
      [`CREATE OR REPLACE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f(${v})`, 'CREATE OR REPLACE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f(?)'],
      [`CREATE CONSTRAINT TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f(${v})`, 'CREATE CONSTRAINT TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f(?)'],
      [`create trigger t after insert on x for each row execute function f(${v})`, 'create trigger t after insert on x for each row execute function f(?)'],
    ] as const) {
      const out = pg(sql);
      assert.ok(!out.includes(M), sql);
      if (out !== expected) assertKeptOrWithheld(out, expected, sql);
    }
  });

  it('leaves the rest of the trigger, and everything that is not a trigger', () => {
    for (const sql of [
      'CREATE TRIGGER t AFTER UPDATE OF a, b ON x FOR EACH ROW WHEN (OLD.a IS DISTINCT FROM NEW.a) EXECUTE FUNCTION s.f()',
      'CREATE TRIGGER t BEFORE INSERT ON x REFERENCING NEW TABLE AS n FOR EACH STATEMENT EXECUTE FUNCTION f()',
      'CREATE EVENT TRIGGER e ON ddl_command_start EXECUTE FUNCTION f()',
      'SELECT f(a, b) FROM t',
      'EXECUTE f(a, b)',
    ]) assertKeptOrWithheld(pg(sql), sql, sql);
  });

  it('applies to the postgres dialect only', () => {
    assert.equal(normalizeSql('CREATE TRIGGER t AFTER INSERT ON x EXECUTE FUNCTION f(word)', { dialect: 'generic' }).sql, '/* statement withheld: unsupported engine */');
  });
});

describe('PostgreSQL: a definition value is everything up to its "," or ")"', () => {
  const aggregate = (v: string) => `CREATE AGGREGATE a (text) (sfunc = f, stype = text, initcond = ${v}, sortop = <)`;
  it('because the server stores a type name, array or operator as text', () => {
    for (const [v, shown] of [
      [`s.${M}`, '?.?'], [`${M}.third`, '?.?'], [`s.${M}.third`, '?.?.?'], [`"s"."${M}"`, '?.?'], [`SETOF ${M}`, '? ?'], [`${M}[]`, '? ? ?'], [`${M}(1)`, '? (?)'], [`${M} ARRAY[3]`, '? ? ? ? ?'], [`OPERATOR(${M}.+)`, '? (?.?)'], ['+', '?'],
    ] as const) assertKeptOrWithheld(pg(aggregate(v)), aggregate(shown), aggregate(v));
  });

  it('for every option holding text', () => {
    for (const sql of [
      `CREATE COLLATION c (locale = und, provider = icu, version = a."${M}")`,
      `CREATE TYPE t (INPUT = a, OUTPUT = b, DEFAULT = s.${M})`,
      `CREATE TEXT SEARCH DICTIONARY d (template = simple, accept = s.${M})`,
      `ALTER TEXT SEARCH DICTIONARY d (accept = SETOF ${M})`,
      `CREATE SUBSCRIPTION s CONNECTION 'x' PUBLICATION p WITH (slot_name = a.${M}, connect = false)`,
    ]) {
      const out = pg(sql);
      assert.ok(!out.includes(M), `${sql} -> ${out}`);
    }
  });

  it("a base type's DELIMITER and CATEGORY hold text too", () => {
    for (const v of [M, `"${M}"`]) {
      assert.equal(pg(`CREATE TYPE t (INPUT = a, OUTPUT = b, DELIMITER = ${v}, CATEGORY = ${v})`), `CREATE TYPE ${STATEMENT_WITHHELD}`);
    }
  });

  it('leaves what comes after, and names that are not values', () => {
    assert.equal(pg('CREATE TEXT SEARCH DICTIONARY d (template = s.simple, accept = a, b = c)'), `CREATE TEXT SEARCH OBJECT ${STATEMENT_WITHHELD}`);
    assert.equal(pg('CREATE AGGREGATE a (text) (initcond = a.b, sfunc = s.f, stype = text)'), `CREATE AGGREGATE ${STATEMENT_WITHHELD}`);
    assert.equal(pg('CREATE TYPE t (INPUT = a, OUTPUT = b, DEFAULT = DEFAULT, LIKE = s.u)'), `CREATE TYPE ${STATEMENT_WITHHELD}`);
    assert.equal(pg('CREATE TYPE t AS (category int, delimiter text)'), `CREATE TYPE ${STATEMENT_WITHHELD}`);
  });

  it("COPY's AS is syntax: its value comes after it", () => {
    assert.equal(pg("COPY t TO STDOUT WITH CSV HEADER NULL AS '' DELIMITER AS ','"), 'COPY t TO STDOUT ?');
    // The server rejects this one; it costs nothing to keep the word out.
    assert.equal(pg(`COPY t TO STDOUT NULL AS ${M}`), 'COPY t TO STDOUT ?');
  });

  it('keeps every value out of every output', async () => {
    const out = await allOutputsOf('postgres', [
      `CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW EXECUTE FUNCTION f(${M})`,
      `CREATE AGGREGATE a (text) (sfunc = f, stype = text, initcond = SETOF ${M})`,
      `CREATE AGGREGATE b (text) (sfunc = f, stype = text, initcond = s.${M})`,
      `CREATE TYPE t (INPUT = a, OUTPUT = b, DELIMITER = ${M})`,
    ]);
    assert.ok(!out.includes(M));
    assert.ok(out.includes('CREATE TRIGGER'), 'the check looks at real output');
    const my2 = await allOutputsOf('mariadb', [`ALTER /*!999999 x */ EVENT e DO SET GLOBAL ${IC} = ${M}`]);
    assert.ok(!my2.includes(M));
    assert.ok(my2.includes('ALTER EVENT'), 'the check looks at real output');
  });

  it('stays linear on a long value', () => {
    const time = (sql: string) => { const t = process.hrtime.bigint(); pg(sql); return Number(process.hrtime.bigint() - t) / 1e6; };
    const slowest = Math.max(
      time(`CREATE AGGREGATE a (initcond = ${'a.'.repeat(25000)}b)`),
      time(`CREATE AGGREGATE a (${'initcond = a, '.repeat(3500)}b = c)`),
      time(`CREATE TRIGGER t AFTER INSERT ON x EXECUTE FUNCTION f(${'a, '.repeat(16000)}b)`),
      time(`${'CREATE TRIGGER t EXECUTE FUNCTION f(a); '.repeat(1200)}`),
    );
    assert.ok(slowest < 300, `slowest ${slowest} ms`);
  });
});

/**
 * A third reader, against a later development commit. Live probe: an internal verification script, not published. Forms marked rejected fail on the server,
 * and stay out all the same, since a rejected statement can be reported.
 */
describe('MariaDB and MySQL: a SET statement with an executable comment after its SET', () => {
  const DM = 'default_master_connection';
  it('keeps nothing after the SET: the comment can change what any word there is', () => {
    for (const sql of [
      `SET GLOBAL ${IC} = /*!999999 , */ ${M} /*!999999 = */`,
      `SET GLOBAL ${IC} = /*M!999999 , */ ${M} /*M!999999 = */`,
      `SET GLOBAL ${IC} = /*!999999 , */ ${M} /*!999999 := */`,
      `SET GLOBAL ${IC} = /*!999999 , */ ${M} /*!999999 = 1 */`,
      `SET @@global.${IC} = /*!999999 , */ ${M} /*!999999 = */`,
      `CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO SET GLOBAL ${IC} = /*!999999 , */ ${M} /*!999999 = */`,
      `CREATE PROCEDURE p() BEGIN DECLARE EXIT HANDLER FOR 1062 SET GLOBAL ${IC} = /*!999999 , */ ${M} /*!999999 = */; END`,
      `UPDATE t SET a = 1; SET GLOBAL ${IC} = /*!999999 , */ ${M} /*!999999 = */`,
      `SET STATEMENT /*!999999 = */ ${DM} = ${M} FOR SELECT 1`,
      `SET STATEMENT /*!999999 := */ ${DM} = ${M} FOR SELECT 1`,
      `SET STATEMENT ${DM} = /*!999999 , */ ${M} /*!999999 = */ FOR SELECT 1`,
      `SET PASSWORD = /*!999999 , */ ${M} /*!999999 = */`,
    ]) {
      const out = my(sql);
      assert.ok(!out.includes(M), `${sql} -> ${out}`);
    }
    assert.equal(my(`SET GLOBAL ${IC} = /*!999999 , */ ${M} /*!999999 = */`), `SET ${STATEMENT_WITHHELD}`);
  });

  it('holds for any two comments around any word of the statement', () => {
    const statements = [
      `SET GLOBAL ${IC} = ${M}`,
      `SET @@global.${IC} = ${M}`,
      `SET ${IC} := ${M}`,
      `SET a = 1, ${IC} = ${M}, b = 2`,
      `SET STATEMENT ${DM} = ${M} FOR SELECT 1`,
      `SET PASSWORD = ${M}`,
      `SET PASSWORD FOR u = ${M}`,
      `CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO SET GLOBAL ${IC} = ${M}`,
    ];
    const bodies = ['x', ',', '=', ':=', ';', '(', ')', '.', 'ROLE', 'NAMES', 'PASSWORD', 'STATEMENT', 'TRANSACTION', 'FOR', 'SELECT', 'a = 1'];
    let tried = 0;
    for (const statement of statements) {
      const words = statement.split(' ');
      for (let gap = 0; gap <= words.length; gap++) for (let second = gap; second <= words.length; second++) for (const one of bodies) for (const two of bodies) {
        const parts = [...words];
        parts.splice(second, 0, `/*!999999 ${two} */`);
        parts.splice(gap, 0, `/*M!999999 ${one} */`);
        const sql = parts.join(' ');
        const out = my(sql);
        tried++;
        assert.ok(!out.includes(M), `${sql} -> ${out}`);
      }
    }
    assert.ok(tried > 50000, `tried ${tried}`);
  });

  it('withholds a SET statement when a comment stands before it: the head may be in the comment', () => {
    assert.equal(my(`/*!999999 x */ SET GLOBAL ${IC} = ${M}`), `SET ${STATEMENT_WITHHELD}`);
    assert.equal(my('/*!999999 x */ SET autocommit = ON'), `SET ${STATEMENT_WITHHELD}`);
    assert.equal(my(`/*!SET*/ GLOBAL ${IC} = ${M}`), STATEMENT_WITHHELD);
  });

  it('SIGNAL used as a name opens nothing (rejected by both servers)', () => {
    for (const sql of [
      `CREATE PROCEDURE p() BEGIN DECLARE signal CONDITION FOR SQLSTATE '45000'; DECLARE CONTINUE HANDLER /*!999999 x */ FOR signal SET GLOBAL ${IC} = ${M}; END`,
      `CREATE PROCEDURE p() BEGIN DECLARE signal CONDITION FOR SQLSTATE '45000'; DECLARE CONTINUE HANDLER FOR signal /*!999999 SQLSTATE */ SET GLOBAL ${IC} = ${M}; END`,
      `CREATE TRIGGER IF NOT EXISTS signal BEFORE INSERT ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
      `CREATE TRIGGER IF NOT EXISTS resignal BEFORE INSERT ON x FOR EACH ROW SET GLOBAL ${IC} = ${M}`,
    ]) {
      const out = my(sql);
      assert.ok(!out.includes(M), `${sql} -> ${out}`);
    }
  });

  it('SIGNAL as a statement keeps its clause', () => {
    assert.equal(my('SIGNAL SQLSTATE ? SET MESSAGE_TEXT = v'), `SIGNAL ${STATEMENT_WITHHELD}`);
    assert.equal(my('SIGNAL c SET MESSAGE_TEXT = v'), `SIGNAL ${STATEMENT_WITHHELD}`);
  });
});

describe('PostgreSQL: the rest of what the third reader found', () => {
  it('a trigger inside CREATE SCHEMA', () => {
    for (const v of [M, `"${M}"`]) {
      const sql = `CREATE SCHEMA s CREATE TABLE u (a int) CREATE TRIGGER t AFTER INSERT ON u FOR EACH ROW EXECUTE FUNCTION f(${v}) CREATE TRIGGER r AFTER INSERT ON u FOR EACH ROW EXECUTE PROCEDURE g(1, ${v})`;
      assert.equal(pg(sql), 'CREATE SCHEMA s ?');
    }
    assert.equal(pg('CREATE SCHEMA s AUTHORIZATION u'), 'CREATE SCHEMA s ?');
  });

  it('an option name in double quotes, however it is spelled', () => {
    for (const sql of [
      `CREATE AGGREGATE a (text) (sfunc = f, stype = text, "initcond" = ${M})`,
      `CREATE AGGREGATE a (text) (sfunc = f, stype = text, U&"initcond" = ${M})`,
      `CREATE AGGREGATE a (text) (sfunc = f, stype = text, U&"init\\0063ond" = ${M})`,
      `CREATE TYPE t (INPUT = a, OUTPUT = b, "default" = ${M})`,
      `CREATE TYPE t (INPUT = a, OUTPUT = b, "delimiter" = ${M})`,
      `CREATE TYPE t (INPUT = a, OUTPUT = b, "category" = s.${M})`,
      `CREATE COLLATION c ("locale" = und, provider = icu, "version" = ${M})`,
      `CREATE COLLATION c (locale = und, provider = icu, "rules" = ${M})`,
      `CREATE DATABASE d "icu_rules" = ${M}`,
      `CREATE DATABASE d "icu_rules" ${M}`,
      `CREATE DATABASE d U&"icu\\005Frules" ${M}`,
      `CREATE SUBSCRIPTION s CONNECTION 'x' PUBLICATION p WITH (connect = false, "slot_name" = ${M})`,
      `ALTER SUBSCRIPTION s SET ("slot_name" = ${M})`,
      `COPY t TO STDOUT ("null" ${M})`,
      `COPY t TO STDOUT (FORMAT csv, "null" ${M})`,
      `COPY t TO STDOUT (U&"n\\0075ll" ${M})`,
    ]) {
      const out = pg(sql);
      assert.ok(!out.includes(M), `${sql} -> ${out}`);
    }
  });

  it("COPY's parenthesized value", () => {
    assert.equal(pg(`COPY t TO STDOUT (NULL (${M}))`), 'COPY t TO STDOUT ?');
    assert.equal(pg(`COPY t TO STDOUT (NULL (s, "${M}"))`), 'COPY t TO STDOUT ?');
    assert.equal(pg('COPY t TO STDOUT (FORMAT csv, FORCE_QUOTE (a, b))'), 'COPY t TO STDOUT ?');
  });

  it("stops at COPY's WHERE, whose words are not option values", () => {
    assert.equal(pg('COPY t FROM STDIN WHERE a IS NULL AND b > 1'), 'COPY t FROM STDIN ?');
    assert.equal(pg('COPY t FROM STDIN (FORMAT csv) WHERE quote = escape OR a IS NULL'), 'COPY t FROM STDIN ?');
    assert.equal(pg(`COPY t FROM STDIN (NULL ${M}) WHERE a IS NULL AND b > 1`), 'COPY t FROM STDIN ?');
  });

  it('keeps these values out of every output', async () => {
    const out = await allOutputsOf('postgres', [
      `CREATE SCHEMA s CREATE TRIGGER t AFTER INSERT ON u FOR EACH ROW EXECUTE FUNCTION f(${M})`,
      `CREATE AGGREGATE a (text) (sfunc = f, stype = text, "initcond" = ${M})`,
      `COPY t TO STDOUT (NULL (${M}))`,
    ]);
    assert.ok(!out.includes(M));
    assert.ok(out.includes('CREATE SCHEMA'), 'the check looks at real output');
    const my3 = await allOutputsOf('mariadb', [`SET GLOBAL ${IC} = /*!999999 , */ ${M} /*!999999 = */`, `SET STATEMENT /*!999999 = */ a = ${M} FOR SELECT 1`]);
    assert.ok(!my3.includes(M));
    assert.ok(my3.includes('SET'), 'the check looks at real output');
  });
});

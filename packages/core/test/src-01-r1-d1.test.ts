import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeSql, type NormalizeOptions } from '../src/sql/normalize';
import { hashParameters } from '../src/params';
import { allOutputsOf, assertKeptOrWithheld, makeLens, silentLogger } from './helpers';
import { SQLOrbit, type RequestContext } from '@sqlorbit/core';

/** Findings R-1 to R-5 and D-1 to D-4 of the verification of an earlier development commit. Live counterparts are in tests/integration/encoding-live.test.ts. */

const C = 'zq7canary';
const my = (sql: string, o: NormalizeOptions = {}) => normalizeSql(sql, { dialect: 'mysql', ...o });
const pg = (sql: string) => normalizeSql(sql, { dialect: 'postgres' });
const lite = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' });
const noCanary = (sql: string, out: string) => assert.ok(!out.toLowerCase().includes(C), `${JSON.stringify(sql)} kept it: ${out}`);
const NOTE = '/* rest redacted: encoding not verified */';
const NBSP = '\u00a0';

describe('R-1: the client character set of a MariaDB or MySQL connection is not assumed', () => {
  // A wide sample: what a character means depends on the connection, so none may matter.
  const HOSTILE: string[] = [NBSP, '\u00ad', '\u00e9', '\u00ff', '\u0085', '\u2028', '\u3000', '\u6f22', '\u8868', '\u904b', '\ufeff', '\u{1f600}'];
  for (let cp = 0x100; cp < 0x180; cp += 1) HOSTILE.push(String.fromCodePoint(cp));
  for (let cp = 0x2000; cp < 0x2010; cp += 1) HOSTILE.push(String.fromCodePoint(cp));

  it('reads nothing after the first non-ASCII character, in any position', () => {
    for (const ch of HOSTILE) {
      for (const sql of [
        `SELECT 1 --${ch}the api key is ${C}\n AS a`,
        `SELECT 1 --${ch}'\n, '${C}' AS v`,
        `SELECT 1 --${ch}don't\nWHERE a = '${C}' AND b = '${C}'`,
        `SELECT ${ch}${C}${ch} AS v`,
        `SELECT a${ch} ${C} ${ch}b AS v`,
        `SELECT '${ch}\\\\' ${C} '`,
        `SELECT "${ch}\\\\" ${C} "`,
        `SELECT \`${ch}\` 'a\`, '${C}' AS v -- '`,
        `SELECT 1 /*${ch}*/ ${C}`,
        `SELECT 1 #${ch}\n ${C}`,
        `${ch}${C}`,
        `SET @a = 1; SELECT ${ch} ${C}`,
        `SELECT 1 /*!${ch} */ ${C}`,
      ]) {
        const n = my(sql);
        noCanary(sql, n.sql);
        assert.equal(n.classification, 'withheld', sql);
        assert.equal(n.encodingUnverified, true, sql);
        assert.ok(n.sql.endsWith(NOTE) || n.sql.includes('statement withheld'), `${JSON.stringify(sql)}: ${n.sql}`);
      }
    }
  });

  it('keeps what stands before it, which every client character set reads alike', () => {
    assert.equal(my(`SELECT a FROM t WHERE b = 1 AND c = 'caf\u00e9 ${C}' AND d = 2`).sql, `SELECT a FROM t WHERE b = ? AND c = ? ${NOTE}`);
    assert.equal(my(`SELECT 1 --${NBSP}${C}`).sql, `SELECT ? ${NOTE}`);
    assert.equal(my(`\u00e9${C}`).sql, NOTE);
    assert.equal(my(`SELECT 1; SELECT 2 FROM \u00e9${C}`).sql, `SELECT ?; SELECT ? FROM ${NOTE}`);
  });

  it('a form cut by it is no listed form', () => {
    assert.equal(my(`CREATE TABLE t (a VARCHAR(9) COMMENT '\u00e9 ${C}') ENGINE = InnoDB`).sql, 'CREATE TABLE /* statement withheld: not a recognized form */');
    // A form complete up to there keeps that much, and the rest is the marker.
    assert.equal(my(`CREATE TABLE t (a INT) COMMENT '\u00e9 ${C}' ENGINE = ${C}`).sql, `CREATE TABLE t (a INT) COMMENT ? ${NOTE}`);
  });

  it('a statement in ASCII loses nothing, on any connection', () => {
    for (const [sql, out] of [
      ['SELECT a FROM t WHERE b = 1', 'SELECT a FROM t WHERE b = ?'],
      [`SELECT 1 -- ${C}\n, 2`, 'SELECT ?, ?'],
      ["INSERT INTO t (a) VALUES ('x')", 'INSERT INTO t (a) VALUES (?)'],
      ['SET NAMES latin1', 'SET NAMES latin1'],
    ] as Array<[string, string]>) {
      const n = my(sql);
      assert.equal(n.sql, out);
      assert.equal(n.classification, 'recognized');
      assert.equal(n.encodingUnverified, false);
      assert.equal(n.patternsReadable, true);
    }
  });

  it('UTF-8 cannot be established: a non-ASCII statement is cut, however the options are spelled (K-1)', () => {
    const n = my(`SELECT \u00e9 FROM t WHERE a = 'caf\u00e9 ${C}' AND b = 2`, { clientEncoding: 'utf8' } as NormalizeOptions);
    assert.equal(n.sql, `SELECT ${NOTE}`);
    assert.equal(n.encodingUnverified, true);
    noCanary('cast option', n.sql);
  });

  it('nothing else is an encoding of its own: PostgreSQL and SQLite are read as they were', () => {
    assert.equal(pg(`SELECT \u00e9 FROM t WHERE a = '\u00e9 ${C}'`).sql, 'SELECT \u00e9 FROM t WHERE a = ?');
    assert.equal(lite(`SELECT \u00e9 FROM t WHERE a = '\u00e9 ${C}'`).sql, 'SELECT \u00e9 FROM t WHERE a = ?');
    assert.equal(pg(`SELECT 1 --${NBSP}${C}\n`).encodingUnverified, false);
  });

  it('the input limit comes first: a character past it is never read', () => {
    const n = my(`SELECT a FROM t WHERE b = 1 ${'-- x\n'.repeat(5)}\u00e9`, { maxInputLength: 20 });
    assert.equal(n.encodingUnverified, false);
    assert.equal(n.inputTruncated, true);
  });

  // The UTF-8 declaration, its withdrawal on SET NAMES and the option's checks were removed with the declaration (SRC-01, K-1): see k1-no-utf8-declaration.test.ts.

  it('counts, timing, slow detection and attribution survive', () => {
    const lens = makeLens({ slowQueryThresholdMs: 100 });
    const ctx = lens.beginRequest('GET', '/r');
    for (let i = 0; i < 3; i++) lens.record({ sql: `SELECT 1 --${NBSP}${C}\n`, durationMs: 150, startedAt: 1, engine: 'mysql', source: 't', context: ctx });
    lens.endRequest(ctx, 200, '/r');
    const row = lens.snapshot().fingerprints[0];
    assert.equal(row?.count, 3);
    assert.equal(row?.slowCount, 3);
    assert.equal(row?.structureWithheld, true);
    assert.equal(row?.textLimit, 'encoding');
    assert.equal(ctx.queryCount, 3);
    assert.equal(ctx.dbTimeMs, 450);
    assert.equal(lens.request(ctx.id)?.queries.length, 3);
    assert.ok(lens.snapshot().warnings.some((w) => w.kind === 'slow-query'));
  });

  it('holds at every output', async () => {
    const out = await allOutputsOf('mysql', [`SELECT 1 --${NBSP}'\n, '${C}' AS v`, `SELECT 1 --${NBSP}the api key is ${C}\n AS a`, `SELECT \u00e9${C}\u00e9 AS v`]);
    noCanary('outputs', out);
  });

  it('a value does not decide a fingerprint', () => {
    const a = my(`SELECT 1 --${NBSP}${C}aaa\n`);
    const b = my(`SELECT 1 --${NBSP}${C}bbb\n`);
    assert.equal(a.fingerprint, b.fingerprint);
  });
});

describe('R-2: under ALTER … SET PostgreSQL stores ROLE and SESSION AUTHORIZATION unchecked', () => {
  for (const [sql, out] of [
    [`ALTER ROLE postgres SET ROLE ${C}`, 'ALTER ROLE postgres SET ROLE ?'],
    [`ALTER ROLE postgres IN DATABASE d SET ROLE ${C}`, 'ALTER ROLE postgres IN DATABASE d SET ROLE ?'],
    [`ALTER DATABASE d SET ROLE ${C}`, 'ALTER DATABASE d SET ROLE ?'],
    [`ALTER USER u SET ROLE ${C}`, 'ALTER USER u SET ROLE ?'],
    [`ALTER ROLE ALL SET ROLE ${C}`, 'ALTER ROLE ALL SET ROLE ?'],
    [`ALTER ROLE CURRENT_USER SET ROLE "${C}"`, 'ALTER ROLE CURRENT_USER SET ROLE ?'],
    [`ALTER ROLE U&"r" UESCAPE '!' SET ROLE ${C}`, 'ALTER ROLE U & "r" UESCAPE ? SET ROLE ?'],
    [`ALTER ROLE r SET SESSION AUTHORIZATION ${C}`, 'ALTER ROLE r SET SESSION AUTHORIZATION ?'],
    [`ALTER DATABASE d SET SESSION AUTHORIZATION "${C} with spaces"`, 'ALTER DATABASE d SET SESSION AUTHORIZATION ?'],
    [`ALTER ROLE r SET role = ${C}`, 'ALTER ROLE r SET role = ?'],
    [`ALTER ROLE r SET role TO ${C}`, 'ALTER ROLE r SET role TO ?'],
    [`ALTER ROLE r SET "role" = ${C}`, 'ALTER ROLE r SET "role" = ?'],
    [`ALTER ROLE r SET session_authorization = ${C}`, 'ALTER ROLE r SET session_authorization = ?'],
    ['ALTER ROLE r SET ROLE NONE', 'ALTER ROLE r SET ROLE ?'],
    ['ALTER ROLE r SET SESSION AUTHORIZATION DEFAULT', 'ALTER ROLE r SET SESSION AUTHORIZATION DEFAULT'],
  ] as Array<[string, string]>) it(sql, () => assert.equal(pg(sql).sql, out));

  it('a top-level SET, which the server checks against real roles, keeps the role', () => {
    assert.equal(pg('SET ROLE r').sql, 'SET ROLE r');
    assert.equal(pg('SET LOCAL ROLE r').sql, 'SET LOCAL ROLE r');
    assert.equal(pg('SET SESSION AUTHORIZATION r').sql, 'SET SESSION AUTHORIZATION r');
  });
});

describe('R-3: IF [NOT] EXISTS keeps only the name, since the engine may not read the rest', () => {
  const MY = [
    [`CREATE TABLE IF NOT EXISTS t (a INT CHECK (${C}))`, 'CREATE TABLE IF NOT EXISTS t ?'],
    [`CREATE TABLE IF NOT EXISTS t (a INT DEFAULT (${C}))`, 'CREATE TABLE IF NOT EXISTS t ?'],
    [`CREATE TABLE IF NOT EXISTS t SELECT ${C}`, 'CREATE TABLE IF NOT EXISTS t ?'],
    [`CREATE TEMPORARY TABLE IF NOT EXISTS db.t LIKE ${C}`, 'CREATE TEMPORARY TABLE IF NOT EXISTS db.t ?'],
    [`CREATE INDEX IF NOT EXISTS i ON ${C} (${C})`, 'CREATE INDEX IF NOT EXISTS i ?'],
    [`ALTER TABLE t ADD COLUMN IF NOT EXISTS a INT CHECK (${C})`, 'ALTER TABLE t ADD COLUMN IF NOT EXISTS a ?'],
    [`ALTER TABLE t ADD IF NOT EXISTS a INT AS (${C})`, 'ALTER TABLE t ADD IF NOT EXISTS a ?'],
    [`ALTER TABLE t ADD INDEX IF NOT EXISTS i (${C})`, 'ALTER TABLE t ADD INDEX IF NOT EXISTS i ?'],
    [`ALTER TABLE t MODIFY COLUMN IF EXISTS a INT CHECK (${C})`, 'ALTER TABLE t MODIFY COLUMN IF EXISTS a ?'],
    [`ALTER TABLE t CHANGE COLUMN IF EXISTS a b INT CHECK (${C})`, 'ALTER TABLE t CHANGE COLUMN IF EXISTS a ?'],
    [`ALTER TABLE IF EXISTS t ADD c INT CHECK (${C})`, 'ALTER TABLE IF EXISTS t ?'],
    [`ALTER TABLE IF EXISTS t ORDER BY ${C}`, 'ALTER TABLE IF EXISTS t ?'],
    [`ALTER TABLE IF EXISTS t RENAME ${C}`, 'ALTER TABLE IF EXISTS t ?'],
    [`ALTER TABLE t DROP COLUMN IF EXISTS a, ADD COLUMN b INT CHECK (${C})`, 'ALTER TABLE t DROP COLUMN IF EXISTS a ?'],
    [`DROP TABLE IF EXISTS a, ${C}`, 'DROP TABLE IF EXISTS a ?'],
    [`RENAME TABLE IF EXISTS a TO ${C}`, 'RENAME TABLE IF EXISTS a ?'],
    [`SET STATEMENT sql_mode = '' FOR CREATE TABLE IF NOT EXISTS t (a INT DEFAULT (${C}))`, 'SET STATEMENT sql_mode = ? FOR CREATE TABLE IF NOT EXISTS t ?'],
  ] as Array<[string, string]>;
  const PG = [
    [`CREATE TABLE IF NOT EXISTS t (a ${C})`, 'CREATE TABLE IF NOT EXISTS t ?'],
    [`CREATE TABLE IF NOT EXISTS t (a int COLLATE ${C}) USING ${C} TABLESPACE ${C}`, 'CREATE TABLE IF NOT EXISTS t ?'],
    [`CREATE UNLOGGED TABLE IF NOT EXISTS t (LIKE ${C})`, 'CREATE UNLOGGED TABLE IF NOT EXISTS t ?'],
    [`CREATE TABLE IF NOT EXISTS t PARTITION OF ${C} DEFAULT`, 'CREATE TABLE IF NOT EXISTS t ?'],
    [`CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON ${C} (a)`, 'CREATE INDEX CONCURRENTLY IF NOT EXISTS i ?'],
    [`CREATE SEQUENCE IF NOT EXISTS s OWNED BY ${C}.a`, 'CREATE SEQUENCE IF NOT EXISTS s ?'],
    [`CREATE MATERIALIZED VIEW IF NOT EXISTS m AS SELECT ${C}`, 'CREATE MATERIALIZED VIEW IF NOT EXISTS m ?'],
    [`ALTER TABLE IF EXISTS ONLY t ADD CHECK (${C})`, 'ALTER TABLE IF EXISTS ONLY ?'],
    [`ALTER TABLE IF EXISTS t OWNER TO ${C}`, 'ALTER TABLE IF EXISTS t ?'],
    [`ALTER TABLE t ADD COLUMN IF NOT EXISTS a ${C}`, 'ALTER TABLE t ADD COLUMN IF NOT EXISTS a ?'],
    [`ALTER INDEX IF EXISTS i SET TABLESPACE ${C}`, 'ALTER INDEX IF EXISTS i ?'],
    [`ALTER SEQUENCE IF EXISTS s OWNER TO ${C}`, 'ALTER SEQUENCE IF EXISTS s ?'],
    [`ALTER VIEW IF EXISTS v OWNER TO ${C}`, 'ALTER VIEW IF EXISTS v ?'],
    [`DROP FUNCTION IF EXISTS f(${C})`, 'DROP FUNCTION IF EXISTS f ?'],
    [`DROP TRIGGER IF EXISTS x ON ${C}`, 'DROP TRIGGER IF EXISTS x ?'],
    [`EXPLAIN CREATE TABLE IF NOT EXISTS t AS SELECT ${C}`, 'EXPLAIN CREATE TABLE IF NOT EXISTS t ?'],
    [`CREATE SCHEMA IF NOT EXISTS s AUTHORIZATION ${C}`, 'CREATE SCHEMA IF NOT EXISTS s ?'],
  ] as Array<[string, string]>;
  const LITE = [
    [`CREATE TABLE IF NOT EXISTS t (a CHECK (${C}))`, 'CREATE TABLE IF NOT EXISTS t ?'],
    [`CREATE TABLE IF NOT EXISTS t AS SELECT ${C}`, 'CREATE TABLE IF NOT EXISTS t ?'],
    [`CREATE TEMP TABLE IF NOT EXISTS t (a COLLATE ${C})`, 'CREATE TEMP TABLE IF NOT EXISTS t ?'],
    [`CREATE UNIQUE INDEX IF NOT EXISTS i ON ${C} (a)`, 'CREATE UNIQUE INDEX IF NOT EXISTS i ?'],
    [`CREATE INDEX IF NOT EXISTS i ON t (a) WHERE ${C}`, 'CREATE INDEX IF NOT EXISTS i ?'],
    [`CREATE VIEW IF NOT EXISTS v AS SELECT ${C}`, 'CREATE VIEW IF NOT EXISTS v ?'],
    [`CREATE VIEW IF NOT EXISTS v (${C}) AS SELECT 1`, 'CREATE VIEW IF NOT EXISTS v ?'],
    [`CREATE VIRTUAL TABLE IF NOT EXISTS v USING ${C}(${C})`, 'CREATE VIRTUAL TABLE IF NOT EXISTS v ?'],
    [`EXPLAIN CREATE TABLE IF NOT EXISTS t (a CHECK (${C}))`, 'EXPLAIN CREATE TABLE IF NOT EXISTS t ?'],
  ] as Array<[string, string]>;
  for (const [sql, out] of MY) it(`mysql: ${sql}`, () => assert.equal(my(sql).sql, out));
  for (const [sql, out] of PG) it(`postgres: ${sql}`, () => assert.equal(pg(sql).sql, out));
  for (const [sql, out] of LITE) it(`sqlite: ${sql}`, () => assert.equal(lite(sql).sql, out));

  it('an executable comment holding it withholds the statement, since the kept text would hide why', () => {
    for (const sql of [`CREATE TABLE /*!IF NOT EXISTS*/ t (a INT DEFAULT (${C}))`, `CREATE TABLE /*!50000 IF NOT EXISTS */ t (a INT DEFAULT (${C}))`, `CREATE /*!TEMPORARY*/ TABLE /*!IF NOT EXISTS*/ t (a INT DEFAULT (${C}))`, 'DROP TABLE /*!IF EXISTS*/ t', `ALTER TABLE t ADD /*!IF NOT EXISTS*/ a INT DEFAULT (${C})`]) {
      noCanary(sql, my(sql).sql);
      assert.equal(my(sql).classification, 'withheld', sql);
    }
  });

  it('keeps what a closed word or a name alone can hold', () => {
    assert.equal(pg('DROP TABLE IF EXISTS "t" CASCADE').sql, 'DROP TABLE IF EXISTS "t" CASCADE');
    assert.equal(pg('DROP TABLE IF EXISTS t RESTRICT').sql, 'DROP TABLE IF EXISTS t RESTRICT');
    assert.equal(my('DROP TABLE IF EXISTS t').sql, 'DROP TABLE IF EXISTS t');
    assert.equal(lite('DROP INDEX IF EXISTS i').sql, 'DROP INDEX IF EXISTS i');
    assert.equal(my('CREATE TABLE t (a INT)').sql, 'CREATE TABLE t (a INT)');
    assert.equal(my('CREATE TABLE IF NOT EXISTS t').sql, 'CREATE TABLE IF NOT EXISTS t');
  });

  it('an inline REFERENCES, which MariaDB and MySQL parse and ignore, is withheld; a table-level one, which they check, is kept', () => {
    for (const sql of [`CREATE TABLE n1 (a INT REFERENCES ${C} (${C}))`, `ALTER TABLE t ADD c INT REFERENCES ${C} (${C})`]) {
      noCanary(sql, my(sql).sql);
      assert.equal(my(sql).classification, 'withheld');
    }
    assert.equal(my('CREATE TABLE n1 (a INT, FOREIGN KEY (a) REFERENCES p (a) ON DELETE CASCADE)').sql, 'CREATE TABLE n1 (a INT, FOREIGN KEY (a) REFERENCES p (a) ON DELETE CASCADE)');
  });

  it('IF and EXISTS elsewhere are not it', () => {
    assert.equal(my('CREATE TABLE t AS SELECT IF(EXISTS(SELECT 1), 1, 2) AS a').sql, 'CREATE TABLE t AS SELECT IF(EXISTS(SELECT ?), ?, ?) AS a');
    assert.equal(my('SELECT 1 FROM t WHERE NOT EXISTS (SELECT 1)').sql, 'SELECT ? FROM t WHERE NOT EXISTS (SELECT ?)');
  });
});

describe('R-4: a SQLite CAST type name is free text', () => {
  const T = `sk live ${C} one two`;
  for (const [sql, out] of [
    [`SELECT CAST(1 AS ${T})`, 'SELECT CAST(? AS ?)'],
    [`SELECT CAST(1 AS ${C})`, 'SELECT CAST(? AS ?)'],
    [`SELECT CAST(1 AS "${C}")`, 'SELECT CAST(? AS ?)'],
    [`SELECT CAST(1 AS [${C}])`, 'SELECT CAST(? AS ?)'],
    [`SELECT CAST(1 AS \`${C}\`)`, 'SELECT CAST(? AS ?)'],
    [`SELECT CAST(1 AS ${C}(1, 2))`, 'SELECT CAST(? AS ?)'],
    [`SELECT CAST(1 AS INTEGER ${C})`, 'SELECT CAST(? AS ?)'],
    [`SELECT CAST(1 AS ${C} INTEGER)`, 'SELECT CAST(? AS ?)'],
    [`SELECT CAST(CAST(1 AS ${C}) AS ${C})`, 'SELECT CAST(CAST(? AS ?) AS ?)'],
    [`SELECT cast /* x */ ( 1 AS ${C} )`, 'SELECT CAST (? AS ?)'],
    [`SELECT CAST(1 AS ${C}`, 'SELECT CAST(? AS ?'],
    [`SELECT CAST(1 AS ${C}; SELECT 2`, 'SELECT CAST(? AS ?; SELECT ?'],
    [`CREATE TABLE t1 (a DEFAULT (CAST(1 AS ${T})))`, 'CREATE TABLE t1 (a DEFAULT (CAST(? AS ?)))'],
    [`CREATE TABLE t2 (a CHECK (CAST(a AS ${T})))`, 'CREATE TABLE t2 (a CHECK (CAST(a AS ?)))'],
    [`CREATE INDEX i1 ON t (CAST(a AS ${T}))`, 'CREATE INDEX i1 ON t (CAST(a AS ?))'],
    [`ALTER TABLE t ADD COLUMN c DEFAULT (CAST(1 AS ${T}))`, 'ALTER TABLE t ADD COLUMN c DEFAULT (CAST(? AS ?))'],
    [`CREATE VIEW v1 AS SELECT CAST(1 AS ${T}) x`, 'CREATE VIEW v1 AS SELECT CAST(? AS ?) x'],
    [`UPDATE t SET a = CAST(1 AS ${T})`, 'UPDATE t SET a = CAST(? AS ?)'],
    [`DELETE FROM t WHERE CAST(a AS ${T})`, 'DELETE FROM t WHERE CAST(a AS ?)'],
    [`INSERT INTO t (a) VALUES (CAST(1 AS ${T}))`, 'INSERT INTO t (a) VALUES (CAST(? AS ?))'],
  ] as Array<[string, string]>) it(sql, () => assert.equal(lite(sql).sql, out));

  it('a type name real schemas use stays', () => {
    assert.equal(lite('SELECT CAST(a AS INTEGER), CAST(b AS VARCHAR(10)), CAST(a AS UNSIGNED BIG INT), CAST(a AS DECIMAL(10, 2)), CAST(a AS text) FROM t').sql, 'SELECT CAST(a AS INTEGER), CAST(b AS VARCHAR(?)), CAST(a AS UNSIGNED BIG INT), CAST(a AS DECIMAL(?, ?)), CAST(a AS text) FROM t');
  });
  it('other engines check theirs, and keep it', () => {
    assert.equal(pg('SELECT CAST(a AS word)').sql, 'SELECT CAST(a AS word)');
    assert.equal(my('SELECT CAST(a AS word)').sql, 'SELECT CAST(a AS word)');
  });
  it('an AS outside a CAST is no type', () => {
    assert.equal(lite('SELECT 1 AS word, (SELECT 2 AS other)').sql, 'SELECT ? AS word, (SELECT ? AS other)');
  });
});

describe('R-5: bare words read as text', () => {
  it('ODBC escapes: a word the servers ignore is `?`, and the ones with a meaning stay', () => {
    assert.equal(my(`SELECT {${C} 1}`).sql, 'SELECT { ? ? }');
    assert.equal(my(`SELECT {\`${C}\` 1}`).sql, 'SELECT { ? ? }');
    assert.equal(my("SELECT {d '2020-01-01'}").sql, 'SELECT { d ? }');
    assert.equal(my('SELECT {fn NOW()}').sql, 'SELECT { fn NOW() }');
  });
  it('SQL/XML names the result carries', () => {
    assert.equal(pg(`SELECT xmlelement(name ${C})`).sql, 'SELECT xmlelement(name ?)');
    assert.equal(pg(`SELECT xmlpi(name ${C})`).sql, 'SELECT xmlpi(name ?)');
    assert.equal(pg(`SELECT xmlforest('x' AS ${C}, b AS "${C}")`).sql, 'SELECT xmlforest(? AS ?, b AS ?)');
    assert.equal(pg(`SELECT xmlelement(name a, xmlattributes('v' AS ${C}), xmlforest(1 AS ${C}))`).sql, 'SELECT xmlelement(name ?, xmlattributes(? AS ?), xmlforest(? AS ?))');
    assert.equal(pg('SELECT name, a AS b FROM t').sql, 'SELECT name, a AS b FROM t');
    assert.equal(pg('SELECT f(name x)').sql, 'SELECT f(name x)');
  });
  it('RESET under ALTER: nothing checks the name', () => {
    assert.equal(pg(`ALTER ROLE r RESET ${C}`).sql, 'ALTER ROLE r RESET ?');
    assert.equal(pg(`ALTER ROLE r IN DATABASE d RESET ${C}`).sql, 'ALTER ROLE r IN DATABASE d RESET ?');
    assert.equal(pg(`ALTER DATABASE d RESET ${C}`).sql, 'ALTER DATABASE d RESET ?');
    assert.equal(pg('ALTER ROLE r RESET ALL').sql, 'ALTER ROLE r RESET ALL');
  });
});

describe('D-1: an incomplete statement feeds no pattern check', () => {
  const pad = Array.from({ length: 12000 }, (_, i) => `c${i}`).join(', ');
  function run(stmts: string[], options: Parameters<typeof makeLens>[0] = {}, engine = 'postgres', parameters?: (i: number) => unknown): { kinds: string[]; ctx: RequestContext; lens: SQLOrbit } {
    const lens = makeLens(options);
    const ctx = lens.beginRequest('GET', '/x');
    stmts.forEach((sql, i) => lens.record({ sql, parameters: parameters?.(i), durationMs: 1, startedAt: 1, engine, source: 't', context: ctx }));
    lens.endRequest(ctx, 200, '/x');
    return { kinds: lens.snapshot().warnings.map((w) => w.kind), ctx, lens };
  }
  const list = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i));

  it('different statements cut at the input limit are no N+1', () => assert.deepEqual(run(list(12, (i) => `SELECT ${pad} FROM big JOIN other_${i} ON 1=1`)).kinds, []));
  it('statements cut alike are not known to be the same', () => assert.deepEqual(run(list(12, () => `SELECT ${pad} FROM big`)).kinds, []));
  it('nor when cut at MAX_TOKENS', () => assert.deepEqual(run(list(12, (i) => `SELECT ${'a,'.repeat(60000)}a FROM t JOIN o_${i} ON 1=1`), { maxInputLength: 10_000_000 }).kinds, []));
  it('nor when an executable comment was dropped', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t /*!ORDER BY c${i}*/`), {}, 'mysql').kinds, []));
  it('a modifier word in a comment changes nothing about the check', () => assert.deepEqual(run(list(12, (i) => `SELECT /*!SQL_NO_CACHE*/ a FROM t WHERE id = ${i}`), {}, 'mysql').kinds, ['possible-n-plus-one']));
  it('a complete statement only longer than maxQueryLength is still read', () => {
    const r = run(list(12, (i) => `SELECT ${'x, '.repeat(1500)}y FROM t WHERE id = ${i}`));
    assert.deepEqual(r.kinds, ['possible-n-plus-one']);
    assert.equal(r.lens.snapshot().fingerprints[0]?.textLimit, 'query-length');
  });
  it('counts, timing and attribution of a cut statement stay', () => {
    const lens = makeLens({ slowQueryThresholdMs: 0 });
    const ctx = lens.beginRequest('GET', '/x');
    for (let i = 0; i < 3; i++) lens.record({ sql: `SELECT ${pad} FROM big`, durationMs: 5, startedAt: 1, engine: 'postgres', source: 't', context: ctx });
    lens.endRequest(ctx, 200, '/x');
    assert.equal(ctx.queryCount, 3);
    assert.equal(lens.snapshot().fingerprints[0]?.count, 3);
    assert.equal(lens.snapshot().fingerprints[0]?.slowCount, 3);
    assert.equal(lens.snapshot().fingerprints[0]?.textLimit, 'input-length');
    assert.equal(lens.snapshot().fingerprints[0]?.structureWithheld, undefined);
    assert.equal(lens.store.getEvents()[0]?.paramHash, undefined);
  });

  describe('D-2: a repeated statement is told from an N+1 by its values, not by how it is written', () => {
    const same = () => [7];
    it('tracing comments', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t WHERE id = $1 /*traceparent='00-${i}'*/`), {}, 'postgres', same).kinds, ['repeated-identical-query']));
    it('line comments', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t WHERE id = $1 -- request ${i}\n`), {}, 'postgres', same).kinds, ['repeated-identical-query']));
    it('whitespace', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t${' '.repeat(i + 1)}WHERE id = $1`), {}, 'postgres', same).kinds, ['repeated-identical-query']));
    it('keyword case', () => assert.deepEqual(run(list(12, (i) => `${i % 2 ? 'SELECT' : 'select'} a ${i % 3 ? 'FROM' : 'from'} t WHERE id = $1`), {}, 'postgres', same).kinds, ['repeated-identical-query']));
    it('inline literals are values', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t WHERE id = ${i}`)).kinds, ['possible-n-plus-one']));
    it('string literals are values', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t WHERE id = 'k${i}'`)).kinds, ['possible-n-plus-one']));
    it('bound values are values', () => assert.deepEqual(run(list(12, () => 'SELECT a FROM t WHERE id = $1'), {}, 'postgres', (i) => [i]).kinds, ['possible-n-plus-one']));
    it('a signed literal is a value', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t WHERE id = ${i % 2 ? '' : '-'}${i}`)).kinds, ['possible-n-plus-one']));
    it('an IN list that changes is a value', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t WHERE id IN (1, ${i + 2})`)).kinds, ['possible-n-plus-one']));
    it('a double-quoted string on SQLite is a value', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t WHERE b = "k${i}"`), {}, 'sqlite').kinds, ['possible-n-plus-one']));
    it('pagination stays pagination, also with a comment that changes', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t WHERE b = 1 /* r${i} */ LIMIT 10 OFFSET ${i * 10}`)).kinds, []));
    it('a per-row query with paging stays an N+1', () => assert.deepEqual(run(list(12, (i) => `SELECT a FROM t WHERE b = ${i} LIMIT 10 OFFSET 0`)).kinds, ['possible-n-plus-one']));
  });
});

describe('D-4: each row says why its text stops', () => {
  const limit = (sql: string, engine = 'postgres', options: Parameters<typeof makeLens>[0] = {}) => {
    const lens = makeLens(options);
    lens.record({ sql, durationMs: 1, startedAt: 1, engine, source: 't' });
    const row = lens.snapshot().fingerprints[0];
    return [row?.textLimit, row?.sqlTruncated];
  };
  it('whole', () => assert.deepEqual(limit('SELECT 1'), [undefined, false]));
  it('stored copy only', () => assert.deepEqual(limit(`SELECT ${'x, '.repeat(1500)}y`), ['query-length', true]));
  it('input limit', () => assert.deepEqual(limit(`SELECT ${'x, '.repeat(20000)}y`), ['input-length', true]));
  it('ambiguous quoting', () => assert.deepEqual(limit("SELECT 'C:\\' AND x = 1", 'mysql'), ['redacted', true]));
  it('encoding', () => assert.deepEqual(limit('SELECT \u00e9', 'mysql'), ['encoding', true]));
  it('a withheld form is no limit of the text', () => assert.deepEqual(limit('CREATE ROLE r'), [undefined, false]));
});

describe('a digest of what is hashed never reaches an output', () => {
  it('hashParameters is keyed, and the literal-preserving text is nowhere in a snapshot', async () => {
    assert.equal(typeof hashParameters(['x']), 'string');
    noCanary('outputs', await allOutputsOf('postgres', [`SELECT a FROM t WHERE b = '${C}'`]));
  });
});

describe('R-6: assertKeptOrWithheld', () => {
  const W = '/* statement withheld: not a recognized form */';
  const passes = (actual: string, expected: string, sql: string): boolean => {
    try {
      assertKeptOrWithheld(actual, expected, sql);
      return true;
    } catch {
      return false;
    }
  };
  it('passes the exact text, and a label the policy can write for a form that may lose its text', () => {
    assert.ok(passes('SELECT ?', 'SELECT ?', 'SELECT 1'));
    assert.ok(passes(W, 'x', 'CREATE ROLE r'));
    assert.ok(passes(`CREATE ROLE ${W}`, 'x', 'CREATE ROLE r'));
    assert.ok(passes(`CREATE TABLE ${W}`, 'x', 'CREATE TABLE t (a INT) foo = 1'));
    assert.ok(passes(`SET ${W}`, 'SET a = ?', 'SET a = /*!b*/ 1'));
  });
  it('fails text of the input before the label, in any case', () => {
    assert.ok(!passes(`create table sk_live ${W}`, 'x', 'CREATE ROLE r'));
    assert.ok(!passes(`CREATE SKLIVESECRET ${W}`, 'x', "CREATE TABLE t COMMENT 'SKLIVESECRET'"));
    assert.ok(!passes(`MY PASSWORD IS HUNTER ${W}`, 'x', 'CREATE ROLE r'));
    assert.ok(!passes(`SKLIVESECRET ${W}`, 'x', 'CREATE ROLE r'));
    assert.ok(!passes(`CREATE TABLE SKLIVESECRET ${W}`, 'x', 'CREATE ROLE r'));
  });
  it('fails a form that must keep its structure, and "/*!" in a literal exempts nothing', () => {
    assert.ok(!passes(W, 'SELECT ?', 'SELECT 1'));
    assert.ok(!passes(W, 'SELECT ?', "SELECT '/*!'"));
    assert.ok(!passes(W, 'SELECT ?', 'SELECT "/*!"'));
    assert.ok(!passes(W, 'SELECT ?', "SELECT 'it''s /*M!'"));
    assert.ok(passes(W, 'SELECT ?', 'SELECT 1 /*!a*/'));
  });
});

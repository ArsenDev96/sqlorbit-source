import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSql } from '@sqlorbit/core';
import type { SqlDialect } from '@sqlorbit/core';

/**
 * Security assessment SA-01: statements whose literal or comment text survived normalization. Each
 * case was confirmed on the real server (an internal record of that run, not published);
 * tests/integration/redaction-differential.test.ts runs them on PostgreSQL, MariaDB and SQLite again.
 */
const CASES: Array<[id: string, dialect: SqlDialect, sql: string, marker: string]> = [
  // a. MySQL/MariaDB end a number with a fraction or exponent at the first letter.
  ['my-decimal-and', 'mysql', 'SELECT * FROM (SELECT 1 AS id, 40000 AS price) t WHERE price > 31337.5AND id = 1', '31337'],
  ['my-decimal-word', 'mysql', 'SELECT 31337.5x', '31337'],
  ['my-exp-word', 'mysql', 'SELECT 31337e2x', '31337'],
  ['my-exp-sign-word', 'mysql', 'SELECT 31337e+2x', '31337'],
  ['my-dot-dec-word', 'mysql', 'SELECT .31337x', '31337'],
  // b. PostgreSQL "@" is the absolute-value operator.
  ['pg-abs-int', 'postgres', 'SELECT @31337 AS v', '31337'],
  ['pg-abs-dec', 'postgres', 'SELECT @.31337 AS v', '31337'],
  ['pg-abs-where', 'postgres', 'SELECT x FROM (SELECT -31337 AS x) t WHERE @x = @31337', '31337'],
  // c. PostgreSQL line comments end at "\r" as well as "\n".
  ['pg-cr-comment', 'postgres', "SELECT 1 AS a -- note\r, 'abc\n LEAKMARK' AS b", 'LEAKMARK'],
  // d. MySQL/MariaDB: "--" followed by DEL (a control character) starts a comment.
  ['my-del-comment', 'mysql', 'SELECT 1 --\x7f LEAKMARK\n AS a', 'LEAKMARK'],
  // e. MariaDB executable comments /*M! … */.
  ['my-M-exec', 'mysql', "SELECT 1 /*M!, '*/ LEAKMARK' */ AS a", 'LEAKMARK'],
  ['my-M-exec-ver', 'mysql', "SELECT 1 /*M!100000 , '*/ LEAKMARK' */ AS a", 'LEAKMARK'],
  // f. A line comment inside an executable comment hides "*/".
  ['my-exec-hash', 'mysql', 'SELECT 1 /*!, 2 # */ LEAKMARK\n */ AS a', 'LEAKMARK'],
  ['my-exec-dash', 'mysql', 'SELECT 1 /*!, 2 -- */ LEAKMARK\n */ AS a', 'LEAKMARK'],
  ['my-M-exec-hash', 'mysql', 'SELECT 1 /*M!, 2 # */ LEAKMARK\n */ AS a', 'LEAKMARK'],
  // g. PostgreSQL identifiers may contain "$".
  ['pg-dollar-in-ident', 'postgres', "SELECT a$b$, '$b$ LEAKMARK' AS v FROM (SELECT 1 AS a$b$) s", 'LEAKMARK'],
  ['pg-dollar-in-ident-empty', 'postgres', "SELECT x$$, '$$ LEAKMARK' AS v FROM (SELECT 1 AS x$$) s", 'LEAKMARK'],
  // h. SQLite [bracketed] identifiers.
  ['sqlite-bracket-apos', 'sqlite', "SELECT [a'b], 'LEAKMARK' AS v FROM t", 'LEAKMARK'],
  ['sqlite-bracket-dq-from', 'sqlite', `SELECT * FROM [a"b], t WHERE x = 'LEAKMARK' AND "c" = 1`, 'LEAKMARK'],
  // i. SQLite "$name" parameters (the name may contain "$").
  ['sqlite-dollar-param', 'sqlite', "SELECT $a$, '$a$ LEAKMARK' AS v", 'LEAKMARK'],
  // j. Valid only after setup (a domain or operator named so), confirmed on PostgreSQL 17.
  ['pg-e-after-dollar-ident', 'postgres', "SELECT a$e'\\', 'LEAKMARK' AS v", 'LEAKMARK'],
  ['pg-nbsp-e', 'postgres', "SELECT  E'\\', 'LEAKMARK' AS v", 'LEAKMARK'],
  ['pg-backtick-op', 'postgres', "SELECT 1 ` 2 AS a, 'LEAKMARK' AS b, 3 ` 4 AS c", 'LEAKMARK'],
];

describe('normalizeSql: assessment cases SA-01', () => {
  for (const [id, dialect, sql, marker] of CASES) {
    it(`${id} [${dialect}] keeps no literal or comment text`, () => {
      const r = normalizeSql(sql, { dialect });
      assert.ok(!JSON.stringify(r).includes(marker), `${JSON.stringify(sql)} -> ${r.sql}`);
    });
  }

  it('the same statements leak nothing under the generic dialect either', () => {
    for (const [id, , sql, marker] of CASES) {
      const r = normalizeSql(sql, { dialect: 'generic' });
      assert.ok(!r.sql.includes(marker), `${id}: ${JSON.stringify(sql)} -> ${r.sql}`);
    }
  });

  it('constructs whose reading depends on the build or engine fail closed (Tcl-style SQLite variables, SQL Server brackets)', () => {
    for (const [dialect, sql] of [
      ['sqlite', "SELECT $a(x'y), 'LEAKMARK' AS v"],
      ['sqlite', "SELECT @a(x'y), 'LEAKMARK' AS v"],
    ] as const) {
      const r = normalizeSql(sql, { dialect });
      assert.ok(!r.sql.includes('LEAKMARK'), `[${dialect}] ${JSON.stringify(sql)} -> ${r.sql}`);
    }
  });
});

describe('normalizeSql: fail-closed policy for syntax the tokenizer cannot place', () => {
  it('unknown engines: Oracle alternative quoting is a literal; other quoting that is not doubling redacts the rest', () => {
    for (const sql of ["SELECT q'[It's LEAKMARK]' FROM dual", "SELECT nq'{It's LEAKMARK}' FROM dual", "SELECT Q'!it' s LEAKMARK!' FROM dual", "SELECT '''it's LEAKMARK''' AS v"]) {
      const r = normalizeSql(sql, { dialect: 'generic' });
      assert.ok(!r.sql.includes('LEAKMARK'), `${sql} -> ${r.sql}`);
    }
  });

  it('a control character outside a literal or comment redacts the rest', () => {
    for (const dialect of ['mysql', 'postgres', 'sqlite'] as const) {
      for (const c of ['\x00', '\x01', '\x1b', '\x7f']) {
        const r = normalizeSql(`SELECT a${c}'x' FROM t WHERE b = 'LEAKMARK'`, { dialect });
        assert.equal(r.remainderRedacted, true, `[${dialect}] ${JSON.stringify(c)}`);
        assert.ok(!r.sql.includes('LEAKMARK'), r.sql);
      }
    }
  });

  it('a quoted identifier holding another quote character or a comment opener redacts the rest', () => {
    for (const [dialect, sql] of [
      ['postgres', `SELECT "a'b" FROM t WHERE c = 'LEAKMARK'`],
      ['postgres', `SELECT "a/*b" FROM t WHERE c = 'LEAKMARK'`],
      ['mysql', "SELECT `a'b` FROM t WHERE c = 'LEAKMARK'"],
      ['mysql', 'SELECT `a--b` FROM t WHERE c = 0x4c45414b'],
      ['sqlite', "SELECT [a'b] FROM t WHERE c = 'LEAKMARK'"],
      ['sqlite', 'SELECT "a`b" FROM t WHERE c = 1'],
    ] as const) {
      const r = normalizeSql(sql, { dialect });
      assert.equal(r.remainderRedacted, true, `[${dialect}] ${sql} -> ${r.sql}`);
    }
  });

  it('a lone carriage return ends a line comment on PostgreSQL only; unknown engines redact the rest', () => {
    const sql = "SELECT 1 -- a\r 'b\n , 'LEAKMARK'";
    // MySQL/MariaDB and SQLite end "--" and "#" comments at "\n" only (tests/integration/redaction-differential.test.ts).
    for (const dialect of ['mysql', 'sqlite'] as const) assert.equal(normalizeSql(sql, { dialect }).sql, 'SELECT ?, ?', dialect);
    assert.equal(normalizeSql("SELECT 1 # a\r 'b\n , 'LEAKMARK'", { dialect: 'mysql' }).sql, 'SELECT ?, ?');
    assert.ok(!normalizeSql(sql, { dialect: 'generic' }).sql.includes('LEAKMARK'));
    // A Windows line ending is not ambiguous.
    assert.equal(normalizeSql("SELECT a -- note\r\nFROM t WHERE b = 'x'", { dialect: 'mysql' }).sql, 'SELECT a FROM t WHERE b = ?');
  });
});

describe('normalizeSql: ordinary SQL keeps its diagnostics after the SA-01 fixes', () => {
  const cases: Array<[SqlDialect, string, string]> = [
    ['mysql', 'SELECT * FROM t WHERE price > 1.5 AND id = 1', 'SELECT * FROM t WHERE price > ? AND id = ?'],
    ['mysql', 'SELECT * FROM 1st_table JOIN 2nd t2 ON t2.id = 1st_table.id', 'SELECT * FROM 1st_table JOIN 2nd t2 ON t2.id = 1st_table.id'],
    ['mysql', 'SELECT /*!40001 SQL_NO_CACHE */ a FROM t', 'SELECT a FROM t'],
    ['mysql', 'SELECT /*M!100100 STRAIGHT_JOIN */ a FROM t', 'SELECT a FROM t'],
    ['mysql', 'SELECT @@version, @user_var FROM t', 'SELECT @@version, @user_var FROM t'],
    ['mysql', 'SELECT a -- comment\nFROM t # another\nWHERE b = ?', 'SELECT a FROM t WHERE b = ?'],
    ['postgres', 'SELECT a$b, $1, $tag$secret$tag$ FROM t', 'SELECT a$b, ?, ? FROM t'],
    ['postgres', 'SELECT "col$1", t.price FROM t WHERE @t.delta > $1', 'SELECT "col$1", t.price FROM t WHERE @ t.delta > ?'],
    ['postgres', "SELECT data -> 'k' ->> 'v', data #> '{a}' FROM t", 'SELECT data -> ? ->> ?, data # > ? FROM t'],
    ['postgres', 'SELECT a -- note\rFROM t', 'SELECT a FROM t'],
    ['sqlite', 'SELECT [id], [first name] FROM [users] WHERE [id] = ?', 'SELECT [id], [first name] FROM [users] WHERE [id] = ?'],
    ['sqlite', 'SELECT * FROM t WHERE a = $name AND b = @other AND c = :third AND d = ?1', 'SELECT * FROM t WHERE a = ? AND b = ? AND c = ? AND d = ?'],
    ['sqlite', 'SELECT `a` FROM t', 'SELECT `a` FROM t'],
  ];
  for (const [dialect, sql, expected] of cases) {
    it(`[${dialect}] ${sql}`, () => {
      const r = normalizeSql(sql, { dialect });
      assert.equal(r.sql, expected);
      assert.equal(r.remainderRedacted, false);
    });
  }
});

/**
 * Property test: random statements in which every marker sits only where the dialect's server
 * lexes a literal or a comment (confirmed per construct on the real servers, see SA-01). A marker
 * in the output is a leak. Deterministic: fixed seeds, so a failure reproduces exactly.
 */
describe('normalizeSql: randomized literal and comment placement (property test)', () => {
  const WS = [' ', ' ', '\n', '\t', '\r\n', '  '];
  const IDENT: Record<SqlDialect, string[]> = {
    postgres: ['id', 'u.email', 't1', '"Quoted Col"', 'a$b', 'x$$', 'price'],
    mysql: ['id', 'u.email', 't1', '`quoted col`', '1st_table', 'price', '@v', '@@version'],
    sqlite: ['id', 'u.email', 't1', '"Quoted Col"', '[bracket col]', '`tick`', 'price'],
    generic: ['id', 'u.email', 't1', 'price'],
  };
  const OPS = ['=', '<>', '>=', '+', '-', '*', '||', ',', 'AND', 'OR', 'IN (', ')', 'LIKE', 'IS NOT DISTINCT FROM'];
  // m: a string marker; d: a digit marker.
  const LIT: Record<SqlDialect, Array<(m: string, d: string) => string>> = {
    postgres: [
      (m) => `'${m}'`, (m) => `'it''s ${m}'`, (m) => `E'a\\'${m}'`, (m) => `$$${m}$$`, (m) => `$q$ '${m} $q$`,
      (m) => `-- ${m}\n`, (m) => `-- ${m}\r`, (m) => `/* ${m} */`, (m) => `/* a /* ${m} */ b */`, (m) => `U&'${m}'`,
      (m) => `'${m}'::text`, (_m, d) => `@${d}`, (_m, d) => `@.${d}`, (_m, d) => `${d}.5`, (_m, d) => `${d}e3`,
    ],
    mysql: [
      (m) => `'${m}'`, (m) => `"${m}"`, (m) => `'it''s ${m}'`, (m) => `_utf8mb4'${m}'`, (m) => `N'${m}'`,
      (m) => `# ${m}\n`, (m) => `-- ${m}\n`, (m) => `--\x7f${m}\n`, (m) => `/* ${m} */`, (m) => `/*!50000 '${m}' */`,
      (m) => `/*M! '${m}' */`, (m) => `/*! 1 # ${m}\n */`, (_m, d) => `${d}.5AND`, (_m, d) => `${d}e2x`, (_m, d) => `.${d}x`,
      (_m, d) => `0x${d}`,
    ],
    sqlite: [
      (m) => `'${m}'`, (m) => `'it''s ${m}'`, (m) => `-- ${m}\n`, (m) => `/* ${m} */`, (m) => `X'0A' || '${m}'`,
      (m) => `[a'b] || '${m}'`, (m) => `$a$ || '${m}'`, (_m, d) => `${d}.5`,
    ],
    generic: [(m) => `'${m}'`, (m) => `-- ${m}\n`, (m) => `/* ${m} */`, (_m, d) => `${d}`],
  };

  for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
    it(`[${dialect}] 20 000 statements leak no marker`, () => {
      let seed = 0x5a01 + dialect.length;
      const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      const pick = <T>(a: T[]) => a[Math.floor(rand() * a.length)] as T;
      let n = 0;
      for (let i = 0; i < 20_000; i++) {
        const parts = ['SELECT', ' '];
        const markers: string[] = [];
        const len = 3 + Math.floor(rand() * 10);
        for (let k = 0; k < len; k++) {
          const r = rand();
          if (r < 0.35) {
            n++;
            const m = `MK${n.toString(36)}Z`;
            const d = String(9_000_000 + n);
            const lit = pick(LIT[dialect])(m, d);
            markers.push(lit.includes(m) ? m : d);
            parts.push(lit);
          } else if (r < 0.6) parts.push(pick(IDENT[dialect]));
          else parts.push(pick(OPS));
          parts.push(pick(WS));
        }
        const sql = parts.join('');
        const out = normalizeSql(sql, { dialect }).sql;
        for (const m of markers) assert.ok(!out.includes(m), `${JSON.stringify(sql)}\n-> ${JSON.stringify(out)}`);
      }
    });
  }
});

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
  // d. MySQL/MariaDB: "--" followed by DEL starts a comment, or does not, by client character set: reading ends there.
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

  it('[mysql] DEL directly after "--" redacts the rest: a comment in most client character sets, no comment in eight', () => {
    const REST = '/* rest redacted: ambiguous quoting */';
    for (const [sql, expected] of [
      ['SELECT 1 --\x7f LEAKMARK\n AS a', `SELECT ? ${REST}`],
      // For a server that starts no comment there, the quote opens a literal and the bare word is inside it. Read as a comment, the word was kept as a name.
      ["SELECT 1 --\x7f'\n, LEAKMARK, '", `SELECT ? ${REST}`],
      ['SELECT 1 --\x7f"\n, LEAKMARK, "', `SELECT ? ${REST}`],
      ["UPDATE t SET a = 1 --\x7f'\n, LEAKMARK = 2, b = '", `UPDATE t SET a = ? ${REST}`],
      ['SELECT 1 --\x7f', `SELECT ? ${REST}`],
      ['SELECT 1; SELECT 2 --\x7f\n, LEAKMARK', `SELECT ?; SELECT ? ${REST}`],
    ] as const) {
      const r = normalizeSql(sql, { dialect: 'mysql' });
      assert.equal(r.sql, expected, JSON.stringify(sql));
      assert.deepEqual([r.remainderRedacted, r.classification, r.patternsReadable], [true, 'withheld', false], JSON.stringify(sql));
    }
    // In an executable comment or a hint, and in a SET, whose value is withheld whole.
    for (const sql of ["SELECT 1 /*! --\x7f'\n, LEAKMARK, ' */", "SELECT /*+ --\x7f' LEAKMARK */ 1", "SET @a = 1 --\x7f'\n, @b = LEAKMARK, @c = '", 'SET default_storage_engine = LEAKMARK --\x7f']) {
      const r = normalizeSql(sql, { dialect: 'mysql' });
      assert.equal(r.remainderRedacted, true, JSON.stringify(sql));
      assert.ok(!r.sql.includes('LEAKMARK'), r.sql);
    }
  });

  it('[mysql] "|", a letter in the name of a user variable on swe7 only: every value of the SET is withheld, and only names are kept', () => {
    for (const [sql, expected] of [
      ['SET @a|b = LEAKMARK', 'SET @a | ? = ?'],
      ['SET @a|b = 1, default_storage_engine = LEAKMARK', 'SET @a | ? = ?, ? = ?'],
      ["SET @x = @a|b, @y = 'LEAKMARK'", 'SET @x = @a | ?, @y = ?'],
      ['SET @a\\b = 1, default_storage_engine = LEAKMARK', 'SET ?'],
      ["SELECT @a|b AS v, 'LEAKMARK' AS w", 'SELECT @a | b AS v, ? AS w'],
    ] as const) assert.equal(normalizeSql(sql, { dialect: 'mysql' }).sql, expected, sql);
  });

  // K-D4: on a swe7 connection "`" and "@" are letters in the name of a user variable too, so the "`" opens nothing there and the number is a value the server
  // returns. A number looks like any other text of a quoted name, so nothing about the name gives it away.
  describe('[mysql] a "`" or a second "@" that swe7 reads as part of a user variable\'s name: nothing from that variable on is kept', () => {
    const REST = '/* rest redacted: ambiguous quoting */';
    const LETTERS = ['a', 'Z', '0', '_', '$', '.', '\\', ']', '^', '{', '|', '}', '~'];
    const NAMES = [...LETTERS, ...LETTERS.flatMap((a) => LETTERS.map((b) => a + b)), 'a@', 'a@@b', 'a@|', 'x.y$1~z'];

    it('every letter, alone and in pairs, before "`" and before "@"', () => {
      for (const name of NAMES) {
        for (const [sql, expected] of [
          [`SELECT @${name}\`b, 918273645 AS c, @d\``, `SELECT ${REST}`],
          [`SELECT 1 + @${name}@b\`c, 918273645 AS c, @d\``, `SELECT ? + ${REST}`],
          [`SELECT m FROM t WHERE m = @${name}\`b + 918273645 + @d\``, `SELECT m FROM t WHERE m = ${REST}`],
          [`INSERT INTO t (m) VALUES (@${name}\`b + 918273645 + @d\`)`, `INSERT INTO t (m) VALUES ( ${REST}`],
          [`SELECT 1; SELECT @${name}@, 918273645`, `SELECT ?; SELECT ${REST}`],
        ] as const) {
          const r = normalizeSql(sql, { dialect: 'mysql' });
          assert.equal(r.sql, expected, sql);
          assert.deepEqual([r.remainderRedacted, r.classification, r.patternsReadable], [true, 'withheld', false], sql);
        }
        for (const sql of [`SET @${name}\`b = 918273645, @d\` = 1`, `SET @x = @${name}@b, sql_mode = LEAKMARK`, `SELECT 1 /*!, @${name}\`b, 918273645 AS c, @d\` */`, `SELECT 1 /*!, @${name}@b */, 918273645 AS LEAKMARK`]) {
          const r = normalizeSql(sql, { dialect: 'mysql' });
          assert.equal(r.remainderRedacted, true, sql);
          assert.ok(!/918273645|LEAKMARK/.test(r.sql), `${sql} -> ${r.sql}`);
        }
      }
    });

    it('names that every character set reads the same are kept as before', () => {
      for (const [sql, expected] of [
        ['SELECT @`a b`, 1', 'SELECT @ `a b`, ?'],
        ['SELECT @a AS `b`, @c.d `e`, 1 AS f', 'SELECT @a AS `b`, @c.d `e`, ? AS f'],
        ['SELECT @@version, @@session.sql_mode, @a:=1', 'SELECT @@version, @@session.sql_mode, @a := ?'],
        ['SELECT @a|b, @c^2, @d~e, `t`.`x` FROM `t`', 'SELECT @a | b, @c ^ ?, @d ~ e, `t`.`x` FROM `t`'],
      ] as const) {
        const r = normalizeSql(sql, { dialect: 'mysql' });
        assert.deepEqual([r.sql, r.remainderRedacted], [expected, false], sql);
      }
      for (const sql of ["CREATE USER 'u'@'h'", 'DROP USER `u`@`h`', 'DROP USER u@localhost', 'DROP USER u@`%`']) assert.equal(normalizeSql(sql, { dialect: 'mysql' }).remainderRedacted, false, sql);
      // No other engine has such a character set, and "@" means something else there.
      for (const dialect of ['postgres', 'sqlite'] as const) assert.equal(normalizeSql('SELECT @a@b, 1', { dialect }).remainderRedacted, false, dialect);
    });
  });

  it('[mysql] "--" before anything but DEL is read as before, and so is "--" before DEL elsewhere', () => {
    for (let code = 0; code <= 0x20; code++) {
      const sql = `SELECT 1 --${String.fromCharCode(code)} LEAKMARK\n AS a`;
      // "--" directly before the line end is an empty comment, so what follows is on the next line.
      const expected = code === 10 ? 'SELECT ? LEAKMARK AS a' : 'SELECT ? AS a';
      const r = normalizeSql(sql, { dialect: 'mysql' });
      assert.deepEqual([r.sql, r.remainderRedacted], [expected, false], `0x${code.toString(16)}`);
    }
    assert.equal(normalizeSql('SELECT 5--2 AS v', { dialect: 'mysql' }).sql, 'SELECT ? - ? AS v');
    assert.equal(normalizeSql("SELECT 'a--\x7fb' AS v /* --\x7f */ -- --\x7f\n, 2 AS w", { dialect: 'mysql' }).sql, 'SELECT ? AS v, ? AS w', 'inside a literal or a comment it means nothing');
    for (const dialect of ['postgres', 'sqlite'] as const) {
      const r = normalizeSql('SELECT 1 --\x7f LEAKMARK\n AS a', { dialect });
      assert.deepEqual([r.sql, r.remainderRedacted], ['SELECT ? AS a', false], dialect);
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

/**
 * SC-1, finding of the alpha.2 scope assessment (2026-12-26): a driver or an ORM that writes a Boolean parameter into the text writes it as an
 * unquoted `true` or `false`, and null or undefined as `NULL`. SQLOrbit kept all three as keywords, so the value was stored and shown. The assessment
 * found the Boolean; the development side found null by the same path while correcting it. Synthetic statements only.
 */
const DIALECTS: SqlDialect[] = ['mysql', 'postgres', 'sqlite'];
const read = (sql: string, dialect: SqlDialect, maxInputLength?: number) => normalizeSql(sql, { dialect, ...(maxInputLength === undefined ? {} : { maxInputLength }) });

/** `#` stands for the parameter. */
const POSITIONS: Array<[string, string]> = [
  ['SELECT id FROM t WHERE flag = #', 'SELECT id FROM t WHERE flag = ?'],
  ['SELECT id FROM t WHERE # AND a = b', 'SELECT id FROM t WHERE ? AND a = b'],
  ['SELECT id FROM t WHERE flag IS #', 'SELECT id FROM t WHERE flag IS ?'],
  ['SELECT id FROM t WHERE flag IS NOT #', 'SELECT id FROM t WHERE flag IS NOT ?'],
  ['SELECT id FROM t WHERE flag IN (#, #)', 'SELECT id FROM t WHERE flag IN (...)'],
  ['SELECT id FROM t WHERE NOT (flag=#)', 'SELECT id FROM t WHERE NOT (flag = ?)'],
  ['SELECT # AS a, COALESCE(flag, #) FROM t', 'SELECT ? AS a, COALESCE(flag, ?) FROM t'],
  ['SELECT CASE WHEN flag THEN # ELSE # END FROM t', 'SELECT CASE WHEN flag THEN ? ELSE ? END FROM t'],
  ['INSERT INTO t (id, flag) VALUES (1, #)', 'INSERT INTO t (id, flag) VALUES (?, ?)'],
  ['INSERT INTO t (id, flag) VALUES (1, #), (2, #)', 'INSERT INTO t (id, flag) VALUES (?, ?), ...'],
  ['UPDATE t SET flag = #, a = b WHERE id = 1', 'UPDATE t SET flag = ?, a = b WHERE id = ?'],
  ['DELETE FROM t WHERE flag = #;', 'DELETE FROM t WHERE flag = ?'],
  ['SELECT id FROM t WHERE NOT #', 'SELECT id FROM t WHERE NOT ?'],
  ['SELECT id FROM t WHERE a = 1 AND NOT # OR flag', 'SELECT id FROM t WHERE a = ? AND NOT ? OR flag'],
];

/** Positions of one dialect: values of settings and defaults, whose other fixed words stay. */
const ONLY: Array<[SqlDialect, string, string]> = [
  ['mysql', 'SET @flag = #', 'SET @flag = ?'],
  ['mysql', 'SET SESSION foreign_key_checks = #', 'SET SESSION foreign_key_checks = ?'],
  ['mysql', 'SET x = #', 'SET x = ?'],
  ['mysql', 'INSERT INTO t SET flag = # ON DUPLICATE KEY UPDATE flag = #', 'INSERT INTO t SET flag = ? ON DUPLICATE KEY UPDATE flag = ?'],
  ['postgres', 'SET enable_seqscan = #', 'SET enable_seqscan = ?'],
  ['postgres', 'SELECT #::boolean', 'SELECT ?::boolean'],
  ['postgres', 'SELECT id FROM t WHERE flag IS NOT DISTINCT FROM #', 'SELECT id FROM t WHERE flag IS NOT DISTINCT FROM ?'],
  ['mysql', 'SELECT id FROM t WHERE flag <=> #', 'SELECT id FROM t WHERE flag <=> ?'],
  ['sqlite', 'PRAGMA recursive_triggers = #', 'PRAGMA recursive_triggers = ?'],
  ['sqlite', 'CREATE TABLE d (a DEFAULT #)', 'CREATE TABLE d (a DEFAULT ?)'],
];

describe('SC-1: Boolean and null values are not kept', () => {
  const cases = [...DIALECTS.flatMap((d) => POSITIONS.map(([sql, expected]) => [d, sql, expected] as const)), ...ONLY];
  for (const [dialect, sql, expected] of cases) {
    it(`${dialect}: ${sql}`, () => {
      const seen = ['true', 'false', 'TRUE', 'False', 'null', 'NULL', 'Null'].map((v) => read(sql.replaceAll('#', v), dialect));
      for (const n of seen) assert.equal(n.sql, expected);
      assert.equal(new Set(seen.map((n) => n.fingerprint)).size, 1, 'the fingerprint does not tell them apart');
      for (const n of seen) assert.equal(n.classification, 'recognized');
    });
  }

  it('an input cut inside the word keeps no part of it', () => {
    const head = 'SELECT id FROM t WHERE flag = ';
    for (const dialect of DIALECTS) for (const word of ['true', 'false', 'null']) for (let kept = 1; kept <= word.length; kept++) {
      assert.equal(read(`${head}${word} AND a = b`, dialect, head.length + kept).sql, `${head}? /* truncated */`, `${dialect}: ${word.slice(0, kept)}`);
    }
  });

  it('rows of an INSERT that differ only in what is null share a fingerprint', () => {
    for (const dialect of DIALECTS) {
      const seen = ["(1, 'x')", '(1, NULL)', "(NULL, 'x'), (2, NULL)", "(NULL, NULL), (2, 'y')"].map((rows) => read(`INSERT INTO t (a, b) VALUES ${rows}`, dialect).sql);
      assert.deepEqual(seen, ['(?, ?)', '(?, ?)', '(?, ?), ...', '(?, ?), ...'].map((rows) => `INSERT INTO t (a, b) VALUES ${rows}`));
    }
  });

  it('a NULL in a definition that can be a value', () => {
    const cases: Array<[SqlDialect, string, string]> = [
      ...DIALECTS.flatMap((d): Array<[SqlDialect, string, string]> => [
        [d, 'CREATE TABLE t (a INTEGER DEFAULT NULL)', 'CREATE TABLE t (a INTEGER DEFAULT ?)'],
        [d, 'CREATE TABLE t (a INTEGER, CHECK (NOT NULL))', 'CREATE TABLE t (a INTEGER, CHECK (NOT ?))'],
        [d, 'CREATE TABLE t (a INTEGER, CHECK (a IS NOT NULL))', 'CREATE TABLE t (a INTEGER, CHECK (a IS NOT ?))'],
        [d, 'CREATE TABLE t AS SELECT NOT NULL', 'CREATE TABLE t AS SELECT NOT ?'],
      ]),
      ['mysql', 'DELETE FROM t WHERE a) AND NOT NULL', 'DELETE FROM t WHERE a) AND NOT ?'],
      ['mysql', 'CREATE TABLE t (a INTEGER DEFAULT NOT NULL)', 'CREATE TABLE t (a INTEGER DEFAULT NOT ?)'],
      ['sqlite', 'CREATE TABLE t (a INTEGER DEFAULT NOT NULL)', 'CREATE TABLE t (a INTEGER DEFAULT ? ?)'],
      ['postgres', 'ALTER TABLE t ALTER COLUMN b SET DEFAULT NOT NULL', 'ALTER TABLE t ALTER COLUMN b SET DEFAULT NOT ?'],
      ['postgres', 'ALTER TABLE t ALTER COLUMN b TYPE boolean USING NOT NULL, ALTER COLUMN c SET NOT NULL', 'ALTER TABLE t ALTER COLUMN b TYPE boolean USING NOT ?, ALTER COLUMN c SET NOT ?'],
    ];
    for (const [dialect, sql, expected] of cases) {
      const n = read(sql, dialect);
      if (n.classification === 'withheld') assert.doesNotMatch(n.sql, /\bNULL\b/, `${dialect}: ${sql}`);
      else assert.equal(n.sql, expected, `${dialect}: ${sql}`);
    }
  });
});

describe('SC-1: what the rule for bare values leaves', () => {
  it('names: quoted, and words that only contain one', () => {
    for (const dialect of DIALECTS) {
      for (const sql of ['SELECT is_true, falsey, nullable FROM true_facts', 'SELECT NULLIF(a, b), COUNT(a) FROM t WHERE NOT a']) {
        assert.ok(!read(sql, dialect).sql.includes('?'), `${dialect}: ${read(sql, dialect).sql}`);
      }
    }
    assert.equal(read('SELECT `true` FROM t', 'mysql').sql, 'SELECT `true` FROM t');
    assert.equal(read('SELECT "true" FROM t', 'postgres').sql, 'SELECT "true" FROM t');
    assert.equal(read('SELECT `t`.`null` FROM t', 'mysql').sql, 'SELECT `t`.`null` FROM t');
    assert.equal(read('SELECT t."null" FROM t', 'postgres').sql, 'SELECT t."null" FROM t');
    assert.equal(read('SELECT t.[null] FROM t', 'sqlite').sql, 'SELECT t.[null] FROM t');
  });

  it('a cut input keeps a last word that starts none of them', () => {
    for (const dialect of DIALECTS) assert.equal(read('SELECT id FROM orders WHERE a = 1', dialect, 'SELECT id FROM orders'.length).sql, 'SELECT id FROM orders /* truncated */');
  });

  it('the other words of settings', () => {
    assert.equal(read('SET autocommit = ON', 'mysql').sql, 'SET autocommit = ON');
    assert.equal(read('SET enable_seqscan = off', 'postgres').sql, 'SET enable_seqscan = off');
    assert.equal(read('PRAGMA foreign_keys = ON', 'sqlite').sql, 'PRAGMA foreign_keys = ON');
  });
});

/**
 * SC-3, finding of the alpha.2 values assessment (2026-12-27): the rule kept NOT NULL where it took the text for column definitions, and in
 * CREATE TABLE … AS VALUES the first parentheses are a row of values. The rule has no exception any more: these pin that no position keeps the word.
 */
const KEPT = /\b(?:true|false|null)\b|\\/i;
const noneKept = (sql: string, dialect: SqlDialect) => {
  const n = read(sql, dialect);
  assert.doesNotMatch(n.sql, KEPT, `${dialect}: ${sql}`);
  return n;
};

describe('SC-3: a NULL in the rows of CREATE TABLE … AS VALUES', () => {
  const cases: Array<[SqlDialect[], string, string]> = [
    [DIALECTS, 'CREATE TABLE t AS VALUES (NOT NULL)', 'CREATE TABLE t AS VALUES (NOT ?)'],
    [DIALECTS, 'CREATE TABLE t AS VALUES (1, NOT NULL), (2, NOT TRUE)', 'CREATE TABLE t AS VALUES (?, NOT ?), (?, NOT ?)'],
    [DIALECTS, 'CREATE TABLE t AS VALUES (NOT NULL, NULL)', 'CREATE TABLE t AS VALUES (NOT ?, ?)'],
    [['postgres', 'sqlite'], 'CREATE TEMP TABLE t AS VALUES (NOT NULL)', 'CREATE TEMP TABLE t AS VALUES (NOT ?)'],
    [['postgres'], 'CREATE TABLE IF NOT EXISTS t AS VALUES (NOT NULL) WITH NO DATA', 'CREATE TABLE IF NOT EXISTS t ?'],
    [['mysql'], 'CREATE TABLE t AS VALUES ROW(NOT NULL)', 'CREATE TABLE t AS VALUES ROW(NOT ?)'],
    [['mysql'], 'CREATE TABLE t VALUES (NOT NULL)', 'CREATE TABLE t VALUES (NOT ?)'],
  ];
  for (const [dialects, sql, expected] of cases) for (const dialect of dialects) {
    it(`${dialect}: ${sql}`, () => {
      const n = noneKept(sql, dialect);
      assert.equal(n.sql, expected);
      assert.equal(n.classification, 'recognized');
      assert.equal(read(sql.replace('NULL', 'TRUE'), dialect).fingerprint, n.fingerprint, 'the fingerprint does not tell the value either');
    });
  }
});

describe('SC-1, SC-3: no position keeps an unquoted TRUE, FALSE or NULL', () => {
  it('words of the structure: NOT NULL in a definition, and ON DELETE or UPDATE SET NULL', () => {
    for (const dialect of DIALECTS) {
      for (const sql of [
        'CREATE TABLE t (a INTEGER NOT NULL, b VARCHAR(?) NOT NULL UNIQUE)',
        'CREATE TABLE t (a INTEGER, FOREIGN KEY (a) REFERENCES p (id) ON DELETE SET NULL ON UPDATE SET NULL)',
        'ALTER TABLE t ADD COLUMN a INTEGER NOT NULL',
      ]) assert.equal(noneKept(sql, dialect).sql, sql.replaceAll('NULL', '?'), dialect);
    }
    assert.equal(noneKept('ALTER TABLE t ALTER COLUMN a SET NOT NULL', 'postgres').sql, 'ALTER TABLE t ALTER COLUMN a SET NOT ?');
    assert.equal(noneKept('CREATE TABLE t (a INTEGER NOT NULL); SELECT NOT NULL', 'mysql').sql, 'CREATE TABLE t (a INTEGER NOT ?); SELECT NOT ?');
  });

  it('after a dot', () => {
    for (const dialect of DIALECTS) {
      assert.equal(noneKept('SELECT t.true, t.null FROM t', dialect).sql, 'SELECT t.?, t.? FROM t');
      assert.equal(noneKept('SELECT t . false FROM t', dialect).sql, 'SELECT t.? FROM t');
      noneKept('SELECT 1 .null', dialect);
      assert.equal(read('SELECT t.true', dialect, 'SELECT t.tr'.length).sql, 'SELECT t.? /* truncated */');
    }
  });

  it('\\N, which MariaDB and MySQL before 8.0 read as NULL', () => {
    for (const [sql, expected] of [
      ['SELECT \\N', 'SELECT ?'],
      ['SELECT id FROM t WHERE flag <=> \\N AND a = b', 'SELECT id FROM t WHERE flag <=> ? AND a = b'],
      ['INSERT INTO t (a, b) VALUES (1, \\N), (\\N, 2)', 'INSERT INTO t (a, b) VALUES (?, ?), ...'],
      ['SELECT \\Nalias', 'SELECT ?'],
    ] as const) assert.equal(noneKept(sql, 'mysql').sql, expected, sql);
    assert.equal(read('SELECT \\N', 'mysql').fingerprint, read('SELECT NULL', 'mysql').fingerprint);
    assert.equal(read('SELECT \\N FROM t', 'mysql', 'SELECT \\'.length).sql, 'SELECT ? /* truncated */');
  });

  it('random statements, in and around definitions', () => {
    const parts = ('CREATE|TABLE|ALTER|ADD|COLUMN|t|a|INTEGER|AS|VALUES|ROW|SELECT|WITH|NOT|DEFAULT|SET|ON|DELETE|UPDATE|CHECK|USING|REFERENCES|IS|(|(|)|)|,|,|;|.|1|=|::|?|' +
      'NULL|null|TRUE|False|NOT NULL|SET NULL|t.null|\\N').split('|');
    const heads = ['CREATE TABLE t (', 'CREATE TABLE t AS VALUES (', 'ALTER TABLE t ', 'CREATE TABLE t AS ', 'SELECT ', 'INSERT INTO t VALUES (', 'UPDATE t SET a = '];
    let seed = 20261227;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let recognized = 0;
    for (let i = 0; i < 30_000; i++) {
      let sql = heads[next(heads.length)] as string;
      for (let k = 2 + next(12); k > 0; k--) sql += `${parts[next(parts.length)]} `;
      if (noneKept(sql, DIALECTS[i % 3] as SqlDialect).classification === 'recognized') recognized++;
    }
    assert.ok(recognized > 3_000, `${recognized} statements were shown, the rest withheld`);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSQLOrbit, normalizeSql, MYSQL_CLIENT_ENCODING_REMOVED, SQLOrbit, SQLOrbitConfigError, type NormalizeOptions, type SQLOrbitOptions } from '@sqlorbit/core';
import { allOutputsOf, silentLogger } from './helpers';

/**
 * SRC-01, K-1: the UTF-8 declaration is removed. SQLOrbit cannot observe a MariaDB or MySQL connection's effective character set for the life of the connection,
 * so no option, method or check can make it read past a statement's first non-ASCII character. The design decision is an internal record.
 * Offline. The marker is a word placed after the first non-ASCII character: it is kept only if the text past that boundary is read.
 */
const M = 'zqk1marker';
const NOTE = '/* rest redacted: encoding not verified */';
const env = { NODE_ENV: 'test' };
const removed = (e: unknown) => e instanceof SQLOrbitConfigError && e.message.includes(MYSQL_CLIENT_ENCODING_REMOVED);
const my = (sql: string, extra: object = {}) => normalizeSql(sql, { dialect: 'mysql', ...extra } as NormalizeOptions);

// Non-ASCII characters of different kinds: Latin-1, the no-break space, the first and last of the BMP outside ASCII, CJK, an astral emoji, a lone surrogate.
const CHARS = ['é', ' ', '\u0080', '￿', '運', '\u{1f600}', '\ud800'];
// Statements with a non-ASCII character before the marker, in every place a value or name can stand.
const SHAPES = (c: string): string[] => [
  `SELECT '${c}' AS ${M}`,
  `SELECT a AS b${c}, c AS ${M} FROM t`,
  `SELECT a FROM t WHERE b = '${c}' AND ${M} = 1`,
  `INSERT INTO t (a, ${M}) VALUES ('${c}', 1)`.replace(`(a, ${M})`, `(a${c}, ${M})`),
  `UPDATE t SET a = '${c}', ${M} = 2 WHERE id = 1`,
  `SELECT 1 -- ${c}\n, ${M}`,
  `SELECT 1 /* ${c} */, ${M} FROM t`,
  `SELECT \`${c}\`, ${M} FROM t`,
  `SET NAMES utf8mb4; SELECT '${c}' AS ${M}`,
  `/*!40101 SET NAMES utf8mb4 */; SELECT '${c}', ${M}`,
];

describe('K-1: the removed configuration is refused, clearly', () => {
  for (const value of ['utf8', 'utf8mb4', 'latin1', true, 1, null, {}]) {
    it(`mysqlClientEncoding: ${JSON.stringify(value)} throws SQLOrbitConfigError`, () => {
      assert.throws(() => new SQLOrbit({ enabled: true, mysqlClientEncoding: value } as unknown as SQLOrbitOptions, silentLogger, env), removed);
    });
  }

  it('also when SQLOrbit is disabled, and through createSQLOrbit', () => {
    assert.throws(() => new SQLOrbit({ enabled: false, mysqlClientEncoding: 'utf8' } as unknown as SQLOrbitOptions, silentLogger, env), removed);
    assert.throws(() => createSQLOrbit({ enabled: true, mysqlClientEncoding: 'utf8' } as unknown as SQLOrbitOptions), removed);
  });

  it('an inherited property configures nothing, as for every option (SA-05): ignored, and the reading stays cut', () => {
    const inherited = Object.assign(Object.create({ mysqlClientEncoding: 'utf8' }) as SQLOrbitOptions, { enabled: true });
    const lens = new SQLOrbit(inherited, silentLogger, env);
    assert.equal(lens.mysqlClientEncodingEstablished, false);
    assert.equal(lens.record({ sql: `SELECT 'é' AS ${M}`, durationMs: 1, startedAt: 1, engine: 'mysql', source: 't' })?.info.sql, `SELECT ? ${NOTE}`);
    lens.close();
  });

  it('the message says what to do, and names the finding', () => {
    for (const part of ['no longer supported', 'Remove the call or option', 'first non-ASCII character', 'K-1', 'mysqlClientEncoding', 'declareMysqlClientEncoding', 'verifyMysql2ClientEncoding']) {
      assert.ok(MYSQL_CLIENT_ENCODING_REMOVED.includes(part), part);
    }
  });

  it('undefined is no setting, as before: nothing is declared and nothing throws', () => {
    const lens = new SQLOrbit({ enabled: true, mysqlClientEncoding: undefined }, silentLogger, env);
    assert.equal(lens.mysqlClientEncodingEstablished, false);
    lens.close();
  });
});

describe('K-1: no method restores the reading', () => {
  it('declareMysqlClientEncoding throws for any argument, enabled or not, and changes nothing', () => {
    for (const enabled of [true, false]) {
      const lens = new SQLOrbit({ enabled }, silentLogger, env);
      for (const arg of ['utf8', 'utf8mb4', undefined, 'latin1']) assert.throws(() => (lens.declareMysqlClientEncoding as (a: unknown) => void)(arg), removed);
      assert.equal(lens.mysqlClientEncodingEstablished, false);
      lens.close();
    }
  });

  it('after every attempt, a recorded non-ASCII statement is still cut', () => {
    const lens = new SQLOrbit({ enabled: true }, silentLogger, env);
    try {
      lens.declareMysqlClientEncoding('utf8');
    } catch {
      // expected
    }
    const e = lens.record({ sql: `SELECT 'café' AS ${M}`, durationMs: 1, startedAt: 1, engine: 'mariadb', source: 't' });
    assert.equal(e?.info.sql, `SELECT ? ${NOTE}`);
    assert.doesNotMatch(JSON.stringify(lens.snapshot()), new RegExp(M));
    lens.close();
  });

  it('the normalizer takes no encoding option: one passed anyway, under any name, is ignored', () => {
    for (const extra of [{ clientEncoding: 'utf8' }, { clientEncoding: 'utf8mb4' }, { mysqlClientEncoding: 'utf8' }, { encoding: 'utf8' }, { declared: true }]) {
      const n = my(`SELECT 'é' AS ${M}`, extra);
      assert.equal(n.sql, `SELECT ? ${NOTE}`, JSON.stringify(extra));
      assert.equal(n.encodingUnverified, true);
      assert.equal('changesClientEncoding' in n, false);
    }
  });
});

describe('K-1: MariaDB and MySQL text after the first non-ASCII character reaches no output', () => {
  it(`${CHARS.length} characters × ${SHAPES('x').length} shapes × 2 labels: cut, withheld, and absent from events, snapshot, details, fingerprints and the authenticated API`, async () => {
    for (const engine of ['mysql', 'mariadb']) {
      const all: string[] = [];
      for (const c of CHARS) {
        for (const sql of SHAPES(c)) {
          const n = my(sql);
          // Cut at the character, or withheld whole by the policy (a statement that starts with an executable comment): either way, nothing after it.
          assert.ok(n.sql.endsWith(NOTE) || n.sql.endsWith('/* statement withheld: not a recognized form */'), `${JSON.stringify(sql)} → ${n.sql}`);
          assert.equal(n.encodingUnverified, true);
          assert.equal(n.classification, 'withheld');
          assert.equal(n.patternsReadable, false);
          assert.doesNotMatch(n.sql, new RegExp(M));
          // The boundary character itself is not read either: the cut is before it.
          assert.ok(!n.sql.includes(c), `${JSON.stringify(sql)} kept the character: ${n.sql}`);
          all.push(sql);
        }
      }
      const out = await allOutputsOf(engine, all);
      assert.ok(!out.includes(M), `${engine}: the marker reached an output`);
      for (const c of CHARS) assert.ok(!out.includes(c), `${engine}: ${JSON.stringify(c)} reached an output`);
    }
  });

  it('the cut is exactly at the character: what precedes it is kept, the character is not', () => {
    for (const [sql, expected] of [
      [`SELECT aé FROM t`, `SELECT a ${NOTE}`],
      [`SELECT ab, c運, ${M} FROM t`, `SELECT ab, c ${NOTE}`],
      [`SELECT 1 AS x , ${M}`, `SELECT ? AS x ${NOTE}`],
    ] as Array<[string, string]>) assert.equal(my(sql).sql, expected, sql);
  });

  it('statements that differ only after the boundary share one fingerprint, whose text holds none of it', () => {
    const f = new Set([`SELECT a FROM t WHERE b = 'é' AND ${M} = 1`, `SELECT a FROM t WHERE b = 'é' AND other = 2`, `SELECT a FROM t WHERE b = 'ü' OR x IN (1, 2)`].map((s) => my(s)));
    assert.equal(new Set([...f].map((n) => n.fingerprint)).size, 1);
    assert.equal([...f][0]!.sql, `SELECT a FROM t WHERE b = ? ${NOTE}`);
  });

  it('a cut statement feeds no N+1 or repeated-query finding; the ASCII control does', () => {
    const run = (sql: string) => {
      const lens = new SQLOrbit({ enabled: true }, silentLogger, env);
      const ctx = lens.beginRequest('GET', '/list');
      lens.context.run(ctx, () => {
        for (let i = 0; i < 8; i++) lens.record({ sql, parameters: [i], durationMs: 1, startedAt: 1 + i, engine: 'mariadb', source: 't', context: ctx });
        for (let i = 0; i < 8; i++) lens.record({ sql, parameters: [1], durationMs: 1, startedAt: 20 + i, engine: 'mariadb', source: 't', context: ctx });
      });
      lens.endRequest(ctx, 200, '/list');
      const kinds = lens.snapshot().warnings.map((w) => w.kind);
      const summary = lens.snapshot().summary;
      lens.close();
      return { kinds, summary };
    };
    const ascii = run("SELECT a FROM t WHERE id = ? AND n = 'x'");
    assert.ok(ascii.kinds.includes('possible-n-plus-one') || ascii.kinds.includes('repeated-identical-query'), JSON.stringify(ascii.kinds));
    const cut = run("SELECT a FROM t WHERE id = ? AND n = 'é'");
    assert.deepEqual(cut.kinds.filter((k) => k === 'possible-n-plus-one' || k === 'repeated-identical-query'), []);
    assert.equal(cut.summary.totalQueries, 16, 'every statement is still counted');
  });

  it('counts, timing, slow detection, error categories and attribution are kept on cut statements', () => {
    const lens = new SQLOrbit({ enabled: true, slowQueryThresholdMs: 100 }, silentLogger, env);
    const ctx = lens.beginRequest('GET', '/x');
    lens.context.run(ctx, () => {
      lens.record({ sql: `SELECT 'é' AS ${M}`, durationMs: 250, startedAt: 1, engine: 'mysql', source: 't', context: ctx });
      lens.record({ sql: `SELECT 'é' FROM missing_${M}`, durationMs: 1, startedAt: 2, engine: 'mysql', source: 't', context: ctx, error: Object.assign(new Error('x'), { code: 'ER_NO_SUCH_TABLE', errno: 1146 }) });
    });
    lens.endRequest(ctx, 200, '/x');
    const s = lens.snapshot();
    assert.deepEqual([s.summary.totalQueries, s.summary.slowQueries, s.summary.errorQueries], [2, 1, 1]);
    const r = lens.request(ctx.id);
    assert.equal(r?.queries.length, 2);
    assert.equal(r?.queries[0]?.durationMs, 250);
    assert.equal(r?.queries[1]?.error?.category, 'missing-object');
    assert.equal(r?.queries[0]?.statementType ?? s.fingerprints[0]?.statementType, 'SELECT');
    assert.doesNotMatch(JSON.stringify([s, r]), new RegExp(M));
    lens.close();
  });
});

describe('K-1: negative controls', () => {
  it('ASCII statements are read whole, as before', () => {
    for (const [sql, expected] of [
      ["SELECT a, b FROM t WHERE c = 'x' AND d = 1", 'SELECT a, b FROM t WHERE c = ? AND d = ?'],
      ['INSERT INTO t (a, b) VALUES (1, 2)', 'INSERT INTO t (a, b) VALUES (?, ?)'],
      ["UPDATE t SET a = 'y' WHERE id = 3", 'UPDATE t SET a = ? WHERE id = ?'],
      ['SET NAMES utf8mb4', 'SET NAMES utf8mb4'],
      ['SET NAMES latin1', 'SET NAMES latin1'],
    ] as Array<[string, string]>) {
      const n = my(sql);
      assert.equal(n.sql, expected);
      assert.equal(n.encodingUnverified, false);
    }
  });

  it('PostgreSQL and SQLite read past non-ASCII characters, as before', () => {
    for (const dialect of ['postgres', 'sqlite'] as const) {
      const n = normalizeSql(`SELECT é AS b, '運' AS ${M} FROM t`, { dialect });
      assert.equal(n.sql, `SELECT é AS b, ? AS ${M} FROM t`, dialect);
      assert.equal(n.encodingUnverified, false);
    }
  });
});

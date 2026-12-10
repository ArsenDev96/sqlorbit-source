import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DashboardHandler, normalizeSql, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { assertTimeInProportion, makeLens } from './helpers';

/**
 * Independent review findings C1 to C4 (SQLite confidentiality, on top of an earlier development commit).
 *  - C1: SQLite reads "#name" as a parameter with the same Tcl-style "(…)" suffix as "$name": `#a(')` is one token.
 *    The normalizer read "#" as punctuation and the "'" in the suffix as a literal's start, so the real literal after
 *    it was kept as code.
 *  - C2: SQLite skips U+FEFF where a token starts, as whitespace (inside a word it is an identifier character). The
 *    normalizer read `\uFEFF424242` as one word and kept the number; `\uFEFF$a(')` hid a parameter's suffix (C1).
 *  - C3: `VACUUM [schema] INTO "x"`: the operand is an expression, so on DQS builds "x" is the file name as a string.
 *  - C4: `ATTACH expr AS expr [KEY expr]`, `DETACH expr`: SQLite turns a bare identifier operand into a string
 *    whatever its quoting and whatever the build, so `AS "x"`, `AS x`, `KEY k`, `[f]` are all values.
 * VACUUM, ATTACH and DETACH are only prepared and EXPLAINed here, never run.
 */
const sqlite = (s: string) => normalizeSql(s, { dialect: 'sqlite' });
const MARK = 'LEAKMARK';
// A numeric value: digits that cannot appear by chance in a 16-hex-digit fingerprint or an id.
const NUM = '918273645';

// [statement, normalized SQL]
const C1: Array<[string, string]> = [
  [`SELECT #a(') AS x, '${MARK}' AS y -- ')`, 'SELECT /* rest redacted: ambiguous quoting */'],
  [`SELECT #a(') , '${MARK}' , '`, 'SELECT /* rest redacted: ambiguous quoting */'],
  [`SELECT #a::b(') , '${MARK}' -- ')`, 'SELECT /* rest redacted: ambiguous quoting */'],
  [`SELECT #a("), "${MARK}" -- ")`, 'SELECT /* rest redacted: ambiguous quoting */'],
  [`SELECT * FROM t WHERE a = #p AND b = '${MARK}'`, 'SELECT * FROM t WHERE a = ? AND b = ?'],
  [`SELECT #a(b), '${MARK}'`, 'SELECT ?, ?'],
  [`SELECT #a::b, #1, '${MARK}'`, 'SELECT ?, ?, ?'],
  [`INSERT INTO t ("nA") VALUES (#v)`, 'INSERT INTO t ("nA") VALUES (?)'],
];

const C2: Array<[string, string]> = [
  [`SELECT \uFEFF${NUM} AS v`, 'SELECT ? AS v'],
  [`SELECT \uFEFF0x${NUM}, \uFEFF${NUM}e3, \uFEFF.${NUM}, -\uFEFF${NUM}`, 'SELECT ?, ?, ?, ?'],
  [`SELECT * FROM t WHERE a = \uFEFF${NUM}`, 'SELECT * FROM t WHERE a = ?'],
  [`SELECT ?1\uFEFF${NUM}`, 'SELECT ? ?'],
  [`SELECT \uFEFF$a(') AS x, '${MARK}' AS y -- ')`, 'SELECT /* rest redacted: ambiguous quoting */'],
  [`SELECT \uFEFF"${MARK}"`, 'SELECT ?'],
  ['\uFEFFSELECT 1', 'SELECT ?'],
  ['\uFEFFINSERT INTO t ("nA") VALUES (1)', 'INSERT INTO t ("nA") VALUES (?)'],
  // Inside a word, parameter or number U+FEFF is an identifier character, as in SQLite.
  ['SELECT a\uFEFFb FROM t', 'SELECT a\uFEFFb FROM t'],
  ['SELECT a\uFEFF FROM t', 'SELECT a\uFEFF FROM t'],
  ['SELECT 1\uFEFF', 'SELECT ?'],
  ['SELECT $a\uFEFF', 'SELECT ?'],
  // U+00A0 is an identifier character everywhere (unchanged): SQLite reads this as a column named " 24680".
  ['SELECT \u00A024680', 'SELECT \u00A024680'],
  ['SELECT a\u00A0b FROM t', 'SELECT a\u00A0b FROM t'],
];

const C3: Array<[string, string]> = [
  [`VACUUM INTO "${MARK}"`, 'VACUUM INTO ?'],
  [`VACUUM main INTO "${MARK}"`, 'VACUUM main INTO ?'],
  [`VACUUM "main" INTO "${MARK}"`, 'VACUUM ? INTO ?'],
  [`VACUUM 'main' INTO "${MARK}"`, 'VACUUM ? INTO ?'],
  // The whole operand is one value (failed-query confidentiality, layer 1).
  [`VACUUM INTO "${MARK}"."db"`, 'VACUUM INTO ?'],
  [`VACUUM INTO "/tmp/" || "${MARK}"`, 'VACUUM INTO ?'],
  [`VACUUM INTO (SELECT "${MARK}" FROM "t")`, 'VACUUM INTO ?'],
  [`VACUUM INTO ${MARK}`, 'VACUUM INTO ?'],
  [`VACUUM INTO [${MARK}]`, 'VACUUM INTO ?'],
  [`VACUUM main INTO \`${MARK}\``, 'VACUUM main INTO ?'],
  [`EXPLAIN VACUUM INTO [${MARK}]`, 'EXPLAIN VACUUM INTO ?'],
  [`EXPLAIN VACUUM INTO "${MARK}"`, 'EXPLAIN VACUUM INTO ?'],
  [`EXPLAIN QUERY PLAN VACUUM INTO "${MARK}"`, 'EXPLAIN QUERY PLAN VACUUM INTO ?'],
  [`\uFEFFVACUUM INTO "${MARK}"`, 'VACUUM INTO ?'],
];

const C4: Array<[string, string]> = [
  [`ATTACH 'f' AS "${MARK}"`, 'ATTACH ? AS ?'],
  [`ATTACH DATABASE 'f' AS "${MARK}"`, 'ATTACH DATABASE ? AS ?'],
  [`ATTACH "${MARK}" AS x`, 'ATTACH ? AS ?'],
  [`ATTACH ${MARK} AS x`, 'ATTACH ? AS ?'],
  [`ATTACH 'f' AS ${MARK}`, 'ATTACH ? AS ?'],
  [`ATTACH [${MARK}] AS \`${MARK}\``, 'ATTACH ? AS ?'],
  [`ATTACH 'f' AS x KEY "${MARK}"`, 'ATTACH ? AS ? KEY ?'],
  [`ATTACH 'f' AS x KEY ${MARK}`, 'ATTACH ? AS ? KEY ?'],
  [`ATTACH 'f' AS 'a' || "${MARK}"`, 'ATTACH ? AS ?'],
  [`ATTACH 'f' AS "a"."${MARK}"`, 'ATTACH ? AS ?'],
  [`ATTACH lower("${MARK}") AS x`, 'ATTACH ? AS ?'],
  [`ATTACH (SELECT "${MARK}") AS x`, 'ATTACH ? AS ?'],
  [`ATTACH ? AS ?`, 'ATTACH ? AS ?'],
  [`DETACH "${MARK}"`, 'DETACH ?'],
  [`DETACH ${MARK}`, 'DETACH ?'],
  [`DETACH DATABASE ${MARK}`, 'DETACH DATABASE ?'],
  [`EXPLAIN ATTACH 'f' AS "${MARK}"`, 'EXPLAIN ATTACH ? AS ?'],
  [`explain query plan attach 'f' as ${MARK}`, 'EXPLAIN query plan attach ? AS ?'],
];

const ALL = [...C1, ...C2, ...C3, ...C4];

describe('normalizeSql: SQLite C1 to C4', () => {
  for (const [name, cases] of [['C1: #name parameters', C1], ['C2: U+FEFF at token boundaries', C2], ['C3: VACUUM INTO', C3], ['C4: ATTACH / DETACH', C4]] as const) {
    it(name, () => {
      for (const [sql, expected] of cases) {
        const out = sqlite(sql).sql;
        assert.equal(out, expected, JSON.stringify(sql));
        assert.ok(!out.includes(MARK) && !out.includes(NUM), `${JSON.stringify(sql)} -> ${JSON.stringify(out)}`);
      }
    });
  }

  it('the command rules end with their statement and need the statement start', () => {
    assert.equal(sqlite(`ATTACH 'f' AS x; INSERT INTO t ("nA") VALUES (1)`).sql, 'ATTACH ? AS ?; INSERT INTO t ("nA") VALUES (?)');
    assert.equal(sqlite(`VACUUM INTO 'f'; SELECT "a"."b" FROM "t"`).sql, 'VACUUM INTO ?; SELECT "a"."b" FROM "t"');
    // Tables and columns named like the commands are untouched.
    assert.equal(sqlite(`INSERT INTO attach ("nA") VALUES (1)`).sql, 'INSERT INTO attach ("nA") VALUES (?)');
    assert.equal(sqlite(`CREATE TABLE vacuum ("nA", detach)`).sql, 'CREATE TABLE vacuum ("nA", detach)');
    assert.equal(sqlite(`SELECT attach, vacuum FROM "t" AS "u"`).sql, 'SELECT attach, vacuum FROM "t" AS "u"');
    assert.equal(sqlite(`SELECT a FROM t WHERE vacuum INTO "x"`).sql, 'SELECT a FROM t WHERE vacuum INTO "x"');
  });

  it('keeps the earlier corrections (SRC-01, RG-1 / RG-2, F2 to F6)', () => {
    const cases: Array<[string, string]> = [
      [`SELECT key("x") AS v FROM t`, 'SELECT KEY(?) AS v FROM t'],
      [`INSERT INTO key ("nmA", "nmB") VALUES ('x', 'y')`, 'INSERT INTO KEY ("nmA", "nmB") VALUES (?, ?)'],
      [`SELECT * FROM t JOIN u AS key USING ("nmA")`, 'SELECT * FROM t JOIN u AS KEY USING ("nmA")'],
      [`CREATE TABLE c (nA INTEGER, PRIMARY KEY ("nA" AUTOINCREMENT))`, 'CREATE TABLE c (nA INTEGER, PRIMARY KEY ("nA" AUTOINCREMENT))'],
      [`INSERT INTO t (a, (REFERENCES p ("x"))) VALUES (1)`, 'INSERT INTO t (a, (REFERENCES p (?))) VALUES (?)'],
      [`SELECT $a('x')`, 'SELECT /* rest redacted: ambiguous quoting */'],
      [`SELECT @a, :b, $c, ?1`, 'SELECT ?, ?, ?, ?'],
    ];
    for (const [sql, expected] of cases) assert.equal(sqlite(sql).sql, expected, sql);
  });

  it('other dialects are unchanged: "#" is a MySQL comment and a PostgreSQL operator', () => {
    assert.equal(normalizeSql(`SELECT 1 # '${MARK}'`, { dialect: 'mysql' }).sql, 'SELECT ?');
    assert.equal(normalizeSql(`SELECT a # b FROM t`, { dialect: 'postgres' }).sql, 'SELECT a # b FROM t');
    assert.equal(normalizeSql(`ATTACH 'f' AS "x"`, { dialect: 'postgres' }).sql, 'ATTACH /* statement withheld: not a recognized form */');
  });

  it('unquoted, [...] and `...` VACUUM INTO operands SQLite rejects are no longer kept (formerly a documented limitation)', () => {
    for (const operand of ['hunter2', '[hunter2]', '`hunter2`', 'hunter2.db', 'lower(hunter2)']) {
      assert.equal(sqlite(`VACUUM INTO ${operand}`).sql, 'VACUUM INTO ?', operand);
      assert.equal(sqlite(`EXPLAIN QUERY PLAN VACUUM temp INTO ${operand}`).sql, 'EXPLAIN QUERY PLAN VACUUM temp INTO ?', operand);
    }
  });

  const FRAGMENTS = ['#a(', '#a::b(', '#a(b', '\uFEFF', '\uFEFF1', '\uFEFF#a(', 'ATTACH x AS "y" KEY z ', 'VACUUM INTO "x"; '];
  const repeated = (f: string, chars: number) => `SELECT ${f.repeat(Math.ceil(chars / f.length))}`;

  /**
   * Characters and elements the normalizer touches through the built-ins it scans with. The count is the same on every run and every machine, so CPU load cannot fail it,
   * and it sees a rescan too cheap to time. A plain loop over an array costs it nothing: the timed test below covers that.
   */
  const workOf = (sql: string): number => {
    let work = 0;
    type Cost = (self: { length: number }, args: unknown[], result: unknown) => number;
    const meter = (proto: object, name: string, cost: Cost): (() => void) => {
      const target = proto as Record<string, (...args: unknown[]) => unknown>;
      const original = target[name]!;
      target[name] = function (this: { length: number }, ...args: unknown[]) {
        const result = original.apply(this, args);
        work += cost(this, args, result);
        return result;
      };
      return () => {
        target[name] = original;
      };
    };
    const whole: Cost = (self) => self.length;
    const returned: Cost = (_, __, result) => (result as { length: number }).length;
    // What was walked, not the string it was walked in: a short slice of a long statement costs its own length.
    const scanned: Cost = (self, args, result) => ((result as number) < 0 ? self.length : (result as number)) - Number(args[1] ?? 0);
    const restore = [
      meter(String.prototype, 'charCodeAt', () => 1),
      meter(String.prototype, 'slice', returned),
      meter(String.prototype, 'indexOf', scanned),
      meter(String.prototype, 'lastIndexOf', whole),
      meter(String.prototype, 'includes', whole),
      meter(String.prototype, 'split', whole),
      meter(String.prototype, 'toLowerCase', whole),
      meter(String.prototype, 'toUpperCase', whole),
      meter(Array.prototype, 'push', (_, args) => args.length),
      meter(Array.prototype, 'slice', returned),
      meter(Array.prototype, 'filter', whole),
      meter(Array.prototype, 'map', whole),
      meter(Array.prototype, 'join', returned),
    ];
    try {
      sqlite(sql);
    } finally {
      for (const undo of restore) undo();
    }
    return work;
  };

  it('stays linear on repeated "#a(" and U+FEFF fragments', () => {
    for (const f of FRAGMENTS) {
      const name = JSON.stringify(f);
      // Both under the default input limit. Measured: 3.98 to 4.00 times the work for 4 times the input. Quadratic work is about 16 times.
      const small = workOf(repeated(f, 12_000));
      const large = workOf(repeated(f, 48_000));
      assert.equal(workOf(repeated(f, 48_000)), large, `${name}: the count must not vary`);
      // If the scanner stopped using these built-ins, the count would stop meaning anything.
      assert.ok(large >= 48_000, `${name}: only ${large} units counted for 48 000 characters`);
      assert.ok(large <= small * 4.5, `${name}: ${small} -> ${large} units`);

      // Over the limit the cut costs one more pass (measured: at most 2.08 times), and what lies past the limit costs nothing at all.
      const atLimit = workOf(repeated(f, 50_000));
      assert.ok(atLimit <= large * 3, `${name}: ${large} units under the limit, ${atLimit} over it`);
      assert.equal(workOf(repeated(f, 200_000)), atLimit, `${name}: input past the limit must cost nothing`);
    }
  });

  it('time on those fragments stays in proportion to the input, measured under the same load', () => {
    for (const f of FRAGMENTS) assertTimeInProportion(sqlite, repeated(f, 12_500), repeated(f, 50_000), JSON.stringify(f));
  });
});

describe('normalizeSql: SQLite differential for C1 to C4 (node:sqlite)', () => {
  type Sqlite = typeof import('node:sqlite');
  type Db = InstanceType<Sqlite['DatabaseSync']>;
  let mod: Sqlite | undefined;
  before(async () => {
    try {
      mod = await import('node:sqlite');
    } catch {
      mod = undefined;
    }
  });
  const withDb = <T>(dqs: boolean, fn: (db: Db) => T): T => {
    const db = new (mod as Sqlite).DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: dqs });
    try {
      db.exec('CREATE TABLE t(a, b)');
      return fn(db);
    } finally {
      db.close();
    }
  };
  /** The string operands SQLite compiled into the program of a VACUUM / ATTACH / DETACH, read from EXPLAIN only. */
  const explainedStrings = (dqs: boolean, sql: string): string[] | undefined => {
    assert.match(sql, /^EXPLAIN \uFEFF?(VACUUM|ATTACH|DETACH)\b/, 'only EXPLAIN is stepped');
    return withDb(dqs, (db) => {
      try {
        return (db.prepare(sql).all() as Array<{ p4: unknown }>).map((r) => r.p4).filter((p): p is string => typeof p === 'string');
      } catch {
        return undefined;
      }
    });
  };
  /** Whether SQLite compiles the statement; it is never stepped. */
  const prepares = (dqs: boolean, sql: string): boolean =>
    withDb(dqs, (db) => {
      try {
        db.prepare(sql);
        return true;
      } catch {
        return false;
      }
    });
  const values = (sql: string): unknown[] => withDb(true, (db) => (db.prepare(sql).all() as Array<Record<string, unknown>>).flatMap((r) => Object.values(r)));

  it('C1: SQLite reads #a(…) as one parameter and the next quote as a real literal', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    for (const sql of [`SELECT #a(') AS x, '${MARK}' AS y -- ')`, `SELECT #a::b(') AS x, '${MARK}' AS y -- ')`, `SELECT #a("), "${MARK}" -- ")`]) {
      const row = values(sql);
      assert.deepEqual([row[0], row[1]], [null, MARK], sql);
      assert.ok(!sqlite(sql).sql.includes(MARK), sql);
    }
    assert.deepEqual(values(`SELECT #p AS v`), [null], '#p is an unbound parameter');
  });

  it('C2: SQLite skips U+FEFF where a token starts and keeps it inside identifiers; U+00A0 is always an identifier character', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    assert.deepEqual(values(`SELECT \uFEFF${NUM} AS v, \uFEFF0x${NUM} AS w, \uFEFF${NUM}e3 AS x`), [Number(NUM), Number(`0x${NUM}`), Number(NUM) * 1000]);
    assert.deepEqual(values(`SELECT \uFEFF"${MARK}" AS v`), [MARK]);
    assert.deepEqual(values(`SELECT \uFEFF$a(') AS x, '${MARK}' AS y -- ')`), [null, MARK]);
    assert.deepEqual(values('\uFEFFSELECT 7331 AS v'), [7331]);
    for (const sql of [`SELECT \uFEFF${NUM} AS v`, `SELECT \uFEFF"${MARK}" AS v`, `SELECT \uFEFF$a(') AS x, '${MARK}' AS y -- ')`]) {
      assert.ok(!sqlite(sql).sql.includes(MARK) && !sqlite(sql).sql.includes(NUM), sql);
    }
    // Identifier characters: SQLite resolves these as column names, and the normalizer keeps them.
    withDb(false, (db) => {
      db.exec('CREATE TABLE ids("a\uFEFFb", "\u00A0x")');
      for (const sql of ['SELECT a\uFEFFb, \u00A0x FROM ids']) {
        db.prepare(sql).all();
        assert.equal(sqlite(sql).sql, sql);
      }
      assert.throws(() => db.prepare('SELECT \u00A024680'), /no such column/);
      assert.throws(() => db.prepare('SELECT 1\uFEFF'), /unrecognized token/);
    });
  });

  it('C3: VACUUM INTO compiles a double-quoted operand as a string on DQS builds and rejects it as a column otherwise', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    for (const [sql] of C3) {
      const explain = sql.startsWith('EXPLAIN') ? sql.replace(/^EXPLAIN (QUERY PLAN )?/, 'EXPLAIN ') : `EXPLAIN ${sql.replace(/^\uFEFF/, '')}`;
      // The subquery's FROM "t" is a table, and "x"."db" a qualified column: covered after the loop. Bare, [...] and
      // `...` operands are columns SQLite rejects in both modes: checked in the next loop.
      if (explain.includes('SELECT') || explain.includes('"."') || !sql.includes(`"${MARK}"`)) continue;
      const strings = explainedStrings(true, explain);
      assert.ok(strings?.some((s) => s.includes(MARK)), `SQLite (DQS on) did not compile the marker as a string: ${explain}`);
      assert.equal(prepares(false, explain.replace(/^EXPLAIN /, '')), false, `SQLite (DQS off) accepts ${sql}`);
      assert.ok(!sqlite(sql).sql.includes(MARK), sql);
    }
    assert.ok(explainedStrings(true, `EXPLAIN VACUUM INTO (SELECT "${MARK}" FROM t)`)?.some((s) => s.includes(MARK)));
    assert.equal(explainedStrings(true, `EXPLAIN VACUUM INTO "${MARK}"."db"`), undefined, 'a qualified operand is a column SQLite rejects');
    // Unquoted, [...] and `...` operands are column references: rejected with and without DQS, and still redacted
    // (a failed statement's SQL is withheld anyway; this rule also holds where the failure is not reported).
    for (const [sql, expected] of C3) {
      if (sql.includes(`"${MARK}"`)) continue;
      const bare = sql.replace(/^EXPLAIN /, '');
      assert.ok(!prepares(true, bare) && !prepares(false, bare), sql);
      assert.equal(sqlite(sql).sql, expected, sql);
    }
    for (const sql of ['VACUUM INTO hunter2', 'VACUUM INTO [hunter2]', 'VACUUM INTO `hunter2`']) {
      assert.ok(!prepares(true, sql) && !prepares(false, sql), sql);
      assert.equal(sqlite(sql).sql, 'VACUUM INTO ?', sql);
    }
  });

  it('C4: ATTACH / DETACH compile every bare identifier operand as a string, with and without DQS', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    for (const [sql] of C4) {
      if (!sql.includes(MARK)) continue;
      const explain = /^explain/i.test(sql) ? sql.replace(/^explain (query plan )?/i, 'EXPLAIN ').replace(/attach/, 'ATTACH') : `EXPLAIN ${sql}`;
      for (const dqs of [true, false]) {
        const strings = explainedStrings(dqs, explain);
        // A marker inside a larger expression ("a"."x", 'a' || "x", lower("x")) is resolved as a column instead.
        const nested = /\."|\|\||\(/.test(sql);
        if (nested && !strings) continue;
        assert.ok(strings?.some((s) => s.includes(MARK)), `SQLite (DQS ${dqs ? 'on' : 'off'}) did not compile the marker as a string: ${explain}`);
      }
      assert.ok(!sqlite(sql).sql.includes(MARK), sql);
    }
  });

  it('seeded VACUUM / ATTACH / DETACH / #name / U+FEFF statements: no value SQLite compiles or returns is kept (seed 20261102, 1500 statements)', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    let s = 20261102;
    const rnd = () => {
      s = (s + 0x6d2b79f5) | 0;
      let x = Math.imul(s ^ (s >>> 15), 1 | s);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)] as T;
    let n = 0;
    const bom = () => (rnd() < 0.4 ? '\uFEFF' : '');
    const operand = () => {
      const m = `${MARK}${n++}`;
      return bom() + pick([`"${m}"`, m, `[${m}]`, `\`${m}\``, `'${m}'`, `'a' || "${m}"`, `lower("${m}")`, `(SELECT "${m}")`, '?', ':p', '#p', `"${m}"."x"`]);
    };
    const templates = [
      () => `EXPLAIN ${bom()}ATTACH ${pick(['', 'DATABASE '])}${operand()} AS ${operand()}${rnd() < 0.5 ? ` KEY ${operand()}` : ''}`,
      () => `EXPLAIN ${bom()}DETACH ${pick(['', 'DATABASE '])}${operand()}`,
      () => `EXPLAIN VACUUM ${pick(['', 'main ', '"main" ', "'main' "])}INTO ${operand()}`,
      () => `SELECT ${bom()}${pick(['#', '$', '@', ':'])}a(') AS x, ${bom()}'${MARK}${n++}' AS y -- ')`,
      () => `SELECT ${bom()}${NUM}${n++} AS v, ${bom()}"${MARK}${n++}" AS w`,
    ];
    let evaluated = 0;
    let checked = 0;
    for (let i = 0; i < 1500; i++) {
      const sql = pick(templates)();
      const out = sqlite(sql).sql;
      const seen = new Set<string>();
      if (sql.startsWith('SELECT')) {
        try {
          for (const v of values(sql)) seen.add(String(v));
        } catch {
          // rejected: nothing is evaluated
        }
      } else {
        for (const dqs of [true, false]) for (const v of explainedStrings(dqs, sql) ?? []) seen.add(v);
      }
      for (const v of seen) {
        const marker = /LEAKMARK\d+|918273645\d*/.exec(v)?.[0];
        if (!marker) continue;
        evaluated++;
        assert.ok(!out.includes(marker), `${JSON.stringify(sql)} -> ${JSON.stringify(out)} keeps the value ${marker}`);
      }
      checked++;
    }
    assert.equal(checked, 1500);
    assert.ok(evaluated > 500, `only ${evaluated} values evaluated by SQLite`);
  });
});

describe('SQLite C1 to C4 at the collector and dashboard API boundaries', () => {
  const TOKEN = randomBytes(32).toString('base64url');
  const req = (route: DashboardRoute, param?: string): DashboardRequest => ({
    route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {},
    headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, ...(param ? { param } : {}),
  });

  it('no marker in stored events, analysis, fingerprint details, the request, or the authenticated API', async () => {
    const lens = makeLens({ slowQueryThresholdMs: 0 });
    const ctx = lens.beginRequest('POST', '/c1-c4');
    let clock = 1_700_000_000_000;
    const base = { parameters: [], durationMs: 1, engine: 'sqlite', source: 'better-sqlite3', context: ctx };
    for (const [sql] of ALL) {
      // Each statement both executed and rejected: the driver message carries the value too.
      const error = Object.assign(new Error(`no such column: "${MARK}" (${sql})`), { code: 'SQLITE_ERROR' });
      lens.record({ ...base, sql, startedAt: ++clock });
      lens.record({ ...base, sql, startedAt: ++clock, error });
    }
    lens.endRequest(ctx, 200, '/c1-c4');

    const events = lens.store.getEvents();
    assert.equal(events.length, ALL.length * 2);
    const leaks = (v: unknown) => {
      const text = JSON.stringify(v);
      return text.includes(MARK) || text.includes(NUM);
    };
    for (const event of events) {
      const { request: _r, ...rest } = event;
      assert.ok(!leaks(rest), JSON.stringify(rest));
    }
    // Executed statements keep their normalized shape; the SQL of failed ones is withheld.
    assert.deepEqual(
      [...new Set(events.filter((e) => e.success).map((e) => e.info.sql))].sort(),
      [...new Set(ALL.map(([, expected]) => expected))].sort(),
    );
    assert.deepEqual([...new Set(events.filter((e) => !e.success).map((e) => e.info.sql))], ['/* failed statements: SQL withheld */']);
    const snapshot = lens.snapshot();
    assert.ok(!leaks(snapshot));
    for (const fp of snapshot.fingerprints) assert.ok(!leaks(lens.fingerprint(fp.fingerprint)));
    assert.ok(!leaks(lens.request(ctx.id)));

    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined }, apiRateLimit: { burst: 1000, perSecond: 1000 } });
    const bodies = [await handler.handle(req('api-snapshot')), await handler.handle(req('api-request', ctx.id))];
    for (const fp of snapshot.fingerprints) bodies.push(await handler.handle(req('api-fingerprint', fp.fingerprint)));
    assert.equal(bodies.length, 2 + snapshot.fingerprints.length);
    for (const res of bodies) {
      assert.equal(res.status, 200);
      assert.ok(!leaks(res.body.toString()), res.body.toString().slice(0, 500));
    }
    lens.close();
  });
});

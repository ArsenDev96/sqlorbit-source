import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { DashboardHandler, normalizeSql, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { makeLens } from './helpers';

/**
 * SRC-01 follow-up (independent Phase 2 retest of an earlier development commit).
 *  - RG-1: a table named `key` (legal in SQLite) lost its quoted column list: `INSERT INTO key ("a")` became
 *    `INSERT INTO KEY (?)`, so different column lists shared one fingerprint.
 *  - RG-2: a join's USING (…) after an alias or table SQLOrbit treats as a keyword (`AS key`, `JOIN key`,
 *    `JOIN 'u'`) lost its column names the same way.
 *  - SRC-01-R: statements SQLite rejects kept double-quoted tokens as names: a list state that survived `;`
 *    (RS-1) or a nested group (RS-2), a USING (…) after an expression (RS-3), and `primary key(…)` /
 *    PRIMARY KEY (…) outside a CREATE TABLE body. SQLOrbit records failed statements, so their text must not
 *    keep values either.
 * The original SRC-01 cases (`SELECT key("x")`) must stay redacted throughout.
 */
const sqlite = (s: string) => normalizeSql(s, { dialect: 'sqlite' });
const MARK = 'LEAKMARK';

const SCHEMA = `
CREATE TABLE t(id INTEGER, a TEXT, k TEXT, nmA TEXT, nmB TEXT);
CREATE TABLE u(id INTEGER, k TEXT, nmA TEXT, nmB TEXT);
CREATE TABLE p(nmA TEXT, nmB TEXT, PRIMARY KEY(nmA, nmB));
CREATE TABLE key(nmA TEXT, nmB TEXT, id INTEGER);
CREATE INDEX ix_u ON u(nmA);
INSERT INTO t VALUES(1,'a','k','x','y');
INSERT INTO u VALUES(1,'k','x','y');
INSERT INTO p VALUES('x','y');
INSERT INTO key VALUES('x','y',1);`;

// Valid SQLite (accepted with double-quoted string literals disabled, so every double-quoted token is a name).
// [statement, names that must stay in the normalized SQL]
const VALID_NAMES: Array<[string, string[]]> = [
  [`INSERT INTO key ("nmA", "nmB") VALUES ('x', 'y')`, ['nmA', 'nmB']],
  [`INSERT INTO key ("nmB", "nmA") VALUES ('x', 'y')`, ['nmB', 'nmA']],
  [`INSERT INTO main.key ("nmA") VALUES ('x')`, ['nmA']],
  [`INSERT OR IGNORE INTO key ("nmA") VALUES ('x')`, ['nmA']],
  [`REPLACE INTO key ("nmB") VALUES ('y')`, ['nmB']],
  [`CREATE TEMP TABLE key ("nmA", "nmB")`, ['nmA', 'nmB']],
  [`CREATE TEMP TABLE key ("nmA")`, ['nmA']],
  [`CREATE TABLE r1 ("c1" REFERENCES key ("nmA"))`, ['c1', 'nmA']],
  [`SELECT * FROM t JOIN u AS key USING ("nmA")`, ['nmA']],
  [`SELECT * FROM t JOIN u AS key USING ("nmB")`, ['nmB']],
  [`SELECT * FROM t JOIN key USING ("nmA", "nmB")`, ['nmA', 'nmB']],
  [`SELECT * FROM t JOIN 'u' USING ("nmA")`, ['nmA']],
  [`SELECT * FROM t JOIN u AS window USING ("nmA")`, ['nmA']],
  [`SELECT * FROM t JOIN u desc USING ("nmA")`, ['nmA']],
  [`SELECT * FROM t JOIN u AS count USING ("nmA")`, ['nmA']],
  [`SELECT * FROM t JOIN u AS left USING ("nmA")`, ['nmA']],
  [`SELECT * FROM t JOIN u NOT INDEXED USING ("nmA")`, ['nmA']],
  [`SELECT * FROM t JOIN u INDEXED BY ix_u USING ("nmA")`, ['nmA']],
  [`SELECT * FROM t JOIN (SELECT nmA FROM u) USING ("nmA")`, ['nmA']],
  [`SELECT * FROM (SELECT 0 AS key) JOIN json_each('[1]') USING ("key")`, ['key']],
  [`SELECT * FROM t JOIN u USING ("nmA") JOIN p USING ("nmB")`, ['nmA', 'nmB']],
  [`CREATE TABLE b1 (nmA TEXT, nmB TEXT, PRIMARY KEY ("nmA", "nmB"))`, ['nmA', 'nmB']],
  [`CREATE TABLE b2 (nmA, CONSTRAINT "pk" PRIMARY KEY ("nmA" COLLATE NOCASE DESC))`, ['pk', 'nmA']],
  [`CREATE TABLE b3 (nmA, nmB, FOREIGN KEY ("nmA", "nmB") REFERENCES p ("nmA", "nmB") ON DELETE CASCADE)`, ['nmA', 'nmB']],
  [`CREATE TABLE b4 (nmA, PRIMARY/**/KEY ("nmA"))`, ['nmA']],
  [`CREATE TABLE b5 (nmA, PRIMARY\nKEY ("nmA"))`, ['nmA']],
  [`CREATE TABLE b6 ("c1" INTEGER PRIMARY KEY, "c2" VARCHAR(10) DEFAULT (1), "c3" AS (c1 * 2), "c4" REFERENCES p ("nmA") ON DELETE SET NULL ON UPDATE CASCADE, CHECK (c1 > 0)) WITHOUT ROWID`, ['c1', 'c2', 'c3', 'c4', 'nmA']],
  [`CREATE TABLE b7 ("c1"); INSERT INTO b7 ("c1") VALUES (1)`, ['c1']],
  [`CREATE TRIGGER tr1 AFTER INSERT ON t BEGIN INSERT INTO key ("nmA") VALUES ('z'); END`, ['nmA']],
];

// Value positions: with double-quoted string literals enabled, SQLite passes the token to key() as a string.
const VALUES_DQS = [
  `SELECT key("${MARK}") AS v FROM t`,
  `INSERT INTO key (nmA) SELECT key("${MARK}")`,
  `INSERT INTO key (nmA) VALUES (key("${MARK}"))`,
  `INSERT INTO main.key (nmA) VALUES (key("${MARK}"))`,
  `CREATE TABLE IF NOT EXISTS k2 AS SELECT key("${MARK}") AS v`,
  `SELECT * FROM t JOIN u USING (nmA) WHERE key("${MARK}") IS NOT NULL`,
  `SELECT * FROM t JOIN key USING (nmA) WHERE key.nmB <> key("${MARK}")`,
  `SELECT * FROM t JOIN u ON key("${MARK}") = u.k`,
  `WITH c AS (SELECT key("${MARK}") AS v) INSERT INTO key (nmA) SELECT v FROM c`,
  `UPDATE key SET nmA = key("${MARK}")`,
  `CREATE TABLE b8 (a, PRIMARY KEY (a)); INSERT INTO key (nmA) VALUES (key("${MARK}"))`,
];

// Statements SQLite rejects (with and without double-quoted string literals) whose double-quoted token must not survive.
const REJECTED: Array<[string, string]> = [
  [`INSERT INTO t (a; SELECT 1, "${MARK}1")`, 'RS-1: a statement end inside a column list'],
  [`INSERT INTO t ("a"; DELETE FROM t WHERE a = "${MARK}2")`, 'RS-1 variant'],
  [`INSERT INTO t (a, b VALUES (1, 2), "${MARK}3")`, 'RS-2: list state restored after a nested group'],
  [`INSERT INTO t (a, (b), "${MARK}4")`, 'RS-2 variant'],
  [`CREATE TABLE x1 ("a", b VALUES (1), "${MARK}5")`, 'RS-2 variant: CREATE TABLE body with query words'],
  [`CREATE TABLE x2 (a REFERENCES p ("${MARK}6", (1)))`, 'RS-2 variant: REFERENCES list with a group'],
  [`SELECT * FROM t WHERE a = "x" USING ("${MARK}7")`, 'RS-3: USING after an expression'],
  [`SELECT * FROM t JOIN u AS and USING ("${MARK}8")`, 'USING after a reserved word'],
  [`SELECT * FROM t JOIN u left USING ("${MARK}9")`, 'USING after LEFT without AS'],
  [`SELECT * FROM t JOIN u indexed USING ("${MARK}10")`, 'USING after INDEXED without AS'],
  [`SELECT primary key("${MARK}11")`, 'D01'],
  [`SELECT foreign key("${MARK}12")`, 'D02'],
  [`SELECT 1 FROM t PRIMARY KEY ("${MARK}13")`, 'D15'],
  [`CREATE TABLE d2 (a PRIMARY KEY ("${MARK}14"))`, 'D16: a column constraint takes no list'],
  [`INSERT INTO t ("${MARK}15", "${MARK}16"`, 'unterminated column list'],
  [`SELECT * FROM t WHERE EXISTS f("${MARK}17")`, 'EXISTS name ( outside IF NOT EXISTS'],
  [`SELECT 1 INTO x ("${MARK}18")`, 'INTO outside INSERT'],
  [`DROP TABLE x ("${MARK}19")`, 'TABLE outside CREATE'],
  [`INSERT INTO unique ("${MARK}20") VALUES (1)`, 'reserved word as a table name'],
  [`CREATE TABLE primary ("${MARK}21")`, 'reserved word as a table name'],
];

describe('normalizeSql: SQLite name lists after SRC-01 (RG-1, RG-2)', () => {
  it('keeps the quoted columns of a table named key and of a join USING list after keyword-like items', () => {
    for (const [sql, names] of VALID_NAMES) {
      const out = sqlite(sql).sql;
      // A trigger is withheld whole: there is nothing of it to keep, names included.
      if (/^\s*CREATE\s+(TEMP\s+)?TRIGGER/i.test(sql)) {
        assert.equal(out, 'CREATE TRIGGER /* statement withheld: not a recognized form */');
        continue;
      }
      for (const n of names) assert.ok(out.includes(`"${n}"`), `${JSON.stringify(sql)} -> ${JSON.stringify(out)} lost "${n}"`);
    }
    assert.equal(sqlite(`INSERT INTO key ("nmA", "nmB") VALUES ('x', 'y')`).sql, 'INSERT INTO KEY ("nmA", "nmB") VALUES (?, ?)');
    assert.equal(sqlite(`SELECT * FROM t JOIN u AS key USING ("nmA")`).sql, 'SELECT * FROM t JOIN u AS KEY USING ("nmA")');
    assert.equal(sqlite(`SELECT * FROM t JOIN key USING ("nmA")`).sql, 'SELECT * FROM t JOIN KEY USING ("nmA")');
  });

  it('separates statements that differ only in those column names', () => {
    const fp = (s: string) => sqlite(s).fingerprint;
    const pairs: Array<[string, string]> = [
      [`INSERT INTO key ("nmA", "nmB") VALUES (1, 2)`, `INSERT INTO key ("nmB", "nmA") VALUES (1, 2)`],
      [`CREATE TABLE key ("a")`, `CREATE TABLE key ("b")`],
      [`CREATE TABLE r (c REFERENCES key ("a"))`, `CREATE TABLE r (c REFERENCES key ("b"))`],
      [`SELECT * FROM t JOIN u AS key USING ("nmA")`, `SELECT * FROM t JOIN u AS key USING ("nmB")`],
      [`SELECT * FROM t JOIN key USING ("nmA")`, `SELECT * FROM t JOIN key USING ("nmB")`],
      [`SELECT * FROM t JOIN 'u' USING ("nmA")`, `SELECT * FROM t JOIN 'u' USING ("nmB")`],
    ];
    for (const [a, b] of pairs) assert.notEqual(fp(a), fp(b), `${a} | ${b}`);
    // SRC-01 stays fixed: a call's argument is a value, so the value does not split the fingerprint.
    assert.equal(fp(`SELECT key("one") FROM t`), fp(`SELECT key("two") FROM t`));
    assert.equal(fp(`INSERT INTO key (nmA) VALUES (key("one"))`), fp(`INSERT INTO key (nmA) VALUES (key("two"))`));
  });

  it('still redacts key(…) arguments next to the new name lists (SRC-01)', () => {
    const cases: Array<[string, string]> = [
      [`SELECT key("${MARK}") AS v FROM t`, 'SELECT KEY(?) AS v FROM t'],
      [`INSERT INTO key (a) SELECT key("${MARK}")`, 'INSERT INTO KEY (a) SELECT KEY(?)'],
      [`INSERT INTO key (key("${MARK}"))`, 'INSERT INTO KEY (KEY(?))'],
      [`CREATE TABLE key (a DEFAULT (key("${MARK}")))`, 'CREATE TABLE KEY (a DEFAULT (KEY(?)))'],
      [`CREATE TABLE key (a, PRIMARY KEY (key("${MARK}")))`, 'CREATE TABLE KEY (a, PRIMARY KEY (KEY(?)))'],
      [`SELECT * FROM t JOIN key USING (key("${MARK}"))`, 'SELECT * FROM t JOIN KEY USING (KEY(?))'],
      [`SELECT using("${MARK}")`, 'SELECT USING(?)'],
    ];
    for (const [sql, expected] of cases) assert.equal(sqlite(sql).sql, expected, sql);
  });
});

describe('normalizeSql: SQLite statements SQLite rejects keep no double-quoted values (SRC-01-R)', () => {
  it('redacts tokens that only a malformed list, USING or PRIMARY KEY made look like names', () => {
    for (const [sql, why] of REJECTED) {
      const out = sqlite(sql).sql;
      assert.ok(!out.includes(MARK), `${why}: ${JSON.stringify(sql)} -> ${JSON.stringify(out)}`);
    }
    assert.equal(sqlite(`INSERT INTO t (a; SELECT 1, "x")`).sql, 'INSERT INTO t (a; SELECT ?, ?)');
    assert.equal(sqlite(`INSERT INTO t (a, b VALUES (1, 2), "x")`).sql, 'INSERT INTO t (a, b VALUES (?, ?), ?)');
    assert.equal(sqlite(`SELECT * FROM t WHERE a = "x" USING ("y")`).sql, 'SELECT * FROM t WHERE a = ? USING (?)');
    // A malformed list gives back the names it kept before it broke, too.
    assert.equal(sqlite(`CREATE TABLE x ("a", b VALUES (1), "c")`).sql, 'CREATE TABLE /* statement withheld: not a recognized form */');
  });

  it('keeps well-formed structure: CREATE TABLE bodies with groups, multiple statements, triggers', () => {
    assert.equal(
      sqlite(`create table "t" ("id" integer primary key, "p" integer references "u" ("id"), constraint "ck" check ("id" > 0))`).sql,
      'CREATE TABLE "t" ("id" integer primary KEY, "p" integer references "u" ("id"), constraint "ck" check (? > ?))',
    );
    assert.equal(sqlite(`CREATE TABLE t ("a"); INSERT INTO t ("a") VALUES (1)`).sql, 'CREATE TABLE t ("a"); INSERT INTO t ("a") VALUES (?)');
  });

  it('documented limitation (LIMITATIONS.md): a syntactically valid name position SQLite rejects for a missing column is still kept', () => {
    assert.equal(sqlite(`CREATE TABLE d1 (a, PRIMARY KEY ("hunter2"))`).sql, 'CREATE TABLE d1 (a, PRIMARY KEY ("hunter2"))');
    assert.equal(sqlite(`SELECT "t"."hunter2" FROM t`).sql, 'SELECT "t"."hunter2" FROM t');
  });

  it('seeded value-position templates never keep a marker (seed 20261102, 400 statements)', () => {
    let s = 20261102;
    const rnd = () => {
      s = (s + 0x6d2b79f5) | 0;
      let x = Math.imul(s ^ (s >>> 15), 1 | s);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)] as T;
    let n = 0;
    const atom = () => (rnd() < 0.5 ? `"${MARK}${n++}"` : pick(["'s'", '1', 't.a', 'nmA']));
    const expr = (d: number): string => {
      if (d > 3) return atom();
      return pick([() => `key(${expr(d + 1)})`, () => `KEY (${expr(d + 1)}, ${atom()})`, () => `upper(${expr(d + 1)})`, () => `(${expr(d + 1)})`, () => `${expr(d + 1)} || ${atom()}`, atom])();
    };
    const item = () => pick(['u', 'u AS v', 'u AS key', 'key', "'u'", 'main.key', '(SELECT nmA FROM u)', 'u AS window', 'u desc']);
    const templates = [
      () => `SELECT ${expr(0)} AS v FROM t JOIN ${item()} USING ("nmA") WHERE ${expr(0)} IS NOT NULL`,
      () => `INSERT INTO key ("nmA", "nmB") VALUES (${expr(0)}, ${expr(0)})`,
      () => `INSERT INTO main.key ("nmA") SELECT ${expr(0)}`,
      () => `CREATE TABLE key ("nmA" DEFAULT (${expr(0)}), CHECK (${expr(0)}))`,
      () => `UPDATE key SET nmA = ${expr(0)} WHERE ${expr(0)}`,
    ];
    for (let i = 0; i < 400; i++) {
      const sql = pick(templates)();
      const out = sqlite(sql).sql;
      assert.ok(!out.includes(MARK), `${JSON.stringify(sql)} -> ${JSON.stringify(out)}`);
      assert.ok(out.includes('"nmA"') || !sql.includes('"nmA"'), `name lost: ${JSON.stringify(sql)} -> ${JSON.stringify(out)}`);
    }
  });
});

describe('normalizeSql: SQLite differential for the follow-up (node:sqlite)', () => {
  type Sqlite = typeof import('node:sqlite');
  let mod: Sqlite | undefined;
  before(async () => {
    try {
      mod = await import('node:sqlite');
    } catch {
      mod = undefined;
    }
  });
  const open = (dqs: boolean, seen: unknown[] = [], schema = SCHEMA) => {
    const db = new (mod as Sqlite).DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: dqs });
    const fn = (...args: SQLOutputValue[]): SQLInputValue => {
      seen.push(...args);
      return (args.length ? args[args.length - 1] : null) as SQLInputValue;
    };
    db.function('key', { varargs: true, deterministic: true }, fn);
    db.exec(schema);
    return db;
  };
  const accepts = (dqs: boolean, sql: string, seen: unknown[] = [], schema = SCHEMA) => {
    const db = open(dqs, seen, schema);
    try {
      db.exec(sql);
      return true;
    } catch {
      return false;
    } finally {
      db.close();
    }
  };

  // The normalizer's KEYWORDS (normalize.ts) and every SQLite keyword: as a table name and as a join item's alias,
  // SQLOrbit keeps the following quoted column exactly when SQLite accepts the statement.
  const WORDS = [
    ...new Set(
      (
        'select from where and or not in is null like between exists as on join inner left right outer full cross natural using group by order having limit offset union all distinct insert into values value update set delete replace ignore duplicate key case when then else end asc desc with recursive for share lock mode start transaction commit rollback savepoint release begin create alter drop truncate table index view returning default true false interval escape over partition rows range window lateral show describe explain call do if regexp rlike div mod xor straight_join sql_calc_found_rows high_priority low_priority delayed quick nowait skip locked of count sum avg min max coalesce cast convert ' +
        'abort action add after all alter always analyze and as asc attach autoincrement before begin between by cascade case cast check collate column commit conflict constraint create cross current current_date current_time current_timestamp database default deferrable deferred delete desc detach distinct do drop each else end escape except exclude exclusive exists explain fail filter first following for foreign from full generated glob group groups having if ignore immediate in index indexed initially inner insert instead intersect into is isnull join key last left like limit match materialized natural no not nothing notnull null nulls of offset on or order others outer over partition plan pragma preceding primary query raise range recursive references regexp reindex release rename replace restrict returning right rollback row rows savepoint select set table temp temporary then ties to transaction trigger unbounded union unique update using vacuum values view virtual when where window with without'
      ).split(' '),
    ),
  ];

  it('table names: keeps INSERT INTO w ("a") / CREATE TABLE w ("a") columns exactly when SQLite accepts w', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    const mismatches: string[] = [];
    for (const w of WORDS) {
      // An empty database: the shared schema already has a table named key.
      const ok = accepts(false, `CREATE TABLE ${w} ("a"); INSERT INTO ${w} ("a") VALUES (1)`, [], '');
      const kept = sqlite(`INSERT INTO ${w} ("a") VALUES (1)`).sql.includes('"a"') && sqlite(`CREATE TABLE ${w} ("a")`).sql.includes('"a"');
      if (ok !== kept) mismatches.push(`${w}: sqlite ${ok ? 'accepts' : 'rejects'}, normalizer ${kept ? 'keeps' : 'redacts'}`);
    }
    assert.deepEqual(mismatches, []);
  });

  it('join aliases: keeps USING ("nmA") after `u AS w` / `u w` exactly when SQLite accepts the join', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    const mismatches: string[] = [];
    for (const w of WORDS) {
      for (const sql of [`SELECT * FROM t JOIN u AS ${w} USING ("nmA")`, `SELECT * FROM t JOIN u ${w} USING ("nmA")`]) {
        const ok = accepts(false, sql);
        const kept = sqlite(sql).sql.includes('"nmA"');
        if (ok !== kept) mismatches.push(`${sql}: sqlite ${ok ? 'accepts' : 'rejects'}, normalizer ${kept ? 'keeps' : 'redacts'}`);
      }
    }
    assert.deepEqual(mismatches, []);
  });

  it('valid statements: SQLite accepts them as names (DQS off) and their names are kept', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    for (const [sql, names] of VALID_NAMES) {
      assert.ok(accepts(false, sql), `SQLite rejects ${sql}`);
      const out = sqlite(sql).sql;
      if (/^\s*CREATE\s+(TEMP\s+)?TRIGGER/i.test(sql)) continue;
      for (const n of names) assert.ok(out.includes(`"${n}"`), `${sql} -> ${out}`);
    }
  });

  it('value positions: SQLite (DQS on) passes the marker to key() as a string, and the normalized SQL never holds it', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    for (const sql of VALUES_DQS) {
      const seen: unknown[] = [];
      assert.ok(accepts(true, sql, seen), `SQLite (DQS on) rejects ${sql}`);
      assert.ok(seen.some((v) => typeof v === 'string' && v.includes(MARK)), `key() never saw the marker: ${sql}`);
      assert.ok(!sqlite(sql).sql.includes(MARK), `${sql} -> ${sqlite(sql).sql}`);
    }
  });

  it('rejected statements: SQLite rejects them with and without DQS, and no marker survives', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    for (const [sql, why] of REJECTED) {
      assert.ok(!accepts(false, sql) && !accepts(true, sql), `${why}: SQLite accepts ${sql}`);
      assert.ok(!sqlite(sql).sql.includes(MARK), `${why}: ${sql}`);
    }
  });
});

describe('SQLite follow-up cases at the collector and dashboard API boundaries', () => {
  const TOKEN = randomBytes(32).toString('base64url');
  const req = (route: DashboardRoute, param?: string): DashboardRequest => ({
    route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {},
    headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, ...(param ? { param } : {}),
  });

  it('rejected statements leave no marker; RG statements keep separate fingerprints and their names', async () => {
    const lens = makeLens({ slowQueryThresholdMs: 0 });
    const ctx = lens.beginRequest('GET', '/followup');
    let clock = 1_700_000_000_000;
    const base = { parameters: [], durationMs: 1, engine: 'sqlite', source: 'better-sqlite3', context: ctx };
    for (const [sql] of REJECTED) {
      const error = Object.assign(new Error(`near "x": syntax error (${sql})`), { code: 'SQLITE_ERROR' });
      lens.record({ ...base, sql, startedAt: ++clock, error });
    }
    for (const sql of VALUES_DQS) lens.record({ ...base, sql, startedAt: ++clock });
    const rg = [`INSERT INTO key ("nmA", "nmB") VALUES ('x', 'y')`, `INSERT INTO key ("nmB", "nmA") VALUES ('x', 'y')`, `SELECT * FROM t JOIN u AS key USING ("nmA")`, `SELECT * FROM t JOIN u AS key USING ("nmB")`];
    for (const sql of rg) lens.record({ ...base, sql, startedAt: ++clock });
    lens.endRequest(ctx, 200, '/followup');

    const events = lens.store.getEvents();
    assert.equal(events.length, REJECTED.length + VALUES_DQS.length + rg.length);
    assert.ok(!JSON.stringify(events.map(({ request: _r, ...e }) => e)).includes(MARK));
    const snapshot = lens.snapshot();
    assert.ok(!JSON.stringify(snapshot).includes(MARK));
    for (const fp of snapshot.fingerprints) assert.ok(!JSON.stringify(lens.fingerprint(fp.fingerprint)).includes(MARK));
    assert.ok(!JSON.stringify(lens.request(ctx.id)).includes(MARK));

    const rgEvents = events.slice(-rg.length);
    assert.equal(new Set(rgEvents.map((e) => e.info.fingerprint)).size, rg.length, 'each RG statement keeps its own fingerprint');
    assert.deepEqual(
      rgEvents.map((e) => e.info.sql),
      ['INSERT INTO KEY ("nmA", "nmB") VALUES (?, ?)', 'INSERT INTO KEY ("nmB", "nmA") VALUES (?, ?)', 'SELECT * FROM t JOIN u AS KEY USING ("nmA")', 'SELECT * FROM t JOIN u AS KEY USING ("nmB")'],
    );

    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined }, apiRateLimit: { burst: 1000, perSecond: 1000 } });
    const bodies = [await handler.handle(req('api-snapshot')), await handler.handle(req('api-request', ctx.id))];
    for (const fp of snapshot.fingerprints) bodies.push(await handler.handle(req('api-fingerprint', fp.fingerprint)));
    for (const res of bodies) {
      assert.equal(res.status, 200);
      assert.ok(!res.body.toString().includes(MARK));
    }
    // The dashboard shows the restored column names.
    const details = await handler.handle(req('api-fingerprint', rgEvents[1]?.info.fingerprint));
    assert.equal(details.status, 200);
    assert.ok(details.body.toString().includes('INSERT INTO KEY (\\"nmB\\", \\"nmA\\")'), details.body.toString());
    lens.close();
  });
});

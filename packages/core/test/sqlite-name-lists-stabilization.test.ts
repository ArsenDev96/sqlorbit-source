import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DashboardHandler, normalizeSql, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { makeLens } from './helpers';

/**
 * SRC-01 stabilization (independent review of an earlier development commit).
 *  - F6: valid SQLite name lists lost their names, so statements that differ only in those names shared a
 *    fingerprint: PRIMARY KEY ("a" AUTOINCREMENT), COLLATE 'nocase', single-quoted names in a list ('a', "b"), a
 *    column or table named if, and table constraints without commas between them.
 *  - F2-F5: statements SQLite rejects kept a double-quoted token: a list nested under an ordinary parenthesis (F2),
 *    REFERENCES / INSERT INTO / USING lists out of their context (F3), a CREATE TABLE body holding operators or a
 *    value as an element (F4), and the FROM / AS / qualified-name keep rules inside a broken list (F5). SQLOrbit
 *    records failed statements, so their text reaches the stored events and the dashboard API.
 * Every statement here is checked against SQLite itself (node:sqlite) where that module is available.
 */
const sqlite = (s: string) => normalizeSql(s, { dialect: 'sqlite' });
const MARK = 'LEAKMARK';

const SCHEMA = `
CREATE TABLE t(id INTEGER, a TEXT, nA TEXT, nB TEXT);
CREATE TABLE u(id INTEGER, a TEXT, nA TEXT, nB TEXT);
CREATE TABLE p(nA TEXT PRIMARY KEY, nB TEXT);
CREATE TABLE "if"(nA TEXT, nB TEXT, "if" TEXT);`;

// [what, statement, the same statement with other names]: SQLite accepts both, SQLOrbit keeps the names and
// gives the two different fingerprints.
const F6_PAIRS: Array<[string, string, string]> = [
  ['AUTOINCREMENT', `CREATE TABLE c (nA INTEGER, nB INTEGER, PRIMARY KEY ("nA" AUTOINCREMENT))`, `CREATE TABLE c (nA INTEGER, nB INTEGER, PRIMARY KEY ("nB" AUTOINCREMENT))`],
  ['DESC AUTOINCREMENT', `CREATE TABLE c (nA INTEGER, nB INTEGER, PRIMARY KEY ("nA" DESC AUTOINCREMENT))`, `CREATE TABLE c (nA INTEGER, nB INTEGER, PRIMARY KEY ("nB" DESC AUTOINCREMENT))`],
  ['quoted COLLATE', `CREATE TABLE c (nA, nB, PRIMARY KEY ("nA" COLLATE 'nocase'))`, `CREATE TABLE c (nA, nB, PRIMARY KEY ("nB" COLLATE 'nocase'))`],
  ['quoted COLLATE, string name', `CREATE TABLE c (nA, nB, PRIMARY KEY ('nA' COLLATE 'nocase' DESC, "nB"))`, `CREATE TABLE c (nA, nB, PRIMARY KEY ('nB' COLLATE 'nocase' DESC, "nA"))`],
  ['string name in INSERT', `INSERT INTO t ('a', "nA") VALUES (1, 2)`, `INSERT INTO t ('a', "nB") VALUES (1, 2)`],
  ['string name in USING', `SELECT * FROM t JOIN u USING ('a', "nA")`, `SELECT * FROM t JOIN u USING ('a', "nB")`],
  ['string name in REFERENCES', `CREATE TABLE c (x, y, FOREIGN KEY (x, y) REFERENCES p ('nA', "nB"))`, `CREATE TABLE c (x, y, FOREIGN KEY (x, y) REFERENCES p ('nB', "nA"))`],
  ['column named if (INSERT)', `INSERT INTO "if" ("nA", if) VALUES (1, 2)`, `INSERT INTO "if" ("nB", if) VALUES (1, 2)`],
  ['table named if', `INSERT INTO if ("nA") VALUES (1)`, `INSERT INTO if ("nB") VALUES (1)`],
  ['column named if (USING)', `SELECT * FROM "if" AS x JOIN "if" AS y USING ("nA", if)`, `SELECT * FROM "if" AS x JOIN "if" AS y USING ("nB", if)`],
  ['column named if (PRIMARY KEY)', `CREATE TABLE c (nA, nB, if, PRIMARY KEY ("nA", if))`, `CREATE TABLE c (nA, nB, if, PRIMARY KEY ("nB", if))`],
  ['join alias if', `SELECT * FROM t JOIN u AS if USING ("nA")`, `SELECT * FROM t JOIN u AS if USING ("nB")`],
  ['constraints without a comma', `CREATE TABLE c (nA, nB, PRIMARY KEY (nA) FOREIGN KEY ("nB") REFERENCES p ("nA"))`, `CREATE TABLE c (nA, nB, PRIMARY KEY (nA) FOREIGN KEY ("nA") REFERENCES p ("nA"))`],
  ['named constraints without a comma', `CREATE TABLE c (nA, nB, CONSTRAINT pk PRIMARY KEY (nA) CONSTRAINT fk FOREIGN KEY ("nB") REFERENCES p ("nA"))`, `CREATE TABLE c (nA, nB, CONSTRAINT pk PRIMARY KEY (nA) CONSTRAINT fk FOREIGN KEY ("nA") REFERENCES p ("nA"))`],
  ['after UNIQUE … ON CONFLICT', `CREATE TABLE c (nA, nB, UNIQUE (nB) ON CONFLICT REPLACE PRIMARY KEY ("nA"))`, `CREATE TABLE c (nA, nB, UNIQUE (nB) ON CONFLICT REPLACE PRIMARY KEY ("nB"))`],
  ['after CHECK', `CREATE TABLE c (nA, nB, CHECK (nA > 0) PRIMARY KEY ("nA"))`, `CREATE TABLE c (nA, nB, CHECK (nA > 0) PRIMARY KEY ("nB"))`],
  ['after a foreign key clause', `CREATE TABLE c (nA, nB, FOREIGN KEY (nA) REFERENCES p ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED PRIMARY KEY ("nA"))`, `CREATE TABLE c (nA, nB, FOREIGN KEY (nA) REFERENCES p ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED PRIMARY KEY ("nB"))`],
];

// Positions next to the new rules that must still lose their double-quoted token: values (SRC-01) and
// statements SQLite rejects.
const STILL_REDACTED: Array<[string, string]> = [
  [`SELECT if("${MARK}1", 1, 2)`, 'if() is a call: its argument is a value'],
  [`INSERT INTO t (a) VALUES (if(1, "${MARK}2", 0))`, 'if() inside VALUES'],
  [`INSERT INTO t (?, "${MARK}3") VALUES (1, 2)`, 'a parameter is no name'],
  [`INSERT INTO t (1, "${MARK}4") VALUES (1, 2)`, 'a number is no name'],
  [`INSERT INTO t (-'a', "${MARK}5") VALUES (1, 2)`, 'a signed string is no name'],
  [`INSERT INTO t ('a' || 'b', "${MARK}6") VALUES (1, 2)`, 'an expression is no name'],
  [`INSERT INTO t ("${MARK}7", autoincrement) VALUES (1, 2)`, 'AUTOINCREMENT outside PRIMARY KEY'],
  [`CREATE TABLE if ("${MARK}8")`, 'CREATE TABLE if ('],
  [`CREATE TABLE main.if ("${MARK}9")`, 'CREATE TABLE main.if ('],
  [`CREATE TABLE c (a, CHECK (a > 0), b PRIMARY KEY ("${MARK}11"))`, 'a column definition after a table constraint'],
  [`CREATE TABLE c (a, PRIMARY KEY (a) b PRIMARY KEY ("${MARK}12"))`, 'a column definition after a table constraint, no comma'],
  [`CREATE TABLE c (a, FOREIGN KEY (a) REFERENCES p b PRIMARY KEY ("${MARK}13"))`, 'a column after a foreign key clause'],
  [`CREATE TABLE c (a VARCHAR(10) PRIMARY KEY ("${MARK}14"))`, 'a column constraint takes no list (D16)'],
  [`INSERT INTO t ("${MARK}15" COLLATE ?) VALUES (1)`, 'COLLATE takes a name, not a parameter'],
];

// F2-F5: statements SQLite rejects (with and without double-quoted string literals) whose marker must not survive.
const REJECTED: Array<[string, string]> = [
  [`INSERT INTO t (a, (REFERENCES p ("${MARK}21"))) VALUES (1)`, 'F2: list under a parenthesis in a broken list'],
  [`CREATE TABLE c (a CHECK (REFERENCES p ("${MARK}22")));`, 'F2: list under CHECK, body cut by ";"'],
  [`CREATE TABLE c (a, b DEFAULT (CREATE TABLE y ("${MARK}23")), c SELECT)`, 'F2: body under DEFAULT in a broken body'],
  [`CREATE TABLE c (a CHECK (REFERENCES p ("${MARK}24"))`, 'F2: unclosed body'],
  [`SELECT (REFERENCES p ("${MARK}25"))`, 'F3: REFERENCES outside DDL'],
  [`SELECT 1 WHERE 1 REFERENCES p ("${MARK}26")`, 'F3: REFERENCES after an expression'],
  [`SELECT * FROM t WHERE a IN (INSERT INTO u ("${MARK}27"))`, 'F3: INSERT inside an expression'],
  [`SELECT a OR ignore INTO t ("${MARK}28") FROM t`, 'F3: OR <conflict> INTO without INSERT'],
  [`SELECT replace INTO t ("${MARK}29")`, 'F3: REPLACE INTO after SELECT'],
  [`SELECT * FROM t USING ("${MARK}30")`, 'F3: USING without a join'],
  [`DELETE FROM t USING ("${MARK}31")`, 'F3: DELETE … USING'],
  [`UPDATE t SET a = 1 FROM u USING ("${MARK}32")`, 'F3: UPDATE … FROM u USING'],
  [`CREATE TABLE c ('v' || 1, "${MARK}33" + 1)`, 'F4: operators in a body'],
  [`CREATE TABLE c (?, "${MARK}34")`, 'F4: a parameter as an element'],
  [`CREATE TABLE c (a = 'q', "${MARK}35")`, 'F4: "=" in a body'],
  [`CREATE TABLE c ("${MARK}36" + 1)`, 'F4: "+" outside DEFAULT'],
  [`CREATE TABLE c (1, "${MARK}37")`, 'F4: a number as an element'],
  [`INSERT INTO t (a FROM "${MARK}38") VALUES (1)`, 'F5: FROM rule in a broken list'],
  [`INSERT INTO t (a AS "${MARK}39") VALUES (1)`, 'F5: AS rule in a broken list'],
  [`SELECT * FROM t JOIN u USING (a JOIN "${MARK}40")`, 'F5: JOIN rule in a broken list'],
  [`INSERT INTO t ("x"."${MARK}41") VALUES (1)`, 'F5: qualified name in a broken list'],
  [`CREATE TABLE c (a, b SELECT 1 FROM "${MARK}42")`, 'F5: FROM rule in a broken body'],
];

// Valid statements next to the new context rules: [statement, quoted names that must stay].
const VALID_KEPT: Array<[string, string[]]> = [
  [`ALTER TABLE t ADD COLUMN c REFERENCES p ("nA")`, ['nA']],
  [`ALTER TABLE t ADD c INTEGER REFERENCES p ("nA")`, ['nA']],
  [`WITH c AS (SELECT 1) INSERT INTO t ("nA") SELECT 1`, ['nA']],
  [`EXPLAIN INSERT INTO t ("nA") VALUES (1)`, ['nA']],
  [`EXPLAIN QUERY PLAN INSERT INTO t ("nA") VALUES (1)`, ['nA']],
  [`CREATE TRIGGER tr AFTER DELETE ON t BEGIN INSERT INTO t ("nA") VALUES (1); REPLACE INTO t ("nB") VALUES (2); INSERT OR IGNORE INTO t ("a") VALUES (3); END`, ['nA', 'nB', 'a']],
  [`SELECT * FROM t, u USING ("nA")`, ['nA']],
  [`UPDATE t SET a = 1 FROM u JOIN p USING ("nA")`, ['nA']],
  [`SELECT * FROM t JOIN u ON t.id = u.id JOIN p USING ("nA")`, ['nA']],
  [`CREATE TABLE c (x DEFAULT -1, y DEFAULT +1.5, "nA" TEXT DEFAULT 'a', 'nB' TEXT, "nC" REFERENCES p ("nA") ON DELETE SET NULL)`, ['nA', 'nC']],
  [`CREATE TABLE c ("nA" INTEGER, CHECK (nA > 0) PRIMARY KEY ("nA"))`, ['nA']],
  [`CREATE TABLE c ("nA", "nB", FOREIGN KEY ("nA") REFERENCES "p" ("nA") MATCH SIMPLE)`, ['nA', 'nB', 'p']],
];

describe('normalizeSql: SQLite name lists after the SRC-01 stabilization (F6)', () => {
  it('keeps the names of valid lists and separates statements that differ only in them', () => {
    for (const [what, a, b] of F6_PAIRS) {
      const out = sqlite(a).sql;
      for (const name of a.match(/"[^"]+"/g) ?? []) assert.ok(out.includes(name), `${what}: ${a} -> ${out} lost ${name}`);
      assert.notEqual(sqlite(a).fingerprint, sqlite(b).fingerprint, `${what}: ${a} | ${b}`);
    }
    assert.equal(sqlite(`CREATE TABLE c (nA INTEGER, PRIMARY KEY ("nA" AUTOINCREMENT))`).sql, 'CREATE TABLE c (nA INTEGER, PRIMARY KEY ("nA" AUTOINCREMENT))');
    assert.equal(sqlite(`INSERT INTO t ('a', "nA") VALUES (1, 2)`).sql, 'INSERT INTO t (?, "nA") VALUES (?, ?)');
    assert.equal(sqlite(`SELECT * FROM t JOIN u USING ('a', "nA")`).sql, 'SELECT * FROM t JOIN u USING (?, "nA")');
    assert.equal(sqlite(`INSERT INTO "if" ("nA", if) VALUES (1, 2)`).sql, 'INSERT INTO "if" ("nA", IF) VALUES (?, ?)');
  });

  it('still redacts values and the tokens of malformed lists next to the new rules', () => {
    for (const [sql, why] of STILL_REDACTED) {
      const out = sqlite(sql).sql;
      assert.ok(!out.includes(MARK), `${why}: ${JSON.stringify(sql)} -> ${JSON.stringify(out)}`);
    }
    // SQLite's answer depends on the database: a no-op if a table "if" exists, "malformed database schema" if not.
    assert.equal(sqlite(`CREATE TABLE IF NOT EXISTS if ("${MARK}")`).sql, 'CREATE TABLE IF NOT EXISTS IF ?');
  });
});

describe('normalizeSql: SQLite statements SQLite rejects keep no double-quoted token through a list (F2-F5)', () => {
  it('redacts the reviewed F2-F5 shapes', () => {
    for (const [sql, why] of REJECTED) {
      const out = sqlite(sql).sql;
      assert.ok(!out.includes(MARK), `${why}: ${JSON.stringify(sql)} -> ${JSON.stringify(out)}`);
    }
    assert.equal(sqlite(`INSERT INTO t (a, (REFERENCES p ("x"))) VALUES (1)`).sql, 'INSERT INTO t (a, (REFERENCES p (?))) VALUES (?)');
    assert.equal(sqlite(`SELECT * FROM t USING ("x")`).sql, 'SELECT * FROM t USING (?)');
    assert.equal(sqlite(`INSERT INTO t (a FROM "x") VALUES (1)`).sql, 'INSERT INTO t (a FROM ?) VALUES (?)');
    assert.equal(sqlite(`CREATE TABLE c (?, "x")`).sql, 'CREATE TABLE c (?, ?)');
  });

  it('keeps the names of the valid statements next to the new context rules', () => {
    for (const [sql, names] of VALID_KEPT) {
      const out = sqlite(sql).sql;
      // A trigger is withheld whole: there is nothing of it to keep, names included.
      if (/^\s*CREATE\s+(TEMP\s+)?TRIGGER/i.test(sql)) {
        assert.equal(out, 'CREATE TRIGGER /* statement withheld: not a recognized form */');
        continue;
      }
      for (const n of names) assert.ok(out.includes(`"${n}"`), `${JSON.stringify(sql)} -> ${JSON.stringify(out)} lost "${n}"`);
    }
  });

  it('documented residual (LIMITATIONS.md): a CREATE TABLE element holding two values in a row still keeps the next name', () => {
    assert.equal(sqlite(`CREATE TABLE c (a DEFAULT 1 2, "x")`).sql, 'CREATE TABLE /* statement withheld: not a recognized form */');
  });
});

describe('normalizeSql: SQLite differential for the stabilization (node:sqlite)', () => {
  type Sqlite = typeof import('node:sqlite');
  let mod: Sqlite | undefined;
  before(async () => {
    try {
      mod = await import('node:sqlite');
    } catch {
      mod = undefined;
    }
  });
  const accepts = (dqs: boolean, sql: string) => {
    const db = new (mod as Sqlite).DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: dqs });
    try {
      db.exec(SCHEMA);
      db.exec(sql);
      return true;
    } catch {
      return false;
    } finally {
      db.close();
    }
  };

  it('F6 pairs: SQLite accepts both statements with double-quoted string literals off (every quoted token is a name)', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    for (const [what, a, b] of F6_PAIRS) {
      assert.ok(accepts(false, a), `${what}: SQLite rejects ${a}`);
      assert.ok(accepts(false, b), `${what}: SQLite rejects ${b}`);
    }
  });

  it('guards: SQLite runs the if() statements only by reading the marker as a value, and rejects every other one', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    for (const [sql, why] of STILL_REDACTED) {
      if (sql.includes('if(')) {
        // Accepted only with double-quoted string literals on: the marker is a string value there.
        assert.ok(accepts(true, sql) && !accepts(false, sql), `${why}: ${sql}`);
      } else {
        assert.ok(!accepts(false, sql) && !accepts(true, sql), `${why}: SQLite accepts ${sql}`);
      }
    }
  });

  it('F2-F5: SQLite rejects every statement, with and without double-quoted string literals', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    for (const [sql, why] of REJECTED) assert.ok(!accepts(false, sql) && !accepts(true, sql), `${why}: SQLite accepts ${sql}`);
  });

  it('context rules: SQLite accepts every kept statement with double-quoted string literals off', (t) => {
    if (!mod) return t.skip('node:sqlite not available in this runtime');
    for (const [sql] of VALID_KEPT) assert.ok(accepts(false, sql), `SQLite rejects ${sql}`);
  });
});

describe('SQLite stabilization cases at the collector and dashboard API boundaries', () => {
  const TOKEN = randomBytes(32).toString('base64url');
  const req = (route: DashboardRoute, param?: string): DashboardRequest => ({
    route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {},
    headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, ...(param ? { param } : {}),
  });

  it('rejected F2-F5 statements leave no marker; F6 statements keep their names and separate fingerprints', async () => {
    const lens = makeLens({ slowQueryThresholdMs: 0 });
    const ctx = lens.beginRequest('GET', '/stabilization');
    let clock = 1_700_000_000_000;
    const base = { parameters: [], durationMs: 1, engine: 'sqlite', source: 'better-sqlite3', context: ctx };
    for (const [sql] of [...REJECTED, ...STILL_REDACTED]) {
      const error = Object.assign(new Error(`near "x": syntax error (${sql})`), { code: 'SQLITE_ERROR' });
      lens.record({ ...base, sql, startedAt: ++clock, error });
    }
    const f6 = F6_PAIRS.flatMap(([, a, b]) => [a, b]);
    for (const sql of f6) lens.record({ ...base, sql, startedAt: ++clock });
    lens.endRequest(ctx, 200, '/stabilization');

    const events = lens.store.getEvents();
    assert.equal(events.length, REJECTED.length + STILL_REDACTED.length + f6.length);
    assert.ok(!JSON.stringify(events.map(({ request: _r, ...e }) => e)).includes(MARK));
    const snapshot = lens.snapshot();
    assert.ok(!JSON.stringify(snapshot).includes(MARK));
    for (const fp of snapshot.fingerprints) assert.ok(!JSON.stringify(lens.fingerprint(fp.fingerprint)).includes(MARK));
    assert.ok(!JSON.stringify(lens.request(ctx.id)).includes(MARK));

    const f6Events = events.slice(-f6.length);
    assert.equal(new Set(f6Events.map((e) => e.info.fingerprint)).size, f6.length, 'each F6 statement keeps its own fingerprint');

    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined }, apiRateLimit: { burst: 1000, perSecond: 1000 } });
    const bodies = [await handler.handle(req('api-snapshot')), await handler.handle(req('api-request', ctx.id))];
    for (const fp of snapshot.fingerprints) bodies.push(await handler.handle(req('api-fingerprint', fp.fingerprint)));
    for (const res of bodies) {
      assert.equal(res.status, 200);
      assert.ok(!res.body.toString().includes(MARK));
    }
    lens.close();
  });
});

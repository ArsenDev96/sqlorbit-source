import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  DashboardHandler,
  SQLOrbit,
  normalizeSql,
  type DashboardRequest,
  type DashboardRoute,
  type QueryEvent,
  type RequestContext,
  type SqlDialect,
  type SQLOrbitOptions,
} from '@sqlorbit/core';
import { makeLens, silentLogger } from './helpers';

/**
 * Failed-query confidentiality (G1 / SRC-01). Every event recorded as failed is stored without any text of its SQL: a
 * fixed placeholder, a keyed fingerprint ("x" + 32 hex digits) that cannot be recomputed outside the process, and the
 * fixed statement type. The tests below compare everything an operator can reach for pairs of failed statements that
 * differ only in a secret: once fingerprint values, warning ids and request ids are masked, the outputs must be equal
 * byte for byte.
 */
const WITHHELD = '/* failed statements: SQL withheld */';
const FAILED_FP = /^x[0-9a-f]{32}$/;
const SUCCESS_FP = /^[0-9a-f]{16}$/;
const NOW = 1_700_000_100_000;
const DIALECT_ENGINES: Record<SqlDialect, string> = { mysql: 'mariadb', postgres: 'postgres', sqlite: 'sqlite', generic: 'mssql' };
const TOKEN = randomBytes(32).toString('base64url');

const driverError = (secret: string) =>
  Object.assign(new Error(`no such column: ${secret} near "${secret}"`), { code: 'SQLITE_ERROR', errno: 1, sqlMessage: secret, detail: secret });

const req = (route: DashboardRoute, param?: string): DashboardRequest => ({
  route,
  basePath: '/__sqlorbit',
  secure: false,
  remoteAddress: '127.0.0.1',
  peerAddress: '127.0.0.1',
  raw: {},
  headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` },
  ...(param === undefined ? {} : { param }),
});

interface Observed {
  /** Everything an operator or the embedding application can read, serialized. */
  text: string;
  events: QueryEvent[];
}

/**
 * Records `failing` (several times, inside one request, next to one successful statement) and collects every output:
 * the record() return values, stored events, snapshot, fingerprint and request details, warnings, and the authenticated
 * API responses. Nondeterministic metadata is fixed (clock, request start, duration); fingerprints, warning ids and
 * request ids are masked by the caller.
 */
async function observe(dialect: SqlDialect, failing: string, options: SQLOrbitOptions = {}, error: unknown = undefined): Promise<Observed> {
  const lens = makeLens({ slowQueryThresholdMs: 5, nPlusOne: { minRepeats: 3, minDistinctParameterSets: 1 }, ...options });
  const engine = DIALECT_ENGINES[dialect];
  const ctx = lens.beginRequest('GET', '/orders/7');
  ctx.startedAt = NOW - 1000;
  const returned: Array<QueryEvent | undefined> = [];
  const base = { engine, source: 'test', context: ctx };
  returned.push(lens.record({ ...base, sql: 'SELECT id FROM orders WHERE id = 7', parameters: [], durationMs: 2, startedAt: NOW - 900 }));
  for (let i = 0; i < 4; i++) {
    returned.push(lens.record({ ...base, sql: failing, parameters: [i], durationMs: i === 3 ? 9 : 1, startedAt: NOW - 800 + i, error: error ?? driverError(failing) }));
  }
  returned.push(lens.record({ ...base, sql: failing, durationMs: 1, startedAt: NOW - 700, error: error ?? driverError(failing) }));
  lens.endRequest(ctx, 500, '/orders/:id');
  ctx.durationMs = 1000;
  const outside = lens.record({ engine, source: 'test', sql: failing, durationMs: 1, startedAt: NOW - 600, error: error ?? driverError(failing), context: null });
  returned.push(outside);

  const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined }, now: () => NOW, apiRateLimit: { burst: 1000, perSecond: 1000 } });
  const snapshot = lens.snapshot(NOW);
  // In-process event objects also carry paramHash / rowKeyHash: keyed (random per-process key) hashes of the raw SQL and
  // parameters for the N+1 heuristic, never serialized by the API (asserted below). They are masked here.
  const inProcess = (e: QueryEvent | undefined) => (e ? { ...e, request: e.request?.id, paramHash: e.paramHash && '<keyed>', rowKeyHash: e.rowKeyHash && '<keyed>' } : e);
  const parts: unknown[] = [returned.map(inProcess), lens.store.getEvents().map(inProcess), snapshot];
  for (const fp of snapshot.fingerprints) parts.push(lens.fingerprint(fp.fingerprint));
  parts.push(lens.request(ctx.id));
  const responses = [await handler.handle(req('api-snapshot')), await handler.handle(req('api-request', ctx.id))];
  for (const fp of snapshot.fingerprints) responses.push(await handler.handle(req('api-fingerprint', fp.fingerprint)));
  for (const res of responses) {
    assert.equal(res.status, 200);
    assert.doesNotMatch(res.body.toString(), /paramHash|rowKeyHash/);
    parts.push(res.body.toString());
  }
  const events = lens.store.getEvents();
  let text = JSON.stringify(parts);
  // Mask what legitimately differs between two lenses: fingerprints, the warning ids derived from them, request ids.
  const masks = new Set<string>([...events.map((e) => e.info.fingerprint), ...snapshot.warnings.map((w) => w.id), ctx.id]);
  for (const w of lens.fingerprint(events[1]!.info.fingerprint)?.warnings ?? []) masks.add(w.id);
  for (const m of masks) text = text.split(m).join('<masked>');
  lens.close();
  return { text, events };
}

// Secret placements that every dialect sees as identifiers, keywords, literals, comments or several statements.
const placements: Array<[string, (s: string) => string]> = [
  ['unquoted value read as a column', (s) => `SELECT * FROM users WHERE api_key = ${s}`],
  ['select list name', (s) => `SELECT ${s} FROM t`],
  ['table name', (s) => `INSERT INTO ${s} (a) VALUES (1)`],
  ['double-quoted token', (s) => `SELECT "${s}" FROM t WHERE x = "${s}"`],
  ['backtick-quoted token', (s) => `SELECT \`${s}\` FROM t`],
  ['bracketed token', (s) => `SELECT [${s}] FROM t`],
  ['string literal', (s) => `SELECT * FROM t WHERE a = '${s}'`],
  ['block comment', (s) => `SELECT 1 /* ${s} */ FROM t`],
  ['line comment', (s) => `-- ${s}\nSELECT 1`],
  ['second statement', (s) => `SELECT 1; DROP TABLE ${s}`],
  ['unterminated quote', (s) => `SELECT 'a FROM ${s}`],
  ['control character', (s) => `SELECT \u0001 ${s}`],
  ['VACUUM INTO operand', (s) => `EXPLAIN VACUUM INTO ${s}`],
  ['ATTACH KEY after an incomplete schema expression', (s) => `EXPLAIN ATTACH 'f' AS 'a' LIKE KEY ${s}`],
  ['malformed syntax', (s) => `SELEC ${s} FORM t WHERE`],
  ['first token', (s) => `${s} FROM t`],
];
const SECRETS: Array<[string, string]> = [
  ['hunter2_secret_value', 'zz9_other_value_longer_than_the_first'],
  ['count', 'key'], // keyword-spelled values
  ['918273645', '271828182845904'], // numbers
  ['high_priority', 'ordinary_secret'],
];

describe('failed statements: outputs do not depend on the secret (pairs)', () => {
  for (const dialect of ['generic', 'mysql', 'postgres', 'sqlite'] as const) {
    it(`${dialect}: ${placements.length} placements x ${SECRETS.length} secret pairs`, async () => {
      let compared = 0;
      for (const [label, place] of placements) {
        for (const [a, b] of SECRETS) {
          const x = await observe(dialect, place(a));
          const y = await observe(dialect, place(b));
          // 'count' and 'key' are also field names of the output: for them the equality below is the check.
          for (const secret of [a, b]) if (secret !== 'count' && secret !== 'key') assert.ok(!(x.text + y.text).toLowerCase().includes(secret), `${dialect} / ${label}: ${secret}`);
          // Both withheld, same fixed statement type (the first token differs in "first token" only, never a known type).
          assert.equal(x.text, y.text, `${dialect} / ${label}: ${a} vs ${b}`);
          for (const e of x.events.filter((ev) => !ev.success)) {
            assert.equal(e.info.sql, WITHHELD);
            assert.equal(e.info.sqlWithheld, true);
            assert.equal(e.info.sqlTruncated, false);
            assert.equal(e.info.paging, undefined);
            assert.match(e.info.fingerprint, FAILED_FP);
          }
          compared++;
        }
      }
      assert.equal(compared, placements.length * SECRETS.length);
    });
  }

  it('oversized statements: beyond maxQueryLength and maxInputLength nothing about the length is shown', async () => {
    for (const [a, b] of [['short_secret', 'x'.repeat(300_000)], ['p'.repeat(10_000), 'q'.repeat(60_000)]] as const) {
      const x = await observe('postgres', `SELECT * FROM t WHERE v = ${a}`, { maxQueryLength: 50, maxInputLength: 20_000 });
      const y = await observe('postgres', `SELECT * FROM t WHERE v = ${b}`, { maxQueryLength: 50, maxInputLength: 20_000 });
      assert.equal(x.text, y.text);
      assert.ok(!x.text.includes('short_secret') && !x.text.includes('truncated'));
    }
  });

  it('driver errors carrying the secret in code, errno, SQLSTATE and message do not change the outputs either', async () => {
    const err = (s: string) => Object.assign(new Error(s), { code: `ER_${s.toUpperCase()}`, errno: s.length * 1000 + 7, sqlState: s.slice(0, 5).toUpperCase(), sqlMessage: s });
    const x = await observe('mysql', 'SELECT 1', {}, err('alice_secret'));
    const y = await observe('mysql', 'SELECT 1', {}, err('bobby_secret_longer'));
    assert.equal(x.text, y.text);
    assert.doesNotMatch(x.text, /alice|ALICE/);
  });
});

describe('failed statements: fingerprints', () => {
  const failed = (lens: SQLOrbit, sql: string, engine = 'postgres') =>
    lens.record({ sql, engine, source: 'test', durationMs: 1, startedAt: NOW, error: new Error('x'), context: null })!.info.fingerprint;
  const ok = (lens: SQLOrbit, sql: string, engine = 'postgres') => lens.record({ sql, engine, source: 'test', durationMs: 1, startedAt: NOW, context: null })!.info.fingerprint;

  it('"x" + 32 hex digits; grouped by dialect, statement type and error category only (F-1)', () => {
    const lens = makeLens();
    const a = failed(lens, 'SELECT * FROM t WHERE id = 1');
    assert.match(a, FAILED_FP);
    assert.equal(failed(lens, 'SELECT * FROM t WHERE id = 2'), a, 'literal values do not split a failure group');
    assert.equal(failed(makeLens(), 'SELECT  *  FROM t WHERE id = 3'), a, 'process-wide key: another instance groups the same way');
    assert.equal(failed(lens, 'SELECT * FROM u WHERE secret_name = 1'), a, 'another statement with the same labels shares the group');
    assert.notEqual(failed(lens, 'SELECT * FROM t WHERE id = 1', 'mariadb'), a, 'the dialect is a group label');
    assert.notEqual(failed(lens, 'SELECT * FROM t WHERE id = 1', 'sqlite'), a);
    assert.notEqual(failed(lens, 'DELETE FROM t WHERE id = 1'), a, 'the statement type is a group label');
    lens.close();
  });

  it('successful fingerprints are unchanged; success and failure of the same SQL never share a row', () => {
    const lens = makeLens();
    const sql = 'SELECT name FROM users WHERE id = 5';
    const s = ok(lens, sql);
    assert.match(s, SUCCESS_FP);
    assert.equal(s, normalizeSql(sql, { dialect: 'postgres' }).fingerprint);
    assert.equal(s, createHash('sha1').update('SELECT name FROM users WHERE id = ?').digest('hex').slice(0, 16));
    const f = failed(lens, sql);
    const s2 = ok(lens, sql);
    assert.equal(s2, s);
    assert.notEqual(f, s);
    const rows = lens.snapshot(NOW).fingerprints;
    assert.equal(rows.length, 2);
    const success = rows.find((r) => r.fingerprint === s)!;
    const failure = rows.find((r) => r.fingerprint === f)!;
    assert.deepEqual([success.count, success.errorCount, success.sqlWithheld, success.sql], [2, 0, false, 'SELECT name FROM users WHERE id = ?']);
    assert.deepEqual([failure.count, failure.errorCount, failure.sqlWithheld, failure.sql], [1, 1, true, WITHHELD]);
    lens.close();
  });

  it('no unkeyed digest of the SQL (raw or normalized), with or without the domain label, matches', () => {
    const lens = makeLens();
    const raw = 'SELECT * FROM t WHERE api_key = sk_live_guess';
    const fp = failed(lens, raw).slice(1);
    const normalized = normalizeSql(raw, { dialect: 'postgres' }).sql;
    const candidates: string[] = [];
    const label = 'sqlorbit/failed-group/v2\0postgres\0SELECT\0unknown';
    for (const input of [raw, normalized, `sqlorbit/failed-fingerprint/v1\0postgres\0${normalized}`, `sqlorbit/failed-fingerprint/v1\0postgres\0${raw}`, label, 'postgres\0SELECT\0unknown', 'postgresSELECTunknown']) {
      for (const alg of ['sha1', 'sha256', 'sha512', 'md5']) candidates.push(createHash(alg).update(input).digest('hex'));
      for (const key of ['', 'sqlorbit', 'sqlorbit/failed-fingerprint/v1', 'sqlorbit/failed-group/v2']) candidates.push(createHmac('sha256', key).update(input).digest('hex'));
    }
    for (const c of candidates) assert.ok(!c.includes(fp) && !fp.includes(c.slice(0, 16)), c);
    lens.close();
  });

  it('is stable within a process and differs in another process (documented: not usable in configuration)', () => {
    const sql = 'SELECT * FROM t WHERE id = 1';
    const here = failed(makeLens(), sql);
    const script =
      `const { SQLOrbit } = require(${JSON.stringify(require.resolve('@sqlorbit/core'))});` +
      `const l = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });` +
      `process.stdout.write(l.record({ sql: ${JSON.stringify(sql)}, engine: 'postgres', source: 't', durationMs: 1, startedAt: 1, error: new Error('x'), context: null }).info.fingerprint);`;
    const there = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.match(there, FAILED_FP);
    assert.notEqual(there, here);
    assert.equal(failed(makeLens(), sql), here);
  });

  it('dashboard lookup: both formats resolve, malformed ones are refused', async () => {
    const lens = makeLens();
    const s = ok(lens, 'SELECT 1');
    const f = failed(lens, 'SELEC 1');
    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined }, apiRateLimit: { burst: 1000, perSecond: 1000 } });
    for (const fp of [s, f]) {
      const res = await handler.handle(req('api-fingerprint', fp));
      assert.equal(res.status, 200, fp);
      assert.equal(JSON.parse(res.body.toString()).stats.fingerprint, fp);
    }
    for (const bad of [`x${'0'.repeat(31)}`, `x${'a'.repeat(33)}`, `X${f.slice(1)}`, `x${s}`, `${f.slice(1)}`, f.toUpperCase(), `${f} `, `x${'g'.repeat(32)}`]) {
      assert.equal((await handler.handle(req('api-fingerprint', bad))).status, 404, bad);
    }
    assert.equal((await handler.handle(req('api-fingerprint', `x${'f'.repeat(32)}`))).status, 404, 'well-formed but unknown');
    lens.close();
  });
});

describe('failed statements: fail closed', () => {
  const failedEvent = (lens: SQLOrbit, sql: unknown, engine: unknown = 'postgres') =>
    lens.record({ sql: sql as string, engine: engine as string, source: 'test', durationMs: 1, startedAt: NOW, error: new Error('x'), context: null });

  it('SQL that cannot be read or normalized joins its OTHER failure group, never as text (F-5)', () => {
    const lens = makeLens();
    const throwing = { toString() { throw new Error('secret_in_tostring'); } };
    const e = failedEvent(lens, throwing)!;
    assert.deepEqual([e.info.sql, e.info.statementType, e.info.sqlWithheld, e.info.failureGroup], [WITHHELD, 'OTHER', true, { dialect: 'postgres', statementType: 'OTHER', category: 'unknown' }]);
    assert.equal(e.info.fingerprint, failedEvent(lens, 'secret_word FROM t')!.info.fingerprint, 'the same group as any other OTHER failure');
    for (const value of [undefined, null, 42, Symbol.for('secret_symbol'), { toString: () => 'SELECT secret_object' }, ['SELECT', 'secret_array'], 'x'.repeat(2_000_000)]) {
      const ev = failedEvent(lens, value);
      assert.ok(ev, String(typeof value));
      assert.equal(ev.info.sql, WITHHELD);
      assert.match(ev.info.fingerprint, FAILED_FP);
    }
    assert.doesNotMatch(JSON.stringify([lens.store.getEvents(), lens.snapshot(NOW)]), /secret_/);
    // A successful statement whose SQL cannot be read is dropped and counted, as before.
    assert.equal(lens.record({ sql: throwing as unknown as string, engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, context: null }), undefined);
    assert.equal(lens.store.counters.internalErrors, 1);
    lens.close();
  });

  it('an ignore pattern that throws does not let the SQL through: the failure is kept in its group', () => {
    const lens = makeLens({ ignoreQueries: [/x/] });
    // Put into SQLOrbit's own copy: a custom matcher cannot be configured.
    (lens.options.ignoreQueries[0] as RegExp).test = () => {
      throw new Error('boom');
    };
    const e = failedEvent(lens, 'SELECT secret_column FROM t')!;
    assert.deepEqual([e.info.sql, e.info.failureGroup], [WITHHELD, { dialect: 'postgres', statementType: 'SELECT', category: 'unknown' }]);
    assert.equal(lens.store.counters.ignored, 0);
    lens.close();
  });

  it('an engine label that is no string never exposes the SQL; the failure is kept as engine "unknown" (F-5)', () => {
    const lens = makeLens();
    for (const engine of [undefined, 42, { toString: () => 'sqlite' }]) {
      // Passed explicitly: failedEvent's default would replace undefined.
      const e = lens.record({ sql: 'SELECT secret_engine FROM t', engine: engine as string, source: 'test', durationMs: 1, startedAt: NOW, error: new Error('x'), context: null });
      assert.ok(e);
      assert.deepEqual([e.engine, e.info.failureGroup?.dialect], ['unknown', 'generic']);
    }
    assert.equal(lens.store.counters.internalErrors, 0);
    assert.doesNotMatch(JSON.stringify([lens.store.getEvents(), lens.snapshot(NOW)]), /secret_engine/);
    lens.close();
  });

  it('any error value but undefined / null marks the statement failed', () => {
    const lens = makeLens();
    for (const error of [0, '', false, 'text', {}, new Error('x'), Symbol('s')]) {
      const e = lens.record({ sql: 'SELECT secret_any FROM t', engine: 'mysql', source: 't', durationMs: 1, startedAt: NOW, error, context: null })!;
      assert.equal(e.success, false);
      assert.equal(e.info.sql, WITHHELD);
    }
    lens.close();
  });

  it('statement type: one of the fixed values, OTHER for anything else', () => {
    const lens = makeLens();
    const types = ['SELECT a', 'INSERT INTO t VALUES (1)', 'update t set a = 1', 'DELETE FROM t', 'REPLACE INTO t VALUES (1)', 'BEGIN', 'CREATE TABLE t (a)',
      'SET a = 1', 'EXPLAIN SELECT 1', 'CALL p()', 'WITH c AS (SELECT 1) DELETE FROM t', 'secret_word FROM t', '(((', '', '; SELECT 1']
      .map((sql) => failedEvent(lens, sql)!.info.statementType);
    assert.deepEqual(types, ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'TRANSACTION', 'DDL', 'SET', 'META', 'CALL', 'DELETE', 'OTHER', 'OTHER', 'OTHER', 'OTHER']);
    lens.close();
  });

  it('bounded: a 10 MB failed statement costs about as much as a successful one', () => {
    const lens = makeLens();
    const sql = `SELECT ${'a, '.repeat(3_500_000)}b FROM t`;
    const time = (error?: unknown) => {
      const t = performance.now();
      lens.record({ sql, engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, error, context: null });
      return performance.now() - t;
    };
    time();
    time(new Error('x'));
    const success = Math.min(time(), time(), time());
    const failure = Math.min(time(new Error('x')), time(new Error('x')), time(new Error('x')));
    assert.ok(failure < success * 3 + 20, `failed ${failure.toFixed(1)} ms vs successful ${success.toFixed(1)} ms`);
    lens.close();
  });
});

describe('failed statements: grouping and diagnostics', () => {
  it('request, endpoint, timeline and summary counts are unchanged; warnings stay meaningful', () => {
    const lens = makeLens({ slowQueryThresholdMs: 50, nPlusOne: { minRepeats: 3, minDistinctParameterSets: 3 } });
    const ctx = lens.beginRequest('GET', '/items/3');
    let clock = NOW - 10_000;
    const rec = (sql: string, error?: unknown, durationMs = 1, parameters: unknown = []) =>
      lens.record({ sql, parameters, engine: 'mysql', source: 't', durationMs, startedAt: ++clock, error, context: ctx });
    rec('SELECT id FROM items WHERE id = 3');
    rec('SELECT id FROM items WHERE id = 3', new Error('x')); // the same SQL, failed once
    // One failing shape: the values differ only in literals, so the four executions share one withheld row.
    for (let i = 0; i < 4; i++) rec(`SELECT * FROM item_tags WHERE item = 'secret_${i}'`, Object.assign(new Error('x'), { errno: 1054, code: 'ER_BAD_FIELD_ERROR' }), 1, [i]);
    rec('UPDATE items SET a = 1 WHERE b = secret_slow', Object.assign(new Error('x'), { errno: 1205 }), 80);
    lens.endRequest(ctx, 500, '/items/:id');

    const snap = lens.snapshot(NOW);
    assert.equal(snap.summary.errorQueries, 6);
    assert.equal(snap.summary.totalQueries, 7);
    assert.deepEqual([ctx.queryCount, ctx.errorCount], [7, 6]);
    const endpoint = snap.endpoints.find((e) => e.endpoint === 'GET /items/:id')!;
    assert.deepEqual([endpoint.queries, endpoint.errorQueries, endpoint.slowQueries], [7, 6, 1]);
    assert.equal(snap.timeline.buckets.reduce((n, b) => n + b.errors, 0), 6);

    const rows = snap.fingerprints;
    assert.equal(rows.length, 4, 'success row; failure groups mysql·SELECT·unknown, mysql·SELECT·missing-object, mysql·UPDATE·lock');
    const success = rows.find((r) => !r.sqlWithheld)!;
    assert.deepEqual([success.count, success.errorCount], [1, 0]);
    const loop = rows.find((r) => r.sqlWithheld && r.count === 4)!;
    assert.deepEqual([loop.statementType, loop.errorCount, loop.errorCategories, loop.endpoints], ['SELECT', 4, { 'missing-object': 4 }, [{ endpoint: 'GET /items/:id', count: 4 }]]);
    assert.deepEqual(loop.failureGroup, { dialect: 'mysql', statementType: 'SELECT', category: 'missing-object' });

    const error = snap.warnings.find((w) => w.kind === 'query-error' && w.fingerprint === loop.fingerprint)!;
    assert.equal(error.sql, WITHHELD);
    assert.equal(error.title, 'Failed queries (missing-object)');
    assert.match(error.explanation, /^4 retained failed executions in the failure group mysql · SELECT · missing-object\. .*can come from different statements\. Most recent: ER_BAD_FIELD_ERROR \(1054\): Unknown column$/);
    assert.doesNotMatch(error.explanation + error.suggestion, /this statement/, 'a group is not described as one statement');
    assert.ok(error.caveats.some((c) => /withheld/.test(c) && /different statements/.test(c)));
    assert.equal(error.evidence.samples[0]?.endpoint, 'GET /items/:id');
    const once = snap.warnings.find((w) => w.kind === 'query-error' && w.fingerprint !== loop.fingerprint && /^1 retained failed execution in/.test(w.explanation));
    assert.ok(once, 'singular wording');

    // F-6: a failure group is no SQL shape; failed executions never raise N+1 or repeated-query warnings.
    assert.equal(snap.warnings.filter((w) => w.kind === 'possible-n-plus-one' || w.kind === 'repeated-identical-query').length, 0);

    const slow = snap.warnings.find((w) => w.kind === 'slow-query')!;
    assert.deepEqual([slow.sql, slow.title, slow.evidence.metrics.slowCount], [WITHHELD, 'Slow failed executions (≥ 50 ms)', 1]);
    assert.match(slow.explanation, /failure group mysql · UPDATE · lock .*different statements/);

    const details = lens.request(ctx.id)!;
    assert.deepEqual(details.queries.map((q) => [q.success, q.sqlWithheld, q.sql === WITHHELD]), [
      [true, false, false], [false, true, true], [false, true, true], [false, true, true], [false, true, true], [false, true, true], [false, true, true],
    ]);
    assert.doesNotMatch(JSON.stringify([snap, details, lens.fingerprint(loop.fingerprint)]), /secret_/);
    lens.close();
  });

  it('ignore rules: ignoreQueries still match the normalized SQL; nPlusOne.ignore by fingerprint or text', () => {
    const lens = makeLens({ ignoreQueries: ['health_check'], nPlusOne: { minRepeats: 2, minDistinctParameterSets: 2, ignore: ['failed statements: SQL withheld'] } });
    const ctx = lens.beginRequest('GET', '/a');
    for (let i = 0; i < 3; i++) lens.record({ sql: 'SELECT health_check()', parameters: [i], engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW + i, error: new Error('x'), context: ctx });
    assert.equal(lens.store.counters.ignored, 3);
    for (let i = 0; i < 3; i++) lens.record({ sql: `SELECT * FROM t WHERE id = ${i}`, parameters: [i], engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW + 10 + i, error: new Error('x'), context: ctx });
    lens.endRequest(ctx, 200, '/a');
    assert.equal(lens.snapshot(NOW).warnings.filter((w) => w.kind === 'possible-n-plus-one').length, 0, 'failed loops never raise N+1 warnings (F-6)');

    // A configured (cross-process stable) fingerprint of a successful shape keeps working.
    const sql = 'SELECT * FROM posts WHERE id = 1';
    const fp = normalizeSql(sql, { dialect: 'postgres' }).fingerprint;
    const lens2 = makeLens({ nPlusOne: { minRepeats: 2, minDistinctParameterSets: 2, ignore: [fp] } });
    const ctx2 = lens2.beginRequest('GET', '/b');
    for (let i = 0; i < 3; i++) lens2.record({ sql, parameters: [i], engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW + i, context: ctx2 });
    lens2.endRequest(ctx2, 200, '/b');
    assert.equal(lens2.snapshot(NOW).warnings.length, 0);
    lens.close();
    lens2.close();
  });

  it('sampling: failed statements of unsampled requests are kept, withheld', () => {
    const lens = new SQLOrbit({ enabled: true, sampleRate: 0 }, silentLogger, { NODE_ENV: 'test' });
    const ctx: RequestContext = lens.beginRequest('GET', '/s');
    assert.equal(ctx.sampled, false);
    lens.record({ sql: 'SELECT secret_sampled', engine: 'mysql', source: 't', durationMs: 1, startedAt: NOW, context: ctx });
    const e = lens.record({ sql: 'SELECT secret_sampled', engine: 'mysql', source: 't', durationMs: 1, startedAt: NOW, error: new Error('x'), context: ctx });
    assert.equal(e?.info.sql, WITHHELD);
    assert.equal(lens.store.counters.sampledOut, 1);
    lens.close();
  });
});

describe('SQLite VACUUM / ATTACH / DETACH operands against SQLite (prepare / EXPLAIN only, seed 20261103)', () => {
  it('no operand text survives, whether SQLite accepts or rejects the statement', async (t) => {
    let sqlite: typeof import('node:sqlite');
    try {
      sqlite = await import('node:sqlite');
    } catch {
      return t.skip('node:sqlite not available in this runtime');
    }
    let s = 20261103;
    const rnd = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)] as T;
    let n = 0;
    const operand = (): string => {
      const m = `OPMARK${n++}`;
      return pick([m, `"${m}"`, `'${m}'`, `[${m}]`, `\`${m}\``, `'a' || "${m}"`, `lower("${m}")`, `(SELECT "${m}")`, `"${m}"."x"`, `${m}.db`,
        'count', 'key', 'high_priority', 'like', `CASE WHEN 1 THEN '${m}' END`, `'a' LIKE`, `not`, `(${m}`, `${m})`, '?', ':p']);
    };
    const statements = (): string => pick([
      () => `${pick(['', 'EXPLAIN ', 'EXPLAIN QUERY PLAN '])}VACUUM ${pick(['', 'main ', 'temp '])}INTO ${operand()}${rnd() < 0.3 ? ` ${operand()}` : ''}`,
      () => `${pick(['', 'EXPLAIN '])}ATTACH ${pick(['', 'DATABASE '])}${operand()} AS ${operand()}${rnd() < 0.5 ? ` KEY ${operand()}` : ''}${rnd() < 0.2 ? ` KEY ${operand()}` : ''}`,
      () => `${pick(['', 'EXPLAIN '])}DETACH ${pick(['', 'DATABASE '])}${operand()}${rnd() < 0.2 ? ` ${operand()}` : ''}`,
    ])();
    const allowed = new Set(['EXPLAIN', 'QUERY', 'PLAN', 'VACUUM', 'main', 'temp', 'INTO', 'ATTACH', 'DETACH', 'DATABASE', 'AS', 'KEY', '?']);
    const dbs = [false, true].map((dqs) => new sqlite.DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: dqs }));
    let accepted = 0;
    let rejected = 0;
    try {
      for (let i = 0; i < 2000; i++) {
        const sql = statements();
        for (const db of dbs) {
          try {
            db.prepare(sql); // never stepped unless it is an EXPLAIN
            if (sql.startsWith('EXPLAIN')) db.prepare(sql).all();
            accepted++;
          } catch {
            rejected++;
          }
        }
        const out = normalizeSql(sql, { dialect: 'sqlite' }).sql;
        for (const word of out.split(/\s+/)) assert.ok(allowed.has(word), `${JSON.stringify(sql)} -> ${JSON.stringify(out)}`);
      }
    } finally {
      for (const db of dbs) db.close();
    }
    assert.ok(accepted > 300 && rejected > 300, `${accepted} accepted, ${rejected} rejected`);
    t.diagnostic(`${accepted} accepted and ${rejected} rejected statement/mode combinations`);
  });

  it('valid SQL next to the rules is unchanged', () => {
    const cases: Array<[string, string]> = [
      ['SELECT attach, vacuum, detach FROM "t" AS "u"', 'SELECT attach, vacuum, detach FROM "t" AS "u"'],
      ['INSERT INTO vacuum ("nA") VALUES (1)', 'INSERT INTO vacuum ("nA") VALUES (?)'],
      ['VACUUM', 'VACUUM'],
      ['VACUUM main', 'VACUUM main'],
      ["VACUUM INTO 'backup.db'; SELECT \"a\".\"b\" FROM \"t\"", 'VACUUM INTO ?; SELECT "a"."b" FROM "t"'],
      ["ATTACH 'f' AS x; DETACH x; SELECT count(*) FROM t", 'ATTACH ? AS ?; DETACH ?; SELECT COUNT(*) FROM t'],
    ];
    for (const [sql, expected] of cases) assert.equal(normalizeSql(sql, { dialect: 'sqlite' }).sql, expected, sql);
    // Other dialects are untouched by the SQLite rules.
    // Other dialects do not keep them at all.
    assert.equal(normalizeSql('VACUUM INTO backup', { dialect: 'generic' }).sql, '/* statement withheld: unsupported engine */');
    assert.equal(normalizeSql("ATTACH 'f' AS x KEY y", { dialect: 'generic' }).sql, '/* statement withheld: unsupported engine */');
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import {
  DashboardHandler,
  ERROR_CATEGORIES,
  SQLOrbit,
  SQLOrbitConfigError,
  classifyError,
  dialectForEngine,
  errorKind,
  isErrorCategory,
  normalizeSql,
  registerErrorClassifier,
  type DashboardRequest,
  type DashboardRoute,
  type QueryEvent,
  type RequestContext,
  type SQLOrbitOptions,
} from '@sqlorbit/core';

/**
 * Failed-query hardening F-1 to F-7 (G1 / SRC-01 follow-up). Every secret below is a synthetic marker.
 *
 * F-1: failed executions are grouped by (dialect, statement type, error category) only. The decisive checks compare
 * everything a dashboard user or the embedding application can read, fingerprints included and unmasked, between
 * workloads that differ only in a value: the outputs must be byte-identical.
 */
const NOW = 1_700_000_100_000;
const WITHHELD = '/* failed statements: SQL withheld */';
const FAILED_FP = /^x[0-9a-f]{32}$/;
const TOKEN = nodeCrypto.randomBytes(32).toString('base64url');

interface Captured {
  lines: string[];
  logger: { warn(m: string): void; error(m: string): void };
}
const capture = (): Captured => {
  const lines: string[] = [];
  return { lines, logger: { warn: (m) => lines.push(`W ${m}`), error: (m) => lines.push(`E ${m}`) } };
};
const lensWith = (options: SQLOrbitOptions = {}, cap = capture()) => ({ lens: new SQLOrbit({ enabled: true, ...options }, cap.logger, { NODE_ENV: 'test' }), cap });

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

/** Wraps a value in a Proxy that notes every trap that runs. */
const spyProxy = (ran: string[]) => (target: object): object =>
  new Proxy(target, new Proxy({}, { get: (_t, trap) => (...args: [never]) => (ran.push(String(trap)), (Reflect as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[trap]!(...args)) }));

/**
 * Serializes every observable output: record() return values, stored events, snapshot, every fingerprint's details,
 * every request's details, the authenticated API responses and the logger. Only request ids (a random per-instance
 * prefix) are replaced, by their position. Fingerprints are NOT masked.
 */
async function observeAll(lens: SQLOrbit, ctxs: RequestContext[], returned: Array<QueryEvent | undefined>, cap: Captured): Promise<string> {
  const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined }, now: () => NOW, apiRateLimit: { burst: 100_000, perSecond: 100_000 } });
  const snap = lens.snapshot(NOW);
  const parts: unknown[] = [
    returned.map((e) => (e ? { ...e, request: e.request?.id } : e)),
    lens.store.getEvents().map((e) => ({ ...e, request: e.request?.id })),
    snap,
    snap.fingerprints.map((f) => lens.fingerprint(f.fingerprint)),
    ctxs.map((c) => lens.request(c.id)),
    cap.lines,
  ];
  const bodies: string[] = [];
  for (const [route, param] of [['api-snapshot', undefined], ...snap.fingerprints.map((f) => ['api-fingerprint', f.fingerprint]), ...ctxs.map((c) => ['api-request', c.id])] as Array<[DashboardRoute, string | undefined]>) {
    const res = await handler.handle(req(route, param));
    assert.equal(res.status, 200, `${route} ${param}`);
    bodies.push(res.body.toString());
  }
  let text = JSON.stringify([parts, bodies]);
  ctxs.forEach((c, i) => (text = text.split(c.id).join(`<req${i}>`)));
  return text;
}

/** One application request whose statement fails, with fixed timing. */
function failingRequest(lens: SQLOrbit, sql: string, error: unknown, path = '/lookup', engine = 'postgres', at = NOW - 5_000): { ctx: RequestContext; event: QueryEvent | undefined } {
  const ctx = lens.beginRequest('POST', path);
  ctx.startedAt = at;
  const event = lens.record({ sql, parameters: [], engine, source: 'app', durationMs: 2, startedAt: at + 1, error, context: ctx });
  lens.endRequest(ctx, 500, path);
  ctx.durationMs = 10;
  return { ctx, event };
}

const lookupSql = (key: string) => `SELECT id, plan FROM accounts WHERE api_key = ${key}`;
const UNDEFINED_COLUMN = () => ({ code: '42703' });

describe('F-1: failure groups carry no equality signal about values', () => {
  it('online guess checking: a matching and a non-matching chosen guess produce byte-identical outputs', async () => {
    const run = async (guess: string) => {
      const { lens, cap } = lensWith();
      const victim = failingRequest(lens, lookupSql('sk_live_moss_marker'), UNDEFINED_COLUMN(), '/lookup', 'postgres', NOW - 9_000);
      const attacker = failingRequest(lens, lookupSql(guess), UNDEFINED_COLUMN(), '/lookup', 'postgres', NOW - 8_000);
      const text = await observeAll(lens, [victim.ctx, attacker.ctx], [victim.event, attacker.event], cap);
      lens.close();
      return { text, victimFp: victim.event!.info.fingerprint, attackerFp: attacker.event!.info.fingerprint };
    };
    const matching = await run('sk_live_moss_marker');
    const wrong = await run('sk_live_pine_marker');
    assert.equal(matching.victimFp, matching.attackerFp, 'the guess joins the victim group…');
    assert.equal(wrong.victimFp, wrong.attackerFp, '…whether it matches or not');
    assert.equal(matching.text, wrong.text, 'nothing observable depends on whether the guess matched');
    assert.ok(!matching.text.includes('marker'), 'no value is visible');
  });

  it('the Phase B dictionary attack recovers nothing: every guess lands in the victim group and counts move identically', async () => {
    const dictionary = ['amber', 'birch', 'cedar', 'delta', 'ember', 'fjord', 'gale', 'harbor', 'iris', 'jade', 'kelp', 'lumen', 'moss', 'nova', 'onyx', 'pine'].map((w) => `sk_live_${w}`);
    const { lens } = lensWith();
    const victim = failingRequest(lens, lookupSql('sk_live_moss'), UNDEFINED_COLUMN());
    const fp = victim.event!.info.fingerprint;
    const counts: number[] = [];
    const fingerprints = new Set<string>();
    for (const [i, g] of dictionary.entries()) {
      const { event } = failingRequest(lens, lookupSql(g), UNDEFINED_COLUMN(), '/lookup', 'postgres', NOW - 4_000 + i);
      fingerprints.add(event!.info.fingerprint);
      counts.push(lens.snapshot(NOW).fingerprints.find((f) => f.fingerprint === fp)!.count);
    }
    assert.deepEqual([...fingerprints], [fp]);
    assert.deepEqual(counts, dictionary.map((_, i) => i + 2), 'the count grows by one per guess, the right guess included');
    assert.equal(lens.snapshot(NOW).fingerprints.length, 1);
    lens.close();
  });

  it('passive observers cannot link requests by value: equal and distinct values give identical outputs', async () => {
    const run = async (keys: string[]) => {
      const { lens, cap } = lensWith();
      const runs = keys.map((k, i) => failingRequest(lens, lookupSql(k), UNDEFINED_COLUMN(), '/lookup', 'postgres', NOW - 9_000 + i * 100));
      const text = await observeAll(lens, runs.map((r) => r.ctx), runs.map((r) => r.event), cap);
      lens.close();
      return text;
    };
    const withPairs = await run(['k_amber', 'k_birch', 'k_amber', 'k_cedar', 'k_birch', 'k_delta']);
    const allDistinct = await run(['k_one', 'k_two', 'k_three', 'k_four', 'k_five', 'k_six']);
    assert.equal(withPairs, allDistinct);
  });

  it('different secrets in any position, every dialect: byte-identical outputs, fingerprints unmasked', async () => {
    const placements: Array<(s: string) => string> = [
      (s) => `SELECT * FROM users WHERE api_key = ${s}`,
      (s) => `SELECT ${s} FROM t`,
      (s) => `SELECT * FROM ${s}`,
      (s) => `SELECT "${s}" FROM t WHERE x = "${s}"`,
      (s) => `SELECT \`${s}\` FROM t`,
      (s) => `SELECT [${s}] FROM t`,
      (s) => `SELECT * FROM t WHERE a = '${s}'`,
      (s) => `SELECT 1 /* ${s} */ FROM t`,
      (s) => `SELECT $tag$${s}$tag$ FROM t`,
      (s) => `SELECT 1; DROP TABLE ${s}`,
      (s) => `SELECT 'a FROM ${s}`,
      (s) => `SELECT * FROM t WHERE a = :${s} AND b = @${s}`,
      (s) => `UPDATE users SET token = ${s} WHERE id = 1`,
      (s) => `DELETE FROM t WHERE ${s} = 1`,
      (s) => `EXPLAIN VACUUM INTO ${s}`,
      (s) => `EXPLAIN ATTACH 'f' AS 'a' LIKE KEY ${s}`,
      (s) => `SELECT ${'a,'.repeat(20_000)}${s} FROM t`,
    ];
    const secrets: Array<[string, string]> = [['alpha_marker_one', 'omega_marker_two_longer'], ['zq1', 'very_long_marker_value_0123456789_abcdefghij']];
    for (const engine of ['postgres', 'mariadb', 'sqlite', 'mssql']) {
      for (const place of placements) {
        for (const [a, b] of secrets) {
          const run = async (s: string) => {
            const { lens, cap } = lensWith();
            const one = failingRequest(lens, place(s), { code: 'X' }, '/p', engine);
            const two = failingRequest(lens, place(s), { code: 'X' }, '/p', engine, NOW - 4_000);
            const text = await observeAll(lens, [one.ctx, two.ctx], [one.event, two.event], cap);
            lens.close();
            return text;
          };
          const x = await run(a);
          const y = await run(b);
          assert.equal(x, y, `${engine}: ${place('<s>')}`);
          assert.ok(!/marker|zq1/.test(x), `${engine}: ${place('<s>')}`);
        }
      }
    }
  });

  it('documented residual: a value that changes the statement type or error category changes the group (both shown per event)', () => {
    const { lens } = lensWith();
    const first = (word: string, code: string) => lens.record({ sql: `${word} FROM t`, engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, error: { code }, context: null })!;
    const select = first('SELECT x', '42601');
    const other = first('marker_word x', '42601');
    assert.deepEqual([select.info.failureGroup?.statementType, other.info.failureGroup?.statementType], ['SELECT', 'OTHER']);
    assert.notEqual(select.info.fingerprint, other.info.fingerprint);
    const syntax = first('SELECT x', '42601');
    const missing = first('SELECT x', '42703');
    assert.deepEqual([syntax.error?.category, missing.error?.category], ['syntax', 'missing-object']);
    assert.notEqual(syntax.info.fingerprint, missing.info.fingerprint);
    lens.close();
  });
});

describe('F-1: failure groups, categories, endpoints and lookup', () => {
  it('the group is keyed by dialect, statement type and category; endpoints, source, request and engine alias are not', () => {
    const { lens } = lensWith();
    const fp = (sql: string, error: unknown, opts: { engine?: string; source?: string; ctx?: RequestContext | null; params?: unknown } = {}) =>
      lens.record({ sql, parameters: opts.params, engine: opts.engine ?? 'postgres', source: opts.source ?? 'a', durationMs: 1, startedAt: NOW, error, context: opts.ctx ?? null })!.info.fingerprint;
    const base = fp('SELECT 1 FROM t', { code: '42703' });
    const a = lens.beginRequest('GET', '/a');
    const b = lens.beginRequest('POST', '/b/c');
    assert.equal(fp('SELECT 2 FROM u', { code: '42703' }, { ctx: a }), base, 'endpoint is no group label');
    assert.equal(fp('SELECT 3 FROM v', { code: '42703' }, { ctx: b, source: 'other-adapter', params: [1, 2, 3] }), base, 'nor source or parameters');
    assert.equal(fp('SELECT 4', { code: '42703', errno: 7, sqlState: '42703', message: 'x' }, { engine: 'postgresql' }), base, 'nor raw engine alias or driver metadata');
    assert.equal(fp('SELECT 5', { code: '42883' }), base, 'two codes of one category share the group');
    assert.notEqual(fp('SELECT 1 FROM t', { code: '23505' }), base, 'category');
    assert.notEqual(fp('INSERT INTO t VALUES (1)', { code: '42703' }), base, 'statement type');
    assert.notEqual(fp('SELECT 1 FROM t', { code: '42703' }, { engine: 'mysql' }), base, 'dialect');
    lens.endRequest(a, 500, '/a');
    lens.endRequest(b, 500, '/b/:id');
    const row = lens.snapshot(NOW).fingerprints.find((f) => f.fingerprint === base)!;
    assert.deepEqual(row.failureGroup, { dialect: 'postgres', statementType: 'SELECT', category: 'missing-object' });
    assert.deepEqual(row.endpoints.map((e) => e.endpoint).sort(), ['GET /a', 'POST /b/:id'], 'endpoints stay in the breakdown');
    assert.deepEqual([row.count, row.requestCount, row.outsideRequestCount], [5, 2, 3]);
    lens.close();
  });

  it('one group per label triple on an unknown engine: nothing of the statement is read, so its type is OTHER whatever it holds, and only the category differs', () => {
    const { lens } = lensWith();
    const seen = new Set<string>();
    const statements = ['SELECT 1', 'INSERT INTO t VALUES (1)', 'UPDATE t SET a = 1', 'DELETE FROM t', 'REPLACE INTO t VALUES (1)', 'BEGIN', 'CREATE TABLE t (a int)', 'SET a = 1', 'EXPLAIN SELECT 1', 'CALL p()', 'marker FROM t'];
    for (const sql of statements) {
      for (const category of ERROR_CATEGORIES) {
        registerErrorClassifier(`hardening-fixed-${category}`, { classify: () => category });
        // Custom labels map to the generic dialect, which reads nothing of the statement.
        const e = lens.record({ sql, engine: `hardening-fixed-${category}`, source: 't', durationMs: 1, startedAt: NOW, error: { code: 'X' }, context: null })!;
        assert.equal(e.info.failureGroup?.category, category);
        seen.add(e.info.fingerprint);
        assert.match(e.info.fingerprint, FAILED_FP);
      }
    }
    assert.equal(seen.size, ERROR_CATEGORIES.length);
    lens.close();
  });

  it('API lookup by group fingerprint; group wording never describes one statement', async () => {
    const { lens } = lensWith();
    const ctx = lens.beginRequest('GET', '/w');
    for (const sql of ['SELECT a FROM t1', 'SELECT b FROM t2 WHERE c = 1']) lens.record({ sql, engine: 'mysql', source: 't', durationMs: 1, startedAt: NOW, error: { code: 'ER_NO_SUCH_TABLE', errno: 1146 }, context: ctx });
    lens.endRequest(ctx, 500, '/w');
    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined }, now: () => NOW });
    const snap = lens.snapshot(NOW);
    const group = snap.fingerprints[0]!;
    const res = await handler.handle(req('api-fingerprint', group.fingerprint));
    assert.equal(res.status, 200);
    const details = JSON.parse(res.body.toString());
    assert.deepEqual(details.stats.failureGroup, { dialect: 'mysql', statementType: 'SELECT', category: 'missing-object' });
    assert.equal(details.stats.sql, WITHHELD);
    assert.equal(details.stats.count, 2);
    const text = JSON.stringify([snap.warnings, details.warnings]);
    assert.doesNotMatch(text, /this statement|of this query/);
    assert.match(text, /failure group mysql · SELECT · missing-object/);
    assert.match(text, /can come from different statements/);
    lens.close();
  });

  it('a hashing exception never discloses SQL and never loses failure accounting (F-5)', () => {
    const { lens } = lensWith();
    const ctx = lens.beginRequest('GET', '/h');
    // The module object itself (not an import namespace copy): what sql/withheld.ts calls createHmac on.
    const crypto = require('node:crypto') as { createHmac: typeof nodeCrypto.createHmac };
    const original = crypto.createHmac;
    let e: QueryEvent | undefined;
    try {
      crypto.createHmac = (() => {
        throw new Error('hmac unavailable secret_hmac_marker');
      }) as never;
      e = lens.record({ sql: 'SELECT secret_hash_marker FROM t', engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, error: { code: '42703' }, context: ctx });
    } finally {
      crypto.createHmac = original;
    }
    lens.endRequest(ctx, 500, '/h');
    assert.ok(e, 'recorded');
    assert.deepEqual([e.info.fingerprint, e.info.sql, e.info.failureGroup, e.success], [`x${'0'.repeat(32)}`, WITHHELD, undefined, false]);
    assert.deepEqual([ctx.queryCount, ctx.errorCount, lens.snapshot(NOW).summary.errorQueries], [1, 1, 1]);
    assert.doesNotMatch(JSON.stringify([lens.store.getEvents(), lens.snapshot(NOW), lens.request(ctx.id)]), /secret_/);
    const w = lens.snapshot(NOW).warnings.find((x) => x.kind === 'query-error')!;
    // R-4: the fallback row is described as ungrouped failed executions, never as a one-category group.
    assert.equal(w.title, 'Ungrouped failed executions');
    assert.match(w.explanation, /could not be assigned to a failure group \(ungrouped\)/);
    lens.close();
  });
});

describe('F-3: custom classifiers and engine labels', () => {
  it('registerErrorClassifier validates its arguments', () => {
    assert.throws(() => registerErrorClassifier('' as string, { classify: () => 'syntax' }), TypeError);
    assert.throws(() => registerErrorClassifier(42 as unknown as string, { classify: () => 'syntax' }), TypeError);
    assert.throws(() => registerErrorClassifier('hardening-bad', null as never), TypeError);
    assert.throws(() => registerErrorClassifier('hardening-bad', { classify: 'syntax' } as never), TypeError);
    assert.ok(ERROR_CATEGORIES.every(isErrorCategory));
    for (const v of ['', 'Syntax', 'syntax ', 'toString', '__proto__', null, undefined, 1, new String('syntax')]) assert.equal(isErrorCategory(v), false, String(v));
  });

  it('an answer outside the fixed categories, or a throw, is discarded: no custom text reaches any output', async () => {
    registerErrorClassifier('hardening-arbitrary', { classify: () => 'marker_category_text' as never });
    registerErrorClassifier('hardening-passthru', { classify: (code) => (code ? code.toLowerCase() : undefined) as never });
    registerErrorClassifier('hardening-throws', {
      classify: (code) => {
        throw new Error(`classifier saw ${code}`);
      },
    });
    registerErrorClassifier('hardening-object', { classify: () => ({ toString: () => 'syntax' }) as never });
    const { lens, cap } = lensWith();
    const ctxs: RequestContext[] = [];
    const returned: Array<QueryEvent | undefined> = [];
    for (const engine of ['hardening-arbitrary', 'hardening-passthru', 'hardening-throws', 'hardening-object']) {
      const r = failingRequest(lens, 'SELECT 1', { code: 'ER_MARKER_ALICE_SECRET', errno: 424242, sqlState: 'MRKR1' }, '/c', engine);
      ctxs.push(r.ctx);
      returned.push(r.event);
      assert.equal(r.event?.error?.category, 'unknown', engine);
    }
    const text = await observeAll(lens, ctxs, returned, cap);
    assert.doesNotMatch(text.toLowerCase(), /marker|alice|424242|mrkr1/);
    assert.deepEqual(cap.lines, [], 'a throwing classifier is not even logged');
    assert.equal(lens.store.counters.internalErrors, 0);
    lens.close();
  });

  it('prototype-key engine labels are ordinary labels: recorded, counted, generic dialect', () => {
    const { lens, cap } = lensWith();
    const ctx = lens.beginRequest('GET', '/p');
    for (const engine of ['constructor', '__proto__', 'CONSTRUCTOR', 'hasOwnProperty', 'toString', 'valueOf', '__defineGetter__', 'prototype']) {
      const e = lens.record({ sql: 'SELECT 1', engine, source: 't', durationMs: 1, startedAt: NOW, error: { code: 'ER_DUP_ENTRY' }, context: ctx });
      assert.ok(e, engine);
      assert.equal(e.info.failureGroup?.dialect, 'generic');
      assert.equal(dialectForEngine(engine), 'generic');
    }
    lens.endRequest(ctx, 500, '/p');
    assert.deepEqual([ctx.errorCount, lens.snapshot(NOW).summary.errorQueries, lens.store.counters.internalErrors], [8, 8, 0]);
    assert.deepEqual(cap.lines, []);
    lens.close();
  });

  it('a classifier registered as "__proto__" is an ordinary entry; Object.prototype is untouched', () => {
    registerErrorClassifier('__proto__', { classify: () => 'timeout' });
    assert.equal(({} as Record<string, unknown>).classify, undefined);
    assert.equal(classifyError({ code: 'X' }, '__proto__').category, 'timeout');
    assert.equal(classifyError({ code: 'X' }, 'classify').category, 'unknown');
    assert.equal(classifyError({ code: 'X' }, 'hardening-never-registered').category, 'unknown');
  });

  it('classifyError never throws, whatever the error or engine', () => {
    const hostile = new Proxy({}, { get() { throw new Error('trap marker'); }, getPrototypeOf() { throw new Error('trap marker'); } });
    for (const [error, engine] of [[hostile, 'mysql'], [{ code: 'X' }, 42], [{ code: 'X' }, undefined], [Symbol('s'), 'postgres']] as Array<[unknown, unknown]>) {
      const info = classifyError(error, engine as string);
      assert.ok(isErrorCategory(info.category));
      assert.doesNotMatch(JSON.stringify(info), /marker/);
    }
  });
});

describe('F-4: internal logging is fixed text', () => {
  it('record() failures log a fixed line without the exception text, once', () => {
    const { lens, cap } = lensWith();
    const text = { toString: () => { throw new Error('statement marker_secret'); } } as unknown as string;
    const input = (sql: string, error?: Error) => ({ sql, engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, error, context: null, get parameters(): unknown { throw new Error('parameter trap marker_param_value'); } });
    // Successful statement whose text cannot be had from the input: record() fails internally.
    assert.equal(lens.record(input(text)), undefined);
    assert.equal(lens.record(input(text)), undefined);
    assert.deepEqual(cap.lines, ['E failed to record a query (Error; further errors are only counted)']);
    // A failed one is kept. And parameters that cannot be had from the input are no parameters, for either: the getter does not run (source review of c72653b, finding 4).
    for (const e of [lens.record(input(text, new Error('x'))), lens.record(input('SELECT 3', new Error('x'))), lens.record(input('SELECT 3'))]) assert.equal(e?.paramCount, 0);
    assert.equal(lens.store.counters.internalErrors, 2);
    // A proxy that throws is no failure any more: none of its traps runs.
    const trap = new Proxy({}, { ownKeys() { throw new Error('parameter trap marker_param_value'); } });
    assert.equal(lens.record({ sql: 'SELECT 1', parameters: trap, engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, context: null })?.paramCount, 0);
    assert.deepEqual([lens.store.counters.internalErrors, cap.lines.length], [2, 1]);
    lens.close();
  });

  it('the default logger (console.error) receives the same fixed text', () => {
    const seen: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => void seen.push(a.map(String).join(' '));
    try {
      const lens = new SQLOrbit({ enabled: true }, undefined, { NODE_ENV: 'test' });
      lens.record({ sql: { toString: () => { throw new Error('tostring marker_secret'); } } as unknown as string, engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, context: null });
      lens.onClose(() => {
        throw new Error('teardown marker_secret');
      });
      lens.close();
    } finally {
      console.error = original;
    }
    assert.deepEqual(seen, ['[SQLOrbit] failed to record a query (Error; further errors are only counted)', '[SQLOrbit] teardown failed (Error)']);
  });

  it('errorKind describes a thrown value by its built-in class only', () => {
    class Custom extends Error {
      override name = 'marker_name';
    }
    const results = [new TypeError('m'), new RangeError('m'), new SyntaxError('m'), new ReferenceError('m'), new Custom('m'), 'marker string', null, undefined, { message: 'marker' },
      new Proxy({}, { getPrototypeOf() { throw new Error('marker'); } })].map(errorKind);
    assert.deepEqual(results, ['TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'Error', 'non-Error value', 'non-Error value', 'non-Error value', 'non-Error value', 'unreadable value']);
  });

  // Assessment of 9f7687d, finding 2: `instanceof` asked a thrown Proxy for its prototype, which ran its trap.
  it('errorKind runs no code of a thrown value: no trap, no getter, no Symbol.hasInstance', () => {
    const ran: string[] = [];
    const spy = spyProxy(ran);
    class Sub extends RangeError {}
    const getters = Object.defineProperties(new TypeError('m'), Object.fromEntries(['name', 'message', 'stack', 'constructor', 'cause'].map((k) => [k, { get: () => ran.push(k) }])));
    const long = Array.from({ length: 5_000 }).reduce<object>((p) => Object.create(p) as object, new Error('m'));
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    Object.defineProperty(Error, Symbol.hasInstance, { configurable: true, value: () => ran.push('hasInstance') > 0 });
    try {
      const values = [spy({}), spy(new Error('m')), spy(() => 0), Object.create(spy({})), Object.create(Object.create(spy(new Error('m')))), revoked.proxy, long];
      assert.deepEqual(values.map(errorKind), values.map(() => 'unreadable value'));
      assert.deepEqual([getters, new Sub('m'), Object.create(new SyntaxError('m')), Object.create(null), () => 0, []].map(errorKind), ['TypeError', 'RangeError', 'SyntaxError', 'non-Error value', 'non-Error value', 'non-Error value']);
    } finally {
      delete (Error as { [Symbol.hasInstance]?: unknown })[Symbol.hasInstance];
    }
    assert.deepEqual(ran, []);
  });

  it('a recording that fails with a thrown Proxy: none of its traps runs, the log line is fixed, and capture goes on', () => {
    for (const capture of ['full', 'restricted'] as const) {
      const ran: string[] = [];
      const spy = spyProxy(ran);
      for (const thrown of [spy({}), spy(new Error('marker_secret')), Object.create(spy({}))] as unknown[]) {
        const { lens, cap } = lensWith({ capture });
        const failing = { toString: () => { throw thrown; } } as unknown as string;
        const input = { sql: 'SELECT a FROM t WHERE b = $1', parameters: [1], engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, context: null };
        for (let i = 0; i < 2; i++) assert.equal(lens.record({ ...input, sql: failing }), undefined);
        assert.deepEqual(cap.lines, ['E failed to record a query (unreadable value; further errors are only counted)']);
        assert.deepEqual([lens.store.counters.internalErrors, lens.store.eventCount], [2, 0]);
        // A failed statement is kept in its group, without its text.
        assert.equal(lens.record({ ...input, sql: failing, error: new Error('x') })?.success, false);
        assert.ok(lens.record(input));
        assert.doesNotMatch(JSON.stringify([lens.store.getEvents(), lens.snapshot(NOW), cap.lines]), /marker/);
        assert.deepEqual(ran, []);
        lens.close();
      }
    }
  });

  it('a teardown that throws a Proxy: the same', () => {
    const ran: string[] = [];
    const { lens, cap } = lensWith();
    lens.onClose(() => {
      throw spyProxy(ran)(new Error('marker'));
    });
    lens.close();
    assert.deepEqual([cap.lines, ran], [['E teardown failed (unreadable value)'], []]);
  });
});

// Assessments of 9f7687d (finding 1) and e8e8dc7 (findings 1 to 3): matching wrote to the application's own RegExp, and custom matchers ran its code.
describe('a configured RegExp belongs to the application', () => {
  const statement = (sql: string, extra: object = {}) => ({ sql, parameters: [1, 2, 3], engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, context: null, ...extra });
  const PAGED = 'SELECT a FROM t WHERE b = $1 LIMIT $2 OFFSET $3';

  it('its lastIndex is as before after every kind of recording and every analysis, whatever its flags and value', () => {
    const odd = { valueOf: () => assert.fail('lastIndex was read as a number') };
    for (const flags of ['', 'g', 'y', 'gi', 'gy']) {
      for (const source of ['SELECT', 'nowhere']) {
        for (const lastIndex of [0, 5, 1e9, -1, odd as unknown as number]) {
          const mine = [new RegExp(source, flags), new RegExp(source, flags)] as const;
          for (const p of mine) p.lastIndex = lastIndex;
          for (const options of [{ ignoreQueries: [mine[0]] }, { nPlusOne: { minRepeats: 2, minDistinctParameterSets: 2, ignore: [mine[1]] } }, { capture: 'restricted', nPlusOne: { ignore: [mine[1]] } }] as SQLOrbitOptions[]) {
            const { lens } = lensWith(options);
            const ctx = lens.beginRequest('GET', '/r');
            for (let i = 0; i < 6; i++) {
              lens.record(statement(PAGED, { parameters: [i, 2, 3], context: ctx }));
              lens.record(statement('SELECT a FROM t WHERE b = $1', { parameters: [i], context: ctx }));
            }
            lens.record(statement('SELECT 1', { error: new Error('x') }));
            lens.endRequest(ctx, 200, '/r');
            const { fingerprints } = lens.snapshot(NOW);
            for (const f of fingerprints) lens.fingerprint(f.fingerprint);
            lens.request(ctx.id);
            assert.equal(lens.store.counters.internalErrors, 0);
            lens.close();
          }
          for (const p of mine) assert.equal(p.lastIndex, lastIndex, `/${source}/${flags}`);
        }
      }
    }
  });

  it('matching is as documented: each statement from its start, with every flag, a lastIndex set, or a frozen RegExp', () => {
    const sqls = ['SELECT a FROM t WHERE d = ?', 'SELECT b FROM t WHERE d = ?', 'SELECT c FROM t WHERE d = ?'];
    let hits = 0;
    for (const flags of ['', 'd', 'g', 'i', 'm', 's', 'u', 'v', 'y', 'gi', 'gy', 'dgimsuy']) {
      for (const source of ['SELECT a', 'select a', '^SELECT [ab]', 'b FROM', 't.WHERE', '\\bd = \\?$', 'nowhere']) {
        for (const prepare of [(p: RegExp) => p, (p: RegExp) => Object.assign(p, { lastIndex: 7 }), (p: RegExp) => Object.freeze(p)]) {
          const matched = sqls.filter((sql) => new RegExp(source, flags).test(sql));
          hits += matched.length;
          const run = (options: SQLOrbitOptions) => {
            const { lens } = lensWith(options);
            const ctx = lens.beginRequest('GET', '/m');
            for (let i = 0; i < 4; i++) for (const sql of sqls) lens.record(statement(sql.replace('?', '$1'), { parameters: [i], context: ctx }));
            lens.endRequest(ctx, 200, '/m');
            const { ignored, internalErrors } = lens.store.counters;
            const reported = lens.snapshot(NOW).warnings.filter((w) => w.kind === 'possible-n-plus-one').map((w) => w.sql).sort();
            lens.close();
            return { ignored, internalErrors, reported };
          };
          const rest = sqls.filter((sql) => !matched.includes(sql));
          const limits = { minRepeats: 2, minDistinctParameterSets: 2 };
          const name = `/${source}/${flags}`;
          assert.deepEqual(run({ ignoreQueries: [prepare(new RegExp(source, flags))], nPlusOne: limits }), { ignored: 4 * matched.length, internalErrors: 0, reported: rest }, name);
          assert.deepEqual(run({ nPlusOne: { ...limits, ignore: [prepare(new RegExp(source, flags))] } }), { ignored: 0, internalErrors: 0, reported: rest }, name);
        }
      }
    }
    assert.ok(hits > 100, String(hits));
  });

  it('a loop of the application over its own RegExp is not disturbed by the statements it runs', () => {
    const mine = /\w+/g;
    const { lens } = lensWith({ ignoreQueries: [mine] });
    const words: string[] = [];
    for (let m = mine.exec('one two three'); m && words.length < 10; m = mine.exec('one two three')) {
      words.push(m[0]);
      lens.record(statement('SELECT 1'));
    }
    assert.deepEqual([words, lens.store.counters.ignored], [['one', 'two', 'three'], 3]);
    lens.close();
  });

  it('anything but an ordinary RegExp is refused when SQLOrbit is created, without running its test or exec', () => {
    const run = () => assert.fail('code of the pattern ran');
    class Sub extends RegExp {}
    class Custom extends RegExp {
      override exec(): null {
        return run();
      }
    }
    const lookalike = Object.create(RegExp.prototype, { test: { value: run } }) as RegExp;
    // As in finding 1 of the assessment of e8e8dc7: only test is bound to the RegExp behind the Proxy.
    const target = /SELECT/g;
    const bound = new Proxy(target, { get: (t, key, self) => (key === 'test' ? t.test.bind(t) : Reflect.get(t, key, self) as unknown) });
    const own = (key: PropertyKey, value: unknown = run) => Object.defineProperty(/SELECT/g, key, { value });
    const getter = Object.defineProperty(/SELECT/, 'test', { get: run });
    const refused = [new Sub('x'), new Custom('x', 'g'), lookalike, bound, new Proxy(/x/, {}), own('test'), own('exec'), own('flags', ''), own(Symbol.match, false), getter, Object.setPrototypeOf(/x/, null), Object.setPrototypeOf(/x/, Sub.prototype)] as RegExp[];
    for (const [i, pattern] of refused.entries()) {
      for (const [name, options] of [['ignoreQueries', { ignoreQueries: ['x', pattern] }], ['nPlusOne.ignore', { nPlusOne: { ignore: ['x', pattern] } }]] as Array<[string, SQLOrbitOptions]>) {
        assert.throws(() => lensWith(options), (e: Error) => e instanceof SQLOrbitConfigError && e.message.includes(`${name}[1] must be `) && !e.message.includes('SELECT'), `${i} ${name}`);
      }
    }
    assert.equal(target.lastIndex, 0);
  });

  it('patterns are taken when SQLOrbit is created: what happens to the RegExp or the list later does not count, and none of its code runs', () => {
    const mine = /SELECT a/g;
    const list = [mine];
    for (const options of [{ ignoreQueries: list }, { capture: 'restricted', nPlusOne: { ignore: list } }] as SQLOrbitOptions[]) {
      const { lens } = lensWith(options);
      Object.assign(mine, { test: () => assert.fail('test ran'), exec: () => assert.fail('exec ran'), lastIndex: { valueOf: () => assert.fail('lastIndex was read as a number') } });
      list.push(/SELECT/g);
      const ctx = lens.beginRequest('GET', '/l');
      for (let i = 0; i < 6; i++) for (const column of ['a', 'b']) lens.record(statement(`SELECT ${column} FROM t WHERE d = $1`, { parameters: [i], context: ctx }));
      lens.endRequest(ctx, 200, '/l');
      assert.deepEqual([lens.store.counters.ignored, lens.store.counters.internalErrors], [options.ignoreQueries ? 6 : 0, 0]);
      assert.equal(lens.snapshot(NOW).summary.possibleNPlusOne, 1);
      lens.close();
      list.length = 1;
      for (const key of ['test', 'exec'] as const) delete (mine as Partial<RegExp>)[key];
    }
  });

  it('no SQL text stays behind as the last RegExp subject (P-2), whether a pattern matches or not', () => {
    for (const pattern of [/SELECT marker/, /SELECT marker/g, /marker_\w+/y, /nowhere/]) {
      for (const options of [{ ignoreQueries: [pattern] }, { nPlusOne: { ignore: [pattern] } }] as SQLOrbitOptions[]) {
        const { lens } = lensWith(options);
        for (const error of [undefined, new Error('x')]) {
          /before/.test('before');
          lens.record(statement('SELECT marker_column FROM t WHERE b = $1 LIMIT $2 OFFSET $3', { error }));
          assert.deepEqual([RegExp.input, RegExp.lastMatch, RegExp.rightContext], ['', '', '']);
        }
        lens.close();
      }
    }
  });
});

describe('F-5: fallback, ignore rules and accounting', () => {
  it('unexpected engine, source and timing types keep the failure recorded and counted consistently', () => {
    const { lens } = lensWith();
    const ctx = lens.beginRequest('GET', '/acct');
    const inputs: Array<Record<string, unknown>> = [
      { engine: 42 }, { engine: undefined }, { engine: { toString: () => 'sqlite' } }, { source: 7 }, { startedAt: 10n }, { startedAt: 'yesterday' }, { durationMs: -5 }, { engine: '__proto__' },
    ];
    for (const extra of inputs) {
      const e = lens.record({ sql: 'SELECT secret_acct FROM t', engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, error: { code: '42703' }, context: ctx, ...extra } as never);
      assert.ok(e, JSON.stringify(extra, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v)));
    }
    lens.endRequest(ctx, 500, '/acct');
    const snap = lens.snapshot(NOW);
    const endpoint = snap.endpoints.find((x) => x.endpoint === 'GET /acct')!;
    assert.deepEqual([ctx.queryCount, ctx.errorCount, snap.summary.errorQueries, endpoint.errorQueries, lens.store.counters.internalErrors], [8, 8, 8, 8, 0]);
    assert.doesNotMatch(JSON.stringify(snap), /secret_acct/);
    lens.close();
  });

  it('a successful statement that cannot be recorded is not counted either', () => {
    const { lens } = lensWith();
    const ctx = lens.beginRequest('GET', '/s');
    assert.equal(lens.record({ sql: 'SELECT 1', engine: 42 as never, source: 't', durationMs: 1, startedAt: NOW, context: ctx }), undefined);
    lens.endRequest(ctx, 200, '/s');
    assert.deepEqual([ctx.queryCount, ctx.errorCount, lens.store.eventCount, lens.store.counters.internalErrors], [0, 0, 0, 1]);
    lens.close();
  });

  it('unreadable SQL joins its OTHER group like any OTHER failure; ignore rules apply where the SQL can be read', () => {
    const { lens } = lensWith({ ignoreQueries: ['ignore_me'] });
    const ctx = lens.beginRequest('GET', '/ig');
    const rec = (sql: unknown, error?: unknown) => lens.record({ sql: sql as string, engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, error, context: ctx });
    assert.equal(rec('SELECT ignore_me FROM t', { code: '42703' }), undefined, 'readable failed SQL is matched');
    const unreadable = rec({ toString() { throw new Error('ignore_me secret'); } }, { code: '42703' })!;
    const other = rec('marker_word FROM t', { code: '42703' })!;
    assert.equal(unreadable.info.fingerprint, other.info.fingerprint, 'no separate fallback row for unrelated failures');
    assert.deepEqual(unreadable.info.failureGroup, { dialect: 'postgres', statementType: 'OTHER', category: 'missing-object' });
    assert.equal(rec('SELECT ignore_me FROM t'), undefined);
    lens.endRequest(ctx, 500, '/ig');
    assert.deepEqual([lens.store.counters.ignored, ctx.queryCount, ctx.errorCount], [2, 2, 2]);
    lens.close();
  });

  it('unrelated failures of different categories, engines and endpoints are never merged into one row', () => {
    const { lens } = lensWith();
    const throwing = { toString() { throw new Error('x'); } };
    for (const [path, engine, error] of [['/a', 'postgres', { code: '42703' }], ['/b', 'mysql', { code: 'ER_DUP_ENTRY', errno: 1062 }], ['/c', 'sqlite', { code: 'SQLITE_BUSY' }]] as const) {
      failingRequest(lens, throwing as unknown as string, error, path, engine);
    }
    const rows = lens.snapshot(NOW).fingerprints;
    assert.equal(rows.length, 3);
    for (const r of rows) assert.equal(Object.keys(r.errorCategories).length, 1);
    lens.close();
  });
});

describe('F-6: SQL-shape heuristics consider successful executions only', () => {
  it('failed executions carry no keyed hash and never raise N+1 or repeated-query warnings', () => {
    const { lens } = lensWith({ nPlusOne: { minRepeats: 3, minDistinctParameterSets: 3 }, repeatedIdentical: { minRepeats: 3 } });
    const ctx = lens.beginRequest('GET', '/loop');
    const events: QueryEvent[] = [];
    for (let i = 0; i < 6; i++) events.push(lens.record({ sql: 'SELECT * FROM items WHERE id = $1', parameters: [i], engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW + i, error: { code: '57014' }, context: ctx })!);
    for (let i = 0; i < 6; i++) events.push(lens.record({ sql: 'SELECT * FROM items WHERE id = 1', parameters: [], engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW + 10 + i, error: { code: '57014' }, context: ctx })!);
    lens.endRequest(ctx, 500, '/loop');
    for (const e of events) assert.deepEqual([e.paramHash, e.rowKeyHash], [undefined, undefined]);
    const snap = lens.snapshot(NOW);
    assert.deepEqual(snap.warnings.map((w) => w.kind), ['query-error']);
    assert.deepEqual([snap.summary.errorQueries, snap.endpoints[0]?.errorQueries, ctx.errorCount], [12, 12, 12]);
    lens.close();
  });

  it('a successful N+1 keeps its warning; a failed SELECT is never its "preceding" query', () => {
    const { lens } = lensWith({ nPlusOne: { minRepeats: 3, minDistinctParameterSets: 3 } });
    const ctx = lens.beginRequest('GET', '/n');
    lens.record({ sql: 'SELECT * FROM parents', engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW, context: ctx });
    lens.record({ sql: 'SELECT * FROM broken WHERE x = secret_prev', engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW + 1, error: { code: '42703' }, context: ctx });
    for (let i = 0; i < 4; i++) {
      lens.record({ sql: 'SELECT * FROM children WHERE parent = $1', parameters: [i], engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW + 2 + i, context: ctx });
      if (i === 1) lens.record({ sql: 'SELECT * FROM children WHERE parent = $1', parameters: [i], engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW + 2 + i, error: { code: '57014' }, context: ctx });
    }
    lens.endRequest(ctx, 200, '/n');
    const w = lens.snapshot(NOW).warnings.find((x) => x.kind === 'possible-n-plus-one')!;
    assert.equal(w.sql, 'SELECT * FROM children WHERE parent = ?');
    assert.equal(w.evidence.samples[0]?.precedingSql, 'SELECT * FROM parents');
    assert.equal(w.evidence.samples[0]?.repeats, 4, 'the failed execution is not counted in the successful shape');
    lens.close();
  });
});

describe('F-7: SQLite engine labels', () => {
  it('labels naming the SQLite library select the SQLite rules; unverified ones stay generic', () => {
    const sqlite = ['sqlite', 'better-sqlite3', 'sqljs', 'capacitor', 'cordova', 'expo', 'nativescript', 'react-native', 'node:sqlite', 'sqlite3', 'SQLite3', 'Node:SQLite'];
    const generic = ['libsql', 'better-sqlite', 'bun:sqlite', 'd1', 'sqlite-wasm', 'turso', 'my-sqlite', ''];
    for (const l of sqlite) assert.equal(dialectForEngine(l), 'sqlite', l);
    for (const l of generic) assert.equal(dialectForEngine(l), 'generic', l);
  });

  it('SQLite redaction applies to node:sqlite and sqlite3; a generic label keeps no SQLite command at all', () => {
    const sql = 'SELECT "marker_dqs_value" FROM t; VACUUM INTO bare_marker_path';
    for (const engine of ['node:sqlite', 'sqlite3']) assert.equal(normalizeSql(sql, { dialect: dialectForEngine(engine) }).sql, 'SELECT ? FROM t; VACUUM INTO ?', engine);
    assert.equal(normalizeSql(sql, { dialect: dialectForEngine('libsql') }).sql, '/* statement withheld: unsupported engine */', 'use engine "sqlite" for SQLite-derived engines');
  });

  it('the error classifier follows the dialect of a label without its own classifier', () => {
    assert.deepEqual(classifyError({ code: 'SQLITE_CONSTRAINT_UNIQUE', errno: 19 }, 'better-sqlite3'), { category: 'constraint', code: 'SQLITE_CONSTRAINT_UNIQUE', errno: 19, sqlState: undefined, message: 'Constraint violation' });
    assert.equal(classifyError({ code: '42P01' }, 'cockroachdb').category, 'missing-object');
    assert.equal(classifyError({ code: 'ER_DUP_ENTRY', errno: 1062 }, 'aurora-mysql').category, 'constraint');
    assert.equal(classifyError({ code: 'SQLITE_BUSY' }, 'libsql').category, 'unknown', 'generic label: no SQLite classifier');
  });
});

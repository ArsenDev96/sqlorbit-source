import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SQLOrbit, hashParameters, normalizeSql, type QueryEvent, type Warning } from '@sqlorbit/core';
import { digestExecution as digestOfSet, parameterSet } from '../src/params';
import { silentLogger, withoutPaging } from './helpers';

/**
 * DI-1 to DI-4 and DI-6 (diagnostic integrity), A-1 and A-2 (cost), from the review of an earlier development commit. Each case is what failed there, next to the
 * controls that must keep working. Synthetic SQL and parameters only.
 */
let clock = 1_700_000_000_000;
type Exec = [sql: string, parameters?: unknown];

function lensOf(options = {}): SQLOrbit {
  return new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
}

/** Runs `execs` in one request on `engine` and returns the warnings and the recorded events. */
function inRequest(engine: string, execs: Exec[], lens = lensOf()): { warnings: Warning[]; events: QueryEvent[]; lens: SQLOrbit } {
  const ctx = lens.beginRequest('GET', '/r');
  for (const [sql, parameters] of execs) lens.record({ sql, parameters, durationMs: 1, startedAt: clock++, engine, source: 'test', context: ctx });
  lens.endRequest(ctx, 200, '/r');
  return { warnings: lens.snapshot().warnings, events: lens.store.getEvents(), lens };
}
const digestExecution = (sql: string, parameters: unknown) => digestOfSet(sql, parameterSet(parameters));
const kinds = (w: Warning[]) => w.map((x) => x.kind);
const six = (f: (i: number) => Exec): Exec[] => [1, 2, 3, 4, 5, 6].map(f);

describe('DI-1: an N+1 under a paging clause with named placeholders is reported', () => {
  for (const [engine, sql, params] of [
    ['mysql', 'SELECT * FROM c WHERE post_id = :p ORDER BY id LIMIT :a OFFSET :b', (p: number) => ({ p, a: 10, b: 0 })],
    ['mysql', 'SELECT * FROM c WHERE post_id = :p ORDER BY id LIMIT :a, :b', (p: number) => ({ p, a: 0, b: 10 })],
    ['sqlite', 'SELECT * FROM c WHERE post_id = :p ORDER BY id LIMIT :a OFFSET :b', (p: number) => ({ p, a: 10, b: 0 })],
    ['sqlite', 'SELECT * FROM c WHERE post_id = @p ORDER BY id LIMIT @a OFFSET @b', (p: number) => ({ p, a: 10, b: 0 })],
    ['sqlite', 'SELECT * FROM c WHERE post_id = $p ORDER BY id LIMIT $a OFFSET $b', (p: number) => ({ ':p': p, ':a': 10, ':b': 0 })],
  ] as const) {
    it(`${engine}: ${sql.slice(sql.indexOf('LIMIT'))}`, () => {
      assert.deepEqual(kinds(inRequest(engine, six((p) => [sql, params(p)])).warnings), ['possible-n-plus-one']);
    });
  }

  it('control: a pagination loop with named placeholders is no N+1 (only the paging values move)', () => {
    const loop = six((page) => ['SELECT * FROM c WHERE post_id = :p ORDER BY id LIMIT :a OFFSET :b', { p: 7, a: 10, b: page * 10 }]);
    assert.deepEqual(kinds(inRequest('mysql', loop).warnings), []);
  });

  it('control: positional and numbered placeholders behave as before', () => {
    assert.deepEqual(kinds(inRequest('mysql', six((p) => ['SELECT * FROM c WHERE post_id = ? ORDER BY id LIMIT ? OFFSET ?', [p, 10, 0]])).warnings), ['possible-n-plus-one']);
    assert.deepEqual(kinds(inRequest('postgres', six((p) => ['SELECT * FROM c WHERE post_id = $1 ORDER BY id LIMIT $2 OFFSET $3', [p, 10, 0]])).warnings), ['possible-n-plus-one']);
    assert.deepEqual(kinds(inRequest('postgres', six((page) => ['SELECT * FROM c WHERE post_id = $1 ORDER BY id LIMIT $2 OFFSET $3', [7, 10, page * 10]])).warnings), []);
  });

  it('withoutPaging removes named paging values by name, and gives up on mixed styles or values not bound by name', () => {
    assert.deepEqual(withoutPaging('SELECT * FROM c WHERE p = :p LIMIT :a OFFSET :b ', { p: 1, a: 10, b: 20 }), { sql: 'SELECT * FROM c WHERE p = :p', parameters: { p: 1 } });
    assert.deepEqual(withoutPaging('SELECT 1 LIMIT @a OFFSET @b ', { '@a': 1, '@b': 2, x: 3 }), { sql: 'SELECT 1', parameters: { x: 3 } });
    assert.equal(withoutPaging('SELECT 1 LIMIT :a OFFSET ? ', { a: 1 }), undefined);
    assert.equal(withoutPaging('SELECT 1 LIMIT :a OFFSET :b ', [1, 2]), undefined);
  });
});

describe('DI-2: an unreadable first execution does not decide the paging of its shape', () => {
  const page = (k: number): Exec => [`SELECT * FROM items ORDER BY id LIMIT 10 OFFSET ${k * 10}`, []];

  it('a pagination loop after an execution with a dropped executable comment is no N+1', () => {
    const r = inRequest('mysql', [['SELECT * FROM items ORDER BY id LIMIT 10 OFFSET 0 /*!99999 x */', []], ...six(page)]);
    assert.deepEqual(kinds(r.warnings), []);
    assert.equal(r.events[0]?.patternsUnreadable, true, 'the first execution is unreadable');
    assert.equal(r.events[1]?.info.paging, 'offset', 'the shape is paged, decided by its first readable execution');
  });

  it('control: the same loop without the unreadable execution, and a real N+1 after one', () => {
    assert.deepEqual(kinds(inRequest('mysql', six(page)).warnings), []);
    const n1 = inRequest('mysql', [['SELECT * FROM c WHERE post_id = 1 /*!99999 x */', []], ...six((p) => [`SELECT * FROM c WHERE post_id = ${p}`, []])]);
    assert.deepEqual(kinds(n1.warnings), ['possible-n-plus-one']);
  });

  it('an unreadable execution still feeds no heuristic, and decides nothing even when it comes alone', () => {
    const r = inRequest('mysql', six(() => ['SELECT * FROM items ORDER BY id LIMIT 10 OFFSET 0 /*!99999 x */', []]));
    assert.deepEqual(kinds(r.warnings), []);
    assert.equal(r.events[0]?.info.pagingDecided, undefined);
  });
});

describe('DI-3: parameters not read in full are never called identical', () => {
  const deep = (i: number) => ({ a: { b: { c: { d: { e: i } } } } });
  for (const [name, value] of [
    ['an object nested in the list', (i: number) => [deep(i)]],
    ['an array past item 256', (i: number) => [[...Array(300).fill(0), i]]],
    ['a string differing in the middle of 20 KB', (i: number) => [`${'a'.repeat(10_000)}${i}${'b'.repeat(10_000)}`]],
    ['a Map', (i: number) => [new Map([[i, i]])]],
    ['a class instance', (i: number) => [Object.assign(new (class Money { v = 0; })(), { v: i })]],
    ['values nested past depth 4', (i: number) => [[[[[i]]]]]],
  ] as const) {
    it(`${name}: no "identical" finding`, () => {
      const r = inRequest('postgres', six((i) => ['SELECT * FROM t WHERE d = $1', value(i)]));
      assert.deepEqual(kinds(r.warnings), []);
      assert.ok(r.events.every((e) => e.paramsIncomplete === true));
    });
  }

  it('parameters that throw when read are not identical either', () => {
    const throwing = {
      get a(): number {
        throw new Error('no');
      },
    };
    const r = inRequest('postgres', six(() => ['SELECT * FROM t WHERE d = :a', throwing]));
    assert.deepEqual(kinds(r.warnings), []);
    assert.equal(r.lens.store.counters.internalErrors, 0);
  });

  it('control: identical scalar, string, date and buffer values are still reported identical', () => {
    for (const v of [7, 'abc', new Date(0), Buffer.from('ab'), { k: 1 }, [1, 2]]) {
      const params = v !== null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v) && !Array.isArray(v) ? v : [v];
      const r = inRequest('postgres', six(() => ['SELECT * FROM t WHERE d = $1', params]));
      assert.deepEqual(kinds(r.warnings), ['repeated-identical-query'], String(v));
      assert.ok(r.events.every((e) => e.paramsIncomplete === undefined));
    }
  });

  it('control: inline literals and short strings that differ are still distinct (an N+1, not a repeat)', () => {
    assert.deepEqual(kinds(inRequest('postgres', six((i) => [`SELECT * FROM t WHERE id = ${i}`])).warnings), ['possible-n-plus-one']);
    assert.deepEqual(kinds(inRequest('postgres', six((i) => ['SELECT * FROM t WHERE id = $1', [`k${i}`]])).warnings), ['possible-n-plus-one']);
  });

  it('a digest is complete exactly when every value was read', () => {
    assert.equal(digestExecution('SELECT 1', [1, 'a', null, undefined, true, 2n])?.complete, true);
    assert.equal(digestExecution('SELECT 1', { a: 1, b: 'x' })?.complete, true);
    assert.equal(digestExecution('SELECT 1', [{ a: 1 }])?.complete, false);
    assert.equal(digestExecution('SELECT 1', ['x'.repeat(16_385)])?.complete, false);
    assert.equal(digestExecution('SELECT 1', Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`k${i}`, i])))?.complete, false);
    assert.notEqual(digestExecution('SELECT 1', [1])?.hash, digestExecution('SELECT 2', [1])?.hash, 'the text is part of the digest');
    assert.notEqual(digestExecution('SELECT 1', [1])?.hash, digestExecution('SELECT 1', [2])?.hash);
  });
});

describe('DI-4: only statements that are reads alone are SELECTs', () => {
  it('a batch holding another statement, and a WITH whose CTE writes, are OTHER', () => {
    for (const sql of ['SELECT 1; DELETE FROM t WHERE id = $1', 'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x', 'WITH x AS MATERIALIZED (UPDATE t SET a = 1 RETURNING a) SELECT a FROM x', 'WITH x AS (INSERT INTO t VALUES (1) RETURNING *) SELECT 1']) {
      assert.equal(normalizeSql(sql, { dialect: 'postgres' }).statementType, 'OTHER', sql);
    }
  });

  it('and they feed no N+1 or repeated-query finding, so no finding calls them "this SELECT"', () => {
    assert.deepEqual(kinds(inRequest('postgres', six((p) => ['SELECT 1; DELETE FROM t WHERE id = $1', [p]])).warnings), []);
    assert.deepEqual(kinds(inRequest('postgres', six((p) => ['WITH x AS (DELETE FROM t WHERE id = $1 RETURNING *) SELECT * FROM x', [p]])).warnings), []);
  });

  it('control: reads keep their type and findings; other types and compound blocks are unchanged', () => {
    const type = (sql: string, dialect: 'postgres' | 'mysql' = 'postgres') => normalizeSql(sql, { dialect }).statementType;
    assert.deepEqual(
      ['SELECT 1; SELECT 2', 'SELECT 1;', 'WITH x AS (SELECT 1) SELECT * FROM x', 'WITH c AS (SELECT 1) DELETE FROM t', 'UPDATE t SET a = 1; SELECT 1', '; SELECT 1'].map((s) => type(s)),
      ['SELECT', 'SELECT', 'SELECT', 'DELETE', 'UPDATE', 'OTHER'],
    );
    assert.equal(type('BEGIN NOT ATOMIC SELECT 1; END', 'mysql'), 'TRANSACTION');
    const w = inRequest('postgres', six((p) => ['SELECT * FROM t WHERE id = $1', [p]])).warnings;
    assert.deepEqual(kinds(w), ['possible-n-plus-one']);
    assert.match(w[0]!.explanation, /this SELECT ran/);
  });

  it('a row receiving statements of different types is typed OTHER, not by whichever came first', () => {
    for (const order of [['(CREATE TABLE t (a int))', 'FOO BAR'], ['FOO BAR', '(CREATE TABLE t (a int))']]) {
      const lens = lensOf();
      for (const sql of order) lens.record({ sql, durationMs: 1, startedAt: clock++, engine: 'postgres', source: 'test' });
      const rows = lens.snapshot().fingerprints;
      assert.equal(rows.length, 1, 'both withheld forms share one row');
      assert.equal(rows[0]!.statementType, 'OTHER', order.join(' then '));
    }
    const lens = lensOf();
    for (let i = 0; i < 3; i++) lens.record({ sql: '(CREATE TABLE t (a int))', durationMs: 1, startedAt: clock++, engine: 'postgres', source: 'test' });
    assert.equal(lens.snapshot().fingerprints[0]!.statementType, 'DDL', 'control: a row of one type keeps it');
  });
});

describe('DI-6: a pagination loop through mysql2 query(), whose values are inlined and still reported, is no N+1', () => {
  it('values inlined by format() and passed as parameters', () => {
    const loop = six((k) => [`SELECT * FROM items WHERE owner = 1 ORDER BY id LIMIT 10 OFFSET ${k * 10}`, [1, 10, k * 10]]);
    assert.deepEqual(kinds(inRequest('mysql', loop).warnings), []);
  });

  it('control: a real N+1 through query() is still reported, and fixed literal paging keeps the bound values', () => {
    assert.deepEqual(kinds(inRequest('mysql', six((p) => [`SELECT * FROM c WHERE post_id = ${p} ORDER BY id LIMIT 3 OFFSET 0`, [p, 3, 0]])).warnings), ['possible-n-plus-one']);
    assert.deepEqual(withoutPaging('SELECT * FROM c WHERE p = ? LIMIT 10 OFFSET 20 ', [1]), { sql: 'SELECT * FROM c WHERE p = ?', parameters: [1] });
    assert.deepEqual(withoutPaging('SELECT * FROM c WHERE p = 1 LIMIT 10 OFFSET 20 ', [1, 10, 20]), { sql: 'SELECT * FROM c WHERE p = 1', parameters: [1] });
  });
});

describe('A-1: snapshot work is linear in a request\'s executions', () => {
  it('160,000 executions in one request, shapes in consecutive blocks of 2: about linear', () => {
    // The old cost was one indexOf over the request per shape: shapes x executions. Blocks of 2 make that n² / 4.
    const snapshotMs = (n: number) => {
      // The whole store is analyzed here (time is what is measured): since M3 the default maxAnalysisBytes would analyze the newest part of
      // 160,000 events of 80,000 shapes only (partial analyses are tested in overload.test.ts).
      const lens = lensOf({ maxEvents: n, maxAnalysisBytes: 1_073_741_824 });
      const ctx = lens.beginRequest('GET', '/a1');
      for (let i = 0; i < n; i++) lens.record({ sql: `SELECT c FROM t${Math.floor(i / 2)} WHERE id = $1`, parameters: [i], durationMs: 1, startedAt: clock++, engine: 'postgres', source: 'test', context: ctx });
      lens.endRequest(ctx, 200, '/a1');
      const t = performance.now();
      const s = lens.snapshot(clock + 1);
      const ms = performance.now() - t;
      assert.equal(s.summary.totalQueries, n);
      lens.close();
      return ms;
    };
    snapshotMs(5_000);
    const small = Math.min(snapshotMs(20_000), snapshotMs(20_000));
    const large = snapshotMs(160_000);
    // 8 times the executions: linear work takes about 8 times as long, quadratic about 64 times.
    assert.ok(large < small * 24 + 50, `20,000: ${small.toFixed(1)} ms, 160,000: ${large.toFixed(1)} ms`);
  });

  it('the preceding SELECT of each shape is still the last eligible execution before its first', () => {
    const r = inRequest('postgres', [['SELECT * FROM a', []], ['INSERT INTO log VALUES (1)', []], ...six((p) => ['SELECT * FROM b WHERE a_id = $1', [p]])]);
    const sample = r.warnings[0]!.evidence.samples![0]!;
    assert.equal(sample.precedingSql, 'SELECT * FROM a');
  });
});

describe('A-2: recording a parameter set costs a bounded amount, whatever its shape', () => {
  const recordMs = (parameters: unknown) => {
    const lens = lensOf();
    const t = performance.now();
    const e = lens.record({ sql: 'SELECT 1 FROM t WHERE d = $1', parameters, durationMs: 1, startedAt: clock++, engine: 'postgres', source: 'test' });
    const ms = performance.now() - t;
    assert.ok(e, 'recorded');
    lens.close();
    return { ms, e: e! };
  };

  it('a nested object of 500,000 keys, 256 x 256 strings of 16 KB, 256 x 256 x 256 values, 100,000-deep nesting, cycles: each a few milliseconds, never read in full', () => {
    const big: Record<string, number> = {};
    for (let i = 0; i < 500_000; i++) big[`k${i}`] = i;
    const wide = Array.from({ length: 256 }, () => Array.from({ length: 256 }, () => 'x'.repeat(16_384)));
    const deep: unknown[] = [];
    let cur = deep;
    for (let i = 0; i < 100_000; i++) cur.push((cur = []));
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const arr: unknown[] = [1];
    arr.push(arr);
    // 256 x 256 x 256 numbers within the depth limit, through shared arrays: 16.7 million values unless the total budget stops it.
    const inner = Array(256).fill(1);
    const cube = Array(256).fill(Array(256).fill(inner));
    for (const [name, p] of [['nested object', [big]], ['wide strings', [wide]], ['256 x 256 x 256 values', [cube]], ['deep', [deep]], ['cycles', [cyclic, arr]], ['10 MB string', ['y'.repeat(10_000_000)]]] as const) {
      recordMs(p);
      const { ms, e } = recordMs(p);
      assert.ok(ms < 50, `${name}: ${ms.toFixed(1)} ms`);
      assert.equal(e.paramsIncomplete, true, name);
    }
  });

  it('hashParameters, the public helper, is bounded the same way and still tells values apart', () => {
    const wide = Array.from({ length: 256 }, () => Array.from({ length: 256 }, () => 'x'.repeat(16_384)));
    const t = performance.now();
    hashParameters([wide]);
    assert.ok(performance.now() - t < 50);
    assert.notEqual(hashParameters([1, 'a']), hashParameters([1, 'b']));
    assert.equal(hashParameters([1, 'a']), hashParameters([1, 'a']));
  });
});

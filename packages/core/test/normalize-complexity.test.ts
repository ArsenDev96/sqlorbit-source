import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hmac } from 'node:crypto';
import { getHeapSnapshot, setFlagsFromString } from 'node:v8';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { SQLOrbit, classifyError, countParameters, hashParameters, normalizeSql, registerErrorClassifier, type EndpointStats, type ErrorCategory, type QueryEvent, type RawQueryInput, type RequestContext, type SQLOrbitOptions } from '@sqlorbit/core';
import { pagingClause, pagingOf } from '../src/analysis/paging';
import { parameterSet } from '../src/params';
import { normalizeForRecording } from '../src/sql/normalize';
import { assertTimeInProportion, silentLogger } from './helpers';

/**
 * G1 verification finding G1-03: a SQLite parameter followed by "(" scanned to the next space or
 * ")" and, when there was none, started over at the next "(": quadratic in the input length (1.6 s
 * for 50 000 characters of "$a("). Every dialect must stay linear on inputs built from repeated
 * fragments. The guard compares times at 12 500 and 50 000 characters on the same machine, so it
 * does not depend on machine speed: linear work grows about 4x, quadratic work about 16x.
 */
function fastest(sql: string, dialect: 'sqlite' | 'postgres' | 'mysql' | 'generic'): number {
  let best = Infinity;
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    normalizeSql(sql, { dialect });
    best = Math.min(best, performance.now() - t);
  }
  return best;
}

const FRAGMENTS = ['$a(', '@a(', ':a(', '$a::b(', '$a(b', '$a(b c', '[a', "'", '"', '/*', '$$', '$a$', '`', '?1(', 'x(', '1e', '0x', '--'];

describe('G1-03: normalization stays linear on adversarial SQLite input', () => {
  it('"$a(" repeated to the default input limit is normalized quickly', () => {
    const sql = `SELECT ${'$a('.repeat(50_000 / 3)}`;
    const ms = fastest(sql, 'sqlite');
    assert.ok(ms < 250, `${ms.toFixed(1)} ms for 50 000 characters (was about 1 600 ms)`);
  });

  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    it(`${dialect}: time grows linearly for every repeated fragment`, () => {
      for (const f of FRAGMENTS) {
        const small = `SELECT ${f.repeat(Math.ceil(12_500 / f.length))}`;
        const large = `SELECT ${f.repeat(Math.ceil(50_000 / f.length))}`;
        assertTimeInProportion((sql) => normalizeSql(sql, { dialect }), small, large, JSON.stringify(f));
      }
    });
  }

  it('the fix keeps redacting: Tcl-style suffixes with quotes still fail closed, values never survive', () => {
    assert.match(normalizeSql("SELECT $a('ZQX1Q')", { dialect: 'sqlite' }).sql, /rest redacted/);
    assert.equal(normalizeSql('SELECT $a(b) , 42', { dialect: 'sqlite' }).sql, 'SELECT ?, ?');
    assert.equal(normalizeSql("SELECT $a( 'ZQX2Q'", { dialect: 'sqlite' }).sql.includes('ZQX2Q'), false);
    const many = normalizeSql(`SELECT ${"$a( 'ZQX3Q', ".repeat(2000)}1`, { dialect: 'sqlite' }).sql;
    assert.equal(many.includes('ZQX3Q'), false);
  });
});

/**
 * Independent review finding F1 (SRC-01 follow-up): closing a SQLite CREATE TABLE body copied its provisionally kept
 * names into the enclosing body, so `CREATE TABLE t ("a",` nested D times copied D(D-1)/2 names (2.8 million at
 * 50 000 characters, 27 ms against 4 ms for flat input). The first test counts work instead of timing it: every
 * element pushed onto any array during normalization (the fixed code pushes each kept name once; the old code pushed
 * it again at every enclosing level). The count is deterministic, so it does not depend on machine speed.
 */
describe('F1: nested SQLite groups do not copy names per nesting level', () => {
  const unit = 'CREATE TABLE t ("a",';
  const nested = (chars: number) => {
    const depth = Math.floor(chars / (unit.length + 1));
    return { sql: unit.repeat(depth) + ')'.repeat(depth), depth };
  };
  const flat = (chars: number) => `CREATE TABLE t (${'"a",'.repeat(Math.floor((chars - 20) / 4))}"a")`;
  const pushed = (sql: string): number => {
    const original = Array.prototype.push;
    let count = 0;
    Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
      count += items.length;
      return original.apply(this, items);
    };
    try {
      normalizeSql(sql, { dialect: 'sqlite' });
    } finally {
      Array.prototype.push = original;
    }
    return count;
  };

  it('elements pushed grow linearly with nesting depth (12 500 / 25 000 / 50 000 characters)', () => {
    const counts = [12_500, 25_000, 50_000].map((chars) => ({ chars, nested: pushed(nested(chars).sql), flat: pushed(flat(chars)) }));
    for (const c of counts) {
      // Measured after the fix: 0.81 per character nested, 1.25 flat. Before: 15, 29 and 57 per character nested.
      assert.ok(c.nested <= 2 * c.chars, `${c.chars} characters nested: ${c.nested} elements pushed`);
      assert.ok(c.nested <= 2 * c.flat, `${c.chars} characters: nested ${c.nested} vs flat ${c.flat}`);
    }
    const [small, , large] = counts as [(typeof counts)[0], (typeof counts)[0], (typeof counts)[0]];
    assert.ok(large.nested <= 5 * small.nested, `4x the input: ${small.nested} -> ${large.nested} (quadratic work grows about 16x)`);
  });

  it('nested bodies time like flat input of the same length (50 000 characters)', () => {
    const run = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' });
    assertTimeInProportion(run, flat(50_000), nested(50_000).sql, 'nested against flat, same length', 3);
    assertTimeInProportion(run, nested(12_500).sql, nested(50_000).sql, 'nested, 4x the input');
  });

  it('a nesting that is no form of CREATE TABLE is withheld, and a cut one keeps no name either', () => {
    const { sql } = nested(50_000);
    assert.equal(normalizeSql(sql, { dialect: 'sqlite' }).classification, 'withheld');
    // One closing parenthesis missing: the outermost body is unclosed, so every name it holds goes back to "?".
    const cut = normalizeSql(sql.slice(0, -1), { dialect: 'sqlite' }).sql;
    assert.equal(cut.includes('"a"'), false);
    const semicolon = normalizeSql(`${sql.slice(0, -1)}; SELECT 1`, { dialect: 'sqlite' }).sql;
    assert.equal(semicolon.includes('"a"'), false);
  });
});

/**
 * The documented bounds on the work per snapshot (A-1) and per parameter set (A-2), from the assessment of 692c51c, and on reading a statement,
 * from the check of all documented bounds after it. The work is counted (reads, listed keys) wherever it can be, not timed. Through the public API only, so the same file runs on the source before the corrections.
 */
let clock = 1_700_000_000_000;
const lensOf = (options = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
const PLAIN = 'SELECT a FROM t WHERE b = $1';

function recorded(parameters: unknown, sql = PLAIN, engine = 'postgres'): QueryEvent {
  const lens = lensOf();
  const e = lens.record({ sql, parameters, durationMs: 1, startedAt: clock++, engine, source: 'test' });
  lens.close();
  assert.ok(e, 'recorded');
  return e;
}
const incomplete = (parameters: unknown) => recorded(parameters).paramsIncomplete === true;

/** Findings of one request that runs `execs`. */
function findings(execs: [sql: string, parameters: unknown][], engine = 'postgres'): string[] {
  const lens = lensOf();
  const ctx = lens.beginRequest('GET', '/r');
  for (const [sql, parameters] of execs) lens.record({ sql, parameters, durationMs: 1, startedAt: clock++, engine, source: 'test', context: ctx });
  lens.endRequest(ctx, 200, '/r');
  const kinds = lens.snapshot().warnings.map((w) => w.kind);
  lens.close();
  return kinds;
}
const six = <T>(f: (i: number) => T): T[] => [1, 2, 3, 4, 5, 6].map(f);

/**
 * Puts a value at `key` whose every reading calls `read`, however it is read: by an ordinary lookup, which runs the getter, or by its descriptor, which
 * then says that it is an ordinary property with that value. SQLOrbit runs no getter, so a getter alone would count nothing.
 */
const counted = new WeakMap<object, Map<string, () => unknown>>();
const ownDescriptor = Object.getOwnPropertyDescriptor;
Object.getOwnPropertyDescriptor = (o: object, key: PropertyKey) => {
  const read = counted.get(o)?.get(String(key));
  return read ? { value: read(), enumerable: true, configurable: true, writable: true } : ownDescriptor(o, key);
};
function count(o: object, key: PropertyKey, read: () => unknown): void {
  Object.defineProperty(o, key, { enumerable: true, configurable: true, get: read });
  if (!counted.has(o)) counted.set(o, new Map());
  counted.get(o)!.set(String(key), read);
}

/** A list whose item reads are counted. */
function countedList(length: number, value: (i: number) => unknown = (i) => i): { list: unknown[]; reads: () => number } {
  let reads = 0;
  const list = Array.from({ length }, (_, i) => value(i));
  for (const [i, v] of list.entries()) count(list, i, () => (reads++, v));
  return { list, reads: () => reads };
}

/** The keys listed by Object.keys while `run` runs. */
function listedKeys(run: () => void): number {
  const keys = Object.keys;
  let n = 0;
  Object.keys = (o: object) => {
    const out = keys(o);
    n += out.length;
    return out;
  };
  try {
    run();
  } finally {
    Object.keys = keys;
  }
  return n;
}

describe('A-1: endpoint statistics visit each retained execution a fixed number of times', () => {
  /** `n` requests that have not finished, each on its own endpoint with one query: how often one snapshot reads their routes. */
  const routeReads = (n: number): number => {
    const lens = lensOf({ maxEvents: n, maxRequests: n });
    let reads = 0;
    for (let i = 0; i < n; i++) {
      const ctx = lens.beginRequest('GET', `/p${i}`);
      lens.record({ sql: PLAIN, parameters: [i], durationMs: 1, startedAt: clock++, engine: 'postgres', source: 'test', context: ctx });
      Object.defineProperty(ctx, 'route', { get: () => (reads++, `/r${i}`) });
    }
    const s = lens.snapshot(clock);
    lens.close();
    assert.equal(s.summary.totalQueries, n);
    return reads;
  };

  it('twice the endpoints with unfinished requests: twice the reads, not four times', () => {
    const [a, b] = [routeReads(400), routeReads(800)];
    assert.equal(b, 2 * a, `${a} reads for 400 endpoints, ${b} for 800`);
    assert.ok(a <= 10 * 400, `${a} reads for 400 endpoints`);
  });

  it('finished, unfinished and evicted requests: every endpoint has the figures and the method and route of its requests', () => {
    // Only 30 of the finished requests are kept, and the queries of all: some endpoints have evicted finished requests, some only unfinished ones.
    const lens = lensOf({ maxEvents: 5000, maxRequests: 30 });
    const all: { ctx: RequestContext; done: boolean; n: number }[] = [];
    for (let i = 0; i < 90; i++) {
      const method = i % 2 ? 'POST' : 'GET';
      const ctx = lens.beginRequest(method, '/raw');
      const n = i % 4;
      for (let q = 0; q <= n; q++) lens.record({ sql: PLAIN, parameters: [i], durationMs: q + 1, startedAt: clock++, engine: 'postgres', source: 'test', context: ctx });
      const done = i % 3 !== 0 && i % 7 !== 5;
      // One endpoint per method has no matched route, so its path is shown.
      const route = i % 7 < 6 ? `/route/${i % 7}` : undefined;
      if (done) lens.endRequest(ctx, 200, route);
      else ctx.route = route;
      all.push({ ctx, done, n: n + 1 });
    }
    const expected = new Map<string, Partial<EndpointStats>>();
    for (const { ctx, done, n } of all) {
      const key = `${ctx.method} ${ctx.route ?? ctx.path}`;
      const e = expected.get(key) ?? { endpoint: key, method: ctx.method, route: ctx.route ?? ctx.path, routeMatched: ctx.route !== undefined, requests: 0, queries: 0, dbTimeMs: 0 };
      e.requests! += done ? 1 : 0;
      e.queries! += n;
      e.dbTimeMs! += (n * (n + 1)) / 2;
      expected.set(key, e);
    }
    const byName = (a: { endpoint?: string }, b: { endpoint?: string }) => (a.endpoint! < b.endpoint! ? -1 : 1);
    const got = lens.snapshot(clock).endpoints.map(({ endpoint, method, route, routeMatched, requests, queries, dbTimeMs }) => ({ endpoint, method, route, routeMatched, requests, queries, dbTimeMs }));
    assert.deepEqual(got.sort(byName), [...expected.values()].sort(byName));
    assert.ok(got.some((e) => e.requests === 0), 'an endpoint with unfinished requests only is among them');
    lens.close();
  });
});

describe('A-2: a BigInt is read within the bounds, whatever its size', () => {
  it('up to 16 KB of digits: read in full, and any two differ', () => {
    const top = (1n << 65_536n) - 1n;
    for (const v of [0n, -1n, 2n ** 63n, -(2n ** 63n), 2n ** 64n, top, -top]) {
      assert.equal(incomplete([v]), false);
      assert.notEqual(hashParameters([v]), hashParameters([v - 1n === -top - 1n ? v + 1n : v - 1n]));
      if (v) assert.notEqual(hashParameters([v]), hashParameters([-v]));
    }
    assert.notEqual(hashParameters([1n]), hashParameters([1]), 'a BigInt is not the number');
    assert.notEqual(hashParameters([1n]), hashParameters([true]));
  });

  it('beyond that: never "read in full", told apart by its sign and last 8 KB of digits only', () => {
    const v = 1n << 65_536n;
    assert.equal(incomplete([v]), true);
    assert.equal(incomplete([-v]), true);
    assert.notEqual(hashParameters([v]), hashParameters([v + 1n]));
    assert.notEqual(hashParameters([v]), hashParameters([-v]));
    assert.equal(hashParameters([v]), hashParameters([1n << 200_000n]), 'the digits above are not read');
  });

  it('its digits count towards the 256 KB of an execution, and are not written out once those are used up', () => {
    const v = (1n << 60_000n) + 1n; // 15,001 digits, written out and then hashed: 30,002 for each
    assert.equal(incomplete(Array(8).fill(v)), false);
    assert.equal(incomplete(Array(9).fill(v)), true);
    // The number of conversions is counted: 4,096 of them would be 61 million digits.
    const own = Object.getOwnPropertyDescriptor(BigInt.prototype, 'toString')!;
    let conversions = 0;
    Object.defineProperty(BigInt.prototype, 'toString', { ...own, value: function (this: bigint, radix?: number) { conversions++; return (own.value as (r?: number) => string).call(this, radix); } });
    try {
      recorded(Array.from({ length: 16 }, () => Array(255).fill(v)));
    } finally {
      Object.defineProperty(BigInt.prototype, 'toString', own);
    }
    assert.ok(conversions <= 9, `${conversions} conversions`);
  });

  it('one of 8 million bits is not written out, as a value or next to a literal paging clause (2 and 6 seconds before)', () => {
    const v = 1n << 8_000_000n;
    for (const [sql, p] of [[PLAIN, [v]], ['SELECT a FROM t WHERE b = 1 LIMIT 10 OFFSET 5', [v, v]]] as const) {
      const t = performance.now();
      const e = recorded(p, sql, 'mysql');
      const ms = performance.now() - t;
      assert.equal(e.paramsIncomplete, true);
      assert.ok(ms < 200, `${ms.toFixed(1)} ms`);
    }
  });
});

describe('A-2: names, numbers and dates count towards the 256 KB as well', () => {
  it('names longer than that together: no name and no value is read, only their number tells the sets apart', () => {
    let reads = 0;
    const named = (letter: string, n: number) => {
      const o = {};
      for (let i = 0; i < n; i++) Object.defineProperty(o, letter.repeat(100_000) + i, { enumerable: true, get: () => ++reads });
      return o;
    };
    assert.equal(incomplete(named('a', 3)), true);
    assert.equal(hashParameters(named('a', 3)), hashParameters(named('b', 3)));
    assert.notEqual(hashParameters(named('a', 3)), hashParameters(named('a', 4)));
    assert.equal(reads, 0);
    // Also with a paging clause that binds one of them.
    assert.equal(recorded({ ...named('a', 3), l: 1, o: 2 }, 'SELECT a FROM t LIMIT :l OFFSET :o').paramsIncomplete, true);
  });

  it('names within it are read, and leave less for the values', () => {
    const long = 'n'.repeat(250_000);
    assert.equal(incomplete({ [long]: 1 }), false);
    assert.notEqual(hashParameters({ [`${long}a`]: 1 }), hashParameters({ [`${long}b`]: 1 }));
    assert.equal(incomplete({ [long]: 'v'.repeat(16_000) }), true);
    assert.equal(incomplete({ n: 'v'.repeat(16_000) }), false, 'control');
  });

  it('numbers and dates after 256 KB of text are not read, and the execution says so', () => {
    const text = Array(15).fill('t'.repeat(16_384)); // 16 KB left
    assert.equal(incomplete([...text, Array(256).fill(1_234_567_890)]), false);
    const numbers = Array.from({ length: 8 }, () => Array(256).fill(1_234_567_890));
    assert.equal(incomplete([...text, ...numbers]), true);
    assert.equal(incomplete([...text, ...numbers.map((l) => l.map(() => new Date(1_234_567_890_123)))]), true);
    assert.equal(incomplete(numbers), false, 'control: the numbers alone fit');
  });
});

describe('A-2: a parameter set is read once and never copied', () => {
  const PAGED = [
    ['LIMIT ? OFFSET ?', 'mysql'],
    ['LIMIT $2 OFFSET $3', 'postgres'],
    ['LIMIT 10 OFFSET 20', 'mysql'],
  ] as const;

  it('a list of 100,000 values: exactly 256 are read, with and without a paging clause', () => {
    for (const [clause, engine] of [['', 'postgres'], ...PAGED] as const) {
      // The last two are the numbers of the literal clause.
      const { list, reads } = countedList(100_000, (i) => (i === 99_998 ? 10 : i === 99_999 ? 20 : i));
      const e = recorded(list, `SELECT a FROM t WHERE b = ${engine === 'mysql' ? '?' : '$1'} ${clause}`, engine);
      assert.equal(e.paramCount, 100_000);
      assert.equal(e.paramsIncomplete, true);
      assert.equal(reads(), 256, clause || 'no clause');
    }
  });

  it('4,096 values in all, not once more for the paging clause', () => {
    for (const [clause, engine] of PAGED) {
      const inner = countedList(256);
      recorded([...Array(100).fill(inner.list), 10, 20], `SELECT a FROM t WHERE b = 1 ${clause}`, engine);
      assert.ok(inner.reads() <= 4096, `${clause}: ${inner.reads()} reads`);
    }
  });

  it('named values: the keys are listed once and each value is read once', () => {
    const reads: Record<string, number> = {};
    const parameters = {};
    for (const k of ['b', 'l', 'o', 'c']) count(parameters, k, () => (reads[k] = (reads[k] ?? 0) + 1));
    const lens = lensOf();
    const input = { sql: 'SELECT a FROM t WHERE b = :b AND c = :c LIMIT :l OFFSET :o', parameters, durationMs: 1, startedAt: clock++, engine: 'sqlite', source: 'test' };
    assert.equal(listedKeys(() => assert.ok(lens.record(input))), 4);
    assert.deepEqual(reads, { b: 1, l: 1, o: 1, c: 1 });
    lens.close();
  });

  it('binary data in place of a list: counted as before, without listing a key per byte', () => {
    const lens = lensOf();
    for (const parameters of [Buffer.alloc(1_000_000), new Uint16Array(1_000_000)]) {
      const input = { sql: PLAIN, parameters, durationMs: 1, startedAt: clock++, engine: 'postgres', source: 'test' };
      assert.equal(listedKeys(() => assert.equal(countParameters(parameters), 1_000_000)), 0);
      assert.equal(listedKeys(() => assert.equal(lens.record(input)?.paramCount, 1_000_000)), 0);
      assert.equal(listedKeys(() => assert.equal(lens.record({ ...input, error: new Error('x') })?.paramCount, 1_000_000)), 0);
    }
    lens.close();
    assert.equal(countParameters(new DataView(new ArrayBuffer(8))), 0);
  });

  it('the application\'s parameters are the same afterwards', () => {
    const list = Object.freeze([3, 1n, 'x', 10, 20]);
    assert.ok(recorded(list, 'SELECT a FROM t WHERE b = ? LIMIT ? OFFSET ?', 'mysql'));
    assert.deepEqual(list, [3, 1n, 'x', 10, 20]);
    const named = Object.freeze({ z: 1, a: 2, l: 10, o: 20 });
    assert.ok(recorded(named, 'SELECT a FROM t WHERE b = :z LIMIT :l OFFSET :o', 'mysql'));
    assert.deepEqual(Object.keys(named), ['z', 'a', 'l', 'o']);
  });
});

/**
 * The bounds hold for every access to a list or object of parameters, not only for the values that end up in a digest (assessment of a699843).
 * Every access is logged by its path, outer lists, nested lists and the values of the paging clause alike.
 */
describe('A-2: the bounds hold for what is accessed', () => {
  /** `tree` with every list in it, and the object of named parameters, copied so that each value logs when it is taken. */
  const logged = (tree: unknown, log: string[], path = ''): unknown => {
    if (tree === null || typeof tree !== 'object' || (path && !Array.isArray(tree))) return tree;
    const copy: object = Array.isArray(tree) ? Array(tree.length) : {};
    for (const [k, v] of Object.entries(tree)) {
      let inner: unknown;
      count(copy, k, () => (log.push(`${path}/${k}`), (inner ??= logged(v, log, `${path}/${k}`))));
    }
    return copy;
  };
  /** The accesses of one execution. None may be made twice, or past the 256 items of a list. */
  const accesses = (parameters: unknown, sql: string, engine: string): { log: string[]; event: QueryEvent } => {
    const log: string[] = [];
    const event = recorded(logged(parameters, log), sql, engine);
    const once = new Set<string>();
    assert.deepEqual(log.filter((p) => once.size === once.add(p).size), [], `${sql}: accessed twice`);
    if (Array.isArray(parameters)) assert.deepEqual(log.filter((p) => p.split('/').some((k) => Number(k) >= 256)), [], `${sql}: past the item bound`);
    return { log, event };
  };
  /** A clause of each kind, for a list that ends with its two values, 10 and 20. */
  const clauses = (length: number) =>
    [
      ['no clause', '', 'postgres'],
      ['positional', ' LIMIT ? OFFSET ?', 'mysql'],
      ['numbered', ` LIMIT $${length - 1} OFFSET $${length}`, 'postgres'],
      ['literal', ' LIMIT 10 OFFSET 20', 'mysql'],
    ] as const;
  const SELECT = 'SELECT a FROM t WHERE b = 1';

  it('4,096 in all, the list itself included: exactly 4,095 values are fetched, whatever holds them', () => {
    for (const [shape, list] of Object.entries({
      'lists of 256': Array.from({ length: 98 }, () => Array(256).fill(1)),
      // 21 lists of 194 and their values are exactly 4,095: the bound is reached between two items of the outer list.
      'lists of 194': Array.from({ length: 98 }, () => Array(194).fill(1)),
      'lists in lists': Array.from({ length: 98 }, () => Array.from({ length: 20 }, () => Array(20).fill(1))),
    }))
      for (const [name, clause, engine] of clauses(list.length + 2)) {
        const { log, event } = accesses([...list, 10, 20], SELECT + clause, engine);
        assert.equal(log.length, 4095, `${shape}, ${name}`);
        assert.equal(event.paramsIncomplete, true);
        // The clause's own values come last in every style, and are not fetched any more.
        assert.deepEqual(log.filter((p) => p === '/98' || p === '/99'), [], `${shape}, ${name}`);
      }
  });

  it('a set within the bounds: every value is fetched exactly once, and the set is read in full', () => {
    for (const length of [2, 3, 10, 255, 256])
      for (const [name, clause, engine] of clauses(length)) {
        for (const tail of [[10, 20], [10, 21], [11, 20]]) {
          const { log, event } = accesses([...Array(length - 2).fill(7), ...tail], SELECT + clause, engine);
          assert.deepEqual(log.map((p) => Number(p.slice(1))).sort((a, b) => a - b), Array.from({ length }, (_, i) => i), `${length}, ${name}, ${tail}`);
          assert.equal(event.paramsIncomplete, undefined);
        }
      }
    const { log } = accesses({ b: 1, l: 10, o: 20, c: [1, 2] }, 'SELECT a FROM t WHERE b = :b AND c IN (:c) LIMIT :l OFFSET :o', 'sqlite');
    assert.deepEqual(log.sort(), ['/b', '/c', '/c/0', '/c/1', '/l', '/o']);
  });

  it('a clause whose values are at or past the item bound: nothing past it is fetched', () => {
    for (const length of [257, 258, 259, 1000])
      for (const [name, clause, engine] of clauses(length)) {
        const { log, event } = accesses([...Array(length - 2).fill(7), 10, 20], SELECT + clause, engine);
        assert.equal(log.length, 256, `${length}, ${name}`);
        assert.equal(event.paramsIncomplete, true);
      }
  });

  it('once 256 KB are used up, no further value is fetched, ordinary, nested or bound by the clause', () => {
    const full = Array(16).fill('t'.repeat(16_384)); // 256 KB exactly
    for (const [name, clause, engine] of clauses(20)) {
      const { log, event } = accesses([...full, 1, [2, 3], 10, 20], SELECT + clause, engine);
      assert.equal(log.length, 16, name);
      assert.equal(event.paramsIncomplete, true);
    }
    const named = Object.fromEntries(full.map((v, i) => [`a${String(i).padStart(2, '0')}`, i ? v : v.slice(0, 16_384 - 16 * 3 - 2)])); // the names count too
    const { log } = accesses({ ...named, l: 10, o: 20 }, `${SELECT} LIMIT :l OFFSET :o`, 'sqlite');
    assert.deepEqual(log, Object.keys(named).map((k) => `/${k}`));
  });

  it('any set: never one access twice, more than 4,095 in all, or past an item bound', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    let text = '';
    const value = (d: number): unknown => (rnd(3) || d > 4 ? [1, 'x', 2n, null, text, { a: 1 }, new Date(0)][rnd(7)] : Array.from({ length: [0, 3, 40, 300][rnd(4)]! }, () => value(d + 2)));
    let most = 0;
    for (let i = 0; i < 150; i++) {
      text = 'y'.repeat(i % 3 ? 9 : 9000); // every third set can use up the 256 KB
      const list = [...Array.from({ length: [1, 5, 60, 254, 300][rnd(5)]! }, () => value(1)), 10, 20];
      for (const [name, clause, engine] of clauses(list.length)) {
        const { log } = accesses(list, SELECT + clause, engine);
        assert.ok(log.length <= 4095, `${name}: ${log.length} accesses`);
        most = Math.max(most, log.length);
      }
    }
    assert.equal(most, 4095, 'the bound was reached');
  });

  it('a class instance, Map or other object that is not plain: no name is listed and no value fetched, for successful and failed statements', () => {
    class Parameters {
      [name: string]: unknown;
    }
    const lens = lensOf();
    let reads = 0;
    const filled = <T extends object>(o: T): T => Object.defineProperties(o, Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`p${i}`, { enumerable: true, get: () => (reads++, i) }])));
    for (const parameters of [filled(new Parameters()), filled(new Map()), filled(new Set()), filled(Object.create({}) as object), filled(new URLSearchParams())]) {
      for (const sql of [PLAIN, 'SELECT a FROM t LIMIT :p1 OFFSET :p2', 'SELECT a FROM t LIMIT 10 OFFSET 20'])
        for (const error of [undefined, new Error('x')]) {
          const input = { sql, parameters, durationMs: 1, startedAt: clock++, engine: 'mysql', source: 'test', error };
          const listed = listedKeys(() => {
            const e = lens.record(input);
            assert.ok(e);
            assert.equal(e.paramCount, 0);
            assert.equal(e.paramsIncomplete, error ? undefined : true);
          });
          assert.deepEqual([listed, reads], [0, 0], sql);
        }
      assert.equal(listedKeys(() => countParameters(parameters)), 0);
    }
    // The accepted exception: the names of a plain object are listed, once.
    for (const error of [undefined, new Error('x')]) {
      const plain = filled({});
      assert.equal(listedKeys(() => assert.equal(lens.record({ sql: PLAIN, parameters: plain, durationMs: 1, startedAt: clock++, engine: 'mysql', source: 'test', error })?.paramCount, 5000)), 5000);
    }
    lens.close();
  });
});

describe('a value of the paging clause that cannot be read costs the digest, not the event', () => {
  /** `parameters` with a getter that throws at `key`. */
  const broken = (parameters: object, key: PropertyKey) => {
    let tries = 0;
    Object.defineProperty(parameters, key, { enumerable: true, configurable: true, get: () => { tries++; throw new Error('synthetic secret_value'); } });
    return { parameters, tries: () => tries };
  };
  const CASES: [string, string, string, (i: number) => ReturnType<typeof broken>][] = [
    ['positional', 'mysql', 'LIMIT ? OFFSET ?', (i) => broken([i, 10, 0], 2)],
    ['numbered', 'postgres', 'LIMIT $2 OFFSET $3', (i) => broken([i, 10, 0], 1)],
    ['named', 'sqlite', 'LIMIT :l OFFSET :o', (i) => broken({ b: i, l: 10, o: 0 }, 'o')],
    ['literal, first', 'mysql', 'LIMIT 10 OFFSET 20', (i) => broken([i, 10, 20], 1)],
    ['literal, last', 'mysql', 'LIMIT 10 OFFSET 20', (i) => broken([i, 10, 20], 2)],
  ];

  it('the event is kept, the request\'s totals are right, and the getter is not run', () => {
    for (const [name, engine, clause, make] of CASES) {
      const lens = lensOf();
      const ctx = lens.beginRequest('GET', '/r');
      const { parameters, tries } = make(1);
      const e = lens.record({ sql: `SELECT a FROM t WHERE b = 1 ${clause}`, parameters, durationMs: 5, startedAt: clock++, engine, source: 'test', context: ctx });
      assert.ok(e, name);
      // Whether a literal clause binds the value depends on the value, so then what the row consists of is not known either.
      assert.deepEqual([e.request, e.paramCount, e.paramHash, e.paramsIncomplete, typeof e.rowKeyHash], [ctx, 3, undefined, true, name.startsWith('literal') ? 'undefined' : 'string'], name);
      assert.deepEqual([ctx.queryCount, ctx.dbTimeMs, ctx.errorCount, lens.store.eventCount, lens.store.counters.internalErrors], [1, 5, 0, 1, 0], name);
      assert.equal(tries(), 0, name);
      assert.doesNotMatch(JSON.stringify([lens.store.getEvents(), lens.snapshot(clock)]), /secret_value/);
      lens.close();
    }
  });

  it('such executions make no finding, whether the other values are the same or not', () => {
    for (const [name, engine, clause, make] of CASES)
      for (const same of [true, false])
        assert.deepEqual(findings(six((i) => [`SELECT a FROM t WHERE b = 1 ${clause}`, make(same ? 1 : i).parameters]), engine), [], `${name}, ${same}`);
  });
});

describe('A-2: a used-up bound never makes a finding that is not known to be true', () => {
  const PAGE = 'SELECT a FROM t WHERE b = $1 ORDER BY a LIMIT $2 OFFSET $3';

  it('more than 256 named values, the same each time but listed in another order: no N+1', () => {
    const names = Array.from({ length: 300 }, (_, i) => `p${i}`);
    const rotated = (i: number) => Object.fromEntries([...names.slice(i * 40), ...names.slice(0, i * 40)].map((k) => [k, k]));
    assert.deepEqual(findings(six((i) => [PLAIN, rotated(i)])), []);
    // Control: up to 256 the order never mattered.
    const few = (i: number) => Object.fromEntries([...names.slice(i, 200), ...names.slice(0, i)].map((k) => [k, k]));
    assert.deepEqual(findings(six((i) => [PLAIN, few(i)])), ['repeated-identical-query']);
  });

  it('values that differ only where nothing was read: neither "identical" nor an N+1', () => {
    const full = Array(16).fill('t'.repeat(16_384));
    for (const [name, value] of [
      ['a number', (i: number) => [...full, i]],
      ['a date', (i: number) => [...full, new Date(i)]],
      ['a BigInt', (i: number) => [...full, 2n ** 64n + BigInt(i)]],
      ['the upper digits of a BigInt', (i: number) => [1n << BigInt(100_000 + i)]],
      ['long names', (i: number) => ({ [`${'n'.repeat(300_000)}${i}`]: 1 })],
    ] as const) {
      assert.deepEqual(findings(six((i) => [PLAIN, value(i)])), [], name);
    }
  });

  it('pages of one long list of values are no N+1, wherever the bound falls', () => {
    for (const length of [1, 250, 252, 253, 254, 255, 256, 257, 300, 5000]) {
      const ids = Array.from({ length }, (_, i) => i);
      for (const [clause, engine] of [['LIMIT ? OFFSET ?', 'mysql'], [`LIMIT $${length + 1} OFFSET $${length + 2}`, 'postgres'], ['literal', 'mysql']] as const)
        assert.deepEqual(findings(six((i) => [`${PLAIN} ${clause === 'literal' ? `LIMIT 10 OFFSET ${i}` : clause}`, [...ids, 10, i]]), engine), [], `${length}, ${clause}`);
    }
    // The same when the values in all or the 256 KB are used up before the clause.
    for (const before of [Array(17).fill(Array(256).fill(1)), Array(17).fill('t'.repeat(16_384))])
      for (const [clause, engine] of [['LIMIT ? OFFSET ?', 'mysql'], ['LIMIT $18 OFFSET $19', 'postgres'], ['literal', 'mysql']] as const)
        assert.deepEqual(findings(six((i) => [`${PLAIN} ${clause === 'literal' ? `LIMIT 10 OFFSET ${i}` : clause}`, [...before, 10, i]]), engine), [], clause);
  });

  it('control: findings on values that were read are the same as before', () => {
    assert.deepEqual(findings(six((i) => [PLAIN, [BigInt(i)]])), ['possible-n-plus-one']);
    assert.deepEqual(findings(six((i) => [PLAIN, [2n ** 70n + BigInt(i)]])), ['possible-n-plus-one']);
    assert.deepEqual(findings(six(() => [PLAIN, [2n ** 70n]])), ['repeated-identical-query']);
    assert.deepEqual(findings(six((i) => [PAGE, [i, 10, 0]])), ['possible-n-plus-one'], 'one page of each of six parents');
    assert.deepEqual(findings(six((i) => [PAGE, [1, 10, i * 10]])), [], 'six pages of one parent');
    assert.deepEqual(findings(six(() => [PAGE, [1, 10, 20]])), ['repeated-identical-query'], 'one page six times');
    // Bound values before and after the clause's own.
    assert.deepEqual(findings(six((i) => ['SELECT a FROM t WHERE b = $3 LIMIT $1 OFFSET $2', [10, 0, i]])), ['possible-n-plus-one']);
    assert.deepEqual(findings(six((i) => ['SELECT a FROM t WHERE b = $3 LIMIT $1 OFFSET $2', [10, i, 7]])), []);
    // BigInt values that mysql2 wrote into the statement are recognized as the clause's.
    assert.deepEqual(findings(six((i) => [`SELECT a FROM t WHERE b = 1 LIMIT 10 OFFSET ${i}`, [1, 10n, BigInt(i)]]), 'mysql'), []);
  });

  it('no digit of a BigInt and no name is in the event or the snapshot', () => {
    const lens = lensOf();
    const big = 2n ** 200n + 0xfeedfacecafen;
    lens.record({ sql: PLAIN, parameters: { secretname: big }, durationMs: 1, startedAt: clock++, engine: 'postgres', source: 'test' });
    const text = JSON.stringify([lens.store.getEvents(), lens.snapshot(clock)]);
    for (const s of ['secretname', 'feedfacecafe', String(big)]) assert.ok(!text.includes(s), s);
    lens.close();
  });
});

/**
 * The rules at the top of src/params.ts, each checked over the combinations it has to hold for, from the assessment of 72c4966. Through the public API
 * only, so the same file runs on the source before the change.
 */
describe('A-2: the rules for reading parameters', () => {
  type Exec = { sql: string; engine: string; parameters: unknown };
  const HEAD = 'SELECT a FROM t WHERE b = ?';
  const NPLUS1 = 'possible-n-plus-one';
  const SAME = 'repeated-identical-query';

  /** Records `execs` in one request. Two executions are enough for a finding, so one wrong digest shows. */
  function run(execs: Exec[], error?: unknown): { findings: string[]; events: QueryEvent[]; queryCount: number; dbTimeMs: number; internalErrors: number } {
    const lens = new SQLOrbit({ enabled: true, nPlusOne: { minRepeats: 2, minDistinctParameterSets: 2 }, repeatedIdentical: { minRepeats: 2 } }, silentLogger, { NODE_ENV: 'test' });
    const context = lens.beginRequest('GET', '/r');
    for (const e of execs) lens.record({ ...e, durationMs: 2, startedAt: clock++, source: 'test', context, error });
    lens.endRequest(context, 200, '/r');
    const out = { findings: lens.snapshot(clock).warnings.map((w) => w.kind as string), events: lens.store.getEvents(), queryCount: context.queryCount, dbTimeMs: context.dbTimeMs, internalErrors: lens.store.counters.internalErrors };
    lens.close();
    return out;
  }

  /** One page of the rows that `row` selects, in each style of paging clause. SQLite reads all of them: they differ in the clause only, and have one fingerprint. */
  const STYLES: Record<string, (row: readonly unknown[], offset?: number) => Exec> = {
    positional: (row, offset = 20) => ({ sql: `${HEAD} LIMIT ? OFFSET ?`, engine: 'sqlite', parameters: [...row, 10, offset] }),
    numbered: (row, offset = 20) => ({ sql: `${HEAD} LIMIT $${row.length + 1} OFFSET $${row.length + 2}`, engine: 'sqlite', parameters: [...row, 10, offset] }),
    literal: (row, offset = 20) => ({ sql: `${HEAD} LIMIT 10 OFFSET ${offset}`, engine: 'sqlite', parameters: [...row, 10, offset] }),
    'literal, text values': (row, offset = 20) => ({ sql: `${HEAD} LIMIT 10 OFFSET ${offset}`, engine: 'sqlite', parameters: [...row, '10', String(offset)] }),
    'literal, not in the list': (row, offset = 20) => ({ sql: `${HEAD} LIMIT 10 OFFSET ${offset}`, engine: 'sqlite', parameters: [...row] }),
  };
  const named = (row: readonly unknown[], offset = 20): Exec => ({ sql: 'SELECT a FROM t WHERE b = :b LIMIT :l OFFSET :o', engine: 'sqlite', parameters: { ...Object.fromEntries(row.map((v, i) => [`b${i}`, v])), l: 10, o: offset } });
  const PLAIN = (row: readonly unknown[]): Exec => ({ sql: HEAD, engine: 'sqlite', parameters: row });
  const ALL = { ...STYLES, named, 'no clause': PLAIN };

  /** A copy of `list` whose values log their position when they are taken. */
  function watched<T extends object>(list: T, log: string[]): T {
    const copy = (Array.isArray(list) ? [] : {}) as T;
    for (const [k, v] of Object.entries(list)) count(copy, k, () => (log.push(k), v));
    return copy;
  }
  const unreadable = (tries: { n: number } = { n: 0 }) => ({ enumerable: true, get: () => { tries.n++; throw new Error('synthetic secret_value'); } });

  describe('a proxy is recognized without running any of its traps', () => {
    /** A proxy that logs every trap, whichever it is, and otherwise behaves like `target`. */
    const spied = (target: object, log: string[]) => new Proxy(target, new Proxy({}, { get: (_, trap) => (log.push(String(trap)), undefined) }));
    const TARGETS: Record<string, () => object> = {
      list: () => [1, 2, 3],
      'plain object': () => ({ b: 1, l: 10, o: 20 }),
      'object without a prototype': () => Object.assign(Object.create(null) as object, { b: 1 }),
      'class instance': () => new (class Parameters { b = 1; })(),
      Map: () => new Map([[1, 1]]),
      Set: () => new Set([1]),
      Date: () => new Date(0),
      Buffer: () => Buffer.from('ab'),
      function: () => () => 1,
    };

    it('in place of the parameters: counted as none, recorded, and no trap runs, for successful and failed statements and every clause', () => {
      for (const [name, make] of Object.entries(TARGETS))
        for (const [style, exec] of Object.entries(ALL))
          for (const error of [undefined, new Error('x')]) {
            const log: string[] = [];
            const { events, queryCount, dbTimeMs, internalErrors } = run([{ ...exec([1]), parameters: spied(make(), log) }], error);
            assert.deepEqual(log, [], `${name}, ${style}`);
            assert.deepEqual([events.length, events[0]?.paramCount, events[0]?.paramsIncomplete, queryCount, dbTimeMs, internalErrors], [1, 0, error ? undefined : true, 1, 2, 0], `${name}, ${style}`);
          }
    });

    it('as a value, at every depth and in the clause itself: no trap runs, and the set is not read in full', () => {
      for (const [name, make] of Object.entries(TARGETS))
        for (const [style, exec] of Object.entries(ALL))
          for (const wrap of [(v: unknown) => v, (v: unknown) => [v], (v: unknown) => [[1, [v]]]]) {
            const log: string[] = [];
            assert.equal(run([exec([7, wrap(spied(make(), log))])]).events[0]?.paramsIncomplete, true, `${name}, ${style}`);
            assert.deepEqual(log, [], `${name}, ${style}`);
          }
      const log: string[] = [];
      run([{ sql: `${HEAD} LIMIT ? OFFSET ?`, engine: 'sqlite', parameters: [1, 10, spied([], log)] }, { sql: `${HEAD} LIMIT 10 OFFSET 20`, engine: 'sqlite', parameters: [1, spied([], log), 20] }]);
      assert.deepEqual(log, []);
    });

    it('a proxy whose reported prototype changes: its names are never listed (listed after the first check refused it, before)', () => {
      for (const first of [0, 1]) {
        let asked = first;
        let listed = 0;
        const parameters = new Proxy({ b: 1 }, { getPrototypeOf: () => (asked++ % 2 ? Object.prototype : Array.prototype), ownKeys: (t) => (listed++, Reflect.ownKeys(t)) });
        const e = run([{ ...PLAIN([]), parameters }]).events[0];
        assert.deepEqual([listed, asked - first, e?.paramCount], [0, 0, 0]);
      }
    });

    it('a revoked proxy, and an object with a proxy as its prototype, are recorded; the prototype\'s traps do not run', () => {
      const { proxy, revoke } = Proxy.revocable([], {});
      revoke();
      const log: string[] = [];
      for (const parameters of [proxy, [proxy], Object.create(spied({}, log)) as object, [Object.create(spied({}, log))]]) {
        const { events, internalErrors } = run([{ ...PLAIN([]), parameters }]);
        assert.deepEqual([events.length, events[0]?.paramsIncomplete, internalErrors], [1, true, 0]);
      }
      assert.deepEqual(log, []);
      assert.equal(countParameters(proxy), 0);
    });

    it('ordinary containers do not run code of the application either', () => {
      const fail = { get: () => assert.fail('code of the application ran') };
      const bytes = Object.defineProperties(Buffer.from('ab'), { length: fail, byteLength: fail, buffer: fail, byteOffset: fail, constructor: fail });
      const date = Object.defineProperties(new Date(0), { getTime: fail, valueOf: fail, toString: fail, constructor: fail });
      const plain = Object.defineProperties({ b: 1 }, { hidden: fail, constructor: fail, toJSON: fail });
      for (const [parameters, count] of [[bytes, 2], [[bytes], 1], [date, 0], [[date], 1], [plain, 1]] as const) {
        const e = run([{ ...PLAIN([]), parameters }]).events[0];
        assert.deepEqual([e?.paramCount, e?.paramsIncomplete, typeof e?.paramHash], [count, undefined, 'string']);
      }
    });
  });

  describe('one budget, paid before the work', () => {
    const K16 = 't'.repeat(16_384);
    /** Values whose text leaves exactly `left` of the 256 KB. */
    const leaving = (left: number) => [...Array<string>(15).fill(K16), 't'.repeat(16_384 - left)];

    it('the clause\'s values come after all others in every style, once each, and not at all when the budget is used up', () => {
      for (const [style, exec] of Object.entries(STYLES)) {
        const log: string[] = [];
        const e = exec([1, 2, 3]);
        run([{ ...e, parameters: watched(e.parameters as object, log) }]);
        assert.deepEqual(log, (e.parameters as unknown[]).map((_, i) => String(i)), style);
        // The last list of a literal clause that is not in the list is taken to be compared, before the one in front of it is read.
        for (const [what, row, taken] of [['256 KB of text', leaving(0), 16], ['4,095 values', Array(17).fill(Array(256).fill(1)), style.endsWith('not in the list') ? 17 : 16]] as const) {
          const used: string[] = [];
          const f = exec(row);
          assert.equal(run([{ ...f, parameters: watched(f.parameters as object, used) }]).events[0]?.paramsIncomplete, true);
          assert.deepEqual(used, Array.from({ length: taken }, (_, i) => String(i)), `${style}, ${what}`);
        }
      }
    });

    it('text that is only compared with the clause is paid for: a set that leaves less than the comparison needs is not read in full', () => {
      // '10' and '20' need 4 characters to be read, and with a literal clause 2 x (32 + 2) more to be compared.
      for (const [style, needed] of [['positional', 4], ['numbered', 4], ['literal, text values', 72]] as const)
        for (let left = 0; left <= 80; left++) {
          const e = STYLES[style]!(leaving(left));
          const parameters = [...(e.parameters as unknown[]).slice(0, -2), '10', '20'];
          assert.equal(run([{ ...e, parameters }]).events[0]?.paramsIncomplete === undefined, left >= needed, `${style}, ${left} left`);
        }
    });

    it('what is written out as text and what is hashed is never more than 256 KB together and a few marks, whatever the set', () => {
      const update = Hmac.prototype.update;
      const [text, hex] = [globalThis.String, BigInt.prototype.toString];
      let hashed = 0;
      let written = 0;
      Hmac.prototype.update = function (this: Hmac, data: string | NodeJS.ArrayBufferView, ...rest: []) {
        hashed += typeof data === 'string' ? data.length : data.byteLength;
        return (update as (this: Hmac, data: unknown, ...rest: unknown[]) => Hmac).call(this, data, ...rest);
      } as unknown as typeof update;
      BigInt.prototype.toString = function (this: bigint, radix?: number) { const out = hex.call(this, radix); written += out.length; return out; };
      globalThis.String = Object.assign(function (v: unknown) { const out = text(v); if (typeof v === 'number' || typeof v === 'bigint') written += out.length; return out; }, { prototype: text.prototype, raw: text.raw }) as unknown as StringConstructor;
      try {
        const big = Buffer.alloc(16_384);
        const wide = (v: unknown) => Array.from({ length: 256 }, () => Array(256).fill(v));
        for (const [name, row] of Object.entries({ text: wide(K16), bytes: wide(big), 'long text': wide(`${K16}x`), BigInt: wide(1n << 65_000n), 'huge BigInt': wide(1n << 1_000_000n), numbers: wide(-1.2345678901234567e-100), dates: wide(new Date(8.64e15)) }))
          for (const [style, exec] of Object.entries(ALL)) {
            hashed = written = 0;
            assert.equal(run([exec(row)]).events[0]?.paramsIncomplete, true);
            // Beside the text: at most 12 characters of marks for each of 4,096 values, the statement twice, and the row digest.
            assert.ok(hashed + written <= 262_144 + 4096 * 12 + 500, `${name}, ${style}: ${hashed} hashed, ${written} written out`);
            // With names that is more than 256 of them, and none is read.
            if (/BigInt|numbers|dates/.test(name) && style !== 'named') assert.ok(written > 0, `${name}: counted`);
          }
      } finally {
        Hmac.prototype.update = update;
        globalThis.String = text;
        BigInt.prototype.toString = hex;
      }
    });

    it('a getter that would make its list longer, or add names, is not run', () => {
      let taken = 0;
      const list: unknown[] = [0, 1, 2];
      const grow = { enumerable: true, configurable: true, get: () => { taken++; for (let i = 0; i < 1000; i++) Object.defineProperty(list, list.length, grow); return 1; } };
      Object.defineProperty(list, 0, grow);
      const e = run([{ ...PLAIN([]), parameters: list }]).events[0];
      assert.deepEqual([taken, e?.paramCount, list.length], [0, 3, 3]);
      const object: Record<string, unknown> = {};
      Object.defineProperty(object, 'b', { enumerable: true, get: () => { for (let i = 0; i < 1000; i++) object[`x${i}`] = i; return 1; } });
      assert.equal(run([{ ...PLAIN([]), parameters: object }]).events[0]?.paramCount, 1);
      assert.equal(Object.keys(object).length, 1);
    });

    it('the names of a plain object are listed once, by a successful and by a failed statement, and by no other call', () => {
      const keys = Object.keys;
      const parameters = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`p${i}`, i]));
      for (const sql of [HEAD, 'SELECT a FROM t LIMIT :p1 OFFSET :p2', 'SELECT a FROM t LIMIT 10 OFFSET 20'])
        for (const error of [undefined, new Error('x')]) {
          let listed = 0;
          Object.keys = (o: object) => { if (o === parameters) listed++; return keys(o); };
          try {
            run([{ sql, engine: 'sqlite', parameters }], error);
          } finally {
            Object.keys = keys;
          }
          assert.equal(listed, 1, sql);
        }
    });
  });

  describe('no finding from parameters that were not read in full', () => {
    /** Rows around the bound on values: 15 lists of 256 and one of `n` are 3,856 + n values, and the clause has two. */
    const aroundValues = Array.from({ length: 16 }, (_, i) => [...Array(15).fill(Array(256).fill(1)), Array(230 + i).fill(1)]);
    /** Rows around the 256 KB: the clause's own text needs up to 72. */
    const aroundText = [0, 1, 2, 3, 4, 5, 31, 32, 33, 34, 63, 64, 65, 68, 71, 72, 73, 100].map((left) => [...Array(15).fill('t'.repeat(16_384)), 't'.repeat(16_384 - left)]);
    /** Rows around the 256 items of a list, without and with the clause's two values. */
    const aroundItems = [253, 254, 255, 256, 257].map((n) => Array(n).fill(1));

    it('the same rows in two styles of paging clause, near every bound: no N+1 (one style read a longer part than the other, before)', () => {
      for (const row of [...aroundValues, ...aroundText, ...aroundItems, [7], [[7, 'x']]])
        for (const [a, one] of Object.entries(STYLES))
          for (const [b, other] of Object.entries(STYLES)) {
            const { findings } = run([one(row), other(row), one(row, 30), other(row, 30)]);
            assert.ok(!findings.includes(NPLUS1), `${a} and ${b}, ${row.length} values`);
          }
    });

    it('control: two different rows that were read in full are an N+1 in every style, up to the bounds', () => {
      for (const [style, exec] of Object.entries(ALL)) {
        assert.deepEqual(run([exec([7]), exec([8])]).findings, [NPLUS1], style);
        const near = (last: number) => [...Array(15).fill(Array(255).fill(1)), Array(200).fill(last)];
        assert.deepEqual(run([exec(near(1)), exec(near(2))]).findings, [NPLUS1], style);
        assert.deepEqual(run([exec([7]), exec([7])]).findings, [SAME], style);
      }
    });

    /** Values that are not read in full, each for a reason of its own. The two of a pair are different. */
    const PARTLY: Record<string, (i: number) => unknown> = {
      'a string over 16 KB': (i) => 's'.repeat(16_385 + i),
      'binary data over 16 KB': (i) => Buffer.alloc(16_385 + i),
      'a BigInt over 16 KB of digits': (i) => (1n << 70_000n) + BigInt(i),
      'a list over 256 items': (i) => Array(257 + i).fill(1),
      'a value at depth 5': (i) => [[[[i]]]],
      'a nested object': (i) => ({ a: i }),
      'a class instance': (i) => new URL(`http://localhost/${i}`),
      'a Map': (i) => new Map([[i, i]]),
      'a proxy': (i) => new Proxy([i], {}),
      'a function': (i) => () => i,
      'a used-up budget': (i) => Array.from({ length: 256 }, () => Array(256).fill(i)),
    };

    it('for every reason, in every style, at the front or the end of the row: no finding, and everything else is recorded', () => {
      for (const [why, value] of Object.entries(PARTLY))
        for (const [style, exec] of Object.entries(ALL))
          for (const row of [(i: number) => [i, value(i)], (i: number) => [value(i), i], (i: number) => [[value(i)], i]]) {
            const r = run([1, 2, 3].map((i) => exec(row(i))));
            assert.deepEqual([r.findings, r.events.length, r.queryCount, r.dbTimeMs, r.internalErrors], [[], 3, 3, 6, 0], `${why}, ${style}`);
            assert.ok(r.events.every((e) => e.paramsIncomplete === true && e.rowKeyHash === undefined), `${why}, ${style}`);
          }
    });

    it('a set that is not known does not count as one more set', () => {
      for (const [style, exec] of Object.entries(ALL)) {
        const r = run([exec([7]), exec([7, new Map()])]);
        assert.deepEqual(r.findings, [], style);
      }
    });

    it('a getter that would throw, at every position of every style: the statement is recorded, the getter does not run, no finding', () => {
      for (const [style, exec] of Object.entries(ALL)) {
        const at = Object.keys(exec([1, 2]).parameters as object);
        for (const key of at) {
          const tries = { n: 0 };
          const broken = (i: number) => { const e = exec([i, 2]); return { ...e, parameters: Object.defineProperty(e.parameters as object, key, unreadable(tries)) }; };
          const r = run([broken(1), broken(2), broken(3)]);
          assert.deepEqual([r.findings, r.events.length, r.queryCount, r.dbTimeMs, r.internalErrors, tries.n], [[], 3, 3, 6, 0, 0], `${style}, ${key}`);
          assert.ok(r.events.every((e) => e.paramCount === at.length && e.paramHash === undefined && e.paramsIncomplete), `${style}, ${key}`);
          // Mixed with the same statement read in full, in every other style. With names it is not the same text.
          if (exec !== named) for (const other of Object.values(STYLES)) assert.ok(!run([broken(1), other([1, 2]), other([1, 2], 30)]).findings.includes(NPLUS1), `${style}, ${key}`);
        }
      }
    });

    it('random mixtures of styles, bounds, proxies and values that throw: a finding only where it is true', () => {
      let seed = 20_261_228;
      const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
      const pick = <T>(a: readonly T[]) => a[rnd(a.length)] as T;
      const seen: Record<string, number> = { [NPLUS1]: 0, [SAME]: 0, none: 0, incomplete: 0 };
      const reasons = Object.values(PARTLY);
      for (let round = 0; round < 1500; round++) {
        // Two rows at most, so that every pair is compared often.
        const special = rnd(3) === 0 ? pick(reasons)(rnd(2)) : rnd(3) === 0 ? pick([...aroundValues, ...aroundText]) : pick([1, 'x', 2n, null, new Date(5), [1, [2]]]);
        const rows = [0, 1].map((i) => (Array.isArray(special) && special.length === 16 ? [...special.slice(0, 15), i ? special[15] : pick([special[15], [2]])] : [i, special]));
        const execs: Exec[] = [];
        const used: { row: number; page: number; style: string }[] = [];
        for (let i = 0, n = 2 + rnd(4); i < n; i++) {
          const [row, page, style] = [rnd(2), 20 + 10 * rnd(2), pick(Object.keys(STYLES))];
          const e = STYLES[style]!(rows[row]!, page);
          if (rnd(12) === 0) Object.defineProperty(e.parameters as object, rnd((e.parameters as unknown[]).length), unreadable());
          execs.push(e);
          used.push({ row, page, style });
        }
        const { findings, events } = run(execs);
        const key = (list: unknown[]) => JSON.stringify(list, (_, v: unknown) => (typeof v === 'bigint' ? `${v}n` : typeof v === 'string' ? `${v.length}${v.slice(0, 3)}` : v));
        const distinct = new Set(used.map((u) => (key(rows[0]!) === key(rows[1]!) ? 0 : u.row))).size;
        if (findings.includes(NPLUS1)) assert.ok(distinct >= 2, `round ${round}: one row only`);
        if (findings.includes(SAME)) assert.ok(new Set(used.map((u) => `${distinct > 1 ? u.row : 0}/${u.page}/${u.style}`)).size < used.length, `round ${round}: no two are the same`);
        for (const f of findings) seen[f]!++;
        if (!findings.length) seen.none!++;
        seen.incomplete! += events.filter((e) => e.paramsIncomplete).length;
      }
      for (const [what, n] of Object.entries(seen)) assert.ok(n > 50, `${what}: ${n} only`);
    });

    it('no value, name or message of a getter is in an event or the snapshot', () => {
      const lens = new SQLOrbit({ enabled: true }, { warn: assert.fail, error: assert.fail }, { NODE_ENV: 'test' });
      for (const parameters of [Object.defineProperty({ secret_name: 'secret_value' }, 'b', unreadable()), new Proxy({ secret_name: 'secret_value' }, {}), ['secret_value', { secret_name: 'secret_value' }]])
        for (const error of [undefined, new Error('x')]) lens.record({ sql: `${HEAD} LIMIT :secret_name OFFSET 0`, parameters, durationMs: 1, startedAt: clock++, engine: 'sqlite', source: 'test', error });
      assert.equal(lens.store.eventCount, 6);
      assert.doesNotMatch(JSON.stringify([lens.store.getEvents(), lens.snapshot(clock)]), /secret_/);
      lens.close();
    });

    it('hashParameters follows the same rules: nothing for a set that could not be read to the end', () => {
      assert.equal(hashParameters(Object.defineProperty([1], 0, unreadable())), undefined);
      assert.equal(hashParameters(Array(17).fill(Array(256).fill(1))), undefined);
      assert.equal(typeof hashParameters([1, 'a', null]), 'string');
      assert.notEqual(hashParameters({ 'a=n1;1:b': 2 }), hashParameters({ a: 1, b: 2 }), 'a name cannot stand for another name and its value');
    });
  });

  /** SQLOrbit reads own data properties and runs nothing of the application. */
  describe('no code of the application runs, and nothing on a prototype is read', () => {
    const spied = (target: object, log: string[]) => new Proxy(target, new Proxy({}, { get: (_, trap) => (log.push(String(trap)), undefined) }));
    /** An end of a prototype chain that logs every trap, behind `depth` ordinary objects. */
    const chain = (log: string[], depth: number, end: object) => {
      let proto: object = spied(end, log);
      for (let i = 0; i < depth; i++) proto = Object.create(proto) as object;
      return proto;
    };
    const everywhere = (list: unknown[]): unknown[] => [list, [list], [[1, [list]]], [list, list]];
    /** Nothing ran, the statement is recorded with its request, and it is not compared with another. */
    const unread = (make: () => unknown, log: string[], what: string) => {
      for (const [style, exec] of Object.entries({ ...STYLES, 'no clause': PLAIN }))
        for (const error of [undefined, new Error('x')]) {
          const r = run([1, 2].map(() => ({ ...exec([1]), parameters: make() })), error);
          assert.deepEqual([log, r.findings.filter((f) => f === NPLUS1 || f === SAME), r.events.length, r.queryCount, r.dbTimeMs, r.internalErrors], [[], [], 2, 2, 4, 0], `${what}, ${style}`);
          if (!error) assert.ok(r.events.every((e) => e.paramsIncomplete), `${what}, ${style}`);
        }
      const parameters = make();
      countParameters(parameters);
      hashParameters(parameters);
      assert.deepEqual(log, [], what);
    };

    it('an empty place in a list, at every depth and in the clause: no prototype is searched (a proxy far down the chain ran, before)', () => {
      const log: string[] = [];
      class List extends Array<unknown> {}
      const holes: Record<string, () => unknown[]> = {
        sparse: () => [1, , 3], // eslint-disable-line no-sparse-arrays
        'made with a length': () => Array(3) as unknown[],
        deleted: () => { const l = [1, 2, 3]; delete l[1]; return l; },
        'array subclass': () => Object.assign(new List(3), { 0: 1, 2: 3 }),
        'an inherited getter': () => Object.setPrototypeOf([1, , 3], Object.defineProperty([], 1, { get: () => log.push('getter') })) as unknown[], // eslint-disable-line no-sparse-arrays
      };
      for (const [name, make] of Object.entries(holes))
        for (const depth of [-1, 0, 1, 1000]) {
          const list = () => { const l = make(); if (depth >= 0) Object.setPrototypeOf(l, chain(log, depth, [])); return l; };
          for (let place = 0; place < 4; place++) unread(() => everywhere(list())[place], log, `${name}, ${depth}`);
        }
      // Only the clause's own value is missing.
      for (const at of [1, 2]) unread(() => { const l = [1, 10, 20]; delete l[at]; return Object.setPrototypeOf(l, chain(log, 3, [])) as unknown; }, log, `clause value ${at}`);
    });

    it('a value that only a prototype has is not taken for the value of the list', () => {
      Object.defineProperty(Array.prototype, 1, { configurable: true, writable: true, value: 'inherited' });
      try {
        assert.equal(run([PLAIN([1, , 3])]).events[0]?.paramsIncomplete, true); // eslint-disable-line no-sparse-arrays
        assert.equal(run([PLAIN([1, 2, 3])]).events[0]?.paramsIncomplete, undefined);
      } finally {
        delete (Array.prototype as unknown[])[1];
      }
    });

    it('a getter is never run: once, shared by several references, in a cycle, named, or in the clause (once for each path to it, before)', () => {
      const log: string[] = [];
      const getter = { enumerable: true, configurable: true, get: () => (log.push('getter'), 1), set: () => log.push('setter') };
      const list = () => Object.defineProperty([1, 2, 3], 1, getter);
      const cyclic = () => { const l: unknown[] = list(); l.push(l, [l]); return l; };
      for (let place = 0; place < 4; place++) unread(() => everywhere(list())[place], log, `list, ${place}`);
      unread(cyclic, log, 'cycle');
      unread(() => Array(256).fill(list()), log, '256 references');
      unread(() => Object.defineProperty([1, 2, 3], 1, { ...getter, get: undefined }), log, 'a setter only');
      for (const at of [0, 1, 2]) unread(() => Object.defineProperty([1, 10, 20], at, getter), log, `clause, ${at}`);
      for (const key of ['b0', 'l', 'o'])
        for (const other of [1, [list(), list()]]) {
          const e = named([other]);
          const r = run([{ ...e, parameters: Object.defineProperty(e.parameters as object, key, getter) }]);
          assert.deepEqual([log, r.events[0]?.paramCount, r.events[0]?.paramsIncomplete], [[], 3, true], key);
        }
    });

    it('a module namespace, a String object and `arguments` are not plain objects: no name is listed and no export read, in place of the parameters or as a value', async () => {
      const source = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
      const namespace = (await import(source('export const b = 1, l = 10, o = 20;'))) as object;
      // An export that is not initialized yet: reading it throws, and listing the names reads it.
      const early = (await import(source('import * as self from "data:text/javascript,export * from %22data:text/javascript,export const a = 1%22"; export { self }; export const x = 1;'))) as { self: object };
      const text = Object.setPrototypeOf(new String('x'.repeat(100_000)), Object.prototype) as object; // eslint-disable-line no-new-wrappers
      const args = (function (..._: unknown[]) { return arguments; })(1, 2, 3); // eslint-disable-line prefer-rest-params
      for (const [name, value] of Object.entries({ namespace, 'nested namespace': early.self, 'String object': text, 'String object without a prototype': Object.setPrototypeOf(new String('ab'), null) as object, arguments: args })) // eslint-disable-line no-new-wrappers
        for (const exec of Object.values(ALL))
          for (const error of [undefined, new Error('x')])
            for (const parameters of [value, [value], [1, [value]]]) {
              let events: QueryEvent[] = [];
              // The snapshot lists keys of its own; none of them are of this object.
              const keys = Object.keys;
              let listed = 0;
              Object.keys = (o: object) => (o === value && listed++, keys(o));
              try {
                ({ events } = run([{ ...exec([1]), parameters }], error));
                countParameters(parameters);
                hashParameters(parameters);
              } finally {
                Object.keys = keys;
              }
              assert.deepEqual([listed, events.length, events[0]?.paramCount, events[0]?.paramsIncomplete], [0, 1, Array.isArray(parameters) ? parameters.length : 0, error ? undefined : true], name);
            }
      // Control: objects that are plain stay plain, with or without a prototype.
      for (const plain of [{ b: 1 }, Object.assign(Object.create(null) as object, { b: 1 })])
        assert.deepEqual([countParameters(plain), run([PLAIN([])].map((e) => ({ ...e, parameters: plain }))).events[0]?.paramsIncomplete], [1, undefined]);
    });
  });

  describe('the names of named parameters: each pass over their text is paid for', () => {
    const complete = (parameters: object, clause = '') => run([{ sql: `SELECT a FROM t WHERE b = :b${clause}`, engine: 'sqlite', parameters }]).events[0]?.paramsIncomplete === undefined;
    const name = (length: number, letter: string) => 'n'.repeat(length - 1) + letter;

    it('two names of one length are compared once: that needs their length again, to the character', () => {
      // 262,144 = 3 lengths, 2 for the first number (written out and hashed, one character each time) and 32 set aside for the last.
      const most = Math.floor((262_144 - 34) / 3);
      assert.equal(complete({ [name(most, 'a')]: 1, [name(most, 'b')]: 2 }), true);
      assert.equal(complete({ [name(most + 1, 'a')]: 1, [name(most + 1, 'b')]: 2 }), false, 'read in full before');
      assert.equal(complete({ [name(most + 1, 'a')]: 1, [name(most + 2, 'b')]: 2 }), true, 'control: of two lengths, not compared');
    });

    it('names that a named paging clause is matched with need their length again', () => {
      const clause = ' LIMIT :l OFFSET :of';
      // Three names of three lengths, so none are compared with each other. Then numbers of 1, 2 and 2 characters, each paid for twice, with 32 set aside for the last.
      const most = Math.floor((262_144 - 2 * 3 - 2 - 4 - 32) / 2);
      assert.equal(complete({ [name(most, 'a')]: 1, l: 10, of: 20 }, clause), true);
      assert.equal(complete({ [name(most + 1, 'a')]: 1, l: 10, of: 20 }, clause), false, 'read in full before');
      assert.equal(complete({ [name(most + 1, 'a')]: 1, l: 10, of: 20 }), true, 'control: no clause to be matched with');
    });

    it('the clause is found without looking at the names', () => {
      const set = { kind: 'named', count: 2, from: {}, nameUnits: 2, get names(): string[] { return assert.fail('looked at'); } } as const;
      const clause = pagingClause('SELECT a FROM t WHERE b = :b LIMIT :l OFFSET :o', set, [':b', ':l', ':o']);
      assert.equal(clause?.sql, 'SELECT a FROM t WHERE b = :b');
      assert.ok(clause.held.has('l') && clause.held.has('o') && !clause.held.has('b'));
    });

    it('the order in which the application lists the names makes no difference, common beginnings and clause included', () => {
      const entries = [...Array.from({ length: 40 }, (_, i) => [`prefix_${i % 2 ? 'x'.repeat(i) : i}`, i]), ['l', 10], ['o', 20], [':b', 1], ['b', 2]] as [string, unknown][];
      const shuffled = (k: number) => Object.fromEntries([...entries].sort((x, y) => ((entries.indexOf(x) * k) % 47) - ((entries.indexOf(y) * k) % 47)));
      const sql = 'SELECT a FROM t WHERE b = :b LIMIT :l OFFSET :o';
      const digests = [1, 5, 11, 23, 31].map((k) => run([{ sql, engine: 'sqlite', parameters: shuffled(k) }]).events[0]!).map((e) => [e.paramHash, e.rowKeyHash, e.paramsIncomplete]);
      assert.equal(typeof digests[0]![1], 'string');
      for (const d of digests) assert.deepEqual(d, digests[0]);
      assert.equal(new Set([1, 5, 11, 23, 31].map((k) => hashParameters(shuffled(k)))).size, 1);
    });
  });

  describe('an execution that was not read in full has no part in a finding', () => {
    type Case = { exec: Exec; whole: boolean };
    /** The findings with their figures, for the thresholds `n`; and as the snapshot shows them: which, in which order, and with which evidence. */
    function observed(cases: Case[], n: { minRepeats: number; minDistinctParameterSets: number }, identical: number) {
      const lens = new SQLOrbit({ enabled: true, nPlusOne: n, repeatedIdentical: { minRepeats: identical } }, silentLogger, { NODE_ENV: 'test' });
      const context = lens.beginRequest('GET', '/r');
      for (const { exec, whole } of cases) {
        const e = lens.record({ ...exec, durationMs: 2, startedAt: clock++, source: 'test', context });
        assert.equal(e?.paramsIncomplete === undefined, whole);
      }
      lens.endRequest(context, 200, '/r');
      const all = lens.snapshot(clock).warnings;
      // Not the number and time of all executions: those are the figures that an execution which is not compared adds to.
      const shown = all.map((w) => [w.id, w.kind, w.fingerprint, w.endpoint, w.evidence.occurrences, w.evidence.metrics?.maxDistinctParameterSets, w.evidence.metrics?.maxIdenticalRepeats, w.evidence.samples.map((s) => [s.distinctParameterSets, s.precedingFingerprint, s.precedingSql])]);
      const one = lens.request(context.id)!.warnings;
      lens.close();
      // Sorted: the details of a request list its findings by the shape that came first.
      const figures = (w: typeof all) => w.map((x) => [x.kind, x.evidence.metrics?.maxDistinctParameterSets, x.evidence.metrics?.maxIdenticalRepeats]).sort((a, b) => (String(a) < String(b) ? -1 : 1));
      assert.deepEqual(figures(one), figures(all));
      return { figures: figures(all), shown };
    }
    const found = (...args: Parameters<typeof observed>) => observed(...args).figures;
    const whole = (exec: Exec): Case => ({ exec, whole: true });
    const changed = (exec: Exec, at: number, change: (o: object, key: string) => unknown): Case => {
      const parameters = (Array.isArray(exec.parameters) ? [...(exec.parameters as unknown[])] : { ...(exec.parameters as object) }) as object;
      change(parameters, Object.keys(parameters)[at] as string);
      return { exec: { ...exec, parameters }, whole: false };
    };
    const broken = (exec: Exec, at: number): Case => changed(exec, at, (o, key) => Object.defineProperty(o, key, unreadable()));
    const DEFAULT = { minRepeats: 5, minDistinctParameterSets: 5 };
    const page = STYLES.positional!;

    it('it does not lift the exemption of a pagination loop: five pages of four rows, and a fifth row whose offset cannot be read', () => {
      const four = [page([1]), page([2]), page([3]), page([4]), page([4], 30)].map(whole);
      assert.deepEqual(found(four, DEFAULT, 5), []);
      assert.deepEqual(found([...four, broken(page([5]), 2)], DEFAULT, 5), [], 'a possible N+1 before');
      assert.deepEqual(found([...four, whole(page([5]))], DEFAULT, 5), [[NPLUS1, 6, undefined]], 'control: the fifth row was read in full');
    });

    it('it does not count towards the number of executions', () => {
      const three = [PLAIN([1]), PLAIN([2]), PLAIN([3])].map(whole);
      const n = { minRepeats: 5, minDistinctParameterSets: 3 };
      assert.deepEqual(found([...three, broken(PLAIN([4]), 0), broken(PLAIN([5]), 0)], n, 5), [], 'a possible N+1 before');
      assert.deepEqual(found([...three, whole(PLAIN([1])), whole(PLAIN([1]))], n, 5), [[NPLUS1, 3, undefined]], 'control');
      assert.deepEqual(found([whole(PLAIN([1])), broken(PLAIN([1]), 0)], n, 1), [], 'one execution is no repetition');
    });

    it('it does not hide a finding that the others make', () => {
      const rows = [1, 2, 3, 4, 5].map((i) => whole(page([i])));
      assert.deepEqual(found([broken(page([1]), 0), ...rows], DEFAULT, 5), [[NPLUS1, 5, undefined]], 'taken as pagination before');
      const same = [1, 2, 3, 4, 5].map(() => whole(page([1])));
      assert.deepEqual(found([broken(page([1]), 0), ...same], DEFAULT, 5), [[SAME, undefined, 5]]);
    });

    it('random streams, every style and threshold: the findings are those of the stream without it', () => {
      let seed = 20_261_229;
      const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
      const styles: [string, (row: readonly unknown[], offset?: number) => Exec][] = Object.entries({ ...STYLES, named, 'no clause': PLAIN, 'another shape': (row: readonly unknown[]) => ({ ...PLAIN(row), sql: `${HEAD} AND c = 1` }) });
      const seen: Record<string, number> = { [NPLUS1]: 0, [SAME]: 0, none: 0, mixed: 0, 'two findings': 0 };
      for (let round = 0; round < 3000; round++) {
        const n = { minRepeats: 2 + rnd(4), minDistinctParameterSets: 1 + rnd(5) };
        const identical = 1 + rnd(5);
        const rows = 1 + rnd(6);
        const cases = Array.from({ length: 2 + rnd(14) }, () => {
          const exec = styles[[0, 0, styles.length - 1, rnd(styles.length)][rnd(4)]!]![1]([1 + rnd(rows)], 20 + 10 * rnd(3));
          const last = Object.keys(exec.parameters as object).length;
          switch (rnd(8)) {
            case 0: return broken(exec, rnd(last));
            case 1: return changed(exec, 0, (o, key) => ((o as Record<string, unknown>)[key] = new Map()));
            case 2: return Array.isArray(exec.parameters) ? changed(exec, rnd(last), (o, key) => Reflect.deleteProperty(o, key)) : broken(exec, rnd(last));
            default: return whole(exec);
          }
        });
        const { figures: with_, shown } = observed(cases, n, identical);
        assert.deepEqual(shown, observed(cases.filter((c) => c.whole), n, identical).shown, `round ${round}`);
        if (with_.length > 1) seen['two findings']!++;
        for (const [kind] of with_) seen[kind as string]!++;
        if (!with_.length) seen.none!++;
        if (cases.some((c) => c.whole) && cases.some((c) => !c.whole)) seen.mixed!++;
      }
      for (const [what, count] of Object.entries(seen)) assert.ok(count > 200, `${what}: ${count} only`);
    });
  });

  /** The nine findings of the source review of 2026-12-28, each with the cases around it. */
  describe('source review of 2026-12-28', () => {
    /** Runs `f` while Object.prototype has a getter `name` that gives `value`; how often it ran. */
    function inherited(name: string, value: unknown, f: () => void): number {
      let ran = 0;
      Object.defineProperty(Object.prototype, name, { configurable: true, get() { ran++; return value; } });
      try {
        f();
      } finally {
        delete (Object.prototype as Record<string, unknown>)[name];
      }
      return ran;
    }
    const five = (f: (i: number) => Exec): Exec[] => [1, 2, 3, 4, 5].map(f);
    const K16 = 't'.repeat(16_384);
    /** Text that leaves `left` of the 256 KB, up to 32,768. */
    const leavingText = (left: number): string[] => (left > 16_384 ? [...Array<string>(14).fill(K16), 't'.repeat(32_768 - left)] : [...Array<string>(15).fill(K16), 't'.repeat(16_384 - left)]);

    it('1: the count of binary data is a number from its own internal length, and 0 for a DataView, whatever a prototype says', () => {
      const views: [string, object, number][] = [['DataView', new DataView(new ArrayBuffer(8)), 0], ['Uint16Array', new Uint16Array(3), 3], ['Buffer', Buffer.from('abcd'), 4], ['Float64Array with another prototype', Object.setPrototypeOf(new Float64Array(2), null) as object, 2]];
      for (const [name, view, count] of views)
        for (const value of ['synthetic', -1, 1.5, NaN, { a: 1 }])
          for (const error of [undefined, new Error('x')]) {
            const counts: unknown[] = [];
            const ran = inherited('length', value, () => {
              const lens = lensOf();
              const context = lens.beginRequest('GET', '/r');
              counts.push(lens.record({ ...PLAIN([]), parameters: view, durationMs: 1, startedAt: clock++, source: 'test', context, error })?.paramCount, countParameters(view), lens.request(context.id)?.queries[0]?.paramCount);
              lens.close();
            });
            assert.deepEqual([ran, counts], [0, [count, count, count]], name);
          }
    });

    it('2: no field of the reader\'s own records is looked up on a prototype', () => {
      const sets: Record<string, () => Exec> = {
        ...Object.fromEntries(Object.entries(ALL).map(([style, exec]) => [style, () => exec([1, [2]])])),
        'a literal clause and no parameters': () => ({ sql: 'SELECT a FROM t LIMIT 10 OFFSET 20', engine: 'sqlite', parameters: undefined }),
        'a literal clause and one value': () => ({ sql: 'SELECT a FROM t LIMIT 10 OFFSET 20', engine: 'mysql', parameters: 20 }),
        'a clause value that cannot be read': () => ({ sql: `${HEAD} LIMIT ? OFFSET ?`, engine: 'sqlite', parameters: Object.defineProperty([1, 10, 20], 2, unreadable()) }),
        'a clause that is not isolated': () => ({ sql: `${HEAD} LIMIT :l OFFSET ?`, engine: 'sqlite', parameters: [1, 10, 20] }),
        'an unsupported object': () => ({ ...PLAIN([]), parameters: new Map() }),
        'binary data': () => ({ ...PLAIN([]), parameters: new DataView(new ArrayBuffer(2)) }),
        'names that do not fit': () => ({ ...PLAIN([]), parameters: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`p${i}`, i])) }),
      };
      for (const [what, make] of Object.entries(sets))
        for (const field of ['from', 'names', 'nameUnits', 'literals', 'held', 'hash', 'rowHash', 'complete', 'count', 'length'])
          assert.equal(inherited(field, undefined, () => { recorded(make().parameters, make().sql, make().engine); hashParameters(make().parameters); }), 0, `${what}: ${field}`);
    });

    it('3: a built-in object with content of its own is none of the supported kinds, whatever its prototype: no name listed, nothing compared', () => {
      const makes: Record<string, (i: number) => object> = {
        Map: (i) => new Map([[1, i]]), Set: (i) => new Set([i]), WeakMap: () => new WeakMap(), WeakSet: () => new WeakSet(), Promise: () => Promise.resolve(), RegExp: () => /x/, Error: () => new Error('x'),
        ArrayBuffer: () => new ArrayBuffer(2), SharedArrayBuffer: () => new SharedArrayBuffer(2), 'Map iterator': () => new Map().entries(), 'Set iterator': () => new Set().values(), generator: () => (function* () {})(), // eslint-disable-line @typescript-eslint/no-empty-function
        Number: () => new Number(1), Symbol: () => Object(Symbol('x')) as object, // eslint-disable-line no-new-wrappers
      };
      for (const [name, make] of Object.entries(makes))
        for (const proto of [null, Object.prototype])
          for (const wrap of [(v: object) => v as unknown, (v: object) => [v]]) {
            const execs = five((i) => ({ ...PLAIN([]), parameters: wrap(Object.assign(Object.setPrototypeOf(make(i), proto) as object, { id: i })) }));
            const own = execs.map((e) => (Array.isArray(e.parameters) ? (e.parameters as unknown[])[0] : e.parameters));
            const keys = Object.keys;
            let listed = 0;
            Object.keys = (o: object) => (own.includes(o) && listed++, keys(o));
            let r;
            try {
              r = run(execs);
            } finally {
              Object.keys = keys;
            }
            assert.deepEqual([listed, r.findings, r.events.length, r.events.every((e) => e.paramsIncomplete === true)], [0, [], 5, true], name);
            assert.equal(r.events[0]?.paramCount, Array.isArray(execs[0]!.parameters) ? 1 : 0, name);
          }
    });

    it('3: the global object of a vm context, as Node.js makes it, and process.env are refused without running a trap or listing a name', () => {
      const log: string[] = [];
      const global = runInContext('globalThis', createContext(new Proxy({ b: 1 }, new Proxy({}, { get: (_, trap) => (log.push(String(trap)), undefined) })))) as object;
      log.length = 0;
      for (const parameters of [global, [global], process.env, [process.env]]) {
        const e = run([{ ...PLAIN([]), parameters }]).events[0];
        assert.deepEqual([log, e?.paramCount, e?.paramsIncomplete], [[], Array.isArray(parameters) ? 1 : 0, true]);
      }
    });

    it('4: a value that is written out and hashed needs both; one that is equal to a number in the clause is not written out if it is a BigInt', () => {
      const full = (left: number, value: unknown) => run([PLAIN([...leavingText(left), value])]).events[0]?.paramsIncomplete === undefined;
      for (const [value, length] of [[-1.2345678901234567e-100, 24], [new Date(1.7e12), 13], [123_456_789_012_345_678n, 18], [-(2n ** 63n), 20], [7, 1]] as const) {
        const needed = Math.max(32, 2 * length);
        for (const left of [needed - 1, needed, needed + 1]) assert.equal(full(left, value), left >= needed, `${String(value)}, ${left} left`);
      }
      // 32 and the length of the number (100) to be compared: then the value itself, 100 decimal digits, is 84 hexadecimal ones and needs 16,384.
      const digits = '9'.repeat(100);
      const hex = BigInt.prototype.toString;
      let decimal = 0;
      BigInt.prototype.toString = function (this: bigint, radix?: number) { if (radix !== 16) decimal++; return hex.call(this, radix); };
      const text = globalThis.String;
      globalThis.String = Object.assign(function (v: unknown) { if (typeof v === 'bigint') decimal++; return text(v); }, { prototype: text.prototype, raw: text.raw }) as unknown as StringConstructor;
      try {
        for (const left of [132 + 16_383, 132 + 16_384])
          assert.equal(recorded([...leavingText(left), BigInt(digits)], `SELECT a FROM t WHERE b = 1 OFFSET ${digits}`, 'mysql').paramsIncomplete === undefined, left === 132 + 16_384, `${left} left`);
        assert.equal(decimal, 0);
      } finally {
        globalThis.String = text;
        BigInt.prototype.toString = hex;
      }
      // A number with a leading 0 in the clause is still not the parameter, as for a number or a text.
      const loop = (literal: string, value: unknown) => recorded([1, value], `SELECT a FROM t WHERE b = 1 OFFSET ${literal}`, 'mysql').rowKeyHash;
      assert.equal(loop('20', 20n), loop('30', 30n));
      assert.equal(loop('0', 0n), loop('30', 30n));
      assert.notEqual(loop('020', 20n), loop('030', 30n));
    });

    it('5: a value that selects rows stays with the row when the paging clause binds it too, in every style and engine', () => {
      const both: [string, string, string, (i: number) => unknown][] = [
        ['postgres', '$1', 'SELECT a FROM t WHERE id = $1 LIMIT 10 OFFSET $1', (i) => [i]],
        ['postgres', '$2 of 3', 'SELECT a FROM t WHERE id = $2 AND b = $1 LIMIT $3 OFFSET $2', (i) => [1, i, 10]],
        ['postgres', 'in the LIMIT', 'SELECT a FROM t WHERE id = $1 LIMIT $1 OFFSET $2', (i) => [i, 0]],
        ['postgres', 'with a sign', 'SELECT a FROM t WHERE id = -$1 LIMIT 10 OFFSET $1', (i) => [i]],
        ['mysql', ':id', 'SELECT a FROM t WHERE id = :id LIMIT 10 OFFSET :id', (i) => ({ id: i })],
        ['sqlite', ':id and @id', 'SELECT a FROM t WHERE id = @id LIMIT 10 OFFSET :id', (i) => ({ id: i })],
        ['sqlite', '$id', 'SELECT a FROM t WHERE id = $id LIMIT 10 OFFSET $id', (i) => ({ $id: i })],
        ['postgres', 'bound, equal to the literals', 'SELECT a FROM t WHERE b = $1 AND c = $2 AND id = $3 LIMIT 10 OFFSET 20', (i) => [i, 10, 20]],
      ];
      for (const [engine, what, sql, parameters] of both) assert.deepEqual(run(five((i) => ({ sql, engine, parameters: parameters(i) }))).findings, [NPLUS1], `${engine}, ${what}`);
      // Controls: loops over pages whose row only looks as if it bound the value.
      for (const [engine, sql, parameters] of [
        ['postgres', "SELECT a FROM t WHERE n = '$3 :o' AND id = $1 LIMIT $2 OFFSET $3", (i: number) => [1, 10, i]],
        ['postgres', 'SELECT a /* $3 */ FROM t WHERE "$3" = $1 AND n = $q$ $3 $q$ LIMIT $2 OFFSET $3', (i: number) => [1, 10, i]],
        ['postgres', 'SELECT a FROM t WHERE id = $1 AND b = $30 LIMIT $2 OFFSET $3', (i: number) => [1, 10, i]],
        ['mysql', "SELECT a FROM t WHERE n = ':o' AND id = :id LIMIT :l OFFSET :o", (i: number) => ({ id: 1, l: 10, o: i })],
        ['sqlite', 'SELECT a FROM t WHERE n = \':o\' AND "o" = :id AND [:o] = :oo LIMIT :l OFFSET :o', (i: number) => ({ id: 1, l: 10, o: i, oo: 2 })],
      ] as const)
        assert.deepEqual(run(five((i) => ({ sql, engine, parameters: parameters(i) }))).findings, [], sql);
      // The value is taken from the application once, although two parts of the statement bind it.
      const { list, reads } = countedList(1);
      recorded(list, 'SELECT a FROM t WHERE id = $1 LIMIT 10 OFFSET $1');
      assert.equal(reads(), 1);
    });

    it('6: a placeholder of the clause is one token: a name with "$" and digits in it is no numbered placeholder', () => {
      for (const engine of ['sqlite', 'mysql'])
        for (const name of ['row$2', 'row$2$3', 'a$']) {
          const exec = (id: number, page: number): Exec => ({ sql: `SELECT a FROM t WHERE id = :id LIMIT :take OFFSET :${name}`, engine, parameters: { id, take: 10, [name]: page } });
          assert.deepEqual(run(five((i) => exec(i, 20))).findings, [NPLUS1], `${engine}, ${name}, rows`);
          assert.deepEqual(run(five((i) => exec(1, i))).findings, [], `${engine}, ${name}, pages`);
        }
    });

    it('6: a clause that cannot be isolated neither makes an N+1 nor hides one that the other executions make', () => {
      const mixed = (row: unknown, offset = 20): Exec => ({ sql: `${HEAD} LIMIT :l OFFSET ?`, engine: 'sqlite', parameters: [row, 10, offset] });
      const known = (row: unknown) => STYLES.positional!([row]);
      const r = run([known(1), known(2), mixed(3)]);
      assert.deepEqual([r.findings, r.events[2]?.paramsIncomplete, r.events[2]?.rowKeyHash], [[NPLUS1], undefined, undefined], 'hidden before');
      assert.deepEqual(run([known(1), mixed(2), mixed(3)]).findings, [], 'one row that is known');
      assert.deepEqual(run([mixed(1), mixed(2)]).findings, [], 'which value is the page is not known');
      assert.deepEqual(run([mixed(1), mixed(1)]).findings, [SAME], 'the same set is the same set');
    });

    it('7: with more equal findings than the snapshot shows, an incomplete execution changes neither which are shown, their order nor their evidence', () => {
      const N = 501;
      const shown = (extra: readonly number[], slow: boolean) => {
        const lens = lensOf({ maxEvents: 10_000, slowQueryThresholdMs: 100 });
        const context = lens.beginRequest('GET', '/r');
        const other = lens.beginRequest('GET', '/other');
        const record = (shape: number, parameters: unknown, durationMs: number, ctx = context) => lens.record({ sql: `SELECT c${shape} FROM t WHERE b = ?`, engine: 'sqlite', parameters, durationMs, startedAt: clock++, source: 'test', context: ctx });
        for (const shape of extra) for (const ctx of [context, other]) assert.equal(record(shape, [new Map()], 1, ctx)?.paramsIncomplete, true);
        for (let shape = 0; shape < N; shape++) for (let i = 0; i < (slow ? 1 : 5); i++) record(shape, [i], slow ? 200 : 1);
        const { warnings, omitted } = lens.snapshot(clock);
        lens.close();
        assert.deepEqual([warnings.length, omitted.warnings], [500, 1]);
        // A slow query's figures are of all executions, so they are not compared here.
        return warnings.map((w) => [w.id, w.kind, ...(slow ? [] : [w.evidence.occurrences, w.evidence.metrics?.maxDistinctParameterSets, w.evidence.samples.map((s) => [s.distinctParameterSets, s.precedingFingerprint, s.precedingSql])])]);
      };
      for (const slow of [false, true]) {
        const without = shown([], slow);
        assert.equal(without[0]![1], slow ? 'slow-query' : NPLUS1);
        for (const extra of [[N - 1], [N - 1, 250, 3], [N + 5]]) assert.deepEqual(shown(extra, slow), without, `${extra}`);
      }
    });

    it('8: a place of a list is read once, however often the list is reached: counted by the list itself', () => {
      /** The most reads of one place, over every list and object in `parameters`. */
      const mostReads = (exec: Exec): { most: number; places: number; event: QueryEvent } => {
        const reads = new Map<object, Map<string, number>>();
        const visit = (v: unknown): void => { if (v !== null && typeof v === 'object' && !reads.has(v)) { reads.set(v, new Map()); Object.values(v).forEach(visit); } };
        visit(exec.parameters);
        const own = Object.getOwnPropertyDescriptor;
        Object.getOwnPropertyDescriptor = (o: object, key: PropertyKey) => {
          const places = reads.get(o);
          if (places) places.set(String(key), (places.get(String(key)) ?? 0) + 1);
          return own(o, key);
        };
        try {
          const event = recorded(exec.parameters, exec.sql, exec.engine);
          const all = [...reads.values()].flatMap((places) => [...places.values()]);
          return { most: Math.max(0, ...all), places: all.length, event };
        } finally {
          Object.getOwnPropertyDescriptor = own;
        }
      };
      const a = Array(256).fill(1) as unknown[];
      const cycle: unknown[] = [1, 2];
      cycle.push(cycle, [cycle]);
      for (const [style, exec] of Object.entries(ALL))
        for (const [what, row, whole] of [['two references', [a, a], true], ['200 references', Array(200).fill(a), false], ['a cycle', [cycle], false], ['nested references', [[a, [a]], a], true]] as const) {
          const { most, places, event } = mostReads(exec(row));
          assert.deepEqual([most, event.paramsIncomplete === undefined], [1, whole], `${style}, ${what}`);
          assert.ok(places <= 4095, `${style}, ${what}: ${places}`);
        }
      // Each visit still counts: 15 references to 256 values and one to 239 are 4,095 with the 16 references, one more is not.
      const visits = (n: number) => [...Array(15).fill(a), Array(n).fill(1)];
      assert.deepEqual([incomplete(visits(239)), incomplete(visits(240))], [false, true]);
      // Random graphs: lists that share lists, and contain themselves.
      let seed = 20_261_230;
      const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
      let shared = 0;
      for (let round = 0; round < 300; round++) {
        const lists: unknown[][] = Array.from({ length: 1 + rnd(5) }, () => []);
        for (const list of lists) for (let i = 0, n = [1, 3, 20, 256][rnd(4)]!; i < n; i++) list[i] = rnd(4) ? i : lists[rnd(lists.length)];
        const styles = Object.values(ALL);
        const { most, places } = mostReads(styles[rnd(styles.length)]!(lists[0]!));
        // 0 where the lists have more than 256 names with the clause's: then none is read.
        assert.ok(most <= 1, `round ${round}: ${most} reads of one place`);
        if (places > lists[0]!.length + 2) shared++;
      }
      assert.ok(shared > 30, `${shared} rounds with a list in a list`);
      // A set read with shared lists is the same set as one with copies.
      assert.equal(hashParameters([a, a]), hashParameters([a, [...a]]));
    });

    it('9: a BigInt of more than 64 bits needs exactly 16,384 left, whatever its sign, and what it does not use is given back', () => {
      for (const value of [1n << 64n, -(1n << 64n), (1n << 32_768n) - 1n]) {
        const at = (left: number) => run([PLAIN([...leavingText(left), value])]).events[0]?.paramsIncomplete === undefined;
        const digits = (value < 0n ? -value : value).toString(16).length;
        assert.ok(2 * digits <= 16_384);
        assert.deepEqual([at(16_383), at(16_384)], [false, true], `${digits} digits`);
      }
      // 16,384 digits, the most that are read in full: written out and hashed.
      const top = -((1n << 65_536n) - 1n);
      const row = (left: number) => [...leavingText(left), top];
      assert.deepEqual([32_767, 32_768].map((left) => incomplete(row(left))), [true, false]);
      // 17 digits use 34: the rest is there for the next value.
      assert.equal(incomplete([...leavingText(16_384), 1n << 64n, 'v'.repeat(16_350)]), false);
      assert.equal(incomplete([...leavingText(16_384), 1n << 64n, 'v'.repeat(16_351)]), true);
    });
  });

  it('hashParameters is documented as it behaves: undefined for what is not read to the end, a hash for what is read in part by rule', () => {
    const names = (n: number, length: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${'n'.repeat(length)}${i}`, i]));
    const nothing: Record<string, unknown> = { none: undefined, null: null, 'no values': [], '4,096 values': Array(17).fill(Array(256).fill(1)), '256 KB': Array(17).fill('t'.repeat(16_384)), 'an empty place': [1, , 3], 'a getter': { get a() { return 1; } }, 'names that use up the 256 KB': names(2, 120_000) }; // eslint-disable-line no-sparse-arrays
    for (const [what, parameters] of Object.entries(nothing)) assert.equal(hashParameters(parameters), undefined, what);
    const inPart: Record<string, unknown> = { 'names over 256 KB together': names(3, 100_000), 'over 256 names': names(257, 1), 'a long string': ['s'.repeat(20_000)], 'a long list': Array(300).fill(1), 'a nested object': [{ a: 1 }], 'a Map': new Map(), 'an object without names': {} };
    for (const [what, parameters] of Object.entries(inPart)) assert.match(hashParameters(parameters) ?? '', /^[0-9a-f]{16}$/, what);
  });
});

describe('Reading a statement is linear in its length (PERFORMANCE.md)', () => {
  /** How often normalization looks at a character of the input. */
  const characterReads = (sql: string): number => {
    const own = String.prototype.charCodeAt;
    let n = 0;
    String.prototype.charCodeAt = function (this: string, i: number) {
      n++;
      return own.call(this, i);
    };
    try {
      normalizeSql(sql, { dialect: 'sqlite' });
    } finally {
      String.prototype.charCodeAt = own;
    }
    return n;
  };

  it('SQLite: a run of ":" that starts no parameter is scanned once, not once per ":" (4 seconds at the default input limit before)', () => {
    for (const [before, unit, after] of [['', ':', ''], ['', ':', '('], ['$', ':', ' x'], ['@a, #', ':', '1.5'], ['', ':', 'name'], ['', '::: ', ''], ['', ':::a', '']] as const) {
      const [a, b] = [1000, 2000].map((n) => characterReads(`SELECT ${before}${unit.repeat(n)}${after}`)) as [number, number];
      assert.ok(b <= 2.1 * a, `${JSON.stringify([before, unit, after])}: ${a} reads for 1,000, ${b} for 2,000`);
    }
  });

  it('SQLite: the parameters next to such a run are the same as before', () => {
    const of = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' }).sql;
    for (const [sql, expected] of [
      ['SELECT :a', 'SELECT ?'],
      ['SELECT :::a', 'SELECT ?'],
      ['SELECT ::::a', 'SELECT::::a'],
      ['SELECT $::a::b, @a', 'SELECT ?, ?'],
      ['SELECT :: :a', 'SELECT::?'],
      ['SELECT ::::(:a)', 'SELECT::::(?)'],
    ]) assert.equal(of(sql!), expected, sql);
  });
});

/**
 * The second source review of the parameter reader (2026-12-28, on candidate tree c72653b): one group for each of its findings that is a defect of
 * the code. The letters are those of the remediation order. B (native objects as named parameters) is a proposed limitation, not covered here.
 * The third (on candidate tree ba877bf) added J and K, and the parts of A, D, E and G that name it.
 */
describe('the reading of parameters: source reviews of 2026-12-28', () => {
  type Exec = { sql: string; engine: string; parameters: unknown };
  const NPLUS1 = 'possible-n-plus-one';
  const SAME = 'repeated-identical-query';
  const HEAD = 'SELECT a FROM t WHERE b = ?';
  const plain = (parameters: unknown): Exec => ({ sql: HEAD, engine: 'sqlite', parameters });
  const five = (f: (i: number) => Exec): Exec[] => [1, 2, 3, 4, 5].map(f);
  let clock = 1_700_000_000_000;

  function lensOf(options: SQLOrbitOptions = {}): SQLOrbit {
    return new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
  }

  /** Records `execs` in one request, with the default thresholds. */
  function run(execs: Exec[], options: SQLOrbitOptions = {}): { findings: string[]; events: QueryEvent[] } {
    const lens = lensOf(options);
    const context = lens.beginRequest('GET', '/r');
    for (const e of execs) lens.record({ ...e, durationMs: 2, startedAt: clock++, source: 'test', context });
    lens.endRequest(context, 200, '/r');
    const out = { findings: lens.snapshot(clock).warnings.map((w) => w.kind as string), events: lens.store.getEvents() };
    lens.close();
    return out;
  }
  const one = (parameters: unknown, sql = HEAD, engine = 'sqlite'): QueryEvent => run([{ sql, engine, parameters }]).events[0]!;
  const complete = (parameters: unknown, sql?: string, engine?: string) => one(parameters, sql, engine).paramsIncomplete === undefined;
  const fail = { get: (): never => assert.fail('code of the application ran') };

  const K16 = 't'.repeat(16_384);
  /** Text that leaves `left` of the 262,144 units, up to 32,768. */
  const leaving = (left: number): string[] => (left > 16_384 ? [...Array<string>(14).fill(K16), 't'.repeat(32_768 - left)] : [...Array<string>(15).fill(K16), 't'.repeat(16_384 - left)]);

  /** An object that `node:util` does not recognize and that runs `ran` when its names are listed and when one is read: the global of a vm context, without its prototype (P-1). */
  function nativeCallback(ran: () => void): object {
    const sandbox = new Proxy({ a: 1 }, {
      ownKeys: (o) => (ran(), Reflect.ownKeys(o)),
      getOwnPropertyDescriptor: (o, key) => (ran(), Reflect.getOwnPropertyDescriptor(o, key)),
    });
    return Object.setPrototypeOf(runInNewContext('globalThis', sandbox), null) as object;
  }

  describe('A: a failed statement leaves no text behind through its error (SC-2)', () => {
    const flat = (s: string): string => Buffer.from(s, 'utf8').toString('utf8');
    const reverse = (s: string): string => [...s].reverse().join('');
    async function heapText(): Promise<string> {
      await new Promise((resolve) => setImmediate(resolve));
      const chunks: Buffer[] = [];
      for await (const chunk of getHeapSnapshot()) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    }
    const reversed: Record<string, string> = {};
    /** `value` cut out of a longer text that begins with a marker, as a driver may cut a code out of a message. V8 keeps a part of 13 characters or more as a reference to the whole. */
    function cut(name: string, value: string): string {
      const marker = `ZQ${name}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      reversed[name] = flat(reverse(marker));
      const text = flat(`${marker} near UPDATE accounts SET note = 'x' ${value} end`);
      return text.slice(text.indexOf(value), text.indexOf(value) + value.length);
    }

    it('no code, category or label that was cut out of a longer text keeps that text in the heap', async () => {
      registerErrorClassifier('cut-category', { classify: () => cut('category', 'missing-object') as ErrorCategory });
      // A classifier that matches a RegExp leaves its subject behind as RegExp.input. Recorded last: only one subject is kept in the process.
      registerErrorClassifier('cut-subject', { classify: (code) => (/SUCH_TABLE/.test(code ?? '') ? 'missing-object' : undefined) });
      const lens = lensOf();
      let control: string[] = [];
      ((): void => {
        const base = { sql: 'UPDATE accounts SET note = 1', parameters: [], durationMs: 1, startedAt: clock++, context: null };
        const failed = (engine: string, error: object, source = 'test') => lens.record({ ...base, engine, source, error });
        failed('mysql', { code: cut('mysql', 'ER_NO_SUCH_TABLE'), errno: 1146 });
        failed('sqlite', { code: cut('sqlite', 'SQLITE_CONSTRAINT_UNIQUE') });
        failed('sqlite', { code: cut('unknownExtended', 'SQLITE_CONSTRAINT_NEWLY_ADDED') });
        failed('mysql', { driverError: { code: cut('network', 'PROTOCOL_CONNECTION_LOST') } });
        failed('cut-category', { code: 'X' });
        failed(cut('engine', 'postgres-for-reporting'), { code: '42P01' });
        failed('postgres', { code: '42P01' }, cut('source', 'reporting-adapter'));
        failed('cut-subject', { code: cut('subject', 'ER_NO_SUCH_TABLE') });
        control = [cut('control', 'ER_NO_SUCH_TABLE')];
      })();
      const events = lens.store.getEvents();
      assert.deepEqual(events.map((e) => e.error?.code), ['ER_NO_SUCH_TABLE', 'SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT', 'PROTOCOL_CONNECTION_LOST', undefined, '42P01', '42P01', 'ER_NO_SUCH_TABLE']);
      assert.deepEqual([events[4]?.error?.category, events[5]?.engine, events[6]?.source], ['missing-object', 'postgres-for-reporting', 'reporting-adapter']);
      const text = await heapText();
      assert.deepEqual(Object.keys(reversed).filter((name) => text.includes(reverse(reversed[name]!))), ['control'], 'only what this test itself still holds');
      assert.equal(control.length, 1);
      // On its own as well, without the normalizer after it.
      assert.equal(classifyError({ code: 'ER_NO_SUCH_TABLE' }, 'cut-subject').category, 'missing-object');
      assert.equal((RegExp as unknown as { $_: string }).$_, '');
      lens.close();
    });

    it('third review: the labels of a successful statement keep no longer text either, in full and restricted capture', async () => {
      const lenses = [lensOf(), lensOf({ capture: 'restricted' })];
      let control: string[] = [];
      ((): void => {
        for (const [i, lens] of lenses.entries())
          lens.record({ sql: 'SELECT a FROM t', parameters: [], durationMs: 1, startedAt: clock++, context: null, engine: cut(`okEngine${i}`, 'postgres-for-reporting'), source: cut(`okSource${i}`, 'reporting-adapter') });
        control = [cut('okControl', 'reporting-adapter')];
      })();
      for (const lens of lenses) assert.deepEqual(lens.store.getEvents().map((e) => [e.engine, e.source]), [['postgres-for-reporting', 'reporting-adapter']]);
      const text = await heapText();
      assert.deepEqual(Object.keys(reversed).filter((name) => name.startsWith('ok') && text.includes(reverse(reversed[name]!))), ['okControl'], 'only what this test itself still holds');
      assert.equal(control.length, 1);
      for (const lens of lenses) lens.close();
    });

    it('third review: a RegExp that code of the application runs during a recording leaves no subject behind, whatever the outcome', () => {
      const statics = RegExp as unknown as { $_: string };
      const secret = 'SELECT secret_value';
      let ran = 0;
      // The last code that a recording can reach: the listing of names (P-1).
      const native = nativeCallback(() => { ran++; /secret/.exec(secret); });
      for (const capture of ['full', 'restricted'] as const)
        for (const error of [undefined, { code: 'ER_NO_SUCH_TABLE' }]) {
          const lens = lensOf({ capture });
          lens.record({ sql: HEAD, engine: 'mysql', parameters: native, durationMs: 1, startedAt: clock++, source: 'test', context: null, error });
          assert.equal(statics.$_, '', `${capture}, ${error ? 'failed' : 'successful'}`);
          lens.close();
        }
      assert.ok(ran >= 4, 'control: the code ran');
    });

    it('the names of placeholders stay in no event, snapshot or detail, and not in the heap: successful, failed, restricted', async () => {
      const lenses = [lensOf(), lensOf({ capture: 'restricted' })];
      const names: string[] = [];
      ((): void => {
        for (const [i, lens] of lenses.entries())
          for (const error of [undefined, { code: 'SQLITE_ERROR' }]) {
            const name = `ZQbinding${i}${error ? 'f' : 's'}${Math.random().toString(36).slice(2, 10)}`;
            names.push(flat(reverse(name)));
            lens.record({ sql: flat(`SELECT a FROM t WHERE b = :${name}_row LIMIT :${name}_take OFFSET :${name}_skip`), engine: 'sqlite', parameters: { [`${name}_row`]: 1, [`${name}_take`]: 10, [`${name}_skip`]: 20 }, durationMs: 1, startedAt: clock++, source: 'test', context: null, error });
          }
      })();
      const shown = lenses.map((lens) => JSON.stringify([lens.store.getEvents().map((e) => ({ ...e, request: undefined })), lens.snapshot(clock)])).join();
      const text = await heapText();
      for (const name of names) assert.ok(!shown.includes(reverse(name)) && !text.includes(reverse(name)));
      assert.ok(text.includes(names[0]!), 'control: the reversed name is held by this test and found');
      for (const lens of lenses) lens.close();
    });
  });

  describe('C: binary data is read without asking its constructor', () => {
    const makes: Record<string, (n: number, last: number) => object> = {
      Buffer: (n, last) => Buffer.alloc(n, 7).fill(last, n - 1),
      Uint8Array: (n, last) => new Uint8Array(n).fill(last, n - 1),
      'Float64Array at an offset': (n, last) => new Float64Array(new ArrayBuffer(8 * n + 16), 8, n).fill(last, n - 1),
      DataView: (n, last) => new DataView(new Uint8Array(n + 8).fill(last, n + 3, n + 4).buffer, 4, n),
      'shared memory': (n, last) => new Uint8Array(new SharedArrayBuffer(n)).fill(last, n - 1),
    };
    const wraps: [string, (v: object) => unknown][] = [['in place of the parameters', (v) => v], ['in the list', (v) => [v]], ['nested', (v) => [1, [[v]]]], ['named', (v) => ({ b: v })]];

    it('no species or constructor getter runs, for every kind, length and position, and the digest is the same', () => {
      const TypedArray = Object.getPrototypeOf(Uint8Array) as object;
      for (const [kind, make] of Object.entries(makes))
        for (const n of [1, 100, 16_384, 20_000])
          for (const [where, wrap] of wraps) {
            const before = one(wrap(make(n, 1)));
            const changed: [object, PropertyKey][] = [[Uint8Array, Symbol.species], [Buffer, Symbol.species], [TypedArray, Symbol.species], [Uint8Array.prototype, 'constructor'], [Buffer.prototype, 'constructor']];
            const saved = changed.map(([o, key]) => Object.getOwnPropertyDescriptor(o, key));
            const value = make(n, 1);
            let ran = 0;
            let after;
            try {
              for (const [o, key] of changed) Object.defineProperty(o, key, { configurable: true, get() { ran++; return undefined; } });
              after = one(wrap(value));
            } finally {
              changed.forEach(([o, key], i) => (saved[i] ? Object.defineProperty(o, key, saved[i]) : Reflect.deleteProperty(o, key)));
            }
            assert.deepEqual([ran, after.paramHash, after.paramsIncomplete, after.paramCount], [0, before.paramHash, before.paramsIncomplete, before.paramCount], `${kind}, ${n}, ${where}`);
            assert.equal(typeof after.paramHash, 'string');
          }
    });

    it('the first and last 8 KB and the length tell two values apart; what is between does not, and makes them incomplete', () => {
      const bytes = (n: number, at: number) => Buffer.alloc(n + 2).fill(1, at + 1, at + 2).subarray(1, n + 1);
      const hash = (n: number, at: number) => one([bytes(n, at)]).paramHash;
      const n = 20_000;
      assert.equal(new Set([0, 8191, n - 8192, n - 1].map((at) => hash(n, at))).size, 4);
      assert.equal(hash(n, 8192), hash(n, n - 8193));
      assert.notEqual(hash(n, 8192), hash(n + 1, 8192));
      assert.deepEqual([complete([bytes(16_384, 0)]), complete([bytes(16_385, 0)])], [true, false]);
    });
  });

  describe('D: parameters that cannot be had from the input cost the digest, not the recording', () => {
    const input = { sql: HEAD, engine: 'sqlite', durationMs: 7, source: 'test' };
    const accessor = (get: () => unknown) => ({ configurable: true, enumerable: true, get });

    it('a getter is not run, a prototype not searched: count 0, not read in full, with time, request and counters as ever', () => {
      let ran = 0;
      const envelopes: Record<string, (own: object) => object> = {
        'a getter that throws': (own) => Object.defineProperty(own, 'parameters', accessor(() => { ran++; throw new Error('synthetic secret_value'); })),
        'a getter that answers': (own) => Object.defineProperty(own, 'parameters', accessor(() => { ran++; return [1]; })),
        'a getter of a class': (own) => Object.assign(new (class { get parameters() { ran++; return [1]; } })(), own),
        'a value of a prototype': (own) => Object.assign(Object.create({ parameters: [1] }) as object, own),
      };
      for (const capture of ['full', 'restricted'] as const)
        for (const [what, make] of Object.entries(envelopes))
          for (const error of [undefined, { code: 'SQLITE_BUSY' }]) {
            const lines: string[] = [];
            const lens = new SQLOrbit({ enabled: true, capture }, { warn: (m: string) => void lines.push(m), error: (m: string) => void lines.push(m) }, { NODE_ENV: 'test' });
            const context = lens.beginRequest('GET', '/r');
            const before = lines.length;
            const startedAt = clock++;
            const e = lens.record(make({ ...input, startedAt, context, error }) as RawQueryInput);
            assert.deepEqual([e?.paramCount, e?.paramsIncomplete, e?.durationMs, e?.startedAt, e?.success, e?.request === context], [0, error ? undefined : true, 7, startedAt, !error, true], what);
            assert.deepEqual([context.queryCount, context.dbTimeMs, context.errorCount, lens.store.eventCount, lens.store.counters.internalErrors, lines.length - before], [1, 7, error ? 1 : 0, 1, 0, 0], what);
            lens.close();
          }
      assert.equal(ran, 0);
    });

    it('control: an own field is read whatever the class of the input, and a missing one is no parameters', () => {
      const lens = lensOf();
      const rec = (o: object) => lens.record(o as RawQueryInput);
      const base = { ...input, startedAt: clock, context: null };
      class Input { parameters = [1, 2]; }
      assert.deepEqual([rec(Object.assign(new Input(), base))?.paramCount, rec({ ...base })?.paramCount, rec({ ...base })?.paramsIncomplete, rec({ ...base, parameters: undefined })?.paramsIncomplete], [2, 0, undefined, undefined]);
      assert.equal(rec(Object.assign(Object.create(null) as object, base))?.paramsIncomplete, undefined);
      lens.close();
    });

    it('third review: parameters that every object inherits are not taken for none', () => {
      const lens = lensOf();
      const base = { ...input, startedAt: clock, context: null };
      try {
        Object.defineProperty(Object.prototype, 'parameters', { configurable: true, writable: true, value: [1] });
        assert.deepEqual([lens.record({ ...base })?.paramCount, lens.record({ ...base })?.paramsIncomplete], [0, true]);
      } finally {
        Reflect.deleteProperty(Object.prototype, 'parameters');
      }
      assert.equal(lens.record({ ...base })?.paramsIncomplete, undefined);
      lens.close();
    });

    it('third review: an error number that only Object.prototype knows has no category', () => {
      try {
        Object.defineProperty(Object.prototype, '987654', { configurable: true, value: 'lock' });
        assert.equal(classifyError({ errno: 987654 }, 'mysql').category, 'unknown');
      } finally {
        Reflect.deleteProperty(Object.prototype, '987654');
      }
      assert.equal(classifyError({ errno: 1062 }, 'mysql').category, 'constraint');
    });

    it('such executions make no finding', () => {
      const lens = lensOf();
      const context = lens.beginRequest('GET', '/r');
      for (let i = 0; i < 6; i++) lens.record(Object.defineProperty({ ...input, startedAt: clock++, context }, 'parameters', accessor(() => [i])) as unknown as RawQueryInput);
      assert.deepEqual([lens.snapshot(clock).warnings, context.queryCount], [[], 6]);
      lens.close();
    });

    it('no getter and no trap of a driver error runs, own or inherited; data does what it did', () => {
      const FIELDS = ['driverError', 'code', 'errno', 'sqlState', 'sqlstate', 'message'];
      // Counted, not failed in place: classifyError catches what a getter throws.
      let ran = 0;
      const own = Object.defineProperties({}, Object.fromEntries(FIELDS.map((f) => [f, { get: () => { ran++; return 'ER_DUP_ENTRY'; } }])));
      const log: string[] = [];
      const proxy = new Proxy({ code: 'ER_DUP_ENTRY' }, new Proxy({}, { get: (_, trap) => (log.push(String(trap)), undefined) }));
      for (const error of [own, Object.create(own) as object, proxy, Object.create(proxy) as object, { driverError: own }, { driverError: proxy }])
        assert.deepEqual([classifyError(error, 'mysql').category, classifyError(error, 'mysql').code, ran, log], ['unknown', undefined, 0, []]);
      class DriverError extends Error { code = 'ER_DUP_ENTRY'; errno = 1062; }
      class Wrapped extends DriverError { override name = 'Wrapped'; }
      const onPrototype = class extends Error {};
      Object.assign(onPrototype.prototype, { code: 'ER_DUP_ENTRY', errno: 1062 });
      for (const error of [new DriverError(), new Wrapped(), new onPrototype(), { driverError: new Wrapped() }, { driverError: { driverError: new DriverError() } }])
        assert.deepEqual([classifyError(error, 'mysql').category, classifyError(error, 'mysql').code, classifyError(error, 'mysql').errno], ['constraint', 'ER_DUP_ENTRY', 1062]);
    });
  });

  describe('E: what is taken for named parameters', () => {
    it('asking runs no code of the application and reads no setting of it', () => {
      const saved = ['prepareStackTrace', 'stackTraceLimit', 'captureStackTrace'].map((key) => [key, Object.getOwnPropertyDescriptor(Error, key)] as const);
      let ran = 0;
      try {
        for (const [key] of saved) Object.defineProperty(Error, key, { configurable: true, get() { ran++; return undefined; } });
        const o = Object.defineProperties({ a: 1 }, { constructor: fail, [Symbol.toStringTag]: fail, deref: fail, unregister: fail });
        assert.deepEqual([countParameters(o), countParameters(Object.setPrototypeOf(new WeakRef(o), null)), typeof hashParameters(o)], [1, 0, 'string']);
      } finally {
        for (const [key, own] of saved) if (own) Object.defineProperty(Error, key, own); else Reflect.deleteProperty(Error, key);
      }
      assert.equal(ran, 0);
    });

    it('the known boundary: an object that lost its own prototype and has no kind that can be asked for counts by its own data properties; none of its code runs', () => {
      class Secret { #hidden = 1; constructor(public id: number) {} get value() { return assert.fail('ran') ?? this.#hidden; } }
      const makes: ((id: number) => object)[] = [(id) => new Secret(id), (id) => Object.assign(new URL('http://x/'), { id }), (id) => Object.assign([][Symbol.iterator](), { id }), (id) => Object.assign(new Intl.NumberFormat('en'), { id }),
        (id) => Object.assign(new WeakRef({}), { id }), (id) => Object.assign(new FinalizationRegistry(() => undefined), { id })];
      for (const make of makes) {
        assert.deepEqual([countParameters(make(1)), one(make(1)).paramsIncomplete], [0, true], 'refused as made');
        const bare = (id: number) => Object.setPrototypeOf(make(id), null) as object;
        const names = Object.keys(bare(1));
        const r = run(five((id) => plain(bare(id))));
        assert.deepEqual([r.events[0]?.paramCount, r.findings], [names.length, [NPLUS1]]);
        if (names.length === 1) assert.equal(hashParameters(bare(3)), hashParameters({ id: 3 }), 'exactly its own data properties');
      }
    });

    it('third review: a WeakRef is not asked for its target, which would keep it alive', async () => {
      setFlagsFromString('--expose-gc');
      const gc = runInNewContext('gc') as () => void;
      // Made in an earlier job: a WeakRef keeps its target until the job that made or asked it ends.
      const refs = [1, 2].map(() => Object.setPrototypeOf(new WeakRef({ large: Array(1000).fill(0) }), null) as WeakRef<object>);
      await new Promise((resolve) => setImmediate(resolve));
      const target = (ref: WeakRef<object>) => WeakRef.prototype.deref.call(ref);
      countParameters(refs[0]);
      gc();
      assert.equal(target(refs[0]!), undefined, 'collected in the same job');
    });

    it('control: named parameters, lists, binary data and dates are read as before', () => {
      for (const [parameters, count] of [[{ a: 1, b: 2 }, 2], [Object.assign(Object.create(null) as object, { a: 1 }), 1], [[1, 2, 3], 3], [Buffer.from('ab'), 2], [new Date(0), 0], [Object.freeze({ a: 1 }), 1]] as const) {
        const e = one(parameters);
        assert.deepEqual([e.paramCount, e.paramsIncomplete, typeof e.paramHash], [count, undefined, 'string']);
      }
    });
  });

  describe('F: what an incomplete execution can change, and what it cannot', () => {
    const shape = (n: number) => `SELECT c${n} FROM t WHERE b = ?`;
    const rec = (lens: SQLOrbit, sql: string, parameters: unknown, durationMs = 1, context = lens.beginRequest('GET', '/r')) =>
      lens.record({ sql, engine: 'sqlite', parameters, durationMs, startedAt: clock++, source: 'test', context });
    const incomplete = [new Map()];

    it('within one set of analyzed events and competing warnings: no count, sample, order or finding, for every position it can have', () => {
      const execs: [string, unknown][] = [];
      for (let i = 0; i < 6; i++) execs.push([shape(1), [i]], [shape(2), [7]], [shape(3), [i % 4]]);
      for (let i = 0; i < 6; i++) execs.push(['SELECT p FROM t WHERE b = ? LIMIT ? OFFSET ?', [1, 10, i * 10]]);
      const shown = (at: number | undefined, sql = shape(1)) => {
        const lens = lensOf();
        const context = lens.beginRequest('GET', '/r');
        execs.forEach(([s, p], i) => {
          if (i === at) for (const x of [incomplete, incomplete, [new Map(), i]]) assert.equal(rec(lens, sql, x, 1, context)?.paramsIncomplete, true);
          rec(lens, s, p, 1, context);
        });
        const { warnings } = lens.snapshot(clock);
        lens.close();
        return warnings.map((w) => [w.id, w.kind, w.severity, w.evidence.occurrences, w.evidence.metrics?.maxDistinctParameterSets, w.evidence.metrics?.maxIdenticalRepeats, w.evidence.samples.map((s) => [s.distinctParameterSets, s.precedingFingerprint, s.precedingSql])]);
      };
      const without = shown(undefined);
      assert.deepEqual(without.map((w) => w[1]).sort(), [NPLUS1, SAME]);
      for (let at = 0; at < execs.length; at++) for (const sql of [shape(1), shape(2), shape(3), shape(9), 'SELECT p FROM t WHERE b = ? LIMIT ? OFFSET ?']) assert.deepEqual(shown(at, sql), without, `${at}, ${sql}`);
    });

    it('permitted: it takes a place in the bounded set of analyzed events, as any execution does', () => {
      // 850 events of one shape and request are exactly what 1 MiB is estimated to hold. The fifth distinct set is in the oldest.
      const findings = (extra: unknown[] | undefined, maxAnalysisBytes: number) => {
        const lens = lensOf({ maxEvents: 5000, maxAnalysisBytes, repeatedIdentical: { minRepeats: 10_000 } });
        const context = lens.beginRequest('GET', '/r');
        for (let i = 0; i < 850; i++) rec(lens, shape(1), [i === 0 ? 5 : i % 4], 1, context);
        if (extra) rec(lens, shape(1), extra, 1, context);
        lens.endRequest(context, 200, '/r');
        const kinds = lens.snapshot(clock).warnings.map((w) => w.kind);
        assert.equal(lens.store.eventCount, extra ? 851 : 850, 'all are stored');
        lens.close();
        return kinds;
      };
      const MiB = 1024 * 1024;
      assert.deepEqual([findings(undefined, MiB), findings(incomplete, MiB), findings([1], MiB)], [[NPLUS1], [], []], 'an execution read in full does the same');
      assert.deepEqual(findings(incomplete, 8 * MiB), [NPLUS1], 'with room for both, nothing changes');
    });

    it('permitted: a slow one makes a slow-query warning, which can take the last of the 500 places', () => {
      const kinds = (extra: unknown[] | undefined, durationMs = 200) => {
        const lens = lensOf({ maxEvents: 5000, slowQueryThresholdMs: 100 });
        const context = lens.beginRequest('GET', '/r');
        for (let i = 0; i < 499; i++) rec(lens, shape(i), [i], 200, context);
        for (let i = 0; i < 6; i++) rec(lens, shape(1000), [1], 1, context);
        if (extra) rec(lens, shape(2000), extra, durationMs, context);
        const { warnings, omitted } = lens.snapshot(clock);
        lens.close();
        return [warnings.length, warnings.filter((w) => w.kind === SAME).length, omitted.warnings];
      };
      assert.deepEqual([kinds(undefined), kinds(incomplete), kinds([1])], [[500, 1, 0], [500, 0, 1], [500, 0, 1]], 'the omission is counted, and one read in full does the same');
      assert.deepEqual(kinds(incomplete, 1), [500, 1, 0], 'one that is not slow does not');
    });
  });

  describe('G: named placeholders keep their own identity', () => {
    const held = (sql: string, parameters: object) => {
      const { canonical, bindings } = normalizeForRecording(sql, { dialect: 'sqlite' });
      return [...(pagingClause(canonical!, parameterSet(parameters), bindings)?.held ?? [])].sort();
    };

    it('two placeholders that differ in their first character only are two, unless the object has the bare name for both', () => {
      for (const [row, page] of [['@id', ':id'], [':id', '$id'], ['$id', '@id'], [':id', '@id']] as const) {
        const sql = `SELECT a FROM t WHERE id = ${row} LIMIT 10 OFFSET ${page}`;
        const exec = (parameters: object): Exec => ({ sql, engine: 'sqlite', parameters });
        assert.deepEqual(run(five((i) => exec({ [row]: 1, [page]: i * 10 }))).findings, [], `${sql}: pages`);
        assert.deepEqual(run(five((i) => exec({ [row]: i, [page]: 10 }))).findings, [NPLUS1], `${sql}: rows`);
        assert.deepEqual(run(five((i) => exec({ id: i }))).findings, [NPLUS1], `${sql}: one value for both`);
        // With both spellings, which value each placeholder gets is up to the driver: what may select rows stays with the row.
        assert.deepEqual(run(five((i) => exec({ id: i, [page]: 10 }))).findings, [NPLUS1]);
        assert.deepEqual(run(five((i) => exec({ id: 1, [page]: i * 10 }))).findings, []);
        assert.deepEqual(held(sql, {}), [page]);
      }
    });

    it('the names a placeholder can have are its own and the bare one, also with "::" and "( )" in it', () => {
      assert.deepEqual(held('SELECT a FROM t WHERE b = :b LIMIT :l OFFSET @o', {}), [':l', '@o', 'l', 'o']);
      assert.deepEqual(held('SELECT a FROM t WHERE b = $l::x(y) LIMIT $l OFFSET $o', {}), ['$l', '$o', 'l', 'o'], 'a longer name is another');
      assert.deepEqual(held('SELECT a FROM t WHERE b = @o AND c = :O LIMIT :l OFFSET :o', {}), [':l', ':o', 'l'], 'upper and lower case differ');
    });

    it('numbers name a place in the list; a name that looks like one does not', () => {
      const loop = (sql: string, engine: string, parameters: (i: number) => unknown) => run(five((i) => ({ sql, engine, parameters: parameters(i) }))).findings;
      assert.deepEqual(loop('SELECT a FROM t WHERE b = $1 LIMIT $2 OFFSET $3', 'postgres', (i) => [1, 10, i]), []);
      assert.deepEqual(loop('SELECT a FROM t WHERE b = $3 LIMIT $2 OFFSET $3', 'postgres', (i) => [1, 10, i]), [NPLUS1]);
      assert.deepEqual(loop('SELECT a FROM t WHERE b = ?2 LIMIT 10 OFFSET 20', 'sqlite', (i) => [i, i, 10, 20]), [NPLUS1]);
    });

    it('third review: numbers of SQLite in the clause, and named objects for either kind', () => {
      const loop = (sql: string, parameters: (i: number) => unknown) => run(five((i) => ({ sql, engine: 'sqlite', parameters: parameters(i) }))).findings;
      for (const [sql, page, row] of [
        ['SELECT a FROM t WHERE b = ?1 LIMIT ?2 OFFSET ?3', (i: number) => [1, 10, i * 10], (i: number) => [i, 10, 20]],
        ['SELECT a FROM t WHERE b = ?1 LIMIT 10 OFFSET ?2', (i: number) => ({ 1: 1, 2: i * 10 }), (i: number) => ({ 1: i, 2: 20 })],
        ['SELECT a FROM t WHERE b = $1 LIMIT $2 OFFSET $3', (i: number) => ({ $1: 1, $2: 10, $3: i * 10 }), (i: number) => ({ $1: i, $2: 10, $3: 20 })],
        ['SELECT a FROM t WHERE b = :b LIMIT $2 OFFSET :o', (i: number) => ({ b: 1, 2: 10, o: i * 10 }), (i: number) => ({ b: i, 2: 10, o: 20 })],
      ] as const) assert.deepEqual([loop(sql, page), loop(sql, row)], [[], [NPLUS1]], sql);
    });

    it('third review: a value that a "?" of the row takes is not one of the clause, though equal to it', () => {
      const loop = (sql: string, parameters: (i: number) => unknown[], engine = 'mysql') => run(five((i) => ({ sql: sql.replace('{i}', String(i * 10)), engine, parameters: parameters(i) })));
      const rows = five((i) => ({ sql: `SELECT a FROM t WHERE b = ? LIMIT 10 OFFSET ${i * 10}`, engine: 'mysql', parameters: [i * 10] }));
      assert.equal(new Set(run(rows).events.map((e) => e.rowKeyHash)).size, 5, 'one value, one "?"');
      assert.equal(new Set(loop('SELECT a FROM t WHERE b = ? AND c = ? LIMIT 10 OFFSET {i}', (i) => [10, i * 10]).events.map((e) => e.rowKeyHash)).size, 5);
      // mysql2's query() has put the values into the text: no "?" is left, and the pages stay pages (DI-6).
      assert.deepEqual(loop('SELECT a FROM t WHERE b = 1 LIMIT 10 OFFSET {i}', (i) => [1, 10, i * 10]).findings, []);
    });

    it('third review: words in a quoted name make no paging clause', () => {
      for (const name of ['"OFFSET ?"', '`LIMIT ?, ?`']) {
        const engine = name.startsWith('"') ? 'postgres' : 'mysql';
        const rows = five((i) => ({ sql: `SELECT a AS ${name} FROM t WHERE b = ?`, engine, parameters: [i] }));
        assert.deepEqual(run(rows).findings, [NPLUS1], name);
        assert.equal(pagingOf(normalizeForRecording(rows[0]!.sql, { dialect: engine as 'mysql' }).normalized.sql), undefined);
      }
      assert.equal(pagingOf('SELECT "a" FROM "t" LIMIT ? OFFSET ?'), 'offset');
    });

    it('the clause costs no more of the budget than before: the names once more, whatever their spellings', () => {
      const name = 'n'.repeat(Math.floor((262_144 - 2 * 3 - 2 - 4 - 32) / 2));
      const sql = 'SELECT a FROM t WHERE b = :b LIMIT :l OFFSET :of';
      assert.deepEqual([complete({ [name]: 1, l: 10, of: 20 }, sql), complete({ [`${name}n`]: 1, l: 10, of: 20 }, sql)], [true, false]);
    });
  });

  describe('H: each pass over text is paid for, once', () => {
    it('a string over 16 KB is cut and hashed: 32,768; one of up to 16 KB is hashed as it is: its length', () => {
      const digested = (left: number, value: unknown) => one([...leaving(left), value]).paramHash !== undefined;
      for (const [value, needed] of [['v'.repeat(16_385), 32_768], ['v'.repeat(100_000), 32_768], ['v'.repeat(16_384), 16_384], ['v'.repeat(8193), 8193], ['v', 1], [Buffer.alloc(16_385), 16_384], [Buffer.alloc(100_000), 16_384], [Buffer.alloc(16_384), 16_384], [Buffer.alloc(300), 300]] as const)
        for (const left of [needed - 1, needed]) assert.equal(digested(left, value), left === needed, `${typeof value}, ${value.length}: ${left} left`);
    });

    it('what is cut out of strings and what is hashed is never more than 262,144 together, and a few marks', () => {
      const { slice } = String.prototype;
      const { update } = Hmac.prototype;
      let cut = 0;
      let hashed = 0;
      // The name is that of the method replaced.
      String.prototype.slice = function (this: string, ...a: [number?, number?]) { const s = slice.apply(this, a); if (this.length > 16_384) cut += s.length; return s; };
      Hmac.prototype.update = function (this: Hmac, data: string | NodeJS.ArrayBufferView, ...rest: []) { hashed += typeof data === 'string' ? data.length : data.byteLength; return (update as (...a: unknown[]) => Hmac).call(this, data, ...rest); };
      let most = 0;
      try {
        for (const lengths of [Array(17).fill(40_000), Array(7).fill(16_385), [...Array(7).fill(20_000), 16_384, 16_384, 1], Array(16).fill(16_384), [...Array(8).fill(16_384), ...Array(9).fill(17_000)]] as number[][]) {
          cut = hashed = 0;
          hashParameters(lengths.map((n) => 'v'.repeat(n)));
          assert.ok(cut + hashed <= 262_144 + 300, `${cut} cut, ${hashed} hashed`);
          most = Math.max(most, cut + hashed);
        }
      } finally {
        String.prototype.slice = slice;
        Hmac.prototype.update = update;
      }
      assert.ok(most >= 262_144, 'the bound is reached');
    });

    it('a value is compared with a number in the clause for 32 and the length of the number, a BigInt too', () => {
      const at = (left: number, offset: unknown) => complete([...leaving(left), 10, offset], `${HEAD} LIMIT 10 OFFSET 123456789`, 'sqlite');
      // Compared: 34 and 41. The 10 is written out and hashed: 4, with 32 set aside. So is the last number, with 32 set aside. A text is only hashed: 9.
      for (const [offset, needed] of [[123_456_789n, 111], [123_456_789, 111], ['123456789', 107]] as const)
        for (let left = needed - 3; left <= needed + 1; left++) assert.equal(at(left, offset), left >= needed, `${typeof offset}, ${left} left`);
    });
  });

  describe('I: two different strings are never one', () => {
    const halves = ['\ud800', '\ud801', '\udc00', '\udfff', '\ufffd', '\ud800\udc00', '\udc00\ud800', 'a\ud800', '\ud800a'];

    it('halves of surrogate pairs are told apart as value, name, nested value, cut part and literal', () => {
      const places: Record<string, (s: string) => Exec> = {
        value: (s) => plain([s]),
        nested: (s) => plain([1, [[s]]]),
        name: (s) => plain({ [s]: 1 }),
        'in place of the list': (s) => plain(s),
        'first part of a long string': (s) => plain([`${s}${'x'.repeat(20_000)}`]),
        'last part of a long string': (s) => plain([`${'x'.repeat(20_000)}${s}`]),
        'literal in the statement': (s) => ({ sql: `SELECT a FROM t WHERE b = '${s}'`, engine: 'sqlite', parameters: [] }),
        'row outside a paging clause': (s) => ({ sql: `${HEAD} LIMIT ? OFFSET ?`, engine: 'sqlite', parameters: [s, 10, 20] }),
      };
      for (const [where, make] of Object.entries(places)) {
        const events = halves.map((s) => run([make(s)]).events[0]!);
        assert.equal(new Set(events.map((e) => e.paramHash)).size, halves.length, where);
        if (where.startsWith('row')) assert.equal(new Set(events.map((e) => e.rowKeyHash)).size, halves.length, where);
      }
    });

    it('findings follow: five of them are five sets, and five times one is one', () => {
      assert.deepEqual(run(halves.slice(0, 5).map((s) => plain([s]))).findings, [NPLUS1]);
      assert.deepEqual(run(five(() => plain(['\ud800']))).findings, [SAME]);
    });

    it('control: equal strings are equal however they were built, and text is not taken for bytes', () => {
      assert.equal(hashParameters(['ab€']), hashParameters([['a', 'b€'].join('')]));
      assert.notEqual(hashParameters(['ab']), hashParameters([Buffer.from('ab')]));
      assert.notEqual(hashParameters(['ab']), hashParameters([Buffer.from('ab', 'utf16le')]));
      assert.notEqual(hashParameters(['a', 'b']), hashParameters(['ab']));
    });
  });

  describe('J: a recording made by code of the application during another one (third review)', () => {
    it('leaves one entry for each statement, paid for once, and each execution counted in its own request', () => {
      for (const capture of ['full', 'restricted'] as const)
        for (const error of [undefined, { code: 'SQLITE_BUSY' }]) {
          // The nested recording is made at the first call of that code, the second and so on; 0: after the outer one.
          let calls = 0;
          const size = (at: number) => {
            const lens = lensOf({ capture });
            const [outer, inner] = [lens.beginRequest('GET', '/outer'), lens.beginRequest('GET', '/inner')];
            const base = { sql: HEAD, engine: 'sqlite', durationMs: 3, startedAt: clock++, source: 'test', error };
            calls = 0;
            const record = () => { if (++calls === at) lens.record({ ...base, parameters: { a: 1 }, context: inner }); };
            lens.record({ ...base, parameters: nativeCallback(record), context: outer });
            if (!at) lens.record({ ...base, parameters: { a: 1 }, context: inner });
            const events = lens.store.getEvents();
            assert.deepEqual([events.length, new Set(events.map((e) => e.info)).size, lens.store.fingerprintCount], [2, 1, 1]);
            assert.deepEqual([outer.queryCount, inner.queryCount, outer.dbTimeMs, inner.dbTimeMs], [1, 1, 3, 3]);
            const bytes = lens.store.retainedBytes;
            lens.store.clear();
            assert.deepEqual([lens.store.retainedBytes, lens.store.fingerprintCount], [0, 0], 'all is given back');
            lens.close();
            return bytes;
          };
          const after = size(0);
          const all = calls;
          assert.ok(all >= (error ? 1 : 2), `control: ${all} calls`);
          for (let at = 1; at <= all; at++) assert.equal(size(at), after, `${capture}, ${error ? 'failed' : 'successful'}, call ${at}`);
        }
    });

    it('each label of a failed execution is read once', () => {
      const lens = lensOf();
      const reads: Record<string, number> = { engine: 0, source: 0 };
      const input = { sql: HEAD, parameters: [], durationMs: 1, startedAt: clock++, context: null, error: { code: 'X' } };
      for (const key of ['engine', 'source']) Object.defineProperty(input, key, { enumerable: true, get: () => (reads[key]!++ < 1 ? 'first' : 7) });
      const e = lens.record(input as unknown as RawQueryInput);
      assert.deepEqual([e?.engine, e?.source], ['first', 'first']);
      lens.close();
    });
  });

  describe('K: the part of a very long negative BigInt that is read (third review)', () => {
    it('is that of its digits, as for a positive one', () => {
      const { update } = Hmac.prototype;
      const read = (value: bigint) => {
        const parts: string[] = [];
        Hmac.prototype.update = function (this: Hmac, data: string | NodeJS.ArrayBufferView, ...rest: []) { if (typeof data === 'string') parts.push(data); return (update as (...a: unknown[]) => Hmac).call(this, data, ...rest); };
        try { hashParameters([value]); } finally { Hmac.prototype.update = update; }
        return parts.join('|').replace(/-/g, '');
      };
      const big = (1n << 80_000n) + 0x1234n;
      assert.ok(read(big).includes('1234'));
      assert.equal(read(-big), read(big));
    });
  });
});

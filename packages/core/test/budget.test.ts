import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANALYSIS_BYTE_ESTIMATES,
  EventStore,
  PENDING_QUERIES_LIMITS,
  PendingQueries,
  RETAINED_BYTES_LIMITS,
  RETAINED_BYTE_ESTIMATES,
  SQLOrbit,
  defaultRetainedBytes,
  largestRecordBytes,
  pairingKey,
  type PendingSlot,
  type SQLOrbitOptions,
} from '@sqlorbit/core';
import { silentLogger } from './helpers';

/**
 * Production readiness milestone M2 (PRD-02, PRD-09): resource accounting for retained diagnostic data and a bound on
 * adapters' entries for queries in flight. Deterministic structural tests; the heap-level checks of the adapters' entries
 * are in the TypeORM and Knex packages. Synthetic SQL only.
 */
const lensOf = (options: SQLOrbitOptions = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
let clock = 1_700_000_000_000;
const base = () => ({ durationMs: 1, startedAt: clock++, engine: 'postgres', source: 'budget-test' });
/** A distinct SELECT of about `length` characters. */
const statement = (i: number, length = 60): string => {
  let sql = `SELECT c_${i} FROM t_budget WHERE id = $1`;
  for (let k = 0; sql.length < length; k++) sql += ` AND col_${k} = $${k + 2}`;
  return sql;
};

const E = RETAINED_BYTE_ESTIMATES;
/** The accounted bytes recomputed from what the store holds now: each event, each distinct fingerprint entry and each distinct request record once. */
function recomputed(lens: SQLOrbit): number {
  const events = lens.store.getEvents();
  const fingerprints = new Set(events.map((e) => e.info));
  const requests = new Set([...events.flatMap((e) => (e.request ? [e.request] : [])), ...lens.store.getRequests()]);
  let bytes = events.length * E.event;
  for (const f of fingerprints) bytes += E.fingerprint + E.perChar * (f.fingerprint.length + f.sql.length);
  for (const r of requests) bytes += E.request + E.perChar * (r.id.length + r.method.length + r.path.length + (r.route?.length ?? 0));
  return bytes;
}

describe('M2: maxRetainedBytes and maxPendingQueries are validated', () => {
  const invalid: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 1.5, null, '33554432', true, {}];
  it('maxRetainedBytes: NaN, ±Infinity, negative, zero, fractional, out of range and non-number values throw', () => {
    for (const value of [...invalid, RETAINED_BYTES_LIMITS.min - 1, RETAINED_BYTES_LIMITS.max + 1, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => lensOf({ maxRetainedBytes: value as number }), { name: 'SQLOrbitConfigError' }, `maxRetainedBytes ${String(value)}`);
    }
  });
  it('maxPendingQueries: the same values, and 0 or more than 1 000 000, throw', () => {
    for (const value of [...invalid, PENDING_QUERIES_LIMITS.max + 1]) {
      assert.throws(() => lensOf({ maxPendingQueries: value as number }), { name: 'SQLOrbitConfigError' }, `maxPendingQueries ${String(value)}`);
    }
  });
  it('they are validated whether or not the instance is enabled', () => {
    assert.throws(() => new SQLOrbit({ enabled: false, maxRetainedBytes: Number.NaN }, silentLogger, { NODE_ENV: 'test' }), { name: 'SQLOrbitConfigError' });
    assert.throws(() => new SQLOrbit({ maxPendingQueries: Number.POSITIVE_INFINITY }, silentLogger, { NODE_ENV: 'production' }), { name: 'SQLOrbitConfigError' });
  });
  it('accepts the boundaries; defaults are 32 MiB (or 1 KiB per allowed entry) and 10 000', () => {
    assert.equal(lensOf({ maxRetainedBytes: RETAINED_BYTES_LIMITS.min }).options.maxRetainedBytes, 1_048_576);
    assert.equal(lensOf({ maxRetainedBytes: RETAINED_BYTES_LIMITS.max }).options.maxRetainedBytes, 68_719_476_736);
    assert.equal(lensOf({ maxPendingQueries: 1 }).options.maxPendingQueries, 1);
    assert.equal(lensOf({ maxPendingQueries: 1_000_000 }).options.maxPendingQueries, 1_000_000);
    const defaults = lensOf();
    assert.equal(defaults.options.maxRetainedBytes, 33_554_432);
    assert.equal(defaults.options.maxPendingQueries, 10_000);
    assert.equal(defaults.store.maxRetainedBytes, 33_554_432);
    assert.equal(defaults.pending.max, 10_000);
    // Raising the entry limits raises the default with them.
    assert.equal(lensOf({ maxEvents: 160_000 }).options.maxRetainedBytes, defaultRetainedBytes(160_000, 2000));
    assert.equal(defaultRetainedBytes(160_000, 2000), 1024 * 162_000);
    assert.equal(lensOf({ maxEvents: 1_000_000, maxRequests: 1_000_000 }).options.maxRetainedBytes, 2_048_000_000);
  });
  it('refuses a budget smaller than one query with SQL of maxQueryLength characters can need', () => {
    const need = largestRecordBytes(1_000_000);
    assert.ok(need > RETAINED_BYTES_LIMITS.min);
    assert.throws(() => lensOf({ maxQueryLength: 1_000_000, maxRetainedBytes: need - 1 }), /maxRetainedBytes \(\d+\) is smaller than what one query/);
    assert.equal(lensOf({ maxQueryLength: 1_000_000, maxRetainedBytes: need }).options.maxRetainedBytes, need);
    // The default with maxQueryLength at its maximum is large enough.
    assert.ok(lensOf({ maxQueryLength: 1_000_000 }).options.maxRetainedBytes >= need);
  });
});

describe('M2: accounting of retained data', () => {
  it('counts a shared fingerprint and a shared request once, and matches a recomputation', () => {
    const lens = lensOf();
    const ctx = lens.beginRequest('GET', '/users/1');
    for (let i = 0; i < 100; i++) lens.record({ ...base(), sql: 'SELECT name FROM users WHERE id = $1', parameters: [i], context: ctx });
    assert.equal(lens.store.fingerprintCount, 1);
    const info = lens.store.getEvents()[0]!.info;
    const fingerprint = E.fingerprint + E.perChar * (info.fingerprint.length + info.sql.length);
    const request = E.request + E.perChar * (ctx.id.length + ctx.method.length + ctx.path.length);
    assert.equal(lens.store.retainedBytes, 100 * E.event + fingerprint + request);
    // Finishing it adds the route to the same record, accounted once, at its final size.
    lens.endRequest(ctx, 200, '/users/:id');
    assert.equal(lens.store.retainedBytes, 100 * E.event + fingerprint + request + E.perChar * '/users/:id'.length);
    assert.equal(lens.store.retainedBytes, recomputed(lens));
  });

  it('stays exact through count evictions, budget evictions, request eviction, reset and new data', () => {
    // 300 events, half of them distinct statements of about 3 900 characters (about 8 KB accounted each): over 1 MiB before maxEvents is reached.
    const lens = lensOf({ maxEvents: 300, maxRequests: 40, maxQueryLength: 4000, maxRetainedBytes: RETAINED_BYTES_LIMITS.min });
    for (let r = 0; r < 120; r++) {
      const ctx = lens.beginRequest('GET', `/r/${r}`);
      for (let i = 0; i < 12; i++) lens.record({ ...base(), sql: i % 2 === 0 ? statement(r * 100 + i, 3900) : 'SELECT 1', parameters: [i], context: ctx });
      if (r % 5 !== 0) lens.endRequest(ctx, 200, '/r/:id');
      assert.equal(lens.store.retainedBytes, recomputed(lens), `after request ${r}`);
      assert.ok(lens.store.retainedBytes <= lens.store.maxRetainedBytes);
    }
    const c = lens.store.counters;
    assert.ok(c.evicted > 0 && c.evictedForBudget > 0 && c.evictedForBudget <= c.evicted, JSON.stringify(c));
    assert.equal(c.captured, lens.store.eventCount + c.evicted);
    assert.ok(c.requestsEvicted > 0, JSON.stringify(c));
    assert.equal(c.requests, lens.store.requestCount + c.requestsEvicted);
    // An open request survives reset (M1 semantics) and is accounted again for new events.
    const open = lens.beginRequest('POST', '/open');
    lens.record({ ...base(), sql: 'SELECT 2', context: open });
    lens.reset();
    assert.deepEqual([lens.store.retainedBytes, lens.store.eventCount, lens.store.requestCount, lens.store.fingerprintCount], [0, 0, 0, 0]);
    assert.equal(Object.values(lens.store.counters).every((v) => v === 0), true);
    lens.record({ ...base(), sql: 'SELECT 3', context: open });
    lens.endRequest(open, 201, '/open');
    assert.equal(lens.store.retainedBytes, recomputed(lens));
    assert.equal(lens.store.requestCount, 1);
  });

  it('returns to the baseline once the data is gone: only the newest events remain accounted', () => {
    const lens = lensOf({ maxEvents: 10 });
    for (let i = 0; i < 1000; i++) lens.record({ ...base(), sql: statement(i, 200), parameters: [i] });
    assert.equal(lens.store.eventCount, 10);
    assert.equal(lens.store.fingerprintCount, 10);
    assert.equal(lens.store.retainedBytes, recomputed(lens));
    lens.reset();
    assert.equal(lens.store.retainedBytes, 0);
  });

  it('a default configuration retains what it did before M2: 5 000 distinct statements at maxQueryLength 2 000, nothing evicted for the budget', () => {
    const lens = lensOf();
    for (let i = 0; i < 5000; i++) lens.record({ ...base(), sql: statement(i, 2100), parameters: [i] });
    assert.equal(lens.store.eventCount, 5000);
    assert.equal(lens.store.fingerprintCount, 5000);
    assert.equal(lens.store.counters.evictedForBudget, 0);
    assert.ok(lens.store.retainedBytes < lens.store.maxRetainedBytes, `${lens.store.retainedBytes}`);
    assert.equal(lens.store.retainedBytes, recomputed(lens));
  });
});

describe('M2: the byte budget bounds retained data', () => {
  it('long distinct statements: accounted bytes never exceed the budget, the newest are kept, every eviction is counted', () => {
    const budget = RETAINED_BYTES_LIMITS.min;
    const lens = lensOf({ maxEvents: 100_000, maxQueryLength: 4000, maxRetainedBytes: budget });
    let newest = 0;
    for (let i = 0; i < 2000; i++) {
      const event = lens.record({ ...base(), sql: statement(i, 4000), parameters: [i] });
      assert.ok(event, `query ${i} is retained`);
      newest = event.id;
      assert.ok(lens.store.retainedBytes <= budget, `query ${i}: ${lens.store.retainedBytes} > ${budget}`);
    }
    const events = lens.store.getEvents();
    assert.equal(events[events.length - 1]!.id, newest);
    // Oldest first: what is retained is a contiguous run of the newest.
    assert.deepEqual(events.map((e) => e.id), events.map((_, i) => newest - events.length + 1 + i));
    const c = lens.store.counters;
    assert.equal(c.captured, 2000);
    assert.equal(c.evicted, 2000 - events.length);
    assert.equal(c.evictedForBudget, c.evicted, 'maxEvents is not reached: every eviction is for the budget');
    assert.equal(lens.store.fingerprintCount, events.length, 'fingerprints of evicted events are released');
    assert.equal(lens.store.retainedBytes, recomputed(lens));
  });

  it('repeated fingerprints cost an event each: many more of them fit than of distinct long ones', () => {
    const lens = lensOf({ maxEvents: 1_000_000, maxRetainedBytes: RETAINED_BYTES_LIMITS.min });
    for (let i = 0; i < 5000; i++) lens.record({ ...base(), sql: 'SELECT id FROM t WHERE id = $1', parameters: [i] });
    const fits = Math.floor((RETAINED_BYTES_LIMITS.min - (lens.store.retainedBytes - lens.store.eventCount * E.event)) / E.event);
    assert.equal(lens.store.eventCount, Math.min(5000, fits));
    assert.equal(lens.store.fingerprintCount, 1);
  });

  it('request records without events are evicted for the budget too, oldest first, and counted', () => {
    const lens = lensOf({ maxRequests: 1_000_000, maxRetainedBytes: RETAINED_BYTES_LIMITS.min });
    for (let r = 0; r < 5000; r++) lens.endRequest(lens.beginRequest('GET', `/r/${r}`), 200, `/route/${'x'.repeat(200)}/${r}`);
    const c = lens.store.counters;
    assert.ok(c.requestsEvictedForBudget > 0);
    assert.equal(c.requestsEvicted, c.requestsEvictedForBudget);
    assert.equal(c.requests, 5000);
    assert.equal(lens.store.requestCount + c.requestsEvicted, 5000);
    assert.ok(lens.store.retainedBytes <= RETAINED_BYTES_LIMITS.min);
    const kept = lens.store.getRequests();
    assert.equal(kept[kept.length - 1]!.route?.endsWith('/4999'), true, 'the newest request is kept');
    assert.equal(lens.store.retainedBytes, recomputed(lens));
  });

  it('a record that cannot fit at all is not retained, and is counted as oversized (EventStore used directly)', () => {
    const store = new EventStore(10, 10, 2000);
    const small = store.intern('f1', 'SELECT 1', false, 'SELECT');
    assert.ok(store.addEvent({ startedAt: 1, durationMs: 1, info: small, engine: 'postgres', source: 't', success: true, slow: false, paramCount: 0 }));
    const before = store.retainedBytes;
    const big = store.intern('f2', 'x'.repeat(1000), false, 'SELECT');
    assert.equal(store.addEvent({ startedAt: 2, durationMs: 1, info: big, engine: 'postgres', source: 't', success: true, slow: false, paramCount: 0 }), undefined);
    assert.deepEqual([store.counters.oversized, store.eventCount, store.fingerprintCount, store.retainedBytes], [1, 1, 1, before]);
  });

  it('EventStore rejects an invalid budget', () => {
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => new EventStore(1, 1, value), RangeError);
  });
});

describe('M2: incomplete coverage stays visible', () => {
  it("a request's executed count is kept while its evicted executions are gone; the counters say why", () => {
    const lens = lensOf({ maxEvents: 100_000, maxQueryLength: 4000, maxRetainedBytes: RETAINED_BYTES_LIMITS.min });
    const ctx = lens.beginRequest('GET', '/report');
    for (let i = 0; i < 400; i++) lens.record({ ...base(), sql: statement(i, 4000), parameters: [i], context: ctx });
    lens.endRequest(ctx, 200, '/report');
    const details = lens.request(ctx.id)!;
    assert.equal(details.request.queryCount, 400);
    assert.ok(details.queries.length < 400 && details.queries.length === lens.store.eventCount);
    const snap = lens.snapshot();
    assert.equal(snap.summary.totalQueries, lens.store.eventCount, 'summaries cover what is retained, as before');
    assert.equal(snap.counters.evictedForBudget, 400 - lens.store.eventCount);
    assert.equal(snap.resources.retainedBytes, lens.store.retainedBytes);
  });

  it('an N+1 pattern whose executions were evicted is not reported from fewer executions than the threshold', () => {
    const lens = lensOf({ maxEvents: 3 });
    const ctx = lens.beginRequest('GET', '/posts');
    for (let i = 0; i < 6; i++) lens.record({ ...base(), sql: 'SELECT * FROM comments WHERE post_id = $1', parameters: [i], context: ctx });
    lens.endRequest(ctx, 200, '/posts');
    assert.equal(lens.snapshot().summary.possibleNPlusOne, 0);
    const full = lensOf();
    const ctx2 = full.beginRequest('GET', '/posts');
    for (let i = 0; i < 6; i++) full.record({ ...base(), sql: 'SELECT * FROM comments WHERE post_id = $1', parameters: [i], context: ctx2 });
    full.endRequest(ctx2, 200, '/posts');
    assert.equal(full.snapshot().summary.possibleNPlusOne, 1, 'control: reported when all executions are retained');
  });
});

describe('M2: a recording that fails after interning leaves nothing behind', () => {
  it('no fingerprint entry without an event, nothing accounted (600 entries before M2)', () => {
    // The failure after interning is put into SQLOrbit's own copy of an ignore pattern: a configuration cannot cause one (custom matchers are refused).
    const lens = lensOf({ capture: 'restricted', nPlusOne: { ignore: [/x/] } });
    const failing = Object.assign(lens.options.nPlusOne.ignore[0] as RegExp, { test: (): boolean => assert.fail('synthetic pattern failure') });
    for (let i = 0; i < 600; i++) lens.record({ ...base(), sql: `SELECT c FROM t_${i} WHERE a = $1 LIMIT $2 OFFSET $3`, parameters: [1, 2, 3] });
    assert.deepEqual([lens.store.eventCount, lens.store.fingerprintCount, lens.store.retainedBytes, lens.store.counters.internalErrors], [0, 0, 0, 600]);
    // Recording goes on normally.
    failing.test = () => false;
    lens.record({ ...base(), sql: 'SELECT c FROM t_0 WHERE a = $1 LIMIT $2 OFFSET $3', parameters: [1, 2, 3] });
    assert.deepEqual([lens.store.eventCount, lens.store.fingerprintCount], [1, 1]);
    assert.equal(lens.store.retainedBytes, recomputed(lens));
  });

  it('parameters that cannot be read cost their digest, not the event: every statement is recorded and accounted (none was before)', () => {
    const lens = lensOf();
    const fail = { enumerable: true, get: () => assert.fail('synthetic getter failure') };
    const array = () => Object.defineProperties([1, 2, 3], { 0: fail, 1: fail, 2: fail });
    const object = () => Object.defineProperties({}, { a: fail, l: fail, o: fail });
    for (let i = 0; i < 300; i++) {
      lens.record({ ...base(), sql: `SELECT c FROM t_o_${i} WHERE a = $1 LIMIT $2 OFFSET $3`, parameters: array() });
      lens.record({ ...base(), engine: 'mysql', sql: `SELECT c FROM t_p_${i} WHERE a = :a LIMIT :l OFFSET :o`, parameters: object() });
    }
    assert.deepEqual([lens.store.eventCount, lens.store.fingerprintCount, lens.store.counters.internalErrors], [600, 600, 0]);
    assert.ok(lens.store.getEvents().every((e) => e.paramCount === 3 && e.paramHash === undefined && e.rowKeyHash === undefined && e.paramsIncomplete === true));
    // Recording goes on normally.
    assert.equal(typeof lens.record({ ...base(), sql: 'SELECT c FROM t_o_0 WHERE a = $1 LIMIT $2 OFFSET $3', parameters: [1, 2, 3] })?.paramHash, 'string');
    assert.deepEqual([lens.store.eventCount, lens.store.fingerprintCount], [601, 600]);
    assert.equal(lens.store.retainedBytes, recomputed(lens));
  });
});

describe('M2: PendingQueries', () => {
  const slot = (owner: object, log: string[], name: string): PendingSlot => ({ owner, startedAt: Date.now(), release: () => void log.push(name) });

  it('bounds the entries of all owners together, releases the oldest first and counts each release', () => {
    let evicted = 0;
    const pending = new PendingQueries(3, () => void evicted++);
    const log: string[] = [];
    const a = {};
    const b = {};
    const slots = ['a1', 'b1', 'a2', 'b2', 'a3'].map((name) => slot(name.startsWith('a') ? a : b, log, name));
    for (const s of slots) pending.admit(s);
    assert.deepEqual([pending.size, evicted, log], [3, 2, ['a1', 'b1']]);
    pending.done(slots[2]!);
    assert.equal(pending.size, 2);
    pending.forget(b);
    assert.equal(pending.size, 1);
    pending.clear();
    assert.deepEqual([pending.size, log], [0, ['a1', 'b1', 'a3']]);
    assert.equal(evicted, 2, 'clear() is not an eviction');
  });

  it("an owner's release that throws breaks neither admit() nor clear()", () => {
    const pending = new PendingQueries(1, () => undefined);
    const bad: PendingSlot = { owner: {}, startedAt: Date.now(), release: () => assert.fail('synthetic release failure') };
    pending.admit(bad);
    assert.doesNotThrow(() => pending.admit(slot({}, [], 'next')));
    pending.admit(bad);
    assert.doesNotThrow(() => pending.clear());
  });

  it('SQLOrbit: evictions count in pendingEvicted, reset zeroes the counter but keeps entries of queries still running, close releases them', () => {
    const lens = lensOf({ maxPendingQueries: 2 });
    const log: string[] = [];
    for (const name of ['q1', 'q2', 'q3']) lens.pending.admit(slot(lens, log, name));
    assert.deepEqual([lens.pending.size, lens.store.counters.pendingEvicted, lens.resources().pendingQueries], [2, 1, 2]);
    lens.reset();
    assert.deepEqual([lens.pending.size, lens.store.counters.pendingEvicted], [2, 0]);
    lens.close();
    assert.deepEqual([lens.pending.size, log], [0, ['q1', 'q2', 'q3']]);
  });
});

describe('M2: pairingKey', () => {
  it('equal for equal texts, different otherwise, also for texts that differ only in unpaired surrogates; a number, holding no text', () => {
    assert.equal(pairingKey('SELECT 1'), pairingKey(['SELECT', '1'].join(' ')));
    assert.notEqual(pairingKey('SELECT 1'), pairingKey('SELECT 2'));
    assert.notEqual(pairingKey('SELECT \ud800'), pairingKey('SELECT \ud801'));
    assert.notEqual(pairingKey(''), pairingKey(' '));
    const key = pairingKey("SELECT * FROM t WHERE secret = 'ZQpairingcanary'");
    assert.ok(Number.isSafeInteger(key) && key >= 0);
  });

  it('no two of 200 000 distinct statements share a key', () => {
    const keys = new Set<number>();
    for (let i = 0; i < 200_000; i++) keys.add(pairingKey(`SELECT * FROM t WHERE id = ${i}`));
    assert.equal(keys.size, 200_000);
  });
});

describe('M2: resource accounting is readable without the dashboard and holds only numbers', () => {
  it('resources() and the snapshot report the same figures; no SQL text, path or value appears in them', () => {
    const lens = lensOf({ maxPendingQueries: 50 });
    const ctx = lens.beginRequest('GET', '/accounts?token=ZQresourcecanary');
    lens.record({ ...base(), sql: "SELECT * FROM accounts WHERE note = 'ZQresourcecanary'", context: ctx });
    lens.endRequest(ctx, 200, '/accounts');
    const r = lens.resources();
    // M3 added collection, exceptionalCapture, maxAnalysisBytes and maxPendingAgeMs (numbers and fixed labels; checked in overload.test.ts);
    // M4 added coverage (fixed labels; checked in profile.test.ts).
    assert.deepEqual(Object.keys(r).sort(), ['analysisCacheBytes', 'collection', 'counters', 'coverage', 'exceptionalCapture', 'maxAnalysisBytes', 'maxPendingAgeMs', 'maxPendingQueries', 'maxRetainedBytes', 'pendingQueries', 'retainedBytes', 'retainedEvents', 'retainedFingerprints', 'retainedRequests']);
    assert.equal(Object.values(r.counters).every((v) => Number.isSafeInteger(v) && v >= 0), true);
    assert.equal(Object.values(r).every((v) => typeof v === 'number' || typeof v === 'object'), true);
    assert.ok(!JSON.stringify(r).includes('ZQ'));
    const snap = lens.snapshot();
    assert.deepEqual(snap.resources, { retainedBytes: r.retainedBytes, maxRetainedBytes: r.maxRetainedBytes, pendingQueries: 0, maxPendingQueries: 50 });
    assert.equal(snap.config.maxRetainedBytes, r.maxRetainedBytes);
    assert.equal(snap.config.maxPendingQueries, 50);
    assert.ok(!JSON.stringify({ resources: snap.resources, counters: snap.counters, config: snap.config }).includes('ZQ'));
    // A copy: changing it changes nothing.
    r.counters.captured = 99;
    assert.equal(lens.store.counters.captured, 1);
  });
});

describe('M2: the cached analysis has a budget of its own', () => {
  it('at defaults it is kept and accounted; within the budget, the next snapshot reuses it', () => {
    const lens = lensOf();
    const ctx = lens.beginRequest('GET', '/a');
    for (let i = 0; i < 300; i++) lens.record({ ...base(), sql: statement(i % 30, 80), parameters: [i], context: ctx });
    lens.endRequest(ctx, 200, '/a');
    assert.equal(lens.resources().analysisCacheBytes, 0, 'nothing is cached before a snapshot');
    lens.snapshot();
    const A = ANALYSIS_BYTE_ESTIMATES;
    assert.equal(lens.resources().analysisCacheBytes, 30 * A.fingerprint + 300 * A.event + 1 * A.request);
    lens.snapshot();
    assert.equal(lens.store.counters.analysisNotCached, 0);
    lens.reset();
    assert.equal(lens.resources().analysisCacheBytes, 0, 'reset releases it (M1, PRD-17)');
  });

  it('an analysis over its budget is not built whole (M3): the newest part that fits is analyzed, labelled partial, counted and cached', () => {
    // Up to M2 this analysis was built whole and not cached (analysisNotCached). Since M3 the build itself is bounded by maxAnalysisBytes
    // (default: maxRetainedBytes), and a build estimate is never below the cache estimate, so what is built also fits the cache.
    const lens = lensOf({ maxEvents: 1_000_000, maxRetainedBytes: RETAINED_BYTES_LIMITS.min });
    for (let i = 0; i < 2000; i++) lens.record({ ...base(), sql: statement(i, 40), parameters: [i] });
    const fps = lens.store.fingerprintCount;
    assert.ok(ANALYSIS_BYTE_ESTIMATES.fingerprint * fps > RETAINED_BYTES_LIMITS.min, `${fps} fingerprints`);
    const first = lens.snapshot();
    assert.equal(first.analysis.complete, false);
    assert.equal(first.analysis.retainedEvents, lens.store.eventCount);
    assert.ok(first.analysis.analyzedEvents > 0 && first.analysis.analyzedEvents < lens.store.eventCount);
    assert.equal(first.summary.totalQueries, first.analysis.analyzedEvents, 'the summary describes the analyzed window');
    assert.ok(first.analysis.estimatedBuildBytes > first.analysis.maxAnalysisBytes);
    assert.deepEqual([lens.store.counters.analysisPartial, lens.store.counters.analysisNotCached], [1, 0]);
    assert.ok(lens.resources().analysisCacheBytes > 0 && lens.resources().analysisCacheBytes <= RETAINED_BYTES_LIMITS.min);
    const second = lens.snapshot();
    assert.equal(lens.store.counters.analysisPartial, 1, 'reused from the cache, not built again');
    assert.deepEqual(second.summary, first.summary);
    const newest = lens.store.getEvents().at(-1)!.info.fingerprint;
    assert.equal(lens.fingerprint(newest)?.stats.count, 1);
    lens.reset();
    assert.equal(lens.store.counters.analysisPartial, 0);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getHeapSnapshot } from 'node:v8';
import {
  EXCEPTIONAL_CAPTURE_LIMITS,
  OVERLOAD_LIMITS,
  PENDING_AGE_LIMITS,
  PendingQueries,
  SQLOrbit,
  SQLOrbitConfigError,
  type OverloadSample,
  type PendingSlot,
  type SQLOrbitOptions,
} from '@sqlorbit/core';
import { silentLogger } from './helpers';
// Implementation helpers, not exported from the package since M4: imported from the sources.
import { OVERLOAD_POLICY, OverloadGuard, TokenBucket } from '../src/overload';
import { ANALYSIS_BUILD_BYTE_ESTIMATES, analysisBuildBytes } from '../src/analysis/analyzer';

/**
 * Production readiness milestone M3 (PRD-03, PRD-04): early sampling, the budget of slow and failed queries kept from
 * sampled-out requests, overload suspension and recovery, the age limit of adapters' entries for queries in flight, and
 * bounded analysis builds. Deterministic: clocks and overload samples are supplied by the tests. Synthetic SQL only.
 */
const lensOf = (options: SQLOrbitOptions = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
const T0 = 1_700_000_000_000;

/** An SQL value that counts how often it is read as text: a query that is not admitted must not be read at all. */
function countingSql(text: string): { sql: string; reads: () => number } {
  let reads = 0;
  const sql = { toString: () => (reads++, text) } as unknown as string;
  return { sql, reads: () => reads };
}

const quiet: OverloadSample = { eventLoopDelayMs: 0, heapUsedRatio: 0, queriesPerSecond: 0 };
const loopHigh: OverloadSample = { eventLoopDelayMs: 5000, heapUsedRatio: 0, queriesPerSecond: 0 };
const thresholds = { eventLoopDelayMs: 1000, heapUsedRatio: 0.9, queriesPerSecond: 20_000 };

describe('M3: option validation', () => {
  const invalidNumbers: unknown[] = [NaN, Infinity, -Infinity, -1, 0, 1.5, 'x', '100', null, {}, [], true, 10n];
  const cases: Array<[string, (v: unknown) => SQLOrbitOptions, number, number]> = [
    ['maxPendingAgeMs', (v) => ({ maxPendingAgeMs: v as number }), PENDING_AGE_LIMITS.min, PENDING_AGE_LIMITS.max],
    ['maxAnalysisBytes', (v) => ({ maxAnalysisBytes: v as number }), 1_048_576, 68_719_476_736],
    ['exceptionalCapture.perSecond', (v) => ({ exceptionalCapture: { perSecond: v as number } }), 1, EXCEPTIONAL_CAPTURE_LIMITS.perSecond.max],
    ['exceptionalCapture.burst', (v) => ({ exceptionalCapture: { burst: v as number } }), 1, EXCEPTIONAL_CAPTURE_LIMITS.burst.max],
    ['overload.eventLoopDelayMs', (v) => ({ overload: { eventLoopDelayMs: v as number } }), OVERLOAD_LIMITS.eventLoopDelayMs.min, OVERLOAD_LIMITS.eventLoopDelayMs.max],
    ['overload.queriesPerSecond', (v) => ({ overload: { queriesPerSecond: v as number } }), OVERLOAD_LIMITS.queriesPerSecond.min, OVERLOAD_LIMITS.queriesPerSecond.max],
  ];

  for (const [name, make, min, max] of cases) {
    it(`${name}: accepts ${min} and ${max}; rejects NaN, ±Infinity, out of range, fractions and non-numbers`, () => {
      assert.doesNotThrow(() => lensOf(make(min)).close());
      assert.doesNotThrow(() => lensOf(make(max)).close());
      for (const v of [...invalidNumbers, min - 1, max + 1, Number.MAX_SAFE_INTEGER * 4]) {
        if (v === 0 && min === 0) continue;
        assert.throws(() => lensOf(make(v)), SQLOrbitConfigError, `${name} = ${String(v)}`);
      }
    });
  }

  it('overload.heapUsedRatio: a finite number in [0.1, 0.99]; fractions are its point', () => {
    for (const v of [0.1, 0.5, 0.99]) assert.equal(lensOf({ overload: { heapUsedRatio: v } }).options.overload.heapUsedRatio, v);
    for (const v of [NaN, Infinity, -Infinity, 0, 0.09, 1, 2, '0.5', null]) assert.throws(() => lensOf({ overload: { heapUsedRatio: v as number } }), SQLOrbitConfigError);
  });

  it('booleans: overload.enabled and alwaysCaptureSlowAndFailed take true or false only', () => {
    for (const v of [1, 0, 'true', null, {}]) {
      assert.throws(() => lensOf({ overload: { enabled: v as boolean } }), SQLOrbitConfigError);
      assert.throws(() => lensOf({ alwaysCaptureSlowAndFailed: v as boolean }), SQLOrbitConfigError);
    }
    assert.equal(lensOf({ alwaysCaptureSlowAndFailed: false }).options.alwaysCaptureSlowAndFailed, false);
  });

  it('exceptionalCapture and overload must be objects; inherited keys are ignored; a message never carries the value', () => {
    for (const v of [null, 1, 'x', [], true]) {
      assert.throws(() => lensOf({ exceptionalCapture: v as object }), SQLOrbitConfigError);
      assert.throws(() => lensOf({ overload: v as object }), SQLOrbitConfigError);
    }
    const inherited = Object.create({ perSecond: NaN, burst: -1 }) as object;
    assert.deepEqual(lensOf({ exceptionalCapture: inherited }).options.exceptionalCapture, { perSecond: 100, burst: 200 });
    const marker = 'ZQm3optionmarker';
    try {
      lensOf({ maxPendingAgeMs: marker as unknown as number });
      assert.fail('expected a configuration error');
    } catch (err) {
      assert.ok(err instanceof SQLOrbitConfigError);
      assert.equal(err.message.includes(marker), false);
    }
  });

  it('defaults: age 15 min, analysis budget = maxRetainedBytes, 100/s with a burst of 200, overload off (M4) at 1 s, 0.9, 20 000/s', () => {
    const o = lensOf().options;
    assert.equal(o.maxPendingAgeMs, 900_000);
    assert.equal(o.maxAnalysisBytes, o.maxRetainedBytes);
    assert.deepEqual(o.exceptionalCapture, { perSecond: 100, burst: 200 });
    // M4 decision: overload protection is off by default for development use, on with profile "production" (profile.test.ts).
    assert.deepEqual(o.overload, { enabled: false, eventLoopDelayMs: 1000, heapUsedRatio: 0.9, queriesPerSecond: 20_000 });
    assert.equal(lensOf({ maxRetainedBytes: 2 * 1_048_576 }).options.maxAnalysisBytes, 2 * 1_048_576, 'follows a configured maxRetainedBytes');
  });

  it('at the default limits a whole analysis always fits its default budget (every event distinct, every request kept)', () => {
    const o = lensOf().options;
    assert.ok(analysisBuildBytes(o.maxEvents, o.maxEvents, o.maxRequests) <= o.maxAnalysisBytes);
  });
});

describe('M3: TokenBucket', () => {
  it('starts full, refills continuously at perSecond, never above burst', () => {
    const b = new TokenBucket(10, 5, T0);
    for (let i = 0; i < 5; i++) assert.equal(b.take(T0), true);
    assert.equal(b.take(T0), false);
    assert.equal(b.take(T0 + 99), false, '0.99 token after 99 ms');
    assert.equal(b.take(T0 + 100), true, 'one token after 100 ms');
    assert.equal(b.available(T0 + 100_000), 5, 'capped at burst');
  });

  it('a clock that moves backwards, or NaN, adds nothing', () => {
    const b = new TokenBucket(1000, 1, T0);
    assert.equal(b.take(T0), true);
    assert.equal(b.take(T0 - 60_000), false);
    assert.equal(b.take(NaN), false);
    assert.equal(b.take(T0 - 60_000 + 1), true, 'refill restarts from the earlier time');
  });

  it('refill() fills it again', () => {
    const b = new TokenBucket(1, 3, T0);
    while (b.take(T0));
    b.refill(T0);
    assert.equal(b.available(T0), 3);
  });
});

describe('M3: slow and failed queries kept from sampled-out requests are budgeted', () => {
  it('a failure storm: the burst is kept, the rest skipped unread and counted, then perSecond more each second', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const lens = lensOf({ sampleRate: 0, exceptionalCapture: { perSecond: 10, burst: 20 }, overload: { enabled: false } });
    const request = lens.beginRequest('GET', '/storm');
    const skippedReads: Array<() => number> = [];
    lens.context.run(request, () => {
      for (let i = 0; i < 100; i++) {
        const q = countingSql(`SELECT ${i % 3} FROM t_storm`);
        if (i >= 20) skippedReads.push(q.reads);
        lens.record({ sql: q.sql, durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3', error: new Error('synthetic failure') });
      }
    });
    const c = lens.store.counters;
    assert.deepEqual([lens.store.eventCount, c.exceptionalAdmitted, c.exceptionalSkipped], [20, 20, 80]);
    assert.ok(skippedReads.every((reads) => reads() === 0), 'a skipped query is decided before its SQL is read');
    assert.equal(request.uncaptured, 80, 'its request is marked incomplete');
    t.mock.timers.tick(1000);
    lens.context.run(request, () => {
      for (let i = 0; i < 50; i++) lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3', error: new Error('synthetic') });
    });
    assert.deepEqual([c.exceptionalAdmitted, c.exceptionalSkipped], [30, 120]);
    lens.close();
  });

  it('a slow storm is budgeted the same way; queries of sampled requests are never budgeted', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const lens = lensOf({ sampleRate: 0, slowQueryThresholdMs: 100, exceptionalCapture: { perSecond: 1, burst: 5 }, overload: { enabled: false } });
    for (let i = 0; i < 50; i++) lens.record({ sql: 'SELECT pg_sleep(1)', durationMs: 500, startedAt: Date.now(), engine: 'postgres', source: 'm3' });
    assert.deepEqual([lens.store.eventCount, lens.store.counters.exceptionalSkipped], [5, 45]);

    const sampled = lensOf({ sampleRate: 1, slowQueryThresholdMs: 100, exceptionalCapture: { perSecond: 1, burst: 1 }, overload: { enabled: false } });
    for (let i = 0; i < 50; i++) sampled.record({ sql: 'SELECT 1', durationMs: 500, startedAt: Date.now(), engine: 'postgres', source: 'm3', error: i % 2 ? new Error('x') : undefined });
    assert.deepEqual([sampled.store.eventCount, sampled.store.counters.exceptionalAdmitted, sampled.store.counters.exceptionalSkipped], [50, 0, 0]);
    lens.close();
    sampled.close();
  });

  it('fast successful queries of sampled-out requests stay sampled out, never budgeted; alwaysCaptureSlowAndFailed off keeps none', () => {
    const lens = lensOf({ sampleRate: 0, overload: { enabled: false } });
    const q = countingSql('SELECT 1');
    lens.record({ sql: q.sql, durationMs: 1, startedAt: T0, engine: 'postgres', source: 'm3' });
    assert.deepEqual([lens.store.counters.sampledOut, lens.store.counters.exceptionalAdmitted, q.reads()], [1, 0, 0]);
    const off = lensOf({ sampleRate: 0, alwaysCaptureSlowAndFailed: false, overload: { enabled: false } });
    off.record({ sql: 'SELECT 1', durationMs: 1e6, startedAt: T0, engine: 'postgres', source: 'm3', error: new Error('x') });
    assert.deepEqual([off.store.eventCount, off.store.counters.sampledOut], [0, 1]);
    lens.close();
    off.close();
  });

  it('reset() zeroes the counters and refills the budget', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const lens = lensOf({ sampleRate: 0, exceptionalCapture: { perSecond: 1, burst: 2 }, overload: { enabled: false } });
    const fail = () => lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3', error: new Error('x') });
    for (let i = 0; i < 5; i++) fail();
    assert.equal(lens.resources().exceptionalCapture.available, 0);
    lens.reset();
    assert.deepEqual([lens.store.counters.exceptionalAdmitted, lens.store.counters.exceptionalSkipped, lens.resources().exceptionalCapture.available], [0, 0, 2]);
    lens.close();
  });
});

describe('M3: OverloadGuard hysteresis', () => {
  it('suspends after three consecutive checks over a threshold; one check below restarts the count', () => {
    const g = new OverloadGuard(thresholds);
    let now = T0;
    g.check(loopHigh, (now += 1000));
    g.check(loopHigh, (now += 1000));
    g.check(quiet, (now += 1000));
    g.check(loopHigh, (now += 1000));
    assert.equal(g.check(loopHigh, (now += 1000)), 'active');
    assert.equal(g.check(loopHigh, (now += 1000)), 'suspended');
    const s = g.status(false);
    assert.deepEqual([s.reason, s.suspensions, s.since, s.resumeNotBefore], ['event-loop-delay', 1, now, now + OVERLOAD_POLICY.minSuspendMs]);
  });

  it('names the signal: heap, query rate; NaN is neither over nor calm', () => {
    for (const [sample, reason] of [
      [{ ...quiet, heapUsedRatio: 0.95 }, 'heap'],
      [{ ...quiet, queriesPerSecond: 50_000 }, 'query-rate'],
    ] as const) {
      const g = new OverloadGuard(thresholds);
      for (let i = 0; i < 3; i++) g.check(sample, T0 + i);
      assert.equal(g.reason, reason);
    }
    const g = new OverloadGuard(thresholds);
    const nan = { eventLoopDelayMs: NaN, heapUsedRatio: NaN, queriesPerSecond: NaN };
    for (let i = 0; i < 10; i++) g.check(nan, T0 + i * 1000);
    assert.equal(g.state, 'active');
    for (let i = 0; i < 3; i++) g.check(loopHigh, T0 + 20_000 + i);
    for (let i = 0; i < 20; i++) g.check(nan, T0 + 100_000 + i * 1000);
    assert.equal(g.state, 'suspended', 'NaN never counts as calm');
  });

  it('resumes only after the minimum suspension and five consecutive calm checks; a signal between 70 % and 100 % is not calm', () => {
    const g = new OverloadGuard(thresholds);
    let now = T0;
    for (let i = 0; i < 3; i++) g.check(loopHigh, (now += 1000));
    const suspendedAt = now;
    for (let i = 0; i < 10; i++) g.check(quiet, (now += 1000));
    assert.equal(g.state, 'suspended', 'calm, but within the minimum suspension');
    now = suspendedAt + OVERLOAD_POLICY.minSuspendMs;
    const warm = { ...quiet, eventLoopDelayMs: 800 };
    for (let i = 0; i < 10; i++) g.check(warm, (now += 1000));
    assert.equal(g.state, 'suspended', '80 % of the threshold is not calm');
    for (let i = 0; i < 4; i++) g.check(quiet, (now += 1000));
    g.check(warm, (now += 1000));
    for (let i = 0; i < 4; i++) g.check(quiet, (now += 1000));
    assert.equal(g.state, 'suspended', 'one warm check restarts the calm count');
    assert.equal(g.check(quiet, (now += 1000)), 'active');
    assert.equal(g.status(false).resumeNotBefore, null);
  });

  it('a suspension soon after a resume lasts twice as long, up to ten minutes; one after a quiet ten minutes starts again at 30 s', () => {
    const g = new OverloadGuard(thresholds);
    let now = T0;
    const minimums: number[] = [];
    const cycle = () => {
      for (let i = 0; i < 3; i++) g.check(loopHigh, (now += 1000));
      const s = g.status(false);
      minimums.push(s.resumeNotBefore! - s.since!);
      now = s.resumeNotBefore!;
      for (let i = 0; i < 5; i++) g.check(quiet, (now += 1000));
      assert.equal(g.state, 'active');
    };
    for (let i = 0; i < 7; i++) cycle();
    assert.deepEqual(minimums, [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
    now += OVERLOAD_POLICY.backoffWindowMs + 1;
    cycle();
    assert.equal(minimums.at(-1), 30_000);
  });
});

describe('M3: collection suspended by the overload guard', () => {
  const suspend = (lens: SQLOrbit, now = Date.now()) => {
    for (let i = 0; i < OVERLOAD_POLICY.suspendAfter; i++) lens.overload.check(loopHigh, now + i);
  };

  it('drops every query unread and counted, marks sampled requests incomplete, and resumes recording after recovery', () => {
    const lens = lensOf({ overload: { enabled: false } });
    const request = lens.beginRequest('GET', '/users/1');
    suspend(lens, T0);
    const q = countingSql('SELECT * FROM t_suspended WHERE id = $1');
    let result: unknown = 'unset';
    lens.context.run(request, () => {
      result = lens.record({ sql: q.sql, durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3', parameters: [1] });
      lens.record({ sql: q.sql, durationMs: 5000, startedAt: Date.now(), engine: 'postgres', source: 'm3', error: new Error('synthetic') });
    });
    assert.deepEqual([result, q.reads(), lens.store.eventCount, lens.store.counters.droppedWhileSuspended, request.uncaptured], [undefined, 0, 0, 2, 2]);
    lens.endRequest(request, 200, '/users/:id');
    const status = lens.resources().collection;
    assert.deepEqual([status.state, status.reason, status.suspensions], ['suspended', 'event-loop-delay', 1]);
    const snapshot = lens.snapshot();
    assert.equal(snapshot.collection?.state, 'suspended', 'the snapshot reports it too');

    let now = T0 + OVERLOAD_POLICY.minSuspendMs;
    for (let i = 0; i < OVERLOAD_POLICY.resumeAfter; i++) lens.overload.check(quiet, (now += 1000));
    assert.equal(lens.resources().collection.state, 'active');
    lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3' });
    assert.equal(lens.store.eventCount, 1);
    lens.close();
  });

  it('a sampled request that lost queries shows how many in its details', () => {
    const lens = lensOf({ overload: { enabled: false } });
    const request = lens.beginRequest('GET', '/orders');
    lens.context.run(request, () => lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3' }));
    suspend(lens);
    lens.context.run(request, () => lens.record({ sql: 'SELECT 2', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3' }));
    lens.endRequest(request, 200, '/orders');
    const view = lens.request(request.id)?.request;
    assert.equal(view?.queryCount, 1);
    assert.equal(view?.uncapturedQueries, 1);
    lens.close();
  });

  it('reset() keeps the collection state and zeroes the counters', () => {
    const lens = lensOf({ overload: { enabled: false } });
    suspend(lens);
    lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3' });
    lens.reset();
    assert.deepEqual([lens.resources().collection.state, lens.store.counters.droppedWhileSuspended], ['suspended', 0]);
    lens.close();
  });

  it('status and counters hold numbers and fixed labels only, whatever SQL was offered', () => {
    const lens = lensOf({ sampleRate: 0, exceptionalCapture: { perSecond: 1, burst: 1 }, overload: { enabled: false } });
    const marker = 'ZQm3statusmarker';
    for (let i = 0; i < 3; i++) lens.record({ sql: `SELECT '${marker}'`, durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3', error: new Error(marker) });
    suspend(lens);
    lens.record({ sql: `SELECT '${marker}'`, durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3' });
    const text = JSON.stringify([lens.resources(), lens.collectionStatus()]);
    assert.equal(text.includes(marker), false);
    lens.close();
  });
});

describe('M3: the overload monitor', () => {
  // Overload protection is off by default since M4; the monitor's tests turn it on.
  const MONITORED: SQLOrbitOptions = { overload: { enabled: true } };
  it('starts on the first query or request, not at construction; never with overload.enabled false or a disabled instance; close() stops it', () => {
    const lens = lensOf(MONITORED);
    assert.equal(lens.resources().collection.monitoring, false);
    lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3' });
    assert.equal(lens.resources().collection.monitoring, true);
    lens.close();
    assert.equal(lens.resources().collection.monitoring, false);

    const viaRequest = lensOf(MONITORED);
    viaRequest.beginRequest('GET', '/');
    assert.equal(viaRequest.resources().collection.monitoring, true);
    viaRequest.close();

    const off = lensOf({ overload: { enabled: false } });
    off.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3' });
    assert.equal(off.resources().collection.monitoring, false);
    off.close();

    const disabled = new SQLOrbit({ enabled: false, ...MONITORED }, silentLogger, { NODE_ENV: 'test' });
    disabled.beginRequest('GET', '/');
    assert.equal(disabled.resources().collection.monitoring, false);
  });

  it('feeds the guard and expires pending entries once per second, outside any request context', async () => {
    const als = new AsyncLocalStorage<string>();
    const lens = lensOf({ maxPendingAgeMs: 1000, ...MONITORED });
    const seen: Array<string | undefined> = [];
    const original = lens.overload.check.bind(lens.overload);
    lens.overload.check = (sample, now) => {
      seen.push(als.getStore());
      return original(sample, now);
    };
    let released = 0;
    als.run('ZQm3requestscope', () => {
      lens.pending.admit({ owner: {}, startedAt: Date.now() - 5000, release: () => void released++ } as PendingSlot);
      lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3' });
    });
    // admit() expired nothing: the entry was admitted as the only one. The monitor's tick does.
    await new Promise((resolve) => setTimeout(resolve, OVERLOAD_POLICY.intervalMs + 300));
    assert.ok(seen.length >= 1, 'the monitor ticked');
    assert.ok(seen.every((store) => store === undefined), 'the timer does not run in the async context of the query that started it');
    const sample = lens.resources().collection.lastSample;
    assert.ok(sample && Number.isFinite(sample.eventLoopDelayMs) && sample.heapUsedRatio > 0 && sample.heapUsedRatio < 1);
    assert.deepEqual([released, lens.pending.size, lens.store.counters.pendingExpired], [1, 0, 1]);
    lens.close();
  });

  it('an instance that is never closed is still garbage-collected', async () => {
    const ref = ((): WeakRef<SQLOrbit> => {
      const lens = lensOf({ maxRetainedBytes: 2 * 1_048_576, ...MONITORED });
      lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm3' });
      assert.equal(lens.resources().collection.monitoring, true);
      return new WeakRef(lens);
    })();
    await new Promise((resolve) => setImmediate(resolve));
    // Taking a heap snapshot runs a full garbage collection (no --expose-gc needed).
    for await (const _chunk of getHeapSnapshot()) void _chunk;
    assert.equal(ref.deref(), undefined, 'before the fix the timer kept the instance, and its retained data, alive');
  });

  it('the monitor of a collected instance clears its timer at its next tick', () => {
    const core = require.resolve('@sqlorbit/core');
    const script = [
      'let cleared = 0; const clear = globalThis.clearInterval; globalThis.clearInterval = (t) => { cleared++; return clear(t); };',
      `const { SQLOrbit } = require(${JSON.stringify(core)});`,
      "(() => { const l = new SQLOrbit({ enabled: true, overload: { enabled: true } }, { warn() {}, error() {} }, { NODE_ENV: 'test' }); l.record({ sql: 'SELECT 1', durationMs: 1, source: 't', engine: 'postgres' }); })();",
      'setImmediate(() => { globalThis.gc(); setTimeout(() => { process.stdout.write(String(cleared)); }, 1300).ref(); });',
    ].join('\n');
    const run = spawnSync(process.execPath, ['--expose-gc', '-e', script], { timeout: 15_000, encoding: 'utf8' });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, '1');
  });

  it('does not keep the process alive', () => {
    const core = require.resolve('@sqlorbit/core');
    const script = `const { SQLOrbit } = require(${JSON.stringify(core)}); const l = new SQLOrbit({ enabled: true, overload: { enabled: true } }, { warn() {}, error() {} }, { NODE_ENV: 'test' }); l.record({ sql: 'SELECT 1', durationMs: 1, source: 't', engine: 'postgres' }); if (!l.resources().collection.monitoring) process.exit(3);`;
    const started = Date.now();
    const run = spawnSync(process.execPath, ['-e', script], { timeout: 10_000, stdio: 'ignore' });
    assert.equal(run.status, 0);
    assert.ok(Date.now() - started < 5000);
  });
});

describe('M3: pending entries expire by age', () => {
  const slot = (startedAt: number, log: number[], id: number): PendingSlot => ({ owner: {}, startedAt, release: () => void log.push(id) }) as PendingSlot;

  it('expire(now) releases the oldest entries older than the age limit, counted, and stops at the first younger one', () => {
    const log: number[] = [];
    let expired = 0;
    const p = new PendingQueries(100, () => undefined, 10_000, () => void expired++);
    p.admit(slot(T0, log, 1), T0);
    p.admit(slot(T0 + 1000, log, 2), T0 + 1000);
    p.admit(slot(T0 + 10_500, log, 3), T0 + 10_500);
    assert.deepEqual([log, p.size, expired], [[1], 2, 1], 'admit() expires first: only the first entry was older than 10 s');
    p.expire(T0 + 11_000);
    assert.deepEqual([log, p.size, expired], [[1, 2], 1, 2], 'exactly at the limit an entry expires');
    p.expire(T0 + 20_499);
    assert.equal(p.size, 1, 'a younger entry stays');
    p.expire(T0 + 20_500);
    assert.deepEqual([log, p.size, expired], [[1, 2, 3], 0, 3]);
  });

  it('a release that throws does not stop expiry; Infinity disables it; it never creates entries', () => {
    const p = new PendingQueries(100, () => undefined, 1000);
    p.admit({ owner: {}, startedAt: T0, release: () => { throw new Error('x'); } } as PendingSlot, T0);
    p.admit({ owner: {}, startedAt: T0, release: () => undefined } as PendingSlot, T0);
    p.expire(T0 + 5000);
    assert.equal(p.size, 0);
    const never = new PendingQueries(100, () => undefined);
    never.admit({ owner: {}, startedAt: 0, release: () => undefined } as PendingSlot, 0);
    never.expire(Number.MAX_SAFE_INTEGER);
    assert.equal(never.size, 1);
  });

  it('SQLOrbit counts expired entries; resources() reports the limit; reset() zeroes the count', () => {
    const lens = lensOf({ maxPendingAgeMs: 1000, overload: { enabled: false } });
    lens.pending.admit({ owner: {}, startedAt: T0, release: () => undefined } as PendingSlot, T0);
    lens.pending.expire(T0 + 1001);
    assert.deepEqual([lens.resources().pendingQueries, lens.resources().counters.pendingExpired, lens.resources().maxPendingAgeMs], [0, 1, 1000]);
    lens.reset();
    assert.equal(lens.store.counters.pendingExpired, 0);
    lens.close();
  });
});

describe('M3: analysis builds are bounded by maxAnalysisBytes', () => {
  /** A sampled request with one N+1 loop of `n` queries, then its end. */
  function nPlusOne(lens: SQLOrbit, path: string, n: number): string {
    const request = lens.beginRequest('GET', path);
    lens.context.run(request, () => {
      for (let i = 0; i < n; i++) lens.record({ sql: 'SELECT * FROM t_child WHERE parent_id = $1', parameters: [i], durationMs: 1, startedAt: request.startedAt + i, engine: 'postgres', source: 'm3' });
    });
    lens.endRequest(request, 200, path);
    return request.id;
  }

  it('a store whose whole analysis fits is analyzed whole and labelled complete', () => {
    const lens = lensOf();
    nPlusOne(lens, '/a', 12);
    const s = lens.snapshot();
    assert.deepEqual([s.analysis.complete, s.analysis.analyzedEvents, s.analysis.retainedEvents, lens.store.counters.analysisPartial], [true, 12, 12, 0]);
    lens.close();
  });

  it('over budget: the newest events that fit are analyzed, counted as partial; N+1 in the window is still found, summaries cover the window only', () => {
    const lens = lensOf({ maxEvents: 20_000, maxRequests: 2000, maxAnalysisBytes: 1_048_576, overload: { enabled: false } });
    for (let i = 0; i < 3000; i++) lens.record({ sql: `SELECT c_${i} FROM t_old`, durationMs: 1, startedAt: T0 + i, engine: 'postgres', source: 'm3' });
    nPlusOne(lens, '/recent', 12);
    const s = lens.snapshot();
    const a = s.analysis;
    assert.equal(a.complete, false);
    assert.equal(a.retainedEvents, 3012);
    assert.ok(a.analyzedEvents > 12 && a.analyzedEvents < a.retainedEvents);
    assert.ok(a.estimatedBuildBytes > a.maxAnalysisBytes);
    assert.ok(analysisBuildBytes(a.analyzedEvents, lens.store.fingerprintCount, a.analyzedRequests) <= a.maxAnalysisBytes, 'the window fits its budget');
    assert.equal(s.summary.totalQueries, a.analyzedEvents);
    assert.ok(s.warnings.some((w) => w.kind === 'possible-n-plus-one'), 'the N+1 loop of the newest request is found');
    assert.equal(lens.store.counters.analysisPartial, 1);
    lens.close();
  });

  it('the build estimate grows with events, fingerprints and requests; the fixed part is small enough for the minimum budget', () => {
    const e = ANALYSIS_BUILD_BYTE_ESTIMATES;
    assert.equal(analysisBuildBytes(0, 0, 0), e.base);
    assert.equal(analysisBuildBytes(10, 3, 2), e.base + 10 * e.event + 3 * e.fingerprint + 2 * e.request);
    assert.equal(analysisBuildBytes(10, 50, 0), e.base + 10 * e.event + 10 * e.fingerprint, 'at most one fingerprint per event');
    assert.ok(e.base < 1_048_576 / 8);
  });
});

describe('M3: early sampling decision (wantsTiming)', () => {
  it('false only when nothing about the query can be recorded', () => {
    const lens = lensOf({ sampleRate: 0, alwaysCaptureSlowAndFailed: false });
    const out = lens.beginRequest('GET', '/');
    assert.equal(out.sampled, false);
    assert.equal(lens.wantsTiming(out), false);
    assert.equal(lens.wantsTiming(undefined), true, 'outside a request queries are sampled one by one, at record()');
    const sampled = lensOf();
    assert.equal(sampled.wantsTiming(sampled.beginRequest('GET', '/')), true);
    const capture = lensOf({ sampleRate: 0 });
    assert.equal(capture.wantsTiming(capture.beginRequest('GET', '/')), true, 'with alwaysCaptureSlowAndFailed a sampled-out query is still timed');
    lens.close();
    assert.equal(lens.wantsTiming(undefined), false, 'closed');
    const disabled = new SQLOrbit({ enabled: false }, silentLogger, { NODE_ENV: 'test' });
    assert.equal(disabled.wantsTiming(undefined), false);
    sampled.close();
    capture.close();
  });
});


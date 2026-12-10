import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SQLOrbit, RingBuffer, resolveOptions, SQLOrbitConfigError } from '@sqlorbit/core';
import { makeLens, record, request, silentLogger } from './helpers';

describe('RingBuffer', () => {
  it('keeps at most `capacity` items and evicts the oldest first', () => {
    const rb = new RingBuffer<number>(3);
    assert.equal(rb.push(1), undefined);
    rb.push(2);
    rb.push(3);
    assert.equal(rb.push(4), 1);
    assert.deepEqual(rb.toArray(), [2, 3, 4]);
    assert.equal(rb.size, 3);
  });
});

describe('bounded event store', () => {
  it('never retains more than maxEvents / maxRequests and counts evictions', () => {
    const lens = makeLens({ maxEvents: 100, maxRequests: 10 });
    for (let i = 0; i < 60; i++) request(lens, 'GET', '/x', '/x', () => {
      record(lens, `SELECT * FROM t${i % 7} WHERE a = ?`, { params: [i] });
      record(lens, 'SELECT 1');
    });
    assert.equal(lens.store.eventCount, 100);
    assert.equal(lens.store.requestCount, 10);
    const snap = lens.snapshot();
    assert.equal(snap.counters.captured, 120);
    assert.equal(snap.counters.evicted, 20);
    assert.equal(snap.counters.requests, 60);
    assert.equal(snap.window.retainedEvents, 100);
  });

  it('drops fingerprint entries when their last event is evicted', () => {
    const lens = makeLens({ maxEvents: 10 });
    for (let i = 0; i < 1000; i++) record(lens, `SELECT c${i} FROM t`); // 1000 distinct shapes
    assert.equal(lens.store.eventCount, 10);
    assert.ok(lens.store.fingerprintCount <= 10, `fingerprints retained: ${lens.store.fingerprintCount}`);
  });

  it('truncates stored SQL to maxQueryLength', () => {
    const lens = makeLens({ maxQueryLength: 50 });
    const cols = Array.from({ length: 100 }, (_, i) => `column_${i}`).join(', ');
    const ev = record(lens, `SELECT ${cols} FROM t`);
    assert.ok(ev);
    assert.ok(ev.info.sql.length <= 51);
    assert.equal(ev.info.sqlTruncated, true);
  });

  it('keeps heap growth bounded under a large event volume', () => {
    const lens = makeLens({ maxEvents: 2000, maxRequests: 500 });
    const gc = (globalThis as { gc?: () => void }).gc;
    const fill = (n: number) => {
      for (let i = 0; i < n; i++) {
        request(lens, 'GET', `/items/${i}`, '/items/:id', () => {
          record(lens, `SELECT * FROM item_${i % 50} WHERE id = ? AND name = 'value-${i}'`, { params: [i, `p${i}`] });
        });
      }
    };
    fill(20_000);
    gc?.();
    const baseline = process.memoryUsage().heapUsed;
    fill(100_000);
    gc?.();
    const growthMb = (process.memoryUsage().heapUsed - baseline) / 1024 / 1024;
    assert.equal(lens.store.eventCount, 2000);
    assert.equal(lens.store.requestCount, 500);
    // Without --expose-gc the measurement is noisy; only assert when gc is available.
    if (gc) assert.ok(growthMb < 10, `heap grew ${growthMb.toFixed(1)} MB after 100k more events`);
  });

  it('reset() clears everything', () => {
    const lens = makeLens();
    record(lens, 'SELECT 1');
    lens.reset();
    assert.equal(lens.store.eventCount, 0);
    assert.equal(lens.snapshot().counters.captured, 0);
  });
});

describe('sampling and ignore rules', () => {
  it('sampleRate 0 drops normal queries but keeps slow and failed ones by default', () => {
    const lens = makeLens({ sampleRate: 0, slowQueryThresholdMs: 100 });
    request(lens, 'GET', '/a', '/a', () => {
      record(lens, 'SELECT 1', { durationMs: 1 });
      record(lens, 'SELECT 2', { durationMs: 150 });
      record(lens, 'SELECT 3', { error: new Error('boom') });
    });
    const snap = lens.snapshot();
    assert.equal(snap.summary.totalQueries, 2);
    assert.equal(snap.counters.sampledOut, 1);
  });

  it('alwaysCaptureSlowAndFailed: false drops everything when sampled out', () => {
    const lens = makeLens({ sampleRate: 0, alwaysCaptureSlowAndFailed: false });
    record(lens, 'SELECT 2', { durationMs: 10_000 });
    assert.equal(lens.snapshot().summary.totalQueries, 0);
  });

  it('samples per request so that a request is either fully captured or not', () => {
    const lens = makeLens({ sampleRate: 0.5 });
    const counts = new Set<number>();
    for (let r = 0; r < 200; r++) {
      const ctx = request(lens, 'GET', '/a', '/a', () => {
        for (let i = 0; i < 4; i++) record(lens, 'SELECT * FROM t WHERE id = ?', { params: [i] });
      });
      counts.add(ctx.queryCount);
    }
    assert.deepEqual([...counts].sort(), [0, 4]);
  });

  it('drops queries matching ignoreQueries', () => {
    const lens = makeLens({ ignoreQueries: ['SELECT VERSION()', /information_schema/i] });
    record(lens, 'SELECT VERSION()');
    record(lens, 'SELECT * FROM information_schema.tables');
    record(lens, 'SELECT 1');
    const snap = lens.snapshot();
    assert.equal(snap.summary.totalQueries, 1);
    assert.equal(snap.counters.ignored, 2);
  });
});

describe('enablement defaults', () => {
  it('is disabled when NODE_ENV is production, unset or anything else, unless explicitly enabled', () => {
    assert.equal(resolveOptions({}, { NODE_ENV: 'production' }).enabled, false);
    assert.equal(resolveOptions({}, {}).enabled, false);
    assert.equal(resolveOptions({}, { NODE_ENV: 'staging' }).enabled, false);
    assert.equal(resolveOptions({}, { NODE_ENV: 'development' }).enabled, true);
    assert.equal(resolveOptions({}, { NODE_ENV: 'test' }).enabled, true);
  });

  it('requires allowInProduction in addition to enabled: true in production', () => {
    assert.equal(resolveOptions({ enabled: true }, { NODE_ENV: 'production' }).enabled, false);
    assert.match(resolveOptions({ enabled: true }, { NODE_ENV: 'production' }).disabledReason ?? '', /allowInProduction/);
    assert.equal(resolveOptions({ enabled: true, allowInProduction: true }, { NODE_ENV: 'production' }).enabled, true);
  });

  it('a disabled instance records nothing and does no work', () => {
    const lens = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
    assert.equal(lens.enabled, false);
    assert.equal(record(lens, 'SELECT 1'), undefined);
    assert.equal(lens.store.eventCount, 0);
  });

  it('rejects invalid configuration', () => {
    assert.throws(() => resolveOptions({ sampleRate: 2 }), SQLOrbitConfigError);
    assert.throws(() => resolveOptions({ maxEvents: 0 }), SQLOrbitConfigError);
    assert.throws(() => resolveOptions({ nPlusOne: { minRepeats: 1 } }), SQLOrbitConfigError);
  });

  it('never throws into the application when recording fails internally', () => {
    const lens = makeLens();
    const evil = { toString() { throw new Error('nope'); } };
    assert.doesNotThrow(() => lens.record({ sql: evil as unknown as string, durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'test' }));
    assert.equal(lens.store.counters.internalErrors, 1);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getHeapSnapshot } from 'node:v8';
import { SQLOrbit, RingBuffer, resolveOptions, SQLOrbitConfigError, normalizeSql, truncateSql } from '@sqlorbit/core';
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

  it('keeps heap growth bounded under a large event volume', async () => {
    const lens = makeLens({ maxEvents: 2000, maxRequests: 500 });
    // A full garbage collection without --expose-gc, which `npm test` does not pass (until M1.1 this test asserted nothing about memory
    // there): V8 runs one before every heap snapshot. Each call also proves it collected: an object reachable only through a WeakRef is gone.
    const gc = async (): Promise<void> => {
      const probe = new WeakRef(((): object => ({ probe: true }))());
      await new Promise((resolve) => setImmediate(resolve)); // a WeakRef keeps its target until the current job ends
      for await (const chunk of getHeapSnapshot()) void chunk;
      assert.equal(probe.deref(), undefined, 'the heap snapshot did not run a full garbage collection');
    };
    const fill = (n: number) => {
      for (let i = 0; i < n; i++) {
        request(lens, 'GET', `/items/${i}`, '/items/:id', () => {
          record(lens, `SELECT * FROM item_${i % 50} WHERE id = ? AND name = 'value-${i}'`, { params: [i, `p${i}`] });
        });
      }
    };
    fill(20_000);
    await gc();
    const baseline = process.memoryUsage().heapUsed;
    fill(100_000);
    await gc();
    const growthMb = (process.memoryUsage().heapUsed - baseline) / 1024 / 1024;
    assert.equal(lens.store.eventCount, 2000);
    assert.equal(lens.store.requestCount, 500);
    assert.ok(growthMb < 10, `heap grew ${growthMb.toFixed(1)} MB after 100k more events`);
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

/**
 * PRD-01 (production readiness audit, milestone M1): the stored text of a statement longer than maxQueryLength was a cut that kept the
 * whole normalized statement alive (heap evidence in retention.test.ts). What is stored, and what is derived from the whole statement,
 * must be unchanged by the fix.
 */
describe('PRD-01: statements longer than maxQueryLength', () => {
  const wide = (table: string, columns: number, tail = '') =>
    `SELECT ${Array.from({ length: columns }, (_, i) => `${table}_column_${i}`).join(', ')} FROM ${table} WHERE id = ?${tail}`;

  it('stores the first maxQueryLength characters and an ellipsis', () => {
    const lens = makeLens({ maxQueryLength: 100 });
    const sql = wide('orders', 200);
    record(lens, sql);
    const info = lens.store.getEvents()[0]!.info;
    assert.equal(info.sql, `${normalizeSql(sql, { dialect: 'mysql' }).sql.slice(0, 100)}…`);
    assert.equal(info.sqlTruncated, true);
    assert.equal(info.textLimit, 'query-length');
    record(lens, 'SELECT id FROM orders WHERE id = ?');
    assert.equal(lens.store.getEvents()[1]!.info.sql, 'SELECT id FROM orders WHERE id = ?', 'a statement within the limit is stored whole');
  });

  it('truncateSql: unchanged results, a surrogate pair is never split', () => {
    assert.deepEqual(truncateSql('SELECT 1', 100), { sql: 'SELECT 1', truncated: false });
    assert.deepEqual(truncateSql('a'.repeat(101), 100), { sql: `${'a'.repeat(100)}…`, truncated: true });
    assert.deepEqual(truncateSql(`${'a'.repeat(99)}\u{1F600}b`, 100), { sql: `${'a'.repeat(99)}…`, truncated: true });
    assert.deepEqual(truncateSql(`${'a'.repeat(98)}\u{1F600}b`, 100), { sql: `${'a'.repeat(98)}\u{1F600}…`, truncated: true });
  });

  it('statements that differ only past the cut keep their own fingerprints and rows', () => {
    const lens = makeLens({ maxQueryLength: 100 });
    record(lens, wide('orders', 40, ' AND status = ?'));
    record(lens, wide('orders', 40, ' AND kind = ?'));
    record(lens, wide('orders', 40, ' AND kind = ?'));
    const [a, b, c] = lens.store.getEvents().map((e) => e.info);
    assert.equal(a!.sql, b!.sql, 'the stored texts are the same cut');
    assert.notEqual(a!.fingerprint, b!.fingerprint);
    assert.equal(b, c, 'the same statement shares its row');
    assert.equal(lens.store.fingerprintCount, 2);
    const rows = lens.snapshot().fingerprints.map((f) => [f.fingerprint, f.count]).sort();
    assert.deepEqual(rows, [[a!.fingerprint, 1], [b!.fingerprint, 2]].sort());
  });

  it('paging is classified from the whole statement, past the cut', () => {
    const lens = makeLens({ maxQueryLength: 100 });
    record(lens, wide('pages', 40, ' ORDER BY id LIMIT ? OFFSET ?'), { params: [1, 10, 0] });
    record(lens, wide('cursor', 40, ' AND id > ? ORDER BY id LIMIT ?'), { params: [1, 5, 10] });
    record(lens, wide('plain', 40, ' ORDER BY id'), { params: [1] });
    assert.deepEqual(lens.store.getEvents().map((e) => e.info.paging), ['offset', 'keyset', undefined]);
  });

  it('N+1 and repeated-identical detection read long statements as before', () => {
    const lens = makeLens({ maxQueryLength: 100 });
    const child = wide('comments', 60);
    const setting = wide('settings', 60);
    request(lens, 'GET', '/posts', '/posts', () => {
      for (let id = 1; id <= 6; id++) record(lens, child, { params: [id] });
      for (let i = 0; i < 6; i++) record(lens, setting, { params: ['theme'] });
    });
    // A pagination loop past the cut is not N+1.
    request(lens, 'GET', '/export', '/export', () => {
      for (let page = 0; page < 8; page++) record(lens, wide('exports', 60, ' ORDER BY id LIMIT ? OFFSET ?'), { params: [1, 100, page * 100] });
    });
    const summary = lens.snapshot().summary;
    assert.equal(summary.possibleNPlusOne, 1);
    assert.equal(summary.repeatedIdentical, 1);
  });

  it('many distinct long statements: one fingerprint per retained event at most, each stored text within the limit', () => {
    const lens = makeLens({ maxQueryLength: 100, maxEvents: 50 });
    for (let i = 0; i < 500; i++) record(lens, wide(`t${i}`, 30));
    assert.equal(lens.store.eventCount, 50);
    assert.equal(lens.store.fingerprintCount, 50);
    assert.ok(lens.store.getEvents().every((e) => e.info.sql.length === 101 && e.info.sql.endsWith('…')));
    assert.equal(lens.store.counters.evicted, 450);
  });
});

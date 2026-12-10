import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { percentile, summarize } from '@sqlorbit/core';
import { makeLens, mysqlError, record, request } from './helpers';

const CHILD = 'SELECT * FROM post WHERE authorId = ?';
const PARENT = 'SELECT * FROM user';

describe('duration statistics', () => {
  it('computes nearest-rank percentiles', () => {
    const sorted = Array.from({ length: 20 }, (_, i) => i + 1);
    assert.equal(percentile(sorted, 95), 19);
    assert.equal(percentile(sorted, 50), 10);
    assert.equal(percentile([7], 95), 7);
    assert.equal(percentile([], 95), 0);
  });

  it('summarizes average, p95, total, min and max', () => {
    const s = summarize([5, 1, 3, 2, 4]);
    assert.deepEqual(s, { count: 5, totalMs: 15, avgMs: 3, minMs: 1, p50Ms: 3, p95Ms: 5, maxMs: 5 });
  });

  it('aggregates per fingerprint across literal variations', () => {
    const lens = makeLens();
    record(lens, "SELECT * FROM t WHERE id = 1", { durationMs: 10 });
    record(lens, "SELECT * FROM t WHERE id = 2", { durationMs: 20 });
    record(lens, 'SELECT * FROM t WHERE id = ?', { durationMs: 30, params: [3] });
    const snap = lens.snapshot();
    assert.equal(snap.fingerprints.length, 1);
    const fp = snap.fingerprints[0];
    assert.equal(fp.count, 3);
    assert.equal(fp.totalMs, 60);
    assert.equal(fp.avgMs, 20);
    assert.equal(fp.p95Ms, 30);
    assert.equal(fp.outsideRequestCount, 3);
  });
});

describe('slow query threshold', () => {
  it('marks queries at or above the configured threshold as slow, without calling them incorrect', () => {
    const lens = makeLens({ slowQueryThresholdMs: 100 });
    record(lens, 'SELECT SLEEP(?)', { durationMs: 99.9, params: [0.1] });
    record(lens, 'SELECT SLEEP(?)', { durationMs: 100, params: [0.1] });
    record(lens, 'SELECT SLEEP(?)', { durationMs: 350, params: [0.3] });
    const snap = lens.snapshot();
    assert.equal(snap.summary.slowQueries, 2);
    const w = snap.warnings.find((x) => x.kind === 'slow-query');
    assert.ok(w);
    assert.equal(w.heuristic, false);
    assert.match(w.explanation, /not necessarily incorrect/);
    assert.ok(w.caveats.some((c) => c.includes('does not run EXPLAIN')));
    assert.equal(w.evidence.samples[0]?.durationMs, 350);
    assert.deepEqual(w.evidence.metrics, { slowCount: 2, count: 3, thresholdMs: 100, p95Ms: 350, maxMs: 350 });
  });
});

describe('possible N+1 heuristic', () => {
  it('flags one SELECT shape repeated with distinct parameters inside one request', () => {
    const lens = makeLens();
    request(lens, 'GET', '/posts', '/posts', () => {
      record(lens, PARENT);
      for (let id = 1; id <= 8; id++) record(lens, CHILD, { params: [id] });
    });
    const snap = lens.snapshot();
    const w = snap.warnings.filter((x) => x.kind === 'possible-n-plus-one');
    assert.equal(w.length, 1);
    assert.equal(w[0].heuristic, true);
    assert.match(w[0].title, /heuristic/i);
    assert.equal(w[0].endpoint, 'GET /posts');
    assert.equal(w[0].evidence.samples[0]?.repeats, 8);
    assert.equal(w[0].evidence.samples[0]?.distinctParameterSets, 8);
    assert.equal(w[0].evidence.samples[0]?.precedingSql, PARENT);
    assert.deepEqual(w[0].evidence.metrics, { requests: 1, maxRepeats: 8, maxDistinctParameterSets: 8, minRepeats: 5, minDistinctParameterSets: 5 });
    assert.equal(snap.summary.possibleNPlusOne, 1);
    assert.ok(snap.fingerprints.find((f) => f.sql === CHILD)?.warningKinds.includes('possible-n-plus-one'));
  });

  it('also detects N+1 written with inline literals instead of bound parameters', () => {
    const lens = makeLens();
    request(lens, 'GET', '/raw', '/raw', () => {
      for (let id = 1; id <= 6; id++) record(lens, `SELECT * FROM post WHERE authorId = ${id}`);
    });
    assert.equal(lens.snapshot().summary.possibleNPlusOne, 1);
  });

  it('does not flag repetition below the threshold (legitimate repeated queries)', () => {
    const lens = makeLens();
    request(lens, 'GET', '/dashboard', '/dashboard', () => {
      for (let id = 1; id <= 4; id++) record(lens, CHILD, { params: [id] });
    });
    assert.equal(lens.snapshot().warnings.length, 0);
  });

  it('does not merge queries from different concurrent requests', () => {
    const lens = makeLens();
    for (let i = 1; i <= 20; i++) {
      request(lens, 'GET', `/users/${i}`, '/users/:id', () => record(lens, CHILD, { params: [i] }));
    }
    const snap = lens.snapshot();
    assert.equal(snap.summary.possibleNPlusOne, 0);
    assert.equal(snap.endpoints[0]?.requests, 20);
  });

  it('reports identical repetitions as "repeated identical", not as N+1', () => {
    const lens = makeLens();
    request(lens, 'GET', '/settings', '/settings', () => {
      for (let i = 0; i < 6; i++) record(lens, 'SELECT value FROM setting WHERE name = ?', { params: ['theme'] });
    });
    const snap = lens.snapshot();
    assert.equal(snap.summary.possibleNPlusOne, 0);
    assert.equal(snap.summary.repeatedIdentical, 1);
    const w = snap.warnings[0];
    assert.equal(w?.severity, 'info');
    assert.ok(w?.caveats.some((c) => c.includes('can be correct')));
  });

  it('does not treat pagination loops (moving OFFSET) as N+1', () => {
    const lens = makeLens();
    request(lens, 'GET', '/export', '/export', () => {
      for (let page = 0; page < 10; page++) record(lens, 'SELECT * FROM post ORDER BY id LIMIT ? OFFSET ?', { params: [100, page * 100] });
    });
    assert.equal(lens.snapshot().summary.possibleNPlusOne, 0);
  });

  it('does not flag repeated writes (bulk inserts in a loop)', () => {
    const lens = makeLens();
    request(lens, 'POST', '/import', '/import', () => {
      for (let i = 0; i < 50; i++) record(lens, 'INSERT INTO audit (message) VALUES (?)', { params: [`m${i}`] });
    });
    assert.equal(lens.snapshot().warnings.length, 0);
  });

  it('ignores queries outside any request', () => {
    const lens = makeLens();
    for (let id = 1; id <= 10; id++) record(lens, CHILD, { params: [id], ctx: null });
    const snap = lens.snapshot();
    assert.equal(snap.summary.possibleNPlusOne, 0);
    assert.equal(snap.summary.outsideRequestQueries, 10);
  });

  it('honours nPlusOne.ignore and custom thresholds', () => {
    const ignored = makeLens({ nPlusOne: { ignore: [/FROM post WHERE/] } });
    request(ignored, 'GET', '/posts', '/posts', () => {
      for (let id = 1; id <= 8; id++) record(ignored, CHILD, { params: [id] });
    });
    assert.equal(ignored.snapshot().summary.possibleNPlusOne, 0);

    const strict = makeLens({ nPlusOne: { minRepeats: 3 } });
    request(strict, 'GET', '/posts', '/posts', () => {
      for (let id = 1; id <= 3; id++) record(strict, CHILD, { params: [id] });
    });
    assert.equal(strict.snapshot().summary.possibleNPlusOne, 1);
  });

  it('aggregates occurrences across requests of the same endpoint', () => {
    const lens = makeLens();
    for (let r = 0; r < 3; r++) {
      request(lens, 'GET', '/posts', '/posts', () => {
        for (let id = 1; id <= 5; id++) record(lens, CHILD, { params: [id + r * 10] });
      });
    }
    const w = lens.snapshot().warnings.find((x) => x.kind === 'possible-n-plus-one');
    assert.equal(w?.evidence.occurrences, 3);
    assert.equal(w?.evidence.samples.length, 3);
  });
});

describe('errors and endpoints', () => {
  it('captures and classifies failed queries per fingerprint and endpoint', () => {
    const lens = makeLens();
    request(lens, 'GET', '/broken', '/broken', () => {
      record(lens, 'SELECT * FROM missing_table', { error: mysqlError('ER_NO_SUCH_TABLE', 1146, "Table 'app.missing_table' doesn't exist") });
    });
    const snap = lens.snapshot();
    assert.equal(snap.summary.errorQueries, 1);
    const w = snap.warnings.find((x) => x.kind === 'query-error');
    assert.match(w?.title ?? '', /missing-object/);
    assert.equal(w?.evidence.samples[0]?.errorCode, 'ER_NO_SUCH_TABLE');
    assert.equal(snap.endpoints[0]?.errorQueries, 1);
  });

  it('ranks endpoints by database time and reports per-request query counts', () => {
    const lens = makeLens();
    request(lens, 'GET', '/fast', '/fast', () => record(lens, 'SELECT 1', { durationMs: 1 }));
    request(lens, 'GET', '/heavy', '/heavy', () => {
      record(lens, 'SELECT 2', { durationMs: 50 });
      record(lens, 'SELECT 3', { durationMs: 70 });
    });
    const [first, second] = lens.snapshot().endpoints;
    assert.equal(first?.endpoint, 'GET /heavy');
    assert.equal(first?.avgQueriesPerRequest, 2);
    assert.equal(first?.dbTimeMs, 120);
    assert.equal(second?.endpoint, 'GET /fast');
  });

  it('uses the route template, not the raw path with ids', () => {
    const lens = makeLens();
    request(lens, 'GET', '/users/42?email=a@b.c', '/users/:id', () => record(lens, 'SELECT 1'));
    const json = JSON.stringify(lens.snapshot());
    assert.ok(json.includes('GET /users/:id'));
    assert.ok(!json.includes('a@b.c'));
    assert.ok(!json.includes('/users/42'));
  });

  it('request details list the queries of one request in order', () => {
    const lens = makeLens();
    const ctx = request(lens, 'GET', '/posts', '/posts', () => {
      record(lens, PARENT);
      for (let id = 1; id <= 5; id++) record(lens, CHILD, { params: [id] });
    });
    const d = lens.request(ctx.id);
    assert.equal(d?.queries.length, 6);
    assert.equal(d?.queries[0]?.sql, PARENT);
    assert.equal(d?.warnings[0]?.kind, 'possible-n-plus-one');
  });
});

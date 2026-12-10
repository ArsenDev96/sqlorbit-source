import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DashboardHandler, SNAPSHOT_LIMITS, hashParameters, type DashboardRequest } from '@sqlorbit/core';
import { pagingOf, withoutPaging } from '../src/analysis/paging';
import { makeLens, record, request } from './helpers';

const TOKEN = randomBytes(32).toString('base64url');
const assets = { get: () => undefined };
const api = (handler: DashboardHandler, route: DashboardRequest['route'], param?: string) =>
  handler.handle({ route, param, basePath: '/__sqlorbit', headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, secure: false, peerAddress: '127.0.0.1', raw: {} });

describe('snapshot robustness (audit REL-02, REL-03)', () => {
  it('survives a wall clock that steps backwards past the newest event', async () => {
    const lens = makeLens();
    request(lens, 'GET', '/x', '/x', () => record(lens, 'SELECT 1'));
    const newest = lens.store.getEvents()[0]!.startedAt;
    const snap = lens.snapshot(newest - 5_000);
    assert.ok(snap.timeline.buckets.length >= 1);
    assert.equal(snap.timeline.buckets.reduce((n, b) => n + b.count, 0), 1);
    assert.equal(snap.timeline.buckets.length <= 61, true);
  });

  it('handles 300 000 retained requests on one endpoint without overflowing the stack', async () => {
    const lens = makeLens({ maxRequests: 300_000, maxEvents: 10 });
    for (let i = 0; i < 300_000; i++) lens.endRequest(lens.beginRequest('GET', '/health'), 200, '/health');
    const ctx = lens.beginRequest('GET', '/health');
    lens.context.run(ctx, () => {
      for (let i = 0; i < 3; i++) record(lens, 'SELECT ? AS i', { params: [i] });
    });
    lens.endRequest(ctx, 200, '/health');
    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets });
    const res = await api(handler, 'api-snapshot');
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(String(res.body)).endpoints[0].maxQueriesPerRequest, 3);
  });
});

describe('endpoint statistics with evicted request records (audit REL-04)', () => {
  it('still counts a request whose record was pushed out by query-less requests', () => {
    const lens = makeLens({ maxRequests: 100 });
    request(lens, 'GET', '/orders', '/orders', () => record(lens, 'SELECT * FROM orders WHERE id = ?', { params: [1], durationMs: 900 }));
    for (let i = 0; i < 100; i++) lens.endRequest(lens.beginRequest('GET', '/health'), 200, '/health');
    const orders = lens.snapshot().endpoints.find((e) => e.endpoint === 'GET /orders');
    assert.equal(orders?.requests, 1);
    assert.equal(orders?.avgDbTimeMs, 900);
    assert.equal(orders?.maxQueriesPerRequest, 1);
  });
});

describe('bounded snapshot responses (audit REL-05)', () => {
  /** The audit's worst case: 5 000 distinct ~2 000-character statements, one third of them slow. */
  function worstCase() {
    const lens = makeLens();
    const pad = 'x'.repeat(1900);
    for (let i = 0; i < 5000; i++) {
      request(lens, 'GET', `/r${i % 50}`, `/r${i % 50}`, () => record(lens, `SELECT col_${i}_${pad} FROM t${i} WHERE id = ?`, { params: [i], durationMs: (i * 7) % 300 }));
    }
    return lens;
  }

  it('limits list sizes and SQL length, reports what was left out, and keeps summary counts complete', async () => {
    const lens = worstCase();
    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets });
    const res = await api(handler, 'api-snapshot');
    const body = String(res.body);
    const snap = JSON.parse(body);
    assert.ok(body.length < 3_000_000, `snapshot is ${(body.length / 1e6).toFixed(1)} MB`); // was 16.6 MB
    assert.ok(snap.warnings.length <= SNAPSHOT_LIMITS.warnings);
    assert.ok(snap.fingerprints.length <= SNAPSHOT_LIMITS.fingerprints + SNAPSHOT_LIMITS.warnings);
    assert.equal(snap.omitted.fingerprints, 5000 - snap.fingerprints.length);
    assert.equal(snap.omitted.warnings + snap.warnings.length, snap.summary.slowQueries); // one slow-query warning per slow fingerprint
    for (const fp of snap.fingerprints) assert.ok(fp.sql.length <= SNAPSHOT_LIMITS.sqlPreviewChars + 1);
    for (const w of snap.warnings) {
      assert.ok(w.sql.length <= SNAPSHOT_LIMITS.sqlPreviewChars + 1);
      assert.ok(snap.fingerprints.some((fp: { fingerprint: string }) => fp.fingerprint === w.fingerprint), 'every listed warning has its fingerprint listed');
    }
    assert.equal(snap.summary.totalQueries, 5000);
    assert.equal(snap.window.retainedFingerprints, 5000);
    // Full SQL stays available from the details endpoint.
    const details = JSON.parse(String((await api(handler, 'api-fingerprint', snap.fingerprints[0].fingerprint)).body));
    assert.ok(details.stats.sql.length > 1900);
  });

  it('reuses the analysis while nothing changes, and never serves stale results', () => {
    const lens = makeLens();
    request(lens, 'GET', '/a', '/a', () => record(lens, 'SELECT 1'));
    const fp = lens.snapshot().fingerprints[0]!.fingerprint;
    const first = lens.fingerprint(fp)!.stats;
    lens.snapshot();
    assert.equal(lens.fingerprint(fp)!.stats, first, 'same analysis object while the store is unchanged');
    request(lens, 'GET', '/a', '/a', () => record(lens, 'SELECT 1'));
    assert.notEqual(lens.fingerprint(fp)!.stats, first);
    assert.equal(lens.snapshot().summary.totalQueries, 2);
    lens.reset();
    assert.equal(lens.snapshot().summary.totalQueries, 0);
  });

  it('a worst-case snapshot stays within a generous time budget', () => {
    const lens = worstCase();
    const t0 = performance.now();
    JSON.stringify(lens.snapshot());
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms`); // measured ~200 ms before the fix
  });
});

describe('bounded hashing cost (audit REL-06)', () => {
  it('hashes a 50 MB parameter in bounded time and still tells small values apart', () => {
    const lens = makeLens();
    // A flat string, as a driver receives it. 'a'.repeat() builds a rope that V8 flattens on first
    // access (23-133 ms measured, depending on the machine), which is not SQLOrbit's cost.
    const big = Buffer.alloc(50_000_000, 'a').toString('latin1');
    const t0 = performance.now();
    record(lens, 'SELECT id FROM docs WHERE body = ?', { params: [big] });
    const ms = performance.now() - t0;
    assert.ok(ms < 50, `record() took ${ms.toFixed(1)} ms`); // about 135 ms before the fix (0.2 ms after)
    assert.notEqual(hashParameters(['x', 1]), hashParameters(['x', 2]));
    assert.notEqual(hashParameters([big]), hashParameters([`${big}b`]), 'length is part of the hash');
  });
});

describe('N+1 heuristic and pagination (audit NPO-01, NPO-02, NPO-03)', () => {
  const n1 = (lens: ReturnType<typeof makeLens>) => lens.snapshot().summary.possibleNPlusOne;

  it('flags per-row child queries that contain OFFSET (NPO-01)', () => {
    const inline = makeLens();
    request(inline, 'GET', '/posts', '/posts', () => {
      for (let id = 1; id <= 10; id++) record(inline, 'SELECT * FROM comment WHERE postId = ? ORDER BY id DESC LIMIT 3 OFFSET 0', { params: [id] });
    });
    assert.equal(n1(inline), 1);
    const bound = makeLens();
    request(bound, 'GET', '/posts', '/posts', () => {
      for (let id = 1; id <= 10; id++) record(bound, 'SELECT * FROM comment WHERE postId = ? ORDER BY id DESC LIMIT ? OFFSET ?', { params: [id, 3, 0] });
    });
    assert.equal(n1(bound), 1);
  });

  it('still does not flag pagination loops: inline or bound values, OFFSET or LIMIT a, b', () => {
    const loops: Array<(page: number) => [string, unknown[]]> = [
      (page) => [`SELECT * FROM post WHERE status = ? ORDER BY id LIMIT 100 OFFSET ${page * 100}`, ['open']],
      (page) => [`SELECT * FROM post WHERE status = ? ORDER BY id LIMIT ${page * 100}, 100`, ['open']],
      (page) => ['SELECT * FROM post WHERE status = ? ORDER BY id LIMIT ? OFFSET ?', ['open', 100, page * 100]],
    ];
    for (const loop of loops) {
      const lens = makeLens();
      request(lens, 'GET', '/export', '/export', () => {
        for (let page = 0; page < 10; page++) {
          const [sql, params] = loop(page);
          record(lens, sql, { params });
        }
      });
      assert.equal(n1(lens), 0, loop(0)[0]);
    }
  });

  it('does not flag keyset (cursor) pagination (NPO-02)', () => {
    for (const sql of [
      'SELECT * FROM event WHERE id > ? ORDER BY id LIMIT 500',
      'SELECT `e`.`id`, `e`.`name` FROM `event` `e` WHERE (`e`.`createdAt` < ?) ORDER BY `e`.`createdAt` DESC LIMIT 100',
      'SELECT * FROM event WHERE tenant = ? AND id >= ? ORDER BY id, name LIMIT ?',
    ]) {
      const lens = makeLens();
      request(lens, 'GET', '/export', '/export', () => {
        for (let i = 0; i < 10; i++) record(lens, sql, { params: [i * 500, 500] });
      });
      assert.equal(n1(lens), 0, sql);
    }
    // A range predicate on a different column than the ordering is not a cursor.
    const lens = makeLens();
    request(lens, 'GET', '/x', '/x', () => {
      for (let i = 0; i < 10; i++) record(lens, 'SELECT * FROM price WHERE validFrom < ? ORDER BY amount LIMIT 1', { params: [i] });
    });
    assert.equal(n1(lens), 1);
  });

  it('detects pagination from the full SQL, not the stored truncated copy (NPO-03)', () => {
    const lens = makeLens({ maxQueryLength: 100 });
    const sql = `SELECT ${Array.from({ length: 20 }, (_, i) => `c${i}`).join(', ')} FROM item ORDER BY id LIMIT 50 OFFSET ?`;
    request(lens, 'GET', '/list', '/list', () => {
      for (let i = 0; i < 10; i++) record(lens, sql, { params: [i * 50] });
    });
    assert.equal(n1(lens), 0);
  });

  it('pagingOf and withoutPaging', () => {
    assert.equal(pagingOf('SELECT * FROM t ORDER BY id LIMIT ? OFFSET ?'), 'offset');
    assert.equal(pagingOf('SELECT * FROM t LIMIT ?, ?'), 'offset');
    assert.equal(pagingOf('SELECT * FROM t WHERE id > ? ORDER BY id LIMIT ?'), 'keyset');
    assert.equal(pagingOf('SELECT * FROM t WHERE id = ? LIMIT ?'), undefined);
    assert.deepEqual(withoutPaging('SELECT * FROM t WHERE a = ? LIMIT ? OFFSET ?', [1, 10, 20]), { sql: 'SELECT * FROM t WHERE a = ?', parameters: [1] });
    assert.deepEqual(withoutPaging('SELECT * FROM t WHERE a = 7 LIMIT 10 OFFSET 20;', undefined), { sql: 'SELECT * FROM t WHERE a = 7', parameters: undefined });
    assert.deepEqual(withoutPaging('SELECT * FROM t WHERE a = $1 LIMIT $2 OFFSET $3', [1, 10, 20]), { sql: 'SELECT * FROM t WHERE a = $1', parameters: [1] });
    assert.equal(withoutPaging('SELECT * FROM t OFFSET 5 LIMIT 10', []), undefined, 'unrecognised order: no row key, previous behaviour');
    // Linear on adversarial input.
    const long = `SELECT ${'a'.repeat(50_000)} > ? ORDER BY b LIMIT ?`;
    const t0 = performance.now();
    pagingOf(long);
    withoutPaging(long, []);
    assert.ok(performance.now() - t0 < 100);
  });
});

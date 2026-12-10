import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { SQLOrbit, type QueryEvent, type RequestContext } from '@sqlorbit/core';

/**
 * Post-retest robustness hardening (G1 / SRC-01 follow-up). R-1: start times are validated at the collector boundary
 * and the snapshot timeline allocates a bounded number of buckets whatever the span. R-4: the HMAC fallback row is
 * described as ungrouped failed executions, not as one category. Synthetic markers only.
 */
const NOW = 1_700_000_100_000;
const MAX_TIMELINE_BUCKETS = 64;
const MAX_DATE_MS = 8.64e15;
const quiet = { warn() {}, error() {} };
const lensWith = () => new SQLOrbit({ enabled: true }, quiet, { NODE_ENV: 'test' });
const pgError = () => Object.assign(new Error('column marker_x does not exist'), { code: '42703' });

function recordAt(lens: SQLOrbit, ctx: RequestContext, startedAt: unknown, failed: boolean): QueryEvent | undefined {
  return lens.record({
    sql: 'SELECT * FROM t WHERE id = $1',
    parameters: [1],
    durationMs: 2,
    startedAt: startedAt as number,
    engine: 'postgres',
    source: 'test',
    context: ctx,
    error: failed ? pgError() : undefined,
  });
}

describe('R-1: start-time validation at the collector boundary', () => {
  const supported: Array<[string, number]> = [
    ['ordinary', NOW],
    ['epoch 0', 0],
    ['1 ms', 1],
    ['fractional', NOW + 0.25],
    ['largest Date value', MAX_DATE_MS],
  ];
  const unsupported: Array<[string, unknown]> = [
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['-1', -1],
    ['-1e300', -1e300],
    ['largest Date value + 1', MAX_DATE_MS + 1],
    ['36028797018963964', 36_028_797_018_963_964],
    ['1e300', 1e300],
    ['Number.MAX_VALUE', Number.MAX_VALUE],
    ['BigInt', 10n],
    ['numeric string', '1700000000000'],
    ['null', null],
    ['undefined', undefined],
    ['boolean', true],
    ['object', { valueOf: () => NOW }],
  ];
  for (const failed of [false, true]) {
    const kind = failed ? 'failed' : 'successful';
    for (const [label, value] of supported) {
      it(`a ${kind} event keeps a supported start time (${label})`, () => {
        const lens = lensWith();
        const ctx = lens.beginRequest('GET', '/t');
        const e = recordAt(lens, ctx, value, failed);
        assert.ok(e);
        assert.equal(e.startedAt, value);
        assert.deepEqual([ctx.queryCount, ctx.errorCount, e.success], [1, failed ? 1 : 0, !failed]);
        lens.close();
      });
    }
    for (const [label, value] of unsupported) {
      it(`a ${kind} event with an unsupported start time (${label}) gets the record time and stays counted`, () => {
        const lens = lensWith();
        const ctx = lens.beginRequest('GET', '/t');
        const before = Date.now();
        const e = recordAt(lens, ctx, value, failed);
        const after = Date.now();
        assert.ok(e, 'recorded');
        assert.equal(typeof e.startedAt, 'number');
        assert.ok(e.startedAt >= before && e.startedAt <= after, `${e.startedAt} within record time`);
        assert.deepEqual([ctx.queryCount, ctx.errorCount, lens.store.counters.internalErrors], [1, failed ? 1 : 0, 0]);
        if (failed) assert.equal(e.info.sqlWithheld, true);
        const tl = lens.snapshot().timeline;
        assert.ok(tl.buckets.length >= 1 && tl.buckets.length <= MAX_TIMELINE_BUCKETS);
        lens.close();
      });
    }
  }
});

describe('R-1: bounded timeline allocation', () => {
  const span = (events: Array<[number, boolean]>, now: number) => {
    const lens = lensWith();
    const ctx = lens.beginRequest('GET', '/t');
    for (const [t, failed] of events) recordAt(lens, ctx, t, failed);
    const snap = lens.snapshot(now);
    lens.close();
    return snap;
  };

  it('ordinary spans keep the standard bucket sizes and counts', () => {
    // Previous algorithm: smallest of 1 s, 2 s, 5 s, … 1 day giving at most 60 buckets.
    for (const [spanMs, bucketMs] of [[10_000, 1000], [120_000, 2000], [3_600_000, 60_000], [86_400_000, 1_800_000], [59 * 86_400_000, 86_400_000]] as const) {
      const snap = span([[NOW - spanMs, false], [NOW, true]], NOW);
      assert.equal(snap.timeline.bucketMs, bucketMs, `span ${spanMs}`);
      assert.ok(snap.timeline.buckets.length <= 62);
      assert.equal(snap.timeline.buckets.reduce((n, b) => n + b.count, 0), 2);
      assert.equal(snap.timeline.buckets.reduce((n, b) => n + b.errors, 0), 1);
    }
  });

  it('the widest accepted span (epoch 0 to the largest Date value) allocates at most the bound', () => {
    for (const now of [NOW, MAX_DATE_MS]) {
      const snap = span([[0, false], [MAX_DATE_MS, true], [NOW, false]], now);
      assert.ok(snap.timeline.buckets.length <= MAX_TIMELINE_BUCKETS, `${snap.timeline.buckets.length} buckets`);
      assert.equal(snap.timeline.buckets.reduce((n, b) => n + b.count, 0), 3);
      assert.equal(snap.timeline.buckets.reduce((n, b) => n + b.errors, 0), 1);
      assert.equal(snap.timeline.bucketMs % 86_400_000, 0);
      assert.ok(Number.isFinite(snap.timeline.buckets.at(-1)!.start));
    }
  });

  it('a non-finite or extreme snapshot time and events with a non-finite start time stay bounded', () => {
    const lens = lensWith();
    const ctx = lens.beginRequest('GET', '/t');
    recordAt(lens, ctx, NOW, false);
    recordAt(lens, ctx, NOW + 1000, true);
    // An event whose start time bypassed the collector (e.g. added to the store directly).
    (lens.store.getEvents()[0] as { startedAt: number }).startedAt = NaN;
    for (const now of [NaN, Infinity, -Infinity, 1e300, -1e300, NOW]) {
      const tl = lens.snapshot(now).timeline;
      assert.ok(tl.buckets.length >= 1 && tl.buckets.length <= MAX_TIMELINE_BUCKETS, `now ${now}: ${tl.buckets.length}`);
      assert.equal(tl.buckets.reduce((n, b) => n + b.count, 0), 2, `now ${now}`);
    }
    lens.close();
  });

  it('the original resource-exhaustion reproductions run within a 64 MiB heap', () => {
    const core = require.resolve('@sqlorbit/core');
    const script = `
      const { SQLOrbit } = require(${JSON.stringify(core)});
      const out = [];
      for (const startedAt of [1e300, -1e300, 8.64e15 + 1, 36028797018963964, 0, 8.64e15]) {
        for (const failed of [false, true]) {
          const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
          lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'p', context: null });
          lens.record({ sql: 'SELECT 2', durationMs: 1, startedAt, engine: 'postgres', source: 'p', context: null, error: failed ? { code: '42703' } : undefined });
          out.push(lens.snapshot().timeline.buckets.length);
          lens.close();
        }
      }
      process.stdout.write(JSON.stringify(out));`;
    const stdout = execFileSync(process.execPath, ['--max-old-space-size=64', '-e', script], { encoding: 'utf8', timeout: 30_000 });
    const counts = JSON.parse(stdout) as number[];
    assert.equal(counts.length, 12);
    for (const n of counts) assert.ok(n >= 1 && n <= MAX_TIMELINE_BUCKETS, `${n} buckets`);
  });
});

describe('R-4: the HMAC fallback row is ungrouped failed executions', () => {
  it('names no single category, keeps the counts and the breakdown, and discloses no SQL', () => {
    const lens = new SQLOrbit({ enabled: true, slowQueryThresholdMs: 5 }, quiet, { NODE_ENV: 'test' });
    const ctx = lens.beginRequest('GET', '/h');
    // The module object itself: what sql/withheld.ts calls createHmac on.
    const crypto = require('node:crypto') as { createHmac: (...a: unknown[]) => unknown };
    const original = crypto.createHmac;
    try {
      crypto.createHmac = () => {
        throw new Error('hmac unavailable');
      };
      lens.record({ sql: 'SELECT secret_r4_marker FROM t', engine: 'postgres', source: 't', durationMs: 9, startedAt: NOW, error: { code: '42703' }, context: ctx });
      lens.record({ sql: "UPDATE t SET k = 'secret_r4_literal'", engine: 'mysql', source: 't', durationMs: 1, startedAt: NOW + 1, error: { errno: 1213, code: 'ER_LOCK_DEADLOCK' }, context: ctx });
    } finally {
      crypto.createHmac = original;
    }
    // A grouped failure next to it keeps the group wording.
    lens.record({ sql: 'SELECT other FROM t', engine: 'postgres', source: 't', durationMs: 1, startedAt: NOW + 2, error: { code: '42703' }, context: ctx });
    lens.endRequest(ctx, 500, '/h');
    const snap = lens.snapshot(NOW + 10);
    const ungrouped = snap.fingerprints.find((f) => f.sqlWithheld && !f.failureGroup)!;
    const grouped = snap.fingerprints.find((f) => f.sqlWithheld && f.failureGroup)!;
    assert.ok(ungrouped && grouped);
    assert.deepEqual([ungrouped.count, ungrouped.errorCount, ungrouped.errorCategories], [2, 2, { 'missing-object': 1, lock: 1 }]);
    assert.deepEqual([ctx.queryCount, ctx.errorCount, snap.summary.errorQueries], [3, 3, 3]);

    const errorWarning = snap.warnings.find((w) => w.kind === 'query-error' && w.fingerprint === ungrouped.fingerprint)!;
    assert.equal(errorWarning.title, 'Ungrouped failed executions');
    assert.match(errorWarning.explanation, /^2 retained failed executions that could not be assigned to a failure group \(ungrouped\)/);
    assert.match(errorWarning.explanation, /missing-object: 1, lock: 1/);
    assert.doesNotMatch(`${errorWarning.title} ${errorWarning.explanation} ${errorWarning.suggestion}`, /failure group (postgres|mysql|generic|sqlite) ·|Failed queries \(|ungrouped failures/);
    assert.match(errorWarning.suggestion ?? '', /different causes/);
    assert.ok(errorWarning.caveats.some((c) => /Ungrouped failed executions/.test(c)));
    assert.equal(errorWarning.evidence.occurrences, 2);

    const slowWarning = snap.warnings.find((w) => w.kind === 'slow-query' && w.fingerprint === ungrouped.fingerprint)!;
    assert.match(slowWarning.explanation, /failed executions that could not be assigned to a failure group \(ungrouped\) took/);
    assert.ok(slowWarning.caveats.some((c) => /Ungrouped failed executions/.test(c)));

    const groupedWarning = snap.warnings.find((w) => w.kind === 'query-error' && w.fingerprint === grouped.fingerprint)!;
    assert.equal(groupedWarning.title, 'Failed queries (missing-object)');
    assert.match(groupedWarning.explanation, /in the failure group postgres · SELECT · missing-object/);
    assert.ok(!groupedWarning.caveats.some((c) => /Ungrouped failed executions/.test(c)));

    assert.doesNotMatch(JSON.stringify([lens.store.getEvents().map((e) => ({ ...e, request: undefined })), snap, lens.fingerprint(ungrouped.fingerprint), lens.request(ctx.id)]), /secret_r4/);
    lens.close();
  });
});

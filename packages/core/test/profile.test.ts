import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { getHeapSnapshot } from 'node:v8';
import { PRODUCTION_PROFILE_DEFAULTS, SQLOrbit, SQLOrbitConfigError, normalizeSql, type SQLOrbitOptions } from '@sqlorbit/core';
import { silentLogger } from './helpers';

/**
 * Production readiness milestone M4: the production profile, restricted capture and the coverage indicator. Synthetic
 * SQL and markers only ("ZQ…" / "zq_…"); deterministic apart from the heap test, which keeps only reversed markers.
 */
const lensIn = (env: string, options: SQLOrbitOptions = {}) => new SQLOrbit(options, silentLogger, { NODE_ENV: env });
const dev = (options: SQLOrbitOptions = {}) => lensIn('test', { enabled: true, ...options });
const prod = (options: SQLOrbitOptions = {}) => dev({ profile: 'production', ...options });
const base = () => ({ durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'm4' });
const flat = (s: string): string => Buffer.from(s, 'utf8').toString('utf8');
const reverse = (s: string): string => [...s].reverse().join('');

async function heapText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of getHeapSnapshot()) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Everything an application or the dashboard can read about an instance. */
function outputs(lens: SQLOrbit): string {
  const snap = lens.snapshot();
  const details = snap.fingerprints.map((f) => lens.fingerprint(f.fingerprint));
  const requests = [...new Set(snap.warnings.flatMap((w) => w.evidence.samples.map((s) => s.requestId)).filter((id): id is string => !!id))].map((id) => lens.request(id));
  return JSON.stringify({ snap, details, requests, resources: lens.resources() });
}

describe('M4: profiles', () => {
  it('development (the default) keeps every pre-M4 default; overload protection is off (M4 decision)', () => {
    const o = dev().options;
    assert.equal(o.profile, 'development');
    assert.equal(o.capture, 'full');
    assert.deepEqual(
      [o.sampleRate, o.maxEvents, o.maxRequests, o.maxQueryLength, o.maxInputLength, o.maxRetainedBytes, o.maxPendingQueries, o.maxPendingAgeMs],
      [1, 5000, 2000, 2000, 50_000, 33_554_432, 10_000, 900_000],
    );
    assert.deepEqual(o.exceptionalCapture, { perSecond: 100, burst: 200 });
    assert.equal(o.overload.enabled, false);
    assert.equal(o.alwaysCaptureSlowAndFailed, true);
    assert.deepEqual(dev({ profile: 'development' }).options, o, 'an explicit "development" changes nothing');
  });

  it('production applies its documented defaults', () => {
    const o = prod().options;
    const P = PRODUCTION_PROFILE_DEFAULTS;
    assert.equal(o.profile, 'production');
    assert.equal(o.capture, 'restricted');
    assert.deepEqual(
      [o.sampleRate, o.maxEvents, o.maxRequests, o.maxQueryLength, o.maxInputLength, o.maxRetainedBytes, o.maxAnalysisBytes, o.maxPendingQueries, o.maxPendingAgeMs],
      [0.05, P.maxEvents, P.maxRequests, P.maxQueryLength, P.maxInputLength, P.maxRetainedBytes, P.maxRetainedBytes, P.maxPendingQueries, P.maxPendingAgeMs],
    );
    assert.deepEqual(o.exceptionalCapture, { perSecond: 10, burst: 50 });
    assert.equal(o.overload.enabled, true);
    assert.ok(Object.isFrozen(P) && Object.isFrozen(P.exceptionalCapture), 'the defaults cannot be changed at runtime');
  });

  it('an option set explicitly wins over the profile', () => {
    const o = prod({ sampleRate: 1, capture: 'full', maxEvents: 300, maxRetainedBytes: 2 * 1_048_576, overload: { enabled: false }, exceptionalCapture: { burst: 7 }, maxPendingAgeMs: 60_000 }).options;
    assert.deepEqual([o.sampleRate, o.capture, o.maxEvents, o.maxRetainedBytes, o.overload.enabled, o.exceptionalCapture.burst, o.exceptionalCapture.perSecond, o.maxPendingAgeMs], [1, 'full', 300, 2 * 1_048_576, false, 7, 10, 60_000]);
    assert.equal(dev({ capture: 'restricted' }).options.capture, 'restricted', 'restricted capture can be chosen without the profile');
    assert.equal(dev({ overload: { enabled: true } }).options.overload.enabled, true);
    // Raised entry limits raise the profile's byte budget as they raise the development one (1 KiB per entry).
    assert.equal(prod({ maxEvents: 100_000, maxRequests: 10_000 }).options.maxRetainedBytes, 1024 * 110_000);
  });

  it('never enables SQLOrbit: enabled and, outside development/test, allowInProduction are still required', () => {
    for (const env of ['production', 'staging', '']) {
      assert.equal(lensIn(env, { profile: 'production' }).enabled, false, `${env}: off by default`);
      assert.equal(lensIn(env, { profile: 'production', enabled: true }).enabled, false, `${env}: enabled alone is refused`);
      assert.equal(lensIn(env, { profile: 'production', allowInProduction: true }).enabled, false, `${env}: allowInProduction alone enables nothing`);
      assert.equal(lensIn(env, { profile: 'production', enabled: true, allowInProduction: true }).enabled, true, `${env}: both opt-ins`);
    }
    assert.equal(lensIn('test', { profile: 'production', enabled: false }).enabled, false);
    assert.equal(lensIn('test', { profile: 'production' }).enabled, true, 'nor disables it: in test it follows NODE_ENV as without a profile');
  });

  it('the startup warning says what is retained; unchanged for the development profile', () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => void warnings.push(m), error: () => undefined };
    new SQLOrbit({ enabled: true, allowInProduction: true }, logger, { NODE_ENV: 'production' });
    new SQLOrbit({ enabled: true, allowInProduction: true, profile: 'production' }, logger, { NODE_ENV: 'production' });
    assert.match(warnings[0] as string, /^SQLOrbit is enabled while NODE_ENV is "production" \(allowInProduction: true\)\. It records normalized SQL,/);
    assert.match(warnings[1] as string, /profile "production", capture "restricted"\)\. It records timings, statement types, route templates/);
    assert.doesNotMatch(warnings[1] as string, /normalized SQL/);
    // M5: an explicit capture: "full" under the production profile is a security-relevant deviation and is named as one.
    new SQLOrbit({ enabled: true, allowInProduction: true, profile: 'production', capture: 'full' }, logger, { NODE_ENV: 'production' });
    assert.match(warnings[2] as string, /capture: "full" overrides the profile's restricted capture: it records normalized SQL, request paths/);
    assert.doesNotMatch(warnings[2] as string, /serves them on its dashboard/);
  });

  it('validates profile and capture: fixed values only, never echoing a string; inherited values are ignored', () => {
    for (const v of ['Production', 'staging', '', ' production', 1, null, {}, true]) {
      assert.throws(() => dev({ profile: v as never }), SQLOrbitConfigError);
      assert.throws(() => dev({ capture: v as never }), SQLOrbitConfigError);
    }
    const err = (() => {
      try {
        dev({ capture: 'ZQcapturecanary' as never });
      } catch (e) {
        return e as Error;
      }
      return undefined;
    })();
    assert.ok(err && !err.message.includes('ZQ'), 'the rejected value is not in the message');
    const proto = Object.prototype as Record<string, unknown>;
    proto.profile = 'production';
    proto.capture = 'restricted';
    try {
      const o = dev().options;
      assert.deepEqual([o.profile, o.capture], ['development', 'full']);
    } finally {
      delete proto.profile;
      delete proto.capture;
    }
  });

  it('the production profile starts overload monitoring with the first query; close() stops it; development does not', () => {
    const p = prod();
    p.record({ ...base(), sql: 'SELECT 1' });
    assert.equal(p.resources().collection.monitoring, true);
    p.close();
    assert.equal(p.resources().collection.monitoring, false);
    const d = dev();
    d.record({ ...base(), sql: 'SELECT 1' });
    assert.equal(d.resources().collection.monitoring, false);
    d.close();
  });
});

describe('M4: restricted capture', () => {
  const SQL = (id: number | string) => `SELECT zq_secret_col, zq_other_col FROM zq_secret_table WHERE zq_owner = ${typeof id === 'number' ? id : `'${id}'`}`;

  it('retains no SQL text, no deterministic fingerprint and no request path; outputs hold none of them', () => {
    const lens = prod({ sampleRate: 1 });
    const ctx = lens.beginRequest('GET', '/zq-path-canary/42?token=ZQurlcanary');
    for (let i = 0; i < 6; i++) lens.record({ ...base(), sql: SQL(i), parameters: [`ZQparam${i}`], context: ctx });
    lens.endRequest(ctx, 200, undefined);
    const out = outputs(lens);
    const deterministic = normalizeSql(SQL(0), { dialect: 'postgres' }).fingerprint;
    for (const forbidden of ['zq_', 'ZQ', deterministic, 'zq-path-canary']) assert.ok(!out.includes(forbidden), `${forbidden} is not in any output`);
    const fp = lens.snapshot().fingerprints[0];
    assert.ok(fp);
    assert.match(fp.fingerprint, /^r[0-9a-f]{16}$/);
    assert.equal(fp.sql, '/* restricted capture: SQL not retained */');
    assert.equal(fp.statementType, 'SELECT');
    assert.equal(fp.count, 6, 'statements that differ only in a value share a row');
    assert.equal(ctx.path, '(path not retained)');
    assert.deepEqual(lens.snapshot().endpoints.map((e) => e.endpoint), ['GET (path not retained)']);
    assert.equal(lens.snapshot().config.capture, 'restricted');
    assert.equal(lens.store.fingerprintCount, 1, 'one retained shape, under its keyed fingerprint only');
  });

  it('keyed fingerprints group like deterministic ones within the process, and differ in another process', () => {
    const lens = prod({ sampleRate: 1 });
    lens.record({ ...base(), sql: SQL(1) });
    lens.record({ ...base(), sql: SQL(2) });
    lens.record({ ...base(), sql: 'SELECT zq_a FROM zq_b WHERE zq_c = 1' });
    const mine = lens.snapshot().fingerprints.map((f) => f.fingerprint).sort();
    assert.equal(mine.length, 2);
    const again = prod({ sampleRate: 1 });
    again.record({ ...base(), sql: SQL(3) });
    assert.ok(mine.includes(again.snapshot().fingerprints[0]?.fingerprint as string), 'stable within the process');
    const core = require.resolve('@sqlorbit/core');
    const script =
      `const { SQLOrbit } = require(${JSON.stringify(core)}); const l = new SQLOrbit({ enabled: true, profile: 'production', sampleRate: 1 }, { warn() {}, error() {} }, { NODE_ENV: 'test' });` +
      `l.record({ sql: ${JSON.stringify(SQL(1))}, durationMs: 1, source: 't', engine: 'postgres' }); process.stdout.write(l.snapshot().fingerprints[0].fingerprint); l.close();`;
    const run = spawnSync(process.execPath, ['-e', script], { timeout: 15_000, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^r[0-9a-f]{16}$/);
    assert.ok(!mine.includes(run.stdout), 'another process cannot reproduce the fingerprint');
  });

  it('keeps the diagnostics: slow, failed (category only), N+1 and repeated-identical on a sampled request, route templates', () => {
    const lens = prod({ sampleRate: 1, slowQueryThresholdMs: 100 });
    const ctx = lens.beginRequest('GET', '/orders/ZQ1');
    for (let i = 0; i < 6; i++) lens.record({ ...base(), sql: 'SELECT * FROM zq_items WHERE order_id = $1', parameters: [i], context: ctx });
    for (let i = 0; i < 6; i++) lens.record({ ...base(), sql: 'SELECT * FROM zq_config WHERE k = $1', parameters: ['same'], context: ctx });
    lens.record({ ...base(), durationMs: 250, sql: 'SELECT * FROM zq_slow', context: ctx });
    const error = Object.assign(new Error('duplicate key value ZQerrorcanary'), { code: '23505', constraint: 'zq_constraint' });
    lens.record({ ...base(), sql: "INSERT INTO zq_t VALUES ('ZQ')", error, context: ctx });
    lens.endRequest(ctx, 500, '/orders/:id');
    const snap = lens.snapshot();
    const kinds = snap.warnings.map((w) => w.kind).sort();
    assert.deepEqual(kinds, ['possible-n-plus-one', 'query-error', 'repeated-identical-query', 'slow-query']);
    assert.equal(snap.summary.slowQueries, 1);
    assert.equal(snap.summary.errorQueries, 1);
    assert.deepEqual(snap.endpoints.map((e) => e.endpoint), ['GET /orders/:id'], 'the reported route template is kept');
    const failed = lens.fingerprint(snap.fingerprints.find((f) => f.sqlWithheld)?.fingerprint as string);
    assert.deepEqual(Object.keys(failed?.executions[0]?.error ?? {}).sort(), ['category', 'message'], 'no driver code, errno or SQLSTATE');
    assert.equal(failed?.executions[0]?.error?.category, 'constraint');
    assert.ok(!outputs(lens).match(/zq_|ZQ|23505/));
    const requestId = snap.warnings[0]?.evidence.samples[0]?.requestId as string;
    assert.equal(lens.request(requestId)?.request.endpoint, 'GET /orders/:id', 'request details stay available');
  });

  it('nPlusOne.ignore matches the SQL and the deterministic fingerprint at record time; pagination is still recognized', () => {
    const ignoredSql = 'SELECT * FROM zq_audit WHERE id = $1';
    const lens = prod({ sampleRate: 1, nPlusOne: { ignore: ['zq_audit', normalizeSql('SELECT * FROM zq_by_fp WHERE id = $1', { dialect: 'postgres' }).fingerprint] } });
    const ctx = lens.beginRequest('GET', '/x');
    for (let i = 0; i < 6; i++) lens.record({ ...base(), sql: ignoredSql, parameters: [i], context: ctx });
    for (let i = 0; i < 6; i++) lens.record({ ...base(), sql: 'SELECT * FROM zq_by_fp WHERE id = $1', parameters: [i], context: ctx });
    for (let i = 0; i < 6; i++) lens.record({ ...base(), sql: `SELECT * FROM zq_pages ORDER BY id LIMIT 10 OFFSET ${i * 10}`, context: ctx });
    lens.endRequest(ctx, 200, '/x');
    assert.equal(lens.snapshot().warnings.filter((w) => w.kind === 'possible-n-plus-one').length, 0);
  });

  it('retains fewer accounted bytes than full capture for the same long statements', () => {
    const long = (i: number) => `SELECT ${Array.from({ length: 60 }, (_, c) => `zq_column_${i}_${c}`).join(', ')} FROM zq_t${i}`;
    const full = dev({ capture: 'full' });
    const restricted = dev({ capture: 'restricted' });
    for (let i = 0; i < 200; i++) {
      full.record({ ...base(), sql: long(i) });
      restricted.record({ ...base(), sql: long(i) });
    }
    assert.ok(restricted.resources().retainedBytes * 3 < full.resources().retainedBytes, `${restricted.resources().retainedBytes} vs ${full.resources().retainedBytes}`);
  });

  it('keeps no table name, statement text or request path reachable after the application dropped them', async () => {
    const lens = prod({ sampleRate: 1 });
    const reversed: string[] = [];
    const mark = (name: string): string => {
      const m = `zq${name}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      reversed.push(flat(reverse(m)));
      return m;
    };
    ((): void => {
      const ctx = lens.beginRequest('GET', flat(`/${mark('pathseg')}/7?q=${mark('query')}`));
      lens.record({ ...base(), sql: flat(`SELECT ${mark('column')} FROM ${mark('table')} WHERE id = $1`), parameters: [1], context: ctx });
      lens.record({ ...base(), sql: flat(`SELECT * FROM ${mark('paged')} ORDER BY id LIMIT 10 OFFSET 20`), context: ctx });
      lens.endRequest(ctx, 200, undefined);
      lens.snapshot();
    })();
    await new Promise((resolve) => setImmediate(resolve));
    const heap = await heapText();
    for (const r of reversed) assert.ok(!heap.includes(reverse(r)), `${reverse(r).slice(0, 12)}… is not reachable`);
    assert.equal(lens.resources().retainedEvents, 2, 'the events themselves are retained');
    lens.close();
  });
});

describe('M4: diagnostic coverage', () => {
  it('complete when nothing was left out; fixed labels only, in resources() and the snapshot', () => {
    const lens = dev();
    lens.record({ ...base(), sql: 'SELECT 1' });
    assert.deepEqual(lens.resources().coverage, { complete: true, gaps: [], profile: 'development', capture: 'full', sampleRate: 1 });
    assert.deepEqual(lens.snapshot().coverage, lens.resources().coverage);
  });

  it('names each reason the data is incomplete', () => {
    const lens = dev({ sampleRate: 0, maxEvents: 2, exceptionalCapture: { perSecond: 1, burst: 1 }, slowQueryThresholdMs: 10 });
    for (let i = 0; i < 3; i++) lens.record({ ...base(), durationMs: 50, sql: 'SELECT 1' });
    assert.deepEqual(lens.resources().coverage.gaps, ['sampling', 'exceptional-skipped']);
    const sampled = dev({ maxEvents: 2 });
    for (let i = 0; i < 3; i++) sampled.record({ ...base(), sql: 'SELECT 1' });
    assert.deepEqual(sampled.resources().coverage.gaps, ['events-evicted']);
    const now = Date.now();
    const high = { eventLoopDelayMs: 5000, heapUsedRatio: 0.1, queriesPerSecond: 1 };
    for (let i = 0; i < 3; i++) sampled.overload.check(high, now + i);
    sampled.record({ ...base(), sql: 'SELECT 1' });
    assert.deepEqual(sampled.resources().coverage.gaps, ['events-evicted', 'suspended', 'dropped-while-suspended']);
    assert.equal(sampled.snapshot().coverage.complete, false);
  });

  it('a partial analysis is a gap of the snapshot only; reset() clears what the counters reported', () => {
    const lens = dev({ maxEvents: 20_000, maxRequests: 2000, maxAnalysisBytes: 1_048_576 });
    for (let i = 0; i < 2000; i++) lens.record({ ...base(), sql: `SELECT * FROM t${i}` });
    assert.equal(lens.resources().coverage.complete, true);
    assert.deepEqual(lens.snapshot().coverage.gaps, ['analysis-partial']);
    const small = dev({ maxEvents: 1 });
    small.record({ ...base(), sql: 'SELECT 1' });
    small.record({ ...base(), sql: 'SELECT 2' });
    assert.equal(small.resources().coverage.complete, false);
    small.reset();
    assert.equal(small.resources().coverage.complete, true);
    assert.deepEqual(prod().resources().coverage.gaps, ['sampling'], 'a sampled profile is never complete');
  });
});

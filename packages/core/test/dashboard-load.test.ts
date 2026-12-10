import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { API_RATE_LIMIT, DashboardHandler, SNAPSHOT_MAX_AGE_MS, type DashboardRequest, type DashboardRoute, type SQLOrbit } from '@sqlorbit/core';
import { makeLens, record } from './helpers';

/**
 * SEC4-07 / P1: snapshot reuse and the per-principal rate limit of the diagnostic API.
 * Time is controlled through the handler's `now` option; no test sleeps.
 */
const TOKEN = randomBytes(32).toString('base64url');
const assets = { get: () => undefined };

function req(route: DashboardRoute, extra: Partial<DashboardRequest> = {}): DashboardRequest {
  return { route, basePath: '/__sqlorbit', headers: { host: 'localhost:3000' }, secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, ...extra };
}
const bearer = (address = '127.0.0.1', token = TOKEN): Partial<DashboardRequest> => ({ headers: { host: 'localhost:3000', authorization: `Bearer ${token}` }, remoteAddress: address });

/** A handler on a controlled clock, counting how often the snapshot is built. */
function setup(options: { lens?: SQLOrbit; apiRateLimit?: { burst?: number; perSecond?: number }; authorize?: (r: unknown) => boolean; allowRemote?: boolean } = {}) {
  const lens = options.lens ?? makeLens();
  const clock = { now: 1_000_000 };
  const builds = { count: 0 };
  const original = lens.snapshot.bind(lens);
  lens.snapshot = (now?: number) => {
    builds.count++;
    return original(now);
  };
  const auth = options.authorize ? { token: TOKEN, authorize: options.authorize } : { token: TOKEN };
  const handler = new DashboardHandler(lens, { auth, assets, now: () => clock.now, apiRateLimit: options.apiRateLimit ?? { burst: 1000, perSecond: 1000 }, allowRemote: options.allowRemote });
  return { lens, clock, builds, handler };
}

async function login(handler: DashboardHandler, address = '127.0.0.1'): Promise<string> {
  const res = await handler.handle(req('login-submit', { body: { token: TOKEN }, remoteAddress: address }));
  assert.equal(res.status, 303);
  return (res.cookies?.[0] ?? '').split(';')[0] as string;
}
const withCookie = (cookie: string, address = '127.0.0.1'): Partial<DashboardRequest> => ({ headers: { host: 'localhost:3000', cookie }, remoteAddress: address });
const json = (body: string | Buffer) => JSON.parse(body.toString()) as { summary: { totalQueries: number }; fingerprints: Array<{ fingerprint: string; sql: string }> };

describe('dashboard snapshot reuse (SEC4-07)', () => {
  it('serves authenticated requests and reuses one snapshot within the window, while queries keep being recorded', async () => {
    const { lens, clock, builds, handler } = setup();
    record(lens, 'SELECT * FROM a WHERE id = ?', { params: [1] });
    const first = await handler.handle(req('api-snapshot', bearer()));
    assert.equal(first.status, 200);
    assert.equal(json(first.body).summary.totalQueries, 1);
    // Collection continues while the snapshot is reused.
    record(lens, 'SELECT * FROM b WHERE id = ?', { params: [2] });
    clock.now += SNAPSHOT_MAX_AGE_MS - 1;
    const second = await handler.handle(req('api-snapshot', bearer()));
    assert.equal(second.body, first.body, 'the same cached body');
    assert.equal(builds.count, 1);
    assert.equal(lens.store.eventCount, 2);
    // Expired: rebuilt with the new data.
    clock.now += 1;
    const third = await handler.handle(req('api-snapshot', bearer()));
    assert.equal(builds.count, 2);
    assert.equal(json(third.body).summary.totalQueries, 2);
  });

  it('builds once for many simultaneous requests from several clients', async () => {
    const { lens, builds, handler } = setup();
    record(lens, 'SELECT 1');
    const cookie = await login(handler);
    const responses = await Promise.all(
      Array.from({ length: 30 }, (_, i) => handler.handle(req('api-snapshot', i % 2 ? withCookie(cookie) : bearer(`10.0.0.${i}`)))),
    );
    assert.ok(responses.every((r) => r.status === 200));
    assert.equal(builds.count, 1);
  });

  it('rebuilds immediately after a reset, so cleared data is never shown', async () => {
    const { lens, builds, handler } = setup();
    record(lens, 'SELECT * FROM secret_table');
    await handler.handle(req('api-snapshot', bearer()));
    const reset = await handler.handle(req('api-reset', { ...bearer(), headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}`, 'x-sqlorbit-csrf': '1' } }));
    assert.equal(reset.status, 200);
    const after = await handler.handle(req('api-snapshot', bearer()));
    assert.equal(builds.count, 2);
    assert.equal(json(after.body).summary.totalQueries, 0);
    // A reset by the application itself invalidates it too.
    record(lens, 'SELECT 1');
    await handler.handle(req('api-snapshot', bearer()));
    lens.reset();
    assert.equal(json((await handler.handle(req('api-snapshot', bearer()))).body).summary.totalQueries, 0);
  });

  it('keeps independent SQLOrbit instances isolated', async () => {
    const a = setup();
    const b = setup();
    record(a.lens, 'SELECT * FROM only_in_a');
    record(b.lens, 'SELECT * FROM only_in_b');
    const fromA = (await a.handler.handle(req('api-snapshot', bearer()))).body.toString();
    const fromB = (await b.handler.handle(req('api-snapshot', bearer()))).body.toString();
    assert.ok(fromA.includes('only_in_a') && !fromA.includes('only_in_b'));
    assert.ok(fromB.includes('only_in_b') && !fromB.includes('only_in_a'));
    assert.equal(a.builds.count, 1);
    assert.equal(b.builds.count, 1);
  });

  it('never builds or serves diagnostics for unauthenticated or unauthorized requests, before or after a snapshot is cached', async () => {
    const denied = { allowed: false };
    const { lens, builds, handler } = setup({ authorize: () => !denied.allowed });
    record(lens, 'SELECT * FROM cached_table');
    // Before anything is cached: no build happens for rejected requests.
    for (const extra of [{}, bearer('127.0.0.1', `${TOKEN}x`), withCookie('sqlorbit_session=forged')]) {
      const res = await handler.handle(req('api-snapshot', extra));
      assert.equal(res.status, 401);
      assert.ok(!res.body.toString().includes('cached_table'));
    }
    assert.equal(builds.count, 0, 'rejected requests cannot populate the cache');
    // Cached by an authorized request; rejected requests still get nothing.
    assert.equal((await handler.handle(req('api-snapshot', bearer()))).status, 200);
    for (const extra of [{}, bearer('127.0.0.1', `${TOKEN}x`)]) {
      const res = await handler.handle(req('api-snapshot', extra));
      assert.equal(res.status, 401);
      assert.ok(!res.body.toString().includes('cached_table'));
    }
    denied.allowed = true; // the application's authorize now refuses
    const forbidden = await handler.handle(req('api-snapshot', bearer()));
    assert.equal(forbidden.status, 403);
    assert.ok(!forbidden.body.toString().includes('cached_table'));
    assert.equal(builds.count, 1);
  });

  it('keeps no-store and the security headers on cached responses', async () => {
    const { lens, handler } = setup();
    record(lens, 'SELECT 1');
    await handler.handle(req('api-snapshot', bearer()));
    const cached = await handler.handle(req('api-snapshot', bearer()));
    assert.equal(cached.headers['Cache-Control'], 'no-store, max-age=0');
    assert.equal(cached.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(cached.headers['Content-Security-Policy'], "default-src 'none'; frame-ancestors 'none'");
    assert.equal(cached.headers['Content-Type'], 'application/json; charset=utf-8');
  });

  it('serves fingerprint details from the same analysis within the window, and from new data after it', async () => {
    const { lens, clock, handler } = setup();
    record(lens, 'SELECT * FROM t WHERE id = ?', { params: [1] });
    const fp = json((await handler.handle(req('api-snapshot', bearer()))).body).fingerprints[0]!.fingerprint;
    record(lens, 'SELECT * FROM t WHERE id = ?', { params: [2] });
    const count = async () => (JSON.parse((await handler.handle(req('api-fingerprint', { ...bearer(), param: fp }))).body.toString()) as { stats: { count: number } }).stats.count;
    assert.equal(await count(), 1, 'consistent with the snapshot shown');
    clock.now += SNAPSHOT_MAX_AGE_MS;
    assert.equal(await count(), 2);
  });

  it('releases the cached snapshot on close and caches nothing afterwards', async () => {
    const { lens, builds, handler } = setup();
    record(lens, 'SELECT 1');
    await handler.handle(req('api-snapshot', bearer()));
    const internal = handler as unknown as { snapshotCache: unknown; apiLimiter: { size: number } };
    assert.ok(internal.snapshotCache);
    assert.ok(internal.apiLimiter.size > 0);
    lens.close();
    assert.equal(internal.snapshotCache, undefined);
    assert.equal(internal.apiLimiter.size, 0);
    // A closed handler serves nothing (G1-07): no snapshot is built or cached.
    assert.equal((await handler.handle(req('api-snapshot', bearer()))).status, 404);
    assert.equal(internal.snapshotCache, undefined);
    assert.equal(builds.count, 1);
  });

  it('isolates dashboard failures: a failing snapshot returns 500, is not cached, and recording goes on', async () => {
    const { lens, handler } = setup();
    const original = lens.snapshot;
    lens.snapshot = () => {
      throw new Error('analysis failed');
    };
    const failed = await handler.handle(req('api-snapshot', bearer()));
    assert.equal(failed.status, 500);
    assert.equal(failed.body, '{"error":"internal_error"}');
    record(lens, 'SELECT 1');
    assert.equal(lens.store.eventCount, 1);
    lens.snapshot = original;
    assert.equal((await handler.handle(req('api-snapshot', bearer()))).status, 200);
  });

  it('rejects an invalid reuse window', () => {
    assert.throws(() => new DashboardHandler(makeLens(), { auth: { token: TOKEN }, assets, snapshotMaxAgeMs: -1 }));
    assert.throws(() => new DashboardHandler(makeLens(), { auth: { token: TOKEN }, assets, apiRateLimit: { burst: 0 } }));
    assert.throws(() => new DashboardHandler(makeLens(), { auth: { token: TOKEN }, assets, apiRateLimit: { perSecond: 0 } }));
  });
});

describe('diagnostic API rate limit per principal (SEC4-07)', () => {
  const limit = { burst: 5, perSecond: 1 };

  it('allows a burst, then answers 429 with Retry-After and the security headers, and refills over time', async () => {
    const { clock, handler } = setup({ apiRateLimit: limit });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await handler.handle(req('api-snapshot', bearer()))).status);
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429, 429]);
    const limited = await handler.handle(req('api-request', { ...bearer(), param: 'abcd-1' }));
    assert.equal(limited.status, 429, 'details share the budget');
    assert.equal(limited.headers['Retry-After'], '1');
    assert.equal(limited.headers['Cache-Control'], 'no-store, max-age=0');
    assert.equal(limited.body, '{"error":"too_many_requests"}');
    clock.now += 1000;
    assert.equal((await handler.handle(req('api-snapshot', bearer()))).status, 200);
    assert.equal((await handler.handle(req('api-snapshot', bearer()))).status, 429);
  });

  it('limits each principal separately: one client cannot deny service to another', async () => {
    const { handler } = setup({ apiRateLimit: limit });
    const alice = await login(handler);
    const bob = await login(handler);
    for (let i = 0; i < 5; i++) await handler.handle(req('api-snapshot', withCookie(alice)));
    assert.equal((await handler.handle(req('api-snapshot', withCookie(alice)))).status, 429);
    // Another session on the same address, and a bearer client elsewhere, are unaffected.
    assert.equal((await handler.handle(req('api-snapshot', withCookie(bob)))).status, 200);
    assert.equal((await handler.handle(req('api-snapshot', bearer('192.0.2.9')))).status, 200);
  });

  it('cannot be bypassed by forged cookies, extra headers, or address variations inside one /64', async () => {
    // allowRemote: the X-Forwarded-For attempt would otherwise be refused as proxied (SA-02) before the limit.
    const { handler } = setup({ apiRateLimit: limit, allowRemote: true });
    for (let i = 0; i < 5; i++) await handler.handle(req('api-snapshot', bearer('2001:db8::1')));
    const attempts: Array<Partial<DashboardRequest>> = [
      bearer('2001:db8::1'),
      bearer('2001:db8::abcd'), // same /64
      { headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}`, cookie: 'sqlorbit_session=forged', 'x-forwarded-for': '203.0.113.1' }, remoteAddress: '2001:db8::2' },
    ];
    for (const extra of attempts) assert.equal((await handler.handle(req('api-snapshot', extra))).status, 429);
  });

  it('does not count unauthenticated requests against the budget, and does not limit pages or assets', async () => {
    const { handler } = setup({ apiRateLimit: limit });
    for (let i = 0; i < 50; i++) assert.equal((await handler.handle(req('api-snapshot', { remoteAddress: '127.0.0.1' }))).status, 401);
    for (let i = 0; i < 5; i++) assert.equal((await handler.handle(req('api-snapshot', bearer()))).status, 200, 'full budget left');
    for (let i = 0; i < 20; i++) assert.notEqual((await handler.handle(req('index', bearer()))).status, 429);
  });

  it('applies the documented defaults', async () => {
    const lens = makeLens();
    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets });
    const statuses: number[] = [];
    for (let i = 0; i < API_RATE_LIMIT.burst + 1; i++) statuses.push((await handler.handle(req('api-snapshot', bearer()))).status);
    assert.equal(statuses.filter((s) => s === 200).length, API_RATE_LIMIT.burst);
    assert.equal(statuses.at(-1), 429);
  });
});

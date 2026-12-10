import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { clientKey, DashboardHandler, LoginRateLimiter, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { makeLens } from './helpers';

/**
 * SEC4-06 / P4: filling the login limiter's address table must not unlock an address or refresh
 * its budget, while memory stays bounded. Time is controlled through the handler's clock.
 */
const TOKEN = randomBytes(32).toString('base64url');
const WINDOW_MS = 15 * 60 * 1000;
const TABLE = 1000;
const assets = { get: () => ({ contentType: 'text/html; charset=utf-8', body: Buffer.from('<html></html>') }) };

function req(route: DashboardRoute, extra: Partial<DashboardRequest> = {}): DashboardRequest {
  return { route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, ...extra, headers: { host: 'localhost:3000', ...extra.headers } };
}

/** Distinct IPv4 addresses, one rate-limit key each. */
const addr = (i: number) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;

function setup(maxFailedLogins = 3, allowRemote = false) {
  const clock = { t: 1_700_000_000_000 };
  const handler = new DashboardHandler(makeLens(), {
    auth: { token: TOKEN, maxFailedLogins },
    assets,
    now: () => clock.t,
    apiRateLimit: { burst: 10_000, perSecond: 10_000 },
    allowRemote,
  });
  const login = (remoteAddress: string | undefined, token: unknown = 'wrong', headers: Record<string, string> = {}) =>
    handler.handle(req('login-submit', { body: { token }, remoteAddress, headers: { accept: 'application/json', ...headers } }));
  const bearer = (remoteAddress: string, token: string) =>
    handler.handle(req('api-snapshot', { remoteAddress, headers: { authorization: `Bearer ${token}` } }));
  /** One failed login from each of `count` new addresses, starting at `from`. */
  const fill = async (count: number, from = 1) => {
    for (let i = from; i < from + count; i++) assert.equal((await login(addr(i))).status, 401);
  };
  return { clock, handler, login, bearer, fill };
}

describe('login limiter saturation (SEC4-06)', () => {
  it('a locked address stays locked after 1 000 other addresses fail once each (the reported bypass)', async () => {
    const { login, bearer, fill } = setup();
    for (let i = 0; i < 3; i++) assert.equal((await login('203.0.113.7')).status, 401);
    assert.equal((await login('203.0.113.7', TOKEN)).status, 429);
    await fill(TABLE);
    // Before the fix the locked entry was the oldest and was evicted: the right token then got 200.
    assert.equal((await login('203.0.113.7', TOKEN)).status, 429);
    assert.equal((await login('203.0.113.7')).status, 429);
    assert.equal((await bearer('203.0.113.7', TOKEN)).status, 429);
  });

  it('an address part-way through its budget does not get a fresh one when the table fills', async () => {
    const { login, fill } = setup();
    await login('203.0.113.8');
    await login('203.0.113.8');
    await fill(TABLE);
    assert.equal((await login('203.0.113.8')).status, 401);
    assert.equal((await login('203.0.113.8', TOKEN)).status, 429);
  });

  it('beyond 1 000 addresses, new addresses share their network budget; tracked addresses and sessions keep working', async () => {
    const { handler, login, fill } = setup();
    const session = (await login('127.0.0.1', TOKEN)).cookies?.[0]?.split(';')[0] ?? '';
    await fill(TABLE);
    // Three failures from three different untracked addresses in one /24 use up that network's budget.
    for (let i = 0; i < 3; i++) assert.equal((await login(`198.51.100.${i + 1}`)).status, 401);
    const refused = await login('198.51.100.200', TOKEN);
    assert.equal(refused.status, 429);
    assert.deepEqual(JSON.parse(String(refused.body)), { error: 'locked' });
    const retryAfter = Number(refused.headers['Retry-After']);
    assert.ok(retryAfter > 0 && retryAfter <= WINDOW_MS / 1000);
    assert.equal(refused.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(refused.headers['Cache-Control'], 'no-store, max-age=0');
    // A tracked address with budget left still logs in, and a valid session is never throttled.
    assert.equal((await login(addr(1), TOKEN)).status, 200);
    assert.equal((await handler.handle(req('api-snapshot', { remoteAddress: '198.51.100.200', headers: { cookie: session } }))).status, 200);
  });

  it('no eviction order unlocks an entry: oldest, middle or newest, under a sustained flood', () => {
    const limiter = new LoginRateLimiter(3, WINDOW_MS, 5);
    const now = 1_000;
    const lock = (a: string) => {
      for (let i = 0; i < 3; i++) limiter.recordFailure(a, now);
    };
    lock('192.0.2.1'); // oldest
    limiter.recordFailure('192.0.2.2', now);
    lock('192.0.2.3'); // middle
    limiter.recordFailure('192.0.2.4', now);
    lock('192.0.2.5'); // newest
    for (let i = 1; i <= 10_000; i++) {
      const a = addr(i);
      if (!limiter.isLocked(a, now)) limiter.recordFailure(a, now);
    }
    for (const a of ['192.0.2.1', '192.0.2.3', '192.0.2.5']) assert.equal(limiter.isLocked(a, now), true, a);
    assert.equal(limiter.isLocked('192.0.2.2', now), false);
    assert.equal(limiter.size, 5);
    // Untracked addresses count against their network (SA-02): the flooded /24s are refused, other networks are not.
    assert.equal(limiter.isLocked('10.0.5.250', now), true);
    assert.equal(limiter.isLocked('203.0.113.99', now), false);
  });

  it('expired lockouts are reclaimed: the address and new addresses can log in again', async () => {
    const { clock, login, fill } = setup();
    for (let i = 0; i < 3; i++) await login('203.0.113.7');
    await fill(TABLE);
    for (let i = 0; i < 3; i++) await login(`198.51.100.${i + 1}`);
    assert.equal((await login('198.51.100.50', TOKEN)).status, 429);
    clock.t += WINDOW_MS - 1;
    assert.equal((await login('203.0.113.7', TOKEN)).status, 429);
    assert.equal((await login('198.51.100.50', TOKEN)).status, 429);
    clock.t += 1;
    assert.equal((await login('203.0.113.7', TOKEN)).status, 200);
    assert.equal((await login('198.51.100.50', TOKEN)).status, 200);
  });

  it('Retry-After counts down to the end of the window, and the right token works exactly then', async () => {
    const { clock, login } = setup();
    for (let i = 0; i < 3; i++) await login('203.0.113.7');
    clock.t += 1_000;
    assert.equal((await login('203.0.113.7', TOKEN)).headers['Retry-After'], String(WINDOW_MS / 1000 - 1));
    clock.t += WINDOW_MS - 2_000;
    assert.equal((await login('203.0.113.7', TOKEN)).headers['Retry-After'], '1');
    clock.t += 1_000;
    assert.equal((await login('203.0.113.7', TOKEN)).status, 200);
  });

  it('concurrent failed attempts from one address are counted exactly', async () => {
    const lens = makeLens();
    // An asynchronous authorize() makes every request yield before the limiter runs.
    const handler = new DashboardHandler(lens, { auth: { token: TOKEN, maxFailedLogins: 3, authorize: async () => true }, assets });
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        handler.handle(req(i % 2 ? 'login-submit' : 'api-snapshot', {
          remoteAddress: '203.0.113.9',
          body: { token: 'wrong' },
          headers: i % 2 ? { accept: 'application/json' } : { authorization: 'Bearer wrong' },
        })),
      ),
    );
    assert.equal(results.filter((r) => r.status === 401).length, 3);
    assert.equal(results.filter((r) => r.status === 429).length, 37);
  });

  it('a shared address has one budget: a lockout there refuses everyone on it until the window ends', async () => {
    const { clock, handler, login } = setup();
    const session = (await login('203.0.113.10', TOKEN)).cookies?.[0]?.split(';')[0] ?? '';
    for (let i = 0; i < 3; i++) await login('203.0.113.10');
    assert.equal((await login('203.0.113.10', TOKEN)).status, 429);
    // The user who logged in before the lockout keeps working from the same address.
    assert.equal((await handler.handle(req('api-snapshot', { remoteAddress: '203.0.113.10', headers: { cookie: session } }))).status, 200);
    clock.t += WINDOW_MS;
    assert.equal((await login('203.0.113.10', TOKEN)).status, 200);
  });

  it('missing and overlong client identifiers share one key; keys stay small', async () => {
    assert.equal(clientKey(undefined), 'unknown');
    assert.equal(clientKey(''), 'unknown');
    assert.equal(clientKey('x'.repeat(65)), 'unknown');
    assert.equal(clientKey(`203.0.113.7, ${'10.0.0.1, '.repeat(10)}`), 'unknown');
    assert.equal(clientKey(' 10.0.0.7 '), '10.0.0.7');
    assert.equal(clientKey('Client-A'), 'client-a', 'a short custom identifier from clientAddress keeps its own key');
    const { login } = setup();
    for (let i = 0; i < 3; i++) assert.equal((await login(`${'x'.repeat(100)}-${i}`)).status, 401);
    assert.equal((await login(`${'y'.repeat(100)}`, TOKEN)).status, 429);
    assert.equal((await login(undefined, TOKEN)).status, 429);
    assert.equal((await login('203.0.113.7', TOKEN)).status, 200);
  });

  it('forged identifiers, however many, are bounded by the table and the shared budget', async () => {
    const { login } = setup();
    for (let i = 0; i < 3; i++) await login('203.0.113.7');
    for (let i = 0; i < TABLE + 2; i++) await login(`forged-${i}`);
    assert.equal((await login('forged-new', TOKEN)).status, 429);
    assert.equal((await login('203.0.113.7', TOKEN)).status, 429);
  });

  it('forwarded-address headers are never read by the handler', async () => {
    // A forwarding header marks the request as proxied, which needs allowRemote (SA-02).
    const { login } = setup(3, true);
    for (let i = 0; i < 3; i++) await login('203.0.113.7', 'wrong', { 'x-forwarded-for': `198.51.100.${i}`, 'x-real-ip': `198.51.100.${i}` });
    assert.equal((await login('203.0.113.7', TOKEN, { 'x-forwarded-for': '198.51.100.99' })).status, 429);
  });

  it('malformed login requests count as failures and never error', async () => {
    const { handler, login } = setup(10);
    const bodies: unknown[] = [undefined, '', 'token=', '{not json', '[]', 'null', { token: 123 }, { token: '' }, { token: 'x'.repeat(5_000) }, { token: [TOKEN] }];
    for (const body of bodies) {
      const res = await handler.handle(req('login-submit', { body, remoteAddress: '203.0.113.11', headers: { accept: 'application/json' } }));
      assert.equal(res.status, 401, JSON.stringify(body)?.slice(0, 40));
    }
    assert.equal((await login('203.0.113.11', TOKEN)).status, 429);
  });

  it('memory stays bounded under sustained attempts from ever-new addresses', () => {
    const limiter = new LoginRateLimiter(3, WINDOW_MS);
    let now = 0;
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 20_000; i++) {
        const a = addr(round * 20_000 + i);
        if (!limiter.isLocked(a, now)) limiter.recordFailure(a, now);
        assert.ok(limiter.size <= TABLE);
      }
      assert.equal(limiter.size, TABLE);
      now += WINDOW_MS; // every window ends: the next round finds the table reclaimable
    }
    now += WINDOW_MS;
    limiter.isLocked('192.0.2.1', now);
    assert.equal(limiter.size, 0);
  });

  it('separate handlers have separate limiters', async () => {
    const a = setup();
    const b = setup();
    for (let i = 0; i < 3; i++) await a.login('203.0.113.7');
    await a.fill(TABLE);
    for (let i = 0; i < 3; i++) await a.login(`198.51.100.${i + 1}`);
    assert.equal((await a.login('198.51.100.60', TOKEN)).status, 429);
    assert.equal((await b.login('203.0.113.7', TOKEN)).status, 200);
    assert.equal((await b.login('198.51.100.60', TOKEN)).status, 200);
  });

  it('Host validation still runs first: refused hosts spend no budget; refusals keep the security headers', async () => {
    const { handler, login } = setup();
    for (let i = 0; i < 10; i++) {
      const res = await handler.handle(req('login-submit', { body: { token: 'wrong' }, remoteAddress: '203.0.113.12', headers: { host: 'attacker.example' } }));
      assert.equal(res.status, 403);
      assert.deepEqual(JSON.parse(String(res.body)), { error: 'host_not_allowed' });
      assert.equal(res.headers['X-Frame-Options'], 'DENY');
    }
    assert.equal((await login('203.0.113.12', TOKEN)).status, 200);
  });
});

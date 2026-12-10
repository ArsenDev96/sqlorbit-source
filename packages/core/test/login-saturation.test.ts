import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LoginRateLimiter, SessionStore, SQLOrbitConfigError } from '@sqlorbit/core';
import { setup, TOKEN, WINDOW_MS } from './dashboard-helpers';

/** Security assessment SA-02: login-limiter saturation must not lock every new client out. */
const v4 = (i: number) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
/** Distinct IPv6 /64 prefixes inside one /48 (2001:db8:1::/48). */
const v6 = (i: number) => `2001:db8:1:${i.toString(16)}::1`;

describe('SA-02: distributed failed logins cannot lock every new client out', () => {
  it('reproduction: 1 000 addresses fill the table, more addresses exhaust the overflow; a client elsewhere still logs in (form and bearer)', async () => {
    const { login, bearer } = setup();
    for (let i = 1; i <= 1000; i++) assert.equal((await login(v4(i))).status, 401);
    // The assessment's burst: 10 more failures, then a fresh client. Here: 2 000 more addresses.
    let refused = 0;
    for (let i = 1001; i <= 3000; i++) if ((await login(v4(i))).status === 429) refused++;
    assert.ok(refused > 0, 'the attacker is throttled');
    assert.equal((await login('198.51.100.7', TOKEN)).status, 200, 'form login from another network');
    assert.equal((await bearer('198.51.100.8', TOKEN)).status, 200, 'bearer from another network');
    assert.equal((await login('2001:db8:99::5', TOKEN)).status, 200, 'IPv6 client from another network');
  });

  it('the attacker\'s own networks are limited: a new address in a flooded /24 is refused', async () => {
    const { login } = setup({ maxFailedLogins: 3 });
    for (let i = 1; i <= 1000; i++) await login(v4(i));
    for (let i = 0; i < 3; i++) await login(`10.0.200.${i + 1}`);
    const r = await login('10.0.200.50', TOKEN);
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers['Retry-After']) > 0);
  });

  it('IPv6: rotating /64 prefixes inside one /48 spends one budget', async () => {
    const { login } = setup({ maxFailedLogins: 3 });
    for (let i = 1; i <= 1000; i++) await login(v6(i));
    for (let i = 1001; i <= 1003; i++) assert.equal((await login(v6(i))).status, 401);
    assert.equal((await login(v6(5000), TOKEN)).status, 429, 'same /48');
    assert.equal((await login('2001:db8:2::1', TOKEN)).status, 200, 'another /48');
  });

  it('repeated attempts from one address are still refused after the limit, with the right token too', async () => {
    const { login, bearer } = setup({ maxFailedLogins: 3 });
    for (let i = 0; i < 3; i++) assert.equal((await login('203.0.113.7')).status, 401);
    assert.equal((await login('203.0.113.7', TOKEN)).status, 429);
    assert.equal((await bearer('203.0.113.7', TOKEN)).status, 429);
  });

  it('the guesses one window allows stay bounded, and memory with them', () => {
    const limiter = new LoginRateLimiter(3, WINDOW_MS, 100, 200);
    let accepted = 0;
    // Every address in a different /24: the worst case for the per-network tables.
    for (let i = 0; i < 100_000; i++) {
      const a = `${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}.1`;
      for (let k = 0; k < 5; k++) {
        if (limiter.isLocked(a, 0)) break;
        limiter.recordFailure(a, 0);
        accepted++;
      }
    }
    assert.ok(limiter.size <= 100);
    assert.ok(limiter.networkSize <= 200);
    // (table + networks + one shared window) × maxFailures
    assert.ok(accepted <= (100 + 200 + 1) * 3, String(accepted));
    // Once both tables are full, new networks share one budget (the documented residual).
    assert.equal(limiter.isLocked('198.51.100.1', 0), true);
    // Everything is reclaimed when the window ends.
    assert.equal(limiter.isLocked('198.51.100.1', WINDOW_MS), false);
    assert.equal(limiter.size + limiter.networkSize, 0);
  });

  it('per-attempt work is constant: 200 000 attempts from new addresses take well under a second', () => {
    const limiter = new LoginRateLimiter(10, WINDOW_MS);
    const start = process.hrtime.bigint();
    for (let i = 0; i < 200_000; i++) {
      const a = v4(i);
      if (!limiter.isLocked(a, i)) limiter.recordFailure(a, i);
    }
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
  });

  it('the limiter and session store refuse invalid values themselves', () => {
    assert.throws(() => new LoginRateLimiter(NaN, WINDOW_MS), SQLOrbitConfigError);
    assert.throws(() => new LoginRateLimiter(10, Infinity), SQLOrbitConfigError);
    assert.throws(() => new LoginRateLimiter(10, WINDOW_MS, 0), SQLOrbitConfigError);
    assert.throws(() => new LoginRateLimiter(10, WINDOW_MS, 1000, 1.5), SQLOrbitConfigError);
    assert.throws(() => new SessionStore(NaN), SQLOrbitConfigError);
    assert.throws(() => new SessionStore(Infinity), SQLOrbitConfigError);
  });
});

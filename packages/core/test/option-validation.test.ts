import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DashboardHandler, SQLOrbitConfigError } from '@sqlorbit/core';
import { makeLens } from './helpers';
import { assets, req, setup, TOKEN } from './dashboard-helpers';

/** Security assessment SA-04: security-relevant dashboard options are validated at startup. */
describe('SA-04: security-relevant numeric options are validated', () => {
  const bad = (auth: Record<string, unknown>) => () => new DashboardHandler(makeLens(), { auth: { token: TOKEN, ...auth } as never, assets });
  it('rejects a session lifetime that is not a bounded integer number of milliseconds', () => {
    for (const sessionTtlMs of ['3600000', NaN, Infinity, -Infinity, 0, -1, 1.5, 999, 7 * 24 * 3600_000 + 1, null, true, 3600000n]) {
      assert.throws(bad({ sessionTtlMs }), SQLOrbitConfigError, String(sessionTtlMs));
    }
  });

  it('rejects a failed-login limit that is not a bounded positive integer', () => {
    for (const maxFailedLogins of ['10', NaN, Infinity, 0, -1, 2.5, 1001, null, false]) {
      assert.throws(bad({ maxFailedLogins }), SQLOrbitConfigError, String(maxFailedLogins));
    }
  });

  it('rejects a cookieSecure value other than "auto", true or false', () => {
    for (const cookieSecure of ['false', 'true', 1, 0, null, 'Auto']) assert.throws(bad({ cookieSecure }), SQLOrbitConfigError, String(cookieSecure));
  });

  it('accepts valid values; a valid lifetime expires the server-side session on time', async () => {
    for (const auth of [{ sessionTtlMs: 1000 }, { sessionTtlMs: 7 * 24 * 3600_000 }, { maxFailedLogins: 1 }, { maxFailedLogins: 1000 }, { cookieSecure: true }, { cookieSecure: 'auto' }]) {
      assert.doesNotThrow(bad(auth), JSON.stringify(auth));
    }
    const { clock, handler, session } = setup({ sessionTtlMs: 3_600_000 });
    const cookie = await session();
    clock.t += 3_600_000 - 1;
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie } }))).status, 200);
    clock.t += 1;
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie } }))).status, 401);
  });
});

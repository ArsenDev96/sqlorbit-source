import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SESSION_COOKIE } from '@sqlorbit/core';
import { req, setup } from './dashboard-helpers';

/** Security assessment SA-08: a session cookie planted by another port or subdomain does not shadow a valid one. */
describe('SA-08: a planted session cookie does not shadow a valid one', () => {
  it('authenticates when any of several session cookies is valid, in any order', async () => {
    const { handler, session } = setup();
    const valid = (await session()).split('=')[1] as string;
    for (const cookie of [
      `${SESSION_COOKIE}=planted; ${SESSION_COOKIE}=${valid}`,
      `${SESSION_COOKIE}=${valid}; ${SESSION_COOKIE}=planted`,
      `${SESSION_COOKIE}=; other=1; ${SESSION_COOKIE}="${valid}"`,
    ]) {
      assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie } }))).status, 200, cookie);
      assert.equal((await handler.handle(req('index', { headers: { cookie } }))).status, 200, cookie);
    }
  });

  it('logout ends the valid session, and planted values are never accepted', async () => {
    const { handler, session } = setup();
    const valid = (await session()).split('=')[1] as string;
    const cookie = `${SESSION_COOKIE}=planted; ${SESSION_COOKIE}=${valid}`;
    const out = await handler.handle(req('logout', { headers: { cookie, 'x-sqlorbit-csrf': '1', 'sec-fetch-site': 'same-origin' } }));
    assert.equal(out.status, 200);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie } }))).status, 401);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie: `${SESSION_COOKIE}=planted` } }))).status, 401);
  });

  it('checks a bounded number of values: a flood of planted cookies costs bounded work and is refused', async () => {
    const { handler, session } = setup();
    const valid = (await session()).split('=')[1] as string;
    const flood = Array.from({ length: 500 }, (_, i) => `${SESSION_COOKIE}=p${i}`).join('; ');
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie: `${flood}; ${SESSION_COOKIE}=${valid}` } }))).status, 401);
    // A browser holds at most a few same-name cookies (one per matching path and domain).
    const few = Array.from({ length: 8 }, (_, i) => `${SESSION_COOKIE}=p${i}`).join('; ');
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie: `${few}; ${SESSION_COOKIE}=${valid}` } }))).status, 200);
  });

  it('a polluted Object.prototype cannot supply a cookie value', async () => {
    const { handler } = setup();
    const proto = Object.prototype as Record<string, unknown>;
    proto[SESSION_COOKIE] = 'x';
    try {
      assert.equal((await handler.handle(req('index', { headers: { cookie: 'other=1' } }))).headers.Location, '/__sqlorbit/login');
    } finally {
      delete proto[SESSION_COOKIE];
    }
  });
});

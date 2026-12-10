import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { req, setup, TOKEN } from './dashboard-helpers';

/**
 * G1 verification finding G1-01: a page on another site, or another port of this host, could
 * spend the login limiter's budget with bearer attempts on the state-changing routes (api-reset,
 * logout), whose origin check ran only after authentication. The dashboard's origin policy now
 * runs before authorize(), token comparison and limiter accounting on every route.
 */
const CROSS_SITE = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: 'https://evil.example' };
const SAME_SITE = { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: 'http://localhost:4000' };
const body = (r: { body?: unknown }) => JSON.parse(String(r.body));

describe('G1-01: the origin policy runs before authentication and the limiter', () => {
  it('cross-site and same-site bearer attempts on state-changing routes are refused without being counted', async () => {
    const { handler, login } = setup({ maxFailedLogins: 2 });
    for (const headers of [CROSS_SITE, SAME_SITE, { origin: 'https://evil.example' }, { origin: 'null' }]) {
      for (const route of ['api-reset', 'logout'] as const) {
        for (let i = 0; i < 20; i++) {
          const r = await handler.handle(req(route, { headers: { ...headers, authorization: 'Bearer wrong-token-wrong-token-xx', 'x-sqlorbit-csrf': '1' } }));
          assert.equal(r.status, 403, `${route} ${JSON.stringify(headers)}`);
          assert.equal(body(r).error, 'csrf_check_failed');
        }
      }
    }
    assert.equal((await login('127.0.0.1', TOKEN)).status, 200, 'the local user still logs in: nothing was counted');
  });

  it('a cross-origin bearer attempt with the correct token is refused too: no oracle, no state change', async () => {
    const { handler, session } = setup();
    const r = await handler.handle(req('api-reset', { headers: { ...CROSS_SITE, authorization: `Bearer ${TOKEN}`, 'x-sqlorbit-csrf': '1' } }));
    assert.equal(r.status, 403);
    const cookie = await session();
    assert.equal((await handler.handle(req('logout', { headers: { ...SAME_SITE, cookie, 'x-sqlorbit-csrf': '1' } }))).status, 403);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie } }))).status, 200, 'the session was not ended by the cross-origin logout');
  });

  it('authorize() does not run for a cross-origin state change', async () => {
    let calls = 0;
    const { handler } = setup({ authorize: () => (calls++, true) });
    await handler.handle(req('api-reset', { headers: { ...CROSS_SITE, 'x-sqlorbit-csrf': '1' } }));
    assert.equal(calls, 0);
  });

  it('legitimate requests keep working: same-origin browser, direct navigation, non-browser clients', async () => {
    const { handler, session } = setup();
    const cookie = await session();
    const sameOrigin = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', origin: 'http://localhost:3000' };
    assert.equal((await handler.handle(req('api-reset', { headers: { ...sameOrigin, cookie, 'x-sqlorbit-csrf': '1' } }))).status, 200);
    assert.equal((await handler.handle(req('api-reset', { headers: { authorization: `Bearer ${TOKEN}`, 'x-sqlorbit-csrf': '1' } }))).status, 200, 'non-browser client');
    assert.equal((await handler.handle(req('api-reset', { headers: { origin: 'http://localhost:3000', authorization: `Bearer ${TOKEN}`, 'x-sqlorbit-csrf': '1' } }))).status, 200, 'Origin only, same host');
    assert.equal((await handler.handle(req('index', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', cookie } }))).status, 200, 'a link from elsewhere still opens the dashboard');
  });

  it('the CSRF header is still required for same-origin state changes', async () => {
    const { handler, session } = setup();
    const cookie = await session();
    const r = await handler.handle(req('api-reset', { headers: { 'sec-fetch-site': 'same-origin', cookie } }));
    assert.equal(r.status, 403);
    assert.equal(body(r).error, 'csrf_check_failed');
  });

  it('non-browser bearer failures are still counted and limited', async () => {
    const { handler } = setup({ maxFailedLogins: 3 });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await handler.handle(req('api-snapshot', { headers: { authorization: 'Bearer wrong-token-wrong-token-xx' } }))).status);
    assert.deepEqual(statuses, [401, 401, 401, 429]);
  });
});

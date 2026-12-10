import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { req, setup, TOKEN } from './dashboard-helpers';

/** Security assessment SA-03: other origins, including other ports of the same host, cannot read the dashboard. */
describe('SA-03: cross-origin reads of the dashboard are refused', () => {
  it('a same-site page on another port cannot read the API with the session cookie', async () => {
    const { handler, session } = setup();
    const cookie = await session();
    for (const site of ['same-site', 'cross-site']) {
      for (const route of ['api-snapshot', 'api-fingerprint', 'api-request', 'asset'] as const) {
        const r = await handler.handle(req(route, { param: route === 'asset' ? 'app.js' : route === 'api-request' ? 'abcd-1' : '0123456789abcdef', headers: { cookie, 'sec-fetch-site': site, 'sec-fetch-mode': 'cors', origin: 'http://localhost:4000' } }));
        assert.equal(r.status, 403, `${site} ${route}`);
        assert.deepEqual(JSON.parse(String(r.body)), { error: 'cross_origin_refused' });
      }
    }
  });

  it('without Fetch Metadata, an Origin naming another host:port is refused', async () => {
    const { handler, session } = setup();
    const cookie = await session();
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie, origin: 'http://localhost:4000' } }))).status, 403);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie, origin: 'null' } }))).status, 403);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie, origin: 'http://localhost:3000' } }))).status, 200);
  });

  it('same-origin use, direct navigation and non-browser clients keep working', async () => {
    const { handler, session } = setup();
    const cookie = await session();
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' } }))).status, 200);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie, 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' } }))).status, 200);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie } }))).status, 200, 'curl');
    assert.equal((await handler.handle(req('api-snapshot', { headers: { authorization: `Bearer ${TOKEN}` } }))).status, 200, 'bearer');
    // Following a link from another site to the dashboard is a top-level navigation: allowed.
    const nav = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    assert.equal((await handler.handle(req('login-page', { headers: nav }))).status, 200);
    assert.equal((await handler.handle(req('index', { headers: { cookie, ...nav } }))).status, 200);
    // But not when embedded.
    assert.equal((await handler.handle(req('index', { headers: { cookie, ...nav, 'sec-fetch-dest': 'iframe' } }))).status, 403);
  });

  it('dashboard responses declare that they vary by origin and Fetch Metadata', async () => {
    const { handler, session } = setup();
    const r = await handler.handle(req('api-snapshot', { headers: { cookie: await session() } }));
    assert.match(r.headers.Vary ?? '', /Origin/);
    assert.match(r.headers.Vary ?? '', /Sec-Fetch-Site/);
  });
});

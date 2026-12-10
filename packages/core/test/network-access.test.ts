import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DashboardHandler, FORWARDING_HEADERS, isLoopbackAddress, networkRefusal, SQLOrbitConfigError, type DashboardRoute } from '@sqlorbit/core';
import { makeLens } from './helpers';
import { assets, req, setup, TOKEN, WINDOW_MS } from './dashboard-helpers';

const REMOTE = '203.0.113.9';
const refused = (r: { status: number; body?: unknown }) => r.status === 403 && JSON.parse(String(r.body)).error === 'remote_access_disabled';

/** Security assessment SA-02, owner decision option A: only local connections, unless allowRemote is set. */
describe('SA-02: loopback peer addresses', () => {
  it('recognises IPv4 127/8, IPv6 ::1 in any spelling and IPv4-mapped loopback', () => {
    for (const a of ['127.0.0.1', '127.255.255.254', '127.0.1.1', '::1', '0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0001', '::0:1', '::ffff:127.0.0.1', '::FFFF:127.1.2.3', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:2']) {
      assert.equal(isLoopbackAddress(a), true, a);
    }
  });

  it('treats everything else as not loopback, including look-alikes', () => {
    for (const a of [
      '10.0.0.1', '192.168.1.5', '172.17.0.1', '0.0.0.0', '128.0.0.1', '::', '::2', '::ffff:10.0.0.1', '::ffff:8.8.8.8', '::ffff:7e00:1',
      '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::127.0.0.1', 'fe80::1', 'fe80::1%lo0', '::1%1', '2001:db8::1',
      'localhost', '', ' 127.0.0.1', '127.0.0.1 ', '127.1', '2130706433', '0x7f.0.0.1', '127.0.0.1:80', '[::1]', '127.000.000.001',
    ]) {
      assert.equal(isLoopbackAddress(a), false, JSON.stringify(a));
    }
    for (const v of [undefined, null, 2130706433, {}, ['127.0.0.1']]) assert.equal(isLoopbackAddress(v), false, String(v));
  });

  it('a forwarding header or a missing peer makes a request remote; a header never makes one local', () => {
    assert.equal(networkRefusal('127.0.0.1', {}), undefined);
    assert.equal(networkRefusal('::ffff:127.0.0.1', { host: 'example.com', origin: 'http://example.com' }), undefined);
    assert.equal(networkRefusal(undefined, {}), 'no_peer');
    assert.equal(networkRefusal('', {}), 'no_peer');
    assert.equal(networkRefusal(REMOTE, { 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1', host: 'localhost' }), 'remote_peer');
    for (const name of FORWARDING_HEADERS) assert.equal(networkRefusal('127.0.0.1', { [name]: '127.0.0.1' }), 'forwarded', name);
    assert.equal(networkRefusal('127.0.0.1', { 'x-forwarded-for': undefined }), undefined, 'an absent header is not a forwarding header');
  });
});

describe('SA-02: the handler refuses requests that are not local', () => {
  const ROUTES: Array<[DashboardRoute, string | undefined]> = [
    ['index', undefined], ['login-page', undefined], ['login-submit', undefined], ['logout', undefined], ['asset', 'app.js'],
    ['api-snapshot', undefined], ['api-fingerprint', '0123456789abcdef'], ['api-request', 'abcd-1'], ['api-reset', undefined],
  ];

  it('every route, with a valid bearer token and Host: localhost, from a remote peer, without a peer and through a proxy', async () => {
    const { handler } = setup();
    for (const [route, param] of ROUTES) {
      for (const extra of [{ peerAddress: REMOTE }, { peerAddress: undefined }, { headers: { 'x-forwarded-for': REMOTE } }]) {
        const r = await handler.handle(req(route, { param, ...extra, headers: { authorization: `Bearer ${TOKEN}`, ...extra.headers } }));
        assert.ok(refused(r), `${route} ${JSON.stringify(extra)}: ${r.status}`);
        assert.match(r.headers['Cache-Control'] ?? '', /no-store/, 'the refusal keeps the dashboard headers');
      }
    }
  });

  it('is checked before the Host check, authorize() and the limiter; reports the reason without an address', async () => {
    const calls = { authorize: 0, host: 0 };
    const reasons: string[] = [];
    const handler = new DashboardHandler(makeLens(), {
      auth: { token: TOKEN, authorize: () => (calls.authorize++, true) },
      assets,
      onHostRejected: () => calls.host++,
      onRemoteRejected: (reason) => reasons.push(reason),
    });
    const r = await handler.handle(req('login-submit', { peerAddress: REMOTE, body: { token: 'wrong' }, headers: { host: 'attacker.example' } }));
    assert.ok(refused(r));
    assert.deepEqual(calls, { authorize: 0, host: 0 });
    await handler.handle(req('login-page', { headers: { forwarded: 'for=127.0.0.1' } }));
    await handler.handle(req('login-page', { peerAddress: undefined }));
    assert.deepEqual(reasons, ['remote_peer', 'forwarded', 'no_peer']);
  });

  it('refused attempts are not counted by the login limiter, even under one shared client key', async () => {
    const { handler } = setup({ maxFailedLogins: 2 });
    for (let i = 0; i < 50; i++) {
      assert.ok(refused(await handler.handle(req('login-submit', { peerAddress: REMOTE, remoteAddress: 'shared', body: { token: 'wrong' }, headers: { accept: 'application/json' } }))));
    }
    const local = await handler.handle(req('login-submit', { remoteAddress: 'shared', body: { token: TOKEN }, headers: { accept: 'application/json' } }));
    assert.equal(local.status, 200);
  });

  it('an existing local session keeps working; the same cookie from a remote peer is refused', async () => {
    const { handler, session } = setup();
    const cookie = await session();
    assert.ok(refused(await handler.handle(req('api-snapshot', { peerAddress: REMOTE, headers: { cookie } }))));
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie } }))).status, 200);
    assert.equal((await handler.handle(req('api-snapshot', { peerAddress: '::ffff:127.0.0.1', headers: { cookie } }))).status, 200);
    assert.equal((await handler.handle(req('api-snapshot', { peerAddress: '::1', headers: { cookie } }))).status, 200);
  });

  it('rejectNetwork() is what integrations call before reading a body or running guards', () => {
    const { handler } = setup();
    assert.equal(handler.rejectNetwork({ peerAddress: '127.0.0.1', headers: {} }), undefined);
    assert.equal(handler.rejectNetwork({ peerAddress: REMOTE, headers: { host: 'localhost' } })?.status, 403);
  });
});

describe('SA-02: allowRemote: true keeps every other protection', () => {
  const remote = (extra: Parameters<typeof req>[1] = {}) => ({ peerAddress: REMOTE, remoteAddress: REMOTE, ...extra });

  it('serves remote peers and proxied requests with valid credentials', async () => {
    const { handler, session } = setup({}, { allowRemote: true });
    assert.equal((await handler.handle(req('api-snapshot', remote({ headers: { authorization: `Bearer ${TOKEN}` } })))).status, 200);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { authorization: `Bearer ${TOKEN}`, 'x-forwarded-for': REMOTE } }))).status, 200);
    assert.equal((await handler.handle(req('api-snapshot', remote({ headers: { cookie: await session() } })))).status, 200);
  });

  it('Host validation, authentication, CSRF and origin checks still apply', async () => {
    const { handler, session } = setup({}, { allowRemote: true });
    const cookie = await session();
    assert.equal((await handler.handle(req('api-snapshot', remote({ headers: { host: 'attacker.example', authorization: `Bearer ${TOKEN}` } })))).status, 403);
    assert.equal((await handler.handle(req('api-snapshot', remote()))).status, 401);
    assert.equal((await handler.handle(req('api-reset', remote({ headers: { cookie } })))).status, 403, 'reset without the CSRF header');
    const crossOrigin = await handler.handle(req('api-snapshot', remote({ headers: { cookie, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors' } })));
    assert.equal(JSON.parse(String(crossOrigin.body)).error, 'cross_origin_refused');
  });

  it('the login limiter and session expiry still apply', async () => {
    const { clock, handler, login, session } = setup({ sessionTtlMs: 60_000 }, { allowRemote: true });
    for (let i = 0; i < 10; i++) assert.equal((await login(REMOTE)).status, 401);
    assert.equal((await login(REMOTE, TOKEN)).status, 429);
    const cookie = await session();
    clock.t += 60_000;
    assert.equal((await handler.handle(req('api-snapshot', remote({ headers: { cookie } })))).status, 401);
    clock.t += WINDOW_MS;
    assert.equal((await login(REMOTE, TOKEN)).status, 200);
  });

  it('allowRemote must be a boolean; undefined means the default (false)', () => {
    for (const allowRemote of ['true', 1, 0, null, 'yes', {}]) {
      assert.throws(() => new DashboardHandler(makeLens(), { auth: { token: TOKEN }, assets, allowRemote } as never), SQLOrbitConfigError, String(allowRemote));
    }
    const handler = new DashboardHandler(makeLens(), { auth: { token: TOKEN }, assets, allowRemote: undefined });
    assert.equal(handler.rejectNetwork({ peerAddress: REMOTE, headers: {} })?.status, 403);
  });
});

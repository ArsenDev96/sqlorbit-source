import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  checkHost,
  DashboardHandler,
  DEFAULT_ALLOWED_HOSTS,
  HostAllowList,
  hostHeaderValues,
  parseHost,
  SQLOrbit,
  SQLOrbitConfigError,
  type DashboardRequest,
  type DashboardRoute,
} from '@sqlorbit/core';

/** SEC4-09: the dashboard answers only to allowed Host names, checked before anything else. */
const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn: () => undefined, error: () => undefined };
const assets = { get: () => ({ contentType: 'text/html; charset=utf-8', body: Buffer.from('<html></html>') }) };

function req(route: DashboardRoute, host: string | string[] | undefined, extra: Partial<DashboardRequest> = {}): DashboardRequest {
  const hosts = host === undefined ? [] : Array.isArray(host) ? host : [host];
  return { route, basePath: '/__sqlorbit', headers: { host: hosts[0], authorization: `Bearer ${TOKEN}` }, hosts, secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, ...extra };
}

/** A handler whose snapshot builds, authorize() calls and rejected-host callbacks are counted. */
function counted(allowedHosts?: string[], allowRemote = false) {
  const lens = new SQLOrbit({}, silent, { NODE_ENV: 'test' });
  const counts = { snapshots: 0, authorize: 0, rejected: [] as string[] };
  const snapshot = lens.snapshot.bind(lens);
  lens.snapshot = (...args: Parameters<typeof lens.snapshot>) => (counts.snapshots++, snapshot(...args));
  const handler = new DashboardHandler(lens, {
    auth: { token: TOKEN, authorize: () => (counts.authorize++, true) },
    assets,
    allowedHosts,
    allowRemote,
    onHostRejected: (h) => counts.rejected.push(h),
  });
  return { lens, handler, counts };
}

const LOCAL = ['localhost', 'localhost:3000', 'LOCALHOST:3000', '127.0.0.1', '127.0.0.1:8080', '[::1]', '[::1]:9229', '[0:0:0:0:0:0:0:1]:80'];
const NOT_ALLOWED = [
  'attacker.example',
  'attacker.example:3000', // DNS rebinding: the attacker's name, resolved to 127.0.0.1
  'localhost.attacker.example',
  'evil-localhost',
  'localhost.localdomain',
  'sub.localhost',
  '127.0.0.2',
  '10.0.0.5:3000',
  '[::2]',
  '[::ffff:127.0.0.1]',
  '0.0.0.0',
];
const MALFORMED = [
  '',
  ' ',
  'localhost ',
  'localhost.', // trailing dot: a different origin to the browser
  'localhost:',
  'localhost:0',
  'localhost:080',
  'localhost:65536',
  'localhost:3000:3000',
  'localhost, attacker.example',
  'user@localhost',
  'localhost/path',
  'localhost\\path',
  'localhost%00',
  'http://localhost',
  '*.localhost',
  '127.1',
  '0x7f.0.0.1',
  '2130706433',
  '127.0.0.01',
  '[::1',
  '::1',
  '[::1]x',
  '[::1%25eth0]',
  '[fe80::1%eth0]',
  'lоcalhost', // Cyrillic "о"
  'under_score.example',
  '-localhost',
  'a'.repeat(64) + '.example',
];

describe('Host parsing', () => {
  it('parses names, IPv4 and IPv6 with optional ports, lower-cased and canonical', () => {
    assert.deepEqual(parseHost('LocalHost:3000'), { name: 'localhost', port: 3000 });
    assert.deepEqual(parseHost('127.0.0.1'), { name: '127.0.0.1' });
    assert.deepEqual(parseHost('[0:0:0:0:0:0:0:1]:443'), { name: '[::1]', port: 443 });
    assert.deepEqual(parseHost('xn--e1afmkfd.xn--p1ai'), { name: 'xn--e1afmkfd.xn--p1ai' });
    assert.deepEqual(parseHost('dashboard.example.com:65535'), { name: 'dashboard.example.com', port: 65535 });
  });

  for (const value of MALFORMED) {
    it(`refuses ${JSON.stringify(value)}`, () => assert.equal(parseHost(value), undefined));
  }

  it('reads every Host line from rawHeaders, case-insensitively', () => {
    assert.deepEqual(hostHeaderValues(['Host', 'a', 'Accept', '*/*', 'HOST', 'b']), ['a', 'b']);
    assert.deepEqual(hostHeaderValues(['X-Forwarded-Host', 'a']), []);
    assert.deepEqual(hostHeaderValues(undefined), []);
  });
});

describe('Host allow list', () => {
  it('defaults to loopback on any port', () => {
    const list = new HostAllowList();
    for (const h of LOCAL) assert.equal(checkHost([h], '/', list).ok, true, h);
    for (const h of NOT_ALLOWED) assert.deepEqual(checkHost([h], '/', list).ok, false, h);
  });

  it('requires exactly one well-formed Host and an origin-form target', () => {
    const list = new HostAllowList();
    assert.deepEqual(checkHost([], '/', list), { ok: false, reason: 'invalid_host' });
    assert.deepEqual(checkHost(['localhost', 'localhost'], '/', list), { ok: false, reason: 'invalid_host' });
    assert.deepEqual(checkHost(['localhost', 'attacker.example'], '/', list), { ok: false, reason: 'invalid_host' });
    assert.deepEqual(checkHost(['localhost'], 'http://attacker.example/__sqlorbit/', list), { ok: false, reason: 'invalid_host' });
    assert.deepEqual(checkHost(['localhost'], '*', list), { ok: false, reason: 'invalid_host' });
    for (const h of MALFORMED) assert.deepEqual(checkHost([h], '/', list), { ok: false, reason: 'invalid_host' }, h);
  });

  it('configured hosts replace the default and match exactly; a port, when given, must match', () => {
    const list = new HostAllowList(['Dashboard.Example.com', 'internal.example:8443', '10.0.0.5']);
    for (const h of ['dashboard.example.com', 'dashboard.example.com:443', 'DASHBOARD.EXAMPLE.COM', 'internal.example:8443', '10.0.0.5:3000']) {
      assert.equal(checkHost([h], '/', list).ok, true, h);
    }
    for (const h of ['localhost', '127.0.0.1', 'internal.example', 'internal.example:443', 'evil.dashboard.example.com', 'dashboard.example.com.evil.example', 'xdashboard.example.com', 'dashboard.example']) {
      assert.equal(checkHost([h], '/', list).ok, false, h);
    }
  });

  it('rejects wildcards, schemes, paths, empty lists and non-strings at startup', () => {
    for (const bad of [[], ['*'], ['*.example.com'], ['.example.com'], ['https://example.com'], ['example.com/'], ['example.com.'], [''], [42], 'example.com']) {
      assert.throws(() => new HostAllowList(bad as unknown as string[]), SQLOrbitConfigError, JSON.stringify(bad));
    }
  });

  it('the default list cannot be widened at runtime', () => {
    assert.throws(() => (DEFAULT_ALLOWED_HOSTS as string[]).push('attacker.example'), TypeError);
    assert.deepEqual([...DEFAULT_ALLOWED_HOSTS], ['localhost', '127.0.0.1', '[::1]']);
  });
});

describe('dashboard handler: Host checked before authentication and data (SEC4-09)', () => {
  it('serves allowed hosts', async () => {
    const { handler } = counted();
    for (const h of LOCAL) assert.equal((await handler.handle(req('api-snapshot', h))).status, 200, h);
  });

  it('refuses other hosts with 403 and malformed ones with 400, keeping the security headers', async () => {
    const { handler, counts } = counted();
    const refused = await handler.handle(req('api-snapshot', 'attacker.example:3000'));
    assert.equal(refused.status, 403);
    assert.equal(String(refused.body), '{"error":"host_not_allowed"}');
    assert.equal(refused.headers['Cache-Control'], 'no-store, max-age=0');
    assert.equal(refused.headers['X-Frame-Options'], 'DENY');
    assert.equal(refused.headers['X-Content-Type-Options'], 'nosniff');
    assert.match(refused.headers['Content-Security-Policy'] ?? '', /frame-ancestors 'none'/);
    assert.deepEqual(counts.rejected, ['attacker.example:3000']);
    for (const h of [undefined, ['localhost', 'localhost'], 'localhost, attacker.example', 'user@localhost']) {
      const res = await handler.handle(req('api-snapshot', h));
      assert.equal(res.status, 400, JSON.stringify(h));
      assert.equal(String(res.body), '{"error":"invalid_host"}');
    }
    assert.deepEqual(counts.rejected, ['attacker.example:3000'], 'malformed values never reach the callback');
  });

  it('a refused request reaches no route: no authorize(), no snapshot, no reset, no login and no limiter budget', async () => {
    const { lens, handler, counts } = counted();
    lens.record({ sql: 'SELECT 1', parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test' });
    const routes: Array<[DashboardRoute, Partial<DashboardRequest>]> = [
      ['index', {}],
      ['asset', { param: 'app.js' }],
      ['api-snapshot', {}],
      ['api-fingerprint', { param: '0123456789abcdef' }],
      ['api-request', { param: 'abcd-1' }],
      ['api-reset', { headers: { host: 'attacker.example', authorization: `Bearer ${TOKEN}`, 'x-sqlorbit-csrf': '1', origin: 'http://attacker.example' } }],
      ['login-page', {}],
      ['login-submit', { body: { token: TOKEN } }],
      ['logout', {}],
    ];
    for (const [route, extra] of routes) {
      const res = await handler.handle(req(route, 'attacker.example', extra));
      assert.equal(res.status, 403, route);
      assert.equal(res.cookies, undefined, route);
    }
    assert.equal(counts.authorize, 0);
    assert.equal(counts.snapshots, 0);
    assert.equal(lens.store.eventCount, 1, 'reset did not run');
    // 50 wrong bearer tokens under a rebinding host would lock out 127.0.0.1 if they were counted.
    for (let i = 0; i < 50; i++) await handler.handle(req('api-snapshot', 'attacker.example', { headers: { host: 'attacker.example', authorization: 'Bearer wrong' } }));
    assert.equal((await handler.handle(req('api-snapshot', 'localhost'))).status, 200);
    assert.equal(counts.snapshots, 1);
  });

  it('ignores X-Forwarded-Host in both directions', async () => {
    // A forwarding header marks the request as proxied, which needs allowRemote (SA-02).
    const { handler } = counted(['dashboard.example.com'], true);
    const spoofed = await handler.handle(req('api-snapshot', 'attacker.example', { headers: { host: 'attacker.example', 'x-forwarded-host': 'dashboard.example.com', authorization: `Bearer ${TOKEN}` } }));
    assert.equal(spoofed.status, 403);
    const proxied = await handler.handle(req('api-snapshot', 'dashboard.example.com', { headers: { host: 'dashboard.example.com', 'x-forwarded-host': 'attacker.example', authorization: `Bearer ${TOKEN}` } }));
    assert.equal(proxied.status, 200);
  });

  it('an allowed Host does not replace authentication', async () => {
    const { handler } = counted();
    const res = await handler.handle(req('api-snapshot', 'localhost', { headers: { host: 'localhost', authorization: 'Bearer wrong' } }));
    assert.equal(res.status, 401);
  });

  it('falls back to headers.host when the integration passes no Host list', async () => {
    const { handler } = counted();
    const base = { route: 'api-snapshot' as const, basePath: '/__sqlorbit', secure: false, peerAddress: '127.0.0.1', raw: {} };
    assert.equal((await handler.handle({ ...base, headers: { host: 'localhost', authorization: `Bearer ${TOKEN}` } })).status, 200);
    assert.equal((await handler.handle({ ...base, headers: { host: 'attacker.example', authorization: `Bearer ${TOKEN}` } })).status, 403);
    assert.equal((await handler.handle({ ...base, headers: { authorization: `Bearer ${TOKEN}` } })).status, 400);
    assert.equal((await handler.handle({ ...base, headers: { host: ['localhost', 'localhost'], authorization: `Bearer ${TOKEN}` } })).status, 400);
  });

  it('each handler keeps its own list; changing the array it was given changes nothing', async () => {
    const hosts = ['a.example'];
    const a = counted(hosts).handler;
    const b = counted(['b.example']).handler;
    const c = counted().handler;
    hosts.push('attacker.example');
    hosts[0] = 'other.example';
    assert.equal((await a.handle(req('api-snapshot', 'a.example'))).status, 200);
    assert.equal((await a.handle(req('api-snapshot', 'attacker.example'))).status, 403);
    assert.equal((await a.handle(req('api-snapshot', 'b.example'))).status, 403);
    assert.equal((await b.handle(req('api-snapshot', 'b.example'))).status, 200);
    assert.equal((await b.handle(req('api-snapshot', 'a.example'))).status, 403);
    assert.equal((await c.handle(req('api-snapshot', 'a.example'))).status, 403);
    assert.equal((await c.handle(req('api-snapshot', 'localhost'))).status, 200);
  });

  it('invalid allowedHosts fail at startup; a throwing callback does not change the refusal', async () => {
    const lens = new SQLOrbit({}, silent, { NODE_ENV: 'test' });
    assert.throws(() => new DashboardHandler(lens, { auth: { token: TOKEN }, assets, allowedHosts: ['*.example.com'] }), SQLOrbitConfigError);
    const handler = new DashboardHandler(lens, {
      auth: { token: TOKEN },
      assets,
      onHostRejected: () => {
        throw new Error('logger down');
      },
    });
    assert.equal((await handler.handle(req('api-snapshot', 'attacker.example'))).status, 403);
  });
});

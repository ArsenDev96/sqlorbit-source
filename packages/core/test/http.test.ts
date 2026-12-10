import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { clientKey, DashboardHandler, SQLOrbitConfigError, SESSION_COOKIE, validateToken, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { makeLens, record, request } from './helpers';

const TOKEN = randomBytes(32).toString('base64url');
const assets = {
  get: (name: string) =>
    ({ 'index.html': { contentType: 'text/html; charset=utf-8', body: Buffer.from('<html></html>') }, 'app.js': { contentType: 'text/javascript; charset=utf-8', body: Buffer.from('1') } })[name],
};

function req(route: DashboardRoute, extra: Partial<DashboardRequest> = {}): DashboardRequest {
  // Every HTTP/1.1 request carries a Host; the tests' own headers are added to it.
  return { route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, ...extra, headers: { host: 'localhost:3000', ...extra.headers } };
}

const PROTECTED: Array<[DashboardRoute, string | undefined]> = [
  ['index', undefined],
  ['asset', 'app.js'],
  ['api-snapshot', undefined],
  ['api-fingerprint', '0123456789abcdef'],
  ['api-request', 'abcd-1'],
  ['api-reset', undefined],
  ['logout', undefined],
];

async function login(handler: DashboardHandler): Promise<string> {
  const res = await handler.handle(req('login-submit', { body: { token: TOKEN } }));
  assert.equal(res.status, 303);
  const cookie = res.cookies?.[0] ?? '';
  return cookie.split(';')[0] as string;
}

describe('dashboard configuration safety', () => {
  it('refuses to start without any authentication configured', () => {
    assert.throws(() => new DashboardHandler(makeLens(), { auth: {}, assets }), SQLOrbitConfigError);
  });

  it('rejects short, placeholder or low-variety tokens', () => {
    for (const token of ['short', 'changeme', 'x'.repeat(40), 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab', 'password']) {
      assert.throws(() => new DashboardHandler(makeLens(), { auth: { token }, assets }), SQLOrbitConfigError, token);
    }
  });

  it('rejects recognisably hand-written tokens that passed before (audit SEC-02)', () => {
    const handWritten = [
      'Password1Password1Password1', // repeated unit
      'abcdefghabcdefghabcdefgh', // repeated unit
      'qwertyuiopasdfghjklzxcvb', // keyboard walk
      'abcdefghijklmnopqrstuvwxyz0123456789', // alphabet walk
      'MySQLOrbitDevelopmentKey2026', // common word
      'MyQueryLensDevelopmentKey2026', // former product name
      'Rt5!secret!Rt5!vault!2026xx', // common word
      'x'.repeat(10) + randomBytes(1100).toString('base64url'), // longer than any token that can be presented
    ];
    for (const token of handWritten) {
      assert.throws(() => validateToken(token), SQLOrbitConfigError, token.slice(0, 40));
    }
  });

  it('accepts generated tokens (no false rejections over 20 000 samples)', () => {
    // Deterministic pseudo-random bytes, so a rare false rejection fails every run instead of
    // occasionally; rates over millions of crypto.randomBytes samples are measured separately.
    const bytes = (seed: number, n: number) => {
      const blocks: Buffer[] = [];
      for (let k = 0; blocks.length * 32 < n; k++) blocks.push(createHash('sha256').update(`${seed}:${k}`).digest());
      return Buffer.concat(blocks).subarray(0, n);
    };
    const generators = [
      (i: number) => bytes(i, 32).toString('base64url'),
      (i: number) => bytes(i, 18).toString('base64url'),
      (i: number) => bytes(i, 32).toString('hex'),
      (i: number) => bytes(i, 12).toString('hex'),
      (i: number) => bytes(i, 24).toString('base64'),
    ];
    for (let i = 0; i < 20_000; i++) {
      const token = (generators[i % generators.length] as (i: number) => string)(i);
      assert.doesNotThrow(() => validateToken(token), token);
    }
  });

  it('accepts generated tokens that earlier rules rejected (REL-08)', () => {
    for (const token of [
      rel08(`1234${derived('1').toString('hex').slice(0, 60)}`, (t) => t.startsWith('1234')), // hex starting "1234"
      rel08(`1234${derived('2').toString('hex').slice(0, 20)}`, (t) => t.startsWith('1234')), // 12-byte hex starting "1234"
      rel08(drawn('3', [...'0258ace']), (t) => new Set(t).size === 7), // 12-byte hex with 7 distinct characters
      rel08(drawn('4', [...'13579bd']), (t) => new Set(t).size === 7), // 12-byte hex with 7 distinct characters
      rel08(pairs('5-1'), (t) => neighbours(t) === 13), // 12-byte hex, half of its 23 pairs are neighbours (fe, cb, de…)
      rel08(pairs('6-3'), (t) => neighbours(t) === 14), // 12-byte hex, likewise
      rel08(`${derived('7').toString('base64url').slice(0, 16)}token${derived('7').toString('base64url').slice(16, 19)}`, (t) => /token/i.test(t)), // base64url containing "token"
      rel08(`${derived('8').toString('base64').slice(0, 27)}ADmin`, (t) => /admin/i.test(t)), // base64 containing "admin"
    ]) {
      assert.doesNotThrow(() => validateToken(token), token);
    }
  });
});

describe('token authentication', () => {
  const handler = new DashboardHandler(makeLens(), { auth: { token: TOKEN }, assets });

  for (const [route, param] of PROTECTED) {
    it(`denies unauthenticated access to ${route}`, async () => {
      const res = await handler.handle(req(route, { param }));
      if (route === 'index') {
        assert.equal(res.status, 303);
        assert.equal(res.headers.Location, '/__sqlorbit/login');
      } else {
        assert.equal(res.status, 401);
        assert.equal(res.headers['WWW-Authenticate'], 'Bearer realm="SQLOrbit"');
      }
      assert.ok(!String(res.body).includes('fingerprints'));
    });
  }

  it('denies a wrong bearer token and a forged session cookie', async () => {
    assert.equal((await handler.handle(req('api-snapshot', { headers: { authorization: `Bearer ${TOKEN}x` } }))).status, 401);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie: `${SESSION_COOKIE}=${randomBytes(32).toString('base64url')}` } }))).status, 401);
  });

  it('allows the API with a valid bearer token', async () => {
    const res = await handler.handle(req('api-snapshot', { headers: { authorization: `Bearer ${TOKEN}` } }));
    assert.equal(res.status, 200);
    assert.ok(JSON.parse(String(res.body)).summary);
  });

  it('login sets an HttpOnly, SameSite=Strict, path-scoped session cookie that unlocks UI, assets and API', async () => {
    const res = await handler.handle(req('login-submit', { body: { token: TOKEN } }));
    const cookie = res.cookies?.[0] ?? '';
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Path=\/__sqlorbit/);
    assert.doesNotMatch(cookie, /Secure/);
    const session = cookie.split(';')[0] as string;
    for (const route of ['index', 'api-snapshot'] as const) {
      assert.equal((await handler.handle(req(route, { headers: { cookie: session } }))).status, 200, route);
    }
    assert.equal((await handler.handle(req('asset', { param: 'app.js', headers: { cookie: session } }))).status, 200);
  });

  it('marks the cookie Secure on HTTPS', async () => {
    const res = await handler.handle(req('login-submit', { body: { token: TOKEN }, secure: true }));
    assert.match(res.cookies?.[0] ?? '', /; Secure/);
  });

  it('accepts urlencoded and JSON string bodies', async () => {
    assert.equal((await handler.handle(req('login-submit', { body: `token=${encodeURIComponent(TOKEN)}` }))).status, 303);
    assert.equal((await handler.handle(req('login-submit', { body: JSON.stringify({ token: TOKEN }) }))).status, 303);
  });

  it('rejects cross-site login attempts', async () => {
    const res = await handler.handle(req('login-submit', { body: { token: TOKEN }, headers: { host: 'localhost:3000', origin: 'https://evil.example' } }));
    assert.equal(res.status, 403);
    const res2 = await handler.handle(req('login-submit', { body: { token: TOKEN }, headers: { host: 'localhost:3000', 'sec-fetch-site': 'cross-site' } }));
    assert.equal(res2.status, 403);
  });

  it('locks out an address after repeated failed logins, even with the right token afterwards', async () => {
    const h = new DashboardHandler(makeLens(), { auth: { token: TOKEN, maxFailedLogins: 3 }, assets });
    for (let i = 0; i < 3; i++) {
      const r = await h.handle(req('login-submit', { body: { token: 'wrong' }, remoteAddress: '10.0.0.9' }));
      assert.equal(r.headers.Location, '/__sqlorbit/login?error=invalid');
    }
    const locked = await h.handle(req('login-submit', { body: { token: TOKEN }, remoteAddress: '10.0.0.9' }));
    assert.equal(locked.headers.Location, '/__sqlorbit/login?error=locked');
    // Other addresses are unaffected.
    assert.equal((await h.handle(req('login-submit', { body: { token: TOKEN }, remoteAddress: '10.0.0.10' }))).headers.Location, '/__sqlorbit/');
  });

  it('counts wrong bearer tokens toward the lockout; a locked address gets 429 even with the right token (audit SEC-01)', async () => {
    const h = new DashboardHandler(makeLens(), { auth: { token: TOKEN, maxFailedLogins: 3 }, assets });
    const bearer = (t: string) => req('api-snapshot', { headers: { host: 'localhost:3000', authorization: `Bearer ${t}` }, remoteAddress: '10.0.1.1' });
    for (let i = 0; i < 3; i++) assert.equal((await h.handle(bearer(`wrong-${i}`))).status, 401);
    const locked = await h.handle(bearer(TOKEN));
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers['Retry-After']) > 0);
    assert.deepEqual(JSON.parse(String(locked.body)), { error: 'too_many_attempts' });
    // The form login is locked too: one budget per address.
    const form = await h.handle(req('login-submit', { body: { token: TOKEN }, remoteAddress: '10.0.1.1' }));
    assert.equal(form.headers.Location, '/__sqlorbit/login?error=locked');
    // Every protected route stays closed while locked, and nothing leaks.
    for (const [route, param] of PROTECTED) {
      const r = await h.handle(req(route, { param, headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, remoteAddress: '10.0.1.1' }));
      assert.equal(r.status, 429, route);
      assert.ok(!String(r.body).includes('fingerprints'));
    }
  });

  it('form and bearer failures share one budget', async () => {
    const h = new DashboardHandler(makeLens(), { auth: { token: TOKEN, maxFailedLogins: 3 }, assets });
    await h.handle(req('login-submit', { body: { token: 'wrong' }, remoteAddress: '10.0.2.1' }));
    await h.handle(req('api-snapshot', { headers: { authorization: 'Bearer wrong' }, remoteAddress: '10.0.2.1' }));
    await h.handle(req('login-submit', { body: { token: 'wrong' }, remoteAddress: '10.0.2.1' }));
    assert.equal((await h.handle(req('api-snapshot', { headers: { authorization: `Bearer ${TOKEN}` }, remoteAddress: '10.0.2.1' }))).status, 429);
  });

  it('a lockout on a shared address does not affect sessions that are already logged in', async () => {
    const h = new DashboardHandler(makeLens(), { auth: { token: TOKEN, maxFailedLogins: 3 }, assets });
    const session = await login(h);
    for (let i = 0; i < 5; i++) await h.handle(req('api-snapshot', { headers: { authorization: 'Bearer wrong' } }));
    assert.equal((await h.handle(req('api-snapshot', { headers: { authorization: `Bearer ${TOKEN}` } }))).status, 429);
    assert.equal((await h.handle(req('api-snapshot', { headers: { cookie: session } }))).status, 200);
    assert.equal((await h.handle(req('index', { headers: { cookie: session } }))).status, 200);
  });

  it('a successful login does not reset the failure budget of its address', async () => {
    const h = new DashboardHandler(makeLens(), { auth: { token: TOKEN, maxFailedLogins: 3 }, assets });
    const wrong = () => h.handle(req('api-snapshot', { headers: { authorization: 'Bearer wrong' }, remoteAddress: '10.0.3.1' }));
    await wrong();
    await wrong();
    assert.equal((await h.handle(req('api-snapshot', { headers: { authorization: `Bearer ${TOKEN}` }, remoteAddress: '10.0.3.1' }))).status, 200);
    await wrong();
    assert.equal((await h.handle(req('api-snapshot', { headers: { authorization: `Bearer ${TOKEN}` }, remoteAddress: '10.0.3.1' }))).status, 429);
  });

  it('limits IPv6 clients per /64 and treats IPv4-mapped addresses as IPv4', async () => {
    assert.equal(clientKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
    assert.equal(clientKey('2001:db8:1:2:ffff:ffff:ffff:fffe'), '2001:db8:1:2::/64');
    assert.equal(clientKey('2001:DB8::1%eth0'), '2001:db8:0:0::/64');
    assert.equal(clientKey('::1'), '127.0.0.1', 'every loopback address is one client (G1-02)');
    assert.equal(clientKey('::ffff:10.0.0.7'), '10.0.0.7');
    assert.equal(clientKey('10.0.0.7'), '10.0.0.7');
    assert.equal(clientKey(undefined), 'unknown');
    const h = new DashboardHandler(makeLens(), { auth: { token: TOKEN, maxFailedLogins: 3 }, assets });
    for (let i = 1; i <= 3; i++) await h.handle(req('api-snapshot', { headers: { authorization: 'Bearer wrong' }, remoteAddress: `2001:db8:5:6::${i}` }));
    assert.equal((await h.handle(req('api-snapshot', { headers: { authorization: `Bearer ${TOKEN}` }, remoteAddress: '2001:db8:5:6::99' }))).status, 429);
    assert.equal((await h.handle(req('api-snapshot', { headers: { authorization: `Bearer ${TOKEN}` }, remoteAddress: '2001:db8:5:7::1' }))).status, 200);
  });

  it('requires the CSRF header and same origin for reset and logout', async () => {
    const session = await login(handler);
    const noHeader = await handler.handle(req('api-reset', { headers: { cookie: session } }));
    assert.equal(noHeader.status, 403);
    const crossSite = await handler.handle(req('api-reset', { headers: { cookie: session, 'x-sqlorbit-csrf': '1', 'sec-fetch-site': 'cross-site' } }));
    assert.equal(crossSite.status, 403);
    const ok = await handler.handle(req('api-reset', { headers: { cookie: session, 'x-sqlorbit-csrf': '1', 'sec-fetch-site': 'same-origin' } }));
    assert.equal(ok.status, 200);
  });

  it('logout invalidates the session server-side', async () => {
    const session = await login(handler);
    const out = await handler.handle(req('logout', { headers: { cookie: session, 'x-sqlorbit-csrf': '1' } }));
    assert.equal(out.status, 200);
    assert.match(out.cookies?.[0] ?? '', /Max-Age=0/);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie: session } }))).status, 401);
  });

  it('never echoes input on the login page', async () => {
    const res = await handler.handle(req('login-page', { query: { error: '<script>alert(1)</script>' } }));
    assert.equal(res.status, 200);
    assert.ok(!String(res.body).includes('<script>'));
  });

  it('renders no message for login error keys inherited from Object.prototype (audit SEC-07)', async () => {
    for (const error of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const res = await handler.handle(req('login-page', { query: { error } }));
      assert.ok(!String(res.body).includes('class="err"'), error);
    }
    assert.ok(String((await handler.handle(req('login-page', { query: { error: 'invalid' } }))).body).includes('Invalid token.'));
  });

  it('rejects path traversal and unknown asset names', async () => {
    const session = await login(handler);
    for (const param of ['../package.json', '..%2Fpackage.json', 'index.html', '.env', 'missing.js']) {
      assert.equal((await handler.handle(req('asset', { param, headers: { cookie: session } }))).status, 404, param);
    }
  });

  it('sends restrictive security headers on every response', async () => {
    const session = await login(handler);
    for (const r of [req('index', { headers: { cookie: session } }), req('api-snapshot', { headers: { cookie: session } }), req('api-snapshot'), req('login-page')]) {
      const res = await handler.handle(r);
      assert.equal(res.headers['Cache-Control'], 'no-store, max-age=0');
      assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
      assert.equal(res.headers['X-Frame-Options'], 'DENY');
      assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
      assert.equal(res.headers['Cross-Origin-Resource-Policy'], 'same-origin');
      assert.match(res.headers['Content-Security-Policy'] ?? '', /frame-ancestors 'none'/);
      assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
    }
  });
});

describe('application-provided authorization', () => {
  it('gates every route, including login, when authorize returns false', async () => {
    const handler = new DashboardHandler(makeLens(), { auth: { token: TOKEN, authorize: () => false }, assets });
    for (const route of ['login-page', 'login-submit', ...PROTECTED.map(([r]) => r)] as DashboardRoute[]) {
      const res = await handler.handle(req(route, { body: { token: TOKEN }, headers: { authorization: `Bearer ${TOKEN}`, host: 'localhost:3000' } }));
      assert.equal(res.status, 403, route);
    }
  });

  it('works without a token when the application authorizes the request itself', async () => {
    const handler = new DashboardHandler(makeLens(), { auth: { authorize: (raw) => (raw as { user?: { role: string } }).user?.role === 'admin' }, assets });
    assert.equal((await handler.handle(req('api-snapshot', { raw: { user: { role: 'admin' } } }))).status, 200);
    assert.equal((await handler.handle(req('api-snapshot', { raw: { user: { role: 'viewer' } } }))).status, 403);
    assert.equal((await handler.handle(req('index', { raw: {} }))).status, 403);
    assert.equal((await handler.handle(req('login-page', { raw: { user: { role: 'admin' } } }))).status, 404);
  });

  it('denies when authorize throws', async () => {
    let reported = false;
    const handler = new DashboardHandler(makeLens(), {
      auth: { authorize: () => { throw new Error('auth backend down'); } },
      assets,
      onAuthorizeError: () => { reported = true; },
    });
    assert.equal((await handler.handle(req('api-snapshot'))).status, 403);
    assert.ok(reported);
  });

  it('only exact `true` counts as allowed', async () => {
    const handler = new DashboardHandler(makeLens(), { auth: { authorize: () => 'yes' as unknown as boolean }, assets });
    assert.equal((await handler.handle(req('api-snapshot'))).status, 403);
  });
});

describe('redaction end to end through the API', () => {
  it('no sensitive parameter or literal value appears in any API response', async () => {
    const lens = makeLens();
    const secrets = ['alice@example.com', 'hunter2-PASSWORD', 'tok-SYNTHETIC-not-a-key-0001', '4111111111111111', 'Bearer eyJhbGciOi'];
    const ctx = request(lens, 'POST', '/login?email=alice@example.com', '/login', () => {
      record(lens, 'SELECT * FROM user WHERE email = ? AND password_hash = ?', { params: [secrets[0], secrets[1]] });
      record(lens, `SELECT * FROM api_key WHERE token = '${secrets[2]}'`);
      record(lens, `UPDATE card SET pan = "${secrets[3]}" WHERE id = 7`);
      record(lens, 'INSERT INTO session (token) VALUES (?)', {
        params: [secrets[4]],
        error: Object.assign(new Error(`Duplicate entry '${secrets[4]}' for key 'token'`), { code: 'ER_DUP_ENTRY', errno: 1062, sqlMessage: `Duplicate entry '${secrets[4]}' for key 'token'` }),
      });
    });
    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets });
    const auth = { authorization: `Bearer ${TOKEN}` };
    const bodies: string[] = [String((await handler.handle(req('api-snapshot', { headers: auth }))).body)];
    for (const fp of lens.snapshot().fingerprints) bodies.push(String((await handler.handle(req('api-fingerprint', { param: fp.fingerprint, headers: auth }))).body));
    bodies.push(String((await handler.handle(req('api-request', { param: ctx.id, headers: auth }))).body));
    const all = bodies.join('\n');
    for (const s of secrets) assert.ok(!all.includes(s), `leaked ${s}`);
    assert.ok(!all.includes('paramHash'), 'internal parameter hash must not be serialized');
    assert.ok(all.includes('SELECT * FROM user WHERE email = ? AND password_hash = ?'));
  });

  it('the leaks found in the audit (SEC-03..SEC-06) reach no API response', async () => {
    const lens = makeLens();
    const secrets = ['hunter2secret', 'api_key_ABCDEF', 'alice@example.com', 'kXqTzwPLmNvRbYsDfGhJ'];
    const ctx = request(lens, 'GET', `/reset-password/${secrets[3]}`, undefined as unknown as string, () => {
      record(lens, String.raw`SELECT * FROM users WHERE note = 'C:\' AND password = '${secrets[0]}'`);
      record(lens, `SELECT id FROM t --\x01 ${secrets[1]}\nWHERE id = 1`);
      record(lens, 'CALL refund(?)', {
        params: [7],
        error: Object.assign(new Error(`Withdrawal refused for ${secrets[2]}`), { code: 'ER_SIGNAL_EXCEPTION', errno: 1644, sqlState: '45000', sqlMessage: `Withdrawal refused for ${secrets[2]}` }),
      });
    });
    const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets });
    const auth = { authorization: `Bearer ${TOKEN}` };
    const bodies: string[] = [String((await handler.handle(req('api-snapshot', { headers: auth }))).body)];
    for (const fp of lens.snapshot().fingerprints) bodies.push(String((await handler.handle(req('api-fingerprint', { param: fp.fingerprint, headers: auth }))).body));
    bodies.push(String((await handler.handle(req('api-request', { param: ctx.id, headers: auth }))).body));
    const all = bodies.join('\n');
    for (const s of secrets) assert.ok(!all.includes(s), `leaked ${s}`);
    assert.ok(all.includes('GET /:param/…'), 'an unmatched path keeps no segment that no route template declared (SA-09)');
    assert.ok(all.includes('Unhandled user-defined exception (SIGNAL)'));
  });
});

/** Bytes for the REL-08 fixtures, derived from a fixed public label when the test runs. The fixtures are no one's tokens and protect nothing. */
function derived(label: string): Buffer {
  return createHash('sha512').update(`sqlorbit test fixture: REL-08 ${label} (not a secret)`).digest();
}

/** A fixture built from `count` of the given parts. */
function drawn(label: string, parts: string[], count = 24): string {
  return Array.from(derived(label).subarray(0, count), (b) => parts[b % parts.length]).join('');
}

/** Twelve two-character parts, each a pair of neighbouring hex digits. */
function pairs(label: string): string {
  return drawn(label, ['fe', 'cb', 'de', 'ba', '98', '76', '54', '32', '10', 'ab', '67', '23'], 12);
}

/** How many adjacent characters are neighbours in the digits or the alphabet. */
function neighbours(token: string): number {
  return [...token].filter((c, i) => i > 0 && Math.abs(c.charCodeAt(0) - token.charCodeAt(i - 1)) === 1).length;
}

/** A REL-08 fixture, checked to have the property an earlier rule rejected: without it the test would pass for any token. */
function rel08(token: string, rejectedFor: (token: string) => boolean): string {
  assert.ok(/^[\w+/-]{24,64}$/.test(token) && rejectedFor(token), 'the fixture lost the property it stands for');
  return token;
}

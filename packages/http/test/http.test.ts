import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { getHeapSnapshot } from 'node:v8';
import express from 'express';
import Fastify, { type FastifyInstance } from 'fastify';
import { SQLOrbit, SQLOrbitConfigError } from '@sqlorbit/core';
import { createSQLOrbitHttp, matchDashboard, normalizeMountPath, requestPathname, type SQLOrbitHttp } from '@sqlorbit/http';

const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn: () => undefined, error: () => undefined };
const quiet = { warn: () => undefined, error: () => undefined, info: () => undefined };

const lensFor = (env = 'test', options = {}) => new SQLOrbit({ ...options }, silent, { NODE_ENV: env });

/** Stands in for a database driver: records a query from inside the current async context. */
function fakeQuery(lens: SQLOrbit, sql: string, params: unknown[]): void {
  lens.record({ sql, parameters: params, durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'fake' });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
}

/** A plain node:http application using the middleware. */
function plainApp(so: SQLOrbit & object, http: SQLOrbitHttp): Server {
  const mw = http.middleware();
  return createServer((req, res) => {
    mw(req, res, async () => {
      const m = /^\/items\/(\d+)$/.exec(req.url ?? '');
      if (!m) {
        res.statusCode = 404;
        res.end('app 404');
        return;
      }
      http.setRoute(req, '/items/:id');
      await delay(Math.random() * 10);
      fakeQuery(so, 'SELECT * FROM item WHERE id = $1', [m[1]]);
      await delay(Math.random() * 10);
      fakeQuery(so, 'SELECT * FROM price WHERE item_id = $1', [m[1]]);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: m[1] }));
    });
  });
}

const PROTECTED: Array<[string, string]> = [
  ['GET', '/__sqlorbit/'],
  ['GET', '/__sqlorbit/assets/app.js'],
  ['GET', '/__sqlorbit/api/snapshot'],
  ['GET', '/__sqlorbit/api/fingerprints/0123456789abcdef'],
  ['GET', `/__sqlorbit/api/fingerprints/x${'0123456789abcdef'.repeat(2)}`],
  ['GET', '/__sqlorbit/api/requests/abcd-1'],
  ['POST', '/__sqlorbit/api/reset'],
  ['POST', '/__sqlorbit/logout'],
];

describe('@sqlorbit/http: configuration', () => {
  it('requires authentication while enabled and rejects weak tokens', () => {
    assert.throws(() => createSQLOrbitHttp(lensFor(), { logger: quiet }), SQLOrbitConfigError);
    assert.throws(() => createSQLOrbitHttp(lensFor(), { auth: { token: 'password1password1password1' }, logger: quiet }), SQLOrbitConfigError);
  });

  it('needs no authentication and registers nothing when SQLOrbit is disabled (production default)', () => {
    const http = createSQLOrbitHttp(lensFor('production'), { logger: quiet });
    assert.equal(http.enabled, false);
  });

  it('validates the mount path', () => {
    assert.equal(normalizeMountPath('__sqlorbit'), '/__sqlorbit');
    assert.equal(normalizeMountPath('/admin/so/'), '/admin/so');
    for (const bad of ['', '/', '../x', 'a b', 'x?y', 'a//b']) assert.throws(() => normalizeMountPath(bad), SQLOrbitConfigError, bad);
  });

  it('maps only the dashboard routes, with the right methods', () => {
    const m = (method: string, p: string) => matchDashboard(method, p, '/__sqlorbit');
    assert.deepEqual(m('GET', '/__sqlorbit'), { kind: 'redirect', location: '/__sqlorbit/' });
    assert.deepEqual(m('GET', '/__sqlorbit/'), { kind: 'route', route: 'index' });
    assert.deepEqual(m('HEAD', '/__sqlorbit/api/snapshot'), { kind: 'route', route: 'api-snapshot' });
    assert.deepEqual(m('POST', '/__sqlorbit/login'), { kind: 'route', route: 'login-submit' });
    assert.deepEqual(m('GET', '/__sqlorbit/assets/app.js'), { kind: 'route', route: 'asset', param: 'app.js' });
    assert.deepEqual(m('GET', '/__sqlorbit/assets/%2E%2E%2Fsecret'), { kind: 'route', route: 'asset', param: '../secret' }); // rejected by the core handler
    for (const [method, p] of [['GET', '/__sqlorbit/api/reset'], ['POST', '/__sqlorbit/api/snapshot'], ['DELETE', '/__sqlorbit/'], ['GET', '/__sqlorbit/assets/a/b'], ['GET', '/__sqlorbit/assets/%E0%A4%A'], ['GET', '/__sqlorbit/nope']]) {
      assert.deepEqual(m(method as string, p as string), { kind: 'not-found' }, `${method} ${p}`);
    }
    assert.equal(requestPathname('//evil.example/__sqlorbit?x=1'), '/evil.example/__sqlorbit');
  });

  /**
   * PRD-07 (production readiness audit, milestone M1): requestPathname() matched RegExps against the raw URL, and V8 keeps the subject of the
   * last successful match reachable process-wide, so the URL and its query string outlived the request. It now uses indexOf and a character
   * loop. Same results as before, checked against the earlier implementation, and no RegExp subject left behind.
   */
  it('requestPathname: unchanged results, without matching a RegExp against the URL', () => {
    const before = (url: string | undefined): string => {
      const u = url ?? '/';
      const q = u.search(/[?#]/);
      return (q === -1 ? u : u.slice(0, q)).replace(/^[/\\]+/, '/');
    };
    const table: Array<[string | undefined, string]> = [
      [undefined, '/'],
      ['', ''],
      ['/', '/'],
      ['?', ''],
      ['#', ''],
      ['?a=1#b', ''],
      ['/a/b', '/a/b'],
      ['/a/b?x=1', '/a/b'],
      ['/a/b#frag?x', '/a/b'],
      ['/a/b?x#y', '/a/b'],
      ['//evil.example/__sqlorbit?x=1', '/evil.example/__sqlorbit'],
      ['\\\\evil.example/x', '/evil.example/x'],
      ['/\\/\\x?y', '/x'],
      ['///', '/'],
      ['relative/path?q', 'relative/path'],
      ['/a/\\b', '/a/\\b'],
      ['/%3F/x?y', '/%3F/x'],
      ['/caf\u00e9/\ud83d\ude00?x', '/caf\u00e9/\ud83d\ude00'],
    ];
    for (const [url, expected] of table) {
      assert.equal(requestPathname(url), expected, String(url));
      assert.equal(requestPathname(url), before(url), `same as before: ${String(url)}`);
    }
    // Generated URLs over the characters that matter here.
    const alphabet = ['/', '\\', '?', '#', 'a', '%', '.', '\u00e9'];
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    for (let n = 0; n < 5000; n++) {
      let url = '';
      for (let i = next() % 12; i > 0; i--) url += alphabet[next() % alphabet.length];
      assert.equal(requestPathname(url), before(url), JSON.stringify(url));
    }
    const legacy = RegExp as unknown as { input: string; lastMatch: string };
    /sentinel/.test('a sentinel subject');
    requestPathname('//notifications/feed?api_key=fixture-query-value#fragment');
    assert.equal(legacy.input, 'a sentinel subject', 'no RegExp was matched against the URL');
  });
});

describe('@sqlorbit/http: plain node:http application', () => {
  let lens: SQLOrbit;
  let http: SQLOrbitHttp;
  let server: Server;
  let base: string;
  before(async () => {
    lens = lensFor();
    http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    server = plainApp(lens, http);
    base = await listen(server);
  });
  after(async () => {
    await closeServer(server);
    lens.close();
  });

  it('denies unauthenticated access to every dashboard route', async () => {
    for (const [method, path] of PROTECTED) {
      const res = await fetch(base + path, { method, redirect: 'manual' });
      if (path === '/__sqlorbit/') {
        assert.equal(res.status, 303, path);
        assert.equal(res.headers.get('location'), '/__sqlorbit/login');
      } else {
        assert.equal(res.status, 401, `${method} ${path}`);
      }
      assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    }
  });

  it('serves the dashboard with a bearer token and through the login form', async () => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    const snap = await fetch(`${base}/__sqlorbit/api/snapshot`, { headers: auth });
    assert.equal(snap.status, 200);
    assert.match(snap.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const index = await fetch(`${base}/__sqlorbit/`, { headers: auth });
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<html/i);
    const login = await fetch(`${base}/__sqlorbit/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ token: TOKEN }) });
    assert.equal(login.status, 303);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
    const setCookie = login.headers.get('set-cookie') ?? '';
    for (const attr of ['HttpOnly', 'SameSite=Strict', 'Path=/__sqlorbit']) assert.ok(setCookie.includes(attr), attr);
    assert.ok(!setCookie.includes('Secure'), 'no Secure flag over plain HTTP');
    assert.equal((await fetch(`${base}/__sqlorbit/api/snapshot`, { headers: { cookie } })).status, 200);
    const reset = await fetch(`${base}/__sqlorbit/api/reset`, { method: 'POST', headers: { cookie } });
    assert.equal(reset.status, 403, 'reset without the CSRF header is refused');
  });

  it('redirects the bare mount path, 404s unknown dashboard paths and leaves other paths to the app', async () => {
    const bare = await fetch(`${base}/__sqlorbit`, { redirect: 'manual' });
    assert.equal(bare.status, 308);
    assert.equal(bare.headers.get('location'), '/__sqlorbit/');
    assert.equal((await fetch(`${base}/__sqlorbit/unknown`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);
    for (const p of ['/__sqlorbitX', '/users/__sqlorbit', '/']) {
      const res = await fetch(base + p);
      assert.equal(await res.text(), 'app 404', p);
    }
  });

  it('treats an oversized login body as a wrong token and stays responsive', async () => {
    const res = await fetch(`${base}/__sqlorbit/login`, { method: 'POST', redirect: 'manual', body: `token=${'x'.repeat(100_000)}` });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/__sqlorbit/login?error=invalid');
    assert.equal((await fetch(`${base}/items/1`)).status, 200);
  });

  it('answers HEAD without a body', async () => {
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const r = httpRequest(`${base}/__sqlorbit/api/snapshot`, { method: 'HEAD', headers: { authorization: `Bearer ${TOKEN}` } }, resolve);
      r.on('error', reject);
      r.end();
    });
    assert.equal(res.statusCode, 200);
    let bytes = 0;
    for await (const chunk of res) bytes += (chunk as Buffer).length;
    assert.equal(bytes, 0);
  });

  it('attributes queries of 40 concurrent requests to the right request and route; dashboard traffic is not recorded', async () => {
    lens.reset();
    await Promise.all(Array.from({ length: 40 }, (_, i) => fetch(`${base}/items/${i}`).then((r) => r.json())));
    await fetch(`${base}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } });
    await delay(20);
    const requests = lens.store.getRequests();
    assert.equal(requests.length, 40);
    for (const r of requests) {
      assert.equal(r.queryCount, 2);
      assert.equal(r.route, '/items/:id');
    }
    for (const e of lens.store.getEvents()) {
      const id = (e.request?.path ?? '').length > 0 ? e.request : undefined;
      assert.ok(id, 'every query belongs to a request');
    }
    const byRequest = new Map<string, number>();
    for (const e of lens.store.getEvents()) byRequest.set(e.request!.id, (byRequest.get(e.request!.id) ?? 0) + 1);
    assert.deepEqual([...new Set(byRequest.values())], [2]);
  });

  it('records queries outside any request without a request', () => {
    lens.reset();
    fakeQuery(lens, 'SELECT 1', []);
    assert.equal(lens.store.getEvents()[0]?.request, undefined);
  });
});

describe('@sqlorbit/http: disabled and closed', () => {
  it('serves nothing and tracks nothing when disabled: dashboard URLs reach the application', async () => {
    const lens = lensFor('production');
    const http = createSQLOrbitHttp(lens, { logger: quiet });
    const server = plainApp(lens, http);
    const base = await listen(server);
    try {
      const res = await fetch(`${base}/__sqlorbit/api/snapshot`);
      assert.equal(await res.text(), 'app 404');
      await fetch(`${base}/items/1`);
      assert.equal(lens.store.getEvents().length, 0);
      assert.equal(await http.listen(), undefined);
    } finally {
      await closeServer(server);
    }
  });

  it('stops tracking after sqlOrbit.close()', async () => {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    const server = plainApp(lens, http);
    const base = await listen(server);
    try {
      await fetch(`${base}/items/1`);
      assert.equal(lens.store.getEvents().length, 2);
      lens.close();
      assert.equal(http.enabled, false);
      await fetch(`${base}/items/2`);
      assert.equal(lens.store.getEvents().length, 2);
      assert.equal(await (await fetch(`${base}/__sqlorbit/api/snapshot`)).text(), 'app 404');
    } finally {
      await closeServer(server);
    }
  });
});

describe('@sqlorbit/http: standalone dashboard server', () => {
  it('listens on loopback by default, requires auth, and is closed by sqlOrbit.close()', async () => {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    const dash = await http.listen();
    assert.ok(dash);
    assert.match(dash.url, /^http:\/\/127\.0\.0\.1:\d+\/__sqlorbit\/$/);
    assert.equal((await fetch(`${dash.url}api/snapshot`)).status, 401);
    assert.equal((await fetch(`${dash.url}api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
    const root = await fetch(dash.url.replace('/__sqlorbit/', '/'), { redirect: 'manual' });
    assert.equal(root.status, 302);
    lens.close();
    await delay(20);
    assert.equal(dash.server.listening, false);
    await assert.rejects(fetch(`${dash.url}api/snapshot`));
  });

  it('refuses a non-loopback host unless allowRemote is set on the integration (SA-02)', async () => {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    await assert.rejects(http.listen({ host: '0.0.0.0' }), SQLOrbitConfigError);
    await assert.rejects(http.listen({ host: '0.0.0.0', allowRemote: true } as never), /createSQLOrbitHttp/);
    await http.close();
    const remote = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet, allowRemote: true });
    const dash = await remote.listen({ host: '0.0.0.0' });
    assert.ok(dash);
    await dash.close();
    await dash.close(); // idempotent
    lens.close();
  });
});

describe('@sqlorbit/http: access control options', () => {
  it('passes the Node.js request to authorize() and denies on false or throw', async () => {
    const lens = lensFor();
    const seen: unknown[] = [];
    const http = createSQLOrbitHttp(lens, {
      auth: {
        authorize: (req) => {
          seen.push(req);
          const h = (req as IncomingMessage).headers['x-admin'];
          if (h === 'throw') throw new Error('boom secret_authorize_marker');
          return h === 'yes';
        },
      },
      logger: { warn: (m: string) => logged.push(m), error: (m: string) => logged.push(m) },
    });
    const logged: string[] = [];
    const dash = (await http.listen())!;
    try {
      assert.equal((await fetch(`${dash.url}api/snapshot`)).status, 403);
      assert.equal((await fetch(`${dash.url}api/snapshot`, { headers: { 'x-admin': 'throw' } })).status, 403);
      assert.equal((await fetch(`${dash.url}api/snapshot`, { headers: { 'x-admin': 'yes' } })).status, 200);
      assert.ok(seen.every((r) => typeof (r as IncomingMessage).headers === 'object'));
      // F-4: the callback's exception text never reaches the log, only a fixed line.
      assert.ok(logged.includes('auth.authorize threw (Error); access denied'), JSON.stringify(logged));
      assert.doesNotMatch(logged.join('\n'), /boom|secret_authorize_marker/);
    } finally {
      lens.close();
    }
  });

  it('a throwing logger cannot break dashboard error handling: failing options and authorize() still get a response', async () => {
    const down = () => {
      throw new Error('logger down');
    };
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, {
      auth: {
        authorize: (req) => {
          if ((req as IncomingMessage).headers['x-admin'] === 'throw') throw new Error('boom');
          return true;
        },
      },
      clientAddress: (req) => {
        if (req.headers['x-client'] === 'throw') throw new Error('no address');
        return '127.0.0.1';
      },
      logger: { info: down, warn: down, error: down },
    });
    const dash = (await http.listen())!;
    try {
      assert.equal((await fetch(`${dash.url}api/snapshot`)).status, 200);
      assert.equal((await fetch(`${dash.url}api/snapshot`, { headers: { 'x-client': 'throw' } })).status, 500);
      assert.equal((await fetch(`${dash.url}api/snapshot`, { headers: { 'x-admin': 'throw' } })).status, 403);
    } finally {
      lens.close();
    }
  });

  it('limits failed bearer attempts per client address, using the clientAddress option', async () => {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, {
      auth: { token: TOKEN, maxFailedLogins: 3 },
      clientAddress: (req) => String(req.headers['x-test-client'] ?? 'none'),
      logger: quiet,
    });
    const dash = (await http.listen())!;
    try {
      const attempt = (client: string, token = 'wrong') =>
        fetch(`${dash.url}api/snapshot`, { headers: { authorization: `Bearer ${token}`, 'x-test-client': client } }).then((r) => r.status);
      for (let i = 0; i < 3; i++) assert.equal(await attempt('a'), 401);
      assert.equal(await attempt('a', TOKEN), 429, 'locked, even with the right token');
      assert.equal(await attempt('b', TOKEN), 200, 'other clients are unaffected');
    } finally {
      lens.close();
    }
  });
});

describe('@sqlorbit/http: Express', () => {
  let lens: SQLOrbit;
  let server: Server;
  let base: string;
  before(async () => {
    lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    const app = express();
    app.use(express.json());
    app.use(http.middleware());
    const router = express.Router();
    router.get('/items/:id', async (req, res) => {
      await delay(Math.random() * 5);
      fakeQuery(lens, 'SELECT * FROM item WHERE id = $1', [req.params.id]);
      res.json({ id: req.params.id });
    });
    app.use('/api', router);
    server = createServer(app);
    base = await listen(server);
  });
  after(async () => {
    await closeServer(server);
    lens.close();
  });

  it('records the route template Express matched (including the router prefix)', async () => {
    lens.reset();
    await Promise.all(Array.from({ length: 10 }, (_, i) => fetch(`${base}/api/items/${i}`)));
    await delay(20);
    const requests = lens.store.getRequests();
    assert.equal(requests.length, 10);
    assert.ok(requests.every((r) => r.route === '/api/items/:id' && r.queryCount === 1));
  });

  it('accepts a JSON login body parsed by express.json() and protects the API', async () => {
    assert.equal((await fetch(`${base}/__sqlorbit/api/snapshot`)).status, 401);
    const login = await fetch(`${base}/__sqlorbit/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    assert.equal(login.status, 303);
    assert.match(login.headers.get('set-cookie') ?? '', /sqlorbit_session=/);
  });
});

describe('@sqlorbit/http: security assessment SA-06 (Secure cookie behind a TLS proxy)', () => {
  /**
   * Express app with SQLOrbit, optionally behind a proxy that Express trusts. allowRemote: the
   * requests carry X-Forwarded-Proto, which otherwise marks them as proxied and refused (SA-02).
   */
  async function expressApp(trustProxy?: unknown, logger: { info?(m: string): void; warn(m: string): void; error(m: string): void } = quiet) {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger, allowRemote: true });
    const app = express();
    if (trustProxy !== undefined) app.set('trust proxy', trustProxy);
    app.use(http.middleware());
    const server = createServer(app);
    const base = await listen(server);
    return { base, close: async () => { await closeServer(server); lens.close(); } };
  }

  it('SA-06: behind a trusted TLS proxy, Express\'s req.secure sets the Secure flag', async () => {
    const app = await expressApp('loopback');
    try {
      const login = await fetch(`${app.base}/__sqlorbit/login`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https' },
        body: `token=${encodeURIComponent(TOKEN)}`,
      });
      assert.equal(login.status, 303);
      assert.match(login.headers.get('set-cookie') ?? '', /; Secure/);
    } finally {
      await app.close();
    }
  });

  it('SA-06: an untrusted X-Forwarded-Proto is not believed, and the mismatch is logged once', async () => {
    const warnings: string[] = [];
    const app = await expressApp(undefined, { ...quiet, warn: (m: string) => void warnings.push(m) });
    try {
      for (let i = 0; i < 2; i++) {
        const login = await fetch(`${app.base}/__sqlorbit/login`, {
          method: 'POST', redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https' },
          body: `token=${encodeURIComponent(TOKEN)}`,
        });
        assert.doesNotMatch(login.headers.get('set-cookie') ?? '', /Secure/);
      }
      const notes = warnings.filter((w) => /X-Forwarded-Proto/.test(w));
      assert.equal(notes.length, 1);
      assert.match(notes[0] as string, /cookieSecure: true/);
    } finally {
      await app.close();
    }
  });

  it('SA-06: plain node:http ignores X-Forwarded-Proto entirely', async () => {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet, allowRemote: true });
    const server = plainApp(lens, http);
    const base = await listen(server);
    try {
      const login = await fetch(`${base}/__sqlorbit/login`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https' },
        body: `token=${encodeURIComponent(TOKEN)}`,
      });
      assert.equal(login.status, 303, 'the login succeeded, so a cookie was set');
      assert.doesNotMatch(login.headers.get('set-cookie') ?? '', /Secure/);
    } finally {
      await closeServer(server);
      lens.close();
    }
  });
});

describe('@sqlorbit/http: Fastify', () => {
  let lens: SQLOrbit;
  let app: FastifyInstance;
  let base: string;
  before(async () => {
    lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    app = Fastify({ logger: false });
    // The documented recipe (README): serve the dashboard from the raw request, track everything else.
    app.addHook('onRequest', (request, reply, done) => {
      if (http.isDashboardRequest(request.raw)) {
        reply.hijack();
        void http.handleDashboard(request.raw, reply.raw);
        return;
      }
      http.trackRequest(request.raw, reply.raw, done);
    });
    app.addHook('preHandler', (request, _reply, done) => {
      if (request.routeOptions.url) http.setRoute(request.raw, request.routeOptions.url);
      done();
    });
    app.get('/items/:id', async (request) => {
      await delay(Math.random() * 5);
      fakeQuery(lens, 'SELECT * FROM item WHERE id = $1', [(request.params as { id: string }).id]);
      return { ok: true };
    });
    app.post('/items/:id', async (request) => {
      fakeQuery(lens, 'UPDATE item SET name = $1 WHERE id = $2', [(request.body as { name: string }).name, (request.params as { id: string }).id]);
      return { ok: true };
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await app.close();
    lens.close();
  });

  it('attributes queries to requests, also after body parsing, with Fastify route templates', async () => {
    lens.reset();
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => fetch(`${base}/items/${i}`)),
      ...Array.from({ length: 10 }, (_, i) =>
        fetch(`${base}/items/${i}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x'.repeat(50_000) }) }),
      ),
    ]);
    await delay(20);
    const requests = lens.store.getRequests();
    assert.equal(requests.length, 20);
    assert.ok(requests.every((r) => r.route === '/items/:id' && r.queryCount === 1), JSON.stringify(requests.map((r) => [r.method, r.route, r.queryCount])));
    assert.ok(lens.store.getEvents().every((e) => e.request !== undefined));
  });

  it('serves the protected dashboard, including the form login from the raw request body', async () => {
    assert.equal((await fetch(`${base}/__sqlorbit/api/snapshot`)).status, 401);
    const login = await fetch(`${base}/__sqlorbit/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ token: TOKEN }) });
    assert.equal(login.status, 303);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
    const snap = await fetch(`${base}/__sqlorbit/api/snapshot`, { headers: { cookie } });
    assert.equal(snap.status, 200);
    assert.equal((await fetch(`${base}/elsewhere`)).status, 404, "Fastify's own 404 for other paths");
  });
});

describe('@sqlorbit/http: failure isolation', () => {
  it('runs the request unscoped when scope setup throws, with the response unchanged', async () => {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    (lens as { beginRequest: unknown }).beginRequest = () => {
      throw new Error('injected');
    };
    const server = plainApp(lens, http);
    const base = await listen(server);
    try {
      const res = await fetch(`${base}/items/7`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { id: '7' });
      assert.equal(lens.store.getRequests().length, 0);
      assert.equal(lens.store.getEvents().length, 2, 'queries are still recorded, without a request');
    } finally {
      await closeServer(server);
      lens.close();
    }
  });

  it('leaves the response unchanged when the route option throws at request end', async () => {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, {
      auth: { token: TOKEN },
      logger: quiet,
      route: () => {
        throw new Error('injected');
      },
    });
    const server = createServer((req, res) => http.trackRequest(req, res, () => res.end('ok')));
    const base = await listen(server);
    try {
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`${base}/x`);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), 'ok');
      }
    } finally {
      await closeServer(server);
      lens.close();
    }
  });

  it('answers 500 for a dashboard request that fails internally; the application keeps working', async () => {
    const lens = lensFor();
    const errors: string[] = [];
    const http = createSQLOrbitHttp(lens, {
      auth: { token: TOKEN },
      logger: { ...quiet, error: (m: string) => void errors.push(m) },
      clientAddress: () => {
        throw new Error('injected');
      },
    });
    const server = plainApp(lens, http);
    const base = await listen(server);
    try {
      const res = await fetch(`${base}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { error: 'internal_error' });
      assert.match(errors.join('\n'), /dashboard request failed \(Error\)/);
      assert.doesNotMatch(errors.join('\n'), /injected/, 'F-4: the exception message is never logged');
      assert.equal((await fetch(`${base}/items/1`)).status, 200);
    } finally {
      await closeServer(server);
      lens.close();
    }
  });
});

describe('@sqlorbit/http: request scope API', () => {
  it('runInRequest re-enters the scope; trackRequest is idempotent per request', async () => {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      http.trackRequest(req, res, () => {
        const inner = lens.context.current();
        http.trackRequest(req, res, () => assert.equal(lens.context.current(), inner, 'second trackRequest reuses the scope'));
        setImmediate(() => {
          // simulate a framework callback that lost the async context
          lens.context.storage.run(undefined, () => {
            assert.equal(lens.context.current(), undefined);
            http.runInRequest(req, () => fakeQuery(lens, 'SELECT 1', []));
            res.end('ok');
          });
        });
      });
    });
    const base = await listen(server);
    try {
      await fetch(`${base}/x`);
      await delay(10);
      assert.equal(lens.store.getRequests().length, 1);
      assert.equal(lens.store.getRequests()[0]?.queryCount, 1);
    } finally {
      await closeServer(server);
      lens.close();
    }
  });
});

describe('@sqlorbit/http: security assessment SA-03 (application CORS)', () => {
  /** Express app with the application's own permissive, credentialed CORS registered before SQLOrbit. */
  async function corsApp() {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    const app = express();
    app.use((req, res, next) => {
      // What cors({ origin: true, credentials: true }) sends.
      if (req.headers.origin) {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Expose-Headers', 'Set-Cookie');
      }
      next();
    });
    app.use(http.middleware());
    const server = createServer(app);
    const base = await listen(server);
    const login = await fetch(`${base}/__sqlorbit/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `token=${encodeURIComponent(TOKEN)}` });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string;
    return { lens, base, cookie, close: async () => { await closeServer(server); lens.close(); } };
  }

  it('SA-03: a credentialed cross-origin read is refused and carries no CORS grant from the application', async () => {
    const app = await corsApp();
    try {
      const evil = 'http://localhost:4000';
      const r = await fetch(`${app.base}/__sqlorbit/api/snapshot`, { headers: { cookie: app.cookie, origin: evil, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors' } });
      assert.equal(r.status, 403);
      assert.equal(r.headers.get('access-control-allow-origin'), null);
      assert.equal(r.headers.get('access-control-allow-credentials'), null);
      // Even a read the handler allows never carries the application's CORS headers.
      const own = await fetch(`${app.base}/__sqlorbit/api/snapshot`, { headers: { cookie: app.cookie, origin: app.base, 'sec-fetch-site': 'same-origin' } });
      assert.equal(own.status, 200);
      assert.equal(own.headers.get('access-control-allow-origin'), null);
      // The application's own routes keep its CORS headers.
      const appRoute = await fetch(`${app.base}/elsewhere`, { headers: { origin: evil } });
      assert.equal(appRoute.headers.get('access-control-allow-origin'), evil);
    } finally {
      await app.close();
    }
  });
});

describe('@sqlorbit/http: failed statements over HTTP (failed-query confidentiality)', () => {
  it('serves withheld rows under their "x" fingerprint and never the SQL', async () => {
    const lens = lensFor();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    const server = plainApp(lens, http);
    const base = await listen(server);
    try {
      lens.record({ sql: 'SELECT * FROM t WHERE api_key = sk_live_http_secret', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'fake', error: Object.assign(new Error('column "sk_live_http_secret" does not exist'), { code: '42703' }) });
      const headers = { authorization: `Bearer ${TOKEN}` };
      const snapshot = await (await fetch(`${base}/__sqlorbit/api/snapshot`, { headers })).text();
      assert.doesNotMatch(snapshot, /sk_live_http_secret/);
      const fp = (JSON.parse(snapshot) as { fingerprints: Array<{ fingerprint: string; sqlWithheld: boolean }> }).fingerprints[0]!;
      assert.match(fp.fingerprint, /^x[0-9a-f]{32}$/);
      assert.equal(fp.sqlWithheld, true);
      const res = await fetch(`${base}/__sqlorbit/api/fingerprints/${fp.fingerprint}`, { headers });
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.doesNotMatch(body, /sk_live_http_secret/);
      assert.match(body, /failed statements: SQL withheld/);
      assert.match(body, /"code":"42703"/);
      assert.equal((await fetch(`${base}/__sqlorbit/api/fingerprints/x${'f'.repeat(32)}`, { headers })).status, 404);
      assert.equal((await fetch(`${base}/__sqlorbit/api/fingerprints/x${'f'.repeat(31)}`, { headers })).status, 404);
    } finally {
      await closeServer(server);
      lens.close();
    }
  });
});

/**
 * M1.1 (finding F1 of the M1 verification): for an Express mount, @sqlorbit/http builds the template from `req.baseUrl`, which is a slice
 * of the request URL. A one-segment mount of 13 or more characters (`/organizations`) gave a route string that kept the whole URL,
 * query string included, reachable from the retained request record. Below the instance's 256 learned route words, learning the
 * route flattened the string as a side effect; at the limit learning stops, so the URL stayed reachable for as long as the record did.
 * The stored route is now a string of its own.
 *
 * A heap snapshot runs a full garbage collection first (no --expose-gc needed). Markers are synthetic; only reversed copies are kept.
 * Express keeps the path of the last match on its router layer, so each scenario sends a second, harmless request before the
 * snapshot: what is then still reachable is held by SQLOrbit, not by Express.
 */
describe('@sqlorbit/http: the stored Express route keeps no request URL reachable (M1.1, F1)', () => {
  const flat = (s: string): string => Buffer.from(s, 'utf8').toString('utf8');
  const reverse = (s: string): string => [...s].reverse().join('');
  const marker = (name: string): string => `ZQ${name}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  async function heapHolds(reversed: string): Promise<boolean> {
    const chunks: Buffer[] = [];
    for await (const chunk of getHeapSnapshot()) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8').includes(reverse(reversed));
  }

  /** One request without a client connection pool, so the client keeps nothing either. */
  function getOnce(base: string, path: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(`${base}${path}`, { agent: false }, (res: IncomingMessage) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
  }

  /** Sends one request with a marker in its query string after `learned` route words, then reports what is reachable and stored. */
  async function scenario(name: string, learned: number) {
    const lens = lensFor();
    for (let i = 0; i < learned; i++) lens.context.learnRoute(`/w${i}x/:id`);
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    const app = express();
    app.use(http.middleware());
    const router = express.Router();
    router.get('/:id', (_req, res) => {
      res.send('ok');
    });
    app.use('/organizations', router);
    const server = createServer(app);
    const base = await listen(server);
    const reversed = await (async (): Promise<string> => {
      const m = marker(name);
      assert.equal(await getOnce(base, flat(`/organizations/42?api_key=${m}&session=${m}`)), 200);
      return flat(reverse(m));
    })();
    assert.equal(await getOnce(base, '/organizations/7'), 200);
    await closeServer(server);
    const held = await heapHolds(reversed);
    // Read only after the snapshot: comparing a string flattens it, which would hide what it kept reachable.
    const stored = lens.store.getRequests().map((r) => ({ path: r.path, route: r.route }));
    lens.close();
    return { held, stored, words: learned };
  }

  it('the method finds a URL that only a slice keeps reachable (control)', async () => {
    let reversed = '';
    const kept = ((): string => {
      const m = marker('control');
      reversed = flat(reverse(m));
      return flat(`/organizations/42?api_key=${m}`).slice(0, 14); // "/organizations": its parent is the whole URL
    })();
    assert.equal(await heapHolds(reversed), true);
    assert.equal(kept.length, 14);
  });

  it('holds no request URL before, at and after the learned route-word limit, and keeps the route template', async () => {
    for (const learned of [0, 255, 256, 300]) {
      const r = await scenario(`route${learned}`, learned);
      assert.equal(r.held, false, `${learned} route words learned before the request: the request URL is still reachable`);
      assert.equal(r.stored.length, 2, String(learned));
      for (const s of r.stored) {
        assert.equal(s.route, '/organizations/:id', String(learned));
        assert.doesNotMatch(`${s.path} ${s.route}`, /[?#]|api_key|ZQ/, String(learned));
      }
    }
  });
});

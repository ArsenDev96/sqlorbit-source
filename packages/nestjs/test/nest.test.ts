import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { request as httpRequest } from 'node:http';
import { Controller, Get, Inject, Injectable, Module, Param, type CanActivate, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SQLOrbit, SQLOrbitConfigError } from '@sqlorbit/core';
import { SQLORBIT, SQLOrbitModule, type SQLOrbitModuleOptions } from '@sqlorbit/nestjs';

const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn: () => undefined, error: () => undefined };

/** Stands in for an ORM: records a query from inside the request's async context. */
@Controller('items')
class ItemsController {
  constructor(@Inject(SQLORBIT) private readonly lens: SQLOrbit) {}

  private query(sql: string, params: unknown[]) {
    this.lens.record({ sql, parameters: params, durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'fake' });
  }

  @Get(':id')
  async one(@Param('id') id: string) {
    await delay(Math.random() * 10);
    this.query('SELECT * FROM item WHERE id = ?', [id]);
    await delay(Math.random() * 10);
    this.query('SELECT * FROM price WHERE itemId = ?', [id]);
    return { id };
  }
}

@Injectable()
class HeaderGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    return ctx.switchToHttp().getRequest<{ headers: Record<string, string> }>().headers['x-admin'] === 'yes';
  }
}

async function start(
  options: Partial<SQLOrbitModuleOptions> & { lens?: SQLOrbit },
  prefix?: string,
  trustProxy?: unknown,
): Promise<{ app: INestApplication; url: string; lens: SQLOrbit }> {
  const lens = options.lens ?? new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });
  @Module({ imports: [SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: { token: TOKEN }, ...options })], controllers: [ItemsController] })
  class AppModule {}
  const app = await NestFactory.create(AppModule, { logger: false });
  if (prefix) app.setGlobalPrefix(prefix);
  if (trustProxy !== undefined) app.getHttpAdapter().getInstance().set('trust proxy', trustProxy);
  await app.listen(0, '127.0.0.1');
  return { app, url: (await app.getUrl()).replace('[::1]', '127.0.0.1'), lens };
}

describe('NestJS module: request correlation', () => {
  let ctx: Awaited<ReturnType<typeof start>>;
  before(async () => (ctx = await start({})));
  after(async () => ctx.app.close());

  it('attributes queries of 40 concurrent HTTP requests to the right request and route template', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `${1000 + i}`);
    await Promise.all(ids.map((id) => fetch(`${ctx.url}/items/${id}`).then((r) => r.text())));
    await delay(20);
    const events = ctx.lens.store.getEvents();
    assert.equal(events.length, 80);
    const byRequest = new Map<string, number>();
    for (const e of events) {
      assert.ok(e.request, 'every query must carry a request');
      byRequest.set(e.request.id, (byRequest.get(e.request.id) ?? 0) + 1);
    }
    assert.equal(byRequest.size, 40);
    for (const n of byRequest.values()) assert.equal(n, 2);
    const snap = ctx.lens.snapshot();
    assert.equal(snap.endpoints.length, 1);
    assert.equal(snap.endpoints[0]?.endpoint, 'GET /items/:id');
    assert.equal(snap.endpoints[0]?.requests, 40);
    assert.equal(snap.endpoints[0]?.avgQueriesPerRequest, 2);
    assert.equal(snap.summary.possibleNPlusOne, 0);
  });

  it('keeps tokens in unmatched paths out of the dashboard API (audit SEC-06)', async () => {
    // Nest 11 on Express 5 reports its catch-all 404 route ("/{*path}") as the template, Nest 10 on Express 4 its
    // "/*" (M5.2); requests ended before routing fall back to normalizePath(), covered in core's http and context tests.
    const token = 'kXqTzwPLmNvRbYsDfGhJ';
    assert.equal((await fetch(`${ctx.url}/reset-password/${token}`)).status, 404);
    await delay(10);
    const body = await (await fetch(`${ctx.url}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } })).text();
    assert.ok(!body.includes(token));
    assert.ok(body.includes('GET /{*path}') || body.includes('GET /*"') || body.includes('GET /reset-password/…'));
  });

  it('does not record the dashboard’s own traffic', async () => {
    const before = ctx.lens.store.counters.requests;
    await fetch(`${ctx.url}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } });
    await delay(10);
    assert.equal(ctx.lens.store.counters.requests, before);
  });

  it('serves a failed statement under its "x" fingerprint, SQL withheld (failed-query confidentiality)', async () => {
    const e = ctx.lens.record({ sql: 'SELECT * FROM t WHERE token = nest_secret_value', durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'fake', error: Object.assign(new Error('x'), { errno: 1054 }), context: null })!;
    assert.match(e.info.fingerprint, /^x[0-9a-f]{32}$/);
    await delay(1100); // the API may answer from an analysis up to SNAPSHOT_MAX_AGE_MS old (earlier tests fetched one)
    const res = await fetch(`${ctx.url}/__sqlorbit/api/fingerprints/${e.info.fingerprint}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /failed statements: SQL withheld/);
    assert.doesNotMatch(body, /nest_secret_value/);
    assert.equal((await fetch(`${ctx.url}/__sqlorbit/api/fingerprints/x${'f'.repeat(32)}`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);
  });
});

describe('NestJS module: dashboard protection over HTTP', () => {
  let ctx: Awaited<ReturnType<typeof start>>;
  before(async () => (ctx = await start({})));
  after(async () => ctx.app.close());

  const routes: Array<[string, string]> = [
    ['GET', '/__sqlorbit/'],
    ['GET', '/__sqlorbit/assets/app.js'],
    ['GET', '/__sqlorbit/assets/app.css'],
    ['GET', '/__sqlorbit/api/snapshot'],
    ['GET', '/__sqlorbit/api/fingerprints/0123456789abcdef'],
    ['GET', `/__sqlorbit/api/fingerprints/x${'0123456789abcdef'.repeat(2)}`],
    ['GET', '/__sqlorbit/api/requests/abcd-1'],
    ['POST', '/__sqlorbit/api/reset'],
    ['POST', '/__sqlorbit/logout'],
  ];

  for (const [method, path] of routes) {
    it(`${method} ${path} without credentials is rejected`, async () => {
      const res = await fetch(`${ctx.url}${path}`, { method, redirect: 'manual' });
      assert.ok(res.status === 401 || res.status === 303, `got ${res.status}`);
      const text = await res.text();
      assert.ok(!text.includes('summary') && !text.includes('SQLOrbit dashboard script'));
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    });
  }

  it('redirects /__sqlorbit to /__sqlorbit/ so relative asset URLs resolve', async () => {
    const res = await fetch(`${ctx.url}/__sqlorbit`, { redirect: 'manual' });
    assert.equal(res.status, 308);
    assert.equal(res.headers.get('location'), '/__sqlorbit/');
  });

  it('never redirects to another host (no protocol-relative Location)', async () => {
    for (const p of ['//evil.example/__sqlorbit', '//evil.example/__sqlorbit/', '/\\evil.example/__sqlorbit/']) {
      const res = await fetch(`${ctx.url}${p}`, { redirect: 'manual' });
      const location = res.headers.get('location') ?? '';
      assert.ok(!location.startsWith('//') && !location.startsWith('/\\') && !/^[a-z]+:/i.test(location), `${p} -> ${res.status} ${location}`);
    }
  });

  it('serves the login page publicly with a strict CSP and no data', async () => {
    const res = await fetch(`${ctx.url}/__sqlorbit/login`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const html = await res.text();
    assert.match(html, /Access token/);
  });

  it('logs in with a urlencoded form post and then serves UI, assets and API with the cookie', async () => {
    const login = await fetch(`${ctx.url}/__sqlorbit/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(TOKEN)}`,
    });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get('location'), '/__sqlorbit/');
    const setCookie = login.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = setCookie.split(';')[0] as string;
    for (const path of ['/__sqlorbit/', '/__sqlorbit/assets/app.js', '/__sqlorbit/api/snapshot']) {
      const res = await fetch(`${ctx.url}${path}`, { headers: { cookie } });
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
    }
  });

  it('rejects a wrong token', async () => {
    const res = await fetch(`${ctx.url}/__sqlorbit/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ token: 'not-the-token' }),
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('set-cookie'), null);
  });

  it('does not let a path traversal reach other files', async () => {
    for (const p of ['/__sqlorbit/assets/..%2F..%2Fpackage.json', '/__sqlorbit/assets/%2e%2e%2Findex.js', '/__sqlorbit/assets/index.html']) {
      const res = await fetch(`${ctx.url}${p}`, { headers: { authorization: `Bearer ${TOKEN}` } });
      assert.ok(res.status === 404, `${p} -> ${res.status}`);
    }
  });
});

describe('NestJS module: configuration and integration options', () => {
  it('is disabled by default in production: no dashboard routes and no request tracking', async () => {
    const lens = new SQLOrbit({}, silent, { NODE_ENV: 'production' });
    const ctx = await start({ lens });
    try {
      for (const p of ['/__sqlorbit/', '/__sqlorbit/login', '/__sqlorbit/api/snapshot']) {
        const res = await fetch(`${ctx.url}${p}`, { headers: { authorization: `Bearer ${TOKEN}` } });
        assert.equal(res.status, 404, p);
      }
      await fetch(`${ctx.url}/items/1`);
      assert.equal(lens.store.eventCount, 0);
    } finally {
      await ctx.app.close();
    }
  });

  it('fails at startup when enabled without authentication', () => {
    const lens = new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'development' });
    assert.throws(() => SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: {} }), SQLOrbitConfigError);
    assert.throws(() => SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: { token: 'admin' } }), SQLOrbitConfigError);
  });

  it('applies application guards to UI and API alike', async () => {
    const ctx = await start({ guards: [HeaderGuard] });
    try {
      const denied = await fetch(`${ctx.url}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(denied.status, 403);
      const deniedUi = await fetch(`${ctx.url}/__sqlorbit/login`);
      assert.equal(deniedUi.status, 403);
      const ok = await fetch(`${ctx.url}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}`, 'x-admin': 'yes' } });
      assert.equal(ok.status, 200);
    } finally {
      await ctx.app.close();
    }
  });

  it('supports authorize() reusing request state set by the application', async () => {
    const ctx = await start({ auth: { authorize: (req) => (req as { headers: Record<string, string> }).headers['x-role'] === 'dba' } });
    try {
      assert.equal((await fetch(`${ctx.url}/__sqlorbit/api/snapshot`)).status, 403);
      assert.equal((await fetch(`${ctx.url}/__sqlorbit/api/snapshot`, { headers: { 'x-role': 'dba' } })).status, 200);
    } finally {
      await ctx.app.close();
    }
  });

  it('bearer failures are limited per client over HTTP; spoofed X-Forwarded-For does not reset the budget (audit SEC-01)', async () => {
    // allowRemote: a forwarded request is otherwise refused before the limiter (SA-02); these model a proxy.
    const bearer = (url: string, token: string, xff: string) =>
      fetch(`${url}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': xff } }).then((r) => r.status);

    // No trust proxy (Express default): X-Forwarded-For is ignored, so rotating it does not help.
    let ctx = await start({ auth: { token: TOKEN, maxFailedLogins: 3 }, allowRemote: true });
    try {
      for (let i = 1; i <= 3; i++) assert.equal(await bearer(ctx.url, 'wrong', `198.51.100.${i}`), 401);
      assert.equal(await bearer(ctx.url, TOKEN, '198.51.100.99'), 429);
    } finally {
      await ctx.app.close();
    }

    // Blanket trust proxy: X-Forwarded-For is client-controlled; the connection address is used.
    ctx = await start({ auth: { token: TOKEN, maxFailedLogins: 3 }, allowRemote: true }, undefined, true);
    try {
      for (let i = 1; i <= 3; i++) assert.equal(await bearer(ctx.url, 'wrong', `198.51.100.${i}`), 401);
      assert.equal(await bearer(ctx.url, TOKEN, '198.51.100.99'), 429);
    } finally {
      await ctx.app.close();
    }

    // Trust limited to the proxy (here: loopback): limits apply per forwarded client.
    ctx = await start({ auth: { token: TOKEN, maxFailedLogins: 3 }, allowRemote: true }, undefined, 'loopback');
    try {
      for (let i = 0; i < 3; i++) assert.equal(await bearer(ctx.url, 'wrong', '198.51.100.1'), 401);
      assert.equal(await bearer(ctx.url, TOKEN, '198.51.100.1'), 429);
      assert.equal(await bearer(ctx.url, TOKEN, '198.51.100.2'), 200);
    } finally {
      await ctx.app.close();
    }
  });

  it('works under a global prefix and scopes the cookie to it', async () => {
    const ctx = await start({}, 'api');
    try {
      const login = await fetch(`${ctx.url}/api/__sqlorbit/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `token=${encodeURIComponent(TOKEN)}`,
      });
      assert.equal(login.headers.get('location'), '/api/__sqlorbit/');
      assert.match(login.headers.get('set-cookie') ?? '', /Path=\/api\/__sqlorbit/);
      await fetch(`${ctx.url}/api/items/7`);
      await delay(10);
      assert.equal(ctx.lens.snapshot().endpoints[0]?.endpoint, 'GET /api/items/:id');
    } finally {
      await ctx.app.close();
    }
  });
});

describe('NestJS module: security assessment SA-07 and SA-10', () => {
  let guardCalls = 0;
  @Injectable()
  class CountingGuard implements CanActivate {
    canActivate(): boolean {
      guardCalls++;
      return true;
    }
  }

  /** Raw request with an arbitrary Host header (fetch cannot set one). */
  function rawGet(url: string, path: string, host: string): Promise<number> {
    const { hostname, port } = new URL(url);
    return new Promise((resolve, reject) => {
      const r = httpRequest({ hostname, port, path, method: 'GET', headers: { host } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      r.on('error', reject);
      r.end();
    });
  }

  it('SA-10: a foreign Host is refused before application guards for every path case the router accepts', async () => {
    const ctx = await start({ guards: [CountingGuard] });
    try {
      for (const path of ['/__sqlorbit/api/snapshot', '/__SQLORBIT/api/snapshot', '/__SqlOrbit/api/snapshot', '/__sqlorbit/API/SNAPSHOT', '/__SQLORBIT/']) {
        guardCalls = 0;
        assert.equal(await rawGet(ctx.url, path, 'evil.example'), 403, path);
        assert.equal(guardCalls, 0, `${path}: guard ran before the Host check`);
      }
      guardCalls = 0;
      assert.equal(await rawGet(ctx.url, 'http://evil.example/__SQLORBIT/api/snapshot', 'evil.example'), 400);
      assert.equal(guardCalls, 0, 'absolute-form target');
      // Requests the router does not send to the dashboard are not affected.
      assert.equal(await rawGet(ctx.url, '/items/1', 'evil.example'), 200);
    } finally {
      await ctx.app.close();
    }
  });

  it('SA-07: under trust-all proxy settings, rotating X-Forwarded-For does not reset the login budget', async () => {
    // allowRemote: a forwarded request is otherwise refused before the limiter (SA-02).
    const bearer = (url: string, token: string, xff: string) =>
      fetch(`${url}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': xff } }).then((r) => r.status);
    const trustAll: unknown[] = ['0.0.0.0/1,128.0.0.0/1,::/1,8000::/1', () => true, ['0.0.0.0/1', '128.0.0.0/1', '::/1', '8000::/1']];
    for (const trust of trustAll) {
      const ctx = await start({ auth: { token: TOKEN, maxFailedLogins: 3 }, allowRemote: true }, undefined, trust);
      try {
        for (let i = 1; i <= 3; i++) assert.equal(await bearer(ctx.url, 'wrong', `198.51.100.${i}`), 401, String(trust));
        assert.equal(await bearer(ctx.url, TOKEN, '198.51.100.99'), 429, String(trust));
      } finally {
        await ctx.app.close();
      }
    }
  });

  it('SA-07: a correctly configured proxy still limits per forwarded client', async () => {
    const bearer = (url: string, token: string, xff: string) =>
      fetch(`${url}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': xff } }).then((r) => r.status);
    const ctx = await start({ auth: { token: TOKEN, maxFailedLogins: 3 }, allowRemote: true }, undefined, '127.0.0.1');
    try {
      // The proxy (127.0.0.1) appends the client; a client-supplied entry before it is ignored.
      for (let i = 0; i < 3; i++) assert.equal(await bearer(ctx.url, 'wrong', `10.9.9.${i}, 198.51.100.1`), 401);
      assert.equal(await bearer(ctx.url, TOKEN, '198.51.100.1'), 429);
      assert.equal(await bearer(ctx.url, TOKEN, '198.51.100.2'), 200);
    } finally {
      await ctx.app.close();
    }
  });
});

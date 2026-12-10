import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Controller, Get, Module, VersioningType, type INestApplication } from '@nestjs/common';
import { NestFactory, RouterModule } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import express from 'express';
import { SQLOrbit } from '@sqlorbit/core';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

/**
 * The dashboard's base path (login redirects, the session cookie's Path, logout) is the path the
 * dashboard controller is actually served at: Nest's global prefix, URI version and RouterModule
 * path, then the mount. It used to be the first occurrence of "/<mount>" anywhere in the request
 * path, so a prefix such as "__sqlorbit-v2" or "tools/orbit-admin", or a prefix that repeats the
 * mount, sent the browser to the wrong path with a cookie it never sends back.
 */

const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn: () => undefined, error: () => undefined };

@Controller()
class AppController {
  @Get('items/:id')
  item() {
    return 'app';
  }
}

interface Setup {
  prefix?: string;
  mount?: string;
  version?: string;
  routerPath?: string;
}

async function start(setup: Setup): Promise<{ app: INestApplication; port: number }> {
  const lens = new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });
  const orbit = SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: { token: TOKEN }, path: setup.mount });
  const imports = setup.routerPath ? [orbit, RouterModule.register([{ path: setup.routerPath, module: SQLOrbitModule }])] : [orbit];
  @Module({ imports, controllers: [AppController] })
  class AppModule {}
  const app = await NestFactory.create(AppModule, { logger: false });
  if (setup.prefix) app.setGlobalPrefix(setup.prefix);
  if (setup.version) app.enableVersioning({ type: VersioningType.URI, defaultVersion: setup.version });
  await app.listen(0, '127.0.0.1');
  return { app, port: app.getHttpServer().address().port };
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function send(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const r = httpRequest(
      { host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: { host: `localhost:${port}`, ...options.headers } },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    r.on('error', reject);
    r.end(options.body);
  });
}

const cookiePath = (setCookie: string | undefined) => /;\s*Path=([^;]*)/i.exec(setCookie ?? '')?.[1];
const form = { 'content-type': 'application/x-www-form-urlencoded' };

/** Login, cookie, authenticated access, 401, 403 and logout at `base` (the path the dashboard is served at). */
async function checkDashboard(port: number, base: string, label: string): Promise<void> {
  // The mount without a trailing slash redirects to itself with one.
  const bare = await send(port, base);
  assert.equal(bare.status, 308, `${label}: GET ${base}`);
  assert.equal(bare.headers.location, `${base}/`, `${label}: GET ${base}`);

  // Unauthenticated: the UI redirects to the login page, the API answers 401.
  const ui = await send(port, `${base}/`);
  assert.equal(ui.headers.location, `${base}/login`, `${label}: unauthenticated UI redirect`);
  assert.equal((await send(port, `${base}/api/snapshot`)).status, 401, `${label}: unauthenticated API`);

  // A wrong token returns to this dashboard's login page.
  const wrong = await send(port, `${base}/login`, { method: 'POST', headers: form, body: 'token=wrong' });
  assert.match(wrong.headers.location ?? '', new RegExp(`^${escape(base)}/login\\?error=`), `${label}: failed login redirect`);
  assert.equal(wrong.headers['set-cookie'], undefined, `${label}: failed login sets no cookie`);

  // Login: redirect to this dashboard, cookie scoped to exactly its path.
  const login = await send(port, `${base}/login?next=/__sqlorbit/`, { method: 'POST', headers: form, body: `token=${encodeURIComponent(TOKEN)}` });
  assert.equal(login.status, 303, `${label}: login`);
  assert.equal(login.headers.location, `${base}/`, `${label}: login redirect`);
  const setCookie = login.headers['set-cookie']?.[0];
  assert.equal(cookiePath(setCookie), base, `${label}: cookie Path (${setCookie})`);
  const cookie = (setCookie ?? '').split(';')[0] as string;

  // The cookie opens the UI, assets and API; a foreign Host is still refused.
  for (const p of [`${base}/`, `${base}/assets/app.js`, `${base}/api/snapshot`]) {
    assert.equal((await send(port, p, { headers: { cookie } })).status, 200, `${label}: authenticated ${p}`);
  }
  assert.equal((await send(port, `${base}/api/snapshot`, { headers: { cookie, host: 'rebind.example' } })).status, 403, `${label}: foreign Host`);

  // Logout clears the cookie at the same Path.
  const logout = await send(port, `${base}/logout`, { method: 'POST', headers: { cookie, 'x-sqlorbit-csrf': '1' } });
  assert.equal(logout.status, 200, `${label}: logout`);
  const cleared = logout.headers['set-cookie']?.[0];
  assert.equal(cookiePath(cleared), base, `${label}: cleared cookie Path (${cleared})`);
  assert.match(cleared ?? '', /Max-Age=0/, `${label}: cookie cleared`);
  assert.equal((await send(port, `${base}/api/snapshot`, { headers: { cookie } })).status, 401, `${label}: session ended`);
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

describe('dashboard base path: redirects and session cookie follow the path Nest serves the dashboard at', () => {
  const cases: Array<[label: string, setup: Setup, base: string]> = [
    ['default mount, no prefix', {}, '/__sqlorbit'],
    ['global prefix "api"', { prefix: 'api' }, '/api/__sqlorbit'],
    ['global prefix "__sqlorbit-v2"', { prefix: '__sqlorbit-v2' }, '/__sqlorbit-v2/__sqlorbit'],
    ['nested global prefix "v1/api"', { prefix: 'v1/api' }, '/v1/api/__sqlorbit'],
    ['configured mount "tools/orbit"', { mount: 'tools/orbit' }, '/tools/orbit'],
    ['prefix "tools/orbit-admin" resembling the mount "tools/orbit"', { prefix: 'tools/orbit-admin', mount: 'tools/orbit' }, '/tools/orbit-admin/tools/orbit'],
    ['prefix repeating the mount: "__sqlorbit"', { prefix: '__sqlorbit' }, '/__sqlorbit/__sqlorbit'],
    ['prefix with the mount inside: "a/__sqlorbit/b"', { prefix: 'a/__sqlorbit/b' }, '/a/__sqlorbit/b/__sqlorbit'],
    ['nested mount repeated in the prefix: "tools/orbit"', { prefix: 'tools/orbit', mount: 'tools/orbit' }, '/tools/orbit/tools/orbit'],
    ['URI versioning (default version 1) under "api"', { prefix: 'api', version: '1' }, '/api/v1/__sqlorbit'],
    ['RouterModule path "admin" under "api"', { prefix: 'api', routerPath: 'admin' }, '/api/admin/__sqlorbit'],
  ];
  for (const [label, setup, base] of cases) {
    it(label, async () => {
      const s = await start(setup);
      try {
        await checkDashboard(s.port, base, label);
      } finally {
        await s.app.close();
      }
    });
  }

  it('a request in another letter case is answered with the path Nest serves the dashboard at', async () => {
    const s = await start({ prefix: 'Api' });
    try {
      // Express matches routes case-insensitively by default; the redirects and the cookie use the
      // registered path, which is the one the browser is sent to.
      const ui = await send(s.port, '/API/__SQLORBIT/');
      assert.equal(ui.headers.location, '/Api/__sqlorbit/login');
      const login = await send(s.port, '/api/__SQLOrbit/login?x=/__sqlorbit/', { method: 'POST', headers: form, body: `token=${encodeURIComponent(TOKEN)}` });
      assert.equal(login.headers.location, '/Api/__sqlorbit/');
      assert.equal(cookiePath(login.headers['set-cookie']?.[0]), '/Api/__sqlorbit');
      await checkDashboard(s.port, '/Api/__sqlorbit', 'prefix "Api"');
    } finally {
      await s.app.close();
    }
  });
});

/**
 * A global prefix or RouterModule path may hold route parameters ("t/:tenant"). The registered route
 * is then a template, not a URL: the redirects and the cookie must use the values of the request
 * ("/t/acme/__sqlorbit"), never "/t/:tenant/__sqlorbit", which the browser would be sent to literally
 * and which never receives the cookie back.
 */
describe('dashboard base path: parameterized global prefixes and RouterModule paths', () => {
  const cases: Array<[label: string, setup: Setup, base: string]> = [
    ['RouterModule path ":tenant"', { routerPath: ':tenant' }, '/acme/__sqlorbit'],
    ['global prefix "t/:tenant"', { prefix: 't/:tenant' }, '/t/acme/__sqlorbit'],
    ['two parameters in the global prefix "org/:org/team/:team"', { prefix: 'org/:org/team/:team' }, '/org/acme/team/blue/__sqlorbit'],
    ['parameters in both the global prefix and the RouterModule path', { prefix: 'api/:tenant', routerPath: ':area' }, '/api/acme/ops/__sqlorbit'],
    ['parameter holding the mount name', { prefix: ':tenant' }, '/__sqlorbit/__sqlorbit'],
    ['parameter holding a mount-like value', { prefix: ':tenant' }, '/__sqlorbit-v2/__sqlorbit'],
    ['parameter before the configured mount "tools/orbit"', { prefix: ':tenant', mount: 'tools/orbit' }, '/acme/tools/orbit'],
    ['parameter holding a mount segment before "tools/orbit"', { prefix: ':tenant', mount: 'tools/orbit' }, '/tools/tools/orbit'],
    ['parameter with URI versioning (default version 1)', { prefix: ':tenant', version: '1' }, '/acme/v1/__sqlorbit'],
    ['segment mixing literal text and a parameter: "t-:tenant"', { prefix: 't-:tenant' }, '/t-acme/__sqlorbit'],
    ['percent-encoded parameter value', { prefix: ':tenant' }, '/ac%20me/__sqlorbit'],
    ['percent-encoded UTF-8 parameter value', { prefix: 't/:tenant' }, '/t/caf%C3%A9/__sqlorbit'],
  ];
  for (const [label, setup, base] of cases) {
    it(label, async () => {
      const s = await start(setup);
      try {
        await checkDashboard(s.port, base, label);
      } finally {
        await s.app.close();
      }
    });
  }

  it('keeps the registered letter case of literal segments and the requested value of parameters', async () => {
    const s = await start({ prefix: 'T/:tenant' });
    try {
      const ui = await send(s.port, '/t/AcMe/__SQLORBIT/');
      assert.equal(ui.headers.location, '/T/AcMe/__sqlorbit/login');
      const login = await send(s.port, '/t/AcMe/__SQLOrbit/login', { method: 'POST', headers: form, body: `token=${encodeURIComponent(TOKEN)}` });
      assert.equal(login.headers.location, '/T/AcMe/__sqlorbit/');
      assert.equal(cookiePath(login.headers['set-cookie']?.[0]), '/T/AcMe/__sqlorbit');
      await checkDashboard(s.port, '/T/AcMe/__sqlorbit', 'prefix "T/:tenant"');
    } finally {
      await s.app.close();
    }
  });

  it('a Nest app mounted below a parameterized Express path keeps the requested value of that path', async () => {
    const lens = new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });
    @Module({ imports: [SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: { token: TOKEN } })] })
    class AppModule {}
    const inner = express();
    const app = await NestFactory.create(AppModule, new ExpressAdapter(inner), { logger: false });
    app.setGlobalPrefix('Api');
    await app.init();
    const outer = express();
    outer.use('/:org', inner);
    const server = outer.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const port = (server.address() as AddressInfo).port;
      assert.equal((await send(port, '/acme/API/__SQLORBIT/')).headers.location, '/acme/Api/__sqlorbit/login');
      await checkDashboard(port, '/acme/Api/__sqlorbit', 'Nest app below "/:org"');
    } finally {
      server.close();
      await app.close();
    }
  });

  it('percent-encodes a parameter value that would add attributes to the session cookie', async () => {
    const s = await start({ prefix: ':tenant' });
    try {
      // ";" ends the cookie's Path attribute: taken as it is, this value would add "Domain=evil.example".
      const raw = '/acme;Domain=evil.example/__sqlorbit';
      const base = '/acme%3BDomain=evil.example/__sqlorbit';
      const ui = await send(s.port, `${raw}/`);
      assert.equal(ui.headers.location, `${base}/login`);
      const login = await send(s.port, `${raw}/login`, { method: 'POST', headers: form, body: `token=${encodeURIComponent(TOKEN)}` });
      assert.equal(login.status, 303);
      assert.equal(login.headers.location, `${base}/`);
      const setCookie = login.headers['set-cookie']?.[0] ?? '';
      assert.equal(cookiePath(setCookie), base, setCookie);
      assert.doesNotMatch(setCookie, /;\s*Domain=/i, setCookie);
      await checkDashboard(s.port, base, 'encoded ";" in a parameter');
    } finally {
      await s.app.close();
    }
  });
});

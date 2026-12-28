import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { request as httpRequest } from 'node:http';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Controller, Get, Module, Param, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SQLOrbit } from '@sqlorbit/core';
import { isDashboardUrl, SQLOrbitContextMiddleware, SQLOrbitDashboardMiddleware, SQLOrbitModule } from '@sqlorbit/nestjs';

/**
 * SEC-08 (internal security audit; also the converse case of G1-06): only the dashboard's own mount path,
 * at the start of the path or directly after the application's global prefix, is dashboard
 * traffic. An application route that merely contains the mount name is the application's and is
 * recorded.
 */

const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn: () => undefined, error: () => undefined };

describe('SEC-08: isDashboardUrl matches the mount path only at its own position', () => {
  const cases: Array<[url: string, expected: boolean, prefix?: string]> = [
    // Exact mount, trailing slash, nested routes.
    ['/__sqlorbit', true],
    ['/__sqlorbit/', true],
    ['/__sqlorbit/api/queries', true],
    ['/__sqlorbit/api/snapshot', true],
    ['/__sqlorbit/assets/app.js', true],
    // Mount name embedded in another route.
    ['/api/__sqlorbit', false],
    ['/api/__sqlorbit/', false],
    ['/other/__sqlorbit/test', false],
    ['/docs/__sqlorbit', false],
    ['/items/__sqlorbit', false],
    ['/files/__sqlorbit/x', false],
    // Similar-looking names.
    ['/__sqlorbit-other', false],
    ['/__sqlorbit-other/api/snapshot', false],
    ['/__sqlorbitx', false],
    ['/x__sqlorbit', false],
    ['/_sqlorbit', false],
    ['/api/users', false],
    ['/', false],
    // Query strings and fragments are not part of the path.
    ['/__sqlorbit?x=1', true],
    ['/__sqlorbit/?next=/x', true],
    ['/__sqlorbit#frag', true],
    ['/api/users?next=/__sqlorbit/', false],
    ['/api/users?/__sqlorbit', false],
    ['/api/users#/__sqlorbit', false],
    ['/__sqlorbit-other?x=/__sqlorbit', false],
    // Letter case: the Express router Nest uses is case-insensitive (SA-10).
    ['/__SQLORBIT', true],
    ['/__SqlOrbit/API/SNAPSHOT', true],
    ['/API/__SQLORBIT', false],
    // Empty and malformed input.
    ['', false],
    ['?', false],
    ['#', false],
    ['?/__sqlorbit', false],
    ['__sqlorbit', false],
    ['/%5F%5Fsqlorbit/api/snapshot', false],
    ['/__sqlorbit%2Fapi', false],
    ['/__sqlorbit/%zz', true],
    // Leading slashes and backslashes collapse to one, like requestPathname() in @sqlorbit/http.
    ['//__sqlorbit/api/snapshot', true],
    ['//evil.example/__sqlorbit', false],
    ['/\\evil.example/__sqlorbit/', false],
    // Global prefix: the mount directly after it is the dashboard; elsewhere it is not.
    ['/api/__sqlorbit', true, 'api'],
    ['/api/__sqlorbit/', true, 'api'],
    ['/API/__SQLORBIT/api/snapshot', true, 'api'],
    ['/api/__sqlorbit/api/snapshot?x=1', true, 'api'],
    ['/api/__sqlorbit/x', true, '/api/'],
    ['/v1/api/__sqlorbit/x', true, 'v1/api'],
    ['/api/docs/__sqlorbit', false, 'api'],
    ['/api/__sqlorbit-other', false, 'api'],
    ['/other/__sqlorbit/test', false, 'api'],
    ['/apix/__sqlorbit', false, 'api'],
    ['/__sqlorbit-v2/__sqlorbit/login', true, '__sqlorbit-v2'],
    ['/__sqlorbit-v2/notes', false, '__sqlorbit-v2'],
    // A route excluded from the global prefix keeps its unprefixed path.
    ['/__sqlorbit/api/snapshot', true, 'api'],
    ['/api/users', false, 'api'],
    ['/api/users', false, ''],
  ];
  for (const [url, expected, prefix] of cases) {
    it(`${JSON.stringify(url)}${prefix === undefined ? '' : ` (global prefix ${JSON.stringify(prefix)})`} -> ${expected}`, () => {
      assert.equal(isDashboardUrl(url, '__sqlorbit', prefix), expected);
    });
  }

  it('a configured multi-segment mount path matches as a whole', () => {
    assert.equal(isDashboardUrl('/tools/orbit', 'tools/orbit'), true);
    assert.equal(isDashboardUrl('/tools/orbit/api/snapshot', 'tools/orbit'), true);
    assert.equal(isDashboardUrl('/TOOLS/Orbit/', 'tools/orbit'), true);
    assert.equal(isDashboardUrl('/x/tools/orbit', 'tools/orbit'), false);
    assert.equal(isDashboardUrl('/tools/orbitx', 'tools/orbit'), false);
    assert.equal(isDashboardUrl('/tools', 'tools/orbit'), false);
    assert.equal(isDashboardUrl('/api/tools/orbit/x', 'tools/orbit', 'api'), true);
  });
});

@Controller()
class AppController {
  @Get('api/__sqlorbit')
  embedded() {
    return 'app: api/__sqlorbit';
  }

  @Get('other/__sqlorbit/test')
  nested() {
    return 'app: other/__sqlorbit/test';
  }

  @Get('__sqlorbit-other')
  similar() {
    return 'app: __sqlorbit-other';
  }

  @Get('api/users')
  users() {
    return 'app: api/users';
  }

  @Get('items/:id')
  item(@Param('id') id: string) {
    return `app: item ${id}`;
  }

  @Get('x/tools/orbit')
  configured() {
    return 'app: x/tools/orbit';
  }
}

async function start(prefix?: string, path?: string): Promise<{ app: INestApplication; port: number; lens: SQLOrbit }> {
  const lens = new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });
  @Module({ imports: [SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: { token: TOKEN }, path })], controllers: [AppController] })
  class AppModule {}
  const app = await NestFactory.create(AppModule, { logger: false });
  if (prefix) app.setGlobalPrefix(prefix);
  await app.listen(0, '127.0.0.1');
  return { app, port: app.getHttpServer().address().port, lens };
}

function send(port: number, path: string, method = 'GET', headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    r.on('error', reject);
    r.end();
  });
}

/** Sends one request and reports whether SQLOrbitContextMiddleware recorded it. */
async function recorded(s: { port: number; lens: SQLOrbit }, path: string, method = 'GET', headers: Record<string, string> = {}) {
  const before = s.lens.store.counters.requests;
  const res = await send(s.port, path, method, headers);
  await delay(10);
  return { ...res, recorded: s.lens.store.counters.requests - before };
}

describe('SEC-08: SQLOrbitContextMiddleware records application routes that contain the mount name', () => {
  it('without a global prefix', async () => {
    const s = await start();
    try {
      // Ordinary application requests: answered by the application and recorded once.
      for (const path of [
        '/api/__sqlorbit',
        '/api/__sqlorbit?x=1',
        '/API/__SQLORBIT',
        '/other/__sqlorbit/test',
        '/__sqlorbit-other',
        '/api/users',
        '/api/users?next=/__sqlorbit/',
        '/items/__sqlorbit',
      ]) {
        const r = await recorded(s, path);
        assert.equal(r.status, 200, `${path}: ${r.body}`);
        assert.ok(r.body.startsWith('app: '), `${path}: ${r.body}`);
        assert.equal(r.recorded, 1, `${path} must be recorded`);
      }
      // Unmatched application paths that merely contain the mount name are recorded too.
      for (const path of ['/files/__sqlorbit/x', '/%5F%5Fsqlorbit/api/snapshot']) {
        const r = await recorded(s, path);
        assert.equal(r.status, 404, `${path}: ${r.body}`);
        assert.equal(r.recorded, 1, `${path} must be recorded`);
      }
      // Dashboard traffic, in any case, with query strings, unknown subpaths and HEAD: never recorded.
      const auth = { authorization: `Bearer ${TOKEN}` };
      for (const [path, method] of [
        ['/__sqlorbit', 'GET'],
        ['/__sqlorbit/', 'GET'],
        ['/__sqlorbit?x=1', 'GET'],
        ['/__sqlorbit/api/snapshot', 'GET'],
        ['/__sqlorbit/api/snapshot?x=/api/users', 'GET'],
        ['/__SQLORBIT/API/SNAPSHOT', 'GET'],
        ['/__sqlorbit/api/snapshot', 'HEAD'],
        ['/__sqlorbit/login', 'GET'],
        ['/__sqlorbit/api/queries', 'GET'],
        ['/__sqlorbit/no/such/route', 'GET'],
        ['/__sqlorbit/api/reset', 'POST'],
      ] as const) {
        const r = await recorded(s, path, method, auth);
        assert.equal(r.recorded, 0, `${method} ${path} (${r.status}) must not be recorded`);
      }
      // The dashboard still answers and protects its routes.
      assert.equal((await send(s.port, '/__sqlorbit/api/snapshot')).status, 401);
      assert.equal((await send(s.port, '/__sqlorbit/api/snapshot', 'GET', auth)).status, 200);
      assert.equal((await send(s.port, '/__sqlorbit/api/snapshot', 'GET', { ...auth, host: 'rebind.example' })).status, 403);
    } finally {
      await s.app.close();
    }
  });

  it('under a global prefix', async () => {
    const s = await start('api');
    try {
      // The application's routes are below the prefix too: "api/__sqlorbit" is served at /api/api/__sqlorbit.
      for (const path of ['/api/api/__sqlorbit', '/api/other/__sqlorbit/test', '/api/__sqlorbit-other', '/api/api/users', '/api/items/__sqlorbit']) {
        const r = await recorded(s, path);
        assert.equal(r.status, 200, `${path}: ${r.body}`);
        assert.equal(r.recorded, 1, `${path} must be recorded`);
      }
      // Paths outside the prefix (e.g. /other/__sqlorbit/test) are not checked here: Nest applies the
      // global prefix to forRoutes('*'), so the context middleware never sees them, whatever their path.
      for (const path of ['/api/docs/__sqlorbit', '/api/files/__sqlorbit/x']) {
        const r = await recorded(s, path);
        assert.equal(r.status, 404, `${path}: ${r.body}`);
        assert.equal(r.recorded, 1, `${path} must be recorded`);
      }
      const auth = { authorization: `Bearer ${TOKEN}` };
      for (const path of ['/api/__sqlorbit', '/api/__sqlorbit/', '/api/__sqlorbit/api/snapshot', '/API/__SQLORBIT/api/snapshot', '/api/__sqlorbit/no/such/route']) {
        const r = await recorded(s, path, 'GET', auth);
        assert.equal(r.recorded, 0, `${path} (${r.status}) must not be recorded`);
      }
      assert.equal((await send(s.port, '/api/__sqlorbit/api/snapshot', 'GET', auth)).status, 200);
    } finally {
      await s.app.close();
    }
  });

  it('with a configured mount path', async () => {
    const s = await start(undefined, 'tools/orbit');
    try {
      const app = await recorded(s, '/x/tools/orbit');
      assert.equal(app.status, 200, app.body);
      assert.equal(app.recorded, 1);
      const auth = { authorization: `Bearer ${TOKEN}` };
      for (const path of ['/tools/orbit/api/snapshot', '/tools/orbit/no/such/route']) {
        const r = await recorded(s, path, 'GET', auth);
        assert.equal(r.recorded, 0, `${path} (${r.status}) must not be recorded`);
      }
      assert.equal((await send(s.port, '/tools/orbit/api/snapshot', 'GET', auth)).status, 200);
    } finally {
      await s.app.close();
    }
  });
});

/**
 * A Nest application started from a Windows working directory whose drive letter differs in case from
 * the path a workspace link resolves to (an upper-case drive letter against a lower-case one) loads a second copy of
 * @nestjs/core. A class token such as its ApplicationConfig then does not match, and an @Optional()
 * injection of it silently yields undefined: the global prefix was lost, and unknown paths below the
 * mount were recorded. The module now leaves the mapping of those paths to Nest (forRoutes) and
 * injects only string tokens.
 */
const CHILD_APP = [
  'const root = process.cwd();',
  'const load = (m) => require(require.resolve(m, { paths: [root] }));',
  "load('reflect-metadata');",
  "const { Controller, Get, Module } = load('@nestjs/common');",
  "const { NestFactory } = load('@nestjs/core');",
  "const { SQLOrbit } = load('@sqlorbit/core');",
  "const { SQLOrbitModule } = load('@sqlorbit/nestjs');",
  "const { request } = require('node:http');",
  'const TOKEN = process.env.SEC08_TOKEN;',
  "class AppController { item() { return 'app: item'; } }",
  "Get('items/:id')(AppController.prototype, 'item', Object.getOwnPropertyDescriptor(AppController.prototype, 'item'));",
  'Controller()(AppController);',
  'const send = (port, path, headers) => new Promise((done, fail) => {',
  "  const r = request({ host: '127.0.0.1', port, path, headers: { host: 'localhost:' + port, ...headers } }, (res) => { res.resume(); res.on('end', () => done(res.statusCode)); });",
  "  r.on('error', fail); r.end();",
  '});',
  '(async () => {',
  "  const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });",
  '  class AppModule {}',
  '  Module({ imports: [SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: { token: TOKEN } })], controllers: [AppController] })(AppModule);',
  '  const app = await NestFactory.create(AppModule, { logger: false });',
  "  app.setGlobalPrefix('api');",
  "  await app.listen(0, '127.0.0.1');",
  '  const port = app.getHttpServer().address().port;',
  "  const auth = { authorization: 'Bearer ' + TOKEN };",
  '  const results = {};',
  '  for (const [name, path, headers] of [',
  "    ['app', '/api/items/__sqlorbit', {}],",
  "    ['unknown', '/api/__sqlorbit/no/such/route', auth],",
  "    ['unknownUpper', '/API/__SQLORBIT/No/Such', auth],",
  "    ['snapshotNoAuth', '/api/__sqlorbit/api/snapshot', {}],",
  "    ['snapshot', '/api/__sqlorbit/api/snapshot', auth],",
  "    ['snapshotForeignHost', '/api/__sqlorbit/api/snapshot', { ...auth, host: 'rebind.example' }],",
  '  ]) {',
  '    const before = lens.store.counters.requests;',
  '    const status = await send(port, path, headers);',
  '    await new Promise((done) => setTimeout(done, 10));',
  '    results[name] = { status, recorded: lens.store.counters.requests - before };',
  '  }',
  '  await app.close();',
  "  const copies = (name) => Object.keys(require.cache).filter((k) => k.replace(/\\\\/g, '/').toLowerCase().endsWith('/node_modules/@nestjs/' + name + '/index.js')).length;",
  // forRoot() logs its startup warning on stdout through Nest's static Logger: the result is tagged.
  "  process.stdout.write('\\nSEC08_RESULT ' + JSON.stringify({ common: copies('common'), core: copies('core'), results }) + '\\n', () => process.exit(0));",
  '})().catch((e) => { console.error(e); process.exit(1); });',
].join('\n');

describe('SEC-08: dashboard traffic is classified without Nest class tokens', () => {
  it('injects every dependency of the module and its middleware by a string token, never by a class', () => {
    for (const target of [SQLOrbitModule, SQLOrbitContextMiddleware, SQLOrbitDashboardMiddleware]) {
      const designed: unknown[] = Reflect.getMetadata('design:paramtypes', target) ?? [];
      const declared: Array<{ index: number; param: unknown }> = Reflect.getMetadata('self:paramtypes', target) ?? [];
      assert.ok(designed.length > 0, `${target.name} has constructor parameters`);
      designed.forEach((_, i) => {
        const token = declared.find((d) => d.index === i)?.param;
        assert.equal(typeof token, 'string', `${target.name}: constructor parameter ${i} must be injected by a string token`);
      });
    }
  });

  it('unknown paths below the mount answer 404 without authentication and are not recorded (no route is added)', async () => {
    for (const prefix of [undefined, 'api']) {
      const s = await start(prefix);
      const base = prefix ? `/${prefix}` : '';
      try {
        for (const [path, method] of [
          [`${base}/__sqlorbit/no/such/route`, 'GET'],
          [`${base.toUpperCase()}/__SQLORBIT/No/Such`, 'GET'],
          [`${base}/__sqlorbit`, 'POST'],
          [`${base}/__sqlorbit/api/snapshot`, 'PUT'],
        ] as const) {
          const r = await recorded(s, path, method);
          assert.equal(r.status, 404, `${method} ${path} (prefix ${prefix ?? 'none'}): ${r.body}`);
          assert.equal(r.recorded, 0, `${method} ${path} (prefix ${prefix ?? 'none'}) must not be recorded`);
        }
        const app = await recorded(s, `${base}/items/__sqlorbit`);
        assert.equal(app.status, 200, app.body);
        assert.equal(app.recorded, 1, `${base}/items/__sqlorbit must be recorded`);
      } finally {
        await s.app.close();
      }
    }
  });

  it('classifies requests the same whatever the letter case of the Windows drive in the working directory', (t) => {
    if (process.platform !== 'win32') return t.skip('Windows drive letters only');
    // The second copy of Nest comes from the workspace's link to packages/nestjs. The compatibility runner
    // (tests/compat/driver-versions.mjs) copies the packages instead, where this condition cannot arise.
    if (process.env.SO_COMPAT_COPIED_PACKAGES === '1') return t.skip('needs the workspace link to packages/nestjs; compat runs copy the packages');
    const root = resolve(__dirname, '..', '..', '..', '..');
    if (!/^[A-Za-z]:/.test(root)) return t.skip(`not a drive-letter path: ${root}`);
    const variants = [root[0].toUpperCase() + root.slice(1), root[0].toLowerCase() + root.slice(1)];
    const env: NodeJS.ProcessEnv = { ...process.env, SEC08_TOKEN: TOKEN };
    delete env.NODE_TEST_CONTEXT;
    const expected = {
      app: { status: 200, recorded: 1 },
      unknown: { status: 404, recorded: 0 },
      unknownUpper: { status: 404, recorded: 0 },
      snapshotNoAuth: { status: 401, recorded: 0 },
      snapshot: { status: 200, recorded: 0 },
      snapshotForeignHost: { status: 403, recorded: 0 },
    };
    const copies: number[] = [];
    for (const cwd of variants) {
      const run = spawnSync(process.execPath, ['-e', CHILD_APP], { cwd, env, encoding: 'utf8', timeout: 60_000 });
      assert.equal(run.status, 0, `${cwd}: exit ${run.status}\n${run.stderr}`);
      const line = run.stdout.split(/\r?\n/).find((l) => l.startsWith('SEC08_RESULT '));
      assert.ok(line, `${cwd}: no result line\n${run.stdout}\n${run.stderr}`);
      const out = JSON.parse(line.slice('SEC08_RESULT '.length)) as { common: number; core: number; results: unknown };
      assert.deepEqual(out.results, expected, cwd);
      copies.push(out.common);
      t.diagnostic(`${cwd}: ${out.common} @nestjs/common, ${out.core} @nestjs/core`);
    }
    // One of the two spellings differs from the path the workspace link resolves to: Nest is loaded
    // twice there. Otherwise this test would not exercise the condition it is about.
    assert.ok(copies.some((n) => n > 1), 'neither working directory loaded a second copy of @nestjs/common');
  });
});

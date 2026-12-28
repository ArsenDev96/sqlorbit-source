import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { Controller, Get, Inject, Module, Param, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SQLOrbit, SQLOrbitConfigError, type SQLOrbitOptions } from '@sqlorbit/core';
import { SQLORBIT, SQLOrbitModule, type SQLOrbitModuleOptions } from '@sqlorbit/nestjs';

/**
 * Production readiness milestone M4 (PRD-05): the NestJS module without a dashboard, and the dashboard off by default
 * under the production profile. Synthetic SQL only.
 */
const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn: () => undefined, error: () => undefined };

@Controller('items')
class ItemsController {
  constructor(@Inject(SQLORBIT) private readonly lens: SQLOrbit) {}

  @Get(':id')
  one(@Param('id') id: string) {
    for (let i = 0; i < 6; i++) {
      this.lens.record({ sql: 'SELECT * FROM zq_price WHERE item_id = ?', parameters: [`${id}-${i}`], durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'fake' });
    }
    return { id };
  }
}

/** Answers below the default mount path: without a dashboard, that path belongs to the application. */
@Controller('__sqlorbit')
class AppOwnedController {
  @Get('api/snapshot')
  snapshot() {
    return { app: true };
  }
}

function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function start(lens: SQLOrbit, options: Partial<SQLOrbitModuleOptions>, controllers: Array<new (...args: never[]) => unknown> = [ItemsController]): Promise<{ app: INestApplication; url: string }> {
  @Module({ imports: [SQLOrbitModule.forRoot({ sqlOrbit: lens, ...options } as SQLOrbitModuleOptions)], controllers })
  class AppModule {}
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  return { app, url: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

const lensWith = (options: SQLOrbitOptions = {}, env = 'test') => new SQLOrbit({ enabled: true, ...options }, silent, { NODE_ENV: env });

describe('NestJS module: dashboard: false (M4, PRD-05)', () => {
  it('builds no controller, handler or dashboard middleware and needs no auth', () => {
    const mod = SQLOrbitModule.forRoot({ sqlOrbit: lensWith(), dashboard: false });
    assert.equal(mod.controllers, undefined);
    const tokens = (mod.providers ?? []).map((p) => (typeof p === 'function' ? p.name : String((p as { provide: unknown }).provide)));
    assert.deepEqual(tokens.sort(), ['SQLORBIT_DASHBOARD_PATH', 'SQLORBIT_INSTANCE', 'SQLOrbitContextMiddleware'].sort());
  });

  it('tracks and correlates requests; the mount path is the application\'s', async () => {
    const lens = lensWith();
    const { app, url } = await start(lens, { dashboard: false }, [ItemsController, AppOwnedController]);
    try {
      assert.deepEqual(JSON.parse((await get(`${url}/items/3`)).body), { id: '3' });
      const r = await get(`${url}/__sqlorbit/api/snapshot`);
      assert.deepEqual([r.status, JSON.parse(r.body)], [200, { app: true }], 'no dashboard route is registered');
      assert.equal((await get(`${url}/__sqlorbit/`)).status, 404);
      const snap = lens.snapshot();
      const items = snap.endpoints.find((e) => e.endpoint === 'GET /items/:id');
      assert.equal(items?.queries, 6, 'request correlation');
      assert.equal(snap.summary.possibleNPlusOne, 1);
      assert.ok(snap.endpoints.some((e) => e.endpoint === 'GET /__sqlorbit/api/snapshot'), 'the application\'s route under the mount path is tracked');
    } finally {
      await app.close();
    }
  });

  it('validates the option', () => {
    for (const v of ['false', 0, null]) assert.throws(() => SQLOrbitModule.forRoot({ sqlOrbit: lensWith(), dashboard: v as never }), SQLOrbitConfigError);
  });

  it('the development default is unchanged: auth is required and the dashboard is mounted', () => {
    assert.throws(() => SQLOrbitModule.forRoot({ sqlOrbit: lensWith() } as SQLOrbitModuleOptions), SQLOrbitConfigError);
    const mod = SQLOrbitModule.forRoot({ sqlOrbit: lensWith(), auth: { token: TOKEN } });
    assert.equal(mod.controllers?.length, 1);
  });
});

describe('NestJS module: the production profile (M4)', () => {
  const prod = () => lensWith({ allowInProduction: true, profile: 'production', sampleRate: 1 }, 'production');

  it('mounts no dashboard by default and still tracks requests', async () => {
    const lens = prod();
    const mod = SQLOrbitModule.forRoot({ sqlOrbit: lens });
    assert.equal(mod.controllers, undefined);
    const { app, url } = await start(lens, {});
    try {
      await get(`${url}/items/1`);
      assert.equal((await get(`${url}/__sqlorbit/api/snapshot`)).status, 404);
      const snap = lens.snapshot();
      assert.equal(snap.config.capture, 'restricted');
      assert.equal(snap.endpoints[0]?.endpoint, 'GET /items/:id');
      assert.ok(!JSON.stringify(snap).includes('zq_'));
    } finally {
      await app.close();
      lens.close();
    }
  });

  it('dashboard: true needs auth and keeps the network and authentication checks', async () => {
    assert.throws(() => SQLOrbitModule.forRoot({ sqlOrbit: prod(), dashboard: true } as SQLOrbitModuleOptions), SQLOrbitConfigError);
    const lens = prod();
    const { app, url } = await start(lens, { dashboard: true, auth: { token: TOKEN } });
    try {
      await get(`${url}/items/1`);
      assert.equal((await get(`${url}/__sqlorbit/api/snapshot`)).status, 401);
      const ok = await get(`${url}/__sqlorbit/api/snapshot`, { authorization: `Bearer ${TOKEN}`, 'sec-fetch-site': 'same-origin' });
      assert.equal(ok.status, 200);
      assert.ok(!ok.body.includes('zq_'), 'restricted data through the dashboard as well');
      assert.equal((await get(`${url}/__sqlorbit/api/snapshot`, { authorization: `Bearer ${TOKEN}`, 'x-forwarded-for': '203.0.113.9' })).status, 403, 'loopback-only by default');
    } finally {
      await app.close();
      lens.close();
    }
  });
});

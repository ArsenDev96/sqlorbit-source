import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import Fastify from 'fastify';
import { SQLOrbit, SQLOrbitConfigError, type SQLOrbitOptions } from '@sqlorbit/core';
import { createSQLOrbitHttp, type SQLOrbitHttp } from '@sqlorbit/http';

/**
 * Production readiness milestone M4 (PRD-05): collection without a dashboard, and the dashboard off by default under the
 * production profile. Synthetic SQL and markers only.
 */
const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn: () => undefined, error: () => undefined };

function recordingLogger() {
  const lines: Array<[string, string]> = [];
  return { lines, logger: { info: (m: string) => void lines.push(['info', m]), warn: (m: string) => void lines.push(['warn', m]), error: (m: string) => void lines.push(['error', m]) } };
}

const lensWith = (options: SQLOrbitOptions = {}) => new SQLOrbit({ enabled: true, ...options }, silent, { NODE_ENV: 'test' });

/** An assets source that counts reads: the dashboard's files must not be touched without a dashboard. */
function countingAssets() {
  let reads = 0;
  return { reads: () => reads, source: { get: (_name: string) => (reads++, undefined) } };
}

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

function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** A node:http application: three lookups per /items/:id request, and its own handler for everything else. */
function plainApp(lens: SQLOrbit, http: SQLOrbitHttp): Server {
  const mw = http.middleware();
  return createServer((req, res) => {
    mw(req, res, () => {
      const m = /^\/items\/(\d+)/.exec(req.url ?? '');
      if (!m) {
        res.statusCode = 404;
        res.end('app 404');
        return;
      }
      http.setRoute(req, '/items/:id');
      for (let i = 0; i < 6; i++) fakeQuery(lens, 'SELECT * FROM zq_price WHERE item_id = $1', [`${m[1]}-${i}`]);
      res.end('ok');
    });
  });
}

describe('@sqlorbit/http: dashboard: false (M4, PRD-05)', () => {
  it('needs no authentication and creates no dashboard state; tracking stays on', () => {
    const assets = countingAssets();
    const { lines, logger } = recordingLogger();
    const http = createSQLOrbitHttp(lensWith(), { dashboard: false, assets: assets.source, logger });
    assert.equal(http.enabled, true);
    assert.equal(http.dashboard, false);
    assert.equal(assets.reads(), 0);
    assert.deepEqual(lines.map(([level]) => level), ['info'], 'one informational line, no dashboard warning');
    assert.match(lines[0]?.[1] as string, /without a dashboard/);
  });

  it('serves nothing below the mount path, starts no server and tracks every request, the mount path included', async () => {
    const lens = lensWith();
    const assets = countingAssets();
    const http = createSQLOrbitHttp(lens, { dashboard: false, assets: assets.source, logger: { ...silent, info: () => undefined } });
    const server = plainApp(lens, http);
    const url = await listen(server);
    try {
      assert.equal((await get(`${url}/items/1`)).body, 'ok');
      for (const path of ['/__sqlorbit/', '/__sqlorbit/api/snapshot', '/__sqlorbit/login']) {
        const r = await get(url + path);
        assert.deepEqual([r.status, r.body], [404, 'app 404'], `${path} is the application's`);
      }
      assert.equal(await http.listen(), undefined, 'no dashboard server');
      assert.equal(await http.handleDashboard({} as never, {} as never), false);
      assert.equal(assets.reads(), 0);
      const snap = lens.snapshot();
      assert.equal(snap.summary.requests, 4, 'the mount path is not reserved: its requests are tracked like any other');
      const items = snap.endpoints.find((e) => e.endpoint === 'GET /items/:id');
      assert.equal(items?.queries, 6, 'request correlation');
      assert.equal(snap.summary.possibleNPlusOne, 1, 'N+1 within the request');
    } finally {
      await closeServer(server);
    }
  });

  it('Express and Fastify: tracking and correlation without a dashboard', async () => {
    const lens = lensWith();
    const http = createSQLOrbitHttp(lens, { dashboard: false, logger: { ...silent, info: () => undefined } });
    const app = express();
    app.use(http.middleware());
    app.get('/users/:id', (req, res) => {
      fakeQuery(lens, 'SELECT * FROM zq_users WHERE id = $1', [req.params.id]);
      res.send('ok');
    });
    const server = createServer(app);
    const url = await listen(server);
    try {
      await get(`${url}/users/7`);
    } finally {
      await closeServer(server);
    }
    const fastify = Fastify({ logger: false });
    // The README recipe without the dashboard branch: nothing is the dashboard's, so every request is tracked.
    fastify.addHook('onRequest', (request, reply, done) => http.trackRequest(request.raw, reply.raw, done));
    fastify.addHook('preHandler', (request, _reply, done) => {
      if (request.routeOptions.url) http.setRoute(request.raw, request.routeOptions.url);
      done();
    });
    fastify.get('/orders/:id', async () => {
      fakeQuery(lens, 'SELECT * FROM zq_orders WHERE id = $1', [1]);
      return 'ok';
    });
    await fastify.listen({ port: 0, host: '127.0.0.1' });
    try {
      const address = fastify.server.address() as AddressInfo;
      await get(`http://127.0.0.1:${address.port}/orders/9`);
    } finally {
      await fastify.close();
    }
    const endpoints = lens.snapshot().endpoints.map((e) => [e.endpoint, e.queries]);
    assert.deepEqual(endpoints.sort(), [['GET /orders/:id', 1], ['GET /users/:id', 1]]);
  });

  it('validates the option; a disabled instance stays inert with or without it', () => {
    for (const v of ['false', 0, null, {}]) assert.throws(() => createSQLOrbitHttp(lensWith(), { dashboard: v as never, logger: silent }), SQLOrbitConfigError);
    const off = createSQLOrbitHttp(new SQLOrbit({}, silent, { NODE_ENV: 'production' }), { dashboard: false, logger: silent });
    assert.deepEqual([off.enabled, off.dashboard], [false, false]);
  });

  it('the development default is unchanged: the dashboard is served and needs authentication', () => {
    assert.throws(() => createSQLOrbitHttp(lensWith(), { logger: silent }), SQLOrbitConfigError);
    const http = createSQLOrbitHttp(lensWith(), { auth: { token: TOKEN }, logger: silent });
    assert.deepEqual([http.enabled, http.dashboard], [true, true]);
  });
});

describe('@sqlorbit/http: the production profile (M4)', () => {
  const prod = () => new SQLOrbit({ enabled: true, allowInProduction: true, profile: 'production', sampleRate: 1 }, silent, { NODE_ENV: 'production' });

  it('has no dashboard by default: no authentication needed, no route served', async () => {
    const lens = prod();
    const http = createSQLOrbitHttp(lens, { logger: { ...silent, info: () => undefined } });
    assert.deepEqual([http.enabled, http.dashboard], [true, false]);
    const server = plainApp(lens, http);
    const url = await listen(server);
    try {
      assert.equal((await get(`${url}/__sqlorbit/api/snapshot`)).body, 'app 404');
    } finally {
      await closeServer(server);
    }
    lens.close();
  });

  it('an explicit dashboard: true keeps every protection and serves the same restricted data', async () => {
    const lens = prod();
    assert.throws(() => createSQLOrbitHttp(lens, { dashboard: true, logger: silent }), SQLOrbitConfigError, 'authentication is still required');
    const { lines, logger } = recordingLogger();
    const http = createSQLOrbitHttp(lens, { dashboard: true, auth: { token: TOKEN }, logger });
    assert.equal(http.dashboard, true);
    assert.match(lines.find(([l]) => l === 'warn')?.[1] as string, /capture "restricted"/);
    const server = plainApp(lens, http);
    const url = await listen(server);
    try {
      await get(`${url}/items/1?ZQquerycanary=1`);
      assert.equal((await get(`${url}/__sqlorbit/api/snapshot`)).status, 401, 'unauthenticated: refused');
      const body = await new Promise<string>((resolve, reject) => {
        const req = httpRequest(`${url}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}`, 'sec-fetch-site': 'same-origin' } }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => resolve(b));
        });
        req.on('error', reject);
        req.end();
      });
      const snap = JSON.parse(body) as { config: { capture: string }; fingerprints: Array<{ sql: string }> };
      assert.equal(snap.config.capture, 'restricted');
      assert.ok(snap.fingerprints.length > 0 && snap.fingerprints.every((f) => f.sql === '/* restricted capture: SQL not retained */'));
      assert.ok(!body.includes('zq_') && !body.includes('ZQ'), 'no SQL text, table name or URL part');
    } finally {
      await closeServer(server);
      lens.close();
    }
  });

  it('listen() refuses non-loopback hosts without allowRemote, as before', async () => {
    const lens = prod();
    const http = createSQLOrbitHttp(lens, { dashboard: true, auth: { token: TOKEN }, logger: { ...silent, info: () => undefined } });
    await assert.rejects(http.listen({ host: '0.0.0.0' }), SQLOrbitConfigError);
    lens.close();
  });
});

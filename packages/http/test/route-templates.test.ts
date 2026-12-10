import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Router } from 'express';
import { SQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { fixtureDashboardToken } from '../../../tests/support/fixture-token';

/**
 * G1 verification finding G1-04: the route template of an Express request was built from
 * `req.baseUrl`, the path the request actually used, so a secret in a router prefix mounted under
 * a parameter (`app.use('/:key', router)`) was stored as an endpoint name and learned as a route
 * word. Only the parts of the prefix that SQLOrbit can verify as literal mount segments are kept.
 */
const SECRET = 'k9secretsharetoken';
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

async function withApp(build: (app: express.Express, lens: SQLOrbit) => void, paths: string[]): Promise<string> {
  const lens = new SQLOrbit({ enabled: true }, quiet, { NODE_ENV: 'test' });
  const orbit = createSQLOrbitHttp(lens, { auth: { token: fixtureDashboardToken() }, logger: quiet });
  const app = express();
  app.use(orbit.middleware());
  build(app, lens);
  const server: Server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    for (const p of paths) await (await fetch(`http://127.0.0.1:${port}${p}`)).arrayBuffer();
    await new Promise((r) => setTimeout(r, 20));
    return JSON.stringify(lens.snapshot());
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    lens.close();
  }
}

const query = (lens: SQLOrbit) => (_req: unknown, res: express.Response) => {
  lens.record({ sql: 'SELECT 1', durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test' });
  res.send('ok');
};
const endpoints = (snapshot: string) => [...new Set([...snapshot.matchAll(/"endpoint":"([^"]+)"/g)].map((m) => m[1]))].sort();

describe('G1-04: route templates never take values from router prefixes', () => {
  it('a parameter mount is recorded as its parameter name, not its value', async () => {
    const snap = await withApp((app, lens) => {
      const router: Router = express.Router();
      router.get('/users/:id', query(lens));
      app.use('/:apikey', router);
    }, [`/${SECRET}/users/5`, `/${SECRET}/does-not-exist`, `/${SECRET}/users/6?token=${SECRET}2`]);
    assert.equal(snap.includes(SECRET), false, snap);
    assert.ok(endpoints(snap).includes('GET /:apikey/users/:id'), endpoints(snap).join(' | '));
  });

  it('static mounts are kept, also nested, and around parameter mounts', async () => {
    const snap = await withApp((app, lens) => {
      const inner: Router = express.Router();
      inner.get('/items/:item', query(lens));
      const org: Router = express.Router();
      org.use('/:org', inner);
      const api: Router = express.Router();
      api.use('/v1', org);
      app.use('/api', api);
      const plain: Router = express.Router();
      plain.get('/health', query(lens));
      app.use('/status', plain);
    }, [`/api/v1/${SECRET}/items/7`, '/status/health', `/api/v1/${SECRET}/nothing`]);
    assert.equal(snap.includes(SECRET), false, snap);
    assert.deepEqual(endpoints(snap).filter((e) => !e.includes('…')), ['GET /api/v1/:org/items/:item', 'GET /status/health']);
  });

  it('a parameter inside a segment, or a RegExp mount, redacts the whole segment', async () => {
    const snap = await withApp((app, lens) => {
      const a: Router = express.Router();
      a.get('/x', query(lens));
      app.use('/key-:value', a);
      const b: Router = express.Router();
      b.get('/y', query(lens));
      app.use(/^\/t([a-z0-9]+)/, b);
    }, [`/key-${SECRET}/x`, `/t${SECRET}/y`]);
    assert.equal(snap.includes(SECRET), false, snap);
  });

  it('values from prefixes are not learned as route words for unmatched paths', async () => {
    const snap = await withApp((app, lens) => {
      const router: Router = express.Router();
      router.get('/users', query(lens));
      app.use('/:apikey', router);
      app.get('/known/:id', query(lens));
    }, [`/${SECRET}/users`, `/${SECRET}/missing`, '/known/1', '/known/x/y']);
    assert.equal(snap.includes(SECRET), false, snap);
    assert.ok(endpoints(snap).includes('GET /known/:id'));
  });
});

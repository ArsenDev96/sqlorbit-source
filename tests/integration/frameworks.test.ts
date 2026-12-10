import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import Fastify from 'fastify';
import pg from 'pg';
import mysqlPromise from 'mysql2/promise';
import { SQLOrbit, type Snapshot } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { instrumentPg } from '@sqlorbit/pg';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { PG_SKIP_REASON, SKIP_REASON, silentLogger, testDb, testPg } from '../support/db';

const TOKEN = randomBytes(32).toString('base64url');
const quiet = { warn: () => undefined, error: () => undefined, info: () => undefined };
const pgDb = testPg();
const myDb = testDb();
const pgConfig = pgDb ? { host: pgDb.host, port: pgDb.port, user: pgDb.user, password: pgDb.password, database: pgDb.database } : {};
const myConfig = myDb ? { host: myDb.host, port: myDb.port, user: myDb.username, password: myDb.password, database: myDb.database } : {};

async function snapshot(url: string): Promise<Snapshot> {
  const res = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 200);
  return (await res.json()) as Snapshot;
}

/** Same scenario for every framework: 20 concurrent detail requests (2 queries each) and one N+1 list request. */
async function exercise(base: string): Promise<void> {
  const details = await Promise.all(Array.from({ length: 20 }, (_, i) => fetch(`${base}/items/${(i % 8) + 1}`).then((r) => r.json())));
  assert.ok(details.every((d) => (d as { id: number }).id > 0));
  const list = await fetch(`${base}/orders`);
  assert.equal(list.status, 200);
  await new Promise((r) => setTimeout(r, 30));
}

function assertScenario(lens: SQLOrbit, snap: Snapshot, routeOf: { detail: string; list: string }): void {
  const requests = lens.store.getRequests();
  const detail = requests.filter((r) => r.route === routeOf.detail);
  assert.equal(detail.length, 20, JSON.stringify(requests.map((r) => [r.method, r.route, r.path])));
  assert.ok(detail.every((r) => r.queryCount === 2));
  assert.equal(requests.filter((r) => r.route === routeOf.list).length, 1);
  assert.equal(snap.summary.possibleNPlusOne, 1);
  const n1 = snap.warnings.find((w) => w.kind === 'possible-n-plus-one');
  assert.equal(n1?.endpoint, `GET ${routeOf.list}`);
  assert.ok(!JSON.stringify(snap).includes('hunter2'), 'parameter values never reach the API');
}

describe('plain node:http + pg + standalone dashboard server', { skip: pgDb ? false : PG_SKIP_REASON }, () => {
  let lens: SQLOrbit;
  let pool: pg.Pool;
  let server: Server;
  let base: string;
  let dashboardUrl: string;
  before(async () => {
    pool = new pg.Pool({ ...pgConfig, max: 4 });
    await pool.query('DROP TABLE IF EXISTS fw_item');
    await pool.query("CREATE TABLE fw_item (id integer PRIMARY KEY, name text, secret text); INSERT INTO fw_item SELECT g, 'n' || g, 'hunter2-' || g FROM generate_series(1, 8) g");
    lens = new SQLOrbit({ enabled: true, slowQueryThresholdMs: 100 }, silentLogger, { NODE_ENV: 'test' });
    instrumentPg(pool, lens);
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    const dash = await http.listen();
    dashboardUrl = dash!.url;
    server = createServer((req, res) =>
      http.trackRequest(req, res, async () => {
        try {
          const m = /^\/items\/(\d+)$/.exec(req.url ?? '');
          if (m) {
            http.setRoute(req, '/items/:id');
            const { rows } = await pool.query('SELECT id, name FROM fw_item WHERE id = $1', [Number(m[1])]);
            await pool.query('SELECT secret FROM fw_item WHERE id = $1', [Number(m[1])]);
            res.setHeader('content-type', 'application/json');
            return res.end(JSON.stringify(rows[0]));
          }
          if (req.url === '/orders') {
            http.setRoute(req, '/orders');
            const { rows } = await pool.query('SELECT id FROM fw_item ORDER BY id');
            for (const r of rows) await pool.query('SELECT secret FROM fw_item WHERE id = $1', [r.id]);
            return res.end('[]');
          }
          res.statusCode = 404;
          res.end();
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err));
        }
      }),
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await pool.query('DROP TABLE IF EXISTS fw_item').catch(() => undefined);
    await pool.end();
  });

  it('records, attributes and analyses queries; the dashboard is only on loopback and protected', async () => {
    lens.reset();
    await exercise(base);
    assert.equal((await fetch(`${dashboardUrl}api/snapshot`)).status, 401);
    assertScenario(lens, await snapshot(`${dashboardUrl}api/snapshot`), { detail: '/items/:id', list: '/orders' });
    assert.equal((await fetch(`${base}/__sqlorbit/api/snapshot`)).status, 404, 'the application server does not expose the dashboard');
  });

  it('sqlOrbit.close() stops the dashboard server and removes the instrumentation; the app keeps working', async () => {
    lens.close();
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(fetch(`${dashboardUrl}api/snapshot`));
    const before = lens.store.getEvents().length;
    assert.equal((await fetch(`${base}/items/1`)).status, 200);
    assert.equal(lens.store.getEvents().length, before);
    const client = await pool.connect();
    assert.equal(Object.prototype.hasOwnProperty.call(client, 'query'), false);
    client.release();
  });
});

describe('Express + mysql2 + in-app dashboard', { skip: myDb ? false : SKIP_REASON }, () => {
  let lens: SQLOrbit;
  let pool: mysqlPromise.Pool;
  let server: Server;
  let base: string;
  before(async () => {
    pool = mysqlPromise.createPool({ ...myConfig, connectionLimit: 3 });
    await pool.query('DROP TABLE IF EXISTS fw_item');
    await pool.query('CREATE TABLE fw_item (id INT PRIMARY KEY, name VARCHAR(20), secret VARCHAR(30))');
    await pool.query("INSERT INTO fw_item VALUES (1,'n1','hunter2-1'),(2,'n2','hunter2-2'),(3,'n3','hunter2-3'),(4,'n4','hunter2-4'),(5,'n5','hunter2-5'),(6,'n6','hunter2-6'),(7,'n7','hunter2-7'),(8,'n8','hunter2-8')");
    lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
    instrumentMysql2(lens, { engine: 'mariadb' });
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    const app = express();
    app.use(http.middleware());
    app.get('/items/:id', async (req, res) => {
      const [rows] = await pool.query('SELECT id, name FROM fw_item WHERE id = ?', [Number(req.params.id)]);
      await pool.execute('SELECT secret FROM fw_item WHERE id = ?', [Number(req.params.id)]);
      res.json((rows as unknown[])[0]);
    });
    app.get('/orders', async (_req, res) => {
      const [rows] = await pool.query('SELECT id FROM fw_item ORDER BY id');
      for (const r of rows as Array<{ id: number }>) await pool.query('SELECT secret FROM fw_item WHERE id = ?', [r.id]);
      res.json([]);
    });
    server = createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    lens.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await pool.query('DROP TABLE IF EXISTS fw_item').catch(() => undefined);
    await pool.end();
  });

  it('records, attributes and analyses queries; the dashboard is protected', async () => {
    await exercise(base);
    assert.equal((await fetch(`${base}/__sqlorbit/api/snapshot`)).status, 401);
    assertScenario(lens, await snapshot(`${base}/__sqlorbit/api/snapshot`), { detail: '/items/:id', list: '/orders' });
  });
});

describe('Fastify + pg', { skip: pgDb ? false : PG_SKIP_REASON }, () => {
  let lens: SQLOrbit;
  let pool: pg.Pool;
  let app: ReturnType<typeof Fastify>;
  let base: string;
  before(async () => {
    pool = new pg.Pool({ ...pgConfig, max: 3 });
    await pool.query('DROP TABLE IF EXISTS fw_item2');
    await pool.query("CREATE TABLE fw_item2 (id integer PRIMARY KEY, name text, secret text); INSERT INTO fw_item2 SELECT g, 'n' || g, 'hunter2-' || g FROM generate_series(1, 8) g");
    lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
    instrumentPg(pool, lens);
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    const f = Fastify({ logger: false });
    f.addHook('onRequest', (request, reply, done) => {
      if (http.isDashboardRequest(request.raw)) {
        reply.hijack();
        void http.handleDashboard(request.raw, reply.raw);
        return;
      }
      http.trackRequest(request.raw, reply.raw, done);
    });
    f.addHook('preHandler', (request, _reply, done) => {
      if (request.routeOptions.url) http.setRoute(request.raw, request.routeOptions.url);
      done();
    });
    f.get('/items/:id', async (request) => {
      const id = Number((request.params as { id: string }).id);
      const { rows } = await pool.query('SELECT id, name FROM fw_item2 WHERE id = $1', [id]);
      await pool.query('SELECT secret FROM fw_item2 WHERE id = $1', [id]);
      return rows[0];
    });
    f.get('/orders', async () => {
      const { rows } = await pool.query('SELECT id FROM fw_item2 ORDER BY id');
      for (const r of rows) await pool.query('SELECT secret FROM fw_item2 WHERE id = $1', [r.id]);
      return [];
    });
    await f.listen({ port: 0, host: '127.0.0.1' });
    app = f;
    base = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
  });
  after(async () => {
    lens.close();
    await app.close();
    await pool.query('DROP TABLE IF EXISTS fw_item2').catch(() => undefined);
    await pool.end();
  });

  it('records, attributes and analyses queries; the dashboard is protected', async () => {
    await exercise(base);
    assert.equal((await fetch(`${base}/__sqlorbit/api/snapshot`)).status, 401);
    assertScenario(lens, await snapshot(`${base}/__sqlorbit/api/snapshot`), { detail: '/items/:id', list: '/orders' });
  });
});

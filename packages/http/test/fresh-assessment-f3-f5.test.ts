import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp, matchDashboard, type SQLOrbitHttp } from '@sqlorbit/http';

/**
 * Fresh AI assessment of an earlier development commit (its report and the summaries of its dispositions are internal records, not
 * published).
 *
 * F-3 (Info): the node:http integration does not route an absolute-form request target (`GET http://host/__sqlorbit/… HTTP/1.1`), so it never reaches
 * the Host check's 400; NestJS does route it and answers 400 (packages/nestjs/test/nest.test.ts). Disposition: documented in SECURITY.md, fails closed
 * either way. These tests pin "fails closed" for node:http: with a valid token, an absolute-form target gets no dashboard data, from the mounted
 * middleware (the request goes to the application) and from the standalone server (404).
 *
 * F-5 (Info): `api/reset` is reachable by POST only. The handler-level boundaries are in packages/core/test/fresh-assessment-f5-reset.test.ts.
 */
const TOKEN = randomBytes(32).toString('base64url');
const quiet = { warn: () => undefined, error: () => undefined, info: () => undefined };
const MARK = 'zqmarkf3';

/** Sends `target` as written, which fetch() cannot do for an absolute-form target. */
function raw(port: number, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: target, setHost: false, headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}` } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    r.on('error', reject);
    r.end();
  });
}

describe('F-3 (fresh assessment): an absolute-form target gets no dashboard data from node:http', () => {
  let lens: SQLOrbit;
  let http: SQLOrbitHttp;
  let app: Server;
  let appPort: number;
  let appSaw: string[];

  before(async () => {
    lens = new SQLOrbit({}, quiet, { NODE_ENV: 'test' });
    http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: quiet });
    lens.record({ sql: `SELECT * FROM t WHERE a = '${MARK}'`, parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test' });
    appSaw = [];
    const mw = http.middleware();
    app = createServer((req, res) => {
      mw(req, res, () => {
        appSaw.push(req.url ?? '');
        res.statusCode = 404;
        res.end('app 404');
      });
    });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    appPort = (app.address() as AddressInfo).port;
  });

  after(async () => {
    app.closeAllConnections();
    await new Promise<void>((r) => app.close(() => r()));
    lens.close();
  });

  it('control: the same token reads the snapshot through an origin-form target', async () => {
    const res = await raw(appPort, '/__sqlorbit/api/snapshot');
    assert.equal(res.status, 200);
    assert.match(res.body, /totalQueries/);
  });

  it('mounted middleware: the request is passed to the application untouched, and SQLOrbit serves nothing', async () => {
    for (const target of [`http://127.0.0.1:${appPort}/__sqlorbit/api/snapshot`, 'http://evil.example/__sqlorbit/api/snapshot', 'http://evil.example/__sqlorbit/']) {
      appSaw.length = 0;
      const res = await raw(appPort, target);
      assert.equal(res.status, 404, target);
      assert.equal(res.body, 'app 404', target);
      assert.deepEqual(appSaw, [target], 'the application handled it');
      assert.doesNotMatch(res.body, /totalQueries|fingerprint/);
    }
  });

  it('standalone server: 404 with no dashboard data', async () => {
    const dash = await http.listen();
    assert.ok(dash);
    const port = (dash.server.address() as AddressInfo).port;
    try {
      assert.equal((await raw(port, '/__sqlorbit/api/snapshot')).status, 200, 'control');
      for (const target of [`http://127.0.0.1:${port}/__sqlorbit/api/snapshot`, 'http://evil.example/__sqlorbit/api/snapshot']) {
        const res = await raw(port, target);
        assert.equal(res.status, 404, target);
        assert.doesNotMatch(res.body, /totalQueries|fingerprint/, target);
        assert.ok(!res.body.includes(MARK));
      }
    } finally {
      await dash.close();
    }
  });
});

describe('F-5 (fresh assessment): api/reset is routed for POST only', () => {
  it('every other method is not found', () => {
    for (const method of ['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'TRACE', 'post']) {
      const m = matchDashboard(method, '/__sqlorbit/api/reset', '/__sqlorbit');
      if (method === 'post') assert.deepEqual(m, { kind: 'route', route: 'api-reset' }, 'method names are case-insensitive');
      else assert.deepEqual(m, { kind: 'not-found' }, method);
    }
    assert.deepEqual(matchDashboard('POST', '/__sqlorbit/api/reset', '/__sqlorbit'), { kind: 'route', route: 'api-reset' });
    assert.deepEqual(matchDashboard('POST', '/__sqlorbit/api/reset/', '/__sqlorbit'), { kind: 'not-found' }, 'no trailing-slash alias');
  });
});

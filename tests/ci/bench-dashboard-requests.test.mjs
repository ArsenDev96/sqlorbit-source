/**
 * The dashboard benchmarks in tests/perf call DashboardHandler.handle() themselves, so they must pass
 * the connection's own peer address (SA-02). Without it the handler refuses every request with 403
 * remote_access_disabled: `npm run bench:dashboard` then failed in CI (run #17), and
 * `bench:dashboard-polling` reported refusals as measurements.
 *
 * Every tests/perf harness that constructs a DashboardHandler must export dashboardRequest(req), the
 * mapping its own server uses. Each is served here on a loopback listener in front of a real
 * DashboardHandler: an authenticated snapshot must be answered 200, and the network gate, the Host
 * check and authentication must still refuse what they refuse for every other caller.
 *
 * Run: npm run test:unit (after npm run build && npm run build:tests)
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(join(repo, 'package.json'));
const { DashboardHandler, SQLOrbit, isLoopbackAddress } = require('@sqlorbit/core');

const perf = join(repo, 'tests', 'perf');
/** Harnesses that serve a DashboardHandler directly (file names without .ts). */
const harnesses = readdirSync(perf)
  .filter((f) => f.endsWith('.ts') && /new DashboardHandler\(/.test(readFileSync(join(perf, f), 'utf8')))
  .map((f) => f.slice(0, -3))
  .sort();

const silent = { warn: () => undefined, error: () => undefined };
const REMOTE = '203.0.113.7';

describe('dashboard benchmark harnesses pass the connection peer (SA-02)', () => {
  it('finds the harnesses that serve a DashboardHandler', () => {
    for (const name of ['dashboard-load', 'dashboard-polling']) assert.ok(harnesses.includes(name), `${name} found`);
  });

  for (const name of harnesses) {
    describe(name, () => {
      // Loading the module does not start the benchmark: it runs only when executed.
      const harness = require(join(repo, '.test-build', 'tests', 'perf', `${name}.js`));
      const token = randomBytes(32).toString('base64url');
      /** Every request the server handled: the harness's DashboardRequest and the socket's own peer. */
      const seen = [];
      let lens;
      let handler;
      let server;
      let port;

      before(async () => {
        assert.equal(typeof harness.dashboardRequest, 'function', `${name} exports dashboardRequest(req)`);
        lens = new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });
        handler = new DashboardHandler(lens, { auth: { token }, assets: { get: () => undefined } });
        server = createServer((req, res) => {
          const dashboardRequest = harness.dashboardRequest(req);
          seen.push({ dashboardRequest, socketPeer: req.socket.remoteAddress });
          void handler.handle(dashboardRequest).then((r) => {
            res.statusCode = r.status;
            for (const [k, v] of Object.entries(r.headers)) res.setHeader(k, v);
            res.end(r.body);
          });
        });
        await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
        port = server.address().port;
      });

      after(() => {
        server?.close();
        lens?.close();
      });

      /** GET over loopback; `x-bench-client` is the simulated client of dashboard-polling (ignored elsewhere). */
      const get = (headers = {}) =>
        new Promise((ok, fail) => {
          const req = request({ host: '127.0.0.1', port, path: '/__sqlorbit/api/snapshot', headers: { 'x-bench-client': '0', ...headers }, agent: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => (body += c));
            res.on('end', () => ok({ status: res.statusCode, error: res.statusCode === 200 ? undefined : JSON.parse(body).error, body }));
          });
          req.on('error', fail);
          req.end();
        });
      const bearer = { authorization: `Bearer ${token}` };
      const errorOf = (r) => JSON.parse(r.body.toString()).error;

      it('passes the socket peer as its own peerAddress, and an authenticated snapshot is answered 200', async () => {
        const r = await get(bearer);
        assert.equal(r.status, 200, `got ${r.status} ${r.error}`);
        assert.equal(typeof JSON.parse(r.body).summary, 'object', 'a snapshot');
        const { dashboardRequest, socketPeer } = seen.at(-1);
        assert.ok(Object.hasOwn(dashboardRequest, 'peerAddress'), 'peerAddress is an own property');
        assert.equal(dashboardRequest.peerAddress, socketPeer);
        assert.ok(isLoopbackAddress(dashboardRequest.peerAddress), `loopback peer (${dashboardRequest.peerAddress})`);
      });

      it('the same request without a peer, or from a non-loopback peer, is still refused with 403', async () => {
        await get(bearer);
        const { peerAddress: _peer, ...withoutPeer } = seen.at(-1).dashboardRequest;
        for (const variant of [withoutPeer, { ...withoutPeer, peerAddress: undefined }, { ...withoutPeer, peerAddress: '' }, { ...withoutPeer, peerAddress: REMOTE }]) {
          const r = await handler.handle(variant);
          assert.deepEqual([r.status, errorOf(r)], [403, 'remote_access_disabled'], String(variant.peerAddress));
        }
      });

      it('a forwarded request is refused over loopback (403 remote_access_disabled)', async () => {
        for (const h of [{ 'x-forwarded-for': REMOTE }, { forwarded: `for=${REMOTE}` }, { 'x-real-ip': REMOTE }]) {
          const r = await get({ ...bearer, ...h });
          assert.deepEqual([r.status, r.error], [403, 'remote_access_disabled'], Object.keys(h)[0]);
        }
      });

      it('a Host outside the allow-list is refused (403 host_not_allowed)', async () => {
        const r = await get({ ...bearer, host: 'attacker.example' });
        assert.deepEqual([r.status, r.error], [403, 'host_not_allowed']);
      });

      it('authentication is still required (401 without or with a wrong token)', async () => {
        for (const h of [{}, { authorization: `Bearer ${randomBytes(32).toString('base64url')}` }]) {
          const r = await get(h);
          assert.deepEqual([r.status, r.error], [401, 'unauthorized']);
        }
      });

      if (name === 'dashboard-polling') {
        it('keeps the simulated client address apart from the real peer', async () => {
          await get({ ...bearer, 'x-bench-client': '4' });
          const { dashboardRequest, socketPeer } = seen.at(-1);
          assert.equal(dashboardRequest.remoteAddress, '10.0.0.5');
          assert.equal(dashboardRequest.peerAddress, socketPeer);
        });

        it('every simulated client keeps its own API budget (429 for one, 200 for another)', async () => {
          await get({ ...bearer, 'x-bench-client': '0' });
          const first = seen.at(-1).dashboardRequest;
          await get({ ...bearer, 'x-bench-client': '1' });
          const second = seen.at(-1).dashboardRequest;
          const limited = new DashboardHandler(lens, { auth: { token }, assets: { get: () => undefined }, apiRateLimit: { burst: 1, perSecond: 0.001 } });
          assert.equal((await limited.handle(first)).status, 200);
          const throttled = await limited.handle(first);
          assert.deepEqual([throttled.status, errorOf(throttled)], [429, 'too_many_requests']);
          assert.equal((await limited.handle(second)).status, 200, 'another client is not throttled');
        });
      }
    });
  }
});

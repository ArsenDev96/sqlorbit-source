/**
 * SA-02, owner decision option A: every dashboard integration refuses non-local connections unless
 * remote access is enabled explicitly. Locality is the TCP peer address of the connection, never a
 * header. Real servers bound to every interface, as `app.listen(port)` does; "remote" clients
 * connect to this machine's own non-loopback IPv4 address, so the server sees that address as peer.
 *
 * Run: npm run test:unit (after npm run build)
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import { networkInterfaces } from 'node:os';
import express from 'express';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn() {}, error() {}, info() {} };
const LAN = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
const needsLan = { skip: LAN ? false : 'this machine has no non-loopback IPv4 address' };
const SPOOFED = {
  'x-forwarded-for': '127.0.0.1',
  forwarded: 'for=127.0.0.1;host=localhost;proto=https',
  'x-real-ip': '127.0.0.1',
  'x-forwarded-host': 'localhost',
  'x-forwarded-proto': 'https',
};

const lens = () => new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });
const closing = (server) => new Promise((r) => (server.closeAllConnections?.(), server.close(() => r())));

/** One HTTP request to `connect`:`port` with an explicit Host; resolves {status, body, cookie}. */
function send(port, { connect = '127.0.0.1', host = `localhost:${port}`, method = 'GET', path = '/__sqlorbit/api/snapshot', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: connect, port, method, path, headers: { host, accept: 'application/json', connection: 'close', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), cookie: (res.headers['set-cookie'] ?? [])[0]?.split(';')[0] }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const login = (port, token, opts = {}) =>
  send(port, { ...opts, method: 'POST', path: '/__sqlorbit/login', headers: { 'content-type': 'application/x-www-form-urlencoded', ...opts.headers }, body: `token=${encodeURIComponent(token)}` });
const refusedAsRemote = (res) => res.status === 403 && JSON.parse(res.body).error === 'remote_access_disabled';

/** Middleware on plain node:http, listening on every interface. */
async function startPlain(options = {}) {
  const orbit = createSQLOrbitHttp(lens(), { auth: { token: TOKEN }, logger: silent, ...options });
  const mw = orbit.middleware();
  const server = createServer((req, res) => mw(req, res, () => res.end(`peer=${req.socket.remoteAddress}`)));
  await new Promise((r) => server.listen(0, r));
  return { port: server.address().port, address: server.address().address, close: () => closing(server) };
}

/** Express app started the usual way: app.listen(port), every interface. */
async function startExpress(options = {}, trustProxy) {
  const orbit = createSQLOrbitHttp(lens(), { auth: { token: TOKEN }, logger: silent, ...options });
  const app = express();
  if (trustProxy !== undefined) app.set('trust proxy', trustProxy);
  app.use(orbit.middleware());
  app.get('/peer', (req, res) => res.send(req.socket.remoteAddress));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  return { port: server.address().port, address: server.address().address, close: () => closing(server) };
}

/** NestJS app started the usual way: app.listen(port), every interface; counts guard calls. */
async function startNest(options = {}) {
  const guarded = { calls: 0 };
  const guard = { canActivate: () => (guarded.calls++, true) };
  const orbitModule = SQLOrbitModule.forRoot({ sqlOrbit: lens(), auth: { token: TOKEN }, guards: [guard], ...options });
  class AppModule {}
  Module({ imports: [orbitModule] })(AppModule);
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0);
  const { port, address } = app.getHttpServer().address();
  return { port, address, guarded, close: () => app.close() };
}

const MOUNTED = [
  ['node:http middleware', startPlain],
  ['Express middleware', startExpress],
  ['NestJS module', startNest],
];

for (const [name, start] of MOUNTED) {
  describe(`SA-02 network access, ${name} (bound to every interface)`, () => {
    it('serves local connections: IPv4 loopback (seen as ::ffff:127.0.0.1 on a dual-stack listener) and IPv6 ::1', async () => {
      const s = await start();
      try {
        assert.equal(s.address, '::', 'the application listens on every interface');
        assert.equal((await login(s.port, TOKEN)).status, 200);
        assert.equal((await login(s.port, TOKEN, { connect: '::1', host: `[::1]:${s.port}` })).status, 200);
      } finally {
        await s.close();
      }
    });

    it('refuses a network client that sends Host: localhost, with any token, before guards', needsLan, async () => {
      const s = await start();
      try {
        for (const token of ['wrongwrongwrongwrongwrongx', TOKEN]) {
          const res = await login(s.port, token, { connect: LAN });
          assert.ok(refusedAsRemote(res), String(res.status));
        }
        // NestJS routes paths case-insensitively, so the upper-case path is a dashboard path there (SA-10);
        // the HTTP integration's mount is case-sensitive, and that path is the application's.
        const paths = ['/__sqlorbit/', '/__sqlorbit/login', '/__sqlorbit/api/snapshot', '/__sqlorbit/assets/app.js'];
        if (s.guarded) paths.push('/__SQLORBIT/api/snapshot');
        for (const path of paths) {
          const res = await send(s.port, { connect: LAN, path, headers: { authorization: `Bearer ${TOKEN}` } });
          assert.ok(refusedAsRemote(res), `${path}: ${res.status}`);
        }
        if (s.guarded) assert.equal(s.guarded.calls, 0, 'application guards never ran for a refused request');
      } finally {
        await s.close();
      }
    });

    it('refuses a network client that spoofs X-Forwarded-For, Forwarded and X-Real-IP as loopback', needsLan, async () => {
      const s = await start();
      try {
        const res = await login(s.port, TOKEN, { connect: LAN, headers: SPOOFED });
        assert.ok(refusedAsRemote(res), String(res.status));
      } finally {
        await s.close();
      }
    });

    it('keeps an existing local session working while network clients are refused', needsLan, async () => {
      const s = await start();
      try {
        const { cookie } = await login(s.port, TOKEN);
        for (let i = 0; i < 25; i++) assert.ok(refusedAsRemote(await login(s.port, 'wrongwrongwrongwrongwrongx', { connect: LAN })));
        assert.equal((await send(s.port, { headers: { cookie } })).status, 200);
        assert.equal((await login(s.port, TOKEN)).status, 200, 'a new local login is not locked out');
      } finally {
        await s.close();
      }
    });

    it('with allowRemote: true, serves network clients and keeps the Host check and the limiter', needsLan, async () => {
      const s = await start({ allowRemote: true, allowedHosts: [LAN] });
      try {
        assert.equal((await login(s.port, TOKEN, { connect: LAN, host: `${LAN}:${s.port}` })).status, 200);
        const wrongHost = await login(s.port, TOKEN, { connect: LAN, host: 'attacker.example' });
        assert.equal(wrongHost.status, 403);
        assert.equal(JSON.parse(wrongHost.body).error, 'host_not_allowed');
        const codes = [];
        for (let i = 0; i < 11; i++) codes.push((await login(s.port, 'wrongwrongwrongwrongwrongx', { connect: LAN, host: `${LAN}:${s.port}` })).status);
        assert.deepEqual([codes[0], codes[9], codes[10]], [401, 401, 429], 'the limiter still applies to remote clients');
      } finally {
        await s.close();
      }
    });
  });
}

describe('SA-02 network access: refused before limiter accounting (node:http, one shared limiter key)', () => {
  it('remote failures do not spend the budget that local logins use', needsLan, async () => {
    // clientAddress returns one key for everybody, so any counted failure would lock local logins too.
    const s = await startPlain({ clientAddress: () => 'shared', auth: { token: TOKEN, maxFailedLogins: 3 } });
    try {
      for (let i = 0; i < 20; i++) assert.ok(refusedAsRemote(await login(s.port, 'wrongwrongwrongwrongwrongx', { connect: LAN })));
      assert.equal((await login(s.port, TOKEN)).status, 200);
    } finally {
      await s.close();
    }
  });
});

describe('SA-02 network access: a proxy on the same host', () => {
  /** A loopback reverse proxy in front of `target`, adding `extra` headers like nginx's proxy_set_header. */
  async function startProxy(targetPort, extra) {
    const proxy = createServer((req, res) => {
      const upstream = request({ host: '127.0.0.1', port: targetPort, method: req.method, path: req.url, headers: { ...req.headers, ...extra(req) } }, (up) => {
        res.writeHead(up.statusCode, up.headers);
        up.pipe(res);
      });
      req.pipe(upstream);
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    return { port: proxy.address().port, close: () => closing(proxy) };
  }

  it('a forwarded request counts as remote even from a loopback peer; allowRemote: true serves it', async () => {
    const forwardHeaders = (req) => ({ 'x-forwarded-for': req.socket.remoteAddress, 'x-forwarded-proto': 'http' });
    const app = await startExpress();
    const proxy = await startProxy(app.port, forwardHeaders);
    try {
      assert.ok(refusedAsRemote(await login(proxy.port, TOKEN)), 'refused although the proxy connects from loopback');
    } finally {
      await proxy.close();
      await app.close();
    }
    const open = await startExpress({ allowRemote: true });
    const proxy2 = await startProxy(open.port, forwardHeaders);
    try {
      assert.equal((await login(proxy2.port, TOKEN)).status, 200);
    } finally {
      await proxy2.close();
      await open.close();
    }
  });

  it('a local client that sends a forwarding header itself is refused too (headers can only make a request remote)', async () => {
    const s = await startExpress();
    try {
      for (const [name, value] of Object.entries(SPOOFED)) {
        assert.ok(refusedAsRemote(await login(s.port, TOKEN, { headers: { [name]: value } })), name);
      }
      assert.ok(refusedAsRemote(await login(s.port, TOKEN, { headers: { via: '1.1 proxy' } })), 'via');
    } finally {
      await s.close();
    }
  });

  it('G1-10: client-address and forwarding headers of CDNs, load balancers and proxies also mark a request as relayed', async () => {
    const s = await startExpress();
    try {
      const relayed = {
        'x-forwarded-server': 'proxy', 'x-forwarded-port': '443', 'x-forwarded-prefix': '/app', 'x-original-forwarded-for': '203.0.113.9',
        'true-client-ip': '203.0.113.9', 'cf-connecting-ip': '203.0.113.9', 'x-client-ip': '203.0.113.9', 'fastly-client-ip': '203.0.113.9',
        'x-cluster-client-ip': '203.0.113.9', 'x-envoy-external-address': '203.0.113.9', 'x-original-host': 'app.example',
      };
      for (const [name, value] of Object.entries(relayed)) {
        assert.ok(refusedAsRemote(await login(s.port, TOKEN, { headers: { [name]: value } })), name);
      }
      assert.equal((await login(s.port, TOKEN)).status, 200, 'a direct local login still works');
    } finally {
      await s.close();
    }
  });

  it('documented limitation: a same-host proxy that adds no forwarding header looks like a local client', async () => {
    const s = await startExpress();
    const proxy = await startProxy(s.port, () => ({}));
    try {
      assert.equal((await login(proxy.port, TOKEN)).status, 200);
    } finally {
      await proxy.close();
      await s.close();
    }
  });
});

describe('SA-02 network access: standalone dashboard server', () => {
  it('listen() binds loopback by default', async () => {
    const orbit = createSQLOrbitHttp(lens(), { auth: { token: TOKEN }, logger: silent });
    try {
      const server = await orbit.listen();
      assert.equal(server.server.address().address, '127.0.0.1');
      assert.equal((await login(server.server.address().port, TOKEN)).status, 200);
    } finally {
      await orbit.close();
    }
  });

  it('a non-loopback binding needs the integration-wide allowRemote; listen() has no option of its own', async () => {
    const orbit = createSQLOrbitHttp(lens(), { auth: { token: TOKEN }, logger: silent });
    try {
      await assert.rejects(orbit.listen({ host: '0.0.0.0' }), /allowRemote/);
      await assert.rejects(orbit.listen({ host: '0.0.0.0', allowRemote: true }), /createSQLOrbitHttp/);
    } finally {
      await orbit.close();
    }
  });

  it('with allowRemote: true on the integration, a non-loopback listener serves network clients', needsLan, async () => {
    const orbit = createSQLOrbitHttp(lens(), { auth: { token: TOKEN }, logger: silent, allowRemote: true, allowedHosts: [LAN] });
    try {
      const server = await orbit.listen({ host: '0.0.0.0' });
      const port = server.server.address().port;
      assert.equal((await login(port, TOKEN, { connect: LAN, host: `${LAN}:${port}` })).status, 200);
    } finally {
      await orbit.close();
    }
  });
});

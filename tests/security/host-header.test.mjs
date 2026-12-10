/**
 * SEC4-09: over real HTTP servers, the dashboard answers only to allowed Host names (default:
 * loopback). A DNS-rebinding page, which reaches the server under its own host name, gets 403
 * before authorize(), application guards, the login limiter or any snapshot run. Covers plain
 * node:http, Express, Fastify, NestJS and the standalone server. Requests are written to the
 * socket byte for byte, so missing, repeated and absolute-form Host values are tested as sent.
 *
 * Run: npm run test:unit (after npm run build)
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import net from 'node:net';
import express from 'express';
import Fastify from 'fastify';
import { Injectable, Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { SQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn() {}, error() {}, info() {} };
const SNAPSHOT = '/__sqlorbit/api/snapshot';

/** A SQLOrbit whose snapshot builds are counted. */
function countedLens() {
  const lens = new SQLOrbit({}, silent, { NODE_ENV: 'test' });
  const counts = { snapshots: 0, authorize: 0, guard: 0 };
  const snapshot = lens.snapshot.bind(lens);
  lens.snapshot = (...args) => (counts.snapshots++, snapshot(...args));
  return { lens, counts };
}

/** Sends `head` (request line and headers, without the final blank line) and returns status and body. */
function raw(port, head, body = '') {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.end(`${head}\r\nConnection: close\r\n\r\n${body}`));
    let data = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => (data += chunk));
    socket.on('error', reject);
    socket.on('close', () => {
      const [headText = '', ...rest] = data.split('\r\n\r\n');
      const [statusLine = '', ...headerLines] = headText.split('\r\n');
      const headers = Object.fromEntries(headerLines.map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
      resolve({ status: Number(statusLine.split(' ')[1]), headers, body: rest.join('\r\n\r\n') });
    });
  });
}

const get = (port, host, path = SNAPSHOT, extra = '') => raw(port, `GET ${path} HTTP/1.1${host === undefined ? '' : `\r\nHost: ${host}`}\r\nAuthorization: Bearer ${TOKEN}${extra}`);

/** The cases every integration must get right. `port` is where the dashboard listens. */
async function assertHostPolicy(port, counts, { allowed = ['localhost', `localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`], remote = false } = {}) {
  for (const host of allowed) assert.equal((await get(port, host)).status, 200, `allowed ${host}`);
  const builds = counts.snapshots;
  const authorizeCalls = counts.authorize;
  for (const host of ['attacker.example', `attacker.example:${port}`, `localhost.attacker.example:${port}`, `127.0.0.1.nip.io:${port}`, '10.0.0.5', '[::2]']) {
    const res = await get(port, host);
    assert.equal(res.status, 403, `rebinding/unknown ${host}`);
    assert.equal(res.body, '{"error":"host_not_allowed"}');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['cache-control'], 'no-store, max-age=0');
  }
  for (const host of [undefined, '', 'localhost.', 'localhost, attacker.example', 'user@localhost', '127.1', `localhost:${port}:1`]) {
    assert.equal((await get(port, host)).status, 400, `malformed ${JSON.stringify(host)}`);
  }
  assert.equal((await get(port, 'localhost', SNAPSHOT, '\r\nHost: attacker.example')).status, 400, 'duplicate Host');
  assert.equal((await get(port, 'localhost', SNAPSHOT, '\r\nHost: localhost')).status, 400, 'repeated Host');
  assert.equal((await raw(port, `GET ${SNAPSHOT} HTTP/1.0\r\nAuthorization: Bearer ${TOKEN}`)).status, 400, 'HTTP/1.0 without Host');
  // A forwarding header marks the request as proxied: refused before the Host check unless the
  // integration sets allowRemote (SA-02); then the Host check refuses it, ignoring X-Forwarded-Host.
  const forwarded = await get(port, 'attacker.example', SNAPSHOT, '\r\nX-Forwarded-Host: localhost');
  assert.equal(forwarded.status, 403);
  assert.equal(forwarded.body, remote ? '{"error":"host_not_allowed"}' : '{"error":"remote_access_disabled"}', 'X-Forwarded-Host is not read');
  // A rebinding page driving the login form and the bearer check must not lock out the real user.
  for (let i = 0; i < 15; i++) await raw(port, `POST /__sqlorbit/login HTTP/1.1\r\nHost: attacker.example:${port}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 11`, 'token=wrong');
  for (let i = 0; i < 15; i++) await raw(port, `GET ${SNAPSHOT} HTTP/1.1\r\nHost: attacker.example:${port}\r\nAuthorization: Bearer wrong`);
  assert.equal(counts.snapshots, builds, 'no snapshot was built for a refused request');
  assert.equal(counts.authorize, authorizeCalls, 'authorize() never ran for a refused request');
  assert.equal((await get(port, 'localhost')).status, 200, 'the loopback user is not locked out');
  assert.equal((await raw(port, `GET ${SNAPSHOT} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer wrong`)).status, 401, 'an allowed Host still needs authentication');
}

const listening = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const closing = (server) => new Promise((r) => (server.closeAllConnections?.(), server.close(() => r())));

describe('Host validation over HTTP (SEC4-09)', () => {
  it('plain node:http middleware', async () => {
    const { lens, counts } = countedLens();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN, authorize: () => (counts.authorize++, true) }, logger: silent });
    const mw = http.middleware();
    const server = createServer((req, res) => mw(req, res, () => res.end('app')));
    const port = await listening(server);
    try {
      await assertHostPolicy(port, counts);
      // Requests outside the dashboard are the application's business: no Host policy is applied to them.
      assert.equal((await raw(port, 'GET /items HTTP/1.1\r\nHost: attacker.example')).body, 'app');
      // An absolute-form target naming another authority does not reach the dashboard (the application answers it).
      const absolute = await raw(port, `GET http://attacker.example${SNAPSHOT} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${TOKEN}`);
      assert.equal(absolute.body, 'app');
    } finally {
      await closing(server);
      lens.close();
    }
  });

  it('Express with trust proxy: X-Forwarded-Host is still ignored', async () => {
    const { lens, counts } = countedLens();
    // allowRemote, as behind a real proxy: otherwise forwarded requests never reach the Host check (SA-02).
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN, authorize: () => (counts.authorize++, true) }, logger: silent, allowRemote: true });
    const app = express();
    app.set('trust proxy', true);
    app.use(http.middleware());
    app.get('/items', (_req, res) => res.send('app'));
    const server = createServer(app);
    const port = await listening(server);
    try {
      await assertHostPolicy(port, counts, { remote: true });
      const absolute = await raw(port, `GET http://attacker.example${SNAPSHOT} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${TOKEN}`);
      assert.notEqual(absolute.status, 200, 'absolute-form target');
    } finally {
      await closing(server);
      lens.close();
    }
  });

  it('Fastify (documented onRequest recipe)', async () => {
    const { lens, counts } = countedLens();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN, authorize: () => (counts.authorize++, true) }, logger: silent });
    const app = Fastify({ logger: false });
    app.addHook('onRequest', (request, reply, done) => {
      if (http.isDashboardRequest(request.raw)) {
        reply.hijack();
        void http.handleDashboard(request.raw, reply.raw);
        return;
      }
      http.trackRequest(request.raw, reply.raw, done);
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      await assertHostPolicy(app.server.address().port, counts);
    } finally {
      await app.close();
      lens.close();
    }
  });

  it('standalone dashboard server (listen)', async () => {
    const { lens, counts } = countedLens();
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN, authorize: () => (counts.authorize++, true) }, logger: silent });
    const dashboard = await http.listen();
    try {
      await assertHostPolicy(Number(new URL(dashboard.url).port), counts);
    } finally {
      await dashboard.close();
      lens.close();
    }
  });

  it('NestJS: refused before a global guard and module guards run', async () => {
    const { lens, counts } = countedLens();
    class CountingGuard {
      canActivate() {
        counts.guard++;
        return true;
      }
    }
    Injectable()(CountingGuard);
    class AppModule {}
    Module({
      imports: [SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: { token: TOKEN, authorize: () => (counts.authorize++, true) }, guards: [CountingGuard] })],
      providers: [{ provide: APP_GUARD, useClass: CountingGuard }],
    })(AppModule);
    const app = await NestFactory.create(AppModule, { logger: false });
    app.getHttpAdapter().getInstance().set('trust proxy', true);
    await app.listen(0, '127.0.0.1');
    try {
      const port = app.getHttpServer().address().port;
      await assertHostPolicy(port, counts);
      const guardCalls = counts.guard;
      assert.equal((await get(port, 'attacker.example')).status, 403);
      assert.equal((await get(port, 'attacker.example', '/__sqlorbit')).status, 403, 'the bare mount path redirect is refused too');
      const absolute = await raw(port, `GET http://attacker.example${SNAPSHOT} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${TOKEN}`);
      assert.equal(absolute.status, 400, 'Express routes an absolute-form target by its path; the second authority is refused');
      assert.equal(counts.guard, guardCalls, 'no application guard ran for a refused request');
      assert.equal((await get(port, 'localhost')).status, 200);
      assert.equal(counts.guard, guardCalls + 2, 'global and module guard ran for an allowed one');
    } finally {
      await app.close();
      lens.close();
    }
  });

  it('reverse proxy: an explicit public name replaces the loopback default; the proxy must forward Host', async () => {
    const { lens, counts } = countedLens();
    const warnings = [];
    const http = createSQLOrbitHttp(lens, {
      auth: { token: TOKEN },
      allowedHosts: ['dashboard.example.com', 'internal.example:8443'],
      allowRemote: true, // behind a reverse proxy (SA-02)
      logger: { ...silent, warn: (m) => warnings.push(m) },
    });
    const mw = http.middleware();
    const server = createServer((req, res) => mw(req, res, () => res.end('app')));
    const port = await listening(server);
    try {
      // What nginx sends with `proxy_set_header Host $host` for https://dashboard.example.com/.
      assert.equal((await get(port, 'dashboard.example.com', SNAPSHOT, '\r\nX-Forwarded-Proto: https\r\nX-Forwarded-For: 203.0.113.9')).status, 200);
      assert.equal((await get(port, 'internal.example:8443')).status, 200);
      const builds = counts.snapshots;
      for (const host of ['localhost', `127.0.0.1:${port}`, 'internal.example', 'dashboard.example.com.attacker.example', 'attacker-dashboard.example.com', 'evil.dashboard.example.com']) {
        assert.equal((await get(port, host)).status, 403, host);
      }
      // What nginx sends without that directive: the upstream address, which is not listed.
      assert.equal((await get(port, `127.0.0.1:${port}`, SNAPSHOT, '\r\nX-Forwarded-Host: dashboard.example.com')).status, 403);
      assert.equal(counts.snapshots, builds, 'refused requests built no snapshot');
      assert.equal(warnings.filter((w) => w.includes('not in allowedHosts')).length, 1, 'the first refusal is logged once');
      assert.match(warnings.find((w) => w.includes('not in allowedHosts')), /host "localhost"/);
    } finally {
      await closing(server);
      lens.close();
    }
  });

  it('two instances in one process keep their own host lists', async () => {
    const a = countedLens();
    const b = countedLens();
    const hostsA = ['a.example'];
    const httpA = createSQLOrbitHttp(a.lens, { auth: { token: TOKEN }, allowedHosts: hostsA, logger: silent });
    const httpB = createSQLOrbitHttp(b.lens, { auth: { token: TOKEN }, logger: silent });
    hostsA.push('b.example', 'localhost');
    const mwA = httpA.middleware();
    const mwB = httpB.middleware();
    const serverA = createServer((req, res) => mwA(req, res, () => res.end('a')));
    const serverB = createServer((req, res) => mwB(req, res, () => res.end('b')));
    const [portA, portB] = await Promise.all([listening(serverA), listening(serverB)]);
    try {
      assert.equal((await get(portA, 'a.example')).status, 200);
      assert.equal((await get(portA, 'b.example')).status, 403);
      assert.equal((await get(portA, 'localhost')).status, 403);
      assert.equal((await get(portB, 'localhost')).status, 200);
      assert.equal((await get(portB, 'a.example')).status, 403);
    } finally {
      await Promise.all([closing(serverA), closing(serverB)]);
      a.lens.close();
      b.lens.close();
    }
  });

  it('invalid allowedHosts fail at startup in every integration', () => {
    const { lens } = countedLens();
    for (const allowedHosts of [['*'], ['*.example.com'], ['https://dashboard.example.com'], []]) {
      assert.throws(() => createSQLOrbitHttp(lens, { auth: { token: TOKEN }, allowedHosts, logger: silent }), /allowedHosts/);
      assert.throws(() => SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: { token: TOKEN }, allowedHosts }), /allowedHosts/);
    }
    lens.close();
  });
});

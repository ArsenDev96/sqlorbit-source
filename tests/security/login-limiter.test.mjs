/**
 * SEC4-06 / P4: over real HTTP servers, an attacker who controls many client addresses (here,
 * forged X-Forwarded-For values that a trusting proxy setting accepts) cannot unlock an address
 * or regain login attempts by filling the limiter's 1 000-entry table. Where the integration uses
 * the connection address, rotating X-Forwarded-For creates no new budget at all. Every server here
 * models a deployment behind a proxy, so it sets allowRemote: true (SA-02: a forwarded request is
 * otherwise refused before the limiter).
 *
 * Run: npm run test:unit (after npm run build)
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import express from 'express';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn() {}, error() {}, info() {} };
const TABLE = 1000;
const addr = (i) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;

const listening = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const closing = (server) => new Promise((r) => (server.closeAllConnections?.(), server.close(() => r())));

/** Login form submission as `forwardedFor` (when set); returns the status. */
async function login(port, token, forwardedFor) {
  const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (forwardedFor) headers['x-forwarded-for'] = forwardedFor;
  const res = await fetch(`http://127.0.0.1:${port}/__sqlorbit/login`, { method: 'POST', headers, body: `token=${encodeURIComponent(token)}` });
  await res.arrayBuffer();
  return res.status;
}

/** Locks 203.0.113.7, fails once from 1 000 other forwarded addresses, then checks nothing was unlocked. */
async function assertSaturationHolds(port) {
  for (let i = 0; i < 3; i++) assert.equal(await login(port, 'wrong', '203.0.113.7'), 401);
  assert.equal(await login(port, TOKEN, '203.0.113.7'), 429);
  for (let i = 1; i <= TABLE; i++) assert.equal(await login(port, 'wrong', addr(i)), 401, addr(i));
  assert.equal(await login(port, TOKEN, '203.0.113.7'), 429, 'the locked address is still locked after the table filled');
  // The locked address holds one of the 1 000 entries, so the last failure above already counted
  // against its /24 (SA-02). Three failures from one other /24 use up that network's budget.
  for (let i = 0; i < 3; i++) assert.equal(await login(port, 'wrong', `198.51.100.${i + 1}`), 401);
  assert.equal(await login(port, TOKEN, '198.51.100.200'), 429, 'a new address in a flooded network is refused');
  assert.equal(await login(port, TOKEN, '192.0.2.50'), 200, 'a new address in another network still logs in');
  // An address that is tracked and has budget left still logs in.
  assert.equal(await login(port, TOKEN, addr(1)), 200);
}

/** Three failures with a different X-Forwarded-For each lock the connection's address. */
async function assertForwardedForIgnored(port) {
  for (let i = 0; i < 3; i++) assert.equal(await login(port, 'wrong', `198.51.100.${i + 1}`), 401);
  assert.equal(await login(port, TOKEN, '198.51.100.99'), 429);
  assert.equal(await login(port, TOKEN), 429);
}

describe('login limiter saturation over HTTP (SEC4-06)', () => {
  it('Express behind a trusted proxy (req.ip from X-Forwarded-For): filling the table unlocks nothing', async () => {
    const lens = new SQLOrbit({}, silent, { NODE_ENV: 'test' });
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN, maxFailedLogins: 3 }, allowRemote: true, clientAddress: (req) => req.ip, logger: silent });
    const app = express();
    app.set('trust proxy', 'loopback'); // the test client plays the proxy, so every X-Forwarded-For is believed
    app.use(http.middleware());
    const server = createServer(app);
    const port = await listening(server);
    try {
      await assertSaturationHolds(port);
    } finally {
      await closing(server);
      lens.close();
    }
  });

  it('plain node:http with the default client address: X-Forwarded-For never creates a new budget', async () => {
    const lens = new SQLOrbit({}, silent, { NODE_ENV: 'test' });
    const mw = createSQLOrbitHttp(lens, { auth: { token: TOKEN, maxFailedLogins: 3 }, allowRemote: true, logger: silent }).middleware();
    const server = createServer((req, res) => mw(req, res, () => res.end('app')));
    const port = await listening(server);
    try {
      await assertForwardedForIgnored(port);
    } finally {
      await closing(server);
      lens.close();
    }
  });

  it('NestJS: blanket trust proxy uses the connection address; trust proxy naming the proxy holds under saturation', async () => {
    for (const trust of [true, 'loopback']) {
      const lens = new SQLOrbit({}, silent, { NODE_ENV: 'test' });
      class AppModule {}
      Module({ imports: [SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: { token: TOKEN, maxFailedLogins: 3 }, allowRemote: true })] })(AppModule);
      const app = await NestFactory.create(AppModule, { logger: false });
      app.getHttpAdapter().getInstance().set('trust proxy', trust);
      await app.listen(0, '127.0.0.1');
      try {
        const port = app.getHttpServer().address().port;
        if (trust === true) await assertForwardedForIgnored(port);
        else await assertSaturationHolds(port);
      } finally {
        await app.close();
        lens.close();
      }
    }
  });

  it('two instances keep separate limiters: saturating one leaves the other untouched', async () => {
    const servers = [];
    const lenses = [];
    try {
      const ports = [];
      for (let n = 0; n < 2; n++) {
        const lens = new SQLOrbit({}, silent, { NODE_ENV: 'test' });
        const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN, maxFailedLogins: 3 }, allowRemote: true, clientAddress: (req) => req.ip, logger: silent });
        const app = express();
        app.set('trust proxy', 'loopback');
        app.use(http.middleware());
        const server = createServer(app);
        ports.push(await listening(server));
        servers.push(server);
        lenses.push(lens);
      }
      await assertSaturationHolds(ports[0]);
      assert.equal(await login(ports[1], TOKEN, '203.0.113.7'), 200);
      assert.equal(await login(ports[1], TOKEN, '198.51.100.200'), 200);
    } finally {
      for (const s of servers) await closing(s);
      for (const l of lenses) l.close();
    }
  });
});

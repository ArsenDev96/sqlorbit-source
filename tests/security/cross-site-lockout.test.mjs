/**
 * G1 verification finding G1-01 over real HTTP: an application whose CORS middleware (the `cors`
 * package with its defaults, registered before SQLOrbit) answers preflights for every path, and a
 * page on another site or another localhost port that sends bearer attempts to the dashboard's
 * state-changing routes. The attempts must be refused before the login limiter counts them, so the
 * developer can still log in. SQLOrbit must not rely on the application's CORS configuration.
 *
 * Run: npm run test:unit (after npm run build)
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import express from 'express';
import cors from 'cors';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn() {}, error() {}, info() {} };
const lens = () => new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });
const closing = (server) => new Promise((r) => (server.closeAllConnections?.(), server.close(() => r())));

// What a browser sends for fetch() from https://evil.example, and from another localhost port.
const CROSS_SITE = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: 'https://evil.example' };
const SAME_SITE = { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: 'http://localhost:5173' };

async function startExpress() {
  const app = express();
  app.use(cors()); // the defaults: every origin, reflects requested headers, answers every preflight
  app.use(createSQLOrbitHttp(lens(), { auth: { token: TOKEN, maxFailedLogins: 3 }, logger: silent }).middleware());
  const server = createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => closing(server) };
}

async function startNest() {
  const orbit = SQLOrbitModule.forRoot({ sqlOrbit: lens(), auth: { token: TOKEN, maxFailedLogins: 3 } });
  class AppModule {}
  Module({ imports: [orbit] })(AppModule);
  const app = await NestFactory.create(AppModule, { logger: false });
  app.enableCors();
  await app.listen(0, '127.0.0.1');
  return { port: app.getHttpServer().address().port, close: () => app.close() };
}

const url = (port, path) => `http://127.0.0.1:${port}/__sqlorbit/${path}`;

for (const [name, start] of [['Express with cors()', startExpress], ['NestJS with enableCors()', startNest]]) {
  describe(`G1-01 over HTTP: ${name}`, () => {
    it('the application answers the preflight, yet cross-origin bearer attempts are not counted', async () => {
      const s = await start();
      try {
        const preflight = await fetch(url(s.port, 'api/reset'), {
          method: 'OPTIONS',
          headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,x-sqlorbit-csrf' },
        });
        assert.ok(preflight.status === 204 || preflight.status === 200, `the application's CORS answers (${preflight.status})`);
        for (const headers of [CROSS_SITE, SAME_SITE]) {
          for (const route of ['api/reset', 'logout']) {
            for (let i = 0; i < 12; i++) {
              const r = await fetch(url(s.port, route), { method: 'POST', headers: { ...headers, authorization: 'Bearer wrong-token-wrong-token-xx', 'x-sqlorbit-csrf': '1' } });
              assert.equal(r.status, 403, `${route} ${headers['sec-fetch-site']}`);
              assert.equal((await r.json()).error, 'csrf_check_failed');
            }
          }
        }
        const login = await fetch(url(s.port, 'login'), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: `token=${TOKEN}` });
        assert.equal(login.status, 200, 'the developer still logs in');
      } finally {
        await s.close();
      }
    });
  });
}

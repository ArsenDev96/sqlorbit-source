/**
 * Runs in its own process (Object.prototype is polluted for the whole process): what an application
 * with a prototype-pollution bug elsewhere, e.g. a vulnerable deep merge of untrusted JSON such as
 * {"__proto__": {...}}, would hand SQLOrbit. Prints one JSON object of observations.
 */
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { createSQLOrbit, DashboardHandler, SQLOrbit, resolveOptions } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

const OWN_TOKEN = randomBytes(32).toString('base64url');
const ATTACKER_TOKEN = randomBytes(32).toString('base64url');
const silent = { info() {}, warn() {}, error() {} };
const assets = { get: () => ({ contentType: 'text/html; charset=utf-8', body: Buffer.from('<html></html>') }) };
const out = {};
const attempt = (fn) => {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    return { ok: false, error: e.name };
  }
};

process.env.NODE_ENV = 'production';
Object.assign(Object.prototype, {
  enabled: true,
  allowInProduction: true,
  NODE_ENV: 'development',
  token: ATTACKER_TOKEN,
  auth: { token: ATTACKER_TOKEN },
  options: { enabled: true, allowInProduction: true },
  allowedHosts: ['attacker.example'],
  cookieSecure: false,
  sessionTtlMs: 365 * 24 * 3600_000,
  maxFailedLogins: 1e9,
  allowRemote: true,
  peerAddress: '127.0.0.1',
  host: '0.0.0.0',
  sampleRate: 1,
  ignoreQueries: ['SELECT'],
  maxInputLength: 1e7,
});

// Production guard: process.env, an explicit env object, an ordinary options object, an inherited one.
out.defaultProcessEnv = createSQLOrbit({ slowQueryThresholdMs: 100 }).enabled;
out.explicitEmptyEnv = new SQLOrbit({}, silent, {}).enabled;
out.inheritedSwitches = new SQLOrbit(Object.create({ enabled: true, allowInProduction: true }), silent, { NODE_ENV: 'production' }).enabled;
const resolved = resolveOptions({ enabled: true }, { NODE_ENV: 'test' });
out.inheritedIgnoreQueries = resolved.ignoreQueries.length;
out.inheritedMaxInputLength = resolved.maxInputLength;

// Dashboard: an enabled instance (own switches) must not take auth settings from the prototype.
const lens = new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });
out.handlerWithoutOwnAuth = attempt(() => new DashboardHandler(lens, { auth: {}, assets }) && 'created');
out.httpWithoutOwnAuth = attempt(() => createSQLOrbitHttp(lens, { logger: silent }) && 'created');
out.nestWithoutOwnAuth = attempt(() => SQLOrbitModule.forRoot({ sqlOrbit: lens }) && 'created');
out.nestInheritedOptions = SQLOrbitModule.forRoot({ auth: { token: OWN_TOKEN } }).providers.find((p) => typeof p === 'object' && p.useValue instanceof SQLOrbit)?.useValue.enabled;

const handler = new DashboardHandler(lens, { auth: { token: OWN_TOKEN }, assets });
const req = (route, extra = {}) => ({ route, basePath: '/__sqlorbit', secure: true, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, ...extra, headers: { host: 'localhost:3000', ...extra.headers } });
// SA-02: neither an inherited allowRemote nor an inherited peerAddress makes a remote request local.
out.remotePeer = (await handler.handle(req('login-page', { peerAddress: '203.0.113.9' }))).status;
const { peerAddress: _omitted, ...withoutPeer } = req('login-page');
out.inheritedPeer = (await handler.handle(withoutPeer)).status;
out.attackerBearer = (await handler.handle(req('api-snapshot', { headers: { authorization: `Bearer ${ATTACKER_TOKEN}` } }))).status;
out.attackerHost = (await handler.handle(req('login-page', { headers: { host: 'attacker.example' } }))).status;
const loginRes = await handler.handle(req('login-submit', { body: { token: OWN_TOKEN } }));
out.cookie = loginRes.cookies?.[0] ?? '';
let failures = 0;
for (let i = 0; i < 20; i++) if ((await handler.handle(req('login-submit', { body: { token: 'wrong' }, remoteAddress: '203.0.113.9' }))).status === 303) failures++;
out.lockedAfterDefaultLimit = (await handler.handle(req('login-submit', { body: { token: OWN_TOKEN }, remoteAddress: '203.0.113.9', headers: { accept: 'application/json' } }))).status;

// listen(): an inherited allowRemote/host must not expose the dashboard beyond loopback.
const http = createSQLOrbitHttp(lens, { auth: { token: OWN_TOKEN }, logger: silent, assets });
const server = await http.listen();
out.listenAddress = server.server.address().address;
out.listenAllInterfaces = await http.listen({ host: '0.0.0.0' }).then(() => 'started', (e) => e.name);
await http.close();
lens.close();

console.log(JSON.stringify(out));

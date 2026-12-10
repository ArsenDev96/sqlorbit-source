import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { CSRF_HEADER, DashboardHandler, SESSION_COOKIE, type DashboardHandlerOptions, type DashboardRequest, type SQLOrbit } from '@sqlorbit/core';
import { makeLens } from './helpers';

/**
 * F-5 (Info) of a fresh AI assessment of an earlier development commit: `POST api/reset` is outside the per-principal diagnostic API rate limit. Disposition, pending the
 * owner's decision: accepted as designed (SECURITY.md, "Reset is an authenticated state change, by design"). These are the boundary tests of
 * an internal verification script, moved into the unit suite so CI runs them on every commit. That file stays as the historical
 * evidence of a CI round; its cost measurement is not ported, because wall-clock limits are load-sensitive on shared runners. The route's
 * POST-only routing is in packages/http/test/fresh-assessment-f3-f5.test.ts.
 *
 * What is new here relative to the CSRF, Host, network and origin suites, which already assert the status codes: every refusal leaves the shared
 * store untouched; `authorize` can deny reset alone; wrong bearers on the reset route spend the login budget; a reset clears the one store for every
 * viewer and keeps their sessions; a reset refills neither the API budget nor the login lockout.
 */
const TOKEN = randomBytes(32).toString('base64url');
const assets = { get: (name: string) => (name === 'index.html' ? { contentType: 'text/html', body: Buffer.from('<html>') } : undefined) };

function handlerFor(options: Partial<DashboardHandlerOptions> = {}, auth: Record<string, unknown> = {}): [DashboardHandler, SQLOrbit] {
  const lens = makeLens();
  return [new DashboardHandler(lens, { auth: { token: TOKEN, ...auth }, assets, ...options }), lens];
}

function req(over: Partial<DashboardRequest> & { headers?: Record<string, string | undefined> } = {}): DashboardRequest {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries({ host: 'localhost:3000', ...over.headers })) if (v !== undefined) headers[k] = v;
  return { route: 'api-snapshot', basePath: '/__sqlorbit', peerAddress: '127.0.0.1', remoteAddress: '127.0.0.1', secure: false, raw: {}, ...over, headers };
}

/** A reset that passes every check: valid bearer, same-origin, CSRF header. `headers` entries replace or (undefined) remove parts of it. */
function reset(over: Partial<DashboardRequest> & { headers?: Record<string, string | undefined> } = {}): DashboardRequest {
  return req({ ...over, route: 'api-reset', headers: { authorization: `Bearer ${TOKEN}`, [CSRF_HEADER]: '1', 'sec-fetch-site': 'same-origin', ...over.headers } });
}

function fill(lens: SQLOrbit, n: number): void {
  for (let i = 0; i < n; i++) lens.record({ sql: `SELECT c${i} FROM t WHERE id = ${i}`, parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test' });
}

const events = (lens: SQLOrbit) => lens.store.getEvents().length;
const json = (body: unknown) => JSON.parse(String(body));

async function login(handler: DashboardHandler): Promise<string> {
  const r = await handler.handle(req({ route: 'login-submit', body: { token: TOKEN } }));
  assert.equal(r.status, 303);
  return (r.cookies?.[0] ?? '').split(';')[0] as string;
}

describe('F-5 (fresh assessment): POST api/reset boundaries', () => {
  it('every refusal leaves the shared store untouched', async () => {
    const [handler, lens] = handlerFor();
    fill(lens, 3);
    const cases: Array<[string, DashboardRequest, number, string]> = [
      ['non-loopback peer, allowRemote false', reset({ peerAddress: '10.0.0.5', remoteAddress: '10.0.0.5' }), 403, 'remote_access_disabled'],
      ['a proxy forwarding header', reset({ headers: { 'x-forwarded-for': '10.0.0.5' } }), 403, 'remote_access_disabled'],
      ['Host not allowed', reset({ headers: { host: 'attacker.example' } }), 403, 'host_not_allowed'],
      ['cross-site browser request with a valid token', reset({ headers: { 'sec-fetch-site': 'cross-site' } }), 403, 'csrf_check_failed'],
      ['Origin of another port with a valid token', reset({ headers: { 'sec-fetch-site': undefined, origin: 'http://localhost:3001' } }), 403, 'csrf_check_failed'],
      ['same-origin without the CSRF header', reset({ headers: { [CSRF_HEADER]: undefined } }), 403, 'csrf_check_failed'],
      ['no credentials', reset({ headers: { authorization: undefined } }), 401, 'unauthorized'],
      ['a wrong bearer', reset({ headers: { authorization: `Bearer ${TOKEN.slice(0, -1)}${TOKEN.endsWith('x') ? 'y' : 'x'}` } }), 401, 'unauthorized'],
      ['an unknown session cookie', reset({ headers: { authorization: undefined, cookie: `${SESSION_COOKIE}=${'a'.repeat(43)}` } }), 401, 'unauthorized'],
    ];
    for (const [label, request, status, error] of cases) {
      const res = await handler.handle(request);
      assert.equal(res.status, status, label);
      assert.equal(json(res.body).error, error, label);
      assert.equal(events(lens), 3, `the store changed: ${label}`);
    }
  });

  it("the application's authorize can deny reset alone, and the denial changes nothing", async () => {
    const authorize = (raw: unknown) => {
      const r = raw as { method?: string; url?: string };
      return !(r.method === 'POST' && String(r.url).endsWith('/api/reset'));
    };
    const [handler, lens] = handlerFor({}, { authorize });
    fill(lens, 2);
    const denied = await handler.handle(reset({ raw: { method: 'POST', url: '/__sqlorbit/api/reset' } }));
    assert.equal(denied.status, 403);
    assert.equal(json(denied.body).error, 'forbidden');
    assert.equal(events(lens), 2);
    const read = await handler.handle(req({ raw: { method: 'GET', url: '/__sqlorbit/api/snapshot' }, headers: { authorization: `Bearer ${TOKEN}` } }));
    assert.equal(read.status, 200, 'reads stay allowed');
  });

  it('wrong bearers on the reset route spend the login budget: locked, even for the right token from that address', async () => {
    const [handler, lens] = handlerFor();
    fill(lens, 1);
    const wrong = reset({ headers: { authorization: 'Bearer wrong-token' } });
    let lockedAt = -1;
    for (let i = 1; i <= 12; i++) {
      const r = await handler.handle(wrong);
      if (r.status === 429) {
        lockedAt = i;
        break;
      }
      assert.equal(r.status, 401, `attempt ${i}`);
    }
    assert.ok(lockedAt > 0 && lockedAt <= 11, `locked at attempt ${lockedAt}`);
    assert.equal((await handler.handle(reset())).status, 429, 'the right token from the locked address is refused too');
    assert.equal(events(lens), 1);
  });
});

describe('F-5 (fresh assessment): what an authorized reset does', () => {
  it('clears the one shared store for every viewer at once; their sessions stay valid', async () => {
    const [handler, lens] = handlerFor();
    fill(lens, 5);
    const viewer = await login(handler);
    const before = await handler.handle(req({ headers: { cookie: viewer } }));
    assert.equal(json(before.body).summary.totalQueries, 5);
    const r = await handler.handle(reset());
    assert.equal(r.status, 200);
    assert.deepEqual(json(r.body), { ok: true });
    assert.equal(events(lens), 0);
    const after = await handler.handle(req({ headers: { cookie: viewer } }));
    assert.equal(after.status, 200, 'the other viewer is still signed in');
    assert.equal(json(after.body).summary.totalQueries, 0, 'and sees the cleared store: one process, one store');
  });

  it('refills neither the API budget nor the login lockout, and leaves sessions alone', async () => {
    let now = 1_700_000_000_000;
    const [handler, lens] = handlerFor({ now: () => now });
    const session = await login(handler);
    const read = () => handler.handle(req({ headers: { cookie: session } }));
    let spent = 0;
    while ((await read()).status === 200) {
      spent++;
      assert.ok(spent < 10_000, 'the API budget never ran out');
    }
    assert.equal((await read()).status, 429, 'budget spent');
    const sessionReset = () => handler.handle(req({ route: 'api-reset', headers: { cookie: session, [CSRF_HEADER]: '1', 'sec-fetch-site': 'same-origin' } }));
    assert.equal((await sessionReset()).status, 200, 'reset is outside the API budget (F-5)');
    assert.equal((await read()).status, 429, 'and does not refill it');
    for (let i = 0; i < 10; i++) await handler.handle(reset({ headers: { authorization: 'Bearer wrong-token' } }));
    assert.equal((await handler.handle(reset())).status, 429, 'bearer locked out');
    await sessionReset();
    assert.equal((await handler.handle(reset())).status, 429, 'still locked after a reset made with a session');
    assert.equal(events(lens), 0);
    now += 1000;
    assert.equal((await read()).status, 200, 'the session survived every reset');
  });
});

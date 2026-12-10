import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SessionStore } from '@sqlorbit/core';
import { req, setup, TOKEN } from './dashboard-helpers';

/**
 * E6 (EBSA-001): the dashboard's session cap. The contract (SECURITY.md, "Sessions"; packages/core/src/http/auth.ts, SessionStore):
 * - at most 50 sessions per dashboard handler; a new login beyond that drops the **oldest created** session;
 * - eviction follows creation order: using a session does not move it, because the lifetime is fixed, not sliding;
 * - a session expires at creation + lifetime (default 8 h), and an expired one is removed when it is presented;
 * - logout destroys one session server-side and no other; ids are random 256-bit values and only their SHA-256 is held.
 * Before this file, only the store's refusal of invalid limits was tested (login-saturation.test.ts).
 */
const HOUR = 3_600_000;

describe('E6: SessionStore keeps at most its limit, dropping the oldest created', () => {
  it('creates sessions up to the limit, all valid', () => {
    const store = new SessionStore(HOUR, 50);
    const ids = Array.from({ length: 50 }, (_, i) => store.create(1000 + i));
    assert.equal(store.size, 50);
    for (const id of ids) assert.ok(store.isValid(id, 2000), 'every session up to the limit is valid');
    assert.equal(new Set(ids).size, 50, 'ids are distinct');
    for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{43}$/, '256-bit base64url id');
  });

  it('the 51st session drops the first, and only the first', () => {
    const store = new SessionStore(HOUR, 50);
    const ids = Array.from({ length: 51 }, (_, i) => store.create(1000 + i));
    assert.equal(store.size, 50);
    assert.equal(store.isValid(ids[0], 2000), false, 'the oldest is gone');
    for (const id of ids.slice(1)) assert.ok(store.isValid(id, 2000));
  });

  it('eviction follows creation order: a session used just before is still the oldest', () => {
    const store = new SessionStore(HOUR, 3);
    const [a, b, c] = [store.create(1), store.create(2), store.create(3)];
    assert.ok(store.isValid(a, 4), 'a is used');
    const d = store.create(5);
    assert.equal(store.isValid(a, 6), false, 'a was the oldest created, so it is dropped although used last');
    for (const id of [b, c, d]) assert.ok(store.isValid(id, 6));
  });

  it('stays bounded under a flood of logins', () => {
    const store = new SessionStore(HOUR, 50);
    let last = '';
    for (let i = 0; i < 10_000; i++) {
      last = store.create(i);
      assert.ok(store.size <= 50);
    }
    assert.equal(store.size, 50);
    assert.ok(store.isValid(last, 10_001));
  });

  it('expires at creation + lifetime and removes the expired session when presented', () => {
    const store = new SessionStore(HOUR, 50);
    const id = store.create(0);
    const other = store.create(10);
    assert.ok(store.isValid(id, HOUR - 1));
    assert.equal(store.isValid(id, HOUR), false, 'expired at exactly the lifetime');
    assert.equal(store.size, 1, 'the expired session was removed');
    assert.ok(store.isValid(other, HOUR), 'a later session is unaffected');
  });

  it('logout of one session leaves the others; unknown, empty and oversized ids are refused', () => {
    const store = new SessionStore(HOUR, 50);
    const [a, b] = [store.create(0), store.create(1)];
    store.destroy(a);
    assert.equal(store.isValid(a, 2), false);
    assert.ok(store.isValid(b, 2));
    store.destroy(undefined);
    store.destroy('not-a-session');
    assert.equal(store.size, 1);
    for (const id of [undefined, '', 'x'.repeat(43), 'x'.repeat(129)]) assert.equal(store.isValid(id, 2), false, String(id?.length));
  });

  it('sessions are isolated per store: an id from one handler is not valid in another', () => {
    const one = new SessionStore(HOUR, 50);
    const two = new SessionStore(HOUR, 50);
    const id = one.create(0);
    assert.equal(two.isValid(id, 1), false);
    assert.ok(one.isValid(id, 1));
  });
});

describe('E6: the dashboard handler applies the 50-session cap', () => {
  const snapshotWith = (cookie: string) => req('api-snapshot', { headers: { cookie } });

  it('50 logins all work; the 51st signs out the first; the others and bearer access are untouched', async () => {
    const { handler, session, bearer } = setup();
    const cookies: string[] = [];
    for (let i = 0; i < 51; i++) cookies.push(await session());
    assert.ok(cookies.every((c) => /^sqlorbit_session=[A-Za-z0-9_-]{43}$/.test(c)), 'every login set a session cookie');
    assert.equal(new Set(cookies).size, 51, 'every login got its own session');
    assert.equal((await handler.handle(snapshotWith(cookies[0]))).status, 401, 'the oldest session was dropped');
    for (const cookie of cookies.slice(1)) assert.equal((await handler.handle(snapshotWith(cookie))).status, 200);
    assert.equal((await bearer('127.0.0.1', TOKEN)).status, 200, 'bearer access does not use the session table');
  });

  it('correct logins beyond the cap do not trip the login limiter', async () => {
    const { login } = setup();
    for (let i = 0; i < 120; i++) assert.equal((await login('127.0.0.1', TOKEN)).status, 200, `login ${i}`);
  });

  it('a session expires after the configured lifetime; logout ends one session only', async () => {
    const { clock, handler, session } = setup({ sessionTtlMs: HOUR });
    const [a, b] = [await session(), await session()];
    const logout = await handler.handle(req('logout', { headers: { cookie: a, 'x-sqlorbit-csrf': '1', 'sec-fetch-site': 'same-origin' } }));
    assert.ok(logout.status < 400, `logout answered ${logout.status}`);
    assert.equal((await handler.handle(snapshotWith(a))).status, 401, 'logged out');
    assert.equal((await handler.handle(snapshotWith(b))).status, 200, 'the other session is unaffected');
    clock.t += HOUR;
    assert.equal((await handler.handle(snapshotWith(b))).status, 401, 'expired');
  });
});
